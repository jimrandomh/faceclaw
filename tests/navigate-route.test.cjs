const test = require('node:test');
const assert = require('node:assert/strict');
const { loader } = require('./helpers/load-typescript.cjs');
const { point, mapsRoute, CITY, track, wobble } = require('./helpers/navigate-tracks.cjs');

const load = loader({ JSON, Math });
const APP = 'app/apps/navigate/';
const { parseRoutes, parsePlaces, parseSeconds } = load(APP + 'mapkit-parse.ts');
const { RouteFollower } = load(APP + 'route-follower.ts');
const { readInstruction } = load(APP + 'instruction.ts');
const { RoadTrip } = load(APP + 'road-trip.ts');
const { NavigateError } = load(APP + 'navigate-error.ts');
const { turnStage, followsClosely } = load(APP + 'turn-alert.ts');

const route = (steps, mode = 'walk', options) => parseRoutes(JSON.stringify({ routes: [mapsRoute(steps, options)] }), mode)[0];
const follow = (follower, fixes) => fixes.map((fix) => ({ ...follower.update(fix) }));
const near = (actual, expected, within, what) => assert.ok(Math.abs(actual - expected) <= within, `${what}: ${actual}, expected ${expected}`);

test('each instruction belongs to the end of its step, and the last one is the arrival', () => {
  const { maneuvers, distanceMeters, name } = route(CITY);
  assert.equal(JSON.stringify(maneuvers.map((m) => [m.turn, m.street, Math.round(m.atMeters / 10) * 10])),
    JSON.stringify([['right', 'Oak St', 500], ['left', 'Pine St', 900], ['arrive', '', 1200]]));
  near(distanceMeters, 1200, 1, 'length'); assert.equal(name, 'Main St');
});

test('instructions are read for the turn, the sign and the exit', () => {
  const read = (text, bend = 0) => { const r = readInstruction(text, bend); return r && [r.turn, r.street, r.exit]; };
  assert.deepEqual(read('Take a sharp left onto Canal St'), ['sharp-left', 'Canal St', null]);
  assert.deepEqual(read('Keep left onto the I-80 E'), ['slight-left', 'I-80 E', null]);
  assert.deepEqual(read('Take exit 43A onto I-380 toward San Bruno'), ['slight-right', 'Exit 43A · I-380', null]);
  assert.deepEqual(read('At the roundabout, take the third exit onto The Mall'), ['roundabout', 'The Mall', 3]);
  assert.deepEqual(read('Turn around when possible'), ['uturn', '', null]);
  assert.deepEqual(read('Turn right onto the sidewalk'), ['right', '', null], 'a way without a name');
  assert.deepEqual(read('Turn right onto Path Ave'), ['right', 'Path Ave', null]);
  assert.equal(read('Walk up the stairs')[0], 'stairs');
  assert.equal(read('Continue onto Oak St'), null, 'a road that only changes its name is no turn');
  assert.deepEqual(read('Biegen Sie ab', -88), ['left', 'Biegen Sie ab', null], 'other languages go by the shape of the road');
});

test('one junction told in two short steps is said once', () => {
  const { maneuvers } = route([['', [0, 0], [0, 0]], ['Turn left', [0, 0], [0, 100]], ['Turn left', [0, 100], [-8, 100]], ['Arrive', [-8, 100], [-8, 20]]]);
  assert.equal(maneuvers.length, 2);
});

test('errors and nonsense from the maps bridge become codes', () => {
  for (const [json, code] of [['{"error":"no-route"}', 'no-route'], ['{"error":"offline"}', 'offline'], ['{"error":"?"}', 'failed'], ['x', 'failed'], ['{"routes":[]}', 'no-route'], ['{"routes":[{"steps":[]}]}', 'no-route']]) {
    assert.throws(() => parseRoutes(json, 'walk'), (error) => error.code === code, json);
  }
  assert.equal(parseSeconds('{"seconds":60}'), 60);
  const place = { street: '1 Main St', city: 'Town', latitude: 37.77, longitude: -122.4 };
  const places = parsePlaces(JSON.stringify({ places: [{ ...place, name: 'Cafe' }, { ...place, name: '1 Main St' }, { ...place, name: '37.77, -122.40' }, {}] }), [-122.4, 37.77]);
  assert.equal(JSON.stringify(places.map((p) => [p.name, p.address])), '[["Cafe","1 Main St, Town"],["1 Main St","Town"]]');
});

