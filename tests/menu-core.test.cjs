const test = require('node:test');
const assert = require('node:assert/strict');
const { Menu } = require('../.test-build/app/ui/menu-core.js');
const { GrayImage } = require('../.test-build/app/graphics/image.js');

/** A menu of string items whose draw callback records every row it paints. */
function stringMenu(overrides = {}) {
  const drawn = [];
  const exits = { top: 0, bottom: 0 };
  const selected = [];
  const menu = new Menu({
    items: ['a', 'b', 'c', 'd', 'e'],
    getHeight: () => 20,
    draw: (args) => {
      // A scroll animation also draws rows into a strip taller than one row; only
      // the frame's rows are recorded. An empty strip falls back to the static
      // paint, so paint() keeps one draw per row.
      if (args.image !== drawn.image && args.image.height !== args.height) return;
      drawn.push({ item: args.item, index: args.index, x: args.x, y: args.y, width: args.width, height: args.height,
        selected: args.selected, focused: args.focused, scratch: args.image !== drawn.image });
    },
    onSelect: (item, index) => selected.push({ item, index }),
    onExitTop: () => exits.top++,
    onExitBottom: () => exits.bottom++,
    ...overrides,
  });
  const image = new GrayImage(100, 100);
  drawn.image = image;
  const paint = (focused = true, box = { x: 10, y: 5, width: 80, height: 60 }) => {
    drawn.length = 0;
    menu.paint(image, box, focused);
    const rows = new Map(drawn.map((row) => [row.index, row]));
    return [...rows.values()].sort((a, b) => a.index - b.index);
  };
  return { menu, paint, drawn, exits, selected, image };
}

test('defaults to the first selectable item and lays rows out from the box top', () => {
  const { menu, paint } = stringMenu();
  assert.equal(menu.selectedIndex, 0);
  const rows = paint();
  assert.deepEqual(rows.map((r) => r.item), ['a', 'b', 'c'], 'only rows that fully fit are drawn');
  assert.deepEqual(rows.map((r) => r.y), [5, 25, 45], 'rows inside the box, the selected one too, draw in place');
  assert.ok(rows.every((r) => !r.scratch));
  assert.equal(rows[0].width, 80);
  assert.equal(rows[0].height, 20);
  assert.ok(rows.every((r) => r.focused));
  assert.equal(paint(false)[0].focused, false);
});

test('rowGap shrinks the drawable box without changing the pitch', () => {
  const { paint } = stringMenu({ rowGap: 1 });
  const rows = paint();
  assert.deepEqual(rows.map((r) => r.height), [19, 19, 19]);
  assert.deepEqual(rows.map((r) => r.y), [5, 25, 45]);
});

test('scrolling keeps the selection and its neighbors visible and aligns the viewport to a row top', async () => {
  const { menu, paint } = stringMenu();
  await menu.handleInput({ type: 'scroll-down' });
  assert.deepEqual(paint().map((r) => r.item), ['a', 'b', 'c'], 'b and both neighbors already fit');
  await menu.handleInput({ type: 'scroll-down' });
  assert.deepEqual(paint().map((r) => r.item), ['b', 'c', 'd'], 'c reveals d below it');
  await menu.handleInput({ type: 'scroll-down' });
  assert.equal(menu.selectedIndex, 3);
  assert.deepEqual(paint().map((r) => r.item), ['c', 'd', 'e']);
  assert.equal(menu.scrollTop, 40);
  await menu.handleInput({ type: 'scroll-up' });
  await menu.handleInput({ type: 'scroll-up' });
  await menu.handleInput({ type: 'scroll-up' });
  assert.equal(menu.selectedIndex, 0);
  assert.deepEqual(paint().map((r) => r.item), ['a', 'b', 'c']);
  assert.equal(menu.scrollTop, 0);
});

