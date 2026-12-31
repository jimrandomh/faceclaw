const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { appLoader } = require('./helpers/app-loader.cjs');

// A renderer without a rasterizer: every letter is a solid box half its size
// wide, sitting on the baseline; marks take no width.
const ADVANCE_UNITS = 64;
const isMark = (codePoint) => codePoint >= 0x064b && codePoint <= 0x0655;
const rendered = [];
const FONT_FILES = path.resolve(__dirname, '../app/fonts');
/** One installed font has the joined letters; one file can't be read. */
const readBinaryFile = (file) => file.endsWith('Missing.ttf') ? null
  : new Uint8Array(fs.readFileSync(path.join(FONT_FILES, file.endsWith('Arabic.ttf') ? 'vazirmatn/Vazirmatn-Regular.ttf' : 'ttf/Roboto-Light.ttf')));
const fontRenderer = {
  getFontMetrics: (_file, size) => `${size} ${Math.round(size / 4)} 0`,
  measureTextExact: (_file, text, size) => ([...text].length * size) / 2,
  renderGlyphCell: (file, size, codePoint) => {
    rendered.push({ file, size, codePoint });
    const width = codePoint === 0x20 ? 0 : Math.floor(size / 2), height = Math.floor(size / 4);
    const cell = Buffer.alloc(10 + width * height, 255);
    cell.writeUInt16LE(isMark(codePoint) ? 0 : (size / 2) * ADVANCE_UNITS, 0);
    cell.writeInt16LE(0, 2);
    cell.writeInt16LE(size - height, 4);
    cell.writeUInt16LE(width, 6);
    cell.writeUInt16LE(height, 8);
    return new Uint8Array(cell);
  },
};
const APP = path.resolve(__dirname, '../app');
const core = { File: { exists: () => false }, knownFolders: { documents: () => ({ path: '/documents' }), currentApp: () => ({ getFile: (file) => ({
  path: `/app/${file}`, readTextSync: () => fs.readFileSync(path.join(APP, file), 'utf8'),
}) }) } };
const EVENHUB_ADVANCE = 10;
const load = appLoader({
  'native/font-renderer': { fontRenderer }, 'native/file-access': { readBinaryFile }, '@nativescript/core': core,
  'native/lvgl-font': { lvglMetrics: () => [27, 22], lvglGlyph: () => new Uint8Array() },
  '@evenrealities/pretext': { getTextWidth: (text) => [...text].length * EVENHUB_ADVANCE },
  'graphics/ui-fonts': { getDefaultSmallFont: () => font, getDefaultMediumFont: () => font },
}, { isIOS: true });
const { visualLine, keepDirection, paragraphDirection } = load('graphics/rtl-text');
const { bidiLevels, containsRtl, visualOrder } = load('graphics/bidi');
const { TtfFont } = load('graphics/ttf-font');
const { getFont } = load('graphics/bdffont');
const { GrayImage } = load('graphics/image');
const { lineLeft, truncateText, wrapText } = load('graphics/textwrap');
const { drawRtlGridRow, layoutRtlRow, rtlScreenColumn } = load('apps/terminal/rtl-row');
const { wrapTranscribeText } = load('apps/transcribe/transcript-model');

const isRtlLine = (line) => paragraphDirection(line) === 'rtl';
const font = TtfFont.load('/fonts/Roboto-Light.ttf', 16);
const RLM = '\u200f', LRM = '\u200e';
/** Joined forms back to their letters, so that lines can be read here. */
const plain = (text) => text.normalize('NFKC');
/** The line from its left edge to its right. */
const shown = (text) => plain(visualLine(text).map(({ codePoint }) => String.fromCodePoint(codePoint)).join(''));
const reversed = (text) => [...text].reverse().join('');
const forms = (text) => visualLine(text).map(({ codePoint }) => codePoint.toString(16)).reverse().join(' ');
const glyphs = (image) => image.drawList.filter(({ kind }) => kind === 'glyph');

