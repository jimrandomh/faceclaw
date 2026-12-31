const test = require('node:test');
const assert = require('node:assert/strict');
const { loader } = require('./helpers/load-typescript.cjs');
const build = (name) => require(`../.test-build/app/${name}.js`);
const { MENU_HIGHLIGHT_DURATION_MS } = build('ui/menu-highlight-motion');

const WIDTH = 576, HEIGHT = 288;
const LINE_HEIGHT = 21;
// At Normal menu animation speed (FOLDER_TRANSITION_MS in launcher-app.ts).
const TRANSITION_MS = 200;
const ring = (type) => ({ type });
const level = (v) => Math.min(15, (v + 8) >> 4);

// ---- folder-transition.ts on its own -----------------------------------

test('a folder transition grows the panel out of a point over what it covers, and shrinks it away to nothing', () => {
  const { folderTransitionList } = build('apps/launcher/folder-transition');
  const { DrawOp, paintDisplayList } = build('graphics/display-list');
  const panel = { width: 20, height: 10 };
  // The panel's inside is a block of 9s at (2, 2); under the panel the frame was all 5s.
  const content = (clip) => [{ op: DrawOp.ROUNDED_RECT, x: 2, y: 2, width: 6, height: 3, radius: 0, background: 9, border: 16, clip }];
  const underneath = (clip) => [{ op: DrawOp.ROUNDED_RECT, x: 0, y: 0, width: 20, height: 10, radius: 0, background: 5, border: 16, clip }];
  const paint = (list, base, at) => {
    const output = base.slice();
    const original = Date.now; Date.now = () => at;
    try { paintDisplayList(output, base, 30, 16, { displayList: list, x: 4, y: 3, width: 20, height: 10, depth: 0 }, false, at); }
    finally { Date.now = original; }
    return Array.from(output, level);
  };
  const frame = (fill, panelPixel) => {
    const pixels = new Uint8Array(30 * 16).fill(fill * 16);
    for (let y = 0; y < 10; y++) for (let x = 0; x < 20; x++) pixels[(3 + y) * 30 + 4 + x] = panelPixel(x, y) * 16;
    return pixels;
  };
  const openPanel = (x, y) => x === 0 || y === 0 || x === 19 || y === 9 ? 4 : x >= 2 && x < 8 && y >= 2 && y < 5 ? 9 : 0;
  // Opening: the frame underneath holds the open panel; before, it was 5s everywhere.
  const open = frame(5, openPanel);
  const opening = folderTransitionList({ kind: 'open', startedAt: 1000, token: 1, durationMs: 200 }, panel, { x: 3, y: 4 }, 4, content, underneath);
  assert.deepEqual(paint(opening, open, 1000), Array.from(frame(5, () => 5), level), 'starts as the frame before the folder opened');
  assert.deepEqual(paint(opening, open, 1200), Array.from(open, level), 'ends as the open panel, exactly');
  assert.deepEqual(paint(opening, open, 9000), Array.from(open, level));
  // In between: a smaller panel, bordered, with the 5s around it and the block's part inside it showing.
  const middle = paint(opening, open, 1040);
  const at = (x, y) => middle[(3 + y) * 30 + 4 + x];
  const border = [];
  for (let y = 0; y < 10; y++) for (let x = 0; x < 20; x++) if (at(x, y) === 4) border.push([x, y]);
  const xs = border.map(([x]) => x), ys = border.map(([, y]) => y);
  const [left, right, top, bottom] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  assert.ok(left > 0 && left <= 3 && right >= 3 && right < 19 && top > 0 && top <= 4 && bottom >= 4 && bottom < 9, `${[left, right, top, bottom]}`);
  for (let y = 0; y < 10; y++) for (let x = 0; x < 20; x++) {
    const inside = x > left && x < right && y > top && y < bottom;
    const onBorder = (x === left || x === right) && y >= top && y <= bottom || (y === top || y === bottom) && x >= left && x <= right;
    assert.equal(at(x, y), onBorder ? 4 : inside ? openPanel(x, y) === 9 ? 9 : 0 : 5, `(${x}, ${y})`);
  }
  // Closing: the frame underneath is what is left behind (all 5s); the list is the panel shrinking away.
  const closed = frame(5, () => 5);
  const closing = folderTransitionList({ kind: 'close', startedAt: 1000, token: 2, durationMs: 200 }, panel, { x: 3, y: 4 }, 4, content);
  assert.deepEqual(paint(closing, closed, 1000), Array.from(open, level), 'starts as the open panel');
  assert.deepEqual(paint(closing, closed, 1200), Array.from(closed, level), 'ends with nothing drawn');
  assert.deepEqual(Array.from(closing.calls, (call) => call.op), [DrawOp.CLEAR, DrawOp.ROUNDED_RECT, DrawOp.LINE, DrawOp.LINE, DrawOp.LINE, DrawOp.LINE]);
  assert.ok(closing.calls.every((call) => call.clip.animated), 'everything shows through the one moving rect');
  // Content or background that can't be replayed: no list, the folder just appears.
  const transition = { kind: 'open', startedAt: 1000, token: 3, durationMs: 200 };
  assert.equal(folderTransitionList(transition, panel, { x: 3, y: 4 }, 4, () => null, underneath), null);
  assert.equal(folderTransitionList(transition, panel, { x: 3, y: 4 }, 4, content, () => null), null);
  assert.equal(folderTransitionList(transition, panel, { x: 3, y: 4 }, 4, content), null);
});

