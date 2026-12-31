const test = require('node:test');
const assert = require('node:assert/strict');
const { bidiLevels, containsRtl, mirrored, visualOrder } = require('../.test-build/app/graphics/bidi.js');
const { shapeArabic: shape } = require('../.test-build/app/graphics/arabic-forms.js');
const { paragraphDirection, toCodePoints, withParagraphDirection } = require('../.test-build/app/graphics/rtl-text.js');

/** The two steps of a line's layout, each as text: its letters joined, and its characters from left to right. */
const shapeArabic = (text) => String.fromCodePoint(...shape(toCodePoints(text)).flatMap(({ codePoint, marks }) => [codePoint, ...marks]));
const toVisualOrder = (text) => {
  const codePoints = toCodePoints(text);
  const levels = bidiLevels(codePoints);
  return String.fromCodePoint(...visualOrder(levels).map((at) => (levels[at] & 1 ? mirrored(codePoints[at]) : codePoints[at])));
};
const stripDirectionMarks = (text) => text.replace(/[\u200e\u200f]/g, '');

const hex = (text) => [...text].map((c) => c.codePointAt(0).toString(16).padStart(4, '0'));

test('text without right-to-left characters is unchanged', () => {
  for (const text of ['hello world', 'a (b) [c] 123', '']) {
    assert.equal(containsRtl(text), false);
    assert.equal(shapeArabic(text), text);
    assert.equal(toVisualOrder(text), text);
  }
});

// A letter that joins nothing is drawn from its own code point.
test('Persian letters take their joined forms', () => {
  // سلام: seen initial, lam-alef final ligature, meem isolated (alef does not join forward).
  assert.deepEqual(hex(shapeArabic('سلام')), ['feb3', 'fefc', '0645']);
  // کتاب: keheh initial, teh medial, alef final, beh isolated.
  assert.deepEqual(hex(shapeArabic('کتاب')), ['fb90', 'fe98', 'fe8e', '0628']);
  // پیچ: peh initial, Farsi yeh medial, tcheh final.
  assert.deepEqual(hex(shapeArabic('پیچ')), ['fb58', 'fbff', 'fb7b']);
  // گ alone, and ژ after a joining letter.
  assert.deepEqual(hex(shapeArabic('گ')), ['06af']);
  assert.deepEqual(hex(shapeArabic('مژه')), ['fee3', 'fb8b', '0647']);
});

test('zero-width non-joiner stops joining', () => {
  // می‌روم: meem initial, yeh final (ZWNJ follows), ZWNJ, reh isolated, waw isolated, meem isolated.
  assert.deepEqual(hex(shapeArabic('می‌روم')), ['fee3', 'fbfd', '200c', '0631', '0648', '0645']);
});

test('marks do not break joining', () => {
  // بَب: beh initial, fatha, beh final.
  assert.deepEqual(hex(shapeArabic('بَب')), ['fe91', '064e', 'fe90']);
});

test('paragraph direction comes from the first strong character', () => {
  assert.equal(paragraphDirection('سلام hello'), 'rtl');
  assert.equal(paragraphDirection('hello سلام'), 'ltr');
  assert.equal(paragraphDirection('123 سلام'), 'rtl');
  assert.equal(paragraphDirection('...'), 'ltr');
});

test('a right-to-left line is reversed for drawing', () => {
  assert.equal(toVisualOrder('ابج'), 'جبا');
  assert.equal(toVisualOrder('ابج دهو'), 'وهد جبا');
});

test('Latin words and numbers inside Persian stay left to right', () => {
  // Logical: "من" + " " + "Telegram" + " " + "دارم"; visual puts the last Persian word on the left.
  assert.equal(toVisualOrder('من Telegram دارم'), 'مراد Telegram نم');
  assert.equal(toVisualOrder('ساعت 10:30 است'), 'تسا 10:30 تعاس');
  assert.equal(toVisualOrder('ساعت ۱۰:۳۰ است'), 'تسا ۱۰:۳۰ تعاس');
});

test('Persian inside an English line is reversed in place', () => {
  assert.equal(toVisualOrder('hi ابج there'), 'hi جبا there');
});

test('brackets are mirrored in right-to-left runs', () => {
  assert.equal(toVisualOrder('اب (جد)'), '(دج) با');
});

test('trailing spaces go to the visual end of the base direction', () => {
  assert.equal(toVisualOrder('ابج '), ' جبا');
  assert.equal(toVisualOrder('hi ابج '), 'hi جبا ');
});

test('a byte order mark is not a right-to-left character', () => {
  const text = String.fromCodePoint(0xfeff) + 'Hello world (really).';
  assert.equal(containsRtl(text), false);
  assert.equal(paragraphDirection(text), 'ltr');
  assert.equal(toVisualOrder(text), text);
});

test('a wrapped line keeps the direction of its paragraph', () => {
  // A line of a left-to-right paragraph that starts with a Persian word would be right-to-left on its own.
  const persianFirst = 'ابج and more';
  assert.equal(paragraphDirection(persianFirst), 'rtl');
  const ltrLine = withParagraphDirection(persianFirst, 'ltr');
  assert.equal(paragraphDirection(ltrLine), 'ltr');
  assert.equal(stripDirectionMarks(toVisualOrder(ltrLine)), 'جبا and more');
  // A line of a right-to-left paragraph that starts with a Latin word would be left-to-right on its own.
  const latinFirst = 'Telegram دارم';
  assert.equal(paragraphDirection(latinFirst), 'ltr');
  const rtlLine = withParagraphDirection(latinFirst, 'rtl');
  assert.equal(paragraphDirection(rtlLine), 'rtl');
  assert.equal(stripDirectionMarks(toVisualOrder(rtlLine)), 'مراد Telegram');
  // A line of Latin only still follows a right-to-left paragraph, so its full stop goes to the left.
  assert.equal(stripDirectionMarks(toVisualOrder(withParagraphDirection('Telegram.', 'rtl'))), '.Telegram');
});

test('lines that need no direction mark are left alone', () => {
  assert.equal(withParagraphDirection('plain text', 'ltr'), 'plain text');
  assert.equal(withParagraphDirection('', 'rtl'), '');
  assert.equal(stripDirectionMarks('plain text'), 'plain text');
});
