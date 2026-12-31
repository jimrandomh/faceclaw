const test = require('node:test');
const assert = require('node:assert/strict');
const { RecentMap } = require('../.test-build/app/util/recent-map.js');

test('what is in use stays however much else passes through', () => {
  const map = new RecentMap(4);
  map.set('kept', 1);
  for (let i = 0; i < 100; i++) {
    map.set(`passing ${i}`, i);
    assert.equal(map.get('kept'), 1);
  }
  assert.equal(map.get('passing 0'), undefined);
});

test('up to its size, nothing is dropped', () => {
  const map = new RecentMap(100);
  for (let round = 0; round < 5; round++) for (let i = 0; i < 100; i++) {
    if (round) assert.equal(map.get(i), i);
    else map.set(i, i);
  }
});

test('it holds at most twice its size', () => {
  const map = new RecentMap(10);
  for (let i = 0; i < 1000; i++) map.set(i, i);
  // Newest first: reading one keeps it, and must not drop another before it is counted.
  const held = Array.from({ length: 1000 }, (_, i) => 999 - i).filter((i) => map.get(i) !== undefined).length;
  assert.ok(held >= 10 && held <= 20, `${held}`);
});