test('padTop and padBottom are blank rows inside the scrolled content, shown only at its ends', async () => {
  // A box that runs to a window's edges: 8px of padding scrolls with the rows.
  const box = { x: 10, y: 5, width: 80, height: 60, padTop: 8, padBottom: 8 };
  const { menu, paint, image } = stringMenu();
  const step = async (type) => { await menu.handleInput({ type }); paint(true, box); return menu.scrollTop; };
  const rows = paint(true, box);
  assert.equal(menu.scrollTop, 0);
  assert.equal(rows[1].y, 5 + 8 + 20, 'rows start below the padding');
  assert.equal(menu.indexAt(5 + 4), null, 'the padding is no row');
  assert.equal(menu.indexAt(5 + 8), 0);
  assert.equal(menu.overflows, true);
  // Rows scrolled off are cut at the box's edge: the viewport rests on a row
  // top, without the padding, until the first row comes back.
  assert.equal(await step('scroll-down'), 0);
  assert.equal(await step('scroll-down'), 28, 'b sits right at the top edge');
  assert.equal(menu.indexAt(5), 1);
  assert.equal(await step('scroll-down'), 28);
  assert.equal(await step('scroll-down'), 68, 'the last row shows with the padding under it');
  assert.equal(menu.selectedIndex, 4);
  assert.equal(await step('scroll-up'), 68);
  assert.equal(await step('scroll-up'), 28);
  assert.equal(await step('scroll-up'), 28);
  assert.equal(await step('scroll-up'), 0, 'back at the first row, its padding shows again');
  // Content that fits just sits below the top padding.
  const short = stringMenu({ items: ['a', 'b'] });
  const drawn = short.paint(true, box);
  assert.equal(short.menu.overflows, false);
  assert.equal(drawn[1].y, 5 + 8 + 20);
  // A scrollbar spans the padded content.
  const before = image.pixels.slice();
  menu.drawScrollbar(image, 95, 5, 60);
  assert.ok(image.pixels.some((value, index) => value !== before[index]));
});

test('without wrap the ends call the exit callbacks and hold the selection', async () => {
  const { menu, exits } = stringMenu();
  await menu.handleInput({ type: 'scroll-up' });
  assert.equal(menu.selectedIndex, 0);
  assert.equal(exits.top, 1);
  menu.select(4);
  await menu.handleInput({ type: 'scroll-down' });
  assert.equal(menu.selectedIndex, 4);
  assert.equal(exits.bottom, 1);
});

test('with wrap the ends connect and the exit callbacks stay quiet', async () => {
  const { menu, exits } = stringMenu({ wrap: true });
  await menu.handleInput({ type: 'scroll-up' });
  assert.equal(menu.selectedIndex, 4);
  await menu.handleInput({ type: 'scroll-down' });
  assert.equal(menu.selectedIndex, 0);
  assert.deepEqual(exits, { top: 0, bottom: 0 });
});

test('navigation skips unselectable items and never lands on them', async () => {
  const { menu } = stringMenu({
    items: ['Group', 'a', 'b', 'Group 2', 'c'],
    isSelectable: (item) => !item.startsWith('Group'),
  });
  assert.equal(menu.selectedIndex, 1, 'initial selection skips the leading heading');
  await menu.handleInput({ type: 'scroll-down' });
  await menu.handleInput({ type: 'scroll-down' });
  assert.equal(menu.selectedIndex, 4, 'the heading between b and c is skipped');
  await menu.handleInput({ type: 'scroll-down' });
  assert.equal(menu.selectedIndex, 4);
  menu.select(3);
  assert.equal(menu.selectedIndex, 4, 'selecting a heading lands on the next selectable item');
  menu.select(0);
  assert.equal(menu.selectedIndex, 1);
});

test('a null selection draws no highlight, and scrolling from it picks an end', async () => {
  const { menu, paint } = stringMenu({ selectedIndex: null });
  assert.equal(menu.selectedIndex, null);
  assert.equal(menu.selectedItem, null);
  assert.ok(paint().every((r) => !r.selected && !r.scratch));
  assert.equal(await menu.handleInput({ type: 'click' }), false);
  await menu.handleInput({ type: 'scroll-up' });
  assert.equal(menu.selectedIndex, 4);
  menu.select(null);
  await menu.handleInput({ type: 'scroll-down' });
  assert.equal(menu.selectedIndex, 0);
});

