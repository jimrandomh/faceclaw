const test = require('node:test');
const assert = require('node:assert/strict');
const { shellEnv } = require('./helpers/shell-env.cjs');

/** The shell with `windows` windows open beside a side strip. */
function strip(position, layout, windows, settings = {}) {
  const e = shellEnv({ settings: { 'display.appSwitcherPosition': position, 'display.layout': layout, ...settings } });
  for (let index = 1; index < windows; index++) e.openApp(`app${index}`);
  const g = e.load('ui/shell/geometry'), window = e.shell.foregroundWindow();
  return { ...e, g, rect: () => ({ ...g.switcherRect(window.heightMode, window.appId) }) };
}

/** The visible icons' cells, found as touches find them. */
function cells(e) {
  const found = new Map(), { x: left, y: top, width, height } = e.rect();
  for (let y = top; y < top + height; y++) for (let x = left; x < left + width; x++) {
    const target = e.shell.windowAtSidebarPoint(x, y);
    if (!target) continue;
    const cell = found.get(target.windowId) ?? { left: x, right: x, top: y, bottom: y };
    found.set(target.windowId, { left: Math.min(cell.left, x), right: Math.max(cell.right, x), top: cell.top, bottom: y });
  }
  return [...found.values()];
}

test('a side switcher is as tall as the window beside it', () => {
  for (const [position, x] of [['left', 0], ['right', 576]]) {
    assert.deepEqual(strip(position, 'tall', 2).rect(), { x, y: 0, width: 64, height: 480 });
    // Full Screen is Tall beside a side switcher.
    assert.deepEqual(strip(position, 'fullscreen', 2).rect(), { x, y: 0, width: 64, height: 480 });
    assert.deepEqual(strip(position, 'band-middle', 2).rect(), { x, y: 96, width: 64, height: 288 });
  }
  // A RayNeo iO has only the one height.
  assert.deepEqual(strip('left', 'tall', 2, { deviceType: 'rayneo-io' }).rect(), { x: 0, y: 0, width: 64, height: 220 });
});

test('it fills its height with large icons before it takes a second column of small ones', () => {
  for (const position of ['left', 'right']) {
    // The most windows with large icons, and the most on screen at once.
    for (const [layout, large, visible] of [['tall', 11, 24], ['band-middle', 6, 12]]) {
      const largeCell = cells(strip(position, layout, 2))[0];
      const cellHeight = ({ top, bottom }) => bottom - top;
      for (const [windows, isLarge] of [[large, true], [large + 1, false], [visible + 3, false]]) {
        const e = strip(position, layout, windows), area = e.rect(), icons = cells(e), where = `${position} ${layout} ${windows}`;
        assert.equal(icons.length, Math.min(windows, visible), where);
        assert.equal(cellHeight(icons[0]) === cellHeight(largeCell), isLarge, where);
        for (const { top, bottom } of icons) {
          assert.ok(top >= area.y + e.g.TOP_BAR_HEIGHT && bottom < area.y + area.height, `${where}: clear of the status bar and the strip's end`);
        }
      }
    }
  }
});
