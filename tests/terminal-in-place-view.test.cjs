const test = require('node:test');
const assert = require('node:assert/strict');
const { loader } = require('./helpers/load-typescript.cjs');
const { bordered, unbordered } = require('./helpers/viewport.cjs');

const HUB = 'terminal:hub';
// Framed windows: the shell's messages carry what each edge touches and its padding.
const MIN = bordered(552, 260);
const MAX = bordered(552, 452);
const font = { lineHeight: 12, measureText: (text) => text.length * 6, getGlyph: () => null };
const terminalFont = { ...font, getGlyph: codePoint => ({ codePoint, bbxWidth: 6 }) };
// Terminal settings > Answer prompts; the tests that turn it on turn it off again.
const answerPrompts = { isOn: false, get: () => answerPrompts.isOn };
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

// A recording stand-in for the worker's images: enough to see what a frame shows.
function fakeImageModule() {
  class GrayImage {
    constructor(width, height) {
      this.width = width;
      this.height = height;
      this.texts = [];
      this.positions = [];
      this.fills = [];
      return new Proxy(this, { get: (target, key) => (key in target ? target[key] : () => {}) });
    }
    drawText(_font, x, y, text) { this.texts.push(text); this.positions.push([text, x, y]); }
    fillRect(x, y, width, height) { this.fills.push([x, y, width, height]); }
    drawGlyph(_font, glyph, x, y) {
      const row = y / terminalFont.lineHeight;
      this.texts[row] = (this.texts[row] ?? '').padEnd(x / glyph.bbxWidth) + String.fromCodePoint(glyph.codePoint);
    }
    // The selected row is drawn in place, then the box over it: bracket the text it covers.
    drawMenuHighlight(x, y, width, height) {
      this.texts = this.texts.map((text, i) => {
        const [, tx, ty] = this.positions[i];
        return tx >= x && ty >= y && tx < x + width && ty < y + height ? `[${text}]` : text;
      });
    }
  }
  return { GrayImage };
}

// Runs the real worker against the shell's message protocol, stubbing only what
// sits behind it: the websocket client, the display and the menu host.
function terminal({ sessions = ['vim', 'top'], presets = '', bellWake = true, endSession = null, launchClaude = null } = {}) {
  const replies = [], clients = [], frames = [], menus = [];
  const global = { postMessage: (message) => replies.push(message) };

  class FakeClient {
    constructor(options) {
      this.options = options;
      this.stopped = false;
      this.attached = null;
      this.sent = [];
      this.requests = [];
      this.listeners = { state: [], bell: [], activity: [] };
      this.statusText = 'Connected.';
      if (endSession) this.endSession = endSession;
      if (launchClaude) this.launchClaude = launchClaude;
      clients.push(this);
    }
    state() { return { phase: this.stopped ? 'idle' : this.attached ? 'attached' : 'connected', readonly: this.readonly, status: this.statusText, serverName: 'host', sessions: sessions.map((title) => ({ socket: title, title, cwdHint: '' })) }; }
    start() { this.stopped = false; this.listeners.state.forEach((listener) => listener(this.state())); }
    stop() { this.stopped = true; }
    setViewport(cols, rows) { this.viewport = [cols, rows]; }
    connectSession(socket) { this.attached = socket; }
    sendInput(text) { this.sent.push(text); }
    submitInput(text) { this.sent.push(text); }
    listSessions() {}
    view() {}
    requestHistory(before) { this.requests.push(before); }
    onStateChange(listener) { this.listeners.state.push(listener); return () => {}; }
    onBell(listener) { this.listeners.bell.push(listener); return () => {}; }
    onTitle() { return () => {}; }
    onActivity(listener) { this.listeners.activity.push(listener); return () => {}; }
    onSnapshot(listener) { this.snapshot = listener; return () => {}; }
    onHistoryLines(listener) { this.history = listener; return () => {}; }
    onSessionAttached() { return () => {}; }
    onTerminalData(listener) { this.data = listener; return () => {}; }
    onSessionDetached() { return () => {}; }
  }

  // Click runs the first item, the way the real menu does at its initial selection.
  class FakeWindowMenu {
    constructor(options) { this.options = options; this.opened = null; menus.push(this); }
    isOpen() { return this.opened !== null; }
    open(items = this.options.items()) { this.opened = items; }
    close() { this.opened = null; }
    resize(size) { this.options.size = size; }
    paint() { this.options.items(); return [this.options.paintBase()]; }
    async handleInput(event) {
      if (event.type === 'click') {
        await this.opened[0].onSelect({ stack: { pop: () => { this.opened = null; }, push() {} } });
      }
    }
  }

  const setting = (value) => ({ id: 'setting', get: () => value, set() {} });
  const image = fakeImageModule();
  const load = loader({ global, setTimeout, clearTimeout, setInterval, clearInterval }, {
    '@nativescript/core/globals': {},
    './background': { hasTerminalBackgroundWork: () => false },
    '../../ui/shell/worker-lifecycle': { finishWorkerShutdown() {} },
    '../../graphics/image': image,
    '../graphics/image': image,
    '../../graphics/plane': {
      planesFingerprint: (planes) => JSON.stringify([planes[0].width, planes[0].height, planes[0].texts, planes[0].positions]),
      flattenPlanesWithDraws: (planes) => ({ image: { ...planes[0], width: planes[0].width, height: planes[0].height, texts: planes[0].texts, to8bppBuffer: () => ({ buffer: planes[0] }) }, draws: [] }),
    },
    '../../graphics/glyph-wire': { prepareFrameDraws: () => null },
    '../../graphics/ui-fonts': {
      getDefaultSmallFont: () => font, getDefaultMediumFont: () => font,
      getTerminalFontConfig: () => ({ font: terminalFont, cellWidth: 6, cellHeight: 12 }),
    },
    '../../graphics/icons': { renderIcon: () => null, TERMINAL_ICON_GLYPHS: ['1', '2', '3'] },
    '../../native/frame-timings': {
      startFrame: () => 1, finishFrame() {}, logFrame() {},
      span: (_frame, _name, run) => run(), runWithFrame: (_frame, run) => run(),
    },
    '../../native/active-display': {
      getActiveDisplay: () => ({
        submitSurfaceFrame: ({ texts, positions, fills }, surfaceId, _x, _y, width, height) => frames.push({ surfaceId, width, height, texts, positions, fills }),
      }),
    },
    '../../ui/gestures': { GESTURE_DOUBLE_CLICK: 'double-tap' },
    '../../native/g2mirror-client': { G2MirrorClient: FakeClient },
    '../../native/ssh': {
      copyToPhoneClipboard() {}, describeSshFailure: (failure) => failure.message, getSshSecret: () => '',
      openSshChannel() { throw new Error('no SSH in this test'); }, removeSshSecret() {}, setSshSecret() {},
      sshClientKey: () => ({ authorizedKey: 'ecdsa-sha2-nistp256 AAAA test', fingerprint: 'SHA256:test' }),
    },
    './tmux-client': { TmuxClient: class {} },
    '../../native/settings-store': { onSettingsStoreChanged() {} },
    '../../ui/dashboard-settings': {
      enumSettingMenuItem() {}, textSettingMenuItem() {}, toggleSettingMenuItem() {},
      terminalAutoReconnectSetting: setting(false),
      terminalClaudeButtonSetting: setting(launchClaude !== null),
      terminalClaudeFolderSetting: setting('~/project'),
      terminalDisplayLayoutSetting: setting('default'),
      terminalLaunchPresetsSetting: setting(presets),
      terminalConnectionNameSetting: setting(''),
      terminalNewConnectionSetting: setting(''),
      terminalSshPasswordSetting: setting(''),
      terminalWakeOnBellSetting: setting(bellWake),
      terminalAnswerPromptsSetting: answerPrompts,
    },
    '../../ui/font-picker': { terminalFontPickerMenuItem() {} },
    './connections': {
      TERMINAL_CONNECTIONS_KEY: 'terminal.connections', CONNECTION_ICONS: ['monitor'],
      connectionDisplayName: (config) => config.id,
      loadConnections: () => [{ id: 'c1', url: 'ok', serverName: 'host', enabled: true, hostKeys: [] }],
      parseConnectionString: () => ({ host: 'host' }),
      parseAnyConnectionString: () => ({ kind: 'g2mirror', secure: false, host: 'host', port: 8737, authToken: 'token' }),
      connectionStringHostLabel: () => 'host',
      saveConnections() {}, updateConnection() {},
    },
    '@xterm/headless': require('@xterm/headless'),
    '../../ui/menu': { drawSubmenuIndicator() {}, drawToggleMenuItem() {}, submenuItem: (label, onSelect) => ({ label, onSelect }) },
    '../../ui/window-menu': { WindowMenu: FakeWindowMenu, WindowMenuLayer: class { constructor(title, items) { Object.assign(this, { title, items }); } } },
    '../../ui/shell/geometry': { appViewportSize: () => MAX },
  });
  load('app/apps/terminal/terminal-app.worker.ts');

  const send = (message) => global.onmessage({ data: message });
  const input = (type, windowId = HUB, timestampMs = Date.now()) => send({ type: 'input', windowId, event: { type, timestampMs }, frameId: 0, focused: true });
  const openWindow = (windowId, viewport) => {
    send({ type: 'open-window', windowId, surfaceId: `window:${windowId}`, title: 'Terminal', viewport });
    send({ type: 'foreground', windowId, foreground: true, focused: true });
  };
  const repliesOf = (type) => replies.filter((reply) => reply.type === type);
  return {
    clients, frames, replies, menus, send, input, openWindow, repliesOf,
    lastFrame: () => frames[frames.length - 1],
    // Where the last frame drew a line of text, as [x, y].
    textAt: (text) => frames[frames.length - 1].positions.find((entry) => entry[0] === text).slice(1),
    clearReplies: () => { replies.length = 0; },
    openMenu: (windowId = HUB) => input('short-then-long-press', windowId),
    menuLabels: () => Array.from(menus.find((menu) => menu.isOpen()).opened, (item) => item.label),
    closeMenu: () => menus.forEach((menu) => menu.close()),
    // Past Manage Connections and Settings to the first session row.
    selectFirstSession: () => { input('scroll-down'); input('scroll-down'); },
    answerHeight: (viewport, windowId = HUB) => send({ type: 'resize-window', windowId, viewport }),
  };
}