test('with nothing selectable, up and down page the content and exit at the ends', async () => {
  const { menu, paint, exits } = stringMenu({ isSelectable: () => false });
  paint();
  assert.equal(menu.selectedIndex, null);
  await menu.handleInput({ type: 'scroll-down' });
  assert.equal(menu.scrollTop, 20);
  await menu.handleInput({ type: 'scroll-down' });
  assert.equal(menu.scrollTop, 40, 'clamped to the content end');
  await menu.handleInput({ type: 'scroll-down' });
  assert.equal(exits.bottom, 1);
  await menu.handleInput({ type: 'scroll-up' });
  await menu.handleInput({ type: 'scroll-up' });
  assert.equal(menu.scrollTop, 0);
  await menu.handleInput({ type: 'scroll-up' });
  assert.equal(exits.top, 1);
});

test('click activates the selected item and reports other events as unhandled', async () => {
  const { menu, selected } = stringMenu();
  menu.select(2);
  assert.equal(await menu.handleInput({ type: 'click' }), true);
  assert.deepEqual(selected, [{ item: 'c', index: 2 }]);
  assert.equal(await menu.handleInput({ type: 'double-click' }), false);
});

test('setItems keeps the index by default, takes an explicit one, and holds the selected row in place', () => {
  const { menu, paint } = stringMenu();
  menu.select(3);
  paint();
  assert.equal(menu.scrollTop, 40, 'row d sits above its neighbor e at the bottom of the viewport');
  menu.setItems(['x', 'y', 'z', 'd2', 'e2', 'f2', 'g2']);
  assert.equal(menu.selectedIndex, 3);
  assert.equal(menu.scrollTop, 40);
  menu.setItems(['x', 'y', 'z', 'w', 'v', 'u', 'd3'], 6);
  assert.equal(menu.selectedIndex, 6);
  paint();
  assert.equal(menu.scrollTop, 80, 'row d3 (top 120) stays at the bottom, 40 px below the viewport top');
  menu.setItems(['only'], null);
  assert.equal(menu.selectedIndex, null);
  menu.setItems(['p', 'q'], 9);
  assert.equal(menu.selectedIndex, 1, 'an out-of-range index clamps');
});

test('variable heights: the layout follows getHeight and partial rows are clipped', () => {
  const heights = { a: 10, b: 30, c: 15, d: 40, e: 5 };
  const { menu, paint } = stringMenu({ getHeight: (item) => heights[item] });
  let rows = paint();
  assert.deepEqual(rows.map((r) => [r.item, r.y, r.height, r.scratch]),
    [['a', 5, 10, false], ['b', 15, 30, false], ['c', 45, 15, false], ['d', 0, 40, true]],
    'd is drawn in a scratch image and clipped to the viewport');
  menu.select(3);
  rows = paint();
  assert.equal(menu.scrollTop, 40, 'aligned to the top of row c');
  assert.deepEqual(rows.map((r) => [r.item, r.y]), [['c', 5], ['d', 20], ['e', 60]], 'e fits under d exactly');
  assert.equal(menu.overflows, true);
});

test('a partially visible row shows only its top, hinting at more rows', () => {
  const menu = new Menu({ items: ['a', 'b', 'c', 'd'], getHeight: () => 20,
    draw: ({ image, x, y, width, height }) => image.fillRect(x, y, width, height, 200) });
  const image = new GrayImage(20, 60);
  menu.paint(image, { x: 0, y: 5, width: 20, height: 50 }, true);
  const column = Array.from({ length: 60 }, (_, y) => image.pixels[y * 20]);
  assert.deepEqual(column.slice(25, 55), new Array(30).fill(200), 'rows b and the top half of c');
  assert.deepEqual(column.slice(55), new Array(5).fill(0), 'nothing below the box');
});

