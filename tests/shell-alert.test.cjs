const test = require('node:test');
const assert = require('node:assert/strict');
const { shellEnv } = require('./helpers/shell-env.cjs');

/** The alert's box and text lines, as drawn on the shell surface. */
function alert(env) {
  const { GrayImage } = env.load('graphics/image');
  const image = new GrayImage(640, 480), lines = [];
  let box;
  image.drawRect = (x, y, width, height) => { box = { x, y, width, height }; };
  image.drawText = (font, x, y, text) => { lines.push({ text, right: x + font.measureText(text), bottom: y + font.lineHeight }); };
  image.drawTextWrapped = ({ font, x, y, width, text }) => env.load('graphics/textwrap').wrapText(font, text, width)
    .forEach((line, index) => image.drawText(font, x, y + index * font.lineHeight, line));
  env.shell.stack.layers.at(-1).paint({}, () => image);
  return { box, lines };
}

test('an alert\'s box holds all of its text', () => {
  const env = shellEnv();
  const text = Array.from({ length: 70 }, (_, i) => `word${i}`).join(' ');
  env.shell.showAlert(text);
  const { box, lines } = alert(env);
  assert.equal(lines[0].text, 'Assistant');
  assert.equal(lines.slice(1).map((line) => line.text).join(' '), text);
  for (const line of lines) assert.ok(line.bottom <= box.y + box.height && line.right <= box.x + box.width, line.text);
});

test('an alert longer than the screen is cut with "..." and stays on it', () => {
  const env = shellEnv();
  env.shell.showProblem('Could not open Music', 'word '.repeat(2000));
  const { box, lines } = alert(env);
  assert.equal(lines[0].text, 'Could not open Music');
  assert.match(lines.at(-1).text, /\.\.\.$/);
  assert.ok(box.y + box.height <= 480);
});