function hubShowingList() {
  const t = terminal();
  t.openWindow(HUB, MIN);
  t.selectFirstSession();
  return t;
}

function hubShowingSession() {
  const t = hubShowingList();
  t.input('click');
  t.answerHeight(MAX);
  t.clearReplies();
  return t;
}

// A five-row view using the real asynchronous xterm parser.
function scrollSession(rows = 5) {
  const t = hubShowingList();
  t.input('click');
  t.answerHeight(bordered(120, rows * terminalFont.lineHeight));
  const view = t.clients[1];
  return {
    ...t, view,
    async snapshot(text, next = 0, source = 'archive', grid) {
      view.data(Buffer.from(text), 'snapshot', grid);
      view.snapshot(next, 0, source);
      await tick();
    },
    async output(text) {
      view.data(Buffer.from(text), 'output');
      await tick();
    },
    lines() {
      t.send({ type: 'render', windowId: HUB, focused: true });
      return t.lastFrame().texts;
    },
    shiftPage(key) {
      t.send({ type: 'key', windowId: HUB, focused: true, event: { phase: 'down', key, modifiers: { shift: true } } });
    },
  };
}

test('wheel input follows tracking and encoding across snapshots, split mode changes and alternate buffers', async () => {
  const t = scrollSession();
  // A g2mirror snapshot can report mouse modes without an alternate buffer.
  await t.snapshot('app\x1b[?1003h\x1b[?1006h');
  t.input('scroll-up');
  t.input('scroll-down');
  assert.deepEqual(t.view.sent, ['\x1b[<64;10;3M', '\x1b[<65;10;3M']);
  await t.output('\x1b[?1006l\x1b[?1000h');
  t.input('scroll-up');
  assert.equal(t.view.sent.at(-1), '\x1b[M`*#');
  await t.output('\x1b[?1049h\x1b[?1002;10');
  await t.output('06h');
  t.input('scroll-down');
  assert.equal(t.view.sent.at(-1), '\x1b[<65;10;3M');
  await t.output('\x1b[?1002l');
  t.input('scroll-up');
  assert.equal(t.view.sent.at(-1), '\x1b[5~');
  await t.output('\x1b[?1049l');
  t.input('scroll-down');
  assert.equal(t.view.sent.length, 5, 'no key sent to the shell');
  await t.snapshot('new shell\x1b[?1000h');
  t.input('scroll-down');
  assert.equal(t.view.sent.at(-1), '\x1b[Ma*#', 'new snapshot cleared SGR mode');
  await t.snapshot('shell');
  t.input('scroll-up');
  assert.equal(t.view.sent.length, 6);
  assert.deepEqual(t.view.requests, []);
});

const QUESTION = '\x1b[?25lRun it?\r\n❯ 1. Yes\r\n  2. No\r\nEsc to cancel';
// The program's redraw with the second choice highlighted.
const MOVED = '\x1b[2;1H \x1b[3;1H❯\x1b[4;14H';
const UP = '\x1b[A', DOWN = '\x1b[B';
/** Long enough after a question was drawn or answered to have read it. */
const READ_MS = 1000;

