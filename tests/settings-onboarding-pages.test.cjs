const test = require('node:test');
const assert = require('node:assert/strict');
const { appLoader, shellEnv } = require('./helpers/shell-env.cjs');

// A TTF renderer without a rasterizer: every character is half the size wide, with no ink.
const ADVANCE_UNITS = 64;
const fontRenderer = {
  canLoadFont: () => true,
  getFontName: () => 'Roboto',
  getFontMetrics: (_path, size) => `${size} ${Math.round(size / 5)} 0`,
  measureTextExact: (_path, text, size) => (text.length * size) / 2,
  renderGlyphCell: (_path, size) => { const cell = Buffer.alloc(10); cell.writeUInt16LE((size / 2) * ADVANCE_UNITS, 0); return new Uint8Array(cell); },
};
const installedFonts = {
  ensurePreinstalledFonts() {}, getInstalledFont: () => null, listInstalledFonts: () => [], isPreinstalledFont: () => true,
  installedFontPath: (file) => `/fonts/${file}`,
};
const noop = { submitFrame: async () => {}, setSurfaceVisible() {}, removeSurface() {}, reconfigureSurface() {}, onClosed() {} };
/** Bookkeeping the onboarding does by itself, not a choice of the wearer's. */
const PROGRESS_KEY = /^onboarding\./;
/** Asked too, but a plain list in Settings > Privacy. */
const DATA_COLLECTION_KEY = 'privacy.dataCollection';

/** The shell with real fonts and settings, windows laid out again on every setting change as the phone does. */
function env(settings = {}) {
  const uiFonts = {};
  const native = { 'native/font-renderer': { fontRenderer }, 'graphics/installed-fonts': installedFonts, 'graphics/ui-fonts': uiFonts };
  const e = shellEnv({ settings, globals: { isIOS: true }, native });
  // The real UI fonts, over the same stored settings.
  delete native['graphics/ui-fonts'];
  Object.assign(uiFonts, appLoader({ ...native, 'native/settings-store': e.load('native/settings-store') }, { isIOS: true })('graphics/ui-fonts'));
  const written = new Set();
  e.load('native/settings-store').onSettingsStoreChanged((key) => {
    written.add(key);
    for (const window of e.shell.getWindows()) window.relayout?.();
  });
  const { noopLayerActions } = e.load('ui/layers');
  const actions = { ...noopLayerActions };
  const openSettings = () => {
    const app = e.load('apps/settings/settings-app').createSettingsAppWindow({ actions, ...noop });
    e.shell.registerWindow(app.window);
    e.shell.focusWindow('settings');
    return app;
  };
  /** Open the row called `label` in a section. */
  const openRow = async (app, section, label) => {
    const items = e.load('ui/dashboard/settings-menus').createSettingsPanelLayer().sections.find((entry) => entry.label === section).items;
    const index = items.findIndex((item) => item.label === label);
    assert.ok(index >= 0, `${section} has ${label}`);
    app.focusSection(section);
    await e.send('click', ...Array(index).fill('scroll-down'), 'click');
  };
  return { ...e, actions, written, openSettings, openRow, settings: e.load('ui/dashboard-settings'), geometry: e.load('ui/shell/geometry') };
}

const ONBOARDING_ROWS = [
  ['Display', 'Display mode'], ['Customization', 'Depth'], ['Customization', 'Text size'], ['Customization', 'App switcher position'],
];

test('Settings can change every display choice the onboarding asks', async () => {
  const onboarding = env({ 'display.uiFont2': JSON.stringify({ kind: 'ttf', file: 'Roboto-Regular.ttf', size: 14 }) });
  onboarding.shell.registerWindow(onboarding.load('apps/onboarding/onboarding-app')
    .createOnboardingAppWindow({ actions: onboarding.actions, ...noop }).window);
  onboarding.shell.focusWindow('onboarding');
  const open = () => onboarding.shell.getWindows().some((window) => window.windowId === 'onboarding');
  // Change something on every page, whatever it starts on.
  for (let page = 0; open(); page++) {
    assert.ok(page < 20, 'the onboarding ends');
    await onboarding.send('scroll-down', 'click');
  }
  const asked = [...onboarding.written].filter((key) => !PROGRESS_KEY.test(key) && key !== DATA_COLLECTION_KEY);
  assert.ok(asked.includes('display.uiDepth') && asked.includes('display.layout') && asked.length >= 4, asked.join());

  const e = env();
  for (const [section, label] of ONBOARDING_ROWS) {
    const app = e.openSettings();
    await e.openRow(app, section, label);
    await e.send('scroll-up', 'click');
    e.shell.closeWindow('settings');
  }
  for (const key of asked) assert.ok(e.written.has(key), `Settings can't change ${key}`);
});

test('the display rows open whatever the display mode and app switcher', async () => {
  for (const layout of ['band-middle', 'tall', 'fullscreen']) {
    for (const position of ['left', 'right', 'bottom', 'popup']) {
      const e = env({ 'display.layout': layout, 'display.appSwitcherPosition': position });
      const app = e.openSettings();
      const { stack } = app.inProcess;
      const base = stack.layers.length;
      for (const [section, label] of ONBOARDING_ROWS) {
        // A side app switcher uses the margins depth needs.
        if (label === 'Depth' && (position === 'left' || position === 'right')) continue;
        await e.openRow(app, section, label);
        assert.equal(stack.layers.length, base + 1, `${label} opens in ${layout}, ${position}`);
        await e.send('swipe-left');
        assert.equal(stack.layers.length, base, `${label} closes`);
      }
      assert.deepEqual([...e.written], [], 'looking changes nothing');
    }
  }
});

test('Depth moves the display as it scrolls', async () => {
  const e = env({ 'display.uiDepth': '16' });
  const app = e.openSettings();
  await e.openRow(app, 'Customization', 'Depth');
  const seen = [];
  for (const gesture of ['scroll-down', 'swipe-down', 'swipe-up']) {
    await e.send(gesture);
    seen.push(e.geometry.uiDepth('settings'));
  }
  assert.deepEqual(seen, [32, 48, 32]);
  // Watch swipes: left goes back, keeping the depth.
  await e.send('swipe-left');
  assert.equal(app.inProcess.stack.layers.length, 2);
  assert.equal(e.settings.uiDepthSetting.get(), '32');
});

test('from Settings, pages start on what is set and a tap saves and closes', async () => {
  const e = env({ 'display.appSwitcherPosition': 'left', 'display.uiFont2': JSON.stringify({ kind: 'ttf', file: 'Roboto-Regular.ttf', size: 11 }) });
  const app = e.openSettings();
  const base = app.inProcess.stack.layers.length;
  await e.openRow(app, 'Customization', 'App switcher position');
  await e.send('scroll-down', 'swipe-right');
  assert.equal(e.settings.appSwitcherPositionSetting.get(), 'right', 'one on from Left');
  assert.equal(app.inProcess.stack.layers.length, base);
  // A size out of the onboarding's range is listed, so opening the page and tapping keeps it.
  await e.openRow(app, 'Customization', 'Text size');
  await e.send('click');
  const { getUiFontSelection } = e.load('graphics/ui-fonts');
  assert.equal(getUiFontSelection().size, 11);
  await e.openRow(app, 'Customization', 'Text size');
  await e.send('scroll-down', 'click');
  assert.deepEqual({ ...getUiFontSelection() }, { kind: 'ttf', file: 'Roboto-Regular.ttf', size: 12 });
});
