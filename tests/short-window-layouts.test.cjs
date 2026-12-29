const test = require('node:test');
const assert = require('node:assert/strict');
const { loader } = require('./helpers/load-typescript.cjs');
const { bordered, edged } = require('./helpers/viewport.cjs');
const { GrayImage } = require('../.test-build/app/graphics/image.js');

// Layouts that follow the window's height: fixed art on a G2, whose windows
// are 260 rows or more, and closed up or scaled down in a RayNeo iO's, which
// are 192 rows beside its side strip, 164 over a bottom switcher row, and
// 191 when the status bar shares that row.
const G2_HEIGHTS = [260, 287, 452];
const IO_HEIGHTS = [192, 191, 164];
const load = loader({}, { '../../ui/shell/geometry': { MIN_WINDOW_HEIGHT: 288, TOP_BAR_HEIGHT: 28 } });
/** A value from a loaded module, copied into this realm so it compares with literals here. */
const plain = (value) => JSON.parse(JSON.stringify(value));

test('Blocks: the board is 12px cells in a G2 window, and shrinks to fit a shorter one with its panel', () => {
  const { boardLayout, statValueFits, ROWS, COLS, LAYOUT_HEIGHT } = load('app/apps/blocks/board-layout.ts');
  assert.deepEqual([COLS, ROWS, LAYOUT_HEIGHT], [10, 20, 260]);
  for (const height of G2_HEIGHTS) {
    // The fixed art, drawn 260 rows tall and centred in a taller window.
    assert.deepEqual({ ...boardLayout(height) },
      { cell: 12, boardY: 10, boardHeight: 240, height: 260, statTop: 20, statStep: 60, full: true }, `${height}`);
  }
  const cells = {};
  for (const height of IO_HEIGHTS) {
    const layout = boardLayout(height);
    cells[height] = layout.cell;
    assert.equal(layout.full, false);
    assert.equal(layout.height, height, 'drawn at the window\'s height');
    assert.equal(layout.boardHeight, ROWS * layout.cell);
    // The whole board, and its frame two rows outside it, are in the window.
    assert.ok(layout.boardY - 2 >= 0 && layout.boardY + layout.boardHeight + 2 <= height, `${height}: ${JSON.stringify(layout)}`);
    // As large as fits: another pixel a cell would not.
    assert.ok(ROWS * (layout.cell + 1) + 8 > height, `${height}`);
    // Three stats (a label, and a value 18 rows under it) share the board's rows.
    assert.equal(layout.statTop, layout.boardY);
    const valueHeight = statValueFits(layout, 32) ? 32 : 24;
    assert.ok(18 + valueHeight <= layout.statStep, `${height}: a stat fits its step`);
    assert.ok(layout.statTop + 2 * layout.statStep + 18 + valueHeight <= layout.boardY + layout.boardHeight, `${height}: the last stat ends by the board's bottom`);
  }
  assert.deepEqual(cells, { 192: 9, 191: 9, 164: 7 });
  // A tiny window still gets a board it can draw.
  assert.equal(boardLayout(60).cell, 6);
});

