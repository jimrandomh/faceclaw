const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), vm = require('node:vm'), ts = require('typescript');

// dashboard-settings.ts over an in-memory settings store (as in brightness-curve.test.cjs).
function settingsFixture(store = new Map()) {
  const context = { exports: {}, global: { isIOS: false }, require: id => {
    if (id.includes('settings-store')) return {
      onSettingsStoreChanged() {}, getStringSetting: (k, d) => store.get(k) ?? d,
      setStringSetting: (k, v) => store.set(k, v),
      getBooleanSetting: (k, d) => store.get(k) ?? d, setBooleanSetting: (k, v) => store.set(k, v),
    };
    // The paired glasses' screen: a RayNeo iO's 220 rows, else a G2's 480.
    if (id.includes('screen-size')) return { screenHeight: () => (store.get('deviceType') === 'rayneo-io' ? 220 : 480) };
    if (id.includes('brightness-curve')) return require('../.test-build/app/g2/brightness-curve.js');
    if (id.includes('animation-speed')) return require('../.test-build/app/ui/animation-speed.js');
    return { Layer: class {}, ASSISTANT_MODEL_CHOICES: [] };
  }};
  vm.runInNewContext(ts.transpileModule(fs.readFileSync('app/ui/dashboard-settings.ts', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText, context);
  return context.exports;
}

test('the display mode starts as the middle band, or carries over the old mode and vertical position', () => {
  const layout = (entries) => settingsFixture(new Map(entries)).displayLayoutSetting.get();
  assert.equal(layout([]), 'band-middle');
  assert.equal(layout([['display.verticalPosition', 'upper']]), 'band-high');
  assert.equal(layout([['display.mode', '576x288'], ['display.verticalPosition', 'lower']]), 'band-low');
  assert.equal(layout([['display.mode', '576x480'], ['display.verticalPosition', 'top']]), 'tall');
  assert.equal(layout([['display.mode', '640x480']]), 'fullscreen');
  // Once set, the merged setting is its own.
  const store = new Map([['display.mode', '576x480']]);
  const api = settingsFixture(store);
  api.displayLayoutSetting.set('band-bottom');
  assert.equal(store.get('display.layout'), 'band-bottom');
  assert.equal(api.displayLayoutSetting.get(), 'band-bottom');
});

test('the border starts all around, or as the status line a popup switcher\'s old Window border toggle left', () => {
  const border = (entries) => settingsFixture(new Map(entries)).windowBorderSetting.get();
  assert.equal(border([]), 'all');
  assert.equal(border([['display.appSwitcherPosition', 'popup']]), 'all');
  assert.equal(border([['display.appSwitcherPosition', 'popup'], ['display.windowBorder', true]]), 'all');
  assert.equal(border([['display.appSwitcherPosition', 'popup'], ['display.windowBorder', false]]), 'status');
  // A bottom row's windows had the border whatever the toggle said.
  assert.equal(border([['display.windowBorder', false]]), 'all');
  // Once set, the setting is its own, for either switcher.
  const store = new Map([['display.appSwitcherPosition', 'popup'], ['display.windowBorder', false]]);
  const api = settingsFixture(store);
  assert.equal(api.windowBorderSetting.displayValue(), 'Status line');
  api.windowBorderSetting.set('none');
  assert.equal(store.get('display.border'), 'none');
  api.appSwitcherPositionSetting.set('bottom');
  assert.equal(api.windowBorderSetting.get(), 'none');
  assert.deepEqual(Array.from(api.windowBorderSetting.values, (value) => api.windowBorderSetting.displayValue(value)), ['All around', 'Status line', 'None']);
});

test('the deepest depth is 60 with a border all around and 64 without, and a stored depth reads as the nearest choice', () => {
  const framed = ['-60', '-48', '-32', '-16', '0', '16', '32', '48', '60'];
  const unframed = ['-64', '-48', '-32', '-16', '0', '16', '32', '48', '64'];
  const store = new Map();
  const { uiDepthSetting: depth, windowBorderSetting: border } = settingsFixture(store);
  // The border starts all around.
  assert.equal(depth.get(), '48');
  assert.deepEqual([...depth.values], framed);
  for (const value of ['status', 'none']) {
    border.set(value);
    assert.deepEqual([...depth.values], unframed, value);
  }
  // What was the deepest choice, 62 either way, goes to the one that replaced it.
  for (const [stored, withBorder, without] of [['62', '60', '64'], ['-62', '-60', '-64'], ['64', '60', '64'],
    ['60', '60', '64'], ['-64', '-60', '-64'], ['48', '48', '48'], ['0', '0', '0'], ['-16', '-16', '-16']]) {
    store.set('display.uiDepth', stored);
    border.set('all');
    assert.equal(depth.get(), withBorder, `${stored} with a border`);
    border.set('none');
    assert.equal(depth.get(), without, `${stored} without`);
    // Reading does not rewrite it, so the choice comes back with the border.
    assert.equal(store.get('display.uiDepth'), stored);
  }
  // Every choice shifts each lens by an even number of pixels (see uiDepthSetting).
  for (const value of [...framed, ...unframed]) assert.equal(Math.abs(Number(value)) % 4, 0, value);
  // Anything that is not a depth reads as the default; a choice is stored as it is.
  store.set('display.uiDepth', 'deep');
  assert.equal(depth.get(), '48');
  assert.equal(depth.set('64'), '64');
  assert.equal(store.get('display.uiDepth'), '64');
  border.set('all');
  assert.equal(depth.set('-64'), '-60');
  assert.equal(depth.displayValue(), '-60 (farther)');
});

test('the glasses model name follows the paired glasses type', () => {
  const model = (entries) => settingsFixture(new Map(entries)).glassesModelName();
  assert.equal(model([]), 'G2');
  assert.equal(model([['deviceType', 'g2']]), 'G2');
  assert.equal(model([['deviceType', 'g1']]), 'G1');
  assert.equal(model([['deviceType', 'rayneo-io']]), 'iO');
});

test('per-app display modes carry over their old mode and position where the merged values can say it', () => {
  const app = (appId, entries) => settingsFixture(new Map(entries))[`${appId}DisplayLayoutSetting`].get();
  assert.equal(app('navigate', []), 'global');
  assert.equal(app('terminal', []), 'default');
  assert.equal(app('navigate', [['navigate.displayMode', '576x288'], ['navigate.verticalPosition', 'bottom']]), 'band-bottom');
  // A band at the global position takes the global band.
  assert.equal(app('navigate', [['navigate.displayMode', '576x288'], ['display.verticalPosition', 'top']]), 'band-top');
  assert.equal(app('navigate', [['navigate.displayMode', '576x288'], ['display.layout', 'band-low']]), 'band-low');
  // Following the global band at a position of its own.
  assert.equal(app('navigate', [['navigate.verticalPosition', 'top']]), 'band-top');
  assert.equal(app('navigate', [['navigate.verticalPosition', 'top'], ['display.mode', '576x480']]), 'global');
  assert.equal(app('terminal', [['terminal.displayMode', '640x480']]), 'fullscreen');
  assert.equal(app('terminal', [['terminal.displayMode', 'global']]), 'global');
  assert.equal(app('terminal', [['terminal.verticalPosition', 'lower']]), 'default');
});

test('Full Screen is offered only with a bottom or popup app switcher', () => {
  const store = new Map();
  const api = settingsFixture(store);
  for (const [position, available] of [['left', false], ['right', false], ['bottom', true], ['popup', true]]) {
    api.appSwitcherPositionSetting.set(position);
    assert.equal(api.fullScreenAvailable(), available, position);
    assert.equal(api.displayLayoutSetting.isDisabled('fullscreen'), !available, position);
    assert.equal(api.navigateDisplayLayoutSetting.isDisabled('fullscreen'), !available, position);
    assert.equal(api.displayLayoutSetting.isDisabled('tall'), false);
  }
  assert.deepEqual(Array.from(api.DISPLAY_LAYOUT_VALUES, (value) => api.displayLayoutLabel(value)),
    ['Band · Top', 'Band · High', 'Band · Middle', 'Band · Low', 'Band · Bottom', 'Tall', 'Full Screen', 'Immersive']);
});

test('a RayNeo iO defaults the app switcher to the left, and keeps a chosen position', () => {
  const store = new Map();
  const api = settingsFixture(store);
  assert.equal(api.appSwitcherPositionSetting.get(), 'bottom');
  api.glassesTypeSetting.set('rayneo-io');
  assert.equal(api.appSwitcherPositionSetting.get(), 'left');
  assert.equal(store.has('display.appSwitcherPosition'), false);
  // A stored position is the user's, on either glasses.
  api.appSwitcherPositionSetting.set('right');
  assert.equal(api.appSwitcherPositionSetting.get(), 'right');
  api.glassesTypeSetting.set('g2');
  assert.equal(api.appSwitcherPositionSetting.get(), 'right');
  store.delete('display.appSwitcherPosition');
  assert.equal(api.appSwitcherPositionSetting.get(), 'bottom');
  // An unknown stored value falls back to the glasses' default.
  store.set('display.appSwitcherPosition', 'sideways');
  api.glassesTypeSetting.set('rayneo-io');
  assert.equal(api.appSwitcherPositionSetting.get(), 'left');
});

test('a RayNeo iO always takes the R1 directly, leaving the G2\'s ring connection setting alone', () => {
  const store = new Map();
  const api = settingsFixture(store);
  assert.equal(api.effectiveRingConnectionMode(), 'glasses');
  api.ringConnectionModeSetting.set('health');
  assert.equal(api.effectiveRingConnectionMode(), 'health');
  api.glassesTypeSetting.set('rayneo-io');
  assert.equal(api.effectiveRingConnectionMode(), 'direct');
  assert.equal(api.ringConnectionModeSetting.get(), 'health');
  api.glassesTypeSetting.set('g2');
  assert.equal(api.effectiveRingConnectionMode(), 'health');
});

test('a G2 and a RayNeo iO have a compass, a G1 has none', () => {
  const api = settingsFixture();
  assert.equal(api.glassesHaveCompass(), true);
  api.glassesTypeSetting.set('g1');
  assert.equal(api.glassesHaveCompass(), false);
  api.glassesTypeSetting.set('rayneo-io');
  assert.equal(api.glassesHaveCompass(), true);
  api.glassesTypeSetting.set('g2');
  assert.equal(api.glassesHaveCompass(), true);
});

test('a screen with no rows to spare round a band has no Band modes: a RayNeo iO starts Tall and offers Tall, or Full Screen too', () => {
  const store = new Map();
  const api = settingsFixture(store);
  const offered = (setting) => Array.from(setting.values.filter((value) => !setting.isDisabled(value)));
  const bands = ['band-top', 'band-high', 'band-middle', 'band-low', 'band-bottom'];
  // A G2: every band, and Full Screen with the default bottom switcher.
  assert.equal(api.bandModesAvailable(), true);
  assert.equal(api.displayLayoutSetting.get(), 'band-middle');
  assert.deepEqual(offered(api.displayLayoutSetting), [...bands, 'tall', 'fullscreen', 'immersive']);

  // A RayNeo iO's 220 rows are fewer than the band's 288: unset, the mode is Tall, which is what a band is there.
  api.glassesTypeSetting.set('rayneo-io');
  assert.equal(api.bandModesAvailable(), false);
  assert.equal(api.BAND_WINDOW_HEIGHT, 288);
  assert.equal(api.displayLayoutSetting.get(), 'tall');
  assert.equal(store.has('display.layout'), false, 'nothing is stored, so the mode keeps following the glasses');
  // Beside its default side strip only Tall is left; with a bottom row or a popup, Full Screen too.
  assert.deepEqual(offered(api.displayLayoutSetting), ['tall']);
  api.appSwitcherPositionSetting.set('bottom');
  assert.deepEqual(offered(api.displayLayoutSetting), ['tall', 'fullscreen']);
  // Stepping through the setting skips the bands.
  assert.equal(api.displayLayoutSetting.next('tall'), 'fullscreen');
  assert.equal(api.displayLayoutSetting.next('fullscreen'), 'tall');
  // The apps' own modes lose their bands the same way.
  assert.deepEqual(offered(api.terminalDisplayLayoutSetting), ['default', 'global', 'tall', 'fullscreen']);
  assert.deepEqual(offered(api.navigateDisplayLayoutSetting), ['global', 'tall', 'fullscreen']);

  // A band chosen on a G2 stays stored, and is on offer again when a G2 is back.
  api.glassesTypeSetting.set('g2');
  api.displayLayoutSetting.set('band-low');
  api.glassesTypeSetting.set('rayneo-io');
  assert.equal(api.displayLayoutSetting.get(), 'band-low');
  assert.equal(api.displayLayoutSetting.isDisabled('band-low'), true);
  api.glassesTypeSetting.set('g2');
  assert.equal(api.displayLayoutSetting.isDisabled('band-low'), false);
  // The legacy settings' band reads as Tall on the iO too, and as itself on a G2.
  const legacy = settingsFixture(new Map([['display.verticalPosition', 'upper'], ['deviceType', 'rayneo-io']]));
  assert.equal(legacy.displayLayoutSetting.get(), 'tall');
  assert.equal(settingsFixture(new Map([['display.mode', '640x480'], ['deviceType', 'rayneo-io']])).displayLayoutSetting.get(), 'fullscreen');
});