test('with Answer prompts on, gestures move between and pick the choices a program waits for', async (context) => {
  const t = askingSession(context);
  await t.snapshot(QUESTION);
  t.lines();
  t.input('scroll-down');
  t.input('scroll-up');
  t.clickAfter(READ_MS);
  assert.deepEqual(t.view.sent, [DOWN, UP, '\r']);
  await t.output('\x1b[?1h');
  await t.snapshot(`${QUESTION}\x1b[?1h`);
  t.input('scroll-down');
  assert.equal(t.view.sent.at(-1), '\x1bOB', 'application cursor keys');
  // Answered: scrolling is scrolling again, and a click does nothing.
  await t.snapshot('$ make\r\nok\r\n$ ');
  t.input('click');
  t.input('scroll-up');
  assert.equal(t.view.sent.length, 4);
});

// A session with Answer prompts on, until the test is over.
function askingSession(context, rows) {
  answerPrompts.isOn = true;
  context.after(() => { answerPrompts.isOn = false; });
  const t = scrollSession(rows);
  /** A click some time from now, as its event tells it. */
  return { ...t, clickAfter: (ms) => t.input('click', HUB, Date.now() + ms) };
}

test('scrolling and then clicking picks the choice whose highlight was shown', async (context) => {
  const t = askingSession(context);
  await t.snapshot(QUESTION);
  t.lines();
  t.input('scroll-down');
  t.clickAfter(READ_MS);
  assert.deepEqual(t.view.sent, [DOWN], 'the highlight has not moved yet');
  await t.output(MOVED);
  t.clickAfter(READ_MS);
  assert.deepEqual(t.view.sent, [DOWN], 'it moved, but no frame shows it');
  t.lines();
  t.clickAfter(READ_MS);
  assert.deepEqual(t.view.sent, [DOWN, '\r']);
  // Answered, and the program has not redrawn: nothing more goes to it.
  t.clickAfter(READ_MS / 2);
  t.input('scroll-up');
  assert.deepEqual(t.view.sent, [DOWN, '\r']);
});

/** The second of two permission questions in a row, as Claude Code 2.1.358 draws them. */
const permission = (command, above = '✻ Working') => `\x1b[?25l\x1b[H\x1b[2J${above}\r\n${'─'.repeat(20)}\r\n ${command}\r\n ❯ 1. Yes\r\n   2. No\r\n esc to cancel`;

test('a second click does not approve the next command before it was on the screen for a second', async (context) => {
  const t = askingSession(context, 6);
  await t.snapshot(permission('touch first.txt'));
  t.lines();
  t.clickAfter(300);
  assert.deepEqual(t.view.sent, [], 'just shown');
  t.clickAfter(READ_MS);
  assert.deepEqual(t.view.sent, ['\r']);
  await t.output(permission('touch second.txt'));
  t.lines();
  for (const ms of [50, 233, 900]) t.clickAfter(ms);
  assert.deepEqual(t.view.sent, ['\r'], 'the clicks were meant for the first');
  t.clickAfter(READ_MS);
  assert.deepEqual(t.view.sent, ['\r', '\r']);
});

test('a click counts while something moves above the question, but not once the question has changed', async (context) => {
  const t = askingSession(context, 6);
  await t.snapshot(permission('make'));
  t.lines();
  const shownAt = Date.now();
  await new Promise((resolve) => setTimeout(resolve, 20));
  await t.output(permission('make', '✶ Working'));
  t.lines();
  await t.output(permission('make', '✻ Working'));
  t.input('click', HUB, shownAt + READ_MS);
  assert.deepEqual(t.view.sent, ['\r'], 'the spinner turned, and no frame shows it yet');
  await t.output(permission('make install'));
  t.clickAfter(5 * READ_MS);
  assert.deepEqual(t.view.sent, ['\r'], 'no frame shows this one');
});

test('a question behind the menu has not been read', async (context) => {
  const t = askingSession(context);
  await t.snapshot(QUESTION);
  t.openMenu();
  t.lines();
  t.closeMenu();
  t.clickAfter(READ_MS);
  assert.deepEqual(t.view.sent, []);
});

test('an Enter that did nothing leaves the gestures working', async (context) => {
  const t = askingSession(context);
  await t.snapshot(QUESTION);
  t.lines();
  t.clickAfter(READ_MS);
  t.clickAfter(READ_MS);
  t.input('scroll-down', HUB, Date.now() + READ_MS);
  assert.deepEqual(t.view.sent, ['\r', '\r', DOWN]);
});

test('the highlighted choice is marked, and scrolling up from the first one looks back', async (context) => {
  const t = askingSession(context);
  await t.snapshot(`$ make\r\nok\r\n${QUESTION}`, 0, 'local');
  t.lines();
  const marks = () => t.lastFrame().fills.filter(([x, , width]) => x === 0 && width === 120);
  assert.deepEqual(marks(), [[0, 2 * 12, 120, 12]], 'the row of the first choice');
  t.input('scroll-up');
  assert.deepEqual(t.view.sent, []);
  assert.ok(t.lines().some((line) => line?.includes('$ make')), 'scrolled back');
  assert.deepEqual(marks(), []);
  t.input('scroll-down');
  assert.deepEqual(t.view.sent, [], 'back to the question');
  t.input('scroll-down');
  await t.output('\x1b[3;1H \x1b[4;1H❯\x1b[5;14H');
  t.lines();
  assert.deepEqual(marks(), [[0, 3 * 12, 120, 12]]);
  t.input('scroll-up');
  assert.deepEqual(t.view.sent, [DOWN, UP], 'from another choice it moves');
  t.input('scroll-up');
  assert.deepEqual(t.view.sent, [DOWN, UP], 'and does not run past the first one');
});

test('when the highlight does not follow an arrow, a click picks the choice that is shown', async (context) => {
  const t = askingSession(context);
  await t.snapshot(QUESTION);
  t.lines();
  t.input('scroll-down');
  t.clickAfter(READ_MS);
  assert.deepEqual(t.view.sent, [DOWN]);
  await new Promise((resolve) => setTimeout(resolve, 1050));
  // The arrow can still be on its way, so Enter could pick the second one.
  t.clickAfter(0);
  assert.deepEqual(t.view.sent, [DOWN, '1']);
  // Without numbers there is only Enter.
  await t.snapshot('\x1b[?25lTrust it?\r\n ❯ No\r\n   Yes\r\nEsc to cancel');
  t.lines();
  t.input('scroll-down');
  await new Promise((resolve) => setTimeout(resolve, 1050));
  t.clickAfter(0);
  assert.deepEqual(t.view.sent, [DOWN, '1', DOWN, '\r']);
});

