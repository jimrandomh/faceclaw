const test = require('node:test');
const assert = require('node:assert/strict');
const { containsRtl, paragraphDirection, shapeArabic, toVisualOrder } = require('../.test-build/app/graphics/rtl-text.js');

const hex = (text) => [...text].map((c) => c.codePointAt(0).toString(16).padStart(4, '0'));

test('text without right-to-left characters is unchanged', () => {
  for (const text of ['hello world', 'a (b) [c] 123', '']) {
    assert.equal(containsRtl(text), false);
    assert.equal(shapeArabic(text), text);
    assert.equal(toVisualOrder(text), text);
  }
});

test('Persian letters take their joined forms', () => {
  // سلام: seen initial, lam-alef final ligature, meem isolated (alef does not join forward).
  assert.deepEqual(hex(shapeArabic('سلام')), ['feb3', 'fefc', 'fee1']);
  // کتاب: keheh initial, teh medial, alef final, beh isolated.
  assert.deepEqual(hex(shapeArabic('کتاب')), ['fb90', 'fe98', 'fe8e', 'fe8f']);
  // پیچ: peh initial, Farsi yeh medial, tcheh final.
  assert.deepEqual(hex(shapeArabic('پیچ')), ['fb58', 'fbff', 'fb7b']);
  // گ alone, and ژ after a joining letter.
  assert.deepEqual(hex(shapeArabic('گ')), ['fb92']);
  assert.deepEqual(hex(shapeArabic('مژه')), ['fee3', 'fb8b', 'fee9']);
});

test('zero-width non-joiner stops joining', () => {
  // می‌روم: meem initial, yeh final (ZWNJ follows), ZWNJ, reh isolated, waw isolated, meem isolated.
  assert.deepEqual(hex(shapeArabic('می‌روم')), ['fee3', 'fbfd', '200c', 'fead', 'feed', 'fee1']);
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
