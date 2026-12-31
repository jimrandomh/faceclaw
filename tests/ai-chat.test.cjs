const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { bordered, unbordered, edged } = require('./helpers/viewport.cjs');

function load(file, deps, globals = {}) {
  const exports = {};
  const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  vm.runInNewContext(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText, { exports, console, setTimeout, clearTimeout, ...globals, require(name) {
    assert.ok(name in deps, `Unexpected import ${name} in ${file}`);
    return deps[name];
  } });
  return exports;
}
const callbacks = () => ({ onTextDelta() {}, onToolActivity() {}, onTurnDone() {}, onError() {} });
const config = (model = 'terra', effort = 'low') => ({ kind: 'direct', llm: {
  provider: model === 'sonnet' ? 'anthropic' : 'openai', selection: model, model, effort, apiKey: 'secret-key',
} });
function sessions() {
  const turns = [];
  let synchronousError = false;
  const { AssistantSession } = load('app/assistant/session.ts', {
    '../prompts': { ASSISTANT_SYSTEM_PROMPT_BASE: '', buildAssistantSystemPrompt: () => '', describeAssistantContext: () => '' },
    './bridge-client': { assistantBridge: {} },
    './direct-backend': { DirectAssistantBackend: class { runTurn(options) {
      const turn = { ...options, cancelled: false };
      turns.push(turn);
      if (synchronousError) options.callbacks.onError('failed');
      return { cancel() { turn.cancelled = true; } };
    } } },
    './tool-registry': { toolRegistry: { listTools: () => [] } },
  });
  function done(text) {
    const turn = turns.at(-1);
    turn.messages.push({ role: 'assistant', content: text });
    turn.callbacks.onTextDelta(text, text);
    turn.callbacks.onTurnDone({ stopReason: 'end_turn' });
  }
  return { AssistantSession, turns, done, setError() { synchronousError = true; } };
}
function conversations(saved = '') {
  const env = sessions();
  const { AssistantConversations } = load('app/assistant/conversations.ts', {
    './session': { AssistantSession: env.AssistantSession },
    './models': { supportedAssistantModel: value => value, ASSISTANT_MODEL_VALUES: ['auto', 'terra', 'sonnet'] },
  });
  let stored = '';
  const store = new AssistantConversations((model, effort) => config(model, effort), () => 'terra', (value) => { stored = value; }, saved);
  return { ...env, store, saved: () => stored };
}

test('voice and chat reuse selected history; sessions isolate context and persist without credentials', () => {
  const env = conversations();
  const firstId = env.store.current().id;
  const voice = env.store.ensureSession();
  voice.sendUtterance('Remember the blue door', {}, callbacks());
  assert.equal(env.store.create(), false);
  env.done('I will remember.');
  const chat = env.store.ensureSession();
  assert.equal(chat, voice);
  chat.sendUtterance('What color?', {}, callbacks());
  assert.equal(env.turns.at(-1).messages[0].content, 'Remember the blue door');
  assert.equal(chat.transcript[1].text, 'I will remember.');
  env.done('Blue.');
  assert.ok(env.store.create());
  env.store.ensureSession().sendUtterance('A separate topic', {}, callbacks());
  assert.equal(env.turns.at(-1).messages.length, 1);
  env.done('New topic.');
  assert.ok(env.store.select(firstId));
  assert.equal(env.store.ensureSession(), voice);
  const restored = conversations(env.saved());
  assert.equal(restored.store.current().id, firstId);
  assert.equal(restored.store.ensureSession().transcript.at(-1).text, 'Blue.');
  assert.equal(env.saved().includes('secret-key'), false);
  restored.store.ensureSession().sendUtterance('Continue after restart', {}, callbacks());
  assert.equal(restored.turns.at(-1).messages[0].content, 'Remember the blue door');
});

test('model and effort changes retain transcript and apply only to the chosen session', () => {
  const env = conversations();
  const original = env.store.current().id;
  env.store.ensureSession().sendUtterance('hello', {}, callbacks());
  assert.equal(env.store.configure('sonnet', 'high'), false);
  env.done('hi');
  env.store.configure('sonnet', 'high');
  env.store.ensureSession().sendUtterance('follow up', {}, callbacks());
  assert.equal(env.turns.at(-1).provider, 'anthropic');
  assert.equal(env.turns.at(-1).effort, 'high');
  assert.equal(env.turns.at(-1).messages[0].content, 'hello');
  env.done('still here');
  env.store.create();
  assert.equal(env.store.current().model, 'terra');
  assert.equal(env.store.current().reasoning, 'default');
  env.store.select(original);
  assert.equal(env.store.current().reasoning, 'high');
});

test('cancelled tools and late callbacks cannot mutate the next turn or its history', () => {
  const env = sessions();
  const session = new env.AssistantSession(config());
  session.sendUtterance('first', {}, callbacks());
  const old = env.turns[0];
  old.callbacks.onTextDelta('partial', 'partial');
  session.cancel();
  session.sendUtterance('second', {}, callbacks());
  old.messages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'old', content: 'late' }] });
  old.callbacks.onTextDelta('late', 'late');
  old.callbacks.onTurnDone({ stopReason: 'end_turn' });
  assert.equal(session.isTurnActive(), true);
  assert.equal(session.transcript[1].text, 'partial');
  assert.equal(JSON.stringify(env.turns[1].messages).includes('tool_result'), false);
  env.done('new answer');
  assert.equal(session.isTurnActive(), false);
});

