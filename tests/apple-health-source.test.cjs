// The Health data's comings and goings: asking the wearer, a phone that locks,
// reads that fail or never answer, and how often it reads at all.
const test = require('node:test');
const assert = require('node:assert/strict');
const { MINUTE, HOUR, fullRead, load } = require('./helpers/health.cjs');

const { AppleHealthSource } = load('health/apple-health-source');
const { snapshotCard } = load('health/snapshot-card');
const NOW = new Date(2026, 11, 27, 16, 20).getTime();

/** A phone whose Health answers when, and what, the test says. */
function phone(t, { state = 'asked', copy = null, active = true } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: NOW });
  t.mock.method(console, 'warn', () => {});
  const p = { state, active, copy, reads: [], watching: false, asks: [], cancelled: 0, changed: null };
  p.source = new AppleHealthSource({
    onChange: (listener) => { p.changed = listener; }, accessState: (done) => done(p.state),
    requestAccess: (done) => { p.asks.push(done); return p.active; }, cancelRequest: () => { p.cancelled++; },
    setWatching: (watching) => { p.watching = watching; }, read: (_days, done) => p.reads.push(done),
    loadCopy: () => p.copy, saveCopy: (json) => { p.copy = json; },
  });
  p.answer = (error = '') => p.reads.shift()(error ? '' : JSON.stringify(fullRead(Date.now())), error);
  p.heard = 0;
  p.watch = () => p.source.watch(() => { p.heard++; });
  return p;
}

test('reads at once when allowed, keeps a copy, and reads again each minute while watched', (t) => {
  const p = phone(t);
  assert.equal(p.source.phase(), 'loading');
  p.answer();
  assert.equal(p.source.phase(), 'ready');
  assert.ok(p.copy);
  const stop = p.watch();
  assert.equal(p.watching, true);
  t.mock.timers.tick(MINUTE);
  assert.ok(p.reads.length === 1, 'one read at a time');
  p.answer();
  assert.ok(p.heard > 0);
  stop();
  assert.equal(p.watching, false);
  t.mock.timers.tick(10 * MINUTE);
  assert.equal(p.reads.length, 0, 'nobody looking, nothing read');
});

test('never asked: shows the question only on request, then reads', (t) => {
  const p = phone(t, { state: 'ask' });
  p.watch();
  assert.equal(p.source.phase(), 'ask');
  assert.equal(p.asks.length, 0);
  p.source.requestAccess();
  assert.equal(p.source.phase(), 'asking');
  p.source.requestAccess();
  assert.equal(p.asks.length, 1);
  p.state = 'asked';
  p.asks[0]('');
  assert.equal(p.source.phase(), 'loading');
  p.answer();
  assert.equal(p.source.phase(), 'ready');
});

test('with the app closed on the phone it waits to be opened, and is forgotten once the wearer leaves', (t) => {
  const p = phone(t, { state: 'ask', active: false });
  const stop = p.watch();
  p.source.requestAccess();
  assert.equal(p.source.phase(), 'open-phone');
  stop();
  assert.equal(p.cancelled, 1);
  assert.equal(p.source.phase(), 'ask');
});

test('a question that fails can be asked again', (t) => {
  const p = phone(t, { state: 'ask' });
  p.source.requestAccess();
  p.asks[0]('not now');
  assert.equal(p.source.phase(), 'ask');
});

test('a locked phone keeps showing the last read, and reads as soon as it is unlocked', (t) => {
  const copy = JSON.stringify(fullRead(NOW - 2 * HOUR));
  const p = phone(t, { copy });
  p.watch();
  p.answer('locked');
  assert.equal(p.source.phase(), 'ready');
  assert.equal(p.source.locked(), true);
  assert.equal(p.source.snapshot(NOW).readAtMs, NOW - 2 * HOUR);
  p.changed();
  p.answer();
  assert.equal(p.source.locked(), false);
  assert.equal(p.source.snapshot(NOW).readAtMs, NOW);
});

test('locked with nothing read before says so, also when even the question of access can\'t be answered', (t) => {
  const p = phone(t, { state: 'locked' });
  assert.equal(p.source.phase(), 'locked');
  p.state = 'asked';
  p.changed();
  p.answer();
  assert.equal(p.source.phase(), 'ready');
});

test('a build without the Health entitlement says it is unavailable and never reads', (t) => {
  const p = phone(t, { state: 'unsupported' });
  p.watch();
  t.mock.timers.tick(5 * MINUTE);
  assert.equal(p.source.phase(), 'unsupported');
  assert.equal(p.reads.length, 0);
});

test('a failed read is tried again; a broken copy is ignored', (t) => {
  const p = phone(t, { copy: '{"readAt' });
  p.watch();
  p.answer('Health broke');
  assert.equal(p.source.phase(), 'error');
  t.mock.timers.tick(MINUTE);
  p.answer();
  assert.equal(p.source.phase(), 'ready');
});

test('a read that never answers is given up, and its late answer ignored', (t) => {
  const p = phone(t);
  p.watch();
  const [late] = p.reads;
  p.reads.length = 0;
  t.mock.timers.tick(MINUTE);
  assert.equal(p.reads.length, 1);
  late('', 'too late');
  assert.equal(p.source.phase(), 'loading');
  p.answer();
  assert.equal(p.source.phase(), 'ready');
});

test('a walk full of new steps is read every ten seconds at most; unwatched, every five minutes', (t) => {
  const p = phone(t);
  p.answer();
  const stop = p.watch();
  let reads = 0;
  for (let second = 0; second < 30; second++) {
    p.changed();
    while (p.reads.length) { p.answer(); reads++; }
    t.mock.timers.tick(1_000);
  }
  assert.ok(reads >= 2 && reads <= 3, `${reads} reads in 30 s`);
  while (p.reads.length) p.answer();
  stop();
  t.mock.timers.tick(MINUTE);
  p.changed();
  assert.equal(p.reads.length, 0);
  t.mock.timers.tick(5 * MINUTE);
  p.changed();
  assert.equal(p.reads.length, 1);
});

test('the Glanceboard card follows the same data', (t) => {
  const p = phone(t, { state: 'ask' });
  assert.equal(snapshotCard(p.source, NOW).kind, 'setup');
  p.state = 'asked';
  p.changed();
  assert.equal(snapshotCard(p.source, NOW).kind, 'empty');
  p.answer();
  const card = snapshotCard(p.source, NOW);
  assert.equal(card.kind, 'live');
  assert.equal(card.summary.steps, 6420);
  assert.equal(card.summary.calories, 600);
  assert.equal(card.summary.sleep.totalSec, 7.25 * 3600);
  assert.equal(card.summary.spo2.avg, 97);
  assert.equal(card.from, '', 'just read');
  assert.match(snapshotCard(p.source, NOW + 6 * MINUTE).from, /^From \d+:\d\d/, 'the time of the reading once that is old');
});
