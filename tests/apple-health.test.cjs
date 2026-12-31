// What becomes of a read of Apple Health: days and nights told apart the way
// the wearer lived them, and nothing recorded never shown as zero.
const test = require('node:test');
const assert = require('node:assert/strict');
const { MINUTE, HOUR, Sleep, dayKey, startOfDay, inZone, fullRead, load } = require('./helpers/health.cjs');

const { appleHealthSnapshot } = load('health/apple-health');
const S = load('health/health-snapshot');
const plain = (value) => JSON.parse(JSON.stringify(value));
const last = (days) => days[days.length - 1];
const AFTERNOON = new Date(2026, 11, 27, 16, 20).getTime();

test('a full read shapes every part, a week long with today last', () => {
  const snapshot = appleHealthSnapshot(fullRead(AFTERNOON), AFTERNOON);
  assert.equal(snapshot.dayStarts.length, S.HEALTH_DAYS);
  assert.equal(last(snapshot.dayStarts), startOfDay(AFTERNOON));
  assert.deepEqual(plain(last(snapshot.rings)), { move: { value: 600, goal: 600 }, moveInMinutes: false, exercise: { value: 38, goal: 30 }, stand: { value: 12, goal: 12 } });
  assert.deepEqual(plain(snapshot.heart.latest), { value: 72, atMs: AFTERNOON - 3 * MINUTE });
  assert.equal(snapshot.heart.today.length, 3);
  assert.equal(last(snapshot.steps.days), 6420);
  assert.equal(snapshot.steps.hours[7], 320);
  assert.equal(snapshot.steps.hours[8], 0, 'an hour gone by without steps');
  assert.equal(snapshot.steps.hours[17], null, 'an hour still to come');
  assert.equal(snapshot.vitals.find((vital) => vital.kind === 'oxygen').latest.value, 97);
  assert.deepEqual(plain(snapshot.workouts.map((workout) => workout.name)), ['Running', 'Cycling', 'Workout']);
  assert.equal(S.isEmptySnapshot(snapshot), false);
});

test('no data, or a wearer who allowed nothing, is empty rather than zero', () => {
  for (const read of [{ readAtMs: AFTERNOON }, { readAtMs: AFTERNOON, rings: [], daily: {}, latest: {}, sleep: [], workouts: [], stepHours: [], heartToday: [] }]) {
    const snapshot = appleHealthSnapshot(read, AFTERNOON);
    assert.equal(S.isEmptySnapshot(snapshot), true);
    assert.equal(snapshot.heart.latest, null);
    assert.ok(snapshot.steps.days.every((day) => day === null));
    assert.equal(snapshot.steps.hours.length, 0);
  }
  // Rings with goals but nothing in them come with a watch never worn.
  const goals = { readAtMs: AFTERNOON, rings: [[dayKey(new Date(AFTERNOON)), 0, 600, 0, 30, 0, 12, 0]] };
  assert.equal(S.isEmptySnapshot(appleHealthSnapshot(goals, AFTERNOON)), true);
});

test('one kind allowed shows, with the rest missing', () => {
  const read = { readAtMs: AFTERNOON, daily: { steps: [[dayKey(new Date(AFTERNOON)), 900]] } };
  const snapshot = appleHealthSnapshot(read, AFTERNOON);
  assert.equal(S.isEmptySnapshot(snapshot), false);
  assert.equal(last(snapshot.steps.days), 900);
  assert.equal(last(snapshot.steps.flights), null);
  assert.equal(last(snapshot.rings), null);
});

test('just past midnight there are 0 steps; a read from before midnight knows nothing of today', () => {
  const evening = new Date(2026, 11, 26, 23, 50).getTime();
  const night = evening + 20 * MINUTE;
  const old = fullRead(evening);
  const stale = appleHealthSnapshot(old, night);
  assert.equal(last(stale.steps.days), null);
  assert.equal(last(stale.rings), null);
  assert.equal(stale.steps.hours.length, 0);
  assert.equal(stale.heart.today.length, 0);
  assert.equal(stale.steps.days.at(-2), 6420, "yesterday's count has moved to yesterday");
  assert.equal(stale.heart.latest.value, 72);
  const fresh = appleHealthSnapshot({ ...old, readAtMs: night, stepHours: [] }, night);
  assert.equal(last(fresh.steps.days), 0);
  assert.deepEqual(plain(fresh.steps.hours.slice(0, 2)), [0, null]);
});

test('a goal of zero is no goal, and going past a goal is told', () => {
  assert.equal(S.ringFraction({ value: 50, goal: 0 }), 0);
  assert.equal(S.ringFraction({ value: 90, goal: 60 }), 1.5);
});

test('a night over midnight belongs to the morning, from the source that tells stages', () => {
  const night = last(appleHealthSnapshot(fullRead(AFTERNOON), AFTERNOON).sleep);
  const today = startOfDay(AFTERNOON);
  assert.equal(night.startMs, today - 20 * MINUTE);
  assert.equal(night.endMs, today + 7 * HOUR);
  assert.equal(night.asleepMs, 7 * HOUR + 15 * MINUTE, 'awake time is not sleep');
  assert.equal(S.stageDuration(night, 'awake'), 5 * MINUTE);
  assert.equal(night.inBedOnly, false);
});