for (const [mode, speed] of [['walk', 1.4], ['bike', 5], ['drive', 13]]) {
  test(`${mode}: steps advance in order, distance shrinks, and it arrives`, () => {
    const follower = new RouteFollower(route(CITY, mode), mode);
    const seen = follow(follower, track([[0, 0], [0, 500], [400, 500], [400, 800]], speed));
    assert.deepEqual([...new Set(seen.map((p) => p.nextIndex))], [0, 1, 2]);
    assert.ok(seen.every((p) => !p.offRoute));
    seen.slice(1).forEach((p, i) => assert.ok(p.remainingMeters <= seen[i].remainingMeters + 0.01));
    assert.equal(seen.at(-1).arrived, true);
    assert.equal(seen.slice(0, Math.floor(seen.length * 0.8)).some((p) => p.arrived), false);
    near(seen[0].remainingSec, 600, 5, 'time left at the start');
  });
}

test('noisy GPS neither calls the wearer lost nor goes back to a turn already taken', () => {
  for (let seed = 1; seed <= 20; seed++) {
    const follower = new RouteFollower(route(CITY), 'walk');
    const seen = follow(follower, track([[0, 0], [0, 500], [400, 500], [400, 780]], 1.4, { noise: wobble(18, seed), accuracy: 20, bearing: false }));
    assert.ok(seen.every((p) => !p.offRoute), `seed ${seed}`);
    seen.slice(1).forEach((p, i) => assert.ok(p.nextIndex >= seen[i].nextIndex, `seed ${seed}`));
  }
});

test('a missed turn is noticed within seconds, and a glance down the wrong street is not', () => {
  const follower = new RouteFollower(route(CITY, 'drive'), 'drive');
  const straightOn = track([[0, 300], [0, 900]], 13);
  const seen = follow(follower, straightOn);
  const missedAt = straightOn.findIndex((fix, i) => i * 13 + 300 > 500);
  const noticedAt = seen.findIndex((p) => p.offRoute);
  assert.ok(noticedAt > missedAt && noticedAt - missedAt <= 8, `noticed ${noticedAt - missedAt} s after the corner`);

  const briefly = new RouteFollower(route(CITY), 'walk');
  const glance = follow(briefly, track([[0, 400], [0, 520], [0, 500], [200, 500]], 1.4));
  assert.ok(glance.every((p) => !p.offRoute));
});

test('turning back along the same street is the wrong way', () => {
  const follower = new RouteFollower(route(CITY), 'walk');
  const seen = follow(follower, track([[0, 0], [0, 300], [0, 150]], 1.4));
  assert.equal(seen.at(-1).offRoute, true);
  assert.ok(seen.slice(0, 214).every((p) => !p.offRoute));
});

test('a road that comes back alongside is followed on the side the wearer is on', () => {
  // Up one carriageway and back down the other, 14 m apart: closer than GPS is exact.
  const boulevard = [['', [0, 0], [0, 0]], ['Make a U-turn onto Elm St', [0, 0], [0, 600]], ['Turn left onto Fir St', [0, 600], [14, 600], [14, 200]], ['Arrive', [14, 200], [300, 200]]];
  const follower = new RouteFollower(route(boulevard, 'drive'), 'drive');
  const up = follow(follower, track([[8, 0], [8, 590]], 12));
  assert.ok(up.every((p) => p.nextIndex === 0 && !p.offRoute));
  const down = follow(follower, track([[8, 600], [8, 250]], 12, { startMs: 60_000 }));
  assert.ok(down.slice(5).every((p) => p.nextIndex === 1 && !p.offRoute));
});

test('driving on through a tunnel goes by speed, up to the next turn and no further', () => {
  const follower = new RouteFollower(route(CITY, 'drive'), 'drive');
  const fixes = track([[0, 0], [0, 200]], 13);
  const before = follow(follower, fixes).at(-1);
  const lastMs = fixes.at(-1).timestampMs;
  near(follower.coast(lastMs + 10_000).metersToNext, before.metersToNext - 130, 2, 'ten seconds in');
  assert.equal(follower.coast(lastMs + 60_000).metersToNext, 0);
  assert.equal(follower.coast(lastMs + 60_000).nextIndex, 0);
  assert.equal(follower.coast(lastMs + 600_000), null, 'not forever');
  const out = follow(follower, track([[100, 500], [390, 500]], 13, { startMs: lastMs + 35_000 }));
  assert.equal(out[0].nextIndex, 1); assert.equal(out.at(-1).offRoute, false);

  const walker = new RouteFollower(route(CITY), 'walk');
  walker.update(fixes[0]);
  assert.equal(walker.coast(fixes[0].timestampMs + 10_000), null, 'a walker may just have stopped');
});

test('a hopeless fix changes nothing', () => {
  const follower = new RouteFollower(route(CITY), 'walk');
  const [fix] = track([[0, 100], [0, 110]], 1.4);
  assert.equal(follower.update({ ...fix, accuracyMeters: 900 }), null);
  const known = follower.update(fix);
  const [longitude, latitude] = point([900, 900]);
  assert.equal(follower.update({ ...fix, longitude, latitude, accuracyMeters: 900 }), known);
});