test('tool names are sanitized, shortened to 64 characters, kept distinct, and mapped back', () => {
  const env = sessions();
  const pkg = 'com.example.some-long-developer-name.evenhub';
  const names = ['glasses.get_state', `app.${pkg}.set_metronome_tempo_and_signature`,
    `app.${pkg}.set_metronome_tempo_and_signature_v2`, 'a.b', 'a_b'];
  const registry = { listTools: () => names.map(name => ({ name, description: '', inputSchema: { type: 'object' } })) };
  const session = new env.AssistantSession(config(), registry);
  session.sendUtterance('hi', {}, callbacks());
  const turn = env.turns.at(-1);
  const apiNames = turn.buildTools().map(tool => tool.name);
  assert.equal(apiNames[0], 'glasses_get_state');
  assert.ok(apiNames.every(name => /^[a-zA-Z0-9_-]{1,64}$/.test(name)), apiNames.join(', '));
  assert.equal(new Set(apiNames).size, names.length);
  assert.match(apiNames[1], /^app_com_example_/);
  assert.match(apiNames[1], /tempo_and_signature$/);
  assert.deepEqual(apiNames.slice(3), ['a_b', 'a_b_2']);
  assert.deepEqual(apiNames.map(turn.resolveToolName), names);
  // The same canonical name shortens the same way on the next turn.
  assert.deepEqual(turn.buildTools().map(tool => tool.name), apiNames);
});

test('synchronous provider errors do not leave a permanently active turn', () => {
  const env = sessions(); env.setError();
  const session = new env.AssistantSession(config());
  session.sendUtterance('hello', {}, callbacks());
  assert.equal(session.isTurnActive(), false);
  assert.equal(session.status, 'failed');
});

function draftEnv({ prepare = async () => true, start = async () => {}, stop = () => {}, initialStatus = 'Ready' } = {}) {
  const transcripts = new Set(), statuses = new Set(), timers = new Map();
  const sent = [];
  let starts = 0, stops = 0, mic = false, timerId = 0;
  const { VoiceDraft } = load('app/apps/ai-chat/voice-draft.ts', {
    '../../native/voice-control': { voiceControlBridge: {
      onTranscript(cb) { transcripts.add(cb); return () => transcripts.delete(cb); },
      onStatus(cb) { statuses.add(cb); cb({ status: initialStatus }); return () => statuses.delete(cb); },
    } },
    '../../ui/shell/voice-activity': { voiceActivity: { setActive(value) { mic = value; } } },
  }, {
    setTimeout(cb) { timers.set(++timerId, cb); return timerId; },
    clearTimeout(id) { timers.delete(id); },
  });
  const draft = new VoiceDraft({ startVoiceCapture: async () => { starts++; await start(); }, stopVoiceCapture: () => { stops++; return stop(); } }, prepare, () => {}, (text) => sent.push(text));
  return { draft, sent, starts: () => starts, stops: () => stops, mic: () => mic,
    transcript(text, isFinal = false) { for (const cb of [...transcripts]) cb({ text, isFinal }); },
    status(status) { for (const cb of [...statuses]) cb({ status }); },
    timeout() { for (const cb of [...timers.values()]) cb(); },
    subscriptions: () => transcripts.size + statuses.size,
  };
}

test('hold displays partials, release waits for final and sends exactly once', async () => {
  const env = draftEnv();
  await env.draft.start();
  env.transcript('hello');
  assert.equal(env.draft.text, 'hello');
  assert.deepEqual(env.sent, []);
  env.draft.release();
  assert.equal(env.stops(), 1);
  env.transcript('hello world', true);
  env.timeout();
  env.transcript('duplicate', true);
  assert.deepEqual(env.sent, ['hello world']);
  assert.equal(env.subscriptions(), 0);
  assert.equal(env.mic(), false);
});

test('release before permission resolves never starts a microphone', async () => {
  let ready;
  const env = draftEnv({ prepare: () => new Promise((resolve) => { ready = resolve; }) });
  const start = env.draft.start();
  env.draft.release(); ready(true); await start;
  assert.equal(env.starts(), 0);
  assert.equal(env.draft.active, false);
  assert.deepEqual(env.sent, []);
});

test('chat waits past its fallback deadline for native recognition', async () => {
  let complete;
  const stopped = new Promise(resolve => { complete = resolve; });
  const env = draftEnv({ stop: () => stopped });
  await env.draft.start();
  env.transcript('first segment');
  env.draft.release(); env.timeout();
  assert.deepEqual(env.sent, []);
  assert.equal(env.draft.phase, 'finishing');
  env.transcript('first segment and the rest', true);
  complete(); await stopped; env.timeout();
  assert.deepEqual(env.sent, ['first segment and the rest']);
});

test('a cancelled chat capture cannot finish a newer capture when native stop resolves', async () => {
  let complete;
  const stopped = new Promise(resolve => { complete = resolve; });
  const env = draftEnv({ stop: () => stopped });
  await env.draft.start();
  env.draft.release(); env.draft.cancel();
  await env.draft.start();
  env.transcript('new speech');
  complete(); await stopped; env.timeout();
  assert.deepEqual(env.sent, []);
  assert.equal(env.draft.phase, 'listening');
  env.draft.cancel();
});

test('release during async mic startup stops capture after it starts', async () => {
  let started;
  const env = draftEnv({ start: () => new Promise((resolve) => { started = resolve; }) });
  const pending = env.draft.start();
  await new Promise(setImmediate);
  env.transcript('quick message');
  env.draft.release(); started(); await pending;
  assert.equal(env.stops(), 1);
  env.timeout();
  assert.deepEqual(env.sent, ['quick message']);
});

