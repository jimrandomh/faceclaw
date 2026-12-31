const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loader } = require('./helpers/load-typescript.cjs');
const { fontFileCovers } = loader({ DataView })('app/graphics/font-cmap.ts');

const font = (file) => new Uint8Array(fs.readFileSync(path.join(__dirname, '../app/fonts', file)));
const code = (text) => [...text].map((char) => char.codePointAt(0));

test('a font file says which characters it has', () => {
  const roboto = font('ttf/Roboto-Regular.ttf');
  assert.equal(fontFileCovers(roboto, code('Aé€')), true);
  assert.equal(fontFileCovers(roboto, code('س')), false);
  assert.equal(fontFileCovers(roboto, code('Aس')), false, 'each of them');
  for (const weight of ['Light', 'Regular', 'Bold']) {
    const vazirmatn = font(`vazirmatn/Vazirmatn-${weight}.ttf`);
    assert.equal(fontFileCovers(vazirmatn, [0xfe91, 0xfefb, ...code('پچژگ۱٪')]), true);
    assert.equal(fontFileCovers(vazirmatn, code('A')), false);
  }
});

test('what is no font covers nothing', () => {
  for (const file of [new Uint8Array(), new Uint8Array(5), new Uint8Array(64).fill(255)]) assert.equal(fontFileCovers(file, code('A')), false);
});

test('groups of code points past the BMP', () => {
  const file = new DataView(new ArrayBuffer(12 + 16 + 12 + 16 + 24));
  file.setUint16(4, 1);
  file.setUint32(12, 0x636d6170);
  file.setUint32(20, 28); // the cmap
  file.setUint16(30, 1);
  file.setUint32(36, 12); // its one subtable
  file.setUint16(40, 12);
  file.setUint32(52, 2);
  [0x41, 0x5a, 1, 0x1f600, 0x1f64f, 30].forEach((value, index) => file.setUint32(56 + index * 4, value));
  const bytes = new Uint8Array(file.buffer);
  assert.equal(fontFileCovers(bytes, code('AZ😀')), true);
  assert.equal(fontFileCovers(bytes, code('a')), false);
  assert.equal(fontFileCovers(bytes, code('🤖')), false);
});
