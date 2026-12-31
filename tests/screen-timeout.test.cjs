const test = require('node:test');
const assert = require('node:assert/strict');
const { shellEnv } = require('./helpers/shell-env.cjs');

const SECOND = 1000;

function env(settings, globals) {
  let screenTimeoutMs = () => null;
  const it = shellEnv({ settings, globals, config: { getScreenTimeoutMs: (appInUse) => screenTimeoutMs(appInUse) } });
  ({ screenTimeoutMs } = it.load('ui/dashboard-settings'));
  /** Whether the display has gone dark `seconds` after now without input. */
  it.sleepsAfter = (seconds) => it.shell.applyScreenTimeout(Date.now() + seconds * SECOND);
  it.settings = it.load('ui/dashboard-settings');
  return it;
}

test('the display times out after 10 s when set to, in an app as well', async () => {
  const { openApp, send, sleepsAfter, shell } = env({ 'display.screenTimeout': '10s' });
  openApp('notes');
  await send('click');
  assert.equal(sleepsAfter(9), false);
  assert.equal(sleepsAfter(10), true);
  assert.equal(shell.isScreenOn(), false);
});

test('set to, an app in use stays on for a minute after the last input', async () => {
  const { openApp, send, sleepsAfter } = env({ 'display.screenTimeout': '10s', 'display.stayOnInUse': true });
  openApp('notes');
  await send('scroll-down');
  assert.equal(sleepsAfter(59), false);
  assert.equal(sleepsAfter(60), true);
});

test('typing on a Bluetooth keyboard counts as using the app', () => {
  const { openApp, shell, sleepsAfter } = env({ 'display.screenTimeout': '10s', 'display.stayOnInUse': true });
  openApp('notes').handleKeyEvent = () => {};
  shell.receiveKeyEvent({ phase: 'down' });
  assert.equal(sleepsAfter(59), false);
});

test('a glance, the app switcher and the launcher keep the plain timeout', async () => {
  const { openApp, send, sleepsAfter, shell } = env({ 'display.screenTimeout': '10s', 'display.stayOnInUse': true });
  await send('scroll-down');
  assert.equal(sleepsAfter(10), true, 'launcher');

  openApp('notes');
  shell.wake('window');
  await send('click');
  shell.yieldFocusToSidebar();
  assert.equal(sleepsAfter(10), true, 'app switcher');

  shell.wake('window');
  assert.equal(sleepsAfter(10), true, 'woken, only looked at');
});

test('a timeout longer than a minute, or none, is left as it is', async () => {
  const long = env({ 'display.screenTimeout': '3m', 'display.stayOnInUse': true });
  long.openApp('notes');
  await long.send('click');
  assert.equal(long.sleepsAfter(179), false);
  assert.equal(long.sleepsAfter(180), true);

  const never = env({ 'display.screenTimeout': 'never', 'display.stayOnInUse': true });
  assert.equal(never.sleepsAfter(24 * 60 * 60), false);
});

test('defaults are as before: 30 s on Android, never on iPhone, and no longer time in apps', () => {
  assert.equal(env({}).settings.screenTimeoutMs(true), 30 * SECOND);
  assert.equal(env({}, { isIOS: true }).settings.screenTimeoutMs(true), null);
});