test('empty capture, rejection and closing never submit stale speech', async () => {
  for (const cancel of ['empty', 'rejection', 'close']) {
    const env = draftEnv({ initialStatus: 'old error' });
    await env.draft.start();
    assert.equal(env.starts(), 1);
    if (cancel !== 'empty') env.transcript('should not send');
    if (cancel === 'rejection') env.status('Ignored — not your enrolled voice');
    if (cancel === 'close') env.draft.cancel();
    env.draft.release(); env.timeout(); env.transcript('late', true);
    assert.deepEqual(env.sent, []);
    assert.equal(env.subscriptions(), 0);
  }
});

// Settings > Gestures > Wake, as it reads on a fresh install (the Glanceboard is the controller's to show), plus Listen until.
const DEFAULT_WAKE = { 'double-tap': 'switcher', hold: 'glanceboard', 'short-then-long': 'glanceboard', listenUntil: 'release' };

// Settings > Gestures, above the Wake group: what a long press does with the display on.
const DEFAULT_LONG_PRESS = { action: 'voice-input', listenUntil: 'release' };

function shellEnv({ wakeAction = 'voice-input', skipConfirmation = false, wake = DEFAULT_WAKE, longPress = DEFAULT_LONG_PRESS } = {}) {
  const gestures = load('app/ui/gestures.ts', {});
  const wakeGestureRules = require('../.test-build/app/g2/wake-gestures.js');
  class Image { constructor(width = 576, height = 260) { this.width = width; this.height = height; } }
  const images = { GrayImage: Image, G2_LENS_WIDTH: 640, G2_LENS_HEIGHT: 480 };
  const timings = { spanCurrent: (_, fn) => fn(), span: (_, __, fn) => fn(), spanAsync: (_, __, fn) => fn(),
    startFrame: () => 0, annotateFrame() {}, finishFrame() {}, runWithFrame: (_, fn) => fn() };
  const layers = load('app/ui/layers.ts', {
    './viewport': require('../.test-build/app/ui/viewport.js'),
    '../graphics/image': images, '../graphics/plane': { dimPlanes: (planes) => planes },
    '../native/frame-timings': timings, './gestures': gestures,
    '../graphics/screen-size': { screenWidth: () => 640, screenHeight: () => 480 },
  });
  class Menu {
    constructor(title, items) { this.title = title; this.items = items; this.selectedIndex = 0; }
    selectItem(index) { this.selectedIndex = index; return this; }
    paint(_ctx, below) { return below(); }
    async handleInput(event, ctx) {
      if (event.type === 'double-click') ctx.stack.pop();
      if (event.type === 'click') await this.items[this.selectedIndex].onSelect(ctx, this);
    }
  }
  // The window's context menu: which column has input, and the System entry picked.
  class ContextMenu {
    constructor(title, appItems, entries, onSystemAction) {
      Object.assign(this, { title, appItems, entries, onSystemAction, column: appItems.length ? 'app' : 'system' });
    }
    paint(_ctx, below) { return below(); }
    handleInput(event, ctx) {
      if (event.type === 'double-click') ctx.stack.pop();
      if (event.type === 'long-press' || event.type === 'short-then-long-press') this.column = this.column === 'app' ? 'system' : 'app';
    }
    pick(ctx, action) { ctx.stack.pop(); this.onSystemAction(action); }
  }
  // The shell's timers (the context-menu fallback), run by hand.
  const timers = [];
  const clock = {
    setTimeout: (run) => { const timer = { run }; timers.push(timer); return timer; },
    clearTimeout: (timer) => { const index = timers.indexOf(timer); if (index >= 0) timers.splice(index, 1); },
  };
  const systemMenu = load('app/ui/system-menu.ts', { '../native/settings-store': { getStringSetting: (_key, fallback) => fallback } });
  const voiceDialogs = [];
  const settings = { wakeWordActionSetting: { get: () => wakeAction }, brightnessSetting: { get: () => 'auto' },
    assistantSkipConfirmationSetting: { get: () => skipConfirmation } };
  const { shell, rawInputEventToInputEvent } = load('app/ui/shell/shell.ts', {
    '../../graphics/shell-scene': { encodeShellScene: () => new Uint8Array([0, 0]) },
    '../../native/frame-timings': { runWithFrame: (frameId, fn) => fn(), spanCurrent: (name, fn) => fn() },
    '../../graphics/image': images, '../../graphics/plane': {}, '../../graphics/textwrap': {}, '../../graphics/ui-fonts': {}, '../../g2/events': load('app/g2/events.ts', {}),
    '../gestures': gestures, '../layers': layers, '../menu': { MenuLayer: Menu },
    '../input-monitor': load('app/ui/input-monitor.ts', {}),
    './voice-input': { VoiceInputLayer: class {
      constructor(options) { this.options = options; voiceDialogs.push(options); }
      startCapture() {}
      handleInput(event) { (this.options.inputs ??= []).push(event.type); }
      pressReleased() { this.options.releases = (this.options.releases ?? 0) + 1; }
      onRemoved() { this.options.onClosed(); }
    } }, './keyboard-input': {}, './voice-activity': { voiceActivity: { setActive() {} } }, './assistant': {},
    '../../assistant/conversations': {}, '../../assistant/models': {}, '../../native/settings-store': {},
    '../notifications': {}, '../dashboard-settings': settings, './ambient-cards': {},
    '../../g2/wake-gestures': require('../.test-build/app/g2/wake-gestures.js'),
    '../wake-gesture-settings': { wakeGestures: () => wake, wakeGestureDestination: (gesture) => wake[gesture],
      wakeListenUntil: (gesture) => wakeGestureRules.listenUntilFor(gesture, wake.listenUntil) },
    '../long-press-settings': { longPressActionSetting: { get: () => longPress.action },
      longPressListenUntilSetting: { get: () => longPress.listenUntil } },
    '../system-menu': systemMenu,
    './chrome-layer': { ShellChromeLayer: class {} }, './modal-layer': {}, './tool-debug-layer': {},
    './brightness-picker-layer': {}, './notification-modal-queue': load('app/ui/shell/notification-modal-queue.ts', {}),
    './notification-popup-timeout': {},
    '../../native/notification-icons': {}, '../../native/notification-sources': {},
    '../../assistant/tool-registry': {}, '../../assistant/date-format': {}, './geometry': {
      sidebarWidth: () => 64, minWindowTop: () => 96, switcherPosition: () => 'left', uiDepth: () => 0,
      screenWidth: () => 640, screenHeight: () => 480,
      appViewportRect: () => ({ x: 64, y: 124, width: 576, height: 260 }),
    },
  }, clock);
  const { createInProcessWindow } = load('app/ui/shell/in-process-window.ts', {
    '../../graphics/image': images, '../../native/frame-timings': timings,
    '../../util/render-freshness': { beginRenderPass() {}, endRenderPass: () => false },
    '../layers': layers,
    '../window-menu': { ContextMenuLayer: ContextMenu, isWindowMenuLayer: (layer) => layer instanceof ContextMenu },
    './chrome-layer': { windowIcon: () => () => null }, './geometry': { appViewport: () => ({ width: 576, height: 260 }), setAppImmersive: () => false },
    './shell': { shell },
  });
  const input = [], menus = [];
  let microphone = false;
  const app = createInProcessWindow({
    appId: 'ai-chat', windowId: 'ai-chat', title: 'AI Chat', iconLetter: 'AI', closeable: true, holdToTalk: true,
    baseLayer: { paint: () => new Image(), handleInput(event) {
      input.push(event.type);
      if (event.type === 'long-press') microphone = true;
      if (event.type === 'long-press-release') microphone = false;
      if (event.type === 'double-click') shell.yieldFocusToSidebar();
    } },
    menuItems: () => [{ label: 'New session', onSelect() {} }],
    onContextMenuOpened() { menus.push('context'); microphone = false; },
    isVoiceCapturing: () => microphone,
    actions: layers.noopLayerActions, submitFrame: async () => {}, setSurfaceVisible() {},
  });
  shell.registerWindow(app.window);
  shell.focusWindow('ai-chat');
  return {
    shell, app, input, menus, voiceDialogs, rawInputEventToInputEvent, microphone: () => microphone,
    event: (type) => gestures.makeInputEvent({ type }),
    // The window's open context menu (null when closed), and the stack context its entries are picked with.
    contextMenu: () => app.stack.topMatches((layer) => layer instanceof ContextMenu) ? app.stack.layers.at(-1) : null,
    windowContext: { stack: app.stack },
    // Let the shell's pending timers (the context-menu fallback) expire.
    runTimers: () => { for (const timer of timers.splice(0)) timer.run(); },
    pendingTimers: () => timers.length,
  };
}