test('a click never answers a question that was not shown', async (context) => {
  const t = askingSession(context);
  await t.snapshot(QUESTION);
  t.lines();
  await t.output('\x1b[HWipe it?');
  t.clickAfter(READ_MS);
  assert.deepEqual(t.view.sent, [], 'replaced, with the same choices');
  t.lines();
  t.view.data(Buffer.from('\x1b[HShip it?'), 'output');
  t.clickAfter(READ_MS);
  await tick();
  assert.deepEqual(t.view.sent, [], 'replaced by output still being parsed');
  t.lines();
  t.clickAfter(READ_MS);
  assert.deepEqual(t.view.sent, ['\r'], 'shown');
});

test('a click does not reach a session closed or replaced before its output was parsed', async (context) => {
  const closed = askingSession(context);
  await closed.snapshot(QUESTION);
  closed.lines();
  closed.view.data(Buffer.from('\x1b[?25l'), 'output');
  closed.clickAfter(READ_MS);
  closed.send({ type: 'close-window', windowId: HUB });
  await tick();
  assert.deepEqual(closed.view.sent, []);
  const replaced = scrollSession();
  await replaced.snapshot(QUESTION);
  replaced.lines();
  // So much output that the snapshot after it is parsed and shown first.
  replaced.view.data(Buffer.from('busy\r\n'.repeat(400_000)), 'output');
  replaced.input('click', HUB, Date.now() + READ_MS);
  await replaced.snapshot(QUESTION);
  replaced.lines();
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.deepEqual(replaced.view.sent, []);
  replaced.lines();
  replaced.view.data(Buffer.from('\x1b[?25l'), 'output');
  replaced.input('click', HUB, Date.now() + READ_MS);
  replaced.input('double-click');
  replaced.answerHeight(MIN);
  await tick();
  assert.deepEqual(replaced.clients.flatMap((client) => client.sent), [], 'back at the session list');
});

test('gestures never reach a shell that a question left behind', async (context) => {
  const t = askingSession(context);
  await t.snapshot(QUESTION);
  t.lines();
  t.view.data(Buffer.from('\r\n❯ \x1b[?25h'), 'output');
  t.input('scroll-up');
  t.clickAfter(READ_MS);
  await tick();
  // The same words are only text while the cursor shows.
  for (const text of [QUESTION.replace('\x1b[?25l', ''), `${QUESTION}\x1b[!p`]) {
    await t.snapshot(text);
    t.lines();
    t.clickAfter(READ_MS);
  }
  assert.deepEqual(t.view.sent, []);
});

test('a read-only session and Answer prompts off leave a question alone', async (context) => {
  const off = scrollSession();
  await off.snapshot(QUESTION);
  off.lines();
  off.input('scroll-down');
  off.input('click', HUB, Date.now() + READ_MS);
  assert.deepEqual(off.view.sent, []);
  answerPrompts.isOn = true;
  context.after(() => { answerPrompts.isOn = false; });
  const readonly = scrollSession();
  readonly.view.readonly = true;
  await readonly.snapshot(QUESTION);
  readonly.lines();
  readonly.input('click', HUB, Date.now() + READ_MS);
  assert.deepEqual(readonly.view.sent, []);
});

test('the context menu can send the arrows a program\'s own menu needs', async () => {
  const t = scrollSession();
  await t.snapshot('menu');
  t.openMenu();
  const menu = t.menus.find((candidate) => candidate.isOpen());
  for (const label of ['Send <Up>', 'Send <Down>', 'Send <Enter>', 'Send <Esc>']) {
    menu.opened.find((item) => item.label === label).onSelect({ stack: { pop() {} } });
  }
  assert.deepEqual(t.view.sent, [UP, DOWN, '\r', '\x1b']);
});

test('gesture routing waits for queued mouse mode changes and ignores the previous snapshot', async () => {
  const t = scrollSession();
  await t.snapshot('app');
  t.view.data(Buffer.from('\x1b[?1002;1006h'), 'output');
  t.input('scroll-up');
  t.view.data(Buffer.from('\x1b[?1002l'), 'output');
  t.input('scroll-down');
  await tick();
  assert.deepEqual(t.view.sent, ['\x1b[<64;10;3M']);
  t.view.data(Buffer.from('\x1b[?1002h'), 'output');
  t.input('scroll-up');
  await t.snapshot('new shell');
  assert.equal(t.view.sent.length, 1);
});

test('Shift+PageUp, read-only sessions and gestures already in scrollback stay local', async () => {
  const t = scrollSession();
  await t.snapshot('live\x1b[?1000;1006h', 5);
  t.shiftPage('PageUp');
  t.view.history({ start: 0, oldest: 0, next: 5, lines: ['a', 'b', 'c', 'd', 'e'] });
  assert.deepEqual(t.lines(), ['b', 'c', 'd', 'e', 'live'], 'gesture before prefetch reply is honored');
  t.input('scroll-up');
  assert.deepEqual(t.lines(), ['a', 'b', 'c', 'd', 'e']);
  t.shiftPage('PageDown');
  t.input('scroll-down');
  assert.deepEqual(t.lines(), ['live']);
  t.view.readonly = true;
  t.input('scroll-up');
  assert.deepEqual(t.lines(), ['b', 'c', 'd', 'e', 'live']);
  t.view.readonly = false;
  t.send({ type: 'text-input', windowId: HUB, text: 'ls' });
  assert.deepEqual(t.lines(), ['live']);
  assert.deepEqual(t.view.sent, ['ls']);
});

test('g2mirror screen diffs scroll through the live archive even with no history at attach', async () => {
  const t = scrollSession();
  await t.snapshot('');
  // Real wrapper output for lines 1..10 in a five-row terminal: redrawn
  // from the home position, never actually scrolling xterm.
  await t.output('5\r\n6\r\n7\r\n8\r\n');
  await t.output('\x1b[H7\r\n8\r\n9\r\n10\r\n');
  assert.deepEqual(t.lines(), ['7', '8', '9', '10']);
  t.input('scroll-up');
  t.input('scroll-up');
  t.input('scroll-down');
  assert.deepEqual(t.view.requests, [Number.MAX_SAFE_INTEGER]);
  t.view.history({ start: 4, oldest: 0, next: 6, lines: ['5', '6'] });
  assert.deepEqual(t.view.requests, [Number.MAX_SAFE_INTEGER, 4]);
  t.view.history({ start: 0, oldest: 0, next: 6, lines: ['1', '2', '3', '4'] });
  assert.deepEqual(t.lines(), ['3', '4', '5', '6', '7']);
  await t.output('\x1b[H8\r\n9\r\n10\r\n11\r\n');
  assert.deepEqual(t.lines(), ['3', '4', '5', '6', '7'], 'reading position stays put');
  t.input('scroll-down');
  t.view.history({ start: 6, oldest: 0, next: 7, lines: ['7'] });
  assert.deepEqual(t.lines(), ['7', '8', '9', '10', '11']);
  t.input('scroll-down');
  assert.deepEqual(t.lines(), ['8', '9', '10', '11']);
  assert.deepEqual(t.view.sent, []);
});

