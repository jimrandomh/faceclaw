const BUILD = '../../.test-build/app/graphics/';
const COVERAGE_LEVELS = 16;

function randomly(seed) {
  return n => { seed = Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x6d2b79f5 | 0; return (seed >>> 8) % n; };
}

/** image.ts and pixel-ops.ts, loaded as if on a phone whose FaceclawPixels is `native` (null: there is none). */
function loadGraphics(native) {
  const names = ['pixel-ops', 'image'].map(name => require.resolve(BUILD + name + '.js'));
  if (native) { global.FaceclawPixels = native; global.interop = { handleof: buffer => buffer }; }
  try {
    for (const name of names) delete require.cache[name];
    return { ...require(names[0]), ...require(names[1]) };
  } finally {
    for (const name of names) delete require.cache[name];
    if (native) delete global.FaceclawPixels; // `interop` is looked up on every call
  }
}

/** FaceclawPixels' methods, run by the TypeScript they replace; DrawBatch has none, so `draw` is written out. */
function pixelsTwin() {
  const plain = loadGraphics(null), bytes = buffer => new Uint8Array(buffer);
  return {
    hashLength: (pixels, length) => plain.bytesHash32(bytes(pixels).subarray(0, length)),
    boundsWidthHeightInto(pixels, width, height, rect) {
      const found = plain.inkBounds(bytes(pixels), width, height);
      new Int32Array(rect).set(found ? [found.x, found.y, found.width, found.height] : [0, 0, 0, 0]);
    },
    blendFromStrideIntoAtStrideWidthHeight(source, from, sourceStride, target, at, targetStride, width, height) {
      plain.blendPixels(bytes(source), from, sourceStride, bytes(target), at, targetStride, width, height);
    },
    drawCountStoreShadesIntoWidthHeight(records, count, store, shades, pixels, width, height) {
      const fields = new Int32Array(records), from = bytes(store), shade = bytes(shades), to = bytes(pixels);
      for (let i = 0; i < count; i++) {
        const [offset, w, h, left, top, ink] = fields.subarray(i * 6, i * 6 + 6);
        for (let p = 0; p < w * h; p++) {
          const value = from[offset + p], x = left + p % w, y = top + Math.floor(p / w);
          if (value && x >= 0 && y >= 0 && x < width && y < height)
            to[y * width + x] = ink === plain.IMAGE_INK ? value : shade[ink * COVERAGE_LEVELS + value];
        }
      }
    },
  };
}

/** Pixels and deferred draws, some off the edges; in half the scenes, also draws DrawBatch leaves to its caller. */
function randomScene({ GrayImage }, random, draws) {
  const width = 1 + random(140), height = 1 + random(80);
  const image = new GrayImage(width, height), mixed = random(2) === 1, size = random(2) ? 20 : 170;
  for (let i = random(4) * 20; i > 0; i--) image.pixels[random(width * height)] = random(256);
  const glyphs = Array.from({ length: 12 }, (_, encoding) => {
    const bbxWidth = 1 + random(12), bbxHeight = 1 + random(14);
    const glyph = { encoding, advance: bbxWidth, bbxWidth, bbxHeight, bbxX: random(5) - 2, bbxY: random(5) - 2 };
    if (!mixed || random(6)) glyph.coverage = Uint8Array.from({ length: bbxWidth * bbxHeight }, () => random(COVERAGE_LEVELS));
    else glyph.bitmapRows = Array.from({ length: bbxHeight }, () => random(1 << bbxWidth));
    return glyph;
  });
  const icon = most => {
    const source = new GrayImage(1 + random(most), 1 + random(most));
    for (let i = 0; i < source.pixels.length; i++) source.pixels[i] = random(3) ? random(256) : 0;
    return source;
  };
  const icons = [icon(20), icon(20), icon(200), icon(200)];
  const font = { ascent: 10, fingerprintId: 1 };
  for (let i = random(draws + 1); i > 0; i--) {
    const x = random(width + 40) - 20, y = random(height + 40) - 20;
    if (random(4)) image.drawGlyph(font, glyphs[random(glyphs.length)], x, y, random(256));
    else image.drawImage(mixed ? icons[random(icons.length)] : icon(size), x, y);
  }
  return image;
}

module.exports = { randomly, loadGraphics, pixelsTwin, randomScene };