test('wakeword wakes the shared shell, respects its action, and opens only one hands-free assistant dialog', async () => {
  for (const wakeAction of ['off', 'turn-screen-on', 'voice-input']) {
    const env = shellEnv({ wakeAction, skipConfirmation: true });
    env.shell.isAssistantAvailable = () => true;
    env.shell.sleep();
    const event = env.rawInputEventToInputEvent({ kind: 'even-ai', eventType: 1, eventSource: 0 });
    assert.equal(event.type, 'wakeword');
    await env.shell.receiveInput(event);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(env.shell.isScreenOn(), wakeAction !== 'off');
    assert.equal(env.voiceDialogs.length, wakeAction === 'voice-input' ? 1 : 0);
    if (wakeAction === 'voice-input') {
      const options = env.voiceDialogs[0];
      assert.equal(options.handsFree, true);
      assert.equal(options.autoSend, true);
      assert.equal(options.sendTargets[options.defaultTargetIndex].id, 'assistant');
      await env.shell.receiveInput(event);
      assert.equal(env.voiceDialogs.length, 1);
    }
    env.shell.stack.clearToBase();
  }
});

test('a chat window keeps the hold for its microphone; a click or tap-then-hold opens the context menu', async () => {
  const env = shellEnv();
  await env.shell.receiveInput(env.event('long-press'));
  assert.equal(env.microphone(), true);
  assert.equal(env.voiceDialogs.length, 0, 'the chat claims the long press, so Settings > Gestures does not apply');
  await env.shell.receiveInput(env.event('long-press-release'));
  assert.equal(env.microphone(), false);
  assert.deepEqual(env.input, ['long-press', 'long-press-release']);
  await env.shell.receiveInput(env.event('click'));
  assert.deepEqual(env.menus, ['context']);
  assert.equal(env.contextMenu().column, 'app');
  await env.shell.receiveInput(env.event('double-click'));
  assert.equal(env.contextMenu(), null);
  await env.shell.receiveInput(env.event('short-then-long-press'));
  assert.deepEqual(env.menus, ['context', 'context']);
  assert.equal(env.shell.stack.isAtBase(), true, 'the window draws the menu, not the shell');
  assert.equal(env.pendingTimers(), 0, 'the window answered, so the shell does not step in');
  // Its release lands on the menu, not on the chat.
  await env.shell.receiveInput(env.event('long-press-release'));
  assert.deepEqual(env.input, ['long-press', 'long-press-release']);
  await env.shell.receiveInput(env.event('double-click'));
  assert.equal(env.contextMenu(), null);
  await env.shell.receiveInput(env.event('double-click'));
  assert.equal(env.shell.isWindowFocused('ai-chat'), false);
});

