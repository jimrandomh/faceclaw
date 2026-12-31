const test = require('node:test');
const assert = require('node:assert/strict');
const { loader } = require('./helpers/load-typescript.cjs');
const { point, mapsRoute } = require('./helpers/navigate-tracks.cjs');

const APP = 'app/apps/navigate/';
const requests = [];
let agent = '';
let respond = () => ({});
const load = loader({ Math, JSON, Date, encodeURIComponent, setTimeout }, { '../../util/http': { fetchTextWithUserAgent: async (url, init) => {
  requests.push(url); agent = init.headers['User-Agent'];
  const answer = respond(url);
  if (answer instanceof Error) throw answer;
  return { ok: !answer.status, status: answer.status ?? 200, json: async () => answer };
} } });
const { parseTrips, parseRideTimes, planTransit, fetchRide, decodePolyline } = load(APP + 'transit.ts');
const { FEED_TEXT_MAX } = load(APP + 'feed-text.ts');
const { TransitGuide } = load(APP + 'transit-guide.ts');
const { TransitJourney } = load(APP + 'transit-journey.ts');
const { parseRoutes } = load(APP + 'mapkit-parse.ts');

/** The same encoding as the service's, to build answers with. */
function encode(points, precision = 6) {
  let out = '', lat = 0, lon = 0;
  const put = (value) => { let v = value < 0 ? -2 * value - 1 : 2 * value; do { let c = v % 32; v = Math.floor(v / 32); if (v) c += 32; out += String.fromCharCode(c + 63); } while (v); };
  for (const [x, y] of points) { const [a, b] = [Math.round(y * 10 ** precision), Math.round(x * 10 ** precision)]; put(a - lat); put(b - lon); lat = a; lon = b; }
  return out;
}

const T0 = Date.UTC(2026, 0, 5, 9, 0);
const at = (min) => new Date(T0 + min * 60_000).toISOString();
const ms = (min) => T0 + min * 60_000;
const place = (name, corner, extra = {}) => { const [lon, lat] = point(corner); return { name, lon, lat, ...extra }; };
const line = (corners) => ({ points: encode(corners.map(point)), precision: 6 });
/** Walk 200 m to First & Main, bus 38 for four stops east, walk 100 m north. */
const LEGS = [
  { mode: 'WALK', from: place('START', [0, 0]), to: place('First & Main', [0, 200]), startTime: at(2), endTime: at(5), duration: 180, legGeometry: line([[0, 0], [0, 200]]) },
  { mode: 'BUS', from: place('First & Main', [0, 200], { stopId: 's1', track: '2' }), to: place('Fifth & Main', [2000, 200], { stopId: 's5', arrival: at(16) }),
    startTime: at(8), endTime: at(16), scheduledStartTime: at(6), realTime: true, displayName: '38', headsign: '38 - Ocean Beach', routeShortName: '38', tripId: 't38',
    intermediateStops: [500, 1000, 1500].map((x, i) => place(`Stop ${i + 1}`, [x, 200], { arrival: at(10 + 2 * i) })), legGeometry: line([[0, 200], [2000, 200]]) },
  { mode: 'WALK', from: place('Fifth & Main', [2000, 200]), to: place('END', [2000, 300]), startTime: at(16), endTime: at(18), duration: 100, legGeometry: line([[2000, 200], [2000, 300]]) },
];
const itinerary = (legs = LEGS, start = 2, end = 18) => ({ startTime: at(start), endTime: at(end), legs });
const trip = () => parseTrips({ itineraries: [itinerary()] })[0];
const fix = (corner, min, speedMps = 1.2, accuracyMeters = 8) => { const [longitude, latitude] = point(corner); return { longitude, latitude, accuracyMeters, speedMps, bearingDeg: null, timestampMs: ms(min) }; };

test('a trip is read into walks and rides with their stops', () => {
  const { legs, changes, walkMeters } = trip();
  assert.equal(legs.map((leg) => leg.kind).join(), 'walk,ride,walk'); assert.equal(changes, 0); assert.equal(Math.round(walkMeters), 300);
  const [walk, ride, last] = legs;
  assert.equal(walk.toName, 'First & Main'); assert.equal(last.toName, '', 'the trip ends at the destination, not at "END"');
  assert.equal(ride.line, '38'); assert.equal(ride.headsign, 'Ocean Beach'); assert.equal(ride.vehicle, 'bus'); assert.equal(ride.track, '2');
  assert.equal(ride.live, true); assert.equal(ride.departMs, ms(8)); assert.equal(ride.plannedDepartMs, ms(6));
  assert.equal(ride.stops.map((stop) => stop.name).join(), 'Stop 1,Stop 2,Stop 3,Fifth & Main');
  assert.equal(ride.stopMeters.map((m) => Math.round(m / 10) * 10).join(), '500,1000,1500,2000');
});

