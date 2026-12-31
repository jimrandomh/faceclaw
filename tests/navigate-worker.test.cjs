const test = require('node:test');
const assert = require('node:assert/strict');
const { shellEnv } = require('./helpers/shell-env.cjs');
const { point, mapsRoute, CITY, track } = require('./helpers/navigate-tracks.cjs');

const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve)); };
const WINDOW = 'navigate:main';
const END = CITY.at(-1).at(-1);

/** The real worker with the phone's sensors and the map services stood in for. */
async function app({ settings = {}, configured = true, Tracker = null, planTransit = null } = {}) {
  const posts = [];
  const gps = { starts: [], stops: 0, activities: [] };
  const compass = { on: false };
  const asked = [];
  const routedFrom = [];
  /** Sizes of the frames sent to the glasses. */
  const frames = [];
  const globals = { postMessage: (message) => posts.push(message) };
  const [longitude, latitude] = point(END);
  const maps = {
    mapsProblem: () => (configured ? null : new errors.NavigateError('needs-token')),
    searchPlaces: async (query) => { asked.push(query); return [{ name: 'Museum', address: '1 Pine St', longitude, latitude, distanceMeters: 1200 }]; },
    findRoutes: async (from, _to, mode) => routedFrom.push(from) && parse.parseRoutes(JSON.stringify({ routes: [mapsRoute(CITY, { seconds: { walk: 900, bike: 400, drive: 300 }[mode] })] }), mode),
    transitSeconds: async () => 700, roadSeconds: async () => 300,
  };
  const env = shellEnv({ settings, globals, native: {
    'native/active-display': { getActiveDisplay: () => ({ submitSurfaceFrame: (_pixels, _surface, _x, _y, width, height) => { frames.push([width, height]); } }) },
    'apps/navigate/maps-service': maps,
    'apps/navigate/navigation-sensors': {
      COMPASS_CHANGED: 1, addCompassListener: () => () => {}, setCompassEnabled: (on) => { compass.on = on; }, magneticDeclinationDegrees: () => 0, handleNavigationSensorEvent() {},
      LocationTracker: Tracker ?? class { constructor(callbacks) { gps.callbacks = callbacks; } start(_ms, activity) { gps.starts.push(activity); } stop() { gps.stops++; } setActivity(activity) { gps.activities.push(activity); } },
    },
    'native/mapbox': { MAPBOX_TOKEN_SETTING_KEY: 'maps.mapboxApiKey', isMapboxConfigured: () => false },
  } });
  const parse = env.load('apps/navigate/mapkit-parse');
  const errors = env.load('apps/navigate/navigate-error');
  const transit = env.load('apps/navigate/transit');
  transit.fetchRide = async () => null;
  if (planTransit) transit.planTransit = planTransit;
  env.load('apps/navigate/navigate-app.worker');
  const send = async (message) => { globals.onmessage({ data: message }); await flush(); };
  const viewport = env.load('ui/shell/geometry').appViewport('min', 'navigate');
  await send({ type: 'open-window', windowId: WINDOW, surfaceId: 's', title: 'Navigate', viewport });
  await send({ type: 'foreground', windowId: WINDOW, foreground: true, focused: true });
  let call = 0;
  const h = {
    env, posts, gps, compass, maps, asked, routedFrom, frames, errors, transit, send,
    say: (text) => send({ type: 'text-input', windowId: WINDOW, text }),
    press: async (...types) => { for (const type of types) await send({ type: 'input', windowId: WINDOW, event: { type }, frameId: 1, focused: true }); },
    tool: async (name, args = {}) => {
      const callId = String(++call);
      await send({ type: 'tool-call', callId, windowId: WINDOW, name, args });
      return posts.find((message) => message.type === 'tool-result' && message.callId === callId)?.result;
    },
    fix: async (fix) => { gps.callbacks.onLocation({ ...fix, timestampMs: Date.now() }); await flush(); },
    /** Answered later than the call: see `result`. */
    ask: (name, args) => send({ type: 'tool-call', callId: 'late', windowId: WINDOW, name, args }),
    result: () => posts.find((message) => message.type === 'tool-result' && message.callId === 'late')?.result,
    of: (type) => posts.filter((message) => message.type === type),
    status: async () => (await h.tool('route_status')).content,
    close: () => send({ type: 'close-window', windowId: WINDOW }),
  };
  return h;
}
const START = track([[0, 0], [0, 2]], 1.4)[0];
const near = (meters, speed) => track([[0, 500 - meters], [0, 500]], speed)[0];