test('Minesweeper: cells are 26px in a G2 window, and shrink with their flags, mines and panel in a shorter one', () => {
  const { cellSize, scaled, panelLayout, ROWS, CELL, BOARD_FRAME } = load('app/apps/minesweeper/board-layout.ts');
  assert.deepEqual([ROWS, CELL, BOARD_FRAME], [9, 26, 2]);
  // A G2 window's padded height (260 less 8 at the top bar's line) and anything taller: full size.
  for (const available of [252, 260, 444]) assert.equal(cellSize(available), 26);
  // A RayNeo iO's: 192 less the top bar's 8; a framed 191 or 164 less 8 above and below.
  const cells = [184, 175, 148].map(cellSize);
  assert.deepEqual(cells, [20, 19, 16]);
  [184, 175, 148].forEach((available, index) => {
    assert.ok(ROWS * cells[index] + 2 * BOARD_FRAME <= available, `${available}: the board and its frame fit`);
  });
  assert.equal(cellSize(40), 12, 'never smaller than a cell can be drawn');
  // Art drawn for a 26px cell keeps its proportions.
  assert.deepEqual([scaled(10, 26), scaled(10, 20), scaled(6, 16), scaled(9, 16)], [10, 8, 4, 6]);

  // The full panel, as it always was: stats stacked, the difficulty under them, hints at the foot.
  assert.deepEqual(plain(panelLayout(26, 19, 24, false)), {
    mines: { x: 0, y: 0 }, time: { x: 0, y: 62 }, largeValues: true, difficultyY: 126, hintYs: [186, 208], resultYs: [152, 178, 198],
  });
  // A shorter board's panel: the stats side by side in the medium font, and nothing overlapping.
  for (const cell of cells) {
    for (const over of [false, true]) {
      const panel = panelLayout(cell, 14, 24, over);
      const where = `cell ${cell}${over ? ', game over' : ''}`;
      assert.deepEqual(plain([panel.mines, panel.time, panel.largeValues]), [{ x: 0, y: 0 }, { x: 96, y: 0 }, false], where);
      const statsBottom = 18 + 24;
      const foot = over ? panel.resultYs : panel.hintYs;
      assert.ok(statsBottom <= foot[0], `${where}: the stats end above the foot`);
      if (panel.difficultyY !== null) {
        assert.ok(panel.difficultyY >= statsBottom && panel.difficultyY + 14 <= foot[0], `${where}: the difficulty sits between them`);
      }
      // The foot's last line ends on the board.
      assert.ok(foot.at(-1) + 14 <= ROWS * cell, where);
      assert.ok(foot.every((y, index) => index === 0 || y - foot[index - 1] >= 14), `${where}: the foot's lines are a line apart`);
    }
  }
  assert.notEqual(panelLayout(20, 14, 24, true).difficultyY, null);
  // Where the result would run into it, the difficulty line gives way.
  assert.equal(panelLayout(14, 14, 24, true).difficultyY, null);
});

test('Pinball: the table is drawn one to one in a G2 window, and scaled to a shorter one\'s height', () => {
  const { tableView, onScreen, radiusOnScreen, panelLayout, LAYOUT_HEIGHT } = load('app/apps/pinball/table-view.ts');
  // The table's own extent (the worker's BOTTOM and RIGHT), and its panel's left.
  const TABLE_BOTTOM = 256, TABLE_RIGHT = 260, PANEL_X = 310;
  assert.equal(LAYOUT_HEIGHT, 260);
  for (const height of G2_HEIGHTS) {
    const view = tableView(height);
    assert.deepEqual({ ...view }, { scale: 1, height: 260 });
    // Coordinates pass through untouched, fractions and all, as they were always drawn.
    assert.deepEqual([onScreen(view, 246), onScreen(view, 12.5), radiusOnScreen(view, 6)], [246, 12.5, 6]);
    assert.deepEqual(plain(panelLayout(view)), {
      stats: [{ x: 0, y: 12 }, { x: 0, y: 84 }, { x: 0, y: 148 }], valueOffset: 18, largeValues: true, hintYs: [216, 236],
    });
  }
  for (const height of IO_HEIGHTS) {
    const view = tableView(height);
    assert.equal(view.height, height);
    assert.ok(view.scale < 1 && view.scale > 0.6);
    // The whole table is in the window: its drain, flippers and all.
    assert.ok(onScreen(view, TABLE_BOTTOM) < height, `${height}`);
    assert.ok(Number.isInteger(onScreen(view, 12.5)));
    assert.ok(radiusOnScreen(view, 6) >= 4 && radiusOnScreen(view, 0.5) === 1);
    // The panel starts clear of the table, and has the room of a 476px window.
    const panelX = onScreen(view, PANEL_X);
    assert.ok(panelX > onScreen(view, TABLE_RIGHT) + 20 && panelX + 96 + 84 <= 476, `${height}`);
    // Score on a row of its own; ball and high score share the next; hints at the foot, clear of both.
    const panel = panelLayout(view);
    assert.equal(panel.largeValues, false);
    const [score, ball, high] = panel.stats;
    assert.ok(score.y + panel.valueOffset + 24 <= ball.y, `${height}`);
    assert.deepEqual([ball.y, high.x > ball.x], [high.y, true]);
    assert.ok(ball.y + panel.valueOffset + 24 <= panel.hintYs[0], `${height}: the stats end above the hints`);
    assert.ok(panel.hintYs[1] - panel.hintYs[0] >= 14 && panel.hintYs[1] + 14 <= height, `${height}`);
  }
});

