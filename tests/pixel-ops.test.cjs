const test = require('node:test');
const assert = require('node:assert/strict');
const { randomly, loadGraphics, pixelsTwin, randomScene } = require('./helpers/pixel-ops.cjs');

/** Everything GrayImage hands to pixel-ops.ts, for one random scene. */
function results(graphics, seed) {
  // Every tenth scene has more draws than one batch holds, and more pixels than its store does.
  const image = randomScene(graphics, randomly(seed), seed % 10 === 0 ? 900 : 40);
  const baked = image.withDrawsBaked(), under = new graphics.GrayImage(150, 90, 33);
  under.bitBlt(baked, seed % 50 - 25, seed % 30 - 15, { transparentZero: true });
  return { bounds: graphics.inkBounds(image.pixels, image.width, image.height), fingerprint: image.fingerprint(),
    baked: Buffer.from(baked.pixels).toString('hex'), under: Buffer.from(under.pixels).toString('hex') };
}

test('an image comes out the same with and without native code', () => {
  const calls = {}, twin = pixelsTwin();
  let mostRecords = 0;
  const native = Object.fromEntries(Object.entries(twin).map(([name, run]) => [name, (...args) => {
    calls[name] = (calls[name] ?? 0) + 1;
    if (name.startsWith('draw')) mostRecords = Math.max(mostRecords, args[1]);
    return run(...args);
  }]));
  const plain = loadGraphics(null), fast = loadGraphics(native);
  for (let seed = 1; seed <= 500; seed++) assert.deepEqual(results(fast, seed), results(plain, seed), `seed ${seed}`);
  assert.deepEqual(Object.keys(calls).sort(), Object.keys(twin).sort());
  assert.equal(mostRecords, 256);
});
