// The iOS settings store: repeated reads in one turn cost one native read, and nothing gets stale.
const test = require('node:test');
const assert = require('node:assert/strict');
const { loader } = require('./helpers/load-typescript.cjs');

function storage() {
  const values = new Map();
  let reads = 0;
  const read = (key, fallback) => { reads++; return values.has(key) ? values.get(key) : fallback; };
  const write = (key, value) => { values.set(key, value); };
  const ApplicationSettings = { getString: read, getBoolean: read, setString: write, setBoolean: write, hasKey: (key) => values.has(key) };
  /** The store as one isolate has it: the main thread's or a worker's. */
  const isolate = (isMainThread = true) => {
    const timer = { ms: null, tick: null };
    const store = loader({ NSThread: { isMainThread }, setTimeout: (fn) => { fn(); }, clearInterval() {},
      setInterval: (tick, ms) => { Object.assign(timer, { tick, ms }); return timer; } },
    { '@nativescript/core': { ApplicationSettings } })('app/native/settings-store.ios.ts');
    return { ...store, timer };
  };
  return { isolate, reads: () => reads };
}
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

test('one paint reads each setting natively once', async () => {
  const { isolate, reads } = storage();
  const store = isolate();
  store.getStringSetting('display.layout', 'tall');
  store.getBooleanSetting('display.border', true);
  await nextTurn();
  const before = reads();
  for (let i = 0; i < 300; i++) {
    assert.equal(store.getStringSetting('display.layout', 'tall'), 'tall');
    assert.equal(store.getBooleanSetting('display.border', true), true);
  }
  assert.equal(reads() - before, 2);
});

test('a write is seen at once, and another isolate\'s write the next turn', async () => {
  const { isolate } = storage();
  const main = isolate(), worker = isolate(false);
  assert.equal(main.getStringSetting('key', 'a'), 'a');
  main.setStringSetting('key', 'b');
  assert.equal(main.getStringSetting('key', 'a'), 'b');
  worker.setStringSetting('key', 'c');
  await nextTurn();
  assert.equal(main.getStringSetting('key', 'a'), 'c');
});

test('writing back an old value is not mistaken for no change after another isolate\'s write', () => {
  const { isolate } = storage();
  const main = isolate(), worker = isolate(false);
  main.setStringSetting('text', 'a');
  main.setBooleanSetting('flag', true);
  assert.equal(main.getStringSetting('text', ''), 'a');
  assert.equal(main.getBooleanSetting('flag', false), true);
  worker.setStringSetting('text', 'b');
  worker.setBooleanSetting('flag', false);
  main.setStringSetting('text', 'a');
  main.setBooleanSetting('flag', true);
  assert.equal(main.getStringSetting('text', ''), 'a');
  assert.equal(main.getBooleanSetting('flag', false), true);
});

test('different fallbacks for one key do not mix', () => {
  const store = storage().isolate();
  assert.equal(store.getStringSetting('missing', 'a'), 'a');
  assert.equal(store.getStringSetting('missing', 'b'), 'b');
});

test('the main isolate looks for other isolates\' changes once a second, a worker four times', () => {
  const { isolate } = storage();
  const main = isolate(), worker = isolate(false);
  const seen = [];
  main.onSettingsStoreChanged((key) => seen.push(key));
  worker.onSettingsStoreChanged(() => {});
  assert.deepEqual([main.timer.ms, worker.timer.ms], [1000, 250]);
  main.getStringSetting('key', '');
  worker.setStringSetting('key', 'new');
  main.timer.tick();
  assert.deepEqual(seen, ['key']);
});