test('the context menu opens on the window\'s column, and both hold gestures move between its columns', async () => {
  const env = shellEnv();
  env.app.window.claimsLongPress = undefined;
  // From the app switcher the window takes focus first.
  env.shell.yieldFocusToSidebar();
  await env.shell.receiveInput(env.event('short-then-long-press'));
  assert.equal(env.shell.isWindowFocused('ai-chat'), true);
  const menu = env.contextMenu();
  assert.equal(menu.column, 'app');
  assert.deepEqual(Array.from(menu.entries, (entry) => entry.action), ['close-window', 'focus-switcher', 'voice-input', 'debug']);
  await env.shell.receiveInput(env.event('long-press'));
  assert.equal(menu.column, 'system');
  assert.equal(env.voiceDialogs.length, 0, 'over the open menu a long press is the menu\'s');
  await env.shell.receiveInput(env.event('short-then-long-press'));
  assert.equal(menu.column, 'app');
  assert.equal(env.contextMenu(), menu, 'the same menu, not a second one');
  assert.deepEqual(env.menus, ['context']);
  assert.deepEqual(env.input, []);
});

test('the shell performs the System entry a window\'s context menu hands it', async () => {
  const env = shellEnv();
  env.shell.isAssistantAvailable = () => true;
  await env.shell.receiveInput(env.event('short-then-long-press'));
  env.contextMenu().pick(env.windowContext, 'focus-switcher');
  assert.equal(env.contextMenu(), null);
  assert.equal(env.shell.getFocus(), 'sidebar');
  await env.shell.receiveInput(env.event('short-then-long-press'));
  env.contextMenu().pick(env.windowContext, 'voice-input');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(env.voiceDialogs.length, 1);
  assert.equal(env.voiceDialogs[0].finishOnClick, true);
  env.shell.stack.clearToBase();
  // The transcript was aimed at the window, so focus went back into it.
  assert.equal(env.shell.isWindowFocused('ai-chat'), true);
  await env.shell.receiveInput(env.event('short-then-long-press'));
  env.contextMenu().pick(env.windowContext, 'close-window');
  assert.equal(env.shell.getWindows().length, 0);
});

test('a long press does what Settings > Gestures says, unless the app in front claims it', async () => {
  const held = { heldPress: true, releaseEndsCapture: true, handsFree: false, finishOnClick: true };
  const silence = { heldPress: false, releaseEndsCapture: false, handsFree: true, finishOnClick: false };
  const tap = { heldPress: false, releaseEndsCapture: false, handsFree: false, finishOnClick: true };
  for (const [listenUntil, expected] of [['release', held], ['silence', silence], ['tap', tap]]) {
    const env = shellEnv({ longPress: { action: 'voice-input', listenUntil } });
    env.app.window.claimsLongPress = undefined;
    env.app.window.receiveTextInput = () => {};
    env.shell.isAssistantAvailable = () => true;
    await env.shell.receiveInput(env.event('long-press'));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(env.voiceDialogs.length, 1, listenUntil);
    const options = env.voiceDialogs[0];
    for (const [key, value] of Object.entries(expected)) assert.equal(options[key], value, `${listenUntil} ${key}`);
    // With focus in the window the transcript is aimed at its app.
    assert.equal(options.sendTargets[options.defaultTargetIndex].id, 'app');
    // The dialog hears the release; the window, which never saw the press, does not.
    await env.shell.receiveInput(env.event('long-press-release'));
    assert.equal(options.releases, 1);
    assert.deepEqual(env.input, []);
    assert.deepEqual(env.menus, []);
    env.shell.stack.clearToBase();
    // From the app switcher it is aimed at the assistant, and focus stays put.
    env.shell.yieldFocusToSidebar();
    await env.shell.receiveInput(env.event('long-press'));
    await new Promise(resolve => setImmediate(resolve));
    const fromSwitcher = env.voiceDialogs[1];
    assert.equal(fromSwitcher.sendTargets[fromSwitcher.defaultTargetIndex].id, 'assistant');
    env.shell.stack.clearToBase();
    assert.equal(env.shell.getFocus(), 'sidebar');
  }

  // Set to the context menu, it opens the same menu tap-then-hold does.
  let env = shellEnv({ longPress: { action: 'context-menu', listenUntil: 'release' } });
  env.app.window.claimsLongPress = undefined;
  await env.shell.receiveInput(env.event('long-press'));
  assert.deepEqual(env.menus, ['context']);
  assert.equal(env.contextMenu().column, 'app');
  assert.equal(env.voiceDialogs.length, 0);
  assert.deepEqual(env.input, []);

  // A window that claims the long press gets it, whatever the setting says.
  env = shellEnv();
  env.app.window.claimsLongPress = () => true;
  await env.shell.receiveInput(env.event('long-press'));
  await env.shell.receiveInput(env.event('long-press-release'));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(env.input, ['long-press', 'long-press-release']);
  assert.equal(env.voiceDialogs.length, 0);
  assert.deepEqual(env.menus, []);
});

test('a hold reaches the top voice dialog ahead of app gestures and never falls through another overlay', async () => {
  const env = shellEnv({ longPress: { action: 'context-menu', listenUntil: 'tap' } });
  env.shell.isAssistantAvailable = () => true;
  env.shell.startVoiceInput();
  await new Promise(resolve => setImmediate(resolve));
  const [voice] = env.voiceDialogs;
  env.shell.stack.push({});
  await env.shell.receiveInput(env.event('long-press'));
  await env.shell.receiveInput(env.event('long-press-release'));
  assert.equal(voice.inputs, undefined);
  env.shell.stack.pop();
  await env.shell.receiveInput(env.event('long-press'));
  assert.deepEqual(voice.inputs, ['long-press']);
  env.shell.stack.clearToBase(); // Dismissed before the finger lifted.
  await env.shell.receiveInput(env.event('long-press-release'));
  assert.deepEqual(env.input, []);
  assert.deepEqual(env.menus, []);
});