test('the night is the long sleep, told by the source with stages only if it saw most of it', () => {
  const today = startOfDay(AFTERNOON);
  const nightOf = (...sleep) => { const { asleepMs, startMs, endMs, segments, inBedOnly } = last(appleHealthSnapshot({ readAtMs: AFTERNOON, sleep }, AFTERNOON).sleep); return [asleepMs / HOUR, (startMs - today) / HOUR, (endMs - today) / HOUR, segments.length, inBedOnly]; };
  const app = [today - HOUR, today + 6.5 * HOUR, Sleep.Asleep, 0];
  assert.deepEqual(nightOf(app, [today + 14 * HOUR, today + 14.5 * HOUR, Sleep.Core, 1]), [7.5, -1, 6.5, 0, false], 'an afternoon nap with stages');
  assert.deepEqual(nightOf(app, [today, today + 0.5 * HOUR, Sleep.Core, 1]), [7.5, -1, 6.5, 0, false], 'a watch worn for half an hour');
  assert.deepEqual(nightOf(app, [today, today + 6 * HOUR, Sleep.Core, 1]), [6, 0, 6, 1, false], 'a watch worn at night');
  assert.deepEqual(nightOf([today - HOUR, today + 7 * HOUR, Sleep.InBed, 0], [today, today + 3 * HOUR, Sleep.Core, 1]), [3, 0, 3, 1, false], 'asleep says more than in bed');
  assert.deepEqual(nightOf([today - HOUR, today + 7 * HOUR, Sleep.InBed, 0], [today + 14 * HOUR, today + 15 * HOUR, Sleep.Core, 1]), [8, -1, 7, 0, true], 'but a nap says nothing of the night');
  assert.deepEqual(nightOf([today - HOUR, today + 2 * HOUR, Sleep.Core, 1], [today + 2 * HOUR, today + 5.5 * HOUR, Sleep.Awake, 1], [today + 5.5 * HOUR, today + 8 * HOUR, Sleep.Core, 1]), [5.5, -1, 8, 3, false], 'long awake is still one night');
});

test('overlapping samples count once, a nap is not the night, and evening sleep is tomorrow\'s', () => {
  const today = startOfDay(AFTERNOON);
  const sleepOf = (sleep, now = AFTERNOON) => appleHealthSnapshot({ readAtMs: now, sleep }, now).sleep;
  const twice = sleepOf([[today, today + 4 * HOUR, Sleep.Asleep, 0], [today + 2 * HOUR, today + 6 * HOUR, Sleep.Asleep, 0], [today + 14 * HOUR, today + 15 * HOUR, Sleep.Asleep, 0]]);
  assert.deepEqual([last(twice).asleepMs, last(twice).startMs, last(twice).endMs], [6 * HOUR, today, today + 6 * HOUR], 'the nap leaves the night as it was');
  assert.equal(last(twice).segments.length, 0, 'no stages told');
  const evening = sleepOf([[today + 20 * HOUR, today + 21 * HOUR, Sleep.Asleep, 0]], today + 22 * HOUR);
  assert.equal(last(evening), null);
  const bed = last(sleepOf([[today - HOUR, today + 7 * HOUR, Sleep.InBed, 0]]));
  assert.equal(bed.inBedOnly, true);
  assert.equal(bed.asleepMs, 8 * HOUR);
  assert.equal(last(sleepOf([[today, today, Sleep.Core, 0], [today + 5, today, Sleep.Core, 0]])), null, 'samples without a length');
});

test('days the clocks change have 23 and 25 hours, and a night keeps its true length', () => inZone('America/Los_Angeles', () => {
  const spring = new Date(2026, 2, 8, 20).getTime();
  const autumn = new Date(2026, 10, 1, 20).getTime();
  assert.equal(S.hourStarts(startOfDay(spring)).length, 23);
  assert.equal(S.hourStarts(startOfDay(autumn)).length, 25);
  for (const now of [spring, autumn]) {
    const starts = S.healthDayStarts(now);
    assert.deepEqual(plain(starts.map((start) => new Date(start).getHours())), [0, 0, 0, 0, 0, 0, 0]);
    const from = startOfDay(now) - HOUR;
    const night = last(appleHealthSnapshot({ readAtMs: now, sleep: [[from, from + 8 * HOUR, Sleep.Core, 0]] }, now).sleep);
    assert.equal(night.asleepMs, 8 * HOUR);
  }
}));

test('after flying, a day read elsewhere is still that calendar day', () => {
  const read = inZone('Asia/Tokyo', () => fullRead(new Date(2026, 11, 27, 12).getTime()));
  inZone('America/Los_Angeles', () => {
    const snapshot = appleHealthSnapshot(read, read.readAtMs + HOUR);
    // It is the evening of the 26th there: the 27th's count isn't shown as the 26th's.
    assert.equal(last(snapshot.steps.days), 2980);
  });
});

test('units follow the Health app, and unknown ones the defaults', () => {
  const units = appleHealthSnapshot({ readAtMs: AFTERNOON, units: { distance: 'mi', energy: 'kJ', temperature: 'degF' } }, AFTERNOON).units;
  assert.equal(S.formatDistance(1609.344, units), '1.0 mi');
  assert.equal(S.energyValue(100, units), 418);
  assert.equal(S.temperatureValue(35, units), 95);
  assert.deepEqual(plain(appleHealthSnapshot({ readAtMs: AFTERNOON, units: { energy: 'J' } }, AFTERNOON).units), { distance: 'km', energy: 'kcal', temperature: '°C' });
});

test('ages are told truthfully', () => {
  const age = (ms) => S.formatAge(AFTERNOON - ms, AFTERNOON);
  assert.equal(age(20_000), 'now');
  assert.equal(age(3 * MINUTE), '3 min ago');
  assert.equal(age(2.5 * HOUR), '2 h ago');
  assert.equal(age(18 * HOUR), 'yesterday');
  assert.equal(age(50 * HOUR), 'Fri');
  assert.equal(S.formatSpan(null), '--');
  assert.equal(S.formatSpan(7 * HOUR + 59.8 * MINUTE), '8h 0m');
  assert.equal(S.formatCount(1234567), '1,234,567');
});
