// Text fonts register all their glyphs at once, so the glasses get the font a single time.
const test = require('node:test');
const assert = require('node:assert/strict');
const { loader } = require('./helpers/load-typescript.cjs');

/** Draws text with a stand-in font and returns the encodings each draw registers. */
function wire({ missing = [], lookup = true } = {}) {
  const registered = [];
  const { prepareFrameDraws } = loader({ ArrayBuffer, DataView, TextEncoder }, {
    './presentation-wire': { DrawRecordKind: { GLYPH: 0, TEXTURE_IMAGE: 1, FIRMWARE_TEXT: 2 }, encodePresentation() {} },
    './image': {}, './bdffont': {},
    '../native/texture-atlas': { textureAtlasAvailable: () => true, textureFontId: () => 1, textureImageId: () => 1, registerFirmwareGlyphs() {},
      registerTextureGlyphs: (buffer) => { registered.push(...encodings(buffer)); } },
  })('app/graphics/glyph-wire.ts');
  const glyph = (encoding) => ({ encoding, bbxWidth: 5, bbxHeight: 7, bbxX: 0, bbxY: 0, dwidthX: 6, bitmapRows: [1, 2, 3, 4, 5, 6, 7] });
  const fallback = glyph('?'.charCodeAt(0));
  const getGlyph = (code) => (missing.includes(code) ? fallback : glyph(code));
  const font = { atlasKey: 'test-font', lineHeight: 12, ascent: 10, ...(lookup ? { getGlyph } : {}) };
  return (text) => {
    registered.length = 0;
    prepareFrameDraws([...text].map((char, index) => ({ kind: 'glyph', font, glyph: getGlyph(char.codePointAt(0)), x: index * 6, y: 0, value: 255 })));
    return [...registered].sort((a, b) => a - b);
  };
}

/** The encodings in one 1bpp registration buffer (see buildRegistrationBuffer). */
function encodings(buffer) {
  const view = new DataView(buffer), found = [];
  let offset = 1 + view.getUint8(0) + 1;
  const count = view.getUint16(offset, true);
  offset += 2;
  for (let i = 0; i < count; i++) {
    found.push(view.getUint32(offset, true));
    offset += 8 + 4 * view.getUint8(offset + 7);
  }
  assert.equal(offset, buffer.byteLength);
  return found;
}
const codes = (text) => [...new Set(text)].map((char) => char.charCodeAt(0)).sort((a, b) => a - b);

test('a clock\'s font registers only what it shows', () => {
  const draw = wire();
  assert.deepEqual(draw('12:34'), codes('12:34'));
  assert.deepEqual(draw('12:35'), codes('5'));
});

test('a text font registers every glyph the glasses can cache, once', () => {
  const draw = wire();
  assert.deepEqual(draw('Settings, Weather and Calendar'), Array.from({ length: 96 }, (_, index) => 32 + index));
  assert.deepEqual(draw('XYZ 0123456789 {|}'), []);
});

test('characters spread over several screens add up to a text font', () => {
  const draw = wire();
  assert.deepEqual(draw('0123456789'), codes('0123456789'));
  assert.equal(draw('abcdef').length, 96 - 10);
  assert.deepEqual(draw('ghij'), []);
});

test('a font that only hands over glyphs it has drawn sends those', () => {
  const draw = wire({ lookup: false });
  assert.deepEqual(draw('Settings, Weather and Calendar'), codes('Settings, Weather and Calendar'));
  assert.deepEqual(draw('Settings, Weather, XY'), codes('XY'));
});

test('a character the font lacks is not registered under its fallback\'s glyph', () => {
  const draw = wire({ missing: [126, 127] });
  const all = draw('The quick brown fox jumps');
  assert.equal(all.length, 94);
  assert.equal(all.filter((code) => code === '?'.charCodeAt(0)).length, 1);
});