test('a long press let go while its voice dialog is still opening listens until a tap instead', async () => {
  const env = shellEnv();
  env.app.window.claimsLongPress = undefined;
  let ready;
  env.shell.isAssistantAvailable = () => true;
  env.shell.config.prepareVoiceCapture = () => new Promise(resolve => { ready = resolve; });
  await env.shell.receiveInput(env.event('long-press'));
  await env.shell.receiveInput(env.event('long-press-release'));
  assert.equal(env.voiceDialogs.length, 0);
  ready(true);
  await new Promise(resolve => setImmediate(resolve));
  const [options] = env.voiceDialogs;
  assert.equal(options.heldPress, false);
  assert.equal(options.releaseEndsCapture, false);
  assert.equal(options.finishOnClick, true);
  assert.deepEqual(env.input, []);
});

test('the shell draws the System menu itself for a window that does not answer the context-menu gesture', async () => {
  const env = shellEnv();
  // A worker window: its menu state arrives by message, or (hung) not at all.
  const seen = [];
  let menuOpen = false;
  env.shell.registerWindow({
    appId: 'hung', windowId: 'hung', title: 'Hung', closeable: true, heightMode: 'min',
    handleInput(event) { seen.push(event.type); }, requestRender() {}, contextMenuOpen: () => menuOpen,
  });
  env.shell.focusWindow('hung');
  await env.shell.receiveInput(env.event('short-then-long-press'));
  assert.deepEqual(seen, ['short-then-long-press']);
  assert.equal(env.shell.stack.isAtBase(), true);
  assert.equal(env.pendingTimers(), 1);
  env.runTimers();
  assert.equal(env.shell.stack.isAtBase(), false);
  const fallback = env.shell.stack.layers.at(-1);
  assert.equal(fallback.title, 'System');
  assert.deepEqual(Array.from(fallback.items, (item) => item.label), ['Close window', 'Focus app switcher', 'Voice input', 'Debug']);
  assert.equal(fallback.items[fallback.selectedIndex].label, 'Focus app switcher');
  // The window is told, so a menu of its own that turns up late closes again.
  assert.deepEqual(seen, ['short-then-long-press', 'system-menu-opened']);
  // Neither hold gesture reaches the window under it, and its Close window works.
  await env.shell.receiveInput(env.event('short-then-long-press'));
  await env.shell.receiveInput(env.event('long-press'));
  assert.equal(seen.length, 2);
  assert.equal(env.voiceDialogs.length, 0);
  fallback.selectItem(0);
  await env.shell.stack.handleInput(env.event('click'));
  assert.equal(env.shell.stack.isAtBase(), true);
  assert.ok(!env.shell.getWindows().some((window) => window.windowId === 'hung'));

  // A window that answers in time (a worker's set-window-gestures) is left to it.
  env.shell.registerWindow({
    appId: 'busy', windowId: 'busy', title: 'Busy', closeable: true, heightMode: 'min',
    handleInput() {}, requestRender() {}, contextMenuOpen: () => menuOpen,
  });
  env.shell.focusWindow('busy');
  await env.shell.receiveInput(env.event('short-then-long-press'));
  assert.equal(env.pendingTimers(), 1);
  menuOpen = true;
  env.shell.noteContextMenuOpened('busy');
  assert.equal(env.pendingTimers(), 0);
  assert.equal(env.shell.stack.isAtBase(), true);
});

test('wake gestures from a dark screen go where Settings > Gestures sends them', async () => {
  const env = shellEnv({ wake: { 'double-tap': 'switcher', hold: 'last-app', 'short-then-long': 'glanceboard' } });
  env.shell.sleep();
  // The Glanceboard is the controller's to show: the shell stays asleep. So does it for anything that is no wake gesture.
  for (const type of ['short-then-long-press', 'click', 'scroll-down', 'long-press-release']) {
    await env.shell.receiveInput(env.event(type));
    assert.equal(env.shell.isScreenOn(), false, type);
  }
  // The last app: focus goes to its window, which sees neither the press that woke the screen nor its release.
  await env.shell.receiveInput(env.event('long-press'));
  assert.equal(env.shell.isWindowFocused('ai-chat'), true);
  await env.shell.receiveInput(env.event('long-press-release'));
  assert.deepEqual(env.input, []);
  assert.deepEqual(env.menus, []);
  // The next hold is an ordinary one, release included.
  await env.shell.receiveInput(env.event('long-press'));
  await env.shell.receiveInput(env.event('long-press-release'));
  assert.deepEqual(env.input, ['long-press', 'long-press-release']);
  // The app switcher: awake with focus out of the window.
  env.shell.sleep();
  await env.shell.receiveInput(env.event('double-click'));
  assert.equal(env.shell.isScreenOn(), true);
  assert.equal(env.shell.getFocus(), 'sidebar');
});