// ---- the launcher's layers ---------------------------------------------

/** A font whose every glyph is a 4x6 block, drawn as deferred glyph draws like a real atlas font. */
function stubFont() {
  const glyphs = new Map();
  const glyph = (cp) => {
    if (!glyphs.has(cp)) glyphs.set(cp, { encoding: cp, bbxWidth: 4, bbxHeight: 6, bbxX: 0, bbxY: 0, bitmapRows: Array(6).fill(0xf0) });
    return glyphs.get(cp);
  };
  const font = {
    fingerprintId: 77, atlasKey: 'stub', ascent: 15, descent: 6, lineHeight: LINE_HEIGHT,
    measureText: (text) => text.length * 6,
    getGlyph: glyph,
    hasGlyph: () => true,
    drawText(image, x, y, text, value) {
      let pen = x;
      for (const ch of text) { image.drawGlyph(font, glyph(ch.codePointAt(0)), pen, y, value); pen += 6; }
    },
  };
  return font;
}

function launcher({ speed = 'normal', folders = { app03: 'AAA', app04: 'AAA', app05: 'AAA' }, order, watch = false } = {}) {
  const clock = { now: 1000 };
  const font = stubFont();
  const settings = new Map([['display.menuAnimationSpeed', speed], ['launcher.folders', JSON.stringify(folders)]]);
  if (order) settings.set('launcher.order', JSON.stringify(order));
  const listeners = [];
  const state = { replayable: true, launched: [], yielded: 0, voice: 0, renders: 0, stack: null, focused: true, appReads: 0 };
  const store = {
    getStringSetting: (key, fallback) => settings.get(key) ?? fallback,
    setStringSetting: (key, value) => { settings.set(key, value); for (const listener of [...listeners]) listener(); },
  };
  const shell = { shell: { yieldFocusToSidebar: () => { state.yielded++; }, lastInputWasWatch: () => watch,
    startVoiceInput: () => { state.voice++; return true; } } };
  const glyphWire = { encodeReplayDraws: (draws) => state.replayable ? { records: new Uint8Array(0), count: draws.length } : null };
  const fonts = { getDefaultSmallFont: () => font };
  const mocks = {
    '../../graphics/ui-fonts': fonts, '../graphics/ui-fonts': fonts,
    '../../graphics/glyph-wire': glyphWire, '../graphics/glyph-wire': glyphWire,
    '../../native/settings-store': store, '../native/settings-store': store,
    '../../ui/shell/shell': shell, './shell/shell': shell,
    '../graphics/screen-size': { screenWidth: () => 640, screenHeight: () => 480, isRayNeoIoConfigured: () => false },
    '../native/frame-timings': { spanCurrent: (_name, fn) => fn() },
    '../../ui/dashboard-settings': { onAnySettingChanged: (listener) => { listeners.push(listener); } },
    './dashboard-settings': { watchCrownStepsIconsSetting: { get: () => false } },
  };
  const load = loader({ Date: { now: () => clock.now }, Map, Set, JSON, Math, Uint8Array }, mocks);
  const { GrayImage } = load('app/graphics/image.ts');
  const { LayerStack } = load('app/ui/layers.ts');
  const icons = new Map();
  mocks['../../graphics/icons'] = { renderIcon: (name) => {
    if (!icons.has(name)) {
      const icon = new GrayImage(44, 44);
      icon.fillRect(8, 8, 28, 28, name === 'folder-filled' ? 240 : 160);
      icons.set(name, icon);
    }
    return icons.get(name);
  } };
  mocks['../../ui/shell/in-process-window'] = { createInProcessWindow: (options) => {
    const stack = new LayerStack(options.baseLayer, { requestRender() {} }, { width: WIDTH, height: HEIGHT }, () => state.focused);
    state.stack = stack;
    state.menuItems = options.menuItems;
    state.window = { windowId: options.windowId };
    return { window: state.window, stack, requestRender: () => { state.renders++; } };
  } };
  const { createLauncherWindow } = load('app/apps/launcher/launcher-app.ts');
  const { flattenPlanesWithDraws } = load('app/graphics/plane.ts');
  const { paintDisplayList, DrawOp } = load('app/graphics/display-list.ts');
  const folderStore = load('app/apps/launcher/launcher-folders.ts');
  const apps = Array.from({ length: 12 }, (_, i) => ({ appId: `app${String(i).padStart(2, '0')}`, label: `App${String(i).padStart(2, '0')}`, icon: 'box' }));
  createLauncherWindow({
    actions: {}, apps: () => { state.appReads++; return apps; }, launchApp: async (appId) => { state.launched.push(appId); }, uninstallApp: async () => {},
    submitFrame: async () => {}, setSurfaceVisible: () => {},
  });
  const stack = state.stack;
  /** Paint the window at `at`: its planes, flattened as submitted, and the display lists that go over them. */
  const paint = (at) => {
    clock.now = at;
    const planes = stack.paint();
    const { image, draws } = flattenPlanesWithDraws(planes, { width: WIDTH, height: HEIGHT });
    const lists = draws.filter((draw) => draw.kind === 'image' && draw.presentation?.displayList);
    return { planes, image, lists };
  };
  /** What the glasses show of a painted frame at `at`, as 4-bit levels. */
  const shown = (frame, at) => {
    clock.now = at;
    const output = frame.image.pixels.slice();
    for (const draw of frame.lists) {
      paintDisplayList(output, frame.image.pixels, WIDTH, HEIGHT, { displayList: draw.presentation.displayList,
        x: draw.x, y: draw.y, width: draw.source.width, height: draw.source.height, depth: draw.presentation.depth }, false, at);
    }
    return Array.from(output, level);
  };
  /** One plane of a painted frame alone, with nothing over it. */
  const plane = (frame, index) => Array.from(flattenPlanesWithDraws([frame.planes[index]], { width: WIDTH, height: HEIGHT }).image.pixels, level);
  const input = async (event, at) => { clock.now = at; await stack.handleInput(event); };
  /** Ring: into item mode on the first row, across to the folder's cell (the first), and open it. */
  const openFolder = async (at) => {
    await input(ring('click'), at);
    await input(ring('scroll-up'), at);
    await input(ring('scroll-up'), at);
    await input(ring('click'), at);
  };
  return { state, stack, paint, shown, plane, input, openFolder, clock, DrawOp, folderStore, listeners, settings, load };
}