test('names from the timetables are one short line of plain text, ids stay as they are', () => {
  const [walk, ride, last] = LEGS;
  const id = 'feed_1\n38';
  const [{ legs }] = parseTrips({ itineraries: [itinerary([
    { ...walk, to: { ...walk.to, name: 'First\n& Main' } },
    { ...ride, tripId: id, displayName: '38\u202e\n', headsign: `38 - Ocean\n\nBeach ${'x'.repeat(5000)}`,
      from: { ...ride.from, name: '\u2066First\u2069 & Main', track: '2\r\nB' },
      to: { ...ride.to, name: '\u0645\u06cc\u062f\u0627\u0646 \u0622\u0632\u0627\u062f\u06cc' }, intermediateStops: [{ ...ride.intermediateStops[0], name: 'Stop\u200b\t1' }] },
    last,
  ])] });
  assert.equal(legs[0].toName, 'First & Main');
  assert.equal(legs[1].line, '38'); assert.match(legs[1].headsign, /^Ocean Beach x+$/); assert.ok(legs[1].headsign.length <= FEED_TEXT_MAX);
  assert.equal(legs[1].fromName, 'First & Main'); assert.equal(legs[1].track, '2 B'); assert.equal(legs[1].tripId, id);
  assert.equal(legs[1].stops.map((stop) => stop.name).join(), 'Stop 1,\u0645\u06cc\u062f\u0627\u0646 \u0622\u0632\u0627\u062f\u06cc');
});

test('trips without a ride, cancelled ones and ones another beats are left out', () => {
  const ride = LEGS[1];
  const trips = parseTrips({ itineraries: [
    itinerary([LEGS[0]]), itinerary([{ ...ride, cancelled: true }]), itinerary([{ mode: 'BUS' }]), {},
    itinerary(LEGS, 2, 18), itinerary(LEGS, 1, 25), itinerary([ride, { ...ride, mode: 'SUBWAY' }], 4, 15),
  ] });
  assert.equal(trips.map((t) => `${(t.departMs - T0) / 60_000}-${(t.arriveMs - T0) / 60_000}/${t.changes}`).join(), '4-15/1,2-18/0');
  assert.equal(parseTrips({}).length, 0);
});

test('six decimals of longitude survive decoding', () => {
  const points = [[-122.393612, 37.795423], [-122.41, 37.8], [179.999999, -89.5]];
  assert.equal(JSON.stringify(decodePolyline(encode(points), 6)), JSON.stringify(points));
  assert.equal(decodePolyline('_', 6).length, 0, 'a cut-off line is no crash');
});

test('the service is asked with places only, and its failures are told apart', async () => {
  requests.length = 0; respond = () => ({ itineraries: [itinerary()] });
  assert.equal((await planTransit([-122.4, 37.77], [-122.5, 37.7], T0)).length, 1);
  assert.match(requests[0], /^https:\/\/api\.transitous\.org\/api\/v5\/plan\?fromPlace=37\.77000%2C-122\.40000&toPlace=37\.70000%2C-122\.50000&numItineraries=5&time=2026-01-05T09%3A00%3A00\.000Z$/);
  assert.match(agent, /^Faceclaw\/\S+ \(https:\/\/github\.com\/jimrandomh\/faceclaw\)$/, 'name, version and a way of contact, as its usage policy asks');
  for (const [answer, code] of [[new Error('no net'), 'offline'], [{ status: 429 }, 'busy'], [{ status: 503 }, 'busy'], [{ status: 400 }, 'failed'], [{ itineraries: [] }, 'no-transit']]) {
    respond = () => answer;
    await assert.rejects(planTransit([0, 0], [1, 1], T0), (error) => error.code === code, code);
  }
});