test('a display wake is the Double-tap gesture when a double tap caused it, and a wake of the regular UI otherwise', async () => {
  const doubleTapWake = { kind: 'display-wake', eventType: 3, eventSource: 0 };
  const headUpWake = { kind: 'display-wake', eventType: 12, eventSource: 1 };
  const keyWake = { kind: 'display-wake', eventType: -1, eventSource: 0 };
  // Double-tap opens the switcher, a hold the last app: the first of them says where a plain wake lands.
  let env = shellEnv({ wake: { 'double-tap': 'voice', hold: 'last-app', 'short-then-long': 'switcher', listenUntil: 'silence' } });
  env.shell.isAssistantAvailable = () => true;
  assert.equal(env.rawInputEventToInputEvent(doubleTapWake).doubleTap, true);
  for (const raw of [headUpWake, keyWake]) {
    env.shell.sleep();
    const event = env.rawInputEventToInputEvent(raw);
    assert.equal(event.doubleTap, undefined);
    await env.shell.receiveInput(event);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(env.shell.isWindowFocused('ai-chat'), true);
    assert.equal(env.voiceDialogs.length, 0);
  }
  env.shell.sleep();
  await env.shell.receiveInput(env.rawInputEventToInputEvent(doubleTapWake));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(env.shell.isScreenOn(), true);
  assert.equal(env.voiceDialogs.length, 1);
  assert.equal(env.voiceDialogs[0].handsFree, true);
  // Wake-only: one that arrives with the screen on changes nothing.
  env.shell.stack.clearToBase();
  await env.shell.receiveInput(env.rawInputEventToInputEvent(doubleTapWake));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(env.voiceDialogs.length, 1);
  // Set to a Glanceboard that did not show (it is off), the double tap still wakes: the glasses' display is already up.
  env = shellEnv({ wake: { 'double-tap': 'glanceboard', hold: 'switcher', 'short-then-long': 'glanceboard' } });
  env.shell.sleep();
  await env.shell.receiveInput(env.event('double-click'));
  assert.equal(env.shell.isScreenOn(), false, 'an ordinary double-click set to the Glanceboard is not the shell\'s');
  assert.equal(env.shell.applyDisplayWake(env.rawInputEventToInputEvent(doubleTapWake)), true);
  assert.equal(env.shell.getFocus(), 'sidebar');
});

test('a wake gesture set to voice input opens the dialog listening as Listen until says', async () => {
  const held = { heldPress: true, releaseEndsCapture: true, handsFree: false, finishOnClick: true };
  const silence = { heldPress: false, releaseEndsCapture: false, handsFree: true, finishOnClick: false };
  const tap = { heldPress: false, releaseEndsCapture: false, handsFree: false, finishOnClick: true };
  const cases = [
    ['long-press', 'release', held], ['short-then-long-press', 'release', held],
    ['long-press', 'silence', silence], ['long-press', 'tap', tap],
    // A double-tap has no press to let go: it listens until the next choice.
    ['double-click', 'release', silence], ['double-click', 'tap', tap],
  ];
  for (const [gesture, listenUntil, expected] of cases) {
    const env = shellEnv({ wake: { 'double-tap': 'voice', hold: 'voice', 'short-then-long': 'voice', listenUntil } });
    env.shell.isAssistantAvailable = () => true;
    env.shell.sleep();
    await env.shell.receiveInput(env.event(gesture));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(env.shell.isScreenOn(), true);
    assert.equal(env.voiceDialogs.length, 1, `${gesture} ${listenUntil}`);
    const options = env.voiceDialogs[0];
    for (const [key, value] of Object.entries(expected)) assert.equal(options[key], value, `${gesture} ${listenUntil} ${key}`);
    assert.equal(options.sendTargets[options.defaultTargetIndex].id, 'assistant');
    // The dialog hears the release; the window, which never saw the press, does not.
    await env.shell.receiveInput(env.event('long-press-release'));
    assert.equal(options.releases, 1);
    assert.deepEqual(env.input, []);
    env.shell.stack.clearToBase();
  }
});

test('a hold let go while its voice dialog is still opening listens until a tap instead', async () => {
  const env = shellEnv({ wake: { 'double-tap': 'switcher', hold: 'voice', 'short-then-long': 'switcher', listenUntil: 'release' } });
  let ready;
  env.shell.isAssistantAvailable = () => true;
  env.shell.config.prepareVoiceCapture = () => new Promise(resolve => { ready = resolve; });
  env.shell.sleep();
  await env.shell.receiveInput(env.event('long-press'));
  await env.shell.receiveInput(env.event('long-press-release'));
  assert.equal(env.voiceDialogs.length, 0);
  ready(true);
  await new Promise(resolve => setImmediate(resolve));
  const [options] = env.voiceDialogs;
  assert.equal(options.heldPress, false);
  assert.equal(options.releaseEndsCapture, false);
  assert.equal(options.finishOnClick, true);
});

function chatLayerEnv(ownFont) {
  const env = conversations();
  const textwrap = require('../.test-build/app/graphics/textwrap.js');
  const { BdfFont } = require('./helpers/bdf-font.cjs');
  const graphics = require('../.test-build/app/graphics/image.js');
  const font = ownFont ?? BdfFont.parse(fs.readFileSync(path.join(__dirname, '../app/fonts/terminus/ter-u12n.bdf'), 'utf8'));
  let windowOptions;
  const { createAiChatWindow } = load('app/apps/ai-chat/ai-chat-app.ts', {
    '../../graphics/image': graphics, '../../graphics/ui-fonts': { getDefaultSmallFont: () => font },
    '../../graphics/textwrap': textwrap, '../../graphics/rtl-text': require('../.test-build/app/graphics/rtl-text.js'),
    '../../assistant/models': { assistantModelLabel: (s) => s },
    '../../ui/dashboard-settings': { assistantBackendSetting: { get: () => 'direct' } },
    '../../ui/gestures': load('app/ui/gestures.ts', {}), '../../ui/window-menu': {},
    '../../ui/shell/in-process-window': { createInProcessWindow(options) {
      windowOptions = options; return { requestRender() {} };
    } },
    '../../ui/shell/shell': { shell: { getAssistantConversations: () => env.store } },
    './voice-draft': { VoiceDraft: class { active = false; text = ''; status = ''; cancel() {} } },
  });
  createAiChatWindow({ actions: {}, setSurfaceVisible() {}, onClosed() {} });
  const layer = windowOptions.baseLayer;
  // A framed window (8px of padding all round) unless a viewport says otherwise.
  return { ...env, layer, paint: (width = 576, height = 260, viewport = bordered(width, height)) =>
    layer.paint({ stack: { getBaseSize: () => viewport } }) };
}