/** The bounds of the folder panel in a frame: where its one-pixel border (gray 72) is. */
function panelRect(frame) {
  let left = WIDTH, right = -1, top = HEIGHT, bottom = -1;
  const pixels = frame.planes[frame.planes.length - 1].image.pixels;
  pixels.forEach((value, i) => {
    if (value !== 72) return;
    left = Math.min(left, i % WIDTH); right = Math.max(right, i % WIDTH);
    top = Math.min(top, (i / WIDTH) | 0); bottom = Math.max(bottom, (i / WIDTH) | 0);
  });
  return { x: left, y: top, width: right - left + 1, height: bottom - top + 1 };
}

test('the launcher highlight shrinks to an app and expands from the current app', async () => {
  const l = launcher();
  const duration = MENU_HIGHLIGHT_DURATION_MS;
  const stroke = level(build('ui/menu-core').MENU_HIGHLIGHT_STROKE);
  // An icon can cover part of the moving stroke. Measure across the whole row.
  const sides = (pixels) => {
    let left = WIDTH, right = -1;
    pixels.forEach((value, i) => {
      if (value !== stroke) return;
      left = Math.min(left, i % WIDTH);
      right = Math.max(right, i % WIDTH);
    });
    assert.ok(left < right);
    return [left, right];
  };
  const row = l.shown(l.paint(1000), 1000);
  const change = async (gesture, start, before) => {
    await l.input(ring(gesture), start);
    const moving = l.paint(start);
    assert.equal(moving.lists.length, 1);
    assert.deepEqual(l.shown(moving, start), before);
    const halfway = l.shown(moving, start + duration / 2);
    const settled = l.paint(start + duration);
    assert.equal(settled.lists.length, 0);
    const after = l.shown(settled, start + duration);
    assert.deepEqual(l.shown(moving, start + duration), after);
    const from = sides(before), to = sides(after);
    assert.notDeepEqual(from, to);
    assert.deepEqual(sides(halfway), from.map((x, i) => Math.floor((x + to[i]) / 2)));
    return after;
  };
  await change('click', 2000, row);
  // Back out from a different column, so the two sides travel different distances.
  await l.input(ring('scroll-up'), 3000);
  l.paint(3000);
  const offCenter = l.shown(l.paint(3000 + duration), 3000 + duration);
  assert.deepEqual(await change('double-click', 4000, offCenter), row);
});

test('a short folder row can reverse its selection animation halfway through', async () => {
  const l = launcher({ folders: { app03: 'AAA', app04: 'AAA' }, speed: 'slow' });
  l.paint(1000);
  await l.openFolder(2000);
  const row = l.shown(l.paint(3000), 3000);
  await l.input(ring('click'), 4000);
  const shrinking = l.paint(4000);
  assert.equal(shrinking.lists.length, 1);
  assert.deepEqual(l.shown(shrinking, 4000), row);
  const halfway = 4000 + MENU_HIGHLIGHT_DURATION_MS; // Slow takes twice as long.
  const partial = l.shown(shrinking, halfway);
  assert.notDeepEqual(partial, row);
  assert.notDeepEqual(partial, l.shown(shrinking, halfway + MENU_HIGHLIGHT_DURATION_MS));
  await l.input(ring('double-click'), halfway);
  const growing = l.paint(halfway);
  assert.deepEqual(l.shown(growing, halfway), partial);
  assert.deepEqual(l.shown(growing, halfway + 2 * MENU_HIGHLIGHT_DURATION_MS), row);
});

