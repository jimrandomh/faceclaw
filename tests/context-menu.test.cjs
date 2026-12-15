// The context menu: one box of two columns (the window's entries and the
// System entries) that a window draws as a layer of its own stack, at stereo
// depth, dimming the content under it at composite time.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { bordered } = require('./helpers/viewport.cjs');

const graphics = require('../.test-build/app/graphics/image.js');
const planes = require('../.test-build/app/graphics/plane.js');
const wire = require('../.test-build/app/graphics/presentation-wire.js');
const metrics = require('../.test-build/app/ui/metrics.js');
const viewports = require('../.test-build/app/ui/viewport.js');

function load(file, modules) {
  const context = { exports: {}, require: (name) => { assert.ok(name in modules, `${name} in ${file}`); return modules[name]; } };
  vm.runInNewContext(ts.transpileModule(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText, context, { filename: file });
  return context.exports;
}

const font = {
  lineHeight: 12, ascent: 10, descent: 2, measureText: (text) => text.length * 4,
  drawText: (image, x, y, text, value) => { for (let i = 0; i < text.length; i++) image.fillRect(x + i * 4, y + 2, 2, 6, value); },
};
const motion = {
  './_menu-highlight-style': require('../.test-build/app/ui/_menu-highlight-style.js'),
  './menu-highlight-motion': require('../.test-build/app/ui/menu-highlight-motion.js'),
  '../graphics/menu-scroll-list': require('../.test-build/app/graphics/menu-scroll-list.js'),
  './menu-scroll-motion': require('../.test-build/app/ui/menu-scroll-motion.js'),
  '../graphics/draw-expression': require('../.test-build/app/graphics/draw-expression.js'),
};
const numeric = { clamp: (n, a, b) => Math.max(a, Math.min(b, n)) };
const gestures = load('app/ui/gestures.ts', {});
const menuCore = load('app/ui/menu-core.ts', { '../graphics/image': graphics, ...motion });
const menu = load('app/ui/menu.ts', {
  './menu-animation-pref': require('../.test-build/app/ui/menu-animation-pref.js'),
  './animation-speed': require('../.test-build/app/ui/animation-speed.js'),
  '../native/settings-store': { getStringSetting: (_key, fallback) => fallback },
  '../graphics/screen-size': { screenWidth: () => 640, screenHeight: () => 480 },
  '../graphics/image': graphics, '../graphics/textwrap': require('../.test-build/app/graphics/textwrap.js'),
  '../graphics/ui-fonts': { getDefaultSmallFont: () => font },
  '../util/numeric-util': numeric, './gestures': gestures, './metrics': metrics, './menu-core': menuCore, ...motion,
});
const layers = load('app/ui/layers.ts', {
  './viewport': viewports, '../graphics/image': graphics, '../graphics/plane': planes, './gestures': gestures,
  '../native/frame-timings': { spanCurrent: (_name, fn) => fn() },
  '../graphics/screen-size': { screenWidth: () => 640, screenHeight: () => 480 },
});
// Display > Brightness, as the System column reads it from the settings store.
let brightness = 'auto';
const systemMenu = load('app/ui/system-menu.ts', {
  '../native/settings-store': { getStringSetting: (key, fallback) => (key === 'display.brightness' ? brightness : fallback) },
});
const windowMenu = load('app/ui/window-menu.ts', {
  '../graphics/image': graphics, '../graphics/plane': planes, '../util/numeric-util': numeric,
  './gestures': gestures, './layers': layers, './menu': menu, './system-menu': systemMenu,
});
const { ContextMenuLayer, WindowMenuLayer, WindowMenu, contextMenuGeometry, isWindowMenuLayer } = windowMenu;

/** A G2 band window, and the RayNeo iO's windows beside a side strip and over a bottom row. */
const G2_BAND = bordered(576, 260);
const IO_WINDOW = bordered(476, 192);
const IO_SHORT_WINDOW = bordered(476, 164);
/** What the window under the menu paints, to see whether it was dimmed. */
const WINDOW_GRAY = 200;

const event = (type) => gestures.makeInputEvent({ type, source: type.startsWith('swipe') ? 'watch' : 'ring' });
const ENTRIES = () => systemMenu.systemMenuEntries({ closeable: true });

function fixture({ viewport = G2_BAND, title = 'Weather', items = ['Refresh', 'Settings', 'Sign out'] } = {}) {
  const picked = [];
  const actions = [];
  const base = { paint: () => new graphics.GrayImage(viewport.width, viewport.height, WINDOW_GRAY), handleInput() {} };
  const stack = new layers.LayerStack(base, layers.noopLayerActions, viewport);
  const layer = new ContextMenuLayer(
    title,
    items.map((label) => typeof label === 'string'
      ? { label, onSelect: (ctx) => { ctx.stack.pop(); picked.push(label); } }
      : label),
    ENTRIES(),
    (action) => actions.push(action),
  );
  stack.push(layer);
  return {
    stack, layer, picked, actions,
    input: async (...types) => { for (const type of types) await stack.handleInput(event(type)); },
    // Which row the focused column has selected, by repainting and reading it back.
    selected: () => { stack.paint(); return (layer.focusedColumn === 'app' ? layer.app : layer.system).selectedItem.label; },
  };
}

/** The extent of a plane's opaque pixels: the menu's box. */
function boxOf(plane) {
  const image = plane.image.withDrawsBaked(false);
  let left = Infinity, right = -1, top = Infinity, bottom = -1;
  for (let y = 0; y < image.height; y++) for (let x = 0; x < image.width; x++) {
    if (image.getPixel(x, y) === 0) continue;
    left = Math.min(left, x); right = Math.max(right, x); top = Math.min(top, y); bottom = Math.max(bottom, y);
  }
  return { x: left, y: top, width: right - left + 1, height: bottom - top + 1 };
}

test('the System column lists what the window allows, opening on Focus app switcher', () => {
  const labels = (window) => Array.from(systemMenu.systemMenuEntries(window), (entry) => entry.label);
  assert.deepEqual(labels({ closeable: true }), ['Close window', 'Focus app switcher', 'Voice input', 'Debug']);
  assert.deepEqual(labels({ closeable: false }), ['Focus app switcher', 'Voice input', 'Debug']);
  assert.deepEqual(labels({ closeable: true, voiceInput: false }), ['Close window', 'Focus app switcher', 'Debug']);
  // Brightness only while a fixed level is set, which its picker changes.
  brightness = '40';
  assert.deepEqual(labels({ closeable: true }), ['Close window', 'Focus app switcher', 'Voice input', 'Brightness', 'Debug']);
  brightness = 'auto';
  for (const window of [{ closeable: true }, { closeable: false }]) {
    const entries = systemMenu.systemMenuEntries(window);
    assert.equal(entries[systemMenu.initialSystemMenuIndex(entries)].action, 'focus-switcher');
  }
});

test('the box holds two columns where the window has room, and stays within one cached image', () => {
  const tall = 10_000;
  // A G2 window: two full-width columns; the image limit binds before the band does.
  assert.deepEqual({ ...contextMenuGeometry(G2_BAND, 2, tall) }, { x: 16, y: 8, width: 544, height: 240, columnWidth: 272 });
  assert.ok(Math.ceil(544 / 2) * 240 <= 65530);
  // A taller window gets no taller a box: it is still one image.
  assert.equal(contextMenuGeometry(bordered(576, 443), 2, tall).height, 240);
  // The RayNeo iO's narrower windows: narrower columns, as tall as the window allows.
  assert.deepEqual({ ...contextMenuGeometry(IO_WINDOW, 2, tall) }, { x: 8, y: 8, width: 460, height: 176, columnWidth: 230 });
  assert.equal(contextMenuGeometry(IO_SHORT_WINDOW, 2, tall).height, 148);
  // One column (a window with no entries of its own) is a floating menu's width, centred.
  assert.deepEqual({ ...contextMenuGeometry(G2_BAND, 1, tall) }, { x: 152, y: 8, width: 272, height: 244, columnWidth: 272 });
  // Few rows: the box keeps a minimum height, then grows with them.
  assert.equal(contextMenuGeometry(G2_BAND, 2, 60).height, 150);
  assert.equal(contextMenuGeometry(G2_BAND, 2, 180).height, 180);
  assert.equal(contextMenuGeometry(bordered(476, 120), 2, 60).height, 104);
});

test('in a window taller than the band the box sits at the band\'s top, or as near as keeps it in the window', () => {
  const tallWindow = { ...bordered(576, 443), bandTop: 96 };
  assert.equal(contextMenuGeometry(tallWindow, 2, 180).y, 104);
  // A band so low that the box would run off the window's bottom: it moves up to fit.
  assert.equal(contextMenuGeometry({ ...bordered(576, 443), bandTop: 300 }, 2, 180).y, 443 - 8 - 180);
  // The offset survives becoming a stack's viewport, and counts as a change of layout.
  assert.equal(viewports.toViewport(tallWindow).bandTop, 96);
  assert.equal(viewports.toViewport(G2_BAND).bandTop, undefined);
  assert.equal(viewports.sameViewport(tallWindow, bordered(576, 443)), false);
  assert.equal(viewports.sameViewport(tallWindow, { ...tallWindow }), true);
});

test('the menu paints one box at depth, over a window it leaves undimmed for the glasses to dim', () => {
  const f = fixture();
  const painted = f.stack.paint();
  assert.equal(painted.length, 2);
  const [window, box] = painted;
  // The window's own pixels are as it painted them: nothing is sent again dimmed.
  assert.equal(window.image.getPixel(0, 0), WINDOW_GRAY);
  assert.equal(box.depth, 4);
  assert.equal(box.dimUnderneath, 0.25);
  assert.deepEqual(boxOf(box), { x: 16, y: 8, width: 544, height: 154 });

  // Flattened for the compositor: the screen keeps the window as painted, and
  // the box is a retained image that dims what is under it.
  const frame = planes.flattenPlanesWithDraws(painted);
  assert.equal(frame.image.getPixel(0, 0), WINDOW_GRAY);
  assert.equal(frame.image.getPixel(300, 100), WINDOW_GRAY, 'the box is not in the screen pixels');
  const retained = frame.draws.find((draw) => draw.presentation?.mode === 'masked-image');
  assert.equal(retained.presentation.depth, 4);
  assert.equal(retained.presentation.dimUnderneath, 0.25);
  // On the wire a DIM_UNDERNEATH record (a quarter of the light kept) leads the image's.
  const record = wire.encodePresentation(retained);
  assert.deepEqual(Array.from(record.slice(0, 4)), [wire.DrawRecordKind.DIM_UNDERNEATH, 64, 0, wire.DrawRecordKind.MASKED_IMAGE]);
  const read = wire.readPresentation(record, 0);
  assert.equal(read.end, record.length);
  assert.equal(read.selection.dimUnderneath, 0.25);
  assert.equal(read.selection.depth, 4);
  // The same frame's fingerprint changes with the dimming alone.
  assert.notEqual(planes.planesFingerprint(painted), planes.planesFingerprint([window, { ...box, dimUnderneath: 1 }]));

  // Without a display list to dim with, flattening the planes dims in software.
  const flat = planes.flattenPlanes(painted);
  assert.equal(flat.getPixel(0, 0), WINDOW_GRAY * 0.25);
  // An undimmed presentation has no leading record.
  assert.equal(wire.encodePresentation({ ...retained, presentation: { mode: 'masked-image', depth: 4 } })[0], wire.DrawRecordKind.MASKED_IMAGE);
});

test('the first row of each column switches to the other without picking an action', async () => {
  const f = fixture();
  assert.equal(f.layer.focusedColumn, 'app');
  assert.equal(f.selected(), 'System -->');
  assert.equal(f.layer.system.selectedIndex, null);
  await f.input('click');
  assert.equal(f.layer.focusedColumn, 'system');
  assert.equal(f.selected(), '<-- Weather');
  assert.equal(f.layer.app.selectedIndex, null);
  await f.input('click');
  assert.equal(f.selected(), 'System -->');
  assert.deepEqual([f.picked, f.actions], [[], []]);
  assert.ok(!f.stack.isAtBase());
});

test('only the active column has a highlight and the other column dims plain and custom rows', async () => {
  const icon = new graphics.GrayImage(8, 8, 200);
  const f = fixture({ items: [{ label: 'Icon', onSelect() {}, render: ({ image, x, y }) => image.drawImage(icon, x, y) }] });
  const paint = () => {
    const { image } = f.stack.paint().at(-1);
    const highlights = image.draws.filter((draw) => draw.presentation);
    assert.equal(highlights.length, 1);
    const [highlight] = highlights;
    const baked = image.withDrawsBaked(false);
    // Compare unselected rows, one below the switch entries on both sides.
    const y = highlight.y + metrics.listRowHeight(font) + metrics.LIST_ROW_TEXT_INSET + 2;
    const middle = baked.width / 2;
    const peak = (x) => Math.max(...baked.pixels.subarray(y * baked.width + x, y * baked.width + x + middle));
    return { active: highlight.x < middle ? 'app' : 'system', left: peak(0), right: peak(middle) };
  };
  assert.deepEqual(paint(), { active: 'app', left: 200, right: 100 });
  await f.input('long-press');
  assert.deepEqual(paint(), { active: 'system', left: 100, right: 200 });
});

test('the System gesture hint stays below the scrolling rows in a short window', async (t) => {
  const draw = t.mock.method(font, 'drawText');
  const f = fixture({ viewport: IO_SHORT_WINDOW });
  const paint = () => {
    draw.mock.resetCalls();
    const box = f.stack.paint().at(-1);
    const { x, y, width, height } = boxOf(box);
    const lines = draw.mock.calls.map((call) => call.arguments);
    const hints = lines.filter(([, , , text]) => text === '— switch column   ●● close');
    assert.equal(hints.length, 1);
    const [, left, top, text] = hints[0];
    assert.ok(left > x + width / 2 && left + font.measureText(text) < x + width);
    assert.equal(top + font.lineHeight, y + height - 8);
    return top;
  };
  const before = paint();
  await f.input('scroll-up');
  assert.equal(paint(), before);
  const last = draw.mock.calls.find((call) => call.arguments[3] === 'Debug');
  assert.ok(last.arguments[2] + font.lineHeight < before);
});

test('a long window name and both gestures fit their columns with wide text', async (t) => {
  t.mock.method(font, 'measureText', (text) => text.length * 10);
  const draw = t.mock.method(font, 'drawText');
  const title = 'A very long window title on a narrow screen';
  const f = fixture({ title, viewport: IO_SHORT_WINDOW });
  await f.input('click');
  assert.equal(f.selected(), `<-- ${title}`);
  const lines = draw.mock.calls.map((call) => call.arguments);
  const middle = IO_SHORT_WINDOW.width / 2;
  for (const prefix of ['A very', '<-- A very', '— switch']) {
    const [, x, , text] = lines.find(([, , , text]) => text.startsWith(prefix));
    const edge = prefix === 'A very' ? middle : IO_SHORT_WINDOW.width - 8;
    assert.ok(x + font.measureText(text) < edge);
    assert.ok(text.endsWith(prefix === '— switch' ? '●● close' : '...'));
  }
});

test('both hold gestures carry the selected row across, including changes made in the other column', async () => {
  const f = fixture();
  await f.input('scroll-down');
  assert.equal(f.selected(), 'Refresh');
  await f.input('long-press');
  assert.equal(f.layer.focusedColumn, 'system');
  assert.equal(f.selected(), 'Close window');
  await f.input('scroll-down');
  assert.equal(f.selected(), 'Focus app switcher');
  await f.input('short-then-long-press');
  assert.equal(f.layer.focusedColumn, 'app');
  assert.equal(f.selected(), 'Settings');
  // The release of either hold means nothing to the menu.
  await f.input('long-press-release');
  assert.equal(f.layer.focusedColumn, 'app');
  assert.ok(!f.stack.isAtBase());
});

test('a long press clamps to the last row of a shorter column in either direction', async () => {
  const f = fixture({ items: ['Refresh'] });
  await f.input('scroll-up');
  assert.equal(f.selected(), 'Debug');
  await f.input('long-press');
  assert.equal(f.selected(), 'Refresh');
  await f.input('long-press');
  assert.equal(f.selected(), 'Close window');

  const g = fixture({ items: ['A', 'B', 'C', 'D', 'E', 'F'] });
  await g.input('click', 'scroll-up');
  assert.equal(g.selected(), 'F');
  await g.input('long-press');
  assert.equal(g.selected(), 'Debug');
  await g.input('long-press');
  assert.equal(g.selected(), 'D');
});

test('scrolling off either end of a column goes on in the other, so the two read as one list', async () => {
  const f = fixture();
  await f.input('scroll-down', 'scroll-down', 'scroll-down');
  assert.equal(f.selected(), 'Sign out');
  await f.input('scroll-down');
  assert.equal(f.layer.focusedColumn, 'system');
  assert.equal(f.selected(), '<-- Weather');
  await f.input('scroll-up');
  assert.equal(f.layer.focusedColumn, 'app');
  assert.equal(f.selected(), 'Sign out');
  await f.input('scroll-up', 'scroll-up', 'scroll-up', 'scroll-up');
  assert.equal(f.layer.focusedColumn, 'system');
  assert.equal(f.selected(), 'Debug');
  await f.input('scroll-down');
  assert.equal(f.layer.focusedColumn, 'app');
  assert.equal(f.selected(), 'System -->');
});

test('watch swipes move between the columns, and mean select and back where there is no column to move to', async () => {
  const f = fixture();
  await f.input('swipe-down', 'swipe-down', 'swipe-right');
  assert.equal(f.layer.focusedColumn, 'system');
  assert.equal(f.selected(), 'Focus app switcher');
  await f.input('swipe-down');
  assert.equal(f.selected(), 'Voice input');
  await f.input('swipe-left');
  assert.equal(f.layer.focusedColumn, 'app');
  assert.equal(f.selected(), 'Sign out');
  // Right from the right column selects.
  await f.input('swipe-right', 'swipe-right');
  assert.deepEqual(f.actions, ['voice-input']);
  assert.ok(f.stack.isAtBase());
  // Left from the left column goes back.
  const g = fixture();
  await g.input('swipe-left');
  assert.ok(g.stack.isAtBase());
  assert.deepEqual(g.picked, []);
  assert.deepEqual(g.actions, []);
});

test('picking closes the menu: the window acts on its own entry, the shell is handed a System one', async () => {
  const f = fixture();
  await f.input('scroll-down', 'scroll-down', 'click');
  assert.deepEqual(f.picked, ['Settings']);
  assert.ok(f.stack.isAtBase());
  const g = fixture();
  await g.input('long-press', 'scroll-down', 'click');
  assert.deepEqual(g.actions, ['close-window']);
  assert.deepEqual(g.picked, []);
  assert.ok(g.stack.isAtBase());
  const h = fixture();
  await h.input('double-click');
  assert.ok(h.stack.isAtBase());
  assert.deepEqual([h.picked, h.actions], [[], []]);
});

test('a window with no entries of its own shows the System column alone', async () => {
  const f = fixture({ items: [] });
  assert.equal(f.layer.focusedColumn, 'system');
  assert.equal(f.selected(), 'Focus app switcher');
  assert.deepEqual(boxOf(f.stack.paint().at(-1)), { x: 152, y: 8, width: 272, height: 150 });
  // Nothing to move to: the hold gestures change nothing, and scrolling wraps within the column.
  await f.input('long-press', 'short-then-long-press');
  assert.equal(f.selected(), 'Focus app switcher');
  await f.input('scroll-up', 'scroll-up');
  assert.equal(f.selected(), 'Debug');
  await f.input('scroll-down');
  assert.equal(f.selected(), 'Close window');
});

test('a menu opened from the context menu takes its place, and both are window menus', () => {
  const f = fixture();
  const submenu = new WindowMenuLayer('Weather settings', [{ label: 'Units', onSelect() {} }]);
  assert.ok(isWindowMenuLayer(f.layer) && isWindowMenuLayer(submenu));
  assert.ok(!isWindowMenuLayer(new menu.MenuLayer('Other', [])));
  f.stack.push(submenu);
  const painted = f.stack.paint();
  // The window and the submenu: the context menu under it costs no plane.
  assert.equal(painted.length, 2);
  assert.equal(painted[0].image.getPixel(0, 0), WINDOW_GRAY);
  assert.equal(painted[1].dimUnderneath, 0.25);
  assert.equal(boxOf(painted[1]).width, 272);
  f.stack.pop();
  assert.equal(boxOf(f.stack.paint().at(-1)).width, 544);
});

test('a worker window\'s menu host opens the context menu, tells the shell, and hands it System picks', async () => {
  const posted = [];
  let items = [{ label: 'New game', onSelect: (ctx) => ctx.stack.pop() }];
  const host = new WindowMenu({
    windowId: 'blocks:1', post: (reply) => posted.push({ ...reply }), title: () => 'Blocks', items: () => items,
    paintBase: () => new graphics.GrayImage(G2_BAND.width, G2_BAND.height, WINDOW_GRAY), size: G2_BAND, isFocused: () => true,
  });
  const gestureReports = () => posted.filter((reply) => reply.type === 'set-window-gestures').map((reply) => reply.menuOpen);
  // Closed, it paints the window alone and reports that once.
  assert.equal(host.paint().length, 1);
  assert.deepEqual(gestureReports(), [false]);
  host.open();
  assert.ok(host.isOpen());
  // Reported at once, before any paint: the shell takes this as the answer to its gesture.
  assert.deepEqual(gestureReports(), [false, true]);
  assert.equal(host.paint().length, 2);
  await host.handleInput(event('long-press'));
  await host.handleInput(event('scroll-down'));
  await host.handleInput(event('scroll-down'));
  await host.handleInput(event('click'));
  assert.ok(!host.isOpen());
  assert.deepEqual(posted.at(-2), { type: 'system-menu-action', windowId: 'blocks:1', action: 'focus-switcher' });
  assert.deepEqual(gestureReports(), [false, true, false]);

  // The shell drawing the System menu itself closes ours.
  host.open();
  await host.handleInput(event('system-menu-opened'));
  assert.ok(!host.isOpen());
  assert.equal(gestureReports().at(-1), false);

  // With no entries of its own the window still gets the System column.
  items = [];
  host.open();
  assert.ok(host.isOpen());
  assert.equal(boxOf(host.paint().at(-1)).width, 272);
  host.close();

  // Another list of the app's opens alone, as a plain window menu; an empty one opens nothing.
  host.open([{ label: 'Delete', onSelect: (ctx) => ctx.stack.pop() }], 'Row');
  assert.equal(boxOf(host.paint().at(-1)).width, 272);
  await host.handleInput(event('click'));
  assert.ok(!host.isOpen());
  host.open([]);
  assert.ok(!host.isOpen());
});
