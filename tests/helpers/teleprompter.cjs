// The Teleprompter window in the real shell, with files on disk and computers
// that are folders here, answering over a real /bin/sh.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { shellEnv } = require('./app-window-env.cjs');

/** A folder of its own, gone when the tests are done. */
function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teleprompter-'));
  process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
process.setMaxListeners(0);

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, what = 'condition', timeoutMs = 8000) {
  for (const end = Date.now() + timeoutMs; Date.now() < end; await wait(10)) if (check()) return;
  throw new Error(`timed out waiting for ${what}`);
}

const fileAccess = (root) => ({
  appFilesDirPath: () => root,
  readBinaryFile: (file) => { try { return new Uint8Array(fs.readFileSync(file)); } catch { return null; } },
  writeBinaryFile: (file, bytes) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, bytes); return true; },
  readTextFile: (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } },
  deletePathRecursively: (file) => fs.rmSync(file, { recursive: true, force: true }),
  listDirectory: () => [], statPath: () => null, hasAllFilesAccess: () => true, externalStorageRootPath: () => root,
});

/** `computers`: by connection id, a home folder, or a function that plays the channel ({ endpoint, spec, listener }) and returns it. */
function sshTo(computers, opened, shellPath, passwords) {
  return {
    getSshSecret: (id) => passwords?.value ?? `secret of ${id}`,
    openSshChannel(endpoint, spec, listener) {
      const computer = computers[endpoint.host];
      opened.push({ endpoint, spec, listener });
      if (typeof computer === 'function') return computer({ endpoint, spec, listener });
      const child = spawn(shellPath, ['-c', spec.command], { env: { PATH: process.env.PATH, HOME: computer }, cwd: computer });
      let rest = '', closed = false;
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => { const lines = (rest + chunk).split('\n'); rest = lines.pop(); if (!closed) lines.forEach((line) => listener.onText(line)); });
      child.on('close', (exitStatus) => { if (!closed) listener.onClosed({ exitStatus }); });
      child.stdin.on('error', () => {});
      child.stderr.on('data', (chunk) => listener.onStderr?.(String(chunk)));
      setImmediate(() => listener.onOpen());
      return { child, send: (line) => child.stdin.write(`${line}\n`), close: () => { closed = true; child.kill(); child.stdin.end(); child.stdout.destroy(); } };
    },
  };
}

const connection = (id, extra = {}) => ({ id, url: `ssh://me@${id}`, enabled: true, hostKeys: ['key'], ...extra });

function voiceBridge() {
  const statuses = new Set(), transcripts = new Set();
  let state = { status: '', listening: false, detail: '' };
  return {
    voiceControlBridge: {
      onStatus: (listener) => { statuses.add(listener); listener(state); return () => statuses.delete(listener); },
      onTranscript: (listener) => { transcripts.add(listener); return () => transcripts.delete(listener); },
    },
    status: (next) => { state = { status: '', listening: false, detail: '', ...next }; for (const listener of [...statuses]) listener(state); },
    say: (text, isFinal = false) => { for (const listener of [...transcripts]) listener({ text, isFinal }); },
    listeners: () => statuses.size + transcripts.size,
  };
}

function teleprompter({ computers = {}, connections = Object.keys(computers).map((id) => connection(id)), settings = {}, native = {}, shellPath = '/bin/sh', passwords, root, ...rest } = {}) {
  root ??= tempDir();
  const opened = [], captures = [], logs = [], sizes = [], alerts = [];
  const voice = voiceBridge();
  const env = shellEnv({ ...rest, settings: { 'terminal.connections': JSON.stringify(connections), 'teleprompter.computerScripts': connections.length > 0, ...settings }, native: {
    'native/file-access': fileAccess(root), 'native/ssh': sshTo(computers, opened, shellPath, passwords), 'native/voice-control': voice, ...native,
  } });
  const { noopLayerActions } = env.load('ui/layers');
  let frames = 0;
  const app = env.load('apps/teleprompter/teleprompter-app').createTeleprompterAppWindow({
    actions: noopLayerActions, submitFrame: async (planes) => { frames++; env.frames.set('teleprompter', planes); }, setSurfaceVisible() {}, removeSurface() {}, onClosed() {},
    reconfigureSurface: () => sizes.push(app.stack.getBaseSize()),
    startContinuousVoiceCapture: () => captures.push('start'), stopContinuousVoiceCapture: () => captures.push('stop'),
    appendLog: (message) => logs.push(message),
  });
  env.shell.showAlert = (text) => alerts.push(text);
  env.shell.registerWindow(app.window);
  env.shell.focusWindow('teleprompter');
  const top = () => app.stack.layers.at(-1);
  const home = app.stack.layers[0].inner;
  const send = async (...types) => { for (const type of types) await env.shell.receiveInput(env.makeInputEvent({ type, source: 'ring' })); };
  return { ...env, send, app, home, top, root, opened, captures, logs, sizes, alerts, voice,
    frames: () => frames, planes: env.frames,
    rows: () => home.items.map((item) => item.label),
    close: () => app.window.close(),
  };
}

module.exports = { teleprompter, tempDir, connection, wait, until };
