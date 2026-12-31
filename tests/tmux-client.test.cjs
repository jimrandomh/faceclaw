const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmux = require('../.test-build/app/apps/terminal/tmux-client.js');

// ---- pure helpers ----

test('tmux version gate', () => {
  assert.deepEqual(tmux.parseTmuxVersion('tmux 3.2a'), [3, 2]);
  assert.equal(tmux.tmuxVersionSupported('tmux 3.2a'), true);
  assert.equal(tmux.tmuxVersionSupported('tmux 3.8'), true);
  assert.equal(tmux.tmuxVersionSupported('tmux 3.1c'), false);
  assert.equal(tmux.tmuxVersionSupported('tmux 2.7'), false);
  assert.equal(tmux.tmuxVersionSupported('tmux next-3.9'), true);
  assert.equal(tmux.tmuxVersionSupported('tmux master'), true);
});

test('decodeTmuxOutput undoes tmux and transport escaping', () => {
  const bytes = (text) => Array.from(tmux.decodeTmuxOutput(text));
  assert.deepEqual(bytes('a\\015\\012b'), [0x61, 0x0d, 0x0a, 0x62]);
  assert.deepEqual(bytes('back\\134slash'), [...Buffer.from('back\\slash')]);
  assert.deepEqual(bytes('héllo ✓'), [...Buffer.from('héllo ✓')]);
  // A UTF-8 character split across two %output lines arrives escaped.
  assert.deepEqual([...bytes('caf\\303'), ...bytes('\\251')], [...Buffer.from('café')]);
  // A lone backslash without three octal digits is literal.
  assert.deepEqual(bytes('\\9'), [0x5c, 0x39]);
});

test('hostCommand keeps scripts portable across login shells', () => {
  assert.equal(tmux.hostCommand('echo hi'), "exec /bin/sh -c 'echo hi'");
  assert.throws(() => tmux.hostCommand("echo 'hi'"));
  assert.throws(() => tmux.hostCommand('echo \\\\'));
  for (const command of [tmux.pollerCommand(), tmux.viewerCommand('$3'), tmux.launchCommand('shell'), tmux.launchCommand('htop -d 5'), tmux.endCommand('%12'),
    tmux.claudeCommand({ folder: '~/src/my app', skipPermissions: true })]) {
    assert.match(command, /^exec \/bin\/sh -c '[^']*'$/);
  }
  assert.throws(() => tmux.viewerCommand('work'));
  assert.throws(() => tmux.endCommand('%1; kill-server'));
  assert.throws(() => tmux.claudeCommand({ folder: '~/$(reboot)', skipPermissions: false }));
  assert.throws(() => tmux.claudeCommand({ folder: '~/a"; reboot', skipPermissions: false }));
  assert.throws(() => tmux.launchCommand('rm -rf ~; echo $HOME'));
});

test('pane rows and labels', () => {
  const fields = ['%3', '$1', 'work', '@2', '1', 'zsh', '2', '0', '4242', '0', '1700000000', '3', 'zsh', '/home/jim/src', 'build\twatcher'];
  const row = tmux.parsePaneRow(fields.join('\t'));
  assert.equal(row.title, 'build\twatcher');
  assert.equal(row.bells, 3);
  assert.equal(row.windowPanes, 2);
  assert.equal(tmux.paneLabel(row, 'laptop.local', '/home/jim'), 'work:1.0 build\twatcher');
  assert.equal(tmux.paneLabel({ ...row, title: 'laptop.local' }, 'laptop.local', '/home/jim'), 'work:1.0 zsh ~/src');
  assert.equal(tmux.paneLabel({ ...row, title: 'laptop', windowPanes: 1 }, 'laptop.local', '/home/jim'), 'work:1 zsh ~/src');
  assert.equal(tmux.parsePaneRow('garbage'), null);
});