test('raw output joins the pre-attach archive to local scrollback and follows again at the bottom', async () => {
  const t = scrollSession();
  await t.snapshot('3\r\n4\r\n5\r\n6\r\n7', 2, 'local');
  t.view.history({ start: 0, oldest: 0, next: 2, lines: ['1', '2'] });
  await t.output('\r\n8\r\n9');
  t.input('scroll-up');
  assert.deepEqual(t.lines(), ['1', '2', '3', '4', '5']);
  await t.output('\r\n10');
  assert.deepEqual(t.lines(), ['1', '2', '3', '4', '5']);
  t.input('scroll-down');
  assert.deepEqual(t.lines(), ['5', '6', '7', '8', '9']);
  t.input('scroll-down');
  await t.output('\r\n11');
  assert.deepEqual(t.lines(), ['7', '8', '9', '10', '11']);
  assert.deepEqual(t.view.requests, [2]);
});

test('a taller stream uses its actual grid and can page to the hidden top', async () => {
  const t = scrollSession();
  await t.snapshot('1\r\n2\r\n3\r\n4\r\n5\r\n6\r\n7', 0, 'archive', { cols: 30, rows: 7 });
  assert.deepEqual(t.lines(), ['3', '4', '5', '6', '7']);
  t.input('scroll-up');
  assert.deepEqual(t.lines(), ['1', '2', '3', '4', '5']);
  t.input('scroll-down');
  assert.deepEqual(t.lines(), ['3', '4', '5', '6', '7']);
});

test('entering a full-screen program keeps witnessed shell history available to Shift+PageUp', async () => {
  const t = scrollSession();
  await t.snapshot('1\r\n2\r\n3\r\n4\r\n5', 0, 'local');
  await t.output('\r\n6\r\n7\r\n8\r\n9');
  await t.output('\x1b[?1049h\x1b[Happ\x1b[?1000;1006h');
  t.shiftPage('PageUp');
  assert.deepEqual(t.lines(), ['1', '2', '3', '4', 'app']);
  await t.output('\x1b[?1000;1006l\x1b[?1049l');
  assert.deepEqual(t.lines(), ['5', '6', '7', '8', '9']);
  assert.deepEqual(t.view.sent, []);
});

test('a cancelled scroll cannot pull the user back from live output on a late reply', async () => {
  const t = scrollSession();
  await t.snapshot('');
  await t.output('live');
  t.input('scroll-up');
  t.input('scroll-down');
  t.view.history({ start: 0, oldest: 0, next: 1, lines: ['old'] });
  assert.deepEqual(t.lines(), ['live']);
  t.input('scroll-up');
  assert.deepEqual(t.lines(), ['old', 'live']);
  assert.deepEqual(t.view.requests, [Number.MAX_SAFE_INTEGER]);
});

test('empty pages stop fetching and an evicted archive leaves locally witnessed rows intact', async () => {
  const t = scrollSession();
  await t.snapshot('a\r\nb\r\nc\r\nd\r\ne', 4, 'local');
  t.view.history({ start: 4, oldest: 0, next: 4, lines: [] });
  assert.deepEqual(t.view.requests, [4]);
  await t.output('\r\nf\r\ng');
  t.input('scroll-up');
  assert.deepEqual(t.view.requests, [4, 4]);
  t.view.history({ start: 6, oldest: 6, next: 6, lines: [] });
  assert.deepEqual(t.lines(), ['a', 'b', 'c', 'd', 'e']);
  t.input('scroll-down');
  assert.deepEqual(t.lines(), ['c', 'd', 'e', 'f', 'g']);
});

test('g2mirror discards outstanding history on resnapshot and falls back for wrappers without history', () => {
  const load = loader({ setInterval, clearInterval }, { './socket': {} });
  const { G2MirrorClient } = load('app/native/g2mirror-client.ts');
  const sent = [], snapshots = [], history = [];
  let socket;
  const client = new G2MirrorClient({ transport: { open(listener) {
    socket = listener;
    return { sendText: text => sent.push(JSON.parse(text)), close() {} };
  } } });
  client.onSnapshot((next, oldest, source) => snapshots.push([next, oldest, source]));
  client.onHistoryLines(reply => history.push(reply.start));
  client.start();
  const reply = message => socket.onTextMessage(JSON.stringify(message));
  reply({ type: 'init', readonly: true });
  reply({ type: 'connect', history: { next: 10, oldest: 1 } });
  assert.equal(client.state().readonly, true);
  reply({ type: 'snapshot', history_next: 10 });
  client.requestHistory(10);
  reply({ type: 'snapshot', history_next: 12 });
  client.requestHistory(Number.MAX_SAFE_INTEGER);
  assert.equal(sent.at(-1).before, Number.MAX_SAFE_INTEGER);
  reply({ type: 'history_lines', start: 2, next: 10, oldest: 2, lines: [] });
  reply({ type: 'history_lines', start: 3, next: 12, oldest: 3, lines: [] });
  assert.deepEqual(history, [3]);
  reply({ type: 'connect' });
  reply({ type: 'snapshot' });
  assert.deepEqual(snapshots, [[10, 1, 'archive'], [12, 1, 'archive'], [0, 0, 'local']]);
  client.stop();
});

test('selecting a session shows it in the same window, at the height the shell answers with', () => {
  const t = hubShowingList();
  assert.equal(t.clients.length, 1, 'just the control connection so far');
  assert.ok(t.lastFrame().texts.includes('[vim]') || t.lastFrame().texts.some((text) => text.includes('vim')));

  t.input('click');
  assert.deepEqual(t.repliesOf('open-window-request'), [], 'no new window');
  assert.deepEqual(t.repliesOf('set-height-mode').map((reply) => reply.heightMode), ['max']);
  assert.equal(t.clients.length, 1, 'no connection before the size is known');

  t.answerHeight(MAX);
  const view = t.clients[1];
  assert.deepEqual([view.options.cols, view.options.rows], [92, 37], 'grid from the answered viewport');
  assert.equal(view.attached, 'vim');
  assert.deepEqual([t.lastFrame().surfaceId, t.lastFrame().width, t.lastFrame().height], [`window:${HUB}`, MAX.width, MAX.height]);
  assert.ok(!t.lastFrame().texts.includes('Terminal'), 'the list is gone');
});

