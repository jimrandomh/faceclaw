const test = require('node:test');
const assert = require('node:assert/strict');
const { shellEnv } = require('./helpers/shell-env.cjs');

const ICON_SIZE = 24;
const ICON_VALUE = 137;

/** A shell with two notifications waiting; counts how often their icons are read. */
function env(settings) {
  const reads = { icons: 0 };
  let GrayImage;
  const it = shellEnv({ settings, native: {
    'native/notification-icons': {
      ALL_NOTIFICATIONS: 128,
      readActiveNotifications: () => [],
      readActiveNotificationIcons: (max) => {
        reads.icons++;
        const keys = ['mail', 'chat'].slice(0, max);
        return { keys, stale: false, icons: keys.map(() => {
          const icon = new GrayImage(ICON_SIZE, ICON_SIZE, 0);
          icon.fillRect(0, 0, ICON_SIZE, ICON_SIZE, ICON_VALUE);
          return icon;
        }) };
      },
      onAndroidNotificationsChanged: () => () => {},
    },
  } });
  ({ GrayImage } = it.load('graphics/image'));
  const { flattenPlanes } = it.load('graphics/plane');
  /** Pixels of notification icon on the shell surface. */
  it.iconPixels = () => flattenPlanes(it.shell.paintSurface(), { width: 640, height: 480 }).withDrawsBaked()
    .pixels.filter((value) => value === ICON_VALUE).length;
  return Object.assign(it, { reads });
}

for (const position of ['left', 'bottom', 'popup']) {
  test(`notification icons show by default, and are neither drawn nor read when off (switcher ${position})`, () => {
    const on = env({ 'display.appSwitcherPosition': position });
    assert.ok(on.iconPixels() > 0);
    assert.equal(on.shell.showsNotifications(), true);

    const off = env({ 'display.appSwitcherPosition': position, 'display.statusBarNotificationIcons': false });
    assert.equal(off.iconPixels(), 0);
    assert.equal(off.reads.icons, 0);
  });
}

test('with the icons off, only a popup makes the shell repaint for a notification', () => {
  const { shell } = env({ 'display.statusBarNotificationIcons': false });
  assert.equal(shell.showsNotifications(), false);
  shell.showAlert('Hello');
  assert.equal(shell.showsNotifications(), true);
});

test('turning the setting off repaints the shell', async () => {
  const it = env({});
  let renders = 0;
  it.shell.configure({ ...it.shell.config, requestShellRender: () => { renders++; } });
  it.load('ui/dashboard-settings').statusBarNotificationIconsSetting.set(false);
  // Settings listeners hear of a change once the store is done with it.
  await new Promise((resolve) => setTimeout(resolve));
  assert.equal(renders, 1);
});