test('a folder opens as a panel over the top grid, out of its icon, and the last frame is the painted panel', async () => {
  const l = launcher();
  const closed = l.paint(1000);
  assert.equal(closed.planes.length, 1);
  await l.openFolder(2000);
  assert.equal(l.stack.isAtBase(), false, 'the folder is a layer of its own');
  const opening = l.paint(2000);
  assert.equal(opening.planes.length, 2, 'the top grid stays underneath');
  assert.equal(opening.lists.length, 1);
  const panel = panelRect(opening);
  assert.ok(panel.x > 0 && panel.y > 0 && panel.x + panel.width < WIDTH && panel.y + panel.height < HEIGHT, `smaller than the window: ${JSON.stringify(panel)}`);
  // One row of three apps: the panel is only as tall as that takes.
  assert.ok(panel.height < HEIGHT / 2, `fits its rows: ${panel.height}`);
  const [list] = opening.lists;
  assert.deepEqual([list.x, list.y, list.source.width, list.source.height], [panel.x, panel.y, panel.width, panel.height]);

  // First frame: the top grid alone (out of focus now), as if no panel were there.
  assert.deepEqual(l.shown(opening, 2000), l.plane(opening, 0));
  // Last frame, and ever after: exactly the frame's own pixels.
  const settled = l.paint(2000 + TRANSITION_MS);
  assert.equal(settled.lists.length, 0, 'the static paint takes over');
  const still = l.shown(settled, 2000 + TRANSITION_MS);
  assert.deepEqual(l.shown(opening, 2000 + TRANSITION_MS), still);
  assert.deepEqual(l.shown(opening, 60000), still);
  // The panel covers the grid under it: nothing of the top grid's icons inside its border.
  const under = l.plane(settled, 0);
  let covered = 0;
  for (let y = panel.y; y < panel.y + panel.height; y++) for (let x = panel.x; x < panel.x + panel.width; x++) covered += under[y * WIDTH + x] !== 0 && still[y * WIDTH + x] === 0;
  assert.ok(covered > 100, 'grid pixels hidden by the panel');
  // In between the panel is partly open: neither frame, and it grows.
  const sizes = [2040, 2080, 2120, 2160].map((at) => {
    const pixels = l.shown(opening, at);
    assert.notDeepEqual(pixels, still);
    return pixels.reduce((count, value, i) => count + (value !== under[i] ? 1 : 0), 0);
  });
  for (let i = 1; i < sizes.length; i++) assert.ok(sizes[i] > sizes[i - 1], `the open part grows: ${sizes}`);
});

test('backing out closes the panel into its icon; the last frame is the top grid', async () => {
  const l = launcher();
  l.paint(1000);
  await l.openFolder(2000);
  const open = l.paint(3000);
  assert.equal(open.lists.length, 0);
  const openPixels = l.shown(open, 3000);
  const panel = panelRect(open);
  await l.input(ring('double-click'), 4000);
  assert.equal(l.stack.isAtBase(), true);
  assert.equal(l.state.yielded, 0, 'back leaves the folder, not the launcher');
  const closing = l.paint(4000);
  assert.equal(closing.planes.length, 1);
  assert.equal(closing.lists.length, 1);
  // First frame: the panel still whole, where it was.
  const first = l.shown(closing, 4000);
  for (let y = panel.y; y < panel.y + panel.height; y++) for (let x = panel.x; x < panel.x + panel.width; x++) {
    assert.equal(first[y * WIDTH + x], openPixels[y * WIDTH + x], `(${x}, ${y})`);
  }
  // Last frame: the grid, with nothing left of the panel.
  const settled = l.paint(4000 + TRANSITION_MS);
  assert.equal(settled.lists.length, 0);
  assert.deepEqual(l.shown(closing, 4000 + TRANSITION_MS), l.shown(settled, 4000 + TRANSITION_MS));
  assert.notDeepEqual(l.shown(closing, 4100), l.shown(settled, 4000 + TRANSITION_MS));
  // The selection is back on the folder's cell, in focus.
  await l.input(ring('click'), 5000);
  assert.equal(l.stack.isAtBase(), false, 'a click opens the same folder again');
});

test('a folder\'s apps launch from it, and the launcher is back at its top grid afterwards', async () => {
  const l = launcher();
  l.paint(1000);
  await l.openFolder(2000);
  l.paint(2000 + TRANSITION_MS);
  await l.input(ring('click'), 3000); // item mode, at the grid's middle column: the third of its three apps
  await l.input(ring('click'), 3000);
  assert.deepEqual(l.state.launched, ['app05']);
  assert.equal(l.stack.isAtBase(), true);
  assert.equal(l.paint(3000).lists.length, 0, 'no closing animation behind a launching app');
});

test('touches: on the panel they open an app, off it they close the folder', async () => {
  const l = launcher();
  l.paint(1000);
  await l.openFolder(2000);
  const panel = panelRect(l.paint(3000));
  l.clock.now = 3000;
  assert.equal(await l.stack.hitTest(panel.x - 5, panel.y + 10), true);
  assert.equal(l.stack.isAtBase(), true, 'outside the panel closes it');
  assert.deepEqual(l.state.launched, []);
  l.paint(3000 + TRANSITION_MS);
  await l.input(ring('click'), 4000);
  const reopened = panelRect(l.paint(5000));
  // The first cell's icon: a fifth of the way across the folder's grid, under the name.
  assert.equal(await l.stack.hitTest(reopened.x + 40, reopened.y + reopened.height - 40), true);
  assert.deepEqual(l.state.launched, ['app03']);
});

