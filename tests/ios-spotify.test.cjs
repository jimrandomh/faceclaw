const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { CLIENT_ID, fakeFetch, fakeSettings, fakeTimers, load, loadSpotify, plain, playbackBody, signedIn, tokens, track } = require('./helpers/spotify.cjs');

test('the Web API client parses playback, retries a 401 with a fresh token and names player errors', async () => {
  const { api } = loadSpotify();
  const f = fakeFetch({
    'GET /me/player': [{ status: 401, body: '' }, { body: playbackBody({
      item: { type: 'episode', uri: 'spotify:episode:e', name: 'Ep', duration_ms: 1000, images: [], show: { name: 'Show', images: [{ url: 'u', width: 300 }] } },
    }) }],
    'PUT /me/player/play': { status: 404, body: { error: { status: 404, message: 'Player command failed: No active device found', reason: 'NO_ACTIVE_DEVICE' } } },
    'POST /me/player/next': { status: 403, body: { error: { status: 403, message: 'Premium required', reason: 'PREMIUM_REQUIRED' } } },
    'PUT /me/player/pause': { status: 204 },
  });
  const client = new api.SpotifyClient(f.fetch, tokens);
  const playback = await client.playback();
  assert.deepEqual(f.calls.map(call => call.headers.Authorization), ['Bearer stale', 'Bearer fresh']);
  assert.equal(f.calls[0].query.additional_types, 'episode');
  assert.equal(playback.playing, true); assert.equal(playback.device.type, 'Smartphone'); assert.equal(playback.device.volumePercent, 70);
  assert.deepEqual(plain(playback.disallows), ['resuming']); assert.equal(playback.contextUri, 'spotify:playlist:p1');
  assert.equal(playback.item.type, 'episode'); assert.equal(playback.item.artists, 'Show'); assert.equal(playback.item.images[0].url, 'u');

  await assert.rejects(client.play({ contextUri: 'spotify:album:x', offsetUri: 'spotify:track:y' }),
    error => error instanceof api.SpotifyApiError && error.reason === 'NO_ACTIVE_DEVICE' && /Open Spotify/.test(error.message));
  const play = f.calls.find(call => call.path === '/me/player/play');
  assert.deepEqual(JSON.parse(play.body), { context_uri: 'spotify:album:x', offset: { uri: 'spotify:track:y' } });
  assert.equal(play.headers['Content-Type'], 'application/json');
  await assert.rejects(client.next(), /needs Spotify Premium/);
  // Body-less commands still send an (empty) body, or Spotify answers 411.
  await client.pause();
  assert.equal(f.calls.at(-1).body, '');
  assert.equal(f.calls.find(call => call.method === 'GET').body, undefined);
});

test('the Web API client follows next links and reads the renamed playlist item field', async () => {
  const { api } = loadSpotify();
  const f = fakeFetch({
    'GET /playlists/p1/items': call => (call.query.offset === '2'
      ? { body: { items: [{ track: track('c') }], next: null } }
      : { body: { items: [{ item: track('a') }, { item: null }, { item: track('b') }], next: 'https://api.spotify.com/v1/playlists/p1/items?offset=2' } }),
    'GET /me/following': { body: { artists: { items: [{ id: 'ar', name: 'Artist', uri: 'spotify:artist:ar' }], next: null } } },
    'GET /search': { body: { tracks: { items: [track('s')] }, playlists: { items: [null, { id: 'pl', name: 'Mix', owner: { id: 'o' } }] } } },
  });
  const client = new api.SpotifyClient(f.fetch, tokens);
  assert.deepEqual(plain((await client.playlistItems('p1')).map(item => item.name)), ['Song a', 'Song b', 'Song c']);
  assert.equal(f.calls[0].query.limit, '50');
  assert.equal((await client.followedArtists())[0].name, 'Artist');
  const results = await client.search('daft punk', ['track', 'playlist'], 50);
  assert.equal(f.calls.at(-1).query.limit, '10'); // development-mode maximum
  assert.equal(f.calls.at(-1).query.q, 'daft punk');
  assert.equal(results.tracks[0].artists, 'Band, Guest');
  assert.equal(results.playlists.length, 1); assert.equal(results.playlists[0].uri, 'spotify:playlist:pl');
});