test('letters take the form their neighbours give them', () => {
  assert.equal(forms('ببب'), 'fe91 fe92 fe90');
  assert.equal(forms('ب'), '628');
  assert.equal(forms('پچژگکی'), 'fb58 fb7d fb8b fb94 fb91 fbfd');
  // Alef, dal, re and vav join only the letter before them.
  assert.equal(forms('دارو'), '62f 627 631 648');
  assert.equal(forms('باد'), 'fe91 fe8e 62f');
});

test('lam and alef merge, joined and not', () => {
  assert.equal(forms('سلام'), 'feb3 fefc 645');
  assert.equal(forms('لا'), 'fefb');
  assert.equal(forms('الآن'), '627 fef5 646');
});

test('a zero width non-joiner ends the join and is not drawn', () => {
  assert.equal(forms('می‌خواهم'), forms('می') + ' ' + forms('خواهم'));
  assert.equal(forms('ه‍'), 'feeb');
});

test('vowel marks stay with their letter and do not break the join', () => {
  const [first, second] = [...visualLine('مُحَ')].reverse();
  assert.deepEqual([first.codePoint, first.marks], [0xfee3, [0x064f]]);
  assert.deepEqual([second.codePoint, second.marks], [0xfea2, [0x064e]]);
  assert.equal(font.measureText('مُحَمَّد'), font.measureText('محمد'));
  // A mark between lam and alef belongs to the pair.
  assert.deepEqual(visualLine('لَا').map(({ codePoint, marks, length }) => [codePoint, marks, length]), [[0xfefb, [0x064e], 3]]);
});

test('Quranic marks stay with their letter too', () => {
  // A small high sukun (U+06E1) between seen and meem: seen is medial, meem final.
  assert.equal(forms('بِسۡمِ'), 'fe91 feb4 fee2');
  const marks = [[0x0610, 0x061a], [0x064b, 0x065f], [0x0670, 0x0670], [0x06d6, 0x06dc], [0x06df, 0x06e4], [0x06e7, 0x06e8], [0x06ea, 0x06ed]];
  for (const [first, last] of marks) for (let mark = first; mark <= last; mark++) {
    assert.equal(forms(`ب${String.fromCodePoint(mark)}ب`), 'fe91 fe90', mark.toString(16));
  }
});

test('Farsi runs from right to left, numbers inside it from left to right', () => {
  assert.equal(shown('کتاب خوب!'), `!${reversed('کتاب خوب')}`);
  assert.equal(shown('ساعت ۱۰:۳۰ شد'), `${reversed('شد')} ۱۰:۳۰ ${reversed('ساعت')}`);
  assert.equal(shown('ساعت 10:30 شد'), `${reversed('شد')} 10:30 ${reversed('ساعت')}`);
});

test('English inside Farsi, and Farsi inside English, each keep their order', () => {
  assert.equal(shown('قیمت iPhone 17 Pro بود'), `${reversed('بود')} iPhone 17 Pro ${reversed('قیمت')}`);
  assert.equal(shown('Meeting with علی رضا at 10:30'), `Meeting with ${reversed('علی رضا')} at 10:30`);
});

test('brackets and closing punctuation go with the text they belong to', () => {
  assert.equal(shown('من (در شهر) بودم.'), `.${reversed('بودم')} (${reversed('در شهر')}) ${reversed('من')}`);
  assert.equal(shown('نسخه (beta) شد'), `${reversed('شد')} (beta) ${reversed('نسخه')}`);
  assert.equal(shown('the word (شهر) is'), `the word (${reversed('شهر')}) is`);
});

test('both spellings of an angle bracket pair up', () => {
  const order = (text) => visualOrder(bidiLevels(Array.from(text, (char) => char.codePointAt(0))));
  const expected = order('a \u3008\u0633\u3009 b \u3008\u0633 a\u3009 \u0633');
  assert.deepEqual(order('a \u2329\u0633\u232a b \u2329\u0633 a\u232a \u0633'), expected);
  assert.deepEqual(order('a \u2329\u0633\u3009 b \u3008\u0633 a\u232a \u0633'), expected);
  assert.equal(shown('\u0633\u2329\u0634'), plain('\u0634\u232a\u0633'));
});

