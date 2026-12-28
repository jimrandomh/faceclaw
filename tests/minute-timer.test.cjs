// The status bar's clock turns over when the minute does, not up to a minute late.
const test = require('node:test');
const assert = require('node:assert/strict');
const { loader } = require('./helpers/load-typescript.cjs');

const MINUTE_MS = 60_000;

/** A clock that moves only as its timers fire; `earlyMs` fires them that much too soon, once. */
function clock(startMs, earlyMs = 0) {
  let now = startMs, pending = null;
  const globals = {
    Date: { now: () => now },
    setTimeout: (fn, ms) => { pending = { fn, at: now + ms }; return pending; },
    clearTimeout: (timer) => { if (pending === timer) pending = null; },
  };
  const next = () => {
    const { fn, at } = pending;
    pending = null;
    now = at - earlyMs;
    earlyMs = 0;
    fn();
    return now;
  };
  return { ...loader(globals)('app/util/minute-timer.ts'), next, waiting: () => pending !== null };
}

test('it runs on each minute, wherever in the minute it was started', () => {
  const start = 7 * MINUTE_MS + 41_250;
  const { onEachMinute, next } = clock(start);
  let runs = 0;
  onEachMinute(() => { runs++; });
  assert.equal(runs, 0);
  assert.deepEqual([next(), next(), next()], [8 * MINUTE_MS, 9 * MINUTE_MS, 10 * MINUTE_MS]);
  assert.equal(runs, 3);
});

test('a timer that fires early runs again on the minute itself', () => {
  const { onEachMinute, next } = clock(MINUTE_MS + 1000, 2);
  onEachMinute(() => {});
  assert.equal(next(), 2 * MINUTE_MS - 2);
  assert.equal(next(), 2 * MINUTE_MS);
});

test('stopping it leaves no timer, also from inside the callback', () => {
  const outside = clock(1000);
  outside.onEachMinute(() => {})();
  assert.equal(outside.waiting(), false);
  const inside = clock(1000);
  const stop = inside.onEachMinute(() => stop());
  inside.next();
  assert.equal(inside.waiting(), false);
});