test('sign-in builds a PKCE authorize URL, exchanges the code and stores the account', async () => {
  const settings = fakeSettings({ 'music.spotify.clientId': CLIENT_ID });
  const { auth } = loadSpotify({ settings });
  const f = fakeFetch({
    'POST /api/token': { body: { access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 3600 } },
    'GET /me': { body: { id: 'jim', display_name: 'Jim', product: 'premium' } },
  });
  let opened = null;
  const webSignIn = {
    createPkce: () => ({ verifier: 'verifier-1', challenge: 'challenge-1' }),
    randomState: () => 'state-1',
    open: async (url, port, redirectPath) => {
      opened = { url, port, redirectPath };
      return 'http://127.0.0.1:43823/spotify-callback?code=AQB%2Fcode&state=state-1';
    },
    cancel: () => {},
  };
  const account = await auth.signInToSpotify(f.fetch, webSignIn, () => 5_000);
  const authorize = new URL(opened.url);
  assert.equal(authorize.origin + authorize.pathname, 'https://accounts.spotify.com/authorize');
  assert.equal(authorize.searchParams.get('client_id'), CLIENT_ID);
  assert.equal(authorize.searchParams.get('redirect_uri'), 'http://127.0.0.1:43823/spotify-callback');
  assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(authorize.searchParams.get('code_challenge'), 'challenge-1');
  assert.match(authorize.searchParams.get('scope'), /user-modify-playback-state .*user-library-modify/);
  assert.deepEqual([opened.port, opened.redirectPath], [43823, '/spotify-callback']);

  const exchange = Object.fromEntries(new URLSearchParams(f.calls[0].body));
  assert.deepEqual(exchange, { grant_type: 'authorization_code', code: 'AQB/code', redirect_uri: 'http://127.0.0.1:43823/spotify-callback',
    client_id: CLIENT_ID, code_verifier: 'verifier-1' });
  assert.equal(f.calls[1].headers.Authorization, 'Bearer access-1');
  assert.equal(account.displayName, 'Jim'); assert.equal(account.expiresAtMs, 5_000 + 3_600_000);
  assert.equal(auth.readSpotifyAccount().refreshToken, 'refresh-1');

  // Another client ID: the stored sign-in no longer counts.
  settings.setStringSetting('music.spotify.clientId', 'f'.repeat(32));
  assert.equal(auth.readSpotifyAccount(), null);
});