test('a selected row taller than the box is drawn from its top', () => {
  const { menu, paint } = stringMenu({ getHeight: (item) => (item === 'c' ? 90 : 20) });
  menu.select(2);
  const rows = paint();
  assert.deepEqual(rows.map((r) => r.item), ['c']);
  assert.equal(menu.scrollTop, 40);
});

test('the selection re-validates against items edited in place', async () => {
  const items = ['a', 'b', 'c'];
  const { menu } = stringMenu({ items });
  menu.select(2);
  items.length = 1;
  assert.equal(menu.selectedIndex, 0);
  items.length = 0;
  assert.equal(menu.selectedIndex, null);
  items.push('z');
  await menu.handleInput({ type: 'scroll-down' });
  assert.equal(menu.selectedIndex, 0);
});

test('the highlight is a replayed box over the selected row, drawn in place', () => {
  const { paint, image } = stringMenu();
  const rows = paint();
  assert.equal(rows[0].scratch, false);
  const selection = image.draws.find((d) => d.presentation);
  assert.ok(selection);
  assert.equal(selection.x, 10);
  assert.equal(selection.y, 5);
  const box = (draw) => draw.presentation.displayList.calls;
  assert.equal(box(selection).length, 1, 'the box alone: the row is in the pixels');
  assert.equal(box(selection)[0].radius, 8);
  assert.equal(box(selection)[0].background, 1, 'MENU_HIGHLIGHT_FILL as a level');
  assert.equal(box(selection)[0].border, 3, 'MENU_HIGHLIGHT_STROKE as a level');
  assert.deepEqual(selection.presentation.displayList.resources, []);
  const unfocused = new GrayImage(100, 100);
  stringMenu().menu.paint(unfocused, { x: 0, y: 0, width: 50, height: 50 }, false);
  assert.equal(box(unfocused.draws.find((d) => d.presentation))[0].background, 0);
  const plain = new GrayImage(100, 100);
  stringMenu({ highlight: false }).menu.paint(plain, { x: 0, y: 0, width: 50, height: 50 }, true);
  assert.equal(plain.draws.some((d) => d.presentation), false);
});

test('hot-updating the shared highlight repaints a scrolled menu in place', () => {
  const { loader } = require('./helpers/load-typescript.cjs');
  const stylePath = './_menu-highlight-style';
  const mocks = { [stylePath]: { highlightFill: 15, highlightStroke: 45 } };
  let applyUpdate;
  const module = { hot: { accept(path, callback) {
    assert.equal(path, stylePath);
    applyUpdate = callback;
  } } };
  const load = loader({ module }, mocks);
  const core = load('app/ui/menu-core.ts');
  const { GrayImage: HotImage } = load('app/graphics/image.ts');
  const menu = new core.Menu({
    items: ['a', 'b', 'c', 'd', 'e', 'f'],
    selectedIndex: 4,
    getHeight: () => 20,
    draw: () => {},
  });
  function highlight(focused) {
    const image = new HotImage(100, 100);
    menu.paint(image, { x: 0, y: 0, width: 50, height: 40 }, focused);
    return image.draws.find((draw) => draw.presentation).presentation.displayList.calls[0];
  }
  assert.equal(highlight(true).background, 1);
  const scrollTop = menu.scrollTop;
  assert.ok(scrollTop > 0);
  let repaints = 0;
  core.setMenuHighlightRepaint(() => repaints++);
  mocks[stylePath] = { highlightFill: 80, highlightStroke: 144 };
  applyUpdate();
  assert.equal(repaints, 1);
  const updated = highlight(true);
  assert.equal(updated.background, 5);
  assert.equal(updated.border, 9);
  const unfocused = highlight(false);
  assert.equal(unfocused.background, 0);
  assert.equal(unfocused.border, 9);
  assert.equal(menu.selectedIndex, 4);
  assert.equal(menu.scrollTop, scrollTop);
});

