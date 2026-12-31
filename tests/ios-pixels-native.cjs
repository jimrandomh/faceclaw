// Runs FaceclawPixels.m on the calls random images make, and compares it with the TypeScript it replaces.
const { execFileSync } = require('node:child_process');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { randomly, loadGraphics, pixelsTwin, randomScene } = require('./helpers/pixel-ops.cjs');

const root = resolve(__dirname, '..'), dir = mkdtempSync(join(tmpdir(), 'faceclaw-pixels-'));
const twin = pixelsTwin(), cases = [];
/** Each case is a method number, then its arguments and what must come out: int32s, or length-prefixed bytes. */
const put = (...parts) => {
  for (const part of parts) {
    if (typeof part === 'number') cases.push(Buffer.from(Int32Array.of(part).buffer));
    else { put(part.byteLength); cases.push(Buffer.from(part.slice(0))); }
  }
};
const graphics = loadGraphics({
  hashLength(pixels, length) {
    const hash = twin.hashLength(pixels, length);
    put(0, pixels, length, hash);
    return hash;
  },
  boundsWidthHeightInto(pixels, width, height, rect) {
    twin.boundsWidthHeightInto(pixels, width, height, rect);
    put(1, pixels, width, height, rect);
  },
  blendFromStrideIntoAtStrideWidthHeight(source, from, sourceStride, target, at, targetStride, width, height) {
    put(2, source, from, sourceStride, target, at, targetStride, width, height);
    twin.blendFromStrideIntoAtStrideWidthHeight(source, from, sourceStride, target, at, targetStride, width, height);
    put(target);
  },
  drawCountStoreShadesIntoWidthHeight(records, count, store, shades, pixels, width, height) {
    put(3, records, count, store, shades, pixels, width, height);
    twin.drawCountStoreShadesIntoWidthHeight(records, count, store, shades, pixels, width, height);
    put(pixels);
  },
});
try {
  for (let seed = 1; seed <= 150; seed++) {
    const image = randomScene(graphics, randomly(seed), 60);
    graphics.inkBounds(image.pixels, image.width, image.height);
    image.fingerprint();
    new graphics.GrayImage(150, 90, 33).bitBlt(image.withDrawsBaked(), seed % 50 - 25, seed % 30 - 15, { transparentZero: true });
  }
  writeFileSync(join(dir, 'cases'), Buffer.concat(cases));
  execFileSync('xcrun', ['clang', '-O2', '-fsanitize=address,undefined', '-fno-sanitize-recover=all', '-fobjc-arc', '-framework', 'Foundation',
    '-I', 'App_Resources/iOS/src', 'tests/native/ios-pixels-test.m', 'App_Resources/iOS/src/FaceclawPixels.m', '-o', join(dir, 'pixels-test')], { cwd: root, stdio: 'inherit' });
  execFileSync(join(dir, 'pixels-test'), [join(dir, 'cases')], { stdio: 'inherit' });
} finally { rmSync(dir, { recursive: true, force: true }); }
