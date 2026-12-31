const test = require('node:test');
const assert = require('node:assert/strict');
const { shellEnv } = require('./helpers/shell-env.cjs');

/** Tilts the hand the way wear-remote.ts does (ask the shell what it means, deliver that) or swipes on the pad. */
function hand(env) {
  const deliver = (kind) => env.shell.receiveInput(env.makeInputEvent(
    kind === 'tilt-right' ? { type: 'swipe-right', source: 'watch', tilted: true } : { type: kind, source: 'watch' }));
  return {
    async tilt(...ways) {
      for (const way of ways) {
        const kind = env.shell.tiltInput(way);
        if (kind) await deliver(kind);
      }
    },
    pad: deliver,
  };
}

const inert = { actions: {}, submitFrame: async () => {}, setSurfaceVisible() {}, removeSurface() {}, reconfigureSurface() {}, onClosed() {} };

function open(env, window) {
  env.shell.registerWindow(window);
  env.shell.focusWindow(window.windowId);
}

/** An in-process window over `baseLayer`, with one entry of its own in the context menu. */
function windowOver(env, baseLayer, chosen = []) {
  const { createInProcessWindow } = env.load('ui/shell/in-process-window');
  const app = createInProcessWindow({ ...inert, appId: 'app', windowId: 'app', title: 'App', iconLetter: 'A', closeable: true, baseLayer,
    menuItems: () => [{ label: 'Own entry', onSelect: () => { chosen.push('Own entry'); } }] });
  open(env, app.window);
  return app;
}

/** Draws nothing and records what it is given. */
function recorder(env, acceptsDirectional, input = []) {
  const { GrayImage } = env.load('graphics/image');
  return { acceptsDirectional, input, handleInput: (event) => { input.push(event.type); },
    paint: (ctx) => new GrayImage(ctx.stack.getBaseSize().width, ctx.stack.getBaseSize().height) };
}

test('a tilt to the right enters a section of Settings, and never presses what is in it', async () => {
  const env = shellEnv(), { tilt, pad } = hand(env), pressed = [];
  const { SettingsPanelLayer, SettingsDescriptionOverlayLayer } = env.load('ui/dashboard/settings-panel');
  const panel = new SettingsPanelLayer([{ label: 'Display', items: [{ label: 'Brightness', onSelect: () => { pressed.push('Brightness'); } }] }]);
  windowOver(env, new SettingsDescriptionOverlayLayer(panel));
  await tilt('right', 'right', 'right');
  assert.deepEqual(pressed, []);
  await pad('swipe-right');
  assert.deepEqual(pressed, ['Brightness'], 'the first tilt did enter, and a swipe on the pad still selects');
});

test('a tilt to the right moves to the System column of the context menu, and never picks from it', async () => {
  const env = shellEnv(), { tilt, pad } = hand(env);
  const { ContextMenuLayer } = env.load('ui/window-menu');
  const app = windowOver(env, recorder(env, true));
  await env.send('short-then-long-press');
  const top = () => app.stack.layers.at(-1), menu = top();
  assert.ok(menu instanceof ContextMenuLayer);
  await tilt('right');
  assert.equal(menu.focusedColumn, 'system');
  // From the entry that leads back to the window's column, on to a System entry.
  await tilt('down', 'right', 'right');
  assert.equal(top(), menu);
  await pad('swipe-right');
  assert.notEqual(top(), menu);
});

test('a tilt to the right starts, stops and removes no timers', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const env = shellEnv(), { tilt, pad } = hand(env);
  const { createTimerAppWindow } = env.load('apps/timer/timer-app');
  const { timerEngine } = env.load('apps/timer/timer-engine');
  open(env, createTimerAppWindow(inert).window);
  const timers = () => timerEngine.state.timers.length;
  await tilt('right');
  await pad('click');
  assert.equal(timers(), 0, 'the first row opens the dial');
  await tilt('right');
  assert.equal(timers(), 0);
  await pad('swipe-right');
  assert.equal(timers(), 1);
  const before = JSON.stringify(timerEngine.state);
  await tilt('right');
  assert.equal(JSON.stringify(timerEngine.state), before, 'the new timer keeps running');
  await pad('swipe-right');
  assert.notEqual(JSON.stringify(timerEngine.state), before);
});