test('a repeated tap before the shell answers starts one view', () => {
  const t = hubShowingList();
  t.input('click');
  t.input('click');
  assert.equal(t.repliesOf('set-height-mode').length, 1);
  t.answerHeight(MAX);
  assert.equal(t.clients.length, 2);
});

test('text for a session that lost its connection is not dropped in silence', async () => {
  const t = hubShowingSession(), client = t.clients[1];
  client.stopped = true;
  t.send({ type: 'text-input', windowId: HUB, text: 'ls' });
  assert.deepEqual(client.sent, []);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(t.lastFrame().texts.some((text) => text?.includes('Not sent')), t.lastFrame().texts.join('|'));
});

test('text input reaches the session shown in place', () => {
  const t = hubShowingSession();
  t.send({ type: 'text-input', windowId: HUB, text: 'ls' });
  assert.deepEqual(t.clients[1].sent, ['ls']);
});

test('double-tap in a session shown in place goes back to the list, not the sidebar', () => {
  const t = hubShowingSession();
  t.input('double-click');
  assert.deepEqual(t.repliesOf('yield-focus'), []);
  assert.deepEqual(t.repliesOf('set-height-mode').map((reply) => reply.heightMode), ['min']);
  assert.equal(t.clients[1].stopped, false, 'the session stays up until the window has resized');

  t.answerHeight(MIN);
  assert.equal(t.clients[1].stopped, true);
  assert.deepEqual([t.lastFrame().width, t.lastFrame().height], [MIN.width, MIN.height]);
  assert.ok(t.lastFrame().texts.includes('Terminal'), 'the list is back');
  assert.ok(t.lastFrame().texts.includes('[vim]'), 'with the session just viewed still selected');

  t.input('double-click');
  assert.deepEqual(t.repliesOf('yield-focus').map((reply) => reply.windowId), [HUB], 'then double-tap yields as usual');
});

test('coming back from a session keeps the list order despite its bumped recency, until the list next becomes visible', () => {
  const t = hubShowingList();
  const sessionRows = () => t.lastFrame().texts.filter((text) => /vim|top/.test(text));
  t.input('scroll-down');
  assert.deepEqual(sessionRows(), ['vim', '[top]']);
  t.input('click');
  t.answerHeight(MAX);
  t.clients[0].listeners.activity.forEach((listener) => listener('top'));

  t.input('double-click');
  t.answerHeight(MIN);
  assert.deepEqual(sessionRows(), ['vim', '[top]']);

  t.send({ type: 'foreground', windowId: HUB, foreground: false, focused: false });
  t.send({ type: 'foreground', windowId: HUB, foreground: true, focused: true });
  assert.deepEqual(sessionRows().map((text) => text.replace(/[[\]]/g, '')), ['top', 'vim'], 're-sorted as usual');
});

test('the session just viewed stays selected when rows above it have shifted', () => {
  const sessions = ['vim', 'top', 'htop'];
  const t = terminal({ sessions });
  t.openWindow(HUB, MIN);
  t.selectFirstSession();
  t.input('scroll-down');
  t.input('click');
  t.answerHeight(MAX);
  // vim exits while top is on show, moving top's row up one (and htop into its place).
  sessions.shift();
  t.clients[0].listeners.state.forEach((listener) => listener(t.clients[0].state()));

  t.input('double-click');
  t.answerHeight(MIN);
  assert.ok(t.lastFrame().texts.includes('[top]'));
});

test('the window menu leads with Open in new window only while a session is selected', () => {
  const t = terminal();
  t.openWindow(HUB, MIN);
  t.openMenu();
  assert.equal(t.menuLabels()[0], 'Settings', 'Manage Connections is selected');
  t.closeMenu();
  t.input('scroll-down');
  t.openMenu();
  assert.equal(t.menuLabels()[0], 'Settings', 'Settings is selected');
  t.closeMenu();
  t.input('scroll-down');
  t.openMenu();
  assert.deepEqual(t.menuLabels().slice(0, 2), ['Open in new window', 'Settings']);
});

// Picks "End session" in the open menu, then `answer` on the page it asks on.
function endSessionFromMenu(t, answer) {
  const menu = t.menus.find((candidate) => candidate.isOpen());
  const pages = [];
  const stack = { push: (page) => pages.push(page), pop: () => pages.pop(), clearToBase: () => menu.close() };
  menu.opened.find((item) => item.label === 'End session').onSelect({ stack });
  assert.equal(pages[0].title, 'End vim?');
  pages[0].items.find((item) => item.label === answer).onSelect({ stack });
}

test('ending a session asks first, and takes its row away before the host has caught up', async () => {
  const ended = [];
  const t = terminal({ endSession: async (socket) => { ended.push(socket); } });
  t.openWindow(HUB, MIN);
  t.selectFirstSession();
  t.openMenu();
  endSessionFromMenu(t, 'Cancel');
  assert.deepEqual(ended, []);
  endSessionFromMenu(t, 'End');
  await tick();
  t.send({ type: 'render', windowId: HUB, focused: true });
  assert.deepEqual(ended, ['vim']);
  assert.ok(!t.lastFrame().texts.some((text) => text.includes('vim')));
});

test('a session that could not be ended comes back, with the reason on the status line', async () => {
  const t = terminal({ endSession: async () => { throw new Error('no server running'); } });
  t.openWindow(HUB, MIN);
  t.selectFirstSession();
  t.openMenu();
  endSessionFromMenu(t, 'End');
  await tick();
  t.send({ type: 'render', windowId: HUB, focused: true });
  assert.ok(t.lastFrame().texts.some((text) => text.includes('vim')));
  assert.match(t.lastFrame().texts.join(' '), /Could not end the session: .*no server running/);
});

test('ending the session on show goes back to the list it was opened from', async () => {
  const ended = [];
  const t = terminal({ endSession: async (socket) => { ended.push(socket); } });
  t.openWindow(HUB, MIN);
  t.selectFirstSession();
  t.input('click');
  t.answerHeight(MAX);
  t.clearReplies();
  t.openMenu();
  endSessionFromMenu(t, 'End');
  assert.deepEqual(t.repliesOf('set-height-mode').map((reply) => reply.heightMode), ['min']);
  await tick();
  assert.deepEqual(ended, ['vim']);
});

test('a host that cannot end sessions has no End session', () => {
  const t = hubShowingList();
  t.openMenu();
  assert.ok(!t.menuLabels().includes('End session'));
});