test('characters stand where ICU and FriBidi both put them', () => {
  // Random lines of letters, digits, brackets, separators and isolates, with the order both libraries give.
  const lines = [
    ['\u064e)" \u06860Y(,\u05d0\u06f3Y!\u0627[\u06f1', [15, 14, 13, 12, 10, 11, 9, 8, 7, 5, 6, 4, 3, 2, 1, 0]],
    ['\u06f2}<\u0698-Y\u061f)}\u05d0\u06cc \u06f1(\u06f2', [14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0]],
    [')\u0665\u0686 \u06f1"\u0009(]\u0665\u064e\u06f1\u2026\u0651\u0627', [14, 13, 12, 9, 10, 11, 8, 7, 6, 5, 4, 3, 2, 1, 0]],
    ['\u067eY)\u00090\u05d0\u061f\u05d0\u06f1/(>\u0644Z', [13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 1, 2, 0]],
    ['\u06a9;b\u2068\u200e\u06afZ.\u06af\u00ab\u0698.\u0686\u2069', [13, 4, 5, 6, 7, 12, 11, 10, 9, 8, 3, 2, 1, 0]],
    ['[\u2066\u20693(:-\u061f\u067e@\u2068\u0009\u2069/', [13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0]],
    [';%\u0645\u060c\u064e\u2026YY\u0009\u2069\u2026b', [9, 10, 11, 8, 6, 7, 5, 4, 3, 2, 1, 0]],
    ['1\u00ab\u2069\u06a9\u0664#{/\u2066;c\u2069', [11, 9, 10, 8, 7, 6, 5, 4, 3, 2, 1, 0]],
  ];
  for (const [text, order] of lines) {
    assert.deepEqual(visualOrder(bidiLevels(Array.from(text, (char) => char.codePointAt(0)))), order, text);
  }
});

test('text without right-to-left letters is drawn exactly as before', () => {
  for (const text of ['Hello, world 12:30', 'Café déjà', 'Привет', '日本語', '😀 ok']) assert.equal(containsRtl(text), false);
  for (const text of ['سلام', 'שלום', 'a ر b', '۱۲۳', RLM]) assert.equal(containsRtl(text), true);
});

test('a line measures what it draws, and its words are one glyph each', () => {
  const image = new GrayImage(300, 30);
  font.drawText(image, 10, 4, 'سلام Ali خوب', 200);
  const drawn = glyphs(image);
  assert.equal(drawn.length, 5);
  assert.equal(drawn[0].x, 10);
  const last = drawn.at(-1);
  assert.ok(Math.abs(last.x + last.glyph.advance - 10 - font.measureText('سلام Ali خوب')) <= 1);
  // The letters are the bundled face's, not whatever the system has.
  assert.ok(rendered.filter(({ codePoint }) => codePoint >= 0x600 && codePoint < 0xff00).every(({ file }) => file === '/app/fonts/vazirmatn/Vazirmatn-Light.ttf'));
});

test('an installed font with the joined forms draws the words with its own letters', () => {
  rendered.length = 0;
  const own = TtfFont.load('/fonts/Noto Sans Arabic.ttf', 16);
  own.drawText(new GrayImage(300, 30), 0, 0, 'سلام', 200);
  assert.ok(rendered.length > 0 && rendered.every(({ file }) => file === '/fonts/Noto Sans Arabic.ttf'));
});

test('a font file that cannot be read borrows the letters too', () => {
  rendered.length = 0;
  TtfFont.load('/fonts/Missing.ttf', 16).drawText(new GrayImage(300, 30), 0, 0, 'سلام', 200);
  assert.ok(rendered.length > 0 && rendered.every(({ file }) => file === '/app/fonts/vazirmatn/Vazirmatn-Regular.ttf'));
});