test('redirect parsing rejects mismatched state and reports a declined sign-in', () => {
  const { auth } = loadSpotify();
  assert.equal(auth.parseSpotifyRedirect('http://127.0.0.1:1/cb?state=s&code=a%20b', 's'), 'a b');
  assert.throws(() => auth.parseSpotifyRedirect('http://127.0.0.1:1/cb?state=x&code=a', 's'), /didn't match/);
  assert.throws(() => auth.parseSpotifyRedirect('http://127.0.0.1:1/cb?error=access_denied&state=s', 's'), /declined/);
  assert.throws(() => auth.parseSpotifyRedirect('http://127.0.0.1:1/cb?state=s', 's'), /no authorization code/);
});

test('the session refreshes an expired token once for concurrent callers and signs out when revoked', async () => {
  const settings = signedIn({ expiresAtMs: 0 });
  const { auth } = loadSpotify({ settings });
  let refreshes = 0;
  const f = fakeFetch({ 'POST /api/token': () => {
    refreshes++;
    return refreshes === 1 ? { body: { access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 } }
      : { status: 400, body: { error: 'invalid_grant', error_description: 'Refresh token revoked' } };
  } });
  const session = new auth.SpotifySession(f.fetch, () => 10_000);
  assert.deepEqual(await Promise.all([session.accessToken(false), session.accessToken(false)]), ['access-2', 'access-2']);
  assert.equal(refreshes, 1);
  assert.equal(Object.fromEntries(new URLSearchParams(f.calls[0].body)).refresh_token, 'refresh-1');
  // The rotated refresh token is kept; the new access token is used until it nears expiry.
  assert.equal(auth.readSpotifyAccount().refreshToken, 'refresh-2');
  assert.equal(await session.accessToken(false), 'access-2'); assert.equal(refreshes, 1);

  await assert.rejects(session.accessToken(true), /Sign in again/);
  assert.equal(auth.readSpotifyAccount(), null);
  await assert.rejects(session.accessToken(false), /Not signed in/);
});

function playerFixture({ routes = {}, settings = signedIn() } = {}) {
  const timers = fakeTimers();
  const s = loadSpotify({ settings, timers });
  const f = fakeFetch({ 'GET /me/player': { body: playbackBody() }, 'GET /me/library/contains': { body: [false] },
    'GET /me/player/queue': { body: { currently_playing: track('a'), queue: [track('b'), track('c', { artists: [{ name: 'Other' }] })] } },
    ...routes });
  const downloads = []; const decodes = []; const system = { volume: 40, set: [] };
  const service = new s.service.SpotifyService({
    packageName: 'com.spotify.client',
    fetch: f.fetch,
    webSignIn: { createPkce: () => ({}), randomState: () => '', open: async () => '', cancel: () => {} },
    download: async url => { downloads.push(url); return new Uint8Array([1, 2, 3]); },
    decodeArt: (_bytes, size) => { decodes.push(size); return { size }; },
    systemVolume: { get: () => system.volume, set: value => system.set.push(value) },
  });
  // The player reads time from Date.now by default; give it the fake clock.
  const player = new s.player.SpotifyPlayer({ client: service.client, packageName: 'com.spotify.client',
    isSignedIn: () => s.auth.readSpotifyAccount() !== null,
    download: async url => { downloads.push(url); return new Uint8Array([1, 2, 3]); },
    decodeArt: (_bytes, size) => { decodes.push(size); return { size }; },
    systemVolume: { get: () => system.volume, set: value => system.set.push(value) }, now: timers.now });
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const settle = async () => { for (let i = 0; i < 6; i++) await flush(); };
  return { ...s, f, timers, service, player, downloads, decodes, system, settle };
}

test('the player polls while listened to and maps playback, art and actions into the media state', async () => {
  const p = playerFixture();
  const states = [];
  const unsubscribe = p.player.onStateChange(state => states.push(state));
  assert.equal(states[0].available, false); assert.equal(states[0].accessEnabled, true);
  p.timers.advance(0); await p.settle();
  const state = p.player.snapshot();
  assert.equal(state.available, true); assert.equal(state.playbackState, 'playing');
  assert.equal(state.title, 'Song a'); assert.equal(state.artist, 'Band, Guest'); assert.equal(state.album, 'Record');
  assert.equal(state.appName, 'Spotify'); assert.equal(state.packageName, 'com.spotify.client');
  assert.equal(state.canPlayPause, true); assert.equal(state.canSkipNext, true);
  assert.deepEqual(plain(state.customActions.map(action => action.name)), ['Shuffle: off', 'Repeat: off', 'Like song']);
  // The 300px image (the smallest at least 128 wide), downloaded once and decoded per size.
  assert.deepEqual(p.downloads, ['https://i.scdn.co/300']);
  assert.deepEqual(plain(p.player.getAlbumArt(112)), { size: 112 }); p.player.getAlbumArt(112);
  assert.deepEqual(p.decodes, [112]);
  // Position advances between polls.
  p.timers.advance(1_000);
  assert.equal(p.player.snapshot().positionMs, 31_000);
  // Polling continues on a playing interval, and stops with the last listener.
  assert.ok(p.timers.delays().some(delay => delay > 0 && delay <= 5_000));
  unsubscribe();
  assert.deepEqual(p.timers.delays(), []);
});

test('pausing applies at once, resuming with no active device starts on an open phone, and failures become a notice', async () => {
  let active = true;
  const p = playerFixture({ routes: {
    'PUT /me/player/pause': { status: 204 },
    'PUT /me/player/play': call => (call.query.device_id || active ? { status: 204 }
      : { status: 404, body: { error: { status: 404, reason: 'NO_ACTIVE_DEVICE', message: 'none' } } }),
    'GET /me/player/devices': { body: { devices: [
      { id: 'mac', name: 'MacBook', type: 'Computer', is_active: false },
      { id: 'iphone', name: 'iPhone', type: 'Smartphone', is_active: false },
      { id: 'tv', name: 'TV', type: 'TV', is_restricted: true }] } },
    'POST /me/player/next': { status: 403, body: { error: { status: 403, reason: 'PREMIUM_REQUIRED', message: 'x' } } },
  } });
  p.player.onStateChange(() => {});
  p.timers.advance(0); await p.settle();
  await p.player.playPause();
  assert.equal(p.player.snapshot().playbackState, 'paused');
  assert.equal(p.f.calls.filter(call => call.path === '/me/player/pause').length, 1);

  active = false;
  await p.player.playPause();
  const plays = p.f.calls.filter(call => call.path === '/me/player/play');
  assert.deepEqual(plays.map(call => call.query.device_id ?? ''), ['', 'iphone']);
  assert.deepEqual(JSON.parse(plays[1].body), {});

  await p.player.skipNext();
  assert.match(p.player.snapshot().notice, /Premium/);
  // A settle poll re-reads soon after each command.
  assert.ok(p.timers.delays().some(delay => delay <= 600));
  p.timers.advance(8_100);
  assert.equal(p.player.snapshot().notice, '');
});

test('the queue lists the current track first and jumping skips forward to the chosen item', async () => {
  const p = playerFixture({ routes: { 'POST /me/player/next': { status: 204 } } });
  p.player.onStateChange(() => {});
  p.timers.advance(0); await p.settle();
  assert.deepEqual(plain(p.player.getQueue()), []); // first read in flight
  await p.settle();
  assert.deepEqual(plain(p.player.getQueue().map(item => [item.id, item.title, item.subtitle, item.active])),
    [[0, 'Song a', 'Band, Guest', true], [1, 'Song b', 'Band, Guest', false], [2, 'Song c', 'Other', false]]);
  await p.player.skipToQueueItem(2);
  assert.equal(p.f.calls.filter(call => call.path === '/me/player/next').length, 2);
  assert.equal(p.player.snapshot().title, 'Song c');
  assert.deepEqual(plain(p.player.getQueue().map(item => item.title)), ['Song c']);
});

test('volume goes to a speaker through Spotify and to this phone through the system volume', async () => {
  const p = playerFixture({ routes: {
    'GET /me/player': { body: playbackBody({ device: { id: 'spk', name: 'Kitchen', type: 'Speaker', is_active: true, volume_percent: 30, supports_volume: true } }) },
    'PUT /me/player/volume': { status: 204 },
  } });
  p.player.onStateChange(() => {});
  p.timers.advance(0); await p.settle();
  assert.equal(p.player.snapshot().appName, 'Spotify · Kitchen');
  assert.equal(p.player.getMediaVolumePercent(), 30);
  p.player.setMediaVolumePercent(32); p.player.setMediaVolumePercent(34);
  assert.equal(p.player.getMediaVolumePercent(), 34);
  await p.settle();
  const volumes = p.f.calls.filter(call => call.path === '/me/player/volume');
  // One request in flight; the latest value follows it.
  assert.deepEqual(volumes.map(call => [call.query.volume_percent, call.query.device_id]), [['32', 'spk'], ['34', 'spk']]);

  const phone = playerFixture();
  phone.player.onStateChange(() => {});
  phone.timers.advance(0); await phone.settle();
  assert.equal(phone.player.getMediaVolumePercent(), 40);
  phone.player.setMediaVolumePercent(55);
  assert.deepEqual(phone.system.set, [55]);
  assert.equal(phone.f.calls.some(call => call.path === '/me/player/volume'), false);
});

test('shuffle, repeat and like run their Web API calls and relabel at once', async () => {
  const p = playerFixture({ routes: {
    'PUT /me/player/shuffle': { status: 204 }, 'PUT /me/player/repeat': { status: 204 }, 'PUT /me/library': { status: 200 },
  } });
  p.player.onStateChange(() => {});
  p.timers.advance(0); await p.settle();
  await p.player.sendCustomAction('shuffle');
  await p.player.sendCustomAction('repeat');
  await p.player.sendCustomAction('like');
  assert.deepEqual(plain(p.player.snapshot().customActions.map(action => action.name)), ['Shuffle: on', 'Repeat: all', 'Unlike song']);
  const calls = p.f.calls.filter(call => call.method === 'PUT');
  assert.deepEqual(calls.map(call => [call.path, call.query.state ?? call.query.uris]),
    [['/me/player/shuffle', 'true'], ['/me/player/repeat', 'context'], ['/me/library', 'spotify:track:a']]);
});

test('signed out, the player reports no access and never calls the API', async () => {
  const p = playerFixture({ settings: fakeSettings({ 'music.spotify.clientId': CLIENT_ID }) });
  p.player.onStateChange(() => {});
  p.timers.advance(0); await p.settle();
  assert.equal(p.player.snapshot().accessEnabled, false);
  assert.equal(p.f.calls.length, 0);
});

test('the library tree lists owned playlists as browsable and plays tracks within their context', async () => {
  const s = loadSpotify({ settings: signedIn() });
  const f = fakeFetch({
    'GET /me/playlists': { body: { items: [
      { id: 'mine', name: 'Mine', owner: { id: 'jim' } },
      { id: 'theirs', name: 'Theirs', owner: { id: 'spotify', display_name: 'Spotify' } },
      { id: 'collab', name: 'Collab', collaborative: true, owner: { id: 'friend' } }], next: null } },
    'GET /me/player/recently-played': { body: { items: [
      { track: track('a'), context: { uri: 'spotify:album:al' } }, { track: track('a'), context: null }, { track: track('b'), context: null }] } },
  });
  const plays = [];
  const library = new s.library.SpotifyLibrary({ client: new s.api.SpotifyClient(f.fetch, tokens), packageName: 'com.spotify.client',
    player: { startPlayback: async request => { plays.push(request); return true; } },
    isSignedIn: () => true, userId: () => 'jim' });
  const [app] = library.listBrowsableApps();
  assert.equal(await library.connect(app), 'root');
  assert.deepEqual(plain((await library.browse('root')).map(row => row.title)), ['Recently played', 'Playlists', 'Liked Songs', 'Albums', 'Artists', 'Podcasts']);
  const playlists = await library.browse('playlists');
  assert.deepEqual(plain(playlists.map(row => [row.title, row.browsable, row.subtitle])),
    [['Mine', true, ''], ['Theirs', false, 'Spotify'], ['Collab', true, '']]);
  const recent = await library.browse('recent');
  assert.deepEqual(plain(recent.map(row => row.mediaId)), ['track:spotify:track:a|spotify:album:al', 'track:spotify:track:b']);

  library.playFromMediaId(recent[0].mediaId);
  library.playFromMediaId(recent[1].mediaId);
  library.playFromMediaId('track:spotify:track:z|liked');
  library.playFromMediaId('liked');
  library.playFromMediaId('playlist:mine');
  assert.deepEqual(plain(plays), [
    { contextUri: 'spotify:album:al', offsetUri: 'spotify:track:a' },
    { uris: ['spotify:track:b'] },
    { contextUri: 'spotify:user:jim:collection', offsetUri: 'spotify:track:z' },
    { contextUri: 'spotify:user:jim:collection' },
    { contextUri: 'spotify:playlist:mine' },
  ]);
  library.disconnect();
  await assert.rejects(library.browse('root'), /Not connected/);
});

test('search-and-play starts the best match and explains failures', async () => {
  const p = playerFixture({ routes: {
    'GET /search': call => ({ body: call.query.type === 'album'
      ? { albums: { items: [{ id: 'al', name: 'Discovery', uri: 'spotify:album:al', artists: [{ name: 'Daft Punk' }] }] } }
      : { tracks: { items: [] } } }),
    'PUT /me/player/play': { status: 204 },
  } });
  assert.equal(await p.service.playSearch('discovery', 'album'), 'the album Discovery by Daft Punk');
  const play = p.f.calls.find(call => call.path === '/me/player/play');
  assert.deepEqual(JSON.parse(play.body), { context_uri: 'spotify:album:al' });
  await assert.rejects(p.service.playSearch('nothing'), /found no track/);
});

test('the service resets the player when the signed-in account changes, not when tokens refresh', async () => {
  const p = playerFixture();
  const reset = [];
  p.service.player.accountChanged = () => reset.push('reset');
  const changes = [];
  p.service.onChange(() => changes.push('change'));
  const account = JSON.parse(p.settings.values.get('music.spotify.account'));
  p.settings.setStringSetting('music.spotify.account', JSON.stringify({ ...account, accessToken: 'access-9' }));
  assert.deepEqual(reset, []);
  p.service.signOut();
  assert.deepEqual(reset, ['reset']);
  assert.equal(p.service.account(), null);
  assert.ok(changes.length >= 2);
});

function composite(appleState, spotifyState, spotifyLastPlayingAtMs = 0) {
  const types = load('app/native/media-types.ts');
  const calls = [];
  const fakeBridge = (name, state) => ({
    accessLabel: `${name} label`, accessAction: `${name} action`, skipRebuildsQueue: name === 'spotify', state, lastPlayingAtMs: 0,
    onStateChange(listener) { listener(this.state); return () => {}; },
    snapshot() { return this.state; }, start: async () => calls.push(`${name}:start`), stop: async () => {},
    playPause: async () => calls.push(`${name}:playPause`), skipNext: async () => calls.push(`${name}:next`),
    getAlbumArt: () => name, getQueue: () => [], refresh: async () => calls.push(`${name}:refresh`),
    hasAccess: () => name === 'apple', requestAccess: async () => calls.push(`${name}:access`),
  });
  const apple = fakeBridge('apple', appleState);
  const spotify = fakeBridge('spotify', spotifyState);
  spotify.lastPlayingAtMs = spotifyLastPlayingAtMs;
  const api = load('app/native/media-controller.ios.ts', {
    '@nativescript/core': { Dialogs: {}, Utils: {} }, './image-files': {}, './kotlin-data': {}, './media-types': types,
    './spotify.ios': { spotifyService: () => null },
  });
  const bridge = new api.IosMediaControllerBridge(apple, () => (spotifyState ? spotify : null), () => 50);
  return { api, bridge, calls, apple, spotify, types };
}

test('the iOS bridge follows whichever player is playing and routes commands to it', async () => {
  const types = load('app/native/media-types.ts');
  const base = { ...types.DEFAULT_MEDIA_STATE, accessEnabled: true };
  const playing = { ...base, available: true, playbackState: 'playing', title: 'Playing' };
  const paused = { ...base, available: true, playbackState: 'paused', title: 'Paused' };
  const { chooseMediaSource } = composite(base, null).api;
  assert.equal(chooseMediaSource('apple-music', base, null, 0, 0), 'apple-music');
  assert.equal(chooseMediaSource('apple-music', { ...base, accessEnabled: false }, base, 0, 0), 'spotify');
  assert.equal(chooseMediaSource('apple-music', paused, playing, 0, 0), 'spotify');
  assert.equal(chooseMediaSource('spotify', playing, paused, 0, 0), 'apple-music');
  assert.equal(chooseMediaSource('spotify', playing, playing, 0, 0), 'spotify'); // no flapping
  assert.equal(chooseMediaSource('spotify', paused, paused, 20, 10), 'apple-music'); // played last
  assert.equal(chooseMediaSource('apple-music', paused, paused, 0, 0), 'spotify');
  assert.equal(chooseMediaSource('apple-music', paused, base, 0, 0), 'apple-music');

  const c = composite(paused, { ...playing, notice: '' });
  assert.equal(c.bridge.snapshot().title, 'Playing');
  assert.equal(c.bridge.skipRebuildsQueue, true);
  await c.bridge.playPause(); await c.bridge.refresh();
  assert.deepEqual(c.calls, ['spotify:playPause', 'spotify:refresh']);
  assert.equal(c.bridge.getAlbumArt(10), 'spotify');
  const firstArt = c.bridge.snapshot().artVersion;
  // Switching players changes the art version even when the sources' versions match.
  c.spotify.state = { ...paused, notice: 'Spotify needs Premium' };
  c.apple.state = { ...playing, title: 'Apple' };
  const state = c.bridge.snapshot();
  assert.equal(state.title, 'Apple'); assert.notEqual(state.artVersion, firstArt);
  // A Spotify failure still shows while Apple Music is the player shown.
  assert.equal(state.notice, 'Spotify needs Premium');
  assert.equal(c.bridge.hasAccess(), true); // Apple Music's permission
  await c.bridge.requestAccess();
  assert.equal(c.calls.at(-1), 'apple:access');

  const idle = composite(base, base);
  assert.equal(idle.bridge.snapshot().status, 'Nothing is playing.');
});

test('the assistant offers Spotify search-and-play once signed in and refreshes before reading media state', async () => {
  let account = null; const searches = []; const refreshes = [];
  const spotify = {
    account: () => account,
    playSearch: async (query, kind) => { searches.push([query, kind]); if (query === 'fail') throw new Error('No device'); return 'Song by Band'; },
  };
  const registered = new Map(); const systemTools = new Map();
  const { registerSystemTools } = load('app/assistant/system-tools.ts', {
    '../native/calendar': {}, '../native/calendar-permissions': {},
    '../native/media-controller': { mediaControllerBridge: { start: async () => {}, refresh: async () => refreshes.push('refresh'),
      snapshot: () => ({ accessEnabled: true, playbackState: 'playing', title: 'Song', artist: 'Band', appName: 'Spotify' }) } },
    '../native/spotify': { spotifyService: () => spotify },
    '../native/notification-icons': {}, '../ui/shell/shell': {}, './tool-registry': {},
    '../ui/dashboard-settings': { timeFormatSetting: { get: () => '12h' } },
    './date-format': load('app/assistant/date-format.ts', { '../util/date-util': load('app/util/date-util.ts') }),
  }, { global: { isIOS: true } });
  registerSystemTools({
    registerSystemTool: (definition, handler) => systemTools.set(definition.name, handler),
    register: registration => registered.set(registration.spec.name, registration),
  });
  assert.match((await systemTools.get('media.now_playing')()).content, /Playing: Song by Band in Spotify/);
  assert.deepEqual(refreshes, ['refresh']);

  const tool = registered.get('media.spotify_play');
  assert.equal(tool.spec.availability, 'always');
  assert.equal(tool.isAvailable(), false);
  account = { userId: 'jim' };
  assert.equal(tool.isAvailable(), true);
  assert.equal((await tool.handler({ query: ' discovery ', kind: 'album' })).content, 'Playing Song by Band on Spotify.');
  await tool.handler({ query: 'x', kind: 'podcast' });
  assert.deepEqual(plain(searches), [['discovery', 'album'], ['x', 'track']]);
  assert.equal((await tool.handler({ query: 'fail' })).error, 'No device');
  assert.equal((await tool.handler({ query: '  ' })).ok, false);
});

test('the README gives the redirect URI the app listens on', () => {
  const { auth } = loadSpotify();
  assert.ok(fs.readFileSync(path.join(__dirname, '../README.md'), 'utf8').includes(`\`${auth.SPOTIFY_REDIRECT_URI}\``));
});

test('a song from an artist page plays by itself, since Spotify starts only albums and playlists at a song', () => {
  const { player, library } = loadSpotify();
  assert.deepEqual(plain(player.songRequest('spotify:track:a', 'spotify:artist:x')), { uris: ['spotify:track:a'] });
  assert.deepEqual(plain(player.songRequest('spotify:track:a', '')), { uris: ['spotify:track:a'] });
  const browse = new library.SpotifyLibrary({ client: {}, packageName: 'x', player: {}, isSignedIn: () => true, userId: () => 'jim' });
  assert.deepEqual(plain(browse.playRequest('track:spotify:track:a|liked')), { contextUri: 'spotify:user:jim:collection', offsetUri: 'spotify:track:a' });
  assert.deepEqual(plain(browse.playRequest('track:spotify:track:a|spotify:album:b')), { contextUri: 'spotify:album:b', offsetUri: 'spotify:track:a' });
});

test('Spotify is opened on the phone at once from the front, else when Faceclaw next is, unless cancelled', async () => {
  const listeners = new Set();
  const core = { Application: { resumeEvent: 'resume', on: (_event, listener) => listeners.add(listener), off: (_event, listener) => listeners.delete(listener) } };
  const { SpotifyOpener } = load('app/native/spotify-opener.ts', { '@nativescript/core': core });
  let inFront = true, launches = 0, waits = 0;
  const opener = new SpotifyOpener(() => inFront, async () => { launches++; return true; });
  const open = () => opener.open(() => { waits++; });
  assert.equal(await open(), true);
  assert.deepEqual([waits, launches], [0, 1]);
  inFront = false;
  const later = open();
  assert.deepEqual([waits, launches, listeners.size], [1, 1, 1]);
  for (const listener of [...listeners]) listener();
  assert.equal(await later, true);
  assert.deepEqual([launches, listeners.size], [2, 0]);
  const dropped = open();
  opener.cancel();
  assert.equal(await dropped, false);
  assert.deepEqual([launches, listeners.size], [2, 0]);
});

/** The opener a platform file gives the service, with what it opens. */
function platformOpener(file, mocks, globals) {
  let platform;
  load(file, {
    '../util/http': {}, './image-files': {}, './spotify-player': { SPOTIFY_ANDROID_PACKAGE: 'com.spotify.music' },
    './spotify-opener': { SpotifyOpener: class { constructor(isInFront, launch) { Object.assign(this, { isInFront, launch }); } } },
    './spotify-service': { SpotifyService: class { constructor(given) { platform = given; } } }, ...mocks,
  }, globals).spotifyService();
  return platform.opener;
}

test('iOS opens Spotify by its URL scheme, and only when active', async () => {
  let installed = true;
  const app = { applicationState: 0, openURLOptionsCompletionHandler: (url, _options, done) => done(installed && url === 'spotify:') };
  const opener = platformOpener('app/native/spotify.ios.ts', { './binary-http.ios': {}, './kotlin-data': {} }, {
    NSURL: { URLWithString: (url) => url }, NSDictionary: { dictionary: () => ({}) }, UIApplication: { sharedApplication: app }, UIApplicationState: { Active: 0 } });
  assert.equal(opener.isInFront(), true);
  assert.equal(await opener.launch(), true);
  installed = false; app.applicationState = 2;
  assert.equal(opener.isInFront(), false);
  assert.equal(await opener.launch(), false);
});

test('Android opens Spotify by its package, and says so when it is not installed', async () => {
  let installed = true;
  const started = [];
  const Application = { suspended: false, android: { foregroundActivity: {} } };
  const context = { startActivity: (intent) => { if (!installed) throw new Error('ActivityNotFoundException'); started.push(intent); } };
  class Intent { constructor(action, uri) { Object.assign(this, { action, uri }); } setPackage(name) { this.name = name; } addFlags(flags) { this.flags = flags; } }
  Object.assign(Intent, { ACTION_VIEW: 'view', FLAG_ACTIVITY_NEW_TASK: 1 });
  const opener = platformOpener('app/native/spotify.ts', { './binary-http': {}, './java-direct-buffer': {},
    '@nativescript/core': { Application, Utils: { android: { getApplicationContext: () => context } } } },
  { android: { content: { Intent }, net: { Uri: { parse: (url) => url } } } });
  assert.equal(opener.isInFront(), true);
  assert.equal(await opener.launch(), true);
  assert.deepEqual(plain(started), [{ action: 'view', uri: 'spotify:', name: 'com.spotify.music', flags: 1 }]);
  installed = false; Application.suspended = true;
  assert.equal(opener.isInFront(), false);
  assert.equal(await opener.launch(), false);
});