test('Claude Code starts once however often it is tapped, asking for permission, and gets a window', async () => {
  const starts = [];
  let started;
  const t = terminal({ launchClaude: (options) => { starts.push({ ...options }); return new Promise((resolve) => { started = resolve; }); } });
  t.openWindow(HUB, MIN);
  t.input('scroll-down');
  t.input('scroll-down');
  t.input('click');
  t.input('click');
  assert.deepEqual(starts, [{ folder: '~/project', skipPermissions: false }]);
  started('%7');
  await tick();
  assert.deepEqual(t.repliesOf('open-window-request').map((request) => request.title), ['Claude Code']);
});

test('Claude Code that cannot start says why on the status line', async () => {
  const t = terminal({ launchClaude: async () => { throw new Error('Claude Code is not installed on the host.'); } });
  t.openWindow(HUB, MIN);
  t.input('scroll-down');
  t.input('scroll-down');
  t.input('click');
  await tick();
  t.send({ type: 'render', windowId: HUB, focused: true });
  assert.match(t.lastFrame().texts.join(' '), /Could not start Claude Code: .*not installed on the host/);
  assert.deepEqual(t.repliesOf('open-window-request'), []);
});

test('skipping permission prompts is asked for each host, after a page that states the risk, and its row says so', async () => {
  const starts = [];
  const t = terminal({ launchClaude: async (options) => { starts.push(options.skipPermissions); return '%7'; } });
  t.openWindow(HUB, MIN);
  const render = () => { t.send({ type: 'render', windowId: HUB, focused: true }); return t.lastFrame().texts.join(' '); };
  const choose = () => {
    t.input('click'); // Manage Connections
    t.input('click'); // the host
    const menu = t.menus.find((candidate) => candidate.isOpen());
    menu.opened.find((item) => item.label === 'Claude: skip permissions').onSelect({ stack: { clearToBase: () => menu.close() } });
    menu.close();
  };
  const backToList = () => { t.input('double-click'); };
  choose();
  assert.match(render(), /on c1.*without asking first/);
  t.input('double-click');
  backToList();
  assert.doesNotMatch(render(), /no permission prompts/, 'backing out leaves it off');
  choose();
  render();
  t.input('click');
  backToList();
  assert.match(render(), /no permission prompts/);
  t.input('scroll-down');
  t.input('scroll-down');
  t.input('click');
  await tick();
  assert.deepEqual(starts, [true]);
});

test('Open in new window on a selected session opens a window and leaves the list up', async () => {
  const t = hubShowingList();
  t.openMenu();
  t.input('click');
  await tick();
  assert.deepEqual(t.repliesOf('set-height-mode'), []);
  const [request] = t.repliesOf('open-window-request');
  assert.equal(request.title, 'vim');
  assert.equal(request.heightMode, 'max');
  assert.equal(request.focus, true);
  assert.equal(t.repliesOf('open-window-request').length, 1);
});

test('selecting a session already in its own window focuses that window', async () => {
  const t = hubShowingList();
  t.openMenu();
  t.input('click');
  await tick();
  const { windowId } = t.repliesOf('open-window-request')[0];
  t.send({ type: 'foreground', windowId: HUB, foreground: false, focused: false });
  t.openWindow(windowId, MAX);
  t.send({ type: 'foreground', windowId: HUB, foreground: true, focused: true });
  t.clearReplies();

  t.input('click');
  assert.deepEqual(t.repliesOf('focus-window').map((reply) => reply.windowId), [windowId]);
  assert.deepEqual(t.repliesOf('set-height-mode'), []);
});

test('a session in place can move to a new window: the list comes back first, then the window opens', async () => {
  const t = hubShowingSession();
  t.openMenu();
  assert.deepEqual(t.menuLabels().slice(0, 2), ['Open in new window', 'Settings']);
  t.input('click');
  await tick();
  assert.deepEqual(t.repliesOf('set-height-mode').map((reply) => reply.heightMode), ['min']);
  assert.deepEqual(t.repliesOf('open-window-request'), [], 'not while the old connection is up');

  t.answerHeight(MIN);
  assert.equal(t.clients[1].stopped, true);
  const [request] = t.repliesOf('open-window-request');
  assert.equal(request.title, 'vim');
  assert.equal(request.iconGlyph, '1');
  assert.ok(t.lastFrame().texts.includes('Terminal'));
});

test('a session in its own window keeps its plain menu and double-tap yields focus', async () => {
  const t = hubShowingList();
  t.openMenu();
  t.input('click');
  await tick();
  const { windowId } = t.repliesOf('open-window-request')[0];
  t.openWindow(windowId, MAX);
  t.openMenu(windowId);
  assert.equal(t.menuLabels()[0], 'Settings');
  t.closeMenu();
  t.input('double-click', windowId);
  assert.deepEqual(t.repliesOf('yield-focus').map((reply) => reply.windowId), [windowId]);
});

test('waking on a bell leaves the highlight where the session that rang now is', () => {
  const t = hubShowingList();
  const highlighted = () => {
    t.send({ type: 'render', windowId: HUB, focused: true });
    return t.lastFrame().texts.find((text) => text.startsWith('['));
  };
  assert.equal(highlighted(), '[vim]');
  t.send({ type: 'screen', on: false });
  t.clients[0].listeners.bell.forEach((listener) => listener('top', Date.now() + 1000));
  t.send({ type: 'screen', on: true });
  assert.equal(highlighted(), '[top]');
});

test('a bell still finds the window while the hub is showing a session', () => {
  const t = hubShowingSession();
  // A session with no view of its own wakes to the hub's window.
  t.clients[0].listeners.bell.forEach((listener) => listener('top', Date.now() + 1000));
  assert.deepEqual(t.repliesOf('wake-window').map((reply) => reply.windowId), [HUB]);
  t.clearReplies();

  // The session on show: flagged only while the window is in the background.
  t.send({ type: 'foreground', windowId: HUB, foreground: false, focused: false });
  t.clients[0].listeners.bell.forEach((listener) => listener('vim', Date.now() + 2000));
  assert.deepEqual(t.repliesOf('set-attention').map((reply) => reply.windowId), [HUB]);
});

test('a window backgrounded while waiting for the shell picks up the session without painting', () => {
  const t = hubShowingList();
  t.input('click');
  t.send({ type: 'foreground', windowId: HUB, foreground: false, focused: false });
  const painted = t.frames.length;
  t.answerHeight(MAX);
  assert.equal(t.frames.length, painted);
  t.send({ type: 'foreground', windowId: HUB, foreground: true, focused: true });
  assert.equal(t.lastFrame().height, MAX.height);
});