test('snapshot bytes restore cursor and key modes', () => {
  const state = tmux.parsePaneState('%1|4|1|1|1|0|1|0|0|0|1|80|2|52|5|0|0|0|0|0');
  assert.equal(state.historyNext, 57);
  assert.equal(state.historyOldest, 5);
  const text = Buffer.from(tmux.snapshotBytes(state, ['$ ls', 'a b'], [])).toString();
  assert.equal(text, '$ ls\x1b[0m\r\na b\x1b[0m\x1b[2;5H\x1b[?1h');
  // Without history_collected (tmux < 3.8), history_size stands in.
  assert.equal(tmux.parsePaneState('%1|0|0|1|0|0|1|0|0|0|23|80|24|10||||||').historyNext, 10);
});

test('attaching to an existing alternate-screen app restores its mouse modes', () => {
  for (const [flags, mode] of [['1|0|0', 1000], ['0|1|0', 1002], ['0|0|1', 1003]]) {
    const state = tmux.parsePaneState(`%1|0|0|1|0|0|1|0|1|0|1|80|2|0|0|0|${flags}|1`);
    const snapshot = Buffer.from(tmux.snapshotBytes(state, ['pager'], ['shell'])).toString();
    assert.ok(snapshot.includes('shell\x1b[0m\x1b[?1049h'));
    assert.ok(snapshot.endsWith(`\x1b[?${mode}h\x1b[?1006h`));
  }
});

test('send-keys commands are hex and chunked', () => {
  const commands = tmux.sendKeysCommands('%4', new Uint8Array(300).fill(0x41));
  assert.equal(commands.length, 2);
  assert.match(commands[0], /^send-keys -t %4 -H 41 41 /);
});

// ---- against a real tmux server ----

const tmuxVersion = spawnSync('tmux', ['-V'], { encoding: 'utf8' });
const haveTmux = tmuxVersion.status === 0 && tmux.tmuxVersionSupported(tmuxVersion.stdout);

/** Mimic the SSH transport: run through a shell, split stdout/stderr into lines, escape non-UTF-8 lines. */
function localChannel(env) {
  return (command, listener) => {
    const child = spawn('/bin/sh', ['-c', command], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let closed = false;
    // Like the SSH transport, a write to a channel whose command just exited is dropped, not thrown.
    child.stdin.on('error', () => {});
    const lines = (stream, emit) => {
      let buffered = Buffer.alloc(0);
      stream.on('data', (chunk) => {
        buffered = Buffer.concat([buffered, chunk]);
        let index;
        while ((index = buffered.indexOf(0x0a)) >= 0) {
          emit(escapeLine(buffered.subarray(0, index)));
          buffered = buffered.subarray(index + 1);
        }
      });
    };
    lines(child.stdout, (line) => !closed && listener.onLine(line));
    lines(child.stderr, (line) => !closed && listener.onStderr(line));
    child.on('spawn', () => listener.onOpen());
    child.on('exit', (status) => { if (!closed) { closed = true; listener.onClosed(status); } });
    return {
      send: (line) => { if (closed) return false; child.stdin.write(`${line}\n`); return true; },
      close: () => { if (closed) return; closed = true; child.stdin.end(); setTimeout(() => child.kill(), 500); },
    };
  };
}

function escapeLine(bytes) {
  const text = bytes.toString('utf8');
  if (Buffer.from(text, 'utf8').equals(bytes)) return text;
  return Array.from(bytes, (byte) => (byte >= 0x80 ? `\\${byte.toString(8).padStart(3, '0')}` : String.fromCharCode(byte))).join('');
}

function waitFor(predicate, what, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      let value;
      try { value = predicate(); } catch (error) { clearInterval(timer); reject(error); return; }
      if (value) { clearInterval(timer); resolve(value); }
      else if (Date.now() - started > timeoutMs) { clearInterval(timer); reject(new Error(`timed out waiting for ${what}`)); }
    }, 50);
  });
}

/**
 * An environment like an SSH exec channel's: no locale (a tmux client outside
 * a UTF-8 locale turns tabs and non-ASCII output into "_"), and a private
 * tmux socket directory.
 */
function sshLikeEnv(dir) {
  const env = { ...process.env, TMUX_TMPDIR: dir, SHELL: '/bin/sh', PS1: '$ ' };
  for (const key of Object.keys(env)) {
    if (key === 'LANG' || key.startsWith('LC_') || key === 'TMUX') delete env[key];
  }
  return env;
}