test('a folder emptied from elsewhere closes; the context menu follows the folder\'s selection', async () => {
  const l = launcher();
  l.paint(1000);
  await l.openFolder(2000);
  l.paint(3000);
  assert.deepEqual(Array.from(l.state.menuItems(), (item) => item.label), [], 'a row of the folder is not one app');
  await l.input(ring('click'), 3000);
  assert.deepEqual(Array.from(l.state.menuItems(), (item) => item.label), ['Move', 'Move to folder']);
  l.folderStore.setAppFolder('app03', null);
  assert.equal(l.stack.isAtBase(), false, 'two apps left');
  l.folderStore.setAppFolder('app04', null);
  l.folderStore.setAppFolder('app05', null);
  assert.equal(l.stack.isAtBase(), true);
  assert.ok(l.state.renders >= 3);
  const frame = l.paint(4000);
  assert.equal(frame.planes.length, 1);
  assert.equal(frame.lists.length, 0);
});

test('disabled animation or unreplayable content skips selection and folder transitions', async () => {
  for (const options of [{ speed: 'disabled' }, { unreplayable: true }]) {
    const l = launcher(options);
    if (options.unreplayable) l.state.replayable = false;
    l.paint(1000);
    await l.input(ring('click'), 1200);
    assert.equal(l.paint(1200).lists.length, 0);
    await l.input(ring('double-click'), 1400);
    assert.equal(l.paint(1400).lists.length, 0);
    await l.openFolder(2000);
    const open = l.paint(2000);
    assert.equal(open.planes.length, 2);
    assert.equal(open.lists.length, 0);
    await l.input(ring('double-click'), 3000);
    assert.equal(l.paint(3000).lists.length, 0);
  }
});

test('the watch lands on a single app in a folder, and left from its first column closes it', async () => {
  const l = launcher({ watch: true });
  const watch = (type) => ({ type, source: 'watch' });
  l.paint(1000);
  await l.input(watch('click'), 2000); // the first cell: the folder
  assert.equal(l.stack.isAtBase(), false);
  l.paint(2000);
  assert.deepEqual(Array.from(l.state.menuItems(), (item) => item.label), ['Move', 'Move to folder'], 'one app is selected at once');
  await l.input(watch('swipe-left'), 3000);
  assert.equal(l.stack.isAtBase(), true);
  assert.equal(l.state.yielded, 0);
});

// ---- arranging the grid ------------------------------------------------

/** The launcher with the layers a test arranges it through; `source` is the device its steps come from. */
function arranger(source, options) {
  const l = launcher({ ...options, watch: source === 'watch' });
  let at = 1000;
  l.paint(at);
  const top = l.stack.layers[0];
  const grid = () => l.stack.layers.findLast((layer) => layer.grid).grid;
  const labels = () => Array.from(grid().cells(), (cell) => cell.label);
  const menu = () => l.stack.layers.at(-1).items;
  const rows = () => Array.from(l.state.menuItems(), (item) => item.label);
  const step = async (...types) => { for (const type of types) { await l.input({ type, source }, at += 1000); l.paint(at); } };
  /** Pick a row of the context menu, or of the menu that opened from it. */
  const pick = async (label) => {
    const inContextMenu = !menu();
    if (inContextMenu) l.stack.push({ paint: (_ctx, below) => below(), handleInput() {} });
    const items = Array.from(inContextMenu ? l.state.menuItems() : menu());
    const item = items.find((entry) => entry.label === label);
    assert.ok(item, `${label} is in ${items.map((entry) => entry.label)}`);
    await item.onSelect({ stack: l.stack });
    l.paint(at += 1000);
  };
  const goTo = (label) => { grid().enterItemMode(); grid().selectIndex(labels().indexOf(label)); };
  const stored = (key) => JSON.parse(l.settings.get(key) || 'null');
  return { ...l, top, grid, labels, menu, rows, step, pick, goTo, stored, at: () => at, selected: () => grid().selectedItem?.label };
}

const DEVICES = [['ring', 'scroll-down', 'scroll-up'], ['right-arm', 'scroll-down', 'scroll-up'],
  ['watch', 'swipe-right', 'swipe-left'], ['watch', 'scroll-down', 'scroll-up']];
const NO_FOLDERS = { folders: {} };