test('a list repaint scheduled before the swap does not paint over the session', async () => {
  const sessions = ['vim', 'top'];
  const t = terminal({ sessions });
  t.openWindow(HUB, MIN);
  t.selectFirstSession();
  t.input('click');
  // A new session makes the list's next paint differ, so it would be submitted.
  sessions.push('htop');
  t.clients[0].listeners.state.forEach((listener) => listener(t.clients[0].state()));
  t.answerHeight(MAX);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(t.lastFrame().height, MAX.height);
  assert.ok(!t.lastFrame().texts.includes('Terminal'));
});

test('a session repaint scheduled before the swap does not paint over the list', async () => {
  const t = hubShowingSession();
  t.input('double-click');
  t.clients[1].statusText = 'Reconnecting...';
  t.clients[1].listeners.state.forEach((listener) => listener(t.clients[1].state()));
  t.answerHeight(MIN);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(t.lastFrame().height, MIN.height);
  assert.ok(t.lastFrame().texts.includes('Terminal'));
});

test('closing the window while the shell has not answered drops the change', () => {
  const t = hubShowingList();
  t.input('click');
  t.send({ type: 'close-window', windowId: HUB });
  t.answerHeight(MAX);
  assert.equal(t.clients.length, 1, 'no view connection started');
});

test('closing the window while it shows a session stops that session', () => {
  const t = hubShowingSession();
  t.send({ type: 'close-window', windowId: HUB });
  assert.equal(t.clients[1].stopped, true);
});

test('a later resize of a session in place reconnects at the new grid, and the list then gets its own size', () => {
  const t = hubShowingSession();
  t.answerHeight(bordered(552, 400));
  assert.equal(t.clients[1].stopped, false);
  assert.deepEqual(t.clients[1].viewport, [92, 33]);
  t.input('double-click');
  t.answerHeight(bordered(552, 240));
  assert.equal(t.lastFrame().height, 240);
});

test('the list lays out inside the padding of its window\'s bordered edges, and follows a change in them', async () => {
  const t = terminal();
  t.openWindow(HUB, MIN);
  // The title lines up with the rows' text: 6px inside their boxes, which start at the left padding.
  assert.deepEqual(t.textAt('Terminal'), [8 + 6, 8 + 2]);
  assert.deepEqual(t.textAt('Connected.'), [8 + 6 + 'Terminal'.length * 6 + 16, 8 + 2]);
  // The window menu's stack gets the whole viewport, for the pages it shows.
  const plain = (value) => JSON.parse(JSON.stringify(value));
  assert.deepEqual(plain(t.menus[0].options.size), plain(MIN));

  // Same size, nothing bordering it any more (Border: None): a repaint with no padding.
  const painted = t.frames.length;
  t.send({ type: 'resize-window', windowId: HUB, viewport: unbordered(552, 260) });
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(t.frames.length, painted + 1);
  assert.deepEqual(t.textAt('Terminal'), [6, 2]);
  assert.deepEqual(plain(t.menus[0].options.size), plain(unbordered(552, 260)));
});

test('a session keeps its connection and grid when only its window\'s edges change', async () => {
  const t = hubShowingSession();
  const painted = t.frames.length;
  t.send({ type: 'resize-window', windowId: HUB, viewport: unbordered(552, 452) });
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(t.clients[1].stopped, false);
  assert.equal(t.clients[1].viewport, undefined, 'no new grid negotiated');
  assert.equal(t.clients.length, 2);
  assert.equal(t.frames.length, painted);

  // Back in the list, the hub takes the padding the shell answers with.
  t.input('double-click');
  t.answerHeight(unbordered(552, 260));
  assert.deepEqual(t.textAt('Terminal'), [6, 2]);
});

test('the shell host resizes the surface before answering with the new viewport', async () => {
  const worker = { posted: [], postMessage(message) { this.posted.push(message); } };
  const surfaces = [];
  const windows = [];
  let renders = 0;
  let foreground;
  const load = loader({ global: { isIOS: false }, setTimeout, clearTimeout, Promise }, {
    '../../graphics/image': {},
    './chrome-layer': { windowIcon() {} },
    '../../assistant/tool-registry': { toolRegistry: { removeAppTools() {} } },
    './geometry': { appViewport: (mode) => (mode === 'max' ? MAX : MIN) },
    '../../native/frame-timings': {},
    './worker-state': {},
    './shell': { shell: {
      registerWindow: (window) => windows.push(window),
      getWindows: () => windows,
      foregroundWindow: () => foreground,
      isWindowFocused: () => true,
    } },
  });
  const { WorkerAppHost } = load('app/ui/shell/worker-window.ts');
  let finishConfigure = () => {};
  const host = new WorkerAppHost({
    appId: 'terminal', worker,
    configureSurface: (surfaceId, visible, heightMode) => {
      surfaces.push({ surfaceId, visible, heightMode });
      return heightMode === 'min' ? Promise.resolve() : new Promise((resolve) => { finishConfigure = resolve; });
    },
    requestShellRender: () => { renders++; },
    removeSurface() {},
  });
  worker.onmessage({ data: { type: 'worker-ready' } });
  const window = host.openWindow({ windowId: HUB, title: 'Terminal', iconLetter: 'T' });
  foreground = window;
  await tick();
  worker.posted.length = 0;
  renders = 0;

  worker.onmessage({ data: { type: 'set-height-mode', windowId: HUB, heightMode: 'max' } });
  assert.equal(window.heightMode, 'max', 'the chrome reads the band from here');
  const configured = surfaces[surfaces.length - 1];
  assert.equal(configured.heightMode, 'max');
  assert.equal(configured.visible(), true, 'asked late: the window may have lost the foreground');
  foreground = undefined;
  assert.equal(configured.visible(), false);
  foreground = window;
  await tick();
  assert.deepEqual(worker.posted, [], 'no answer before the surface is ready');

  finishConfigure();
  await tick();
  assert.deepEqual(worker.posted.map((message) => [message.type, message.viewport]), [['resize-window', MAX]]);
  assert.equal(renders, 1);

  // Any later relayout (a switcher height change) keeps the new band.
  worker.posted.length = 0;
  window.relayout();
  assert.deepEqual(worker.posted.map((message) => message.viewport), [MAX]);

  // Unchanged band: still answered, so the worker can always wait on it.
  worker.posted.length = 0;
  worker.onmessage({ data: { type: 'set-height-mode', windowId: HUB, heightMode: 'min' } });
  await tick();
  worker.onmessage({ data: { type: 'set-height-mode', windowId: HUB, heightMode: 'min' } });
  await tick();
  assert.deepEqual(worker.posted.map((message) => message.viewport), [MIN, MIN]);

  // A closed window is not touched again.
  window.close();
  const count = surfaces.length;
  worker.onmessage({ data: { type: 'set-height-mode', windowId: HUB, heightMode: 'max' } });
  await tick();
  assert.equal(surfaces.length, count);
});