/** What the service says of the whole way of bus 38, which comes from two stops before First & Main and goes on after Fifth & Main. */
const vehicle = (late = 0, { boards = {}, ...extra } = {}) => {
  const call = (name, stopId, min, more = {}) => place(name, [0, 0], { stopId, arrival: at(min + late), departure: at(min + late), scheduledDeparture: at(min), ...more });
  return { legs: [{ mode: 'BUS', tripId: 't38', realTime: true, from: call('Depot', 's-1', 0),
    intermediateStops: [call('Loop', 's1', 2), call('First & Main', 's1', 6, boards), ...[8, 10, 12].map((min, i) => call(`Stop ${i + 1}`, `m${i}`, min)), call('Fifth & Main', 's5', 14)],
    to: call('Beach', 's9', 20), ...extra }] };
};

test('a ride is asked for by its own ID, and gets its real times at every stop', async () => {
  const [, ride] = trip().legs;
  requests.length = 0; respond = () => vehicle(5);
  assert.equal(JSON.stringify(await fetchRide(ride)), JSON.stringify({ departMs: ms(11), arriveMs: [13, 15, 17, 19].map(ms), live: true, cancelled: false }));
  assert.match(requests[0], /\/trip\?tripId=t38$/);
  assert.equal(parseRideTimes(vehicle(0, { cancelled: true }), ride).cancelled, true);
  assert.equal(parseRideTimes(vehicle(0, { boards: { cancelled: true } }), ride).cancelled, true, 'the bus runs, but not from here');
  assert.equal(parseRideTimes(vehicle(0, { boards: { stopId: 'moved' } }), ride), null);
  for (const nothing of [{}, { legs: [] }, { legs: [{ tripId: 't38' }] }, vehicle(0, { tripId: 'other' })]) assert.equal(parseRideTimes(nothing, ride), null);
});

test('walk, wait, ride, get off and walk again, by GPS', () => {
  const guide = new TransitGuide(trip());
  const seen = (corner, min, speed) => { const s = guide.update(fix(corner, min, speed), ms(min)); return `${s.stage}:${s.stopsLeft}:${s.getOff}${s.missed ? ':missed' : ''}`; };
  assert.equal(seen([0, 50], 3), 'walk:0:later');
  assert.equal(seen([0, 180], 4.5), 'wait:4:later');
  assert.equal(seen([20, 200], 7, 0), 'wait:4:later');
  assert.equal(seen([200, 200], 8.5, 9), 'ride:4:later');
  assert.equal(seen([520, 200], 10, 9), 'ride:3:later');
  assert.equal(seen([400, 200], 10.1, 9), 'ride:3:later', 'GPS jumping back brings no stop back');
  assert.equal(seen([1480, 200], 14, 9), 'ride:1:next');
  assert.equal(seen([1800, 200], 15, 9), 'ride:1:now');
  assert.equal(seen([1990, 200], 16, 0.5), 'walk:0:later');
  guide.finishWalk();
  assert.equal(guide.update(null, ms(18)).stage, 'arrived');
});

test('underground the clock takes over', () => {
  const guide = new TransitGuide(trip());
  guide.update(fix([0, 190], 5), ms(5));
  const stage = (min) => { const s = guide.update(null, ms(min)); return `${s.stage}:${s.stopsLeft}:${s.getOff}`; };
  assert.equal(stage(8.2), 'wait:4:later'); assert.equal(stage(8.6), 'ride:4:later'); assert.equal(stage(12.5), 'ride:2:later');
  assert.equal(stage(14.5), 'ride:1:next'); assert.equal(stage(15.5), 'ride:1:now'); assert.equal(stage(17), 'walk:0:later');
});

test('a bus that left without the wearer, and one ridden past the stop, are missed', () => {
  const late = new TransitGuide(trip());
  late.update(fix([0, 190], 5), ms(5));
  assert.equal(late.update(fix([5, 200], 9, 0), ms(9)).missed, false, 'a minute late is still on time for a bus');
  assert.equal(late.update(fix([5, 200], 10.5, 0), ms(10.5)).missed, true);
  const slow = new TransitGuide(trip());
  assert.equal(slow.update(fix([0, 50], 9), ms(9)).missed, true, 'still walking when it left');
  const asleep = new TransitGuide(trip());
  asleep.update(fix([0, 190], 5), ms(5)); asleep.update(fix([300, 200], 9, 9), ms(9)); asleep.update(fix([1900, 200], 15.8, 9), ms(15.8));
  assert.equal(asleep.update(fix([2700, 200], 17, 9), ms(17)).missed, true);
});