/** `count` different words of four letters. */
const manyWords = (count) => Array.from({ length: count }, (_, i) => [i % 11, Math.floor(i / 11) % 11, Math.floor(i / 121), 3]
  .map((letter) => 'بتسشصضعغفقک'[letter]).join(''));

test('a screen full of different words is put together once', () => {
  const words = manyWords(600);
  const draw = () => words.map((word) => {
    const image = new GrayImage(100, 30);
    font.drawText(image, 0, 0, word, 200);
    return glyphs(image)[0].glyph;
  });
  const first = draw();
  assert.equal(new Set(first).size, words.length);
  draw().forEach((glyph, i) => assert.equal(glyph, first[i]));
});

test('wrapping a long transcript again only measures what is new', () => {
  const { measureRtlText } = load('graphics/arabic-font');
  let measured = 0;
  const counting = { arabic: null, advance: () => { measured++; return 8; } };
  const transcript = Array.from({ length: 3 }, () => manyWords(607).join(' ')).join(' ');
  const wrap = (text) => {
    measured = 0;
    return wrapTranscribeText((line) => measureRtlText(counting, line), text, 500);
  };
  const lines = wrap(transcript);
  assert.ok(measured > transcript.length);
  assert.deepEqual(wrap(transcript), lines);
  assert.equal(measured, 0);
  wrap(`${transcript} سلام`);
  assert.ok(measured > 0 && measured < 100, `${measured}`);
});

test('each line of a text with line breaks is laid out by itself', () => {
  const image = new GrayImage(300, 60);
  font.drawText(image, 0, 0, 'سلام\nhello', 200);
  assert.deepEqual([...new Set(glyphs(image).map(({ y }) => y))], [0, font.lineHeight]);
  assert.equal(font.measureText('سلام\nhello world'), font.measureText('hello world'));
});

test('a word seen again is the same glyph, and its letters touch', () => {
  const image = new GrayImage(300, 30);
  font.drawText(image, 0, 0, 'بببب بببب', 200);
  const [first, second] = glyphs(image);
  assert.equal(first.glyph, second.glyph);
  const { coverage, bbxWidth, bbxHeight } = first.glyph;
  const middle = coverage.subarray(bbxWidth * (bbxHeight >> 1), bbxWidth * ((bbxHeight >> 1) + 1));
  assert.ok(middle.subarray(1, -1).every((level) => level === 15), 'no gap where letters join');
});

const LONG = 'سلام علی جان، فردا ساعت ۱۰:۳۰ جلسه داریم و فایل Presentation v2 را هم بیاور لطفاً';

test('wrapped lines fit, keep every word, and keep the direction of their paragraph', () => {
  const lines = wrapText(font, LONG, 150);
  assert.ok(lines.length > 3);
  for (const line of lines) assert.ok(font.measureText(line) <= 150, line);
  assert.equal(lines.map((line) => line.replace(RLM, '')).join(' '), LONG);
  assert.ok(lines.every(isRtlLine));
  const english = wrapText(font, 'so then say سلام دنیا and goodbye', font.measureText('so then say '));
  assert.equal(english[1][0], LRM);
  assert.ok(!english.some(isRtlLine));
});

test('a line of only English in a Farsi paragraph still reads as part of it', () => {
  assert.deepEqual(keepDirection('سلام iPhone 17.', ['سلام', 'iPhone 17.']), ['سلام', `${RLM}iPhone 17.`]);
  assert.equal(shown(`${RLM}iPhone 17.`), '.iPhone 17');
  const lines = ['plain', 'text'];
  assert.equal(keepDirection('plain text', lines), lines);
});

