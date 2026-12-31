const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

function load(file, modules = {}) {
  const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  const context = { exports: {}, require: (name) => modules[name] ?? {}, console };
  vm.runInNewContext(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText, context, { filename: file });
  return context.exports;
}

const textwrap = load('app/graphics/textwrap.ts');
const graphics = require('../.test-build/app/graphics/image.js');
const plane = load('app/graphics/plane.ts', { './image': graphics });
const gestures = load('app/ui/gestures.ts');
const numeric = load('app/util/numeric-util.ts');
const { BdfFont } = load('app/graphics/bdffont.ts');
const font = BdfFont.parse(fs.readFileSync(path.join(__dirname, '../app/fonts/terminus/ter-u18n.bdf'), 'utf8'));
const fonts = { getDefaultSmallFont: () => font };
const layers = load('app/ui/layers.ts', {
  './viewport': require('../.test-build/app/ui/viewport.js'),
  '../graphics/image': graphics, '../graphics/plane': plane, './gestures': gestures,
  '../native/frame-timings': { spanCurrent: (_name, paint) => paint() },
  '../graphics/screen-size': { screenWidth: () => 640, screenHeight: () => 480 },
});
const menu = load('app/ui/menu.ts', {
  './menu-animation-pref': require('../.test-build/app/ui/menu-animation-pref.js'), './animation-speed': require('../.test-build/app/ui/animation-speed.js'), '../native/settings-store': { getStringSetting: (_key, fallback) => fallback }, '../graphics/screen-size': { screenWidth: () => 640, screenHeight: () => 480 },
  './menu-highlight-motion': require('../.test-build/app/ui/menu-highlight-motion.js'), '../graphics/menu-scroll-list': require('../.test-build/app/graphics/menu-scroll-list.js'), './menu-scroll-motion': require('../.test-build/app/ui/menu-scroll-motion.js'), '../graphics/draw-expression': require('../.test-build/app/graphics/draw-expression.js'),
  '../graphics/image': graphics, '../graphics/ui-fonts': fonts, '../graphics/textwrap': textwrap,
  '../util/numeric-util': numeric, './gestures': gestures, './metrics': load('app/ui/metrics.ts'),
  './menu-core': load('app/ui/menu-core.ts', {
    '../graphics/image': graphics, './menu-highlight-motion': require('../.test-build/app/ui/menu-highlight-motion.js'), '../graphics/menu-scroll-list': require('../.test-build/app/graphics/menu-scroll-list.js'), './menu-scroll-motion': require('../.test-build/app/ui/menu-scroll-motion.js'), '../graphics/draw-expression': require('../.test-build/app/graphics/draw-expression.js'),
  }),
});

function fixture(initial = '50', viewport = { x: 64, y: 124, width: 576, height: 260 }) {
  let value = initial, writes = 0, closed = 0;
  const settings = {
    brightnessSetting: { get: () => value, set: (next) => { value = next; writes++; } },
    brightnessSettingToLevel: (value) => value === 'auto' ? null : Number(value),
  };
  const geometry = {
    appViewportRect: () => viewport, SHELL_OPAQUE_BLACK: 1,
    sidebarWidth: () => viewport.x, minWindowTop: () => viewport.y - 28, TOP_BAR_HEIGHT: 28,
  };
  const picker = load('app/ui/shell/brightness-picker-layer.ts', {
    '../../graphics/ui-fonts': fonts, '../../util/numeric-util': numeric,
    '../dashboard-settings': settings, '../gestures': gestures, './geometry': geometry,
  });
  const base = { paint: () => new graphics.GrayImage(640, 480), handleInput() {} };
  const stack = new layers.LayerStack(base, layers.noopLayerActions);
  const open = () => stack.push(new picker.BrightnessPickerLayer(() => closed++));
  open();
  return { stack, open, settings, geometry, picker, value: () => value, writes: () => writes,
    closed: () => closed, input: (type) => stack.handleInput(gestures.makeInputEvent({ type, source: 'watch' })) };
}

test('swipes change the saved level by 10, clamp at both ends, and both tap gestures confirm', async () => {
  const f = fixture();
  await f.input('swipe-up'); assert.equal(f.value(), '60');
  await f.input('swipe-down'); assert.equal(f.value(), '50');
  for (let i = 0; i < 8; i++) await f.input('scroll-up');
  assert.equal(f.value(), '100'); assert.equal(f.writes(), 7);
  await f.input('click'); assert.ok(f.stack.isAtBase()); assert.equal(f.closed(), 1);
  f.open();
  for (let i = 0; i < 12; i++) await f.input('scroll-down');
  assert.equal(f.value(), '2'); assert.equal(f.writes(), 17);
  await f.input('double-click'); assert.ok(f.stack.isAtBase()); assert.equal(f.closed(), 2);
  assert.equal(f.value(), '2');
});

test('enabling Auto while the picker is open prevents manual changes', async () => {
  const f = fixture();
  f.settings.brightnessSetting.set('auto');
  await f.input('scroll-up'); await f.input('scroll-down');
  assert.equal(f.value(), 'auto'); assert.equal(f.writes(), 1);
});