test('TmuxClient against a local tmux server', { skip: !haveTmux && 'tmux >= 3.2 not installed' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-tmux-'));
  const env = sshLikeEnv(dir);
  const tm = (...args) => spawnSync('tmux', args, { env, encoding: 'utf8' });
  const openChannel = localChannel(env);
  const clients = [];
  try {
    tm('new-session', '-d', '-s', 'work', '-x', '120', '-y', '40', '/bin/sh');
    tm('rename-window', '-t', 'work', 'héllo✓');
    tm('select-pane', '-t', '%0', '-T', 'héllo✓');
    const control = new tmux.TmuxClient({ openChannel, label: 'test', cols: 80, rows: 20, stateKey: 'test-connection' });
    clients.push(control);
    const bells = [];
    control.onBell((socket) => bells.push(socket));
    control.start();
    await waitFor(() => control.state().phase === 'connected' && control.state().sessions.length === 1, 'listing');
    assert.equal(control.state().sessions[0].socket, '%0');
    // Non-ASCII survives the tmux client even without a UTF-8 locale (-u).
    assert.equal(control.state().sessions[0].title, 'work:0 héllo✓');

    // A bell in the session's current window (tmux's own bell flag misses these).
    tm('send-keys', '-t', '%0', '-l', "printf '\\a'");
    tm('send-keys', '-t', '%0', 'Enter');
    await waitFor(() => bells.includes('%0'), 'bell');

    const launched = await control.launchSession('shell');
    assert.match(launched, /^%\d+$/);
    await waitFor(() => control.state().sessions.some((s) => s.socket === launched), 'launched pane in listing');

    // Ending a pane takes its session along; one already gone counts as ended.
    await control.endSession(launched);
    await waitFor(() => !control.state().sessions.some((s) => s.socket === launched), 'ended pane out of the listing');
    await control.endSession(launched);
    assert.deepEqual(control.state().sessions.map((s) => s.socket), ['%0']);

    // View the original pane.
    const view = new tmux.TmuxClient({ openChannel, label: 'test', cols: 80, rows: 20, stateKey: '' });
    clients.push(view);
    let screen = '';
    const snapshots = [];
    const histories = [];
    view.onTerminalData((data, kind) => {
      if (kind === 'snapshot') { screen = ''; snapshots.push(Buffer.from(data).toString()); }
      screen += Buffer.from(data).toString();
    });
    view.onSnapshot((next, oldest) => snapshots.push({ next, oldest }));
    view.onHistoryLines((reply) => histories.push(reply));
    view.onStateChange((state) => {
      if (state.phase === 'connected' && !view.requested) { view.requested = true; view.connectSession('%0'); }
    });
    view.onSessionAttached(() => view.view());
    view.start();
    await waitFor(() => snapshots.length >= 2, 'snapshot');
    assert.equal(view.state().phase, 'attached');
    assert.equal(tm('display', '-p', '-t', '%0', '#{window_width}x#{window_height}').stdout.trim(), '80x20');

    view.sendInput('for i in $(seq 1 60); do echo row$i; done\r');
    await waitFor(() => screen.includes('row60'), 'typed command output');

    // Re-snapshot: rows have scrolled into the history; page some back.
    view.unview();
    view.view();
    await waitFor(() => snapshots.length >= 4, 'second snapshot');
    const { next } = snapshots[snapshots.length - 1];
    assert.ok(next > 20, `history should have grown, next=${next}`);
    view.requestHistory(next, 5);
    await waitFor(() => histories.length === 1, 'history page');
    assert.equal(histories[0].lines.length, 5);
    assert.equal(histories[0].start, next - 5);
    assert.ok(histories[0].lines.some((line) => /^row\d+$/.test(line)), JSON.stringify(histories[0].lines));

    // Shrinking moves rows off screen without incrementing history_added.
    view.setViewport(72, 12);
    await waitFor(() => snapshots.length >= 6, 'smaller snapshot');
    const smaller = snapshots.at(-1);
    assert.equal(tm('display', '-p', '-t', '%0', '#{pane_width}x#{pane_height}').stdout.trim(), '72x12');
    const retained = Number(tm('display', '-p', '-t', '%0', '#{history_size}').stdout);
    assert.equal(smaller.next - smaller.oldest, retained);
    view.requestHistory(smaller.next, 5);
    await waitFor(() => histories.length === 2, 'history after resize');
    assert.deepEqual(histories[1].lines, tm('capture-pane', '-p', '-t', '%0', '-S', '-5', '-E', '-1').stdout.replace(/\n$/, '').split('\n'));

    // Unviewing gives the window back its own size.
    view.unview();
    await waitFor(() => tm('display', '-p', '-t', '%0', '#{window_width}').stdout.trim() !== '72', 'size restored', 3000).catch(() => {});

    // The pane going away ends the view.
    let detached = null;
    view.onSessionDetached((reason) => { detached = reason; });
    view.view();
    tm('kill-pane', '-t', '%0');
    await waitFor(() => detached !== null, 'detach on pane exit');
  } finally {
    for (const client of clients) client.stop();
    tm('kill-server');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Claude Code starts in its folder, asks for permission unless told not to, and takes its session along', { skip: !haveTmux && 'tmux >= 3.2 not installed' }, async () => {
  // A home folder can have a space in its path.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc claude-'));
  // A stand-in, first on PATH: a real one must never start here.
  const stub = path.join(dir, 'bin/claude');
  fs.mkdirSync(path.dirname(stub));
  fs.writeFileSync(stub, '#!/bin/sh\necho "arguments:[$*]"\necho "folder:$(basename "$PWD")"\nread line\n', { mode: 0o755 });
  fs.mkdirSync(path.join(dir, 'my project'));
  const env = { ...sshLikeEnv(dir), HOME: dir, PATH: `${dir}/bin:${process.env.PATH}` };
  const tm = (...args) => spawnSync('tmux', args, { env, encoding: 'utf8' });
  const run = localChannel(env);
  let isInstalled = true;
  const openChannel = (command, listener) =>
    run(!isInstalled && command.includes('FACECLAW-NO-CLAUDE') ? 'echo FACECLAW-NO-CLAUDE' : command, listener);
  const control = new tmux.TmuxClient({ openChannel, label: 'test', cols: 80, rows: 20, stateKey: 'claude-host' });
  const screen = (pane) => tm('capture-pane', '-p', '-t', pane).stdout;
  try {
    control.start();
    await waitFor(() => control.state().phase === 'connected', 'connected');

    const asking = await control.launchClaude({ folder: '~/my project', skipPermissions: false });
    await waitFor(() => screen(asking).includes('folder:my project'), 'Claude Code in its folder');
    assert.match(screen(asking), /arguments:\[\]/);
    await waitFor(() => control.state().sessions.some((s) => s.socket === asking), 'its session in the listing');
    tm('send-keys', '-t', asking, 'Enter');
    await waitFor(() => !tm('list-panes', '-a').stdout.includes(asking), 'its session gone with it');

    const skipping = await control.launchClaude({ folder: '~', skipPermissions: true });
    await waitFor(() => screen(skipping).includes(`folder:${path.basename(dir)}`), 'Claude Code in the home folder');
    assert.match(screen(skipping), /arguments:\[--dangerously-skip-permissions\]/);

    // Its question about trusting a folder comes back every time in the home folder, so that is not the default.
    const inOwnFolder = await control.launchClaude({ folder: '', skipPermissions: false });
    await waitFor(() => screen(inOwnFolder).includes('folder:Claude'), 'Claude Code in a folder made for it');

    await assert.rejects(control.launchClaude({ folder: 'missing', skipPermissions: false }), /folder .* does not exist/);
    await assert.rejects(control.launchClaude({ folder: '$(reboot)', skipPermissions: false }), /characters/);
    isInstalled = false;
    await assert.rejects(control.launchClaude({ folder: '', skipPermissions: false }), /not installed/);
  } finally {
    control.stop();
    tm('kill-server');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Claude Code starts from every kind of login shell', { skip: !haveTmux && 'tmux >= 3.2 not installed' }, async () => {
  for (const shell of ['/bin/sh', '/bin/bash', '/bin/zsh', '/bin/csh', '/bin/tcsh', '/opt/homebrew/bin/fish'].filter((candidate) => fs.existsSync(candidate))) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc claude-'));
    fs.mkdirSync(path.join(dir, 'bin'));
    fs.writeFileSync(path.join(dir, 'bin/claude'), '#!/bin/sh\necho "arguments:[$*]"\nread line\n', { mode: 0o755 });
    // On the PATH of the login shell alone.
    fs.writeFileSync(path.join(dir, '.cshrc'), `set path = ("${dir}/bin" $path)\n`);
    for (const file of ['.zshrc', '.bash_profile', '.profile']) fs.writeFileSync(path.join(dir, file), `PATH="${dir}/bin:$PATH"\n`);
    fs.mkdirSync(path.join(dir, '.config/fish'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.config/fish/config.fish'), `set -gx PATH "${dir}/bin" $PATH\n`);
    const tools = path.dirname(spawnSync('/bin/sh', ['-c', 'command -v tmux'], { encoding: 'utf8' }).stdout.trim());
    fs.symlinkSync(path.join(tools, 'tmux'), path.join(dir, 'tmux'));
    const env = { ...sshLikeEnv(dir), HOME: dir, ZDOTDIR: dir, SHELL: shell, PATH: `${dir}:/usr/bin:/bin` };
    delete env.XDG_CONFIG_HOME;
    const openChannel = localChannel(env);
    // Never the one installed on this computer.
    const control = new tmux.TmuxClient({ label: 'test', cols: 80, rows: 20, stateKey: '', openChannel: (command, listener) =>
      openChannel(command.replace(/"\$HOME\/.local\/bin\/claude".*?\/usr\/local\/bin\/claude/, 'none'), listener) });
    const tm = (...args) => spawnSync('tmux', args, { env, encoding: 'utf8' });
    try {
      control.start();
      await waitFor(() => control.state().phase === 'connected', 'connected');
      const pane = await control.launchClaude({ folder: '', skipPermissions: true }).catch((error) => assert.fail(`${shell}: ${error.message}`));
      await waitFor(() => tm('capture-pane', '-p', '-t', pane).stdout.includes('arguments:[--dangerously-skip-permissions]'), `Claude Code from ${shell}`);
    } finally {
      control.stop();
      tm('kill-server');
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('launching into a host with no tmux server, then viewing the new pane', { skip: !haveTmux && 'tmux >= 3.2 not installed' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-tmux-'));
  const env = sshLikeEnv(dir);
  const tm = (...args) => spawnSync('tmux', args, { env, encoding: 'utf8' });
  const openChannel = localChannel(env);
  const clients = [];
  try {
    const control = new tmux.TmuxClient({ openChannel, label: 'test', cols: 80, rows: 20, stateKey: 'empty-host' });
    clients.push(control);
    control.start();
    await waitFor(() => control.state().phase === 'connected', 'connected with no server');
    assert.equal(control.state().sessions.length, 0);

    const pane = await control.launchSession('shell');
    await waitFor(() => control.state().sessions.some((s) => s.socket === pane), 'launched pane in listing');
    // The server our launch started gives its panes a UTF-8 locale.
    assert.match(tm('show-environment', '-g', 'LANG').stdout, /^LANG=.*utf-?8/i);

    // Ending the only session ends the server, and the next one counts its panes from the start
    // again: the new session must not be taken for the one that ended.
    const { pid } = control.state().sessions[0];
    await control.endSession(pane);
    assert.deepEqual(control.state().sessions, [], 'gone as soon as it ended, not with the next listing');
    assert.equal(await control.launchSession('shell'), pane);
    await waitFor(() => control.state().sessions.some((s) => s.socket === pane && s.pid !== pid), 'the new session in the listing');

    const view = new tmux.TmuxClient({ openChannel, label: 'test', cols: 80, rows: 20, stateKey: '' });
    clients.push(view);
    let snapshot = null;
    view.onTerminalData((data, kind) => { if (kind === 'snapshot') snapshot = Buffer.from(data).toString(); });
    view.onStateChange((state) => {
      if (state.phase === 'connected' && !view.requested) { view.requested = true; view.connectSession(pane); }
    });
    view.onSessionAttached(() => view.view());
    view.start();
    await waitFor(() => snapshot !== null, 'snapshot of the launched pane');
    assert.equal(view.state().phase, 'attached');
  } finally {
    for (const client of clients) client.stop();
    tm('kill-server');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('connecting to a pane that never shows up gives up', { skip: !haveTmux && 'tmux >= 3.2 not installed' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-tmux-'));
  const env = sshLikeEnv(dir);
  const view = new tmux.TmuxClient({ openChannel: localChannel(env), label: 'test', cols: 80, rows: 20, stateKey: '', connectTimeoutMs: 500 });
  let detached = null;
  view.onSessionDetached((reason) => { detached = reason; });
  view.onStateChange((state) => {
    if (state.phase === 'connected' && !view.requested) { view.requested = true; view.connectSession('%42'); }
  });
  try {
    view.start();
    // No listing change will ever arrive (nothing is running), so only a timer can end the wait.
    await waitFor(() => detached !== null, 'connect timeout');
    assert.equal(detached, 'session not found');
    assert.equal(view.state().status, 'That session no longer exists.');
  } finally {
    view.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** A host whose tmux answers like 3.2a, which can't size a single window for a client: it refuses, and drops the rest of the line. */
function oldTmuxHost(typed) {
  const row = ['%0', '$0', '0', '@0', '0', 'zsh', '1', '0', '42', '0', '1700000000', '0', 'zsh', '/home/me', 'host'].join('\t');
  return (command, listener) => {
    const isViewer = command.includes('attach-session');
    let number = 0;
    const reply = (kind, lines = []) => [`%begin 1 ${++number} 1`, ...lines, `%${kind} 1 ${number} 1`].forEach((line) => listener.onLine(line));
    setImmediate(() => (isViewer
      ? ['%begin 1 0 0', '%end 1 0 0']
      : ['FACECLAW-TMUX tmux 3.2a', 'FACECLAW-BEGIN', row, 'FACECLAW-END']).forEach((line) => listener.onLine(line)));
    return { close() {}, send(line) {
      typed.push(line);
      for (const part of line.split(' ; ')) {
        if (/^refresh-client -C @/.test(part)) { reply('error', ['bad size argument']); break; }
        if (part.startsWith('display')) reply('end', ['%0|0|0|1|0|0|1|0|0|0|19|80|20|0||||||']);
        else reply('end', part === 'capture-pane -p -e -t %0' ? ['$ ready'] : []);
      }
      return true;
    } };
  };
}

test('a tmux that cannot size one window still shows its sessions', async () => {
  const typed = [];
  const view = new tmux.TmuxClient({ openChannel: oldTmuxHost(typed), label: 'test', cols: 80, rows: 20, stateKey: '' });
  const screens = [];
  view.onTerminalData((data, kind) => screens.push([kind, Buffer.from(data).toString()]));
  view.onStateChange((state) => {
    if (state.phase === 'connected' && !view.requested) { view.requested = true; view.connectSession('%0'); }
  });
  view.onSessionAttached(() => view.view());
  view.start();
  await waitFor(() => screens.length, 'a screen');
  assert.equal(screens[0][0], 'snapshot');
  assert.match(screens[0][1], /\$ ready/);
  view.unview();
  view.view();
  assert.equal(screens.length, 2, 'and again after it was left');
  assert.equal(typed.filter((line) => line.includes('-C @')).length, 1, 'asked once');
  assert.ok(typed.some((line) => line.includes("'!ignore-size' -C 80x20")));
  assert.ok(typed.some((line) => line.endsWith('refresh-client -f ignore-size')), 'the window is not kept at that size');
  view.stop();
});
