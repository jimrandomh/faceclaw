const test = require('node:test');
const assert = require('node:assert/strict');
const { GrayImage } = require('../.test-build/app/graphics/image.js');

test('a non-integer size rounds up, warns, and leaves every pixel addressable', t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const image = new GrayImage(78.625, 23.5, 7);
  assert.deepEqual([image.width, image.height, image.pixels.length], [79, 24, 79 * 24]);
  assert.ok(image.pixels.every(value => value === 7));
  for (let y = 0; y < image.height; y++) {
    image.setPixel(78, y, 200);
    assert.equal(image.getPixel(78, y), 200, `row ${y}`);
  }
  assert.equal(warn.mock.callCount(), 1);
  assert.match(warn.mock.calls[0].arguments[0], /78\.625x23\.5/);
});

test('a whole-number size is kept as given, without a warning', t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const image = new GrayImage(79, 24);
  assert.deepEqual([image.width, image.height], [79, 24]);
  assert.equal(warn.mock.callCount(), 0);
});

function randomly(seed) {
  return n => { seed = Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x6d2b79f5 | 0; return (seed >>> 8) % n; };
}

test('raster bounds hold exactly the non-zero pixels, at every size and alignment', () => {
  const random = randomly(1);
  assert.equal(new GrayImage(33, 9).rasterBounds(), null);
  for (let round = 0; round < 3000; round++) {
    const image = new GrayImage(1 + random(41), 1 + random(12));
    let left = image.width, top = image.height, right = -1, bottom = -1;
    for (let n = random(5); n > 0; n--) {
      const x = random(image.width), y = random(image.height);
      image.setPixel(x, y, 1 + random(255));
      left = Math.min(left, x); right = Math.max(right, x); top = Math.min(top, y); bottom = Math.max(bottom, y);
    }
    assert.deepEqual(image.rasterBounds(), right < 0 ? null : { x: left, y: top, width: right - left + 1, height: bottom - top + 1 });
  }
});

test('the pixel hash is FNV-1a over whole words, then the odd bytes', () => {
  const random = randomly(2);
  for (let size = 1; size < 80; size++) {
    const image = new GrayImage(size, 1);
    for (let x = 0; x < size; x++) image.setPixel(x, 0, random(256));
    let hash = 2166136261;
    const words = new Uint32Array(image.pixels.buffer, 0, size >>> 2);
    for (const word of words) hash = Math.imul(hash ^ word, 16777619);
    for (let x = words.length * 4; x < size; x++) hash = Math.imul(hash ^ image.pixels[x], 16777619);
    assert.equal(image.contentHash32(), hash >>> 0, `size ${size}`);
  }
});

test('filled rectangles clip to the image and never spill into the next row', () => {
  for (const [x, y, width, height] of [[-3, -2, 5, 4], [6, 1, 9, 2], [2, 2, 3, 3], [12, 0, 4, 4], [-9, 0, 4, 4], [1, 1, -4, 3]]) {
    const image = new GrayImage(10, 6);
    image.fillRect(x, y, width, height, 9);
    for (let row = 0; row < 6; row++) for (let col = 0; col < 10; col++) {
      const inside = col >= x && col < x + width && row >= y && row < y + height;
      assert.equal(image.getPixel(col, row), inside ? 9 : 0, `${[x, y, width, height]} at ${col},${row}`);
    }
  }
});
