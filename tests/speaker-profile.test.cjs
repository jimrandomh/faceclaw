const test = require('node:test');
const assert = require('node:assert/strict');
const { loader } = require('./helpers/load-typescript.cjs');

function profile() {
  const store = new Map();
  const load = loader({}, { './settings-store': { getStringSetting: (k, d) => store.get(k) ?? d, setStringSetting: (k, v) => store.set(k, v) } });
  return { ...load('app/native/speaker-profile.ts'), store };
}

test('a saved print comes back only for the model that made it', () => {
  const p = profile();
  assert.equal(p.loadWearerPrint('model-a'), null);
  p.saveWearerPrint(Float32Array.from([0.5, -0.25, 0.125]), 'model-a');
  assert.deepEqual([...p.loadWearerPrint('model-a')], [0.5, -0.25, 0.125]);
  assert.equal(p.loadWearerPrint('model-b'), null);
  p.clearWearerPrint();
  assert.equal(p.loadWearerPrint('model-a'), null);
});

test('prints survive the text form the native side takes, and bad text is refused', () => {
  const p = profile();
  const print = Float32Array.from([0.1, 0.2, 0.3].map(Math.fround));
  assert.deepEqual([...p.parsePrint(p.formatPrint(print))], [...print]);
  assert.equal(p.parsePrint(''), null);
  assert.equal(p.parsePrint('0.5'), null);
  assert.equal(p.parsePrint('0.5,abc'), null);
});
