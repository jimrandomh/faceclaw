const test = require('node:test');
const assert = require('node:assert/strict');
const { appLoader } = require('./helpers/app-loader.cjs');

const CHAR_WIDTH = 8;
/** Every character CHAR_WIDTH wide and `lineHeight` high. */
const fontOf = lineHeight => ({
  lineHeight, ascent: lineHeight, measureText: text => text.length * CHAR_WIDTH,
  getGlyph: () => ({ dwidthX: CHAR_WIDTH, bbxWidth: CHAR_WIDTH, bbxHeight: lineHeight, bbxX: 0, bbxY: 0 }),
});

/** The y of each body line paintInputDialog draws in a font this high, and where the menu begins. */
function bodyLines(lineHeight, text) {
  const font = fontOf(lineHeight);
  const load = appLoader({ 'graphics/ui-fonts': { getDefaultSmallFont: () => font } }, { isIOS: true });
  const { createInputDialogMenu, paintInputDialog } = load('ui/shell/input-dialog');
  const { GrayImage } = load('graphics/image');
  const image = new GrayImage(640, 480, 0);
  const drawn = [];
  image.drawText = (_font, _x, y, line) => { drawn.push({ y, line }); };
  const menu = createInputDialogMenu([{ label: 'Send', dim: false }, { label: 'Cancel', dim: false }]);
  paintInputDialog(image, { title: 'Voice', status: 'Listening', text, menu });
  const words = new Set(text.split(' '));
  const isBody = ({ line }) => line.split(' ').every(word => words.has(word));
  return { lines: drawn.filter(isBody), menuTop: drawn.find(({ line }) => line === 'Send').y };
}

const message = Array.from({ length: 90 }, (_, index) => `word${index}`).join(' ');

for (const lineHeight of [12, 16, 19, 21]) {
  test(`dialog text in a font ${lineHeight} px high: no line runs into the next or the menu, and the end shows`, () => {
    const { lines, menuTop } = bodyLines(lineHeight, message);
    assert.ok(lines.length > 1);
    for (let index = 1; index < lines.length; index++) {
      assert.ok(lines[index].y - lines[index - 1].y >= lineHeight, `lines ${index - 1} and ${index}`);
    }
    assert.ok(lines.at(-1).y + lineHeight <= menuTop);
    assert.ok(lines.at(-1).line.endsWith('word89'));
  });
}