test('a delay moves the ride and the arrival, and the wearer can correct any step', () => {
  const guide = new TransitGuide(trip());
  const { ride } = guide;
  assert.equal(guide.arriveMs(), ms(16) + 100_000);
  guide.applyTimes(ride, { departMs: ms(13), arriveMs: [15, 17, 19, 22].map(ms), live: true, cancelled: false });
  assert.equal(guide.arriveMs(), ms(22) + 100_000); assert.equal(ride.stops[0].arriveMs, ms(15));
  const stages = [0, 1, 2, 3].map(() => { guide.skip(); return guide.update(null, ms(5)).stage; });
  assert.equal(stages.join(), 'wait,ride,walk,arrived');
});

const flush = () => new Promise((resolve) => setImmediate(resolve));
function journey(overrides = {}) {
  const world = { nowMs: ms(3), alerts: 0, plans: 0, departures: 0 };
  const services = { now: () => world.nowMs, changed() {}, alert: () => { world.alerts++; }, roadSeconds: async () => 60,
    findRoutes: async () => parseRoutes(JSON.stringify({ routes: [mapsRoute([['Turn right onto Elm St', [0, 0], [0, 100]], ['Arrive', [0, 100], [0, 200]]])] }), 'walk'),
    planTransit: async () => { world.plans++; return [trip()]; }, fetchRide: async () => { world.departures++; return null; }, ...overrides };
  const [longitude, latitude] = point([2000, 300]);
  const subject = new TransitJourney({ name: 'Museum', address: '', longitude, latitude, distanceMeters: null }, trip(), services);
  const go = (corner, min, speed) => { world.nowMs = ms(min); subject.onFix(fix(corner, min, speed)); return subject.guidance(); };
  return { world, subject, go };
}

test('the walk to the stop goes turn by turn and keeps the bus in sight', async () => {
  const { subject, go } = journey();
  assert.equal(subject.guidance().label, 'First & Main', 'before the streets are known, the stop itself');
  go([0, 10], 3); await flush();
  const walk = go([0, 20], 3.1);
  assert.equal(walk.kind, 'turn'); assert.equal(walk.label, 'Elm St'); assert.equal(walk.ride.line, '38'); assert.equal(subject.activity, 'walk');
  assert.equal(subject.steps().map((step) => step.kind).join(), 'walk,ride,walk');
});

test('the display holds from just before the bus leaves until aboard, and again before getting off', async () => {
  const { world, subject, go } = journey();
  go([0, 190], 5); assert.equal(subject.guidance().kind, 'wait'); assert.equal(subject.needsAttention(), false);
  const before = world.alerts;
  go([0, 195], 7.2, 0); assert.equal(subject.needsAttention(), true); assert.equal(world.alerts, before + 1);
  assert.equal(go([300, 200], 8.6, 9).kind, 'ride'); assert.equal(subject.needsAttention(), false); assert.equal(subject.activity, 'ride');
  go([1480, 200], 13, 9); assert.equal(subject.needsAttention(), false, 'one stop, but three minutes of it'); assert.equal(world.alerts, before + 2);
  go([1850, 200], 15, 9); assert.equal(subject.needsAttention(), true); assert.equal(world.alerts, before + 3);
});

test('a missed or cancelled ride is planned again, not more than once a minute', async () => {
  const offline = Object.assign(new Error('x'), {});
  const { world, subject, go } = journey({ planTransit: async () => { world.plans++; throw offline; } });
  go([0, 190], 5); go([0, 190], 11, 0); await flush(); go([0, 190], 11.2, 0); await flush();
  assert.equal(world.plans, 1); assert.equal(subject.guidance().title, 'Missed it'); assert.equal(subject.guidance().hint, 'Something went wrong');
  go([0, 190], 12.1, 0); await flush(); assert.equal(world.plans, 2);

  const cancelled = journey({ fetchRide: async () => ({ departMs: ms(8), arriveMs: [10, 12, 14, 16].map(ms), live: true, cancelled: true }) });
  cancelled.world.nowMs = ms(4); cancelled.subject.tick(); await flush(); await flush();
  assert.equal(cancelled.world.plans, 1);
});

test('the next departure is refreshed each minute, only near its time, and never after the end', async () => {
  const { world, subject } = journey();
  world.nowMs = ms(-60); subject.tick(); await flush(); assert.equal(world.departures, 0);
  for (const min of [4, 4.2, 4.9, 5.1]) { world.nowMs = ms(min); subject.tick(); await flush(); }
  assert.equal(world.departures, 2);
  subject.stop(); world.nowMs = ms(7); subject.tick(); await flush(); assert.equal(world.departures, 2);
});