test('a parked car near the end has arrived; one in traffic there has not', () => {
  const follower = new RouteFollower(route(CITY, 'drive'), 'drive');
  const drive = track([[0, 0], [0, 500], [400, 500], [400, 730]], 13);
  assert.equal(follow(follower, drive).at(-1).arrived, false);
  const last = drive.at(-1);
  const parked = (sec) => follower.update({ ...last, speedMps: 0, bearingDeg: null, timestampMs: last.timestampMs + sec * 1000 }).arrived;
  assert.equal(parked(1), false); assert.equal(parked(5), false); assert.equal(parked(10), true);
});

test('fresh traffic changes the time left', () => {
  const follower = new RouteFollower(route(CITY, 'drive'), 'drive');
  const [first, second] = track([[0, 0], [0, 40]], 13);
  follower.update(first); follower.setRemainingSeconds(1200);
  near(follower.update(second).remainingSec, 1187, 5, 'time left');
});

test('warnings come earlier the faster one goes', () => {
  assert.equal(turnStage('walk', 100, 1.4), 'far'); assert.equal(turnStage('walk', 30, 1.4), 'soon'); assert.equal(turnStage('walk', 9, 1.4), 'now');
  assert.equal(turnStage('drive', 700, 13), 'far'); assert.equal(turnStage('drive', 700, 30), 'soon');
  assert.equal(turnStage('drive', 80, 13), 'now'); assert.equal(turnStage('drive', 80, 5), 'soon');
  assert.equal(turnStage('drive', 1000, 100), 'soon'); assert.equal(turnStage('drive', 1300, 100), 'far');
  assert.equal(followsClosely('drive', 100, 13), true); assert.equal(followsClosely('walk', 100, 1.4), false);
});

test('off route with no network: says so, asks again after a while, then carries on', async () => {
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  let nowMs = 0, asked = 0, isOnline = false, alerts = 0;
  const [longitude, latitude] = point([400, 800]);
  const trip = new RoadTrip({ name: 'Museum', address: '', longitude, latitude, distanceMeters: null }, 'drive', route(CITY, 'drive'), {
    now: () => nowMs, changed() {}, alert: () => { alerts++; }, roadSeconds: async () => 60,
    findRoutes: async () => { asked++; if (!isOnline) throw new NavigateError('offline'); return [route([['', [0, 900], [0, 900]], ['Turn right onto Elm St', [0, 900], [0, 1400]], ['Arrive', [0, 1400], [400, 1400]]], 'drive')]; },
  });
  const drive = async (fixes) => { for (const fix of fixes) { nowMs = fix.timestampMs; trip.onFix(fix); await flush(); } };
  await drive(track([[0, 440], [0, 700]], 13));
  assert.equal(JSON.stringify(trip.guidance()), '{"kind":"message","title":"Off route","hint":"No connection"}');
  assert.equal(asked, 1); assert.equal(trip.needsAttention(), false);
  const before = alerts; isOnline = true;
  await drive(track([[0, 900], [0, 1000]], 13, { startMs: nowMs + 13_000 }));
  assert.equal(asked, 2); assert.equal(trip.guidance().label, 'Elm St'); assert.equal(alerts, before + 1, 'told of the new way once');
  trip.stop(); await drive(track([[300, 0], [900, 0]], 13, { startMs: nowMs + 60_000 })); assert.equal(asked, 2);
});

test('a language that is not read keeps Apple\'s own sentence, also where the road hardly bends', () => {
  const read = (text, bend = 0) => { const r = readInstruction(text, bend); return r && [r.turn, r.street]; };
  const exit = 'Ausfahrt 51 F-J auf I-290 Richtung Eisenhower Expwy nehmen';
  assert.deepEqual(read(exit, 4), ['straight', exit]);
  assert.deepEqual(read('Rechts halten auf Kennedy Expy', 9), ['straight', 'Rechts halten auf Kennedy Expy']);
  assert.deepEqual(read('Links abbiegen auf Pine St', -88), ['left', 'Links abbiegen auf Pine St']);
  assert.deepEqual(read('Continue onto Pine St', -88), ['left', 'Pine St']);
  for (const nothingToDo of ['', 'Continue onto Pine St', 'Continue straight', 'Cross Pine St']) assert.equal(read(nothingToDo), null, nothingToDo);
  const drive = (...texts) => route([['', [0, 0], [0, 0]], [texts[0], [0, 0], [0, 900]], [texts[1], [0, 900], [60, 1900]], ['', [60, 1900], [60, 2500]]], 'drive');
  const both = [drive('Take exit 51 onto I-290', 'Keep right onto Kennedy Expy'), drive(exit, 'Rechts halten auf Kennedy Expy')];
  assert.equal(JSON.stringify(both.map(({ maneuvers }) => maneuvers.map((m) => Math.round(m.atMeters)))), '[[900,1902,2502],[900,1902,2502]]');
});