test('Music: a short window\'s now-playing header gives up a row of metadata and as much album art', () => {
  const { nowPlayingHeader, metadataLineBudget, metadataLines, TITLE_GAP } = load('app/apps/music/now-playing-layout.ts');
  for (const height of G2_HEIGHTS) {
    assert.deepEqual({ ...nowPlayingHeader(height) }, { artSize: 112, progressBarOffsetY: 116, listOffsetY: 128 }, `${height}`);
  }
  for (const height of IO_HEIGHTS) {
    assert.deepEqual({ ...nowPlayingHeader(height) }, { artSize: 96, progressBarOffsetY: 100, listOffsetY: 112 }, `${height}`);
  }
  // The lines above the progress bar's times, as the page works them out: the first line 2 rows under the art's
  // top, a step of a line and 3 rows, and the time labels' baseline 3 rows above the bar.
  const budget = (header, lineHeight, ascent) => metadataLineBudget(lineHeight, lineHeight + 3, 2, header.progressBarOffsetY - 3 - ascent);
  const full = nowPlayingHeader(260), compact = nowPlayingHeader(192);
  // A RayNeo iO's default font (Roboto Light 12: 14 rows, 11 above the baseline) had five lines in the full header.
  assert.equal(budget(full, 14, 11), 5);
  assert.deepEqual({ ...metadataLines(5) }, { titleLines: 2, album: true, player: true });
  // The compact header has four: the title on one line, then artist, album and player, as a G2's default font shows.
  assert.equal(budget(compact, 14, 11), 4);
  assert.equal(budget(full, 19, 15), 4);
  assert.deepEqual({ ...metadataLines(4) }, { titleLines: 1, album: true, player: true });
  // The last of them fits above the time labels.
  const lastLineBottom = 2 + TITLE_GAP + 3 * 17 + 14;
  assert.ok(lastLineBottom <= compact.progressBarOffsetY - 3 - 11);
  // Larger fonts drop the player's line, then the album's, rather than write over the times.
  assert.equal(budget(compact, 19, 15), 3);
  assert.deepEqual({ ...metadataLines(3) }, { titleLines: 1, album: true, player: false });
  assert.deepEqual({ ...metadataLines(2) }, { titleLines: 1, album: false, player: false });
  assert.equal(budget(compact, 40, 30), 1, 'never less than the title');
  assert.deepEqual({ ...metadataLines(1) }, { titleLines: 1, album: false, player: false });
  // What the lists under the header gain in a 192-row window with the top bar's padding: a row.
  assert.equal((192 - 9 - compact.listOffsetY) - (192 - 9 - full.listOffsetY), 16);
});

// The Weather page over recording fonts, a stand-in forecast list, and a current reading with three forecast periods.
function weatherPage(viewport, lineHeights, ruleValue = 40) {
  const text = [];
  const font = (role) => ({
    role, lineHeight: lineHeights[role], ascent: Math.round(lineHeights[role] * 0.8),
    measureText: (value) => Math.ceil(value.length * lineHeights[role] * 0.45),
    getGlyph: () => null, hasGlyph: () => true,
    drawText(_image, x, y, value) { text.push({ role, text: value, x, y, bottom: y + lineHeights[role] }); },
  });
  const fonts = { small: font('small'), medium: font('medium'), large: font('large') };
  let listBox = null;
  class Menu {
    setItems() {}
    paint(_image, box) { listBox = box; }
  }
  const period = (name) => ({ name, temperatureF: 60, precipitationPercent: 10, shortForecast: 'Cloudy', isDaytime: true });
  const weather = {
    phase: 'ready', status: '', locationName: 'Springfield', source: 'nws', forecast: ['Tonight', 'Tuesday', 'Tuesday Night'].map(period),
    current: { temperatureF: 71, condition: 'rain', isDaytime: true, description: 'Light rain', humidityPercent: 60,
      windSpeedMph: 5, windDirection: 'NW', observed: true, timestampMs: Date.now() },
  };
  const loadPage = loader({ Date }, {
    '../../graphics/ui-fonts': { getDefaultSmallFont: () => fonts.small, getDefaultMediumFont: () => fonts.medium, getDefaultLargeFont: () => fonts.large },
    '../../graphics/image': { GrayImage },
    '../../graphics/textwrap': require('../.test-build/app/graphics/textwrap.js'),
    '../../native/weather': { WEATHER_SOURCE_NAMES: { nws: 'NWS' } },
    '../../ui/gestures': { GESTURE_CLICK: '*' },
    '../../ui/layers': {},
    '../../ui/menu-core': { Menu },
    '../../ui/metrics': { centeredTextY: (_font, top) => top, lineStep: (f) => f.lineHeight + 2, tightRowHeight: (f) => f.lineHeight },
    '../../ui/dashboard-settings': { distanceUnitSetting: { get: () => 'imperial' } },
    '../../ui/shell/geometry': { MIN_WINDOW_HEIGHT: 288, TOP_BAR_HEIGHT: 28 },
    './weather-icons': { renderWeatherIcon: (_condition, _day, size) => new GrayImage(size, size, 200) },
    './temperature-format': { formatTemperature: (f) => `${f}°`, widestTemperatureSample: () => '100°' },
  });
  const { WeatherLayer } = loadPage('app/apps/weather/weather.ts');
  const image = new WeatherLayer(() => weather, () => {}, () => ({ ruleValue }))
    .paint({ stack: { getBaseSize: () => viewport, isFocused: () => true } });
  const baked = image.withDrawsBaked();
  let ruleY = -1;
  for (let y = 0; y < image.height && ruleY < 0; y++) {
    // The rule above the forecast: a dim line across the page's text.
    if (baked.getPixel(viewport.padding.left + 7, y) === ruleValue && baked.getPixel(viewport.width - viewport.padding.right - 9, y) === ruleValue) ruleY = y;
  }
  const icon = image.draws.find((draw) => draw.kind === 'image');
  return { text, listBox, ruleY, icon: { y: icon.y, bottom: icon.y + icon.source.height } };
}