test('scrollback stays anchored during streaming, follows at the bottom and resets on session switch', () => {
  const env = chatLayerEnv();
  const session = env.store.ensureSession();
  for (let i = 0; i < 20; i++) session.transcript.push({ role: i % 2 ? 'assistant' : 'user', text: `Message ${i}: sample conversation text.` });
  env.paint();
  assert.ok(env.layer.maxFirstLine > 0);
  env.layer.handleInput({ type: 'swipe-up' });
  const first = env.layer.firstLine;
  session.transcript.push({ role: 'assistant', text: 'New streamed text '.repeat(30) });
  env.paint();
  assert.equal(env.layer.firstLine, first);
  for (let i = 0; i < 50; i++) env.layer.handleInput({ type: 'swipe-down' });
  assert.equal(env.layer.firstLine, null);
  env.layer.handleInput({ type: 'scroll-up' });
  env.store.create(); env.paint();
  assert.equal(env.layer.firstLine, null);
});

test('chat paints at both window heights with pending speech pinned beneath history', () => {
  const env = chatLayerEnv();
  env.store.ensureSession().transcript.push({ role: 'user', text: 'Plan my afternoon.' }, {
    role: 'assistant', text: 'You have a meeting at two. There is time for a walk beforehand. '.repeat(8),
  });
  env.layer.draft.active = true;
  env.layer.draft.status = 'Listening... release to send';
  env.layer.draft.text = 'Actually, leave some time to pick up lunch on the way.';
  for (const [width, height] of [[576, 260], [576, 452], [640, 452]]) {
    const image = env.paint(width, height);
    assert.equal(image.width, width); assert.equal(image.height, height);
    assert.equal(image.to8bppBuffer().length, width * height);
    if (process.env.FACECLAW_CHAT_RENDER_DIR) {
      const pixels = image.to8bppBuffer();
      const rgba = new Uint8Array(pixels.length * 4);
      for (let i = 0; i < pixels.length; i++) rgba.set([pixels[i], pixels[i], pixels[i], 255], i * 4);
      const png = require('upng-js').encode([rgba.buffer], width, height, 0);
      fs.writeFileSync(path.join(process.env.FACECLAW_CHAT_RENDER_DIR, `chat-${width}x${height}.png`), Buffer.from(png));
    }
  }
});

test('a Farsi message reads from the right, starting with who said it', () => {
  const lines = [];
  const env = chatLayerEnv({
    lineHeight: 12, measureText: (text) => text.length * 6, getGlyph: () => ({ dwidthX: 6 }),
    drawText: (_image, x, _y, text) => { lines.push({ x, text }); },
  });
  env.store.ensureSession().transcript.push({ role: 'user', text: 'خوب iPhone' }, { role: 'assistant', text: 'Hello خوب' });
  env.paint();
  const { visualLine } = require('../.test-build/app/graphics/rtl-text.js');
  const shown = (text) => String.fromCodePoint(...visualLine(text).map(({ codePoint }) => codePoint)).normalize('NFKC');
  const [farsi, english] = ['You:', 'AI:'].map((name) => lines.find(({ text }) => text.includes(name)));
  assert.equal(shown(farsi.text), `iPhone ${[...'خوب'].reverse().join('')} :You`);
  assert.equal(english.text, 'AI: Hello خوب');
  assert.ok(farsi.x > english.x);
});

test('chat keeps inside the padding of the edges a border runs along, and uses the room where there is none', () => {
  const env = chatLayerEnv();
  const session = env.store.ensureSession();
  for (let i = 0; i < 30; i++) session.transcript.push({ role: i % 2 ? 'assistant' : 'user', text: `Message ${i}: sample conversation text.` });
  // The rows and columns holding any ink, text included.
  const inkBounds = (image) => {
    const baked = image.withDrawsBaked();
    const bounds = { left: Infinity, top: Infinity, right: -1, bottom: -1 };
    for (let y = 0; y < baked.height; y++) for (let x = 0; x < baked.width; x++) {
      if (!baked.getPixel(x, y)) continue;
      bounds.left = Math.min(bounds.left, x); bounds.right = Math.max(bounds.right, x);
      bounds.top = Math.min(bounds.top, y); bounds.bottom = Math.max(bounds.bottom, y);
    }
    return bounds;
  };
  for (const viewport of [
    bordered(576, 260), unbordered(576, 260), edged(576, 260, 'top', 'left'), edged(576, 452, 'bottom', 'right'),
    bordered(476, 155), unbordered(476, 155), edged(640, 480, 'bottom'),
  ]) {
    const { width, height, padding } = viewport;
    const where = JSON.stringify(viewport);
    const ink = inkBounds(env.paint(width, height, viewport));
    assert.ok(env.layer.maxFirstLine > 0, where);
    // The footer's rule starts right at the left padding and the scrollbar hugs the right.
    assert.equal(ink.left, padding.left, where);
    assert.equal(ink.right, width - padding.right - 1, where);
    // The title's line starts at the top padding and the footer's last line ends at the bottom.
    assert.ok(ink.top >= padding.top && ink.top < padding.top + 12, where);
    assert.ok(ink.bottom < height - padding.bottom && ink.bottom >= height - padding.bottom - 12, where);
  }
});
