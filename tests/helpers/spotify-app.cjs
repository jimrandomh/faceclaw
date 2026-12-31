/** The real Spotify app in the real shell, over the fake Spotify of ./spotify.cjs. */
const { fakeFetch, fakeTimers, loadSpotify, playbackBody, signedIn, track } = require('./spotify.cjs');
const { shellEnv } = require('./app-window-env.cjs');

const playlist = (id, name, owner = 'alex') => ({ id, name, uri: `spotify:playlist:${id}`, owner: { id: owner, display_name: owner } });
const ok = { status: 204 };

/** What a well-stocked account answers. */
const accountRoutes = () => ({
  'GET /me/player': { body: playbackBody({ item: detailed('a') }) },
  'GET /me/library/contains': { body: [false] },
  'GET /me/player/queue': { body: { currently_playing: detailed('a'), queue: [detailed('b'), detailed('c')] } },
  'GET /me/player/devices': { body: { devices: [
    { id: 'phone', name: "Alex's phone", type: 'Smartphone', is_active: true },
    { id: 'mac', name: 'MacBook', type: 'Computer', is_active: false },
    { id: 'tv', name: 'Living room TV', type: 'CastVideo', is_restricted: true }] } },
  'GET /me/playlists': { body: { items: [playlist('p1', 'Morning run'), playlist('p2', 'Focus'), playlist('p3', 'Today\'s Top Hits', 'spotify')], next: null } },
  'GET /playlists/p1/items': { body: { items: ['a', 'b', 'c'].map((id) => ({ item: detailed(id) })), next: null } },
  'GET /me/player/recently-played': { body: { items: [{ track: detailed('a'), context: null }] } },
  'GET /search': { body: {
    tracks: { items: [detailed('x'), detailed('y')] },
    artists: { items: [{ id: 'ar', name: 'Daft Punk', uri: 'spotify:artist:ar' }] },
    albums: { items: [{ id: 'al', name: 'Discovery', uri: 'spotify:album:al', artists: [{ name: 'Daft Punk' }] }] },
    playlists: { items: [playlist('p9', 'This Is Daft Punk', 'spotify')] } } },
  'PUT /me/player': ok, 'PUT /me/player/play': ok, 'PUT /me/player/pause': ok, 'PUT /me/player/seek': ok, 'PUT /me/player/shuffle': ok,
  'PUT /me/player/repeat': ok, 'POST /me/player/next': ok, 'POST /me/player/previous': ok, 'POST /me/player/queue': ok,
  'PUT /me/library': { status: 200 }, 'POST /playlists/p2/items': { status: 201, body: {} },
});

/** A track with its album and artist pages, as the player reports one. */
function detailed(id) {
  const base = track(id);
  return { ...base, album: { ...base.album, id: 'al1' }, artists: [{ id: 'ar1', name: 'Band' }, { id: 'ar2', name: 'Guest' }] };
}

/** Three SSH connections of the Terminal app's list, as it stores them. */
const COMPUTERS = ['Linux PC', 'MacBook', 'Mac mini'].map((serverName, index) => (
  { id: `c${index}`, url: `ssh://alex@${serverName.toLowerCase().replace(' ', '-')}.example`, serverName, hostKeys: ['key'] }));

/** Opens nothing, and says Spotify isn't installed. */
const NO_SPOTIFY = { open: async () => false, cancel() {} };

/**
 * `computers` are the saved connections, `ssh(call)` answers a command run on
 * one with the channel events to deliver; `opener` opens Spotify on the phone.
 */
function spotifyApp({ settings = signedIn(), routes = {}, art = null, computers = [], ssh = () => [], opener = NO_SPOTIFY, ...shellOptions } = {}) {
  settings.setStringSetting('terminal.connections', JSON.stringify(computers));
  const timers = fakeTimers();
  const spotify = loadSpotify({ settings, timers, clock: true });
  const f = fakeFetch({ ...accountRoutes(), ...routes });
  const signIns = [];
  let cancelSignIn = () => {};
  const service = new spotify.service.SpotifyService({
    packageName: 'com.spotify.client',
    fetch: f.fetch,
    webSignIn: { createPkce: () => ({ verifier: 'v', challenge: 'c' }), randomState: () => 's',
      open: (url) => { signIns.push(url); return new Promise((_resolve, reject) => { cancelSignIn = () => reject(new Error('cancelled')); }); },
      cancel: () => cancelSignIn() },
    download: async () => new Uint8Array([1]),
    decodeArt: (_bytes, size) => art?.(size) ?? null,
    systemVolume: { get: () => 40, set: () => {} },
    opener,
  });
  const sshCalls = [];
  const openSshChannel = (endpoint, channel, listener) => {
    const call = { endpoint, channel, closed: false, emit: (event, value) => { if (!call.closed) listener[event](value); } };
    sshCalls.push(call);
    setImmediate(() => { for (const [event, value] of ssh(call)) call.emit(event, value); });
    return { send: () => true, close: () => { call.closed = true; } };
  };
  const typing = [];
  const env = shellEnv({ ...shellOptions, native: {
    'native/settings-store': settings, 'native/media-types': spotify.types, 'native/spotify-web-api': spotify.api, 'native/spotify-auth': spotify.auth,
    'native/spotify-player': spotify.player, 'native/spotify-library': spotify.library, 'native/spotify-service': spotify.service,
    'native/spotify-starter': spotify.starter, 'native/ssh': { openSshChannel, getSshSecret: () => '' },
    ...shellOptions.native,
  } });
  const { createSpotifyAppWindow } = env.load('apps/spotify/spotify-app');
  const { noopLayerActions } = env.load('ui/layers');
  const app = createSpotifyAppWindow({
    actions: { ...noopLayerActions,
      startTextSettingsEdit: (settingsEdited, _title, done, _toggle, cancel) => { typing.push({ setting: settingsEdited[0], done, cancel, ended: false }); },
      endTextSettingEdit: () => { typing.at(-1).ended = true; } },
    submitFrame: async (planes) => { env.frames.set('spotify', planes); }, setSurfaceVisible() {}, removeSurface() {}, onClosed() {},
  }, service);
  env.shell.registerWindow(app.window);
  env.shell.focusWindow('spotify');
  const settle = async () => { for (let i = 0; i < 12; i++) await new Promise((resolve) => setImmediate(resolve)); };
  const requests = (method, path) => f.calls.filter((call) => call.method === method && call.path === path);
  return { ...env, app, service, f, timers, typing, signIns, settle, requests, settings, sshCalls,
    top: () => app.stack.top,
    /** The window's first state: the player read once. */
    async ready() { timers.advance(0); await settle(); },
    close: () => env.shell.closeWindow('spotify') };
}

module.exports = { COMPUTERS, detailed, playlist, spotifyApp };
