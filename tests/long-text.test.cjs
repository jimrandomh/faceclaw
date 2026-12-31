// Text too long for its place ends in "..." or wraps; it never runs past the
// edge of a menu or stops in the middle of a sentence.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { bordered } = require('./helpers/viewport.cjs');

const built = (file) => require(`../.test-build/app/${file}.js`);
const graphics = built('graphics/image');
const metrics = built('ui/metrics');
const menuCore = built('ui/menu-core');
const textwrap = built('graphics/textwrap');

const CHARACTER_WIDTH = 6;
const drawn = [];
const font = {
  lineHeight: 12, ascent: 10, descent: 2,
  getGlyph: () => ({ dwidthX: CHARACTER_WIDTH }),
  measureText: (text) => text.length * CHARACTER_WIDTH,
  drawText: (image, x, y, text, value) => { drawn.push({ text, x, y, value, width: image.width }); image.fillRect(x, y + 2, text.length * CHARACTER_WIDTH, 6, value); },
};
const fonts = { getDefaultSmallFont: () => font };

function load(file, modules) {
  const context = { exports: {}, require: (name) => { assert.ok(name in modules, `${name} in ${file}`); return modules[name]; } };
  vm.runInNewContext(ts.transpileModule(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText, context, { filename: file });
  return context.exports;
}

const numeric = { clamp: (n, lo, hi) => Math.max(lo, Math.min(hi, n)) };
const gestures = load('app/ui/gestures.ts', {});
const menu = load('app/ui/menu.ts', {
  './menu-animation-pref': built('ui/menu-animation-pref'), './animation-speed': built('ui/animation-speed'),
  '../native/settings-store': { getStringSetting: (_key, fallback) => fallback },
  '../graphics/screen-size': { screenWidth: () => 640, screenHeight: () => 480 },
  '../graphics/image': graphics, '../graphics/textwrap': textwrap, '../graphics/ui-fonts': fonts,
  '../util/numeric-util': numeric, './gestures': gestures, './metrics': metrics, './menu-core': menuCore,
});
const layers = load('app/ui/layers.ts', {
  './viewport': built('ui/viewport'), '../graphics/image': graphics, '../graphics/plane': built('graphics/plane'), './gestures': gestures,
  '../graphics/screen-size': { screenWidth: () => 640, screenHeight: () => 480 },
  '../native/frame-timings': { spanCurrent: (_name, fn) => fn() },
});
const windowMenu = load('app/ui/window-menu.ts', {
  '../graphics/image': graphics, '../graphics/plane': built('graphics/plane'),
  '../util/numeric-util': numeric, './gestures': gestures, './layers': layers, './menu': menu, './system-menu': { systemMenuEntries: () => [], initialSystemMenuIndex: () => 0 },
});
const { menuTextRows } = load('app/ui/menu-text-rows.ts', {
  '../graphics/textwrap': textwrap, '../graphics/ui-fonts': fonts, './menu': menu, './metrics': metrics, './window-menu': windowMenu,
});
const { SettingsPanelLayer } = load('app/ui/dashboard/settings-panel.ts', {
  '../../graphics/ui-fonts': fonts, '../../graphics/image': graphics, '../../graphics/textwrap': textwrap,
  '../gestures': {}, '../layers': {}, '../menu': menu, '../menu-core': menuCore, '../metrics': metrics,
  '../shell/shell': { shell: {} },
});

function context(viewport = bordered(576, 260)) {
  return { stack: { getBaseSize: () => viewport, isFocused: () => true } };
}
function texts(paint) {
  drawn.length = 0;
  paint();
  return drawn.map((line) => line.text);
}

test('clampLines marks what it leaves out, within the width', () => {
  const lines = ['aaaa', 'bbbb', 'cccc'];
  assert.deepEqual(textwrap.clampLines(font, lines, 3, 60), lines);
  assert.deepEqual(textwrap.clampLines(font, lines, 2, 60), ['aaaa', 'bbbb...']);
  const narrow = textwrap.clampLines(font, lines, 2, 5 * CHARACTER_WIDTH);
  assert.ok(font.measureText(narrow[1]) <= 5 * CHARACTER_WIDTH && narrow[1].endsWith('...'));
  assert.deepEqual(textwrap.clampLines(font, lines, 0, 60), []);
});

test('a floating menu keeps long labels and its title inside its box', () => {
  const long = 'x'.repeat(100);
  const layer = new windowMenu.WindowMenuLayer(long, [{ label: long, onSelect() {} }, { label: 'Short', onSelect() {} }]);
  const shown = texts(() => layer.paint(context(), () => new graphics.GrayImage(576, 260, 0)));
  assert.ok(shown.includes('Short'));
  const cut = shown.filter((text) => text.startsWith('xxx'));
  assert.ok(cut.length >= 2);
  const room = windowMenu.WINDOW_MENU_LAYOUT.width - 2 * menu.MENU_ROW_INSET;
  for (const text of cut) assert.ok(text.endsWith('...') && font.measureText(text) <= room, text);
});

/** An approval as T3 Code opens it: the command's rows, then the answers. */
function approval(command) {
  const rows = menuTextRows(command), chosen = [];
  const answers = ['Allow once', 'Decline'].map((label) => ({ label, onSelect: () => { chosen.push(label); } }));
  return { rows, chosen, layer: new windowMenu.WindowMenuLayer('Approve command?', [...rows, ...answers]) };
}

test('a tap right after an approval opens answers nothing; the answers come after the command', async () => {
  const { rows, chosen, layer } = approval('git log --oneline --since=yesterday --author=alex');
  assert.ok(rows.length > 1);
  await layer.handleInput({ type: 'click' }, context());
  assert.deepEqual(chosen, []);
  for (let i = 0; i < rows.length; i++) {
    await layer.handleInput({ type: 'click' }, context());
    assert.deepEqual(chosen, [], `row ${i} of the command`);
    await layer.handleInput({ type: 'scroll-down' }, context());
  }
  await layer.handleInput({ type: 'click' }, context());
  assert.deepEqual(chosen, ['Allow once']);
});

test('a swipe up from the start of a long command goes to its last answer', async () => {
  const { chosen, layer } = approval('word '.repeat(1000));
  await layer.handleInput({ type: 'scroll-up' }, context());
  await layer.handleInput({ type: 'click' }, context());
  assert.deepEqual(chosen, ['Decline']);
});

test('a command longer than the menu can be read to its end', async () => {
  const command = `${Array.from({ length: 200 }, (_, index) => `word${index}`).join(' ')} && rm -rf build`;
  const { rows, layer } = approval(command);
  assert.equal(rows.map((row) => row.label).join(' '), command);
  const seen = new Set();
  for (let i = 0; i < rows.length; i++) {
    for (const text of texts(() => layer.paint(context(), () => new graphics.GrayImage(576, 260, 0)))) seen.add(text);
    await layer.handleInput({ type: 'scroll-down' }, context());
  }
  for (const row of rows) assert.ok(seen.has(row.label), row.label);
});

async function helpText(description, viewport) {
  const items = Array.from({ length: 8 }, (_, index) => ({ label: `Row ${index}`, description, onSelect() {} }));
  const panel = new SettingsPanelLayer([{ label: 'Display', items }]);
  const ctx = context(viewport);
  await panel.handleInput({ type: 'click' }, ctx);
  const rows = texts(() => panel.paint(ctx)).filter((text) => text.startsWith('Row'));
  const { width, height } = ctx.stack.getBaseSize();
  const help = texts(() => panel.paintDescriptionOverlay(new graphics.GrayImage(width, height, 0), ctx));
  return { rows, help };
}

test('settings show the whole help text while three rows stay above it', async () => {
  const sentence = Array.from({ length: 50 }, (_, index) => `word${index}`).join(' ');
  const { rows, help } = await helpText(sentence);
  assert.ok(help.length > 3, `${help.length} lines`);
  assert.equal(help.join(' '), sentence);
  assert.ok(rows.length >= 3, `${rows.length} rows`);
});

test('help text that cannot fit ends in "..." and still leaves the rows room', async () => {
  const { rows, help } = await helpText('word '.repeat(400).trim());
  assert.ok(help.at(-1).endsWith('...'));
  assert.ok(rows.length >= 3, `${rows.length} rows`);
});