for (const [source, next, previous] of DEVICES) {
  test(`${source} (${next}): an app is moved a place at a time, put down with a click and left alone by a double-click`, async () => {
    const a = arranger(source, NO_FOLDERS);
    a.goTo('App01');
    await a.pick('Move');
    assert.deepEqual(a.rows(), ['Place here', 'Cancel move']);
    await a.step(next, next);
    assert.deepEqual(a.labels().slice(0, 5), ['App00', 'App02', 'App03', 'App01', 'App04'], 'the others make room');
    assert.equal(a.settings.get('launcher.order'), undefined, 'nothing is saved until it is put down');
    await a.step(previous, 'click');
    assert.deepEqual(a.labels().slice(0, 4), ['App00', 'App02', 'App01', 'App03']);
    assert.deepEqual(a.stored('launcher.order').slice(0, 4), ['app00', 'app02', 'app01', 'app03']);
    assert.equal(a.selected(), 'App01');
    assert.deepEqual(a.state.launched, []);

    await a.pick('Move');
    await a.step(next, next, 'double-click');
    assert.deepEqual(a.labels().slice(0, 4), ['App00', 'App02', 'App01', 'App03'], 'cancelled');
    assert.equal(a.selected(), 'App01');
    assert.equal(a.state.yielded, 0);
  });

  test(`${source} (${next}): an app goes into the folder it is moved onto, or past it`, async () => {
    const a = arranger(source, { folders: { app05: 'Box' }, order: ['app00', 'folder:Box', 'app01'] });
    a.goTo('App00');
    await a.pick('Move');
    await a.step(next);
    assert.deepEqual(a.labels().slice(0, 3), ['App00', 'Box', 'App01'], 'over the folder nothing moves');
    assert.equal(a.grid().carried.into.label, 'Box');
    await a.step(previous);
    assert.equal(a.grid().carried.into, null, 'and back');
    await a.step(next, next);
    assert.deepEqual(a.labels().slice(0, 3), ['Box', 'App00', 'App01'], 'on again goes past');
    await a.step(previous, 'click');
    assert.deepEqual(a.stored('launcher.folders'), { app05: 'Box', app00: 'Box' });
    assert.equal(a.selected(), 'Box');
  });
}

test('the watch moves by rows too, onto the last place of a shorter row, and stops at the ends', async () => {
  const a = arranger('watch', NO_FOLDERS); // rows of 5, 5 and 2
  a.goTo('App04');
  await a.pick('Move');
  await a.step('swipe-down');
  assert.equal(a.labels().indexOf('App04'), 9);
  await a.step('swipe-down');
  assert.equal(a.labels().indexOf('App04'), 11);
  await a.step('swipe-down', 'swipe-right');
  assert.equal(a.labels().indexOf('App04'), 11);
  await a.step('swipe-up', 'swipe-up', 'swipe-left', 'swipe-left', 'swipe-up');
  assert.equal(a.labels().indexOf('App04'), 0, 'left stops at the first place instead of leaving the launcher');
  assert.ok(a.grid().carried);
  assert.equal(a.state.yielded, 0);
});

test('a folder is moved among the others, never into one, and the apps in it have an order of their own', async () => {
  const a = arranger('ring', { folders: { app03: 'One', app04: 'One', app05: 'Two' }, order: ['folder:One', 'folder:Two'] });
  a.goTo('One');
  assert.deepEqual(a.rows(), ['Move', 'Rename', 'Choose apps', 'Ungroup', 'Sort A to Z']);
  await a.pick('Move');
  await a.step('scroll-down', 'click');
  assert.deepEqual(a.labels().slice(0, 2), ['Two', 'One']);
  await a.step('click'); // open it
  assert.deepEqual(a.labels(), ['App03', 'App04']);
  a.goTo('App04');
  await a.pick('Move');
  await a.step('scroll-up', 'click');
  assert.deepEqual(a.labels(), ['App04', 'App03']);
  assert.equal(a.stack.isAtBase(), false, 'still in the folder');
  assert.deepEqual(a.stored('launcher.folders'), { app03: 'One', app04: 'One', app05: 'Two' });
});

test('a new folder is named, filled and undone in one go; it stands where its first app did', async () => {
  const a = arranger('ring', { ...NO_FOLDERS, order: ['app02', 'app00'] });
  const arranged = a.labels();
  a.goTo('App00');
  await a.pick('Move to folder');
  await a.pick('New folder');
  await a.pick('Travel');
  assert.deepEqual(a.menu().slice(0, 2).map((item) => item.label), ['App00', 'App02'], 'its own app first');
  await a.pick('App07');
  a.stack.pop();
  assert.deepEqual(a.stored('launcher.folders'), { app00: 'Travel', app07: 'Travel' });
  assert.deepEqual(a.labels().slice(0, 3), ['App02', 'Travel', 'App01']);
  assert.equal(a.selected(), 'Travel');
  await a.pick('Undo');
  assert.deepEqual(a.labels(), arranged);
  assert.ok(!a.rows().includes('Undo'), 'nothing left to undo');
});

test('choosing apps: one from another folder goes back there when switched off again', async () => {
  const a = arranger('ring', { folders: { app03: 'One', app05: 'Two' } });
  a.goTo('One');
  await a.pick('Choose apps');
  const last = a.menu().at(-1).label;
  assert.equal(last, 'App05 (Two)');
  await a.pick(last);
  assert.deepEqual(a.stored('launcher.folders'), { app03: 'One', app05: 'One' });
  await a.pick(last);
  assert.deepEqual(a.stored('launcher.folders'), { app03: 'One', app05: 'Two' });
});