test('a spoken place leads through the ways there to guidance, and is remembered', async (t) => {
  const h = await app(); t.after(h.close);
  await h.say('museum');
  assert.deepEqual(h.gps.starts, ['walk']); assert.equal(h.asked.length, 0, 'nothing is asked before the position is known');
  await h.fix(START);
  assert.deepEqual(h.asked, ['museum']);
  await h.press('click'); // the best way: 300 s by car plus parking loses to a bike
  assert.match(await h.status(), /^Next: Turn right, Oak St, in .* left/);
  assert.equal(h.gps.activities.at(-1), 'bike');
  const recent = h.env.load('apps/navigate/destinations').loadRecentDestinations();
  assert.equal(recent[0].name, 'Museum');
  assert.ok(h.of('set-tray-icon').at(-1).icon.pixels.some(Boolean));
});

test('back leaves the route running; ending it takes picking End', async (t) => {
  const h = await app(); t.after(h.close);
  await h.fix(START); await h.tool('start_route', { query: 'museum', profile: 'walking' });
  await h.press('double-click');
  assert.equal(h.of('yield-focus').length, 1); assert.doesNotMatch(await h.status(), /not active/); assert.equal(h.gps.stops, 0);
  await h.press('click', 'double-click'); assert.equal(h.of('yield-focus').length, 1, 'back out of the menu first');
  await h.press('click', 'scroll-down', 'scroll-down', 'scroll-down', 'click');
  assert.match(await h.status(), /not active/); assert.equal(h.gps.stops, 1); assert.equal(h.of('set-tray-icon').at(-1).icon, null);
});

test('a dark display wakes for a turn, once per warning, and a lit one is left alone', async (t) => {
  const h = await app(); t.after(h.close);
  await h.fix(START); await h.tool('start_route', { query: 'museum', profile: 'driving' });
  await h.fix(near(450, 13)); assert.equal(h.of('wake-window').length, 0);
  await h.send({ type: 'screen', on: false });
  await h.fix(near(300, 13)); await h.fix(near(290, 13)); assert.equal(h.of('wake-window').length, 1);
  await h.fix(near(60, 13)); assert.equal(h.of('wake-window').length, 2);
  await h.send({ type: 'screen', on: true }); await h.fix(track([[380, 500], [400, 500]], 13)[0]); assert.equal(h.of('wake-window').length, 2);
});

test('the display is held near a turn and over a walking map, not over a driving map', async (t) => {
  const holds = (h) => h.of('set-keeps-screen-on').at(-1)?.on ?? false;
  const walk = await app(); t.after(walk.close);
  await walk.fix(START); await walk.tool('start_route', { query: 'museum', profile: 'walking' }); assert.equal(holds(walk), false);
  await walk.press('scroll-up'); assert.equal(holds(walk), true); assert.equal(walk.compass.on, true);
  await walk.press('double-click'); assert.equal(holds(walk), false); assert.equal(walk.compass.on, false);
  await walk.fix(near(20, 1.4)); assert.equal(holds(walk), true);

  const drive = await app(); t.after(drive.close);
  await drive.fix(START); await drive.tool('start_route', { query: 'museum', profile: 'driving' });
  await drive.fix(near(480, 13)); await drive.press('scroll-up'); assert.equal(holds(drive), false);
  await drive.fix(near(200, 13)); assert.equal(holds(drive), true);
  await drive.tool('stop_route'); assert.equal(holds(drive), false);
});

test('arrival stops GPS, and one press clears it', async (t) => {
  const h = await app(); t.after(h.close);
  await h.fix(START); await h.tool('start_route', { query: 'museum', profile: 'walking' });
  for (const fix of track([[0, 400], [0, 500], [400, 500], END], 12)) await h.fix({ ...fix, speedMps: 1.4 });
  assert.match(await h.status(), /Arrived at Museum/); assert.equal(h.gps.stops, 1);
  await h.press('click'); assert.match(await h.status(), /not active/);
});

