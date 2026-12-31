/** Fixtures for Spotify tests: the real client, player, library and service over a fake API, settings and clock. */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

function load(file, modules = {}, globals = {}) {
  // Sharing Error keeps "instanceof Error" true across the modules, as it is in the app.
  const sandbox = { exports: {}, console, Error, JSON, Promise, Date, Math, setTimeout, clearTimeout, require: id => {
    if (!(id in modules)) throw new Error(`Unstubbed import: ${id}`);
    return modules[id];
  }, ...globals };
  vm.runInNewContext(ts.transpileModule(fs.readFileSync(path.join(__dirname, '../..', file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText, sandbox);
  return sandbox.exports;
}

const CLIENT_ID = '0123456789abcdef0123456789abcdef';

/** Values from the sandbox carry its own Array/Object prototypes; compare their plain JSON form. */
const plain = value => JSON.parse(JSON.stringify(value));

/** settings-store stand-in: synchronous change notifications. */
function fakeSettings(initial = {}) {
  const values = new Map(Object.entries(initial));
  const listeners = new Set();
  const read = (key, fallback) => (values.has(key) ? values.get(key) : fallback);
  const write = (key, value) => { values.set(key, value); for (const listener of listeners) listener(key); };
  return {
    values,
    getStringSetting: read,
    getBooleanSetting: read,
    setStringSetting: write,
    setBooleanSetting: write,
    onSettingsStoreChanged: listener => { listeners.add(listener); return () => listeners.delete(listener); },
  };
}

/** Manual timers: run() fires everything due, in order. */
function fakeTimers() {
  let now = 1_000_000; let nextId = 1;
  const pending = new Map();
  return {
    now: () => now,
    setTimeout: (fn, delay) => { const id = nextId++; pending.set(id, { fn, at: now + (delay || 0) }); return id; },
    clearTimeout: id => pending.delete(id),
    advance(ms) {
      now += ms;
      for (const [id, timer] of [...pending].sort((a, b) => a[1].at - b[1].at)) {
        if (timer.at <= now && pending.has(id)) { pending.delete(id); timer.fn(); }
      }
    },
    delays: () => [...pending.values()].map(timer => timer.at - now),
  };
}

/**
 * Spotify's endpoints as a route table: "METHOD /path" -> response or function(call).
 * Records every call with its parsed URL, headers and body.
 */
function fakeFetch(routes) {
  const calls = [];
  const fetch = async (url, init) => {
    const parsed = new URL(url);
    const call = { url, method: init.method, path: parsed.pathname.replace('/v1', ''), query: Object.fromEntries(parsed.searchParams),
      headers: init.headers, body: init.body };
    calls.push(call);
    let route = routes[`${init.method} ${call.path}`];
    if (typeof route === 'function') route = route(call);
    if (Array.isArray(route)) route = route.length > 1 ? route.shift() : route[0];
    const { status = 200, body = '' } = route ?? { status: 404, body: '{"error":{"status":404,"message":"no route"}}' };
    return { status, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) };
  };
  return { fetch, calls };
}

/** With `timers`, everything runs on that clock, except that a caller building its own player passes it `now`. */
function loadSpotify({ settings = fakeSettings(), timers = null, clock = false } = {}) {
  const globals = timers ? { setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout, ...(clock ? { Date: { now: timers.now } } : {}) } : {};
  const types = load('app/native/media-types.ts');
  const api = load('app/native/spotify-web-api.ts', {}, globals);
  const auth = load('app/native/spotify-auth.ts', { './settings-store': settings, './spotify-web-api': api }, globals);
  const player = load('app/native/spotify-player.ts', { './media-types': types, './spotify-web-api': api }, globals);
  const library = load('app/native/spotify-library.ts', { './spotify-player': player }, globals);
  const service = load('app/native/spotify-service.ts', {
    './settings-store': settings, './spotify-auth': auth, './spotify-library': library, './spotify-player': player, './spotify-web-api': api,
  }, globals);
  const starter = load('app/native/spotify-starter.ts', { './spotify-player': player, './spotify-web-api': api }, globals);
  return { types, api, auth, player, library, service, starter, settings };
}

function signedIn(extra = {}) {
  return fakeSettings({
    'music.spotify.clientId': CLIENT_ID,
    'music.spotify.account': JSON.stringify({ clientId: CLIENT_ID, accessToken: 'access-1', refreshToken: 'refresh-1',
      expiresAtMs: 9e15, userId: 'alex', displayName: 'Alex', product: 'premium', ...extra }),
  });
}

const tokens = { accessToken: async force => (force ? 'fresh' : 'stale') };

function track(id, extra = {}) {
  return { type: 'track', uri: `spotify:track:${id}`, name: `Song ${id}`, duration_ms: 200_000,
    artists: [{ name: 'Band' }, { name: 'Guest' }], album: { name: 'Record', images: [
      { url: 'https://i.scdn.co/640', width: 640, height: 640 },
      { url: 'https://i.scdn.co/300', width: 300, height: 300 },
      { url: 'https://i.scdn.co/64', width: 64, height: 64 }] }, ...extra };
}

function playbackBody(extra = {}) {
  return { device: { id: 'phone', name: "Alex's phone", type: 'Smartphone', is_active: true, volume_percent: 70, supports_volume: false },
    is_playing: true, progress_ms: 30_000, shuffle_state: false, repeat_state: 'off', context: { uri: 'spotify:playlist:p1' },
    item: track('a'), currently_playing_type: 'track', actions: { disallows: { resuming: true } }, ...extra };
}

module.exports = { CLIENT_ID, fakeFetch, fakeSettings, fakeTimers, load, loadSpotify, plain, playbackBody, signedIn, tokens, track };