test('an EvenHub app hears no click from a tilt to the right', async () => {
  const env = shellEnv({ native: { 'apps/evenhub/glasses-compat': { needsDisplayWarning: () => false } } }), { tilt, pad } = hand(env), heard = [];
  const { createEvenHubWindow } = env.load('apps/evenhub/evenhub-window');
  const { EvenHubSession } = env.load('apps/evenhub/session');
  const { GrayImage } = env.load('graphics/image');
  const session = Object.assign(Object.create(EvenHubSession.prototype), { page: { containers: [] }, manifest: { packageId: 'com.example.demo', name: 'Demo' },
    attachWindow() {}, paint: ({ width, height }) => new GrayImage(width, height), contextMenuItems: () => [], pushMessage: (_method, message) => { heard.push(message); } });
  open(env, createEvenHubWindow('evenhub:app:1', 'evenhub', session, inert, () => {}, () => {}).window);
  await tilt('right');
  assert.deepEqual(heard, []);
  await pad('swipe-right');
  assert.equal(heard.length, 1);
});

test('an app that takes directions gets the tilt, and one that does not gets nothing', async () => {
  for (const directional of [true, false]) {
    const env = shellEnv(), layer = recorder(env, directional);
    windowOver(env, layer);
    await hand(env).tilt('right');
    assert.deepEqual(layer.input, directional ? ['swipe-right'] : []);
  }
});

test('a tilt goes through the switcher wherever it lies', async () => {
  for (const position of ['left', 'right', 'bottom', 'popup']) {
    const env = shellEnv({ settings: { 'display.appSwitcherPosition': position } }), { tilt } = hand(env);
    env.openApp('files');
    env.openApp('timer');
    env.shell.yieldFocusToSidebar();
    await tilt('up');
    assert.equal(env.shell.foregroundWindow().windowId, 'files', position);
    await tilt('down');
    assert.equal(env.shell.foregroundWindow().windowId, 'timer', position);
    assert.equal(env.shell.getFocus(), 'sidebar');
  }
});

test('only a tilt to the right loses its click', () => {
  const env = shellEnv();
  const { directionalFallback } = env.load('ui/gestures');
  const { WatchGestureType } = env.load('g2/events');
  const meaning = (type, tilted) => directionalFallback({ type, source: 'watch', timestampMs: 0, tilted }).type;
  assert.equal(meaning('swipe-right'), 'click');
  assert.equal(meaning('swipe-right', true), 'swipe-right');
  assert.equal(meaning('swipe-left', true), 'double-click');
  const { rawInputEventToInputEvent } = env.load('ui/shell/shell');
  assert.equal(rawInputEventToInputEvent({ kind: 'watch-gesture', eventType: WatchGestureType.TILT_RIGHT }).tilted, true, 'on Android');
});

test('every key pressed on a paired keyboard is told of, typed or bound, on lit glasses or dark ones', () => {
  const env = shellEnv(), told = [];
  const { keyboardService } = env.load('g2/keyboard/service');
  keyboardService.setHost({ ready: () => true, locked: () => false, wake() {}, gesture: async () => {}, log() {}, shouldReconnect: () => false,
    keyPressed: () => told.push(env.shell.isScreenOn()) });
  const [letterA, arrowRight] = [4, 79];
  for (const lit of [true, false]) {
    if (lit) env.shell.wake('window'); else env.shell.sleep();
    for (const usage of [letterA, arrowRight]) {
      for (const down of [true, false]) keyboardService.translator.handle([{ page: 7, usage, down }]);
    }
  }
  assert.deepEqual(told, [true, true, false, false]);
});