test('leaving the route finds a new one from where the wearer is', async (t) => {
  const h = await app(); t.after(h.close);
  await h.fix(START); await h.tool('start_route', { query: 'museum', profile: 'walking' });
  const { length } = h.routedFrom;
  const base = Date.now(); const realNow = Date.now;
  t.after(() => { Date.now = realNow; });
  const astray = track([[-200, 0], [-400, 0]], 1.4);
  for (let i = 0; i < 12; i++) { Date.now = () => base + i * 1000; await h.fix(astray[i]); }
  assert.equal(h.routedFrom.length, length + 1, 'asked again, once');
  assert.ok(Math.abs(h.routedFrom.at(-1)[0] - astray[8].longitude) < 5e-5);
});

test('no network, nothing found and location off are said, and a press tries again', async (t) => {
  const h = await app(); t.after(h.close);
  await h.fix(START);
  const { searchPlaces } = h.maps; let tries = 0;
  h.maps.searchPlaces = async () => { tries++; throw new h.errors.NavigateError('offline'); };
  assert.deepEqual({ ...await h.tool('start_route', { query: 'museum' }) }, { ok: false, error: 'No connection' });
  await h.say('museum'); await h.press('click'); assert.equal(tries, 3);
  h.maps.searchPlaces = async () => []; assert.equal((await h.tool('start_route', { query: 'x' })).error, 'Not found');
  h.maps.searchPlaces = searchPlaces; await h.press('click'); await h.press('click'); assert.match(await h.status(), /Next:/);

  const off = await app(); t.after(off.close);
  const answer = off.tool('start_route', { query: 'museum' }); await flush(); off.gps.callbacks.onError('denied', 'denied');
  await answer; await flush(); assert.equal(off.of('tool-result').at(-1).result.error, 'Location is off');
});

test('location refused during a trip waits for the wearer instead of asking over and over', async (t) => {
  const h = await app(); t.after(h.close);
  await h.fix(START); await h.tool('start_route', { query: 'museum', profile: 'walking' });
  const { length } = h.gps.starts;
  h.gps.callbacks.onError('denied', 'denied'); await h.send({ type: 'render', windowId: WINDOW, focused: true });
  assert.equal(h.gps.starts.length, length);
  await h.press('click'); assert.equal(h.gps.starts.length, length + 1);
});

test('going back while something loads drops it', async (t) => {
  const h = await app(); t.after(h.close);
  await h.fix(START);
  let answer; h.maps.searchPlaces = () => new Promise((resolve) => { answer = resolve; });
  await h.say('museum'); await h.press('double-click'); answer([]); await flush();
  await h.press('double-click'); assert.equal(h.of('yield-focus').length, 1, 'home again, no late error page');
});

test('public transport is only looked up when it is opened', async (t) => {
  const h = await app(); t.after(h.close);
  let plans = 0; h.transit.planTransit = async () => { plans++; throw new h.errors.NavigateError('no-transit'); };
  await h.fix(START); await h.say('museum'); assert.equal(plans, 0);
  assert.equal((await h.tool('start_route', { query: 'museum', profile: 'transit' })).error, 'No bus or train'); assert.equal(plans, 1);
});

test('home is a name to go to', async (t) => {
  const h = await app({ settings: { 'navigate.homeAddress': '5 Elm St' } }); t.after(h.close);
  await h.fix(START); await h.say('home'); assert.deepEqual(h.asked, ['5 Elm St']);
  await h.tool('start_route', { query: 'Home' }); assert.deepEqual(h.asked, ['5 Elm St', '5 Elm St']);
  assert.equal(h.env.load('apps/navigate/destinations').loadRecentDestinations().length, 0);
});

/** Time only passes by `later`. */
async function waiting(t, options) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_790_000_000_000 });
  const h = await app(options); t.after(h.close);
  return Object.assign(h, { later: async (seconds) => { t.mock.timers.tick(seconds * 1000); await flush(); } });
}