/** One tick a minute; the wearer stands where they are told to, or GPS is silent. */
async function pass(h, fromMin, toMin, corner = null) {
  for (let min = fromMin; min <= toMin; min++) {
    h.world.nowMs = ms(min);
    if (corner) h.subject.onFix(fix(corner, min, 0)); else h.subject.tick();
    h.subject.tick(); await flush(); await flush();
  }
}

test('a cancelled ride is said, also when no other can be found, and is not boarded by the clock', async () => {
  const h = journey({ planTransit: async () => { throw Object.assign(new Error('x')); }, fetchRide: async () => ({ departMs: ms(8), arriveMs: [10, 12, 14, 16].map(ms), live: true, cancelled: true }) });
  h.go([0, 190], 4); const before = h.world.alerts;
  h.subject.tick(); await flush(); await flush();
  assert.equal(h.subject.guidance().title, '38 is cancelled'); assert.equal(h.world.alerts, before + 1);
  await pass(h, 5, 10);
  assert.equal(h.subject.guidance().title, '38 is cancelled'); assert.equal(h.subject.needsAttention(), false);
});

test('a bus without live times may just be late; one that is known to have left is missed', () => {
  const planned = trip(); planned.legs[1].live = false;
  const guide = new TransitGuide(planned);
  guide.update(fix([0, 190], 5), ms(5));
  assert.equal(guide.update(fix([5, 200], 17.5, 0), ms(17.5)).missed, false);
  assert.equal(guide.update(fix([300, 200], 17.8, 9), ms(17.8)).stage, 'ride', 'there it is');
  const gone = trip(); gone.legs[1].live = false;
  const late = new TransitGuide(gone);
  late.update(fix([0, 190], 5), ms(5)); assert.equal(late.update(fix([5, 200], 18.1, 0), ms(18.1)).missed, true);
});

test('underground it says what the stops are counted by, and asks for live times on the way', async () => {
  const h = journey({ fetchRide: async () => { h.world.departures++; return { departMs: ms(8), arriveMs: [10, 12, 14, 30].map(ms), live: true, cancelled: false }; } });
  assert.equal(h.go([0, 190], 5).kind, 'wait');
  await pass(h, 6, 17);
  const { kind, byClock, stopsLeft, getOff } = h.subject.guidance();
  assert.deepEqual({ kind, byClock, stopsLeft, getOff }, { kind: 'ride', byClock: true, stopsLeft: 1, getOff: 'next' }, 'held up before the last stop');
  assert.ok(h.world.departures > 8);
  assert.equal(h.go([1700, 200], 18, 9).byClock, false);
});

test('after a ride without GPS the walk starts where the ride ended', async () => {
  const from = [];
  const h = journey({ findRoutes: async (start) => { from.push(start); throw new Error('no turns'); } });
  h.go([0, 190], 5); await pass(h, 6, 17);
  assert.equal(h.subject.guidance().kind, 'turn');
  assert.equal(JSON.stringify(from.at(-1).map((x) => x.toFixed(5))), JSON.stringify(point([2000, 200]).map((x) => x.toFixed(5))));
  assert.ok(h.subject.guidance().remainingMeters < 150);
});

test('a forgotten trip asks less and less, then stops until the wearer asks', async () => {
  // Every plan is a bus five minutes from then; nobody gets on.
  const soon = (nowMs) => { const next = trip(); next.legs.shift(); const [ride] = next.legs; const shift = nowMs + 5 * 60_000 - ride.departMs;
    ride.departMs += shift; ride.arriveMs += shift; ride.stops.forEach((stop) => { stop.arriveMs += shift; }); return next; };
  const idle = journey({ planTransit: async () => { idle.world.plans++; return [soon(idle.world.nowMs)]; } });
  await pass(idle, 5, 600, [0, 200]);
  assert.equal(idle.world.plans, 6); assert.ok(idle.world.departures < 80, `${idle.world.departures} requests`); assert.ok(idle.world.alerts < 25, `lit ${idle.world.alerts} times`);

  const night = journey({ planTransit: async () => { night.world.plans++; throw new Error('none'); } });
  await pass(night, 5, 600, [0, 200]);
  assert.equal(night.world.plans, 6); assert.equal(night.subject.hasGivenUp, true); assert.equal(night.subject.guidance().hint, 'Click to look again');
  night.subject.lookAgain(); await flush(); assert.equal(night.world.plans, 7); assert.equal(night.subject.hasGivenUp, false);
});