test('text that does not fit ends in dots where reading stops', () => {
  const cut = truncateText(font, LONG, 150);
  assert.ok(cut.endsWith('...') && font.measureText(cut) <= 150);
  assert.ok(LONG.startsWith(cut.slice(0, -3)));
  assert.ok(shown(cut).startsWith('...'), 'at the left');
  assert.equal(truncateText(font, 'سلام', 150), 'سلام');
});

test('Farsi lines end at the right of their column, others start at its left', () => {
  assert.equal(lineLeft(font, 'hello سلام', 10, 200), 10);
  assert.equal(lineLeft(font, 'سلام', 10, 200), 10 + Math.floor(200 - font.measureText('سلام')));
  assert.equal(lineLeft(font, LONG, 10, 50), 10, 'too wide: from the left');
  const image = new GrayImage(200, 40);
  image.drawTextWrapped({ font, x: 0, y: 0, width: 200, text: 'سلام', value: 200 });
  const [word] = glyphs(image);
  assert.ok(Math.abs(word.x + word.glyph.advance - 200) <= 1);
});

test('a transcript keeps its direction as words come in', () => {
  const words = LONG.split(' ');
  for (let count = 1; count <= words.length; count++) {
    const lines = wrapTranscribeText((line) => font.measureText(line), words.slice(0, count).join(' '), 150);
    assert.ok(lines.every((line) => isRtlLine(line) && font.measureText(line) <= 150));
  }
  assert.deepEqual(wrapTranscribeText((line) => font.measureText(line), 'سلام\nhello', 150), ['سلام', 'hello']);
});

const cells = (row) => {
  const line = [];
  for (const { column, characters } of layoutRtlRow(row).pieces) characters.forEach(({ codePoint }, i) => { line[column + i] = plain(String.fromCodePoint(codePoint)); });
  return line;
};

test('a terminal row keeps its frame, its columns and its prompt', () => {
  const row = '│ > سیب است  42K │';
  const line = cells(row);
  assert.equal(line[0], '│');
  assert.equal(line[2], '>');
  assert.equal(line.slice(13, 16).join(''), '42K');
  assert.equal(line[17], '│');
  const [last, first] = layoutRtlRow(row).pieces.filter(({ arabic }) => arabic);
  assert.deepEqual([last.column, last.columns, first.column, first.columns], [4, 3, 8, 3]);
});

const PHRASES = ['سیب سرخ', 'علی', 'تهران'];
/** The row as it shows, its letters in the form without neighbours; an empty cell is a space. */
const row = (text) => Array.from(cells(text), (character) => character ?? ' ').join('');

test('the columns of a table drawn with | stay under their names', () => {
  const [apple, ali, tehran] = PHRASES;
  assert.equal(row(` ${ali}  | 30 | ${tehran}`), ` ${reversed(ali)}  | 30 | ${reversed(tehran)}`, 'psql');
  assert.equal(row(`| ${apple} | 30 | ${tehran} |`), `| ${reversed(apple)} | 30 | ${reversed(tehran)} |`, 'mysql, Markdown');
  assert.equal(row(`|${ali}|30|${tehran}|`), `|${reversed(ali)}|30|${reversed(tehran)}|`);
});

test('line numbers and the signs of a diff stay in front of their line', () => {
  const [apple] = PHRASES, shows = reversed(apple);
  for (const front of [' 12 ', '100 ', '12:', '12-', '+', '- ', '  12 + ', '12 -']) assert.equal(row(front + apple), front + shows, front);
  assert.equal(row(`۳۰ ${apple}`), `${shows} ۳۰`, 'a number in the text is part of it');
  assert.equal(row(`${apple} 30`), `30 ${shows}`);
});

test('the space after a phrase stays after it', () => {
  assert.equal(row('│ علی │'), `│ ${reversed('علی')} │`);
  assert.equal(row('| علی |'), `| ${reversed('علی')} |`);
  assert.equal(rtlScreenColumn('> علی ', 5), 5, 'the cursor after a space just typed');
});