test('a slow first fix keeps GPS on, and the route still starts by itself', async (t) => {
  const h = await waiting(t);
  await h.ask('start_route', { query: 'museum', profile: 'walking' });
  await h.later(9); assert.equal(h.result(), undefined);
  await h.later(1); assert.equal(h.result().ok, true); assert.match(h.result().content, /still finding its location/);
  await h.later(60); assert.equal(h.gps.stops, 0);
  await h.fix(START); assert.match(await h.status(), /^Next: Turn right/);
});

test('without a fix it gives up after two minutes, turns GPS off, and can be asked again', async (t) => {
  const h = await waiting(t);
  await h.say('museum');
  await h.later(119); assert.equal(h.gps.stops, 0);
  await h.later(1); assert.equal(h.gps.stops, 1); assert.equal(h.asked.length, 0);
  await h.press('click'); assert.equal(h.gps.starts.length, 2);
  await h.fix(START); assert.deepEqual(h.asked, ['museum']);
});

test('calling a start off while the phone is locating turns GPS off, and a late fix starts nothing', async (t) => {
  const h = await waiting(t);
  await h.ask('start_route', { query: 'museum', profile: 'walking' }); await h.later(10);
  await h.press('double-click'); assert.equal(h.gps.stops, 1);
  await h.fix(START); assert.match(await h.status(), /not active/);
  await h.later(120);
  void h.ask('start_route', { query: 'museum' }); await flush();
  assert.equal((await h.tool('stop_route')).content, 'Navigation stopped.'); assert.equal(h.gps.stops, 2);
  await h.fix(START); assert.match(await h.status(), /not active/);
});

test('a position from cell towers starts the route, but only GPS moves along it', async (t) => {
  const h = await app(); t.after(h.close);
  await h.fix({ ...START, accuracyMeters: 800 }); await h.tool('start_route', { query: 'museum', profile: 'walking' });
  const before = await h.status(); assert.match(before, /^Next:/);
  await h.fix({ ...near(200, 1.4), accuracyMeters: 800 }); assert.equal(await h.status(), before);
  await h.fix(near(200, 1.4)); assert.notEqual(await h.status(), before);
});

test('without a map service it says what is missing', async (t) => {
  const h = await app({ configured: false }); t.after(h.close);
  await h.fix(START); assert.equal((await h.tool('start_route', { query: 'museum' })).error, 'Mapbox token missing');
});

test('closing the window ends everything it held', async () => {
  const h = await app();
  await h.fix(START); await h.tool('start_route', { query: 'museum', profile: 'walking' }); await h.press('scroll-up');
  await h.close();
  assert.equal(h.gps.stops, 1); assert.equal(h.compass.on, false); assert.equal(h.of('set-tray-icon').at(-1).icon, null);
});

test('a new window size is painted at once, with the route and an open menu kept', async (t) => {
  const h = await app(); t.after(h.close);
  await h.fix(START); await h.tool('start_route', { query: 'museum', profile: 'walking' });
  const { appViewport } = h.env.load('ui/shell/geometry');
  const small = appViewport('min', 'navigate');
  const size = { ...small, width: small.width - 40, height: small.height - 30 };
  const before = await h.status();
  await h.press('click');
  await h.send({ type: 'resize-window', windowId: WINDOW, viewport: size });
  assert.deepEqual(h.frames.at(-1), [size.width, size.height]);
  const { length } = h.frames;
  await h.send({ type: 'resize-window', windowId: WINDOW, viewport: { ...size } }); assert.equal(h.frames.length, length, 'the same size again is no change');
  assert.equal(await h.status(), before);
  await h.press('double-click'); assert.equal(h.of('yield-focus').length, 0, 'the menu was still open');
});

test('a lookup that fails is logged without where the wearer is or wants to go', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  const h = await app(); t.after(h.close);
  h.maps.searchPlaces = async () => { throw new Error('Mapbox search failed (HTTP 422: "Museum" near 37.77,-122.41).'); };
  await h.say('museum'); await h.fix(START);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments.join()), ['navigate lookup failed: Error, HTTP 422']);
});

