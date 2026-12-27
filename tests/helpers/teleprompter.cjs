// The Teleprompter window in the real shell, with files on disk.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { shellEnv } = require('./app-window-env.cjs');

/** A folder of its own, gone when the tests are done. */
function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teleprompter-'));
  process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
process.setMaxListeners(0);

const fileAccess = (root) => ({
  appFilesDirPath: () => root,
  readBinaryFile: (file) => { try { return new Uint8Array(fs.readFileSync(file)); } catch { return null; } },
  writeBinaryFile: (file, bytes) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, bytes); return true; },
  readTextFile: (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } },
  deletePathRecursively: (file) => fs.rmSync(file, { recursive: true, force: true }),
  listDirectory: () => [], statPath: () => null, hasAllFilesAccess: () => true, externalStorageRootPath: () => root,
});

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

function teleprompter({ settings = {}, native = {}, root, ...rest } = {}) {
  root ??= tempDir();
  const captures = [], logs = [], sizes = [], alerts = [];
  const voice = voiceBridge();
  const env = shellEnv({ ...rest, settings, native: {
    'native/file-access': fileAccess(root), 'native/voice-control': voice, ...native,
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
  return { ...env, send, app, home, top, root, captures, logs, sizes, alerts, voice,
    frames: () => frames, planes: env.frames,
    rows: () => home.items.map((item) => item.label),
    close: () => app.window.close(),
  };
}

module.exports = { teleprompter };
