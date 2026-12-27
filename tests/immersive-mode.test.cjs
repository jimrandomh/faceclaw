const test = require('node:test');
const assert = require('node:assert/strict');
const { shellEnv } = require('./helpers/shell-env.cjs');
const { loader } = require('./helpers/load-typescript.cjs');

const ROBOTO = JSON.stringify({ kind: 'ttf', file: 'Roboto-Regular.ttf', size: 16 });

/** ui-fonts.ts over an in-memory settings store, with fonts "loaded" as their name and size. */
function fontFixture(entries) {
  const store = new Map(entries), listeners = [];
  const load = loader({}, {
    '../native/settings-store': {
      getStringSetting: (key, fallback) => store.get(key) ?? fallback,
      setStringSetting: (key, value) => { store.set(key, value); for (const listener of listeners) listener(key); },
      onSettingsStoreChanged: (listener) => listeners.push(listener),
    },
    './image': { G2_LENS_WIDTH: 640, G2_LENS_HEIGHT: 480, RAYNEO_IO_WIDTH: 540, RAYNEO_IO_HEIGHT: 220 },
    './bdffont': { TERMINUS_SIZES: [12, 14, 16, 18, 20, 22, 24, 28, 32],
      getFont: (name) => ({ name, lineHeight: Number(name.match(/\d+/)[0]) }),
      getTerminusFont: (size) => ({ name: `terminus${size}`, lineHeight: size }) },
    './ttf-font': { TtfFont: { load: (path, size) => ({ path, size, lineHeight: Math.round(size * 1.172) }) } },
    './installed-fonts': { ensurePreinstalledFonts() {}, getInstalledFont: () => null, installedFontPath: (file) => `/fonts/${file}` },
  });
  const fonts = load('app/graphics/ui-fonts.ts');
  const setLayout = (layout) => { store.set('display.layout', layout); for (const listener of listeners) listener('display.layout'); };
  return { fonts, setLayout, roles: () => [fonts.getDefaultSmallFont(), fonts.getDefaultMediumFont(), fonts.getDefaultLargeFont()] };
}

test('Immersive, and only it, draws text a step larger', () => {
  const { fonts, setLayout, roles } = fontFixture([['display.uiFont2', ROBOTO]]);
  const sizes = () => roles().map((font) => font.size);
  const normal = sizes();
  for (const layout of ['band-middle', 'tall', 'fullscreen']) {
    setLayout(layout);
    assert.deepEqual(sizes(), normal, layout);
  }
  setLayout('immersive');
  assert.equal(sizes()[0], 21);
  sizes().forEach((size, role) => assert.ok(size > normal[role], `role ${role}: ${normal[role]} to ${size}`));
  // The chosen size is untouched, and leaving goes straight back to it.
  assert.equal(fonts.getUiFontSelection().size, 16);
  setLayout('tall');
  assert.deepEqual(sizes(), normal);
});

test('every text size stays within the line height that layouts leave room for', () => {
  const { fonts } = fontFixture([['display.layout', 'immersive']]);
  for (let size = 6; size <= 17; size++) {
    const scaled = fonts.scaledTtfSize('/fonts/Roboto-Regular.ttf', size);
    assert.ok(scaled > size, `${size} grows`);
    assert.ok(Math.round(scaled * 1.172) <= 27, `${size} to ${scaled}`);
  }
});

test('Immersive takes the bitmap fonts and the terminal to a larger size', () => {
  const { fonts, setLayout, roles } = fontFixture([['display.uiFont2', JSON.stringify({ kind: 'bitmap', face: 'terminusv' })]]);
  const names = () => roles().map((font) => font.name);
  const cell = () => { const { font, cellWidth, cellHeight } = fonts.getTerminalFontConfig(); return [font.name, cellWidth, cellHeight]; };
  assert.deepEqual(names(), ['terminusv12', 'terminus16', 'terminus24']);
  assert.deepEqual(cell(), ['terminus12', 6, 12]);
  setLayout('immersive');
  assert.deepEqual(names(), ['terminus16', 'terminus22', 'terminus32']);
  assert.deepEqual(cell(), ['terminus16', 8, 16]);
});

test('Immersive is offered with any app switcher, for the whole UI only, and not on a RayNeo iO', () => {
  const { load } = shellEnv(), settings = load('ui/dashboard-settings');
  for (const position of settings.appSwitcherPositionSetting.values) {
    settings.appSwitcherPositionSetting.set(position);
    assert.equal(settings.displayLayoutSetting.isDisabled('immersive'), false, position);
  }
  for (const own of [settings.navigateDisplayLayoutSetting, settings.terminalDisplayLayoutSetting]) assert.ok(!own.values.includes('immersive'));
  settings.glassesTypeSetting.set('rayneo-io');
  assert.equal(settings.displayLayoutSetting.isDisabled('immersive'), true);
  // Chosen on a G2 before, it draws at the iO's own sizes.
  settings.displayLayoutSetting.set('immersive');
  assert.equal(load('graphics/ui-scale').uiScale(), 1);
});

test('windows go where Full Screen puts them, or Tall beside a side strip', () => {
  for (const [position, like] of [['bottom', 'fullscreen'], ['popup', 'fullscreen'], ['left', 'tall'], ['right', 'tall']]) {
    const [immersive, other] = ['immersive', like].map((layout) => {
      const g = shellEnv({ settings: { 'display.appSwitcherPosition': position, 'display.layout': layout } }).load('ui/shell/geometry');
      return [g.appViewportRect('min', 'timer'), g.windowEdges('timer'), g.uiDepth('timer'), g.appViewportRect('min', 'navigate')];
    });
    assert.deepEqual(immersive, other, position);
  }
  // An app with a mode of its own keeps it.
  const g = shellEnv({ settings: { 'display.layout': 'immersive', 'navigate.displayLayout': 'band-top' } }).load('ui/shell/geometry');
  assert.equal(g.appViewportRect('min', 'navigate').height < g.appViewportRect('min', 'timer').height, true);
});

test('the side switcher and the launcher grid draw larger icons, the grid with a column less', () => {
  const measure = (layout) => {
    const e = shellEnv({ settings: { 'display.appSwitcherPosition': 'left', 'display.layout': layout } });
    const sizes = new Set(), window = e.openApp('timer');
    const drawIcon = window.drawIcon;
    window.drawIcon = (image, x, y, size, ...rest) => { sizes.add(size); return drawIcon?.(image, x, y, size, ...rest); };
    e.shell.paintSurface();
    const grid = e.load('ui/icon-grid');
    return { side: [...sizes], grid: grid.iconGridIconSize(), columns: new grid.IconGrid({ describe: () => ({ label: '', icon: null }) }).columns };
  };
  assert.deepEqual(measure('tall'), { side: [32], grid: 44, columns: 5 });
  assert.deepEqual(measure('immersive'), { side: [42], grid: 57, columns: 4 });
});

test("a notification's action column widens with its text", () => {
  const column = (layout) => {
    const { load } = shellEnv({ settings: { 'display.layout': layout } });
    const viewport = { width: 640, height: 444, padding: { left: 0, right: 0, top: 0, bottom: 0 } };
    const { contentX, contentWidth, menuBox } = load('ui/notifications').notificationDetailLayout(viewport);
    assert.equal(menuBox.x + menuBox.width, viewport.width);
    assert.ok(contentX + contentWidth < menuBox.x, layout);
    return menuBox.width;
  };
  assert.equal(column('fullscreen'), 148);
  assert.equal(column('immersive'), 192);
});
