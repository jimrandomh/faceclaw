const test = require('node:test');
const assert = require('node:assert/strict');
const { shellEnv } = require('./helpers/shell-env.cjs');

const NOTICE_MS = 1500;
const SETTING = 'display.silentMode';

/** The shell with the link to the glasses that the controllers give it; `glasses` counts what they were asked. */
function env(t, options = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const screen = { on: true };
  const e = shellEnv({ ...options, config: { onScreenStateChanged: (on) => { screen.on = on; } } });
  const { SilentModeLink } = e.load('g2/silent-mode');
  const glasses = { released: 0 };
  const link = new SilentModeLink({ release: () => { glasses.released++; }, log() {} });
  const silentModeSetting = e.load('ui/dashboard-settings').silentModeSetting;
  const press = (type, source = 'right-arm') => e.shell.receiveInput(e.makeInputEvent({ type, source }));
  /** What the wearer sees: 'on' or 'off' for the notice, 'dark', or 'ui'. */
  const seen = () => !e.shell.isScreenOn() ? 'dark' : e.shell.silentNotice ? (e.shell.silentNotice.silent ? 'on' : 'off') : 'ui';
  /** Both sides held: the glasses report it, then leave their own silent mode when asked. */
  const holdBothSides = () => { link.report(true); link.report(true); link.report(false); };
  return { ...e, screen, link, glasses, silentModeSetting, press, seen, holdBothSides, wait: ms => t.mock.timers.tick(ms) };
}

test('holding both sides says so and goes dark; holding them again says so and wakes', (t) => {
  const e = env(t);
  e.holdBothSides();
  assert.equal(e.seen(), 'on');
  assert.equal(e.values.get(SETTING), true);
  e.wait(NOTICE_MS);
  assert.equal(e.seen(), 'dark');
  assert.equal(e.screen.on, false);
  e.holdBothSides();
  assert.equal(e.seen(), 'off');
  assert.equal(e.values.get(SETTING), false);
  e.wait(NOTICE_MS);
  assert.equal(e.seen(), 'ui');
  assert.equal(e.screen.on, true);
});

test('from a dark display it still says it went on', (t) => {
  const e = env(t);
  e.shell.sleep();
  e.holdBothSides();
  assert.equal(e.seen(), 'on');
  e.wait(NOTICE_MS);
  assert.equal(e.seen(), 'dark');
});

test('the first side held leaves nothing behind, whichever order the releases come in', async (t) => {
  for (const releaseFirst of [false, true]) {
    const e = env(t);
    e.openApp('terminal').claimsLongPress = () => true;
    await e.press('long-press', 'left-arm');
    if (releaseFirst) await e.press('long-press-release', 'left-arm');
    e.link.report(true);
    if (!releaseFirst) await e.press('long-press-release', 'left-arm');
    await e.press('long-press-release', 'right-arm');
    assert.deepEqual(e.input, ['long-press', 'long-press-release'], 'push to talk ends once');
    assert.equal(e.seen(), 'on');
    e.link.report(false);
    t.mock.timers.reset();
  }
});

test('a popup that was open is gone', async (t) => {
  const e = env(t);
  e.openApp('files');
  e.shell.showAlert('Timer done');
  assert.equal(e.shell.hasOverlay(), true);
  e.holdBothSides();
  assert.equal(e.shell.hasOverlay(), false);
});

test('one side held works as before', async (t) => {
  const e = env(t);
  e.openApp('files').claimsLongPress = () => true;
  await e.press('long-press'); await e.press('long-press-release');
  assert.equal(e.shell.isSilentMode(), false);
  assert.deepEqual(e.input, ['long-press', 'long-press-release']);
});

test('nothing lights the display while silent', async (t) => {
  const e = env(t);
  e.openApp('files');
  e.holdBothSides(); e.wait(NOTICE_MS);
  const attempts = {
    wake: () => e.shell.wake('window'),
    alert: () => e.shell.showAlert('Timer done'),
    notification: () => e.shell.openNotificationModal('key', false),
    'app notification': () => e.shell.postAppNotification({ title: 'x', text: 'y', appId: 'files' }),
    assistant: () => e.shell.sendToAssistant('hello'),
    'voice input': () => e.shell.startVoiceInput(),
    'keyboard dialog': () => e.shell.startKeyboardInput(),
    wakeword: () => e.press('wakeword'),
    'look up': () => e.shell.receiveInput(e.makeInputEvent({ type: 'display-wake' })),
    ...Object.fromEntries(['click', 'scroll-up', 'scroll-down', 'long-press', 'long-press-release', 'short-then-long-press']
      .map(type => [type, () => e.press(type)])),
  };
  for (const [name, attempt] of Object.entries(attempts)) {
    await attempt();
    e.wait(0);
    assert.equal(e.seen(), 'dark', name);
    assert.equal(e.screen.on, false, name);
  }
});