test('on Android, location that was off is asked for again, and let go with the window', async (t) => {
  const { loader } = require('./helpers/load-typescript.cjs');
  const phone = { isDenied: true, running: 0, listener: null };
  const com = { faceclaw: { app: {
    FaceclawLocationTrackerListener: class { constructor(callbacks) { Object.assign(this, callbacks); } },
    FaceclawLocationTracker: class {
      setListener(listener) { phone.listener = listener; }
      start() { if (phone.isDenied) phone.listener.onError('Turn on Location on your phone, then retry.', 'denied'); else phone.running++; }
      stop() { if (phone.running) phone.running--; }
    } } } };
  const { LocationTracker } = loader({ com, global: { isAndroid: true }, Number, String }, {
    '@nativescript/core': { Utils: { android: { getApplicationContext: () => ({}) } } } })('app/native/location-tracker.ts');
  const h = await app({ Tracker: LocationTracker });
  assert.equal((await h.tool('start_route', { query: 'museum' })).error, 'Location is off');
  phone.isDenied = false;
  await h.say('museum'); assert.equal(phone.running, 1, 'GPS is on this time');
  const { longitude, latitude } = START;
  phone.listener.onLocation(latitude, longitude, 6, -1, -1, Date.now()); await flush();
  await h.press('click'); assert.match(await h.status(), /^Next: Turn right/);
  phone.listener.onError('Location was turned off on the phone.', 'denied'); await flush();
  assert.equal(phone.running, 0); await h.close(); assert.equal(phone.running, 0);
});

test('a saved address is the one led to, however near its namesake', async (t) => {
  const h = await app({ settings: { 'navigate.homeAddress': '200 Spring St, Los Angeles' } }); t.after(h.close);
  await h.fix(START);
  h.maps.searchPlaces = async () => [
    { name: '200 Spring St', address: 'Los Angeles', longitude: -118.243, latitude: 34.054, distanceMeters: 559_000 },
    { name: '200 Spring St', address: 'San Francisco', longitude: -122.401, latitude: 37.771, distanceMeters: 900 }];
  const { findRoutes } = h.maps; const to = [];
  h.maps.findRoutes = (from, destination, mode) => { to.push(destination); return findRoutes(from, destination, mode); };
  await h.tool('start_route', { query: 'home' }); assert.equal(JSON.stringify(to), '[[-118.243,34.054]]');
});

test('stopping while a route is looked up calls it off', async (t) => {
  const h = await app(); t.after(h.close);
  await h.fix(START);
  for (const step of ['searchPlaces', 'findRoutes']) {
    const real = h.maps[step]; let answer;
    h.maps[step] = (...args) => new Promise((resolve) => { answer = () => resolve(real(...args)); });
    await h.ask('start_route', { query: 'museum', profile: 'walking' });
    assert.equal((await h.tool('stop_route')).content, 'Navigation stopped.', step);
    answer(); await flush(); assert.match(await h.status(), /not active/, step);
    assert.equal((await h.tool('stop_route')).content, 'Navigation was not active.', step);
    h.maps[step] = real;
  }
  assert.equal((await h.tool('start_route', { query: 'museum', profile: 'walking' })).ok, true);
});

test('a transit trip nobody follows stops looking, until the wearer asks for another', async (t) => {
  let plans = 0; let gone;
  const h = await waiting(t, { planTransit: async () => { if (plans++) throw new h.errors.NavigateError('no-transit'); return [gone]; } });
  const departMs = Date.now() + 60_000; const arriveMs = departMs + 1_800_000;
  const stop = (name, meters) => ({ name, stopId: name, point: point([0, meters]), arriveMs });
  gone = { departMs, arriveMs, changes: 0, walkMeters: 0, legs: [{
    kind: 'ride', vehicle: 'bus', line: '38', headsign: '', tripId: 't', fromName: 'First', fromStopId: 'First', from: point([0, 0]), track: '',
    stops: [stop('Fifth', 2000)], stopMeters: [2000], coordinates: [point([0, 0]), point([0, 2000])],
    departMs, plannedDepartMs: departMs, arriveMs, live: false }] };
  await h.fix(START); await h.tool('start_route', { query: 'museum', profile: 'transit' });
  assert.match(await h.status(), /^Waiting for bus 38/);
  for (let minute = 0; minute < 120; minute++) { await h.later(60); await h.fix({ ...START, speedMps: 0 }); }
  assert.equal(plans, 7, 'the first, and six more'); assert.match(await h.status(), /Click to look again/);
  await h.press('click', 'click'); assert.equal(plans, 8);
});