test('Weather: a short window packs the current conditions close, and the forecast list gets the rows', () => {
  // A G2 window: the page's fixed rows under the top bar's padding.
  const g2 = weatherPage(bordered(576, 260), { small: 19, medium: 20, large: 27 });
  const line = (page, value) => page.text.find((entry) => entry.text === value);
  assert.deepEqual([line(g2, '71°').y, line(g2, 'Light rain').y, g2.ruleY, line(g2, 'Upcoming').y, g2.listBox.y], [8 + 34, 8 + 22, 8 + 90, 8 + 97, 8 + 116 - 2]);
  assert.equal(g2.listBox.y + g2.listBox.height, 260);

  // A RayNeo iO window at its default font: the top bar's line above it, the strip's to its left.
  const fonts = { small: 14, medium: 20, large: 27 };
  const io = weatherPage(edged(476, 192, 'top', 'left'), fonts);
  // Title, then the description's three lines right under it, and the temperature centred beside them with its icon.
  const description = ['Light rain', 'Humidity 60%   Wind NW 5 mph'].map((value) => line(io, value));
  const source = io.text.find((entry) => entry.text.startsWith('NWS observed'));
  assert.ok(description.every(Boolean) && source);
  assert.equal(description[0].y, 8 + 14 + 4);
  assert.ok(description[0].bottom <= description[1].y && description[1].bottom <= source.y);
  const temperature = line(io, '71°');
  assert.ok(temperature.y >= description[0].y && temperature.bottom <= source.bottom);
  // The rule clears all of them, and the icon; the headings and the list follow it closely.
  const contentBottom = Math.max(source.bottom, temperature.bottom, io.icon.bottom);
  assert.equal(io.ruleY, contentBottom + 4);
  const headings = line(io, 'Upcoming');
  assert.equal(headings.y, io.ruleY + 7);
  assert.equal(io.listBox.y, headings.y + 14 + 3 - 2);
  assert.equal(io.listBox.y + io.listBox.height, 192);
  // That is a row and more for the forecast over the G2's fixed rows in the same window.
  assert.ok(io.listBox.height - (192 - (8 + 116 - 2)) >= 16, `${io.listBox.height} rows of forecast`);

  // At the largest UI font the packed rows grow with it instead of overlapping.
  const large = weatherPage(edged(476, 192, 'top', 'left'), { small: 21, medium: 24, large: 30 }, 70);
  const largeSource = large.text.find((entry) => entry.text.startsWith('NWS observed'));
  assert.ok(large.ruleY >= largeSource.bottom && line(large, 'Upcoming').y > large.ruleY);
  assert.ok(large.listBox.y >= line(large, 'Upcoming').bottom - 2 && large.listBox.height > 0);
});