test('trying to wake it shows why it stays dark, from any deliberate source', async (t) => {
  const e = env(t);
  e.holdBothSides(); e.wait(NOTICE_MS);
  for (const source of ['right-arm', 'left-arm', 'ring', 'watch']) {
    await e.press('double-click', source);
    assert.equal(e.seen(), 'on', source);
    // The window under it gets nothing, and asking again doesn't stretch it past one more notice.
    await e.press('click', source);
    assert.equal(e.seen(), 'on', source);
    e.wait(NOTICE_MS);
    assert.equal(e.seen(), 'dark', source);
  }
  await e.shell.receiveInput(e.makeInputEvent({ type: 'display-wake' }));
  assert.equal(e.seen(), 'dark', 'looking up');
  await e.shell.receiveInput(e.makeInputEvent({ type: 'display-wake', doubleTap: true }));
  assert.equal(e.seen(), 'on', 'a double tap that arrives as a wake');
});

test('a notification or alert during the notice does not outlive it', (t) => {
  const e = env(t);
  e.holdBothSides();
  e.shell.showAlert('Timer done'); e.shell.openNotificationModal('key', false);
  assert.equal(e.shell.hasOverlay(), false);
  e.wait(NOTICE_MS);
  assert.equal(e.seen(), 'dark');
});

test('the next gesture cuts "off" short, fingers coming off do not', async (t) => {
  const e = env(t);
  e.holdBothSides(); e.holdBothSides();
  await e.press('long-press-release');
  assert.equal(e.seen(), 'off');
  await e.press('scroll-down');
  assert.equal(e.seen(), 'ui');
  e.wait(NOTICE_MS);
  assert.equal(e.seen(), 'ui', 'its timer went with it');
});

test('the switches turn it off and on without the glasses', (t) => {
  const e = env(t);
  e.silentModeSetting.set(true); e.wait(0);
  assert.equal(e.seen(), 'on');
  e.wait(NOTICE_MS);
  assert.equal(e.seen(), 'dark');
  e.silentModeSetting.set(false); e.wait(0);
  assert.equal(e.seen(), 'off');
  assert.equal(e.shell.isSilentMode(), false);
  assert.equal(e.glasses.released, 0);
});

test('the glasses are asked to leave their own silent mode until they do', (t) => {
  const e = env(t);
  e.link.report(true);
  assert.equal(e.glasses.released, 1);
  e.wait(1000); e.wait(1000);
  assert.equal(e.glasses.released, 3);
  e.link.report(false);
  e.wait(5000);
  assert.equal(e.glasses.released, 3);
  assert.equal(e.shell.isSilentMode(), true, 'leaving theirs is not the wearer ending it');
});

test('glasses that never listen: silent until both sides are held again', (t) => {
  const e = env(t);
  e.link.report(true);
  for (let i = 0; i < 20; i++) e.wait(1000);
  assert.equal(e.glasses.released, 15);
  // Turning it off here can't help then, and must not say it did.
  e.silentModeSetting.set(false); e.wait(0);
  for (let i = 0; i < 20; i++) e.wait(1000);
  assert.equal(e.shell.isSilentMode(), true);
  e.link.report(false);
  assert.equal(e.shell.isSilentMode(), false);
});

test('a restart comes back dark, without a word', (t) => {
  const e = env(t, { settings: { [SETTING]: true } });
  assert.equal(e.shell.isSilentMode(), true);
  assert.equal(e.seen(), 'dark');
  assert.equal(e.screen.on, false);
});

test('a dropped link keeps it, and asks nothing more of the glasses', (t) => {
  const e = env(t);
  e.link.report(true); e.wait(NOTICE_MS);
  const asked = e.glasses.released;
  e.link.reset(); e.wait(5000);
  assert.equal(e.glasses.released, asked);
  assert.equal(e.seen(), 'dark');
  // Still in their own silent mode as they come back: how they were left, not another gesture.
  e.link.report(true);
  assert.equal(e.shell.isSilentMode(), true);
  assert.equal(e.glasses.released, asked + 1);
  e.link.report(false);
  assert.equal(e.shell.isSilentMode(), true);
});

test('silent glasses at the first connection make it silent here', (t) => {
  const e = env(t);
  e.link.report(true);
  assert.equal(e.shell.isSilentMode(), true);
  e.link.report(false);
  assert.equal(e.shell.isSilentMode(), true);
});

test('the notice covers the whole screen in pieces the glasses accept', (t) => {
  const e = env(t);
  const { silentNoticePlanes } = e.load('ui/shell/silent-notice');
  const { flattenPlanes } = e.load('graphics/plane');
  const { screenWidth, screenHeight } = e.load('ui/shell/geometry');
  const planes = silentNoticePlanes(true);
  const image = flattenPlanes(planes);
  assert.deepEqual([image.width, image.height], [screenWidth(), screenHeight()]);
  assert.ok(image.pixels.every(value => value > 0), 'nothing of what is under it shows');
  assert.ok(image.pixels.some(value => value > 100), 'the words are there');
  assert.equal(new Set(planes.map(plane => plane.shellKey)).size, planes.length);
  e.holdBothSides();
  assert.ok(e.shell.paintScene().length > 4);
  e.wait(NOTICE_MS);
  assert.equal(e.shell.paintScene().length, 4, 'an empty scene once dark');
});