test('marks take no cell, as in the terminal itself', async () => {
  const { Terminal } = require('@xterm/headless');
  for (const text of ['ש\u05c1לום | x', 'بِس\u06e1مِ | x', 'سَلّ\u0670م | x', 'ב\u05bf\u05c7ב | x']) {
    const terminal = new Terminal({ cols: 40, rows: 2, allowProposedApi: true });
    await new Promise((done) => terminal.write(text, done));
    const { column } = layoutRtlRow(text).pieces.find(({ characters }) => characters[0].codePoint === 0x78);
    assert.equal(column, terminal.buffer.active.cursorX - 1, text);
    terminal.dispose();
  }
});

test('the terminal cursor shows on the letter it is on', () => {
  assert.equal(rtlScreenColumn('ls -la', 3), 3);
  assert.equal(rtlScreenColumn('> سیب', 2), 4);
  assert.equal(rtlScreenColumn('> سیب', 4), 2);
  assert.equal(rtlScreenColumn('> سیب', 5), 5, 'past the text');
  // Lam-alef is drawn as one but has two cells.
  assert.equal(rtlScreenColumn('سلام', 1), 2);
  assert.equal(rtlScreenColumn('سلام', 2), 1);
});

test('terminal letters stay on the grid and Farsi stays in its cells', () => {
  const terminus = getFont('terminus12'), image = new GrayImage(300, 12), CELL = 6;
  drawRtlGridRow(image, terminus, CELL, 0, 'ls "سیب است" ok', 200);
  for (const { glyph, x } of glyphs(image)) {
    if (glyph.coverage) assert.ok(x >= 4 * CELL - CELL / 2 && x + glyph.advance <= 11 * CELL + CELL, 'word in its room');
    else assert.equal(x % CELL, 0);
  }
  const letters = glyphs(image).filter(({ glyph }) => !glyph.coverage).map(({ glyph, x }) => [String.fromCodePoint(glyph.encoding), x / CELL]);
  assert.deepEqual(letters, [['l', 0], ['s', 1], ['"', 3], ['"', 11], ['o', 13], ['k', 14]]);
});

test('a link in a Farsi document stands where the line puts it', () => {
  const { DocumentView } = load('ui/document/document-view');
  const paint = (inlines) => {
    const view = new DocumentView({ width: 400, height: 100 });
    view.setDocument({ nodes: [{ id: '1', kind: 'text', inlines, children: [] }] });
    const image = new GrayImage(400, 100);
    view.paint(image, 0, 0, false);
    return glyphs(image).map(({ glyph, x }) => [glyph.advance, x]).sort((a, b) => a[1] - b[1]);
  };
  const styled = paint([{ kind: 'text', text: 'فایل ' }, { kind: 'link', text: 'report', target: 'r' }, { kind: 'text', text: ' را ببین' }]);
  const unstyled = paint([{ kind: 'text', text: 'فایل report را ببین' }]);
  assert.deepEqual(styled, unstyled);
  const [advance, x] = styled.at(-1);
  assert.ok(x + advance > 380, 'ends at the right');
});

test('EvenHub apps show Farsi, and Hebrew without a face for it', () => {
  const { EvenHubFont } = load('graphics/evenhub-font');
  const evenHub = EvenHubFont.get();
  const image = new GrayImage(400, 27);
  evenHub.drawText(image, 0, 0, 'Hi سلام שלום', 200);
  const word = glyphs(image).find(({ glyph }) => glyph.encoding >= 0x110000);
  // Read from the right, the Hebrew word and its space come after, to the left.
  assert.equal(word.x, 'Hi שלום '.length * EVENHUB_ADVANCE);
  assert.equal(evenHub.measureLine('Hi '), 3 * EVENHUB_ADVANCE);
  assert.ok(evenHub.measureLine('Hi سلام') > 3 * EVENHUB_ADVANCE);
  const lines = evenHub.wrap(LONG, 200);
  assert.ok(lines.length > 2 && lines.every((line) => evenHub.measureLine(line) <= 200 && isRtlLine(line)));
});