test('rename and ungroup keep the place; an app taken out stands beside its folder', async () => {
  const a = arranger('ring', { folders: { app03: 'Box', app04: 'Box' }, order: ['app01', 'folder:Box', 'app00'] });
  a.goTo('Box');
  await a.pick('Rename');
  await a.pick('Work');
  assert.deepEqual(a.labels().slice(0, 3), ['App01', 'Work', 'App00']);
  assert.equal(a.selected(), 'Work');
  await a.step('click');
  a.goTo('App04');
  await a.pick('Move to folder');
  await a.pick('Remove from folder');
  await a.step('double-click', 'double-click');
  assert.deepEqual(a.labels().slice(0, 4), ['App01', 'App04', 'Work', 'App00']);
  a.goTo('Work');
  await a.pick('Ungroup');
  assert.deepEqual(a.stored('launcher.folders'), {});
  for (let i = 0; i < 3; i++) await a.pick('Undo');
  assert.deepEqual(a.labels().slice(0, 3), ['App01', 'Box', 'App00']);
});

test('renaming a folder to the name it has keeps its place, and the case of its letters can be corrected', async () => {
  const order = ['app01', 'folder:Road trip', 'app00'];
  const a = arranger('ring', { folders: { app03: 'Road trip', app05: 'Work' }, order });
  const rename = async (name) => {
    a.goTo(a.labels().find((label) => label.toLowerCase() === 'road trip'));
    await a.pick('Rename');
    a.state.window.receiveTextInput(name);
  };
  await rename('road trip');
  assert.deepEqual(a.stored('launcher.order'), order);
  assert.ok(!a.rows().includes('Undo'), 'nothing changed');
  await rename('road Trip');
  assert.deepEqual(a.stored('launcher.order'), ['app01', 'folder:Road Trip', 'app00']);
  assert.deepEqual(a.stored('launcher.folders'), { app03: 'Road Trip', app05: 'Work' });
  assert.equal(a.selected(), 'Road Trip');
  await rename('work');
  assert.deepEqual(a.stored('launcher.folders'), { app03: 'Work', app05: 'Work' }, 'the name of another folder still means that one');
});

test('while an app in an open folder is moved, a touch anywhere is left to be the click that puts it down', async () => {
  const a = arranger('ring', { folders: { app03: 'Box', app04: 'Box' }, order: ['folder:Box'] });
  a.goTo('Box');
  await a.step('click');
  const panel = panelRect(a.paint(50000));
  a.goTo('App04');
  await a.pick('Move');
  await a.step('scroll-up');
  a.paint(51000);
  for (const [x, y] of [[panel.x - 5, panel.y + 10], [panel.x + 40, panel.y + panel.height - 40]]) {
    assert.equal(await a.stack.hitTest(x, y), false);
    assert.equal(a.stack.isAtBase(), false, 'the folder stays open');
    assert.equal(a.grid().carried.cell.label, 'App04');
  }
  await a.step('click');
  assert.deepEqual(a.labels(), ['App04', 'App03']);
});

test('every menu that arranges the launcher is one that tap-then-hold does not open the context menu over', async () => {
  const a = arranger('ring', { folders: { app03: 'Box' } });
  const { isWindowMenuLayer } = a.load('app/ui/window-menu.ts');
  const open = async (label, ...rows) => {
    a.goTo(label);
    for (const row of rows) await a.pick(row);
    assert.ok(a.stack.topMatches(isWindowMenuLayer), rows.join(' > '));
    a.stack.clearToBase();
  };
  await open('Box', 'Choose apps');
  await open('Box', 'Rename');
  await open('App00', 'Move to folder');
  await open('App00', 'Move to folder', 'New folder');
  await open('App00', 'Move to folder', 'New folder', 'Travel');
});

test('undo and Sort A to Z keep the same app or folder selected, in the top grid and in an open folder', async () => {
  const a = arranger('ring', { folders: { app03: 'Box', app04: 'Box' }, order: ['folder:Box'] });
  a.goTo('App00');
  await a.pick('Move');
  await a.step('scroll-down', 'scroll-down', 'click');
  await a.pick('Undo');
  assert.equal(a.selected(), 'App00');
  a.goTo('Box');
  await a.pick('Move');
  await a.step('scroll-down', 'scroll-down', 'click');
  await a.step('click');
  a.goTo('App03');
  await a.pick('Undo');
  assert.equal(a.selected(), 'App03');
  await a.step('double-click', 'double-click');
  assert.equal(a.selected(), 'Box', 'where the folder was closed');
  await a.pick('Sort A to Z');
  assert.equal(a.selected(), 'Box');
});

test('a folder name can be spoken or typed, and only while one is asked for', async () => {
  const a = arranger('ring', { folders: { app03: 'Box' } });
  assert.equal(a.state.window.receiveTextInput, undefined);
  a.goTo('App00');
  await a.pick('Move to folder');
  await a.pick('New folder');
  await a.pick('Say a name');
  assert.equal(a.state.voice, 1);
  a.state.window.receiveTextInput(' ... ');
  assert.ok(a.state.window.receiveTextInput, 'nothing said, still asking');
  a.state.window.receiveTextInput('my  road trip.');
  assert.equal(a.state.window.receiveTextInput, undefined);
  assert.deepEqual(a.stored('launcher.folders'), { app03: 'Box', app00: 'My road trip' });
  a.stack.pop();
  a.goTo('App01');
  await a.pick('Move to folder');
  await a.pick('New folder');
  a.state.window.receiveTextInput('box');
  assert.equal(a.stored('launcher.folders').app01, 'Box', 'the name of one there is means that one');
});