test('indexAt maps a viewport coordinate to the selectable item under it', () => {
  const { menu, paint } = stringMenu({ isSelectable: (item) => item !== 'b' });
  paint();
  assert.equal(menu.indexAt(4), null, 'above the box');
  assert.equal(menu.indexAt(5), 0);
  assert.equal(menu.indexAt(30), null, 'row b is not selectable');
  assert.equal(menu.indexAt(50), 2);
  assert.equal(menu.indexAt(65), null, 'below the box');
});

test('the scrollbar tracks the pixel scroll fraction', () => {
  const { menu, paint, image } = stringMenu();
  paint();
  image.clear();
  menu.drawScrollbar(image, 95, 5, 60);
  assert.equal(image.getPixel(95, 5), 120, 'thumb at the top');
  assert.equal(image.getPixel(95, 60), 30, 'track below it');
  menu.select(4);
  paint();
  image.clear();
  menu.drawScrollbar(image, 95, 5, 60);
  assert.equal(image.getPixel(95, 5), 30);
  assert.equal(image.getPixel(95, 64), 120, 'thumb at the bottom');
  const short = stringMenu({ items: ['a'] });
  short.paint();
  short.image.clear();
  short.menu.drawScrollbar(short.image, 95, 5, 60);
  assert.equal(short.image.getPixel(95, 5), 0, 'no scrollbar when the content fits');
});

test('a menu created empty starts on the first selectable item once items arrive', () => {
  const { menu } = stringMenu({ items: [], isSelectable: (item) => !item.startsWith('Group') });
  assert.equal(menu.selectedIndex, null);
  menu.setItems(['Group', 'a', 'b']);
  assert.equal(menu.selectedIndex, 1, 'skips a leading heading');
  menu.setItems([]);
  assert.equal(menu.selectedIndex, null);
  menu.setItems(['x', 'y']);
  assert.equal(menu.selectedIndex, 0, 'emptying and refilling starts over at the top');
});

test('an explicit deselection survives setItems until the user or caller selects', async () => {
  const { menu } = stringMenu({ items: [] , selectedIndex: null });
  menu.setItems(['a', 'b']);
  assert.equal(menu.selectedIndex, null, 'constructed with no selection');
  menu.select(1);
  menu.setItems(['a', 'b', 'c'], null);
  menu.setItems(['a', 'b', 'c', 'd']);
  assert.equal(menu.selectedIndex, null, 'setItems without an index keeps the deselection');
  await menu.handleInput({ type: 'scroll-down' });
  assert.equal(menu.selectedIndex, 0);
  menu.setItems([]);
  menu.setItems(['p', 'q']);
  assert.equal(menu.selectedIndex, 0, 'scrolling ended the deselection');
});

test('setItems never leaves the viewport scrolled past the end of the list', () => {
  // Box 60px, rows 20px: a 3-row list fits, so it must sit at the top.
  const { menu, paint } = stringMenu({ items: ['b', 'c', 'd'] });
  menu.select(2);
  paint();
  assert.equal(menu.scrollTop, 0);
  menu.setItems(['a', 'b', 'c'], 2);
  assert.deepEqual(paint().map((r) => r.item), ['a', 'b', 'c'], 'a row sorted in above stays visible');
  assert.equal(menu.scrollTop, 0);
  // The selected row near the top of a scrolled viewport loses the rows below it:
  // keeping its on-screen position would leave a gap, so pull back to show the end.
  const long = stringMenu({ items: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] });
  long.menu.select(6);
  long.paint();
  long.menu.select(4);
  long.paint();
  assert.equal(long.menu.scrollTop, 60, 'd, above e, is the top row');
  long.menu.setItems(['a', 'b', 'c', 'd', 'e'], 4);
  assert.deepEqual(long.paint().map((r) => r.item), ['c', 'd', 'e']);
  assert.equal(long.menu.scrollTop, 40);
});