test('the thin bar fills upward in proportion to brightness in each viewport', () => {
  for (const viewport of [
    { x: 64, y: 28, width: 576, height: 260 },
    { x: 64, y: 220, width: 576, height: 260 },
    { x: 0, y: 28, width: 640, height: 452 },
  ]) {
    for (const level of [0, 10, 50, 100]) {
      const f = fixture(String(level), viewport);
      const image = f.stack.paint().at(-1).image;
      const fill = [];
      for (let y = 0; y < image.height; y++) {
        for (let x = 0; x < image.width; x++) {
          if (image.getPixel(x, y) === 255) fill.push({ x, y });
        }
      }
      assert.equal(fill.length, 12 * level);
      if (level) {
        assert.equal(new Set(fill.map((p) => p.x)).size, 12);
        assert.equal(new Set(fill.map((p) => p.y)).size, level);
        assert.ok(fill.every((p) => p.x >= viewport.x && p.x < viewport.x + viewport.width
          && p.y >= viewport.y && p.y < viewport.y + viewport.height));
        const bottom = fill.at(-1);
        assert.equal(image.getPixel(bottom.x, bottom.y + 1), 1);
        assert.equal(image.getPixel(bottom.x, bottom.y + 2), 150);
      }
    }
  }
});

test('in a short window (a RayNeo iO\'s) the bar shrinks so the dialog stays inside it', () => {
  for (const viewport of [{ x: 64, y: 28, width: 476, height: 192 }, { x: 32, y: 1, width: 476, height: 155 }]) {
    const f = fixture('100', viewport);
    const image = f.stack.paint().at(-1).image;
    // The dialog's border (110) and the full bar (255), all within the window.
    let top = Infinity, bottom = -1, fill = 0;
    for (let y = 0; y < image.height; y++) for (let x = 0; x < image.width; x++) {
      const value = image.getPixel(x, y);
      if (value === 110) { top = Math.min(top, y); bottom = Math.max(bottom, y); }
      if (value === 255) fill++;
    }
    assert.ok(top >= viewport.y && bottom < viewport.y + viewport.height, `dialog ${top}..${bottom} in ${JSON.stringify(viewport)}`);
    assert.ok(fill > 0 && fill < 12 * 100, 'a shorter bar, still drawn');
  }
});

test('the System entries hide Brightness in Auto, and picking it opens the picker', async () => {
  const f = fixture('auto');
  const systemMenu = load('app/ui/system-menu.ts', {
    '../native/settings-store': { getStringSetting: (key, fallback) => key === 'display.brightness' ? f.value() : fallback },
  });
  const { shell } = load('app/ui/shell/shell.ts', {
    '../../graphics/image': graphics, '../layers': layers, '../menu': menu, '../gestures': gestures,
    '../dashboard-settings': f.settings, './geometry': f.geometry, './brightness-picker-layer': f.picker,
    '../system-menu': systemMenu,
    './incoming-notices': { IncomingNotices: class { post() { return false; } over(planes) { return planes; } takeInput() { return false; } keepsScreenOn() { return false; } clear() {} } },
    './chrome-layer': { ShellChromeLayer: class {} },
    './notification-modal-queue': load('app/ui/shell/notification-modal-queue.ts'),
  });
  shell.registerWindow({ windowId: 'test', appId: 'test', closeable: true, handleInput() {}, requestRender() {} });
  shell.focusWindow('test');
  const labels = () => Array.from(shell.systemMenuEntries('test'), (entry) => entry.label);
  assert.deepEqual(labels(), ['Close window', 'Focus app switcher', 'Voice input', 'Debug']);
  f.settings.brightnessSetting.set('40');
  assert.deepEqual(labels(), ['Close window', 'Focus app switcher', 'Voice input', 'Brightness', 'Debug']);

  // The menu the shell draws for a window that does not answer the gesture
  // lists the same entries and opens on Focus app switcher.
  const pickerOnTop = () => shell.stack.topMatches((layer) => layer instanceof f.picker.BrightnessPickerLayer);
  shell.openFallbackSystemMenu('test');
  const opened = shell.stack.layers.at(-1);
  assert.deepEqual(Array.from(opened.items, (item) => item.label), labels());
  assert.equal(opened.selectedItem.label, 'Focus app switcher');
  await shell.stack.handleInput(gestures.makeInputEvent({ type: 'scroll-down' }));
  await shell.stack.handleInput(gestures.makeInputEvent({ type: 'scroll-down' }));
  await shell.stack.handleInput(gestures.makeInputEvent({ type: 'click', source: 'ring' }));
  assert.ok(pickerOnTop());
  await shell.stack.handleInput(gestures.makeInputEvent({ type: 'double-click', source: 'ring' }));
  assert.ok(shell.stack.isAtBase());
  // Closing it leaves focus in the window: only Focus app switcher moves it.
  assert.equal(shell.focus, 'window');

  // Picked from the System column of a window's own context menu.
  shell.runSystemMenuAction('test', 'brightness');
  assert.ok(pickerOnTop());
  shell.stack.clearToBase();
  shell.runSystemMenuAction('test', 'focus-switcher');
  assert.equal(shell.focus, 'sidebar');
  // A pick from a window that is no longer in front is dropped.
  shell.runSystemMenuAction('gone', 'brightness');
  assert.ok(shell.stack.isAtBase());
});