test('undo steps aside once something else changed the grid; Sort A to Z drops the arrangement', async () => {
  const a = arranger('ring', NO_FOLDERS);
  a.goTo('App00');
  await a.pick('Move');
  await a.step('scroll-down', 'click');
  assert.ok(a.rows().includes('Undo'));
  a.folderStore.setAppFolder('app09', 'Box');
  assert.ok(!a.rows().includes('Undo'));
  await a.pick('Sort A to Z');
  assert.equal(a.labels()[0], 'App00');
  assert.ok(!a.rows().includes('Sort A to Z'));
  await a.pick('Undo');
  assert.equal(a.labels()[0], 'App01');
});

test('leaving the launcher, or the app going away, ends a move without a trace', async () => {
  const a = arranger('ring', NO_FOLDERS);
  a.goTo('App00');
  await a.pick('Move');
  await a.step('scroll-down');
  a.top.onFocus(null);
  assert.equal(a.grid().carried, null);
  assert.equal(a.labels()[0], 'App00');
  a.goTo('App00');
  await a.pick('Move');
  a.folderStore.setAppFolder('app00', 'Box');
  assert.equal(a.grid().carried, null);
  await a.step('scroll-down', 'click');
  assert.deepEqual(a.stored('launcher.folders'), { app00: 'Box' });
  assert.equal(a.settings.get('launcher.order'), undefined);
});

test('a move ends as soon as input goes elsewhere, but not under something the shell shows over the launcher', async () => {
  const a = arranger('ring', { folders: { app03: 'Box', app04: 'Box' }, order: ['folder:Box'] });
  const moves = async (label) => {
    a.goTo(label);
    await a.pick('Move');
    await a.step('scroll-down');
    a.state.focused = true;
    a.state.window.setInputFocus(false); // a notification, say
    assert.ok(a.grid().carried);
    a.state.focused = false; // the app switcher, or the screen going off
    const { renders } = a.state;
    a.state.window.setInputFocus(false);
    assert.equal(a.grid().carried, null);
    assert.equal(a.state.renders, renders + 1, 'and the line about it goes');
    a.state.window.setInputFocus(false);
    assert.equal(a.state.renders, renders + 1);
    a.state.focused = true;
  };
  await moves('App00');
  a.goTo('Box');
  await a.step('click');
  await moves('App03');
  assert.deepEqual(a.stored('launcher.order'), ['folder:Box']);
});

test('a grid at rest is not sorted again to see that nothing is moved', () => {
  const l = launcher();
  l.state.appReads = 0;
  assert.equal(l.stack.layers[0].grid.carried, null);
  assert.equal(l.state.appReads, 0);
});

test('a moved app and those it passes slide: first frame the grid as it was, last frame the grid as it is', async () => {
  const l = arranger('ring', NO_FOLDERS);
  l.goTo('App04');
  await l.pick('Move');
  const before = l.shown(l.paint(50000), 50000);
  await l.input(ring('scroll-down'), 51000); // onto the next row
  const moving = l.paint(51000);
  assert.equal(moving.lists.length, 1);
  const settled = l.paint(51000 + MENU_HIGHLIGHT_DURATION_MS);
  assert.equal(settled.lists.length, 0);
  const after = l.shown(settled, 51000 + MENU_HIGHLIGHT_DURATION_MS);
  assert.notDeepEqual(before, after);
  // Columns are not a whole number of pixels wide, so a cell can start a pixel off its old place.
  const first = l.shown(moving, 51000);
  assert.ok(before.every((value, i) => value === first[i] || value === first[i - 1] || value === first[i + 1]));
  assert.deepEqual(l.shown(moving, 51000 + MENU_HIGHLIGHT_DURATION_MS), after);
  const halfway = l.shown(moving, 51000 + MENU_HIGHLIGHT_DURATION_MS / 2);
  assert.notDeepEqual(halfway, before);
  assert.notDeepEqual(halfway, after);
});

test('malformed stored orders read as alphabetical, and new apps come after the arranged ones', () => {
  for (const raw of ['not json', '{"a":1}', '[1,null]']) {
    const l = launcher(NO_FOLDERS);
    l.settings.set('launcher.order', raw);
    assert.equal(l.stack.layers[0].grid.cells()[0].label, 'App00', raw);
  }
  const a = arranger('ring', { ...NO_FOLDERS, order: ['app05', 'app02'] });
  assert.deepEqual(a.labels().slice(0, 4), ['App05', 'App02', 'App00', 'App01']);
});

test('folder names are cleaned and cut to length; the ones that suit the apps are offered first', () => {
  const { load } = launcher();
  const { cleanFolderName, suggestedFolderNames } = load('app/apps/launcher/folder-names.ts');
  const { FOLDER_NAME_MAX_LENGTH } = load('app/apps/launcher/launcher-folders.ts');
  assert.equal(cleanFolderName('road trip!'), 'Road trip');
  assert.equal(cleanFolderName(' \n '), '');
  assert.equal(cleanFolderName('x'.repeat(80)).length, FOLDER_NAME_MAX_LENGTH);
  assert.equal(suggestedFolderNames(['blocks', 'pinball', 'files'], [])[0], 'Games');
  assert.equal(suggestedFolderNames(['blocks'], ['games'])[0], 'Daily');
});
