const test = require('node:test')
const assert = require('node:assert/strict')
const model = require('../.test-build/app/native/navidrome-model.js')
const { NavidromeLibrary } = require('../.test-build/app/native/navidrome-library.js')

const CONFIG = { url: 'https://music.example.com', user: 'al ice', password: 'sesame' }
const plain = (value) => JSON.parse(JSON.stringify(value))

test('md5 matches the RFC 1321 vectors, multi-block input and non-ASCII text', () => {
  assert.equal(model.md5Hex(''), 'd41d8cd98f00b204e9800998ecf8427e')
  assert.equal(model.md5Hex('abc'), '900150983cd24fb0d6963f7d28e17f72')
  assert.equal(model.md5Hex('message digest'), 'f96b697d7cb7938d525a2f31aaf161d0')
  assert.equal(model.md5Hex('12345678901234567890123456789012345678901234567890123456789012345678901234567890'), '57edf4a22be3c955ac49da2e2107b67a')
  assert.equal(model.md5Hex('é'), '66ddcd97cfdeabb2f6fb8a999b4bc76f')
})

test('the login sends a salted token, never the password', () => {
  const url = model.subsonicUrl(CONFIG, 'getAlbum', 'c19b2d', { id: 'a 1' })
  const query = new URL(url).searchParams
  assert.equal(url.startsWith('https://music.example.com/rest/getAlbum.view?'), true)
  assert.equal(query.get('u'), 'al ice')
  assert.equal(query.get('s'), 'c19b2d')
  assert.equal(query.get('t'), model.md5Hex('sesamec19b2d'))
  assert.equal(query.get('id'), 'a 1')
  assert.equal(query.get('f'), 'json')
  assert.equal(url.includes('sesame'), false)
})

test('salts differ between calls and use only letters and digits', () => {
  const a = model.randomSalt()
  assert.match(a, /^[a-z0-9]{12}$/)
  assert.notEqual(a, model.randomSalt())
})

test('server addresses and credentials are cleaned', () => {
  assert.equal(model.normalizeNavidromeUrl(' music.example.com/ \n'), 'https://music.example.com')
  assert.equal(model.normalizeNavidromeUrl('http://nas.local:4533//'), 'http://nas.local:4533')
  assert.equal(model.normalizeNavidromeUrl(undefined), '')
  assert.equal(model.normalizeNavidromeCredential('pa ss\n'), 'pa ss')
  assert.equal(model.isNavidromeConfigured({ url: 'x', user: 'y', password: '' }), false)
})

test('replies parse into browse rows for each kind of list', () => {
  const albums = model.parseListing('albums:newest', { albumList2: { album: [{ id: '1', name: 'One', artist: 'Ann' }, 'junk'] } })
  assert.deepEqual(plain(albums), [{ mediaId: 'album:1', title: 'One', subtitle: 'Ann', browsable: true, playable: false }])
  const artists = model.parseListing('artists', { artists: { index: [{ artist: [{ id: '9', name: 'Bo', albumCount: 3 }] }, { artist: [{ id: '8', name: 'Cy' }] }] } })
  assert.deepEqual(plain(artists.map((row) => [row.mediaId, row.title, row.subtitle])), [['artist:9', 'Bo', '3 albums'], ['artist:8', 'Cy', '']])
  const byArtist = model.parseListing('artist:9', { artist: { album: [{ id: '4', name: 'Four', artist: 'Bo' }] } })
  assert.equal(byArtist[0].mediaId, 'album:4')
  const songs = model.parseListing('album:4', { album: { song: [{ id: 's1', title: 'Track', artist: 'Bo' }] } })
  assert.deepEqual(plain(songs), [{ mediaId: 'song:s1', title: 'Track', subtitle: 'Bo', browsable: false, playable: true }])
  assert.deepEqual(plain(model.parseListing('album:4', {})), [])
})

test('which rows are lists, and which call fills them', () => {
  assert.deepEqual(plain(model.listRequest('albums:newest')), { endpoint: 'getAlbumList2', params: { type: 'newest', size: 50 } })
  assert.deepEqual(plain(model.listRequest('album:7')), { endpoint: 'getAlbum', params: { id: '7' } })
  assert.equal(model.listRequest('song:7'), null)
  assert.equal(model.songId('song:7'), '7')
  assert.equal(model.songId('album:7'), null)
})

test('replies map to errors: bad JSON, a failed login, any other failure', () => {
  assert.equal(model.parseSubsonicReply('<html>').error, 'bad-reply')
  assert.equal(model.parseSubsonicReply('{}').error, 'bad-reply')
  assert.equal(model.parseSubsonicReply('{"subsonic-response":{"status":"failed","error":{"code":40}}}').error, 'unauthorized')
  assert.equal(model.parseSubsonicReply('{"subsonic-response":{"status":"failed","error":{"code":70}}}').error, 'server')
  assert.equal(model.parseSubsonicReply('{"subsonic-response":{"status":"ok"}}').error, null)
})

function library(responses, config = CONFIG) {
  const requests = []
  const opened = []
  const deps = {
    config: () => config,
    fetchText: async (url) => { requests.push(url); const next = responses.shift(); return typeof next === 'function' ? next(url) : next },
    openStream: (url) => { opened.push(url); return true },
    salt: () => 'salt',
  }
  return { lib: new NavidromeLibrary(deps), requests, opened }
}

const ok = (payload) => ({ status: 200, body: JSON.stringify({ 'subsonic-response': { status: 'ok', ...payload } }) })

test('the library is offered only once all three settings are filled in', () => {
  assert.equal(library([], CONFIG).lib.listBrowsableApps().length, 1)
  assert.equal(library([], { ...CONFIG, password: '' }).lib.listBrowsableApps().length, 0)
})

test('connecting pings the server, then the root lists the four rows', async () => {
  const { lib, requests } = library([ok({})])
  const app = lib.listBrowsableApps()[0]
  assert.equal(await lib.connect(app), 'root')
  assert.match(requests[0], /\/rest\/ping\.view\?/)
  assert.equal((await lib.browse('root')).length, 4)
})

test('connecting reports why it failed, in words', async () => {
  const app = library([]).lib.listBrowsableApps()[0]
  await assert.rejects(library([null]).lib.connect(app), /Cannot reach Navidrome/)
  await assert.rejects(library([{ status: 401, body: '' }]).lib.connect(app), /rejected the user or password/)
  await assert.rejects(library([{ status: 200, body: '{"subsonic-response":{"status":"failed","error":{"code":40}}}' }]).lib.connect(app), /rejected the user or password/)
  await assert.rejects(library([{ status: 502, body: '' }]).lib.connect(app), /had an error/)
  await assert.rejects(library([], { ...CONFIG, url: '' }).lib.connect(app), /Set the Navidrome URL/)
  await assert.rejects(library([]).lib.connect({ packageName: 'other', serviceClass: '', appName: 'x' }), /Not a Navidrome library/)
})

test('browsing before connecting is refused, and a disconnect drops an answer in flight', async () => {
  const { lib } = library([ok({}), ok({ albumList2: { album: [] } })])
  await assert.rejects(lib.browse('root'), /Not connected/)
  await lib.connect(lib.listBrowsableApps()[0])
  const pending = lib.browse('albums:newest')
  lib.disconnect()
  await assert.rejects(pending, /Disconnected/)
})

test('playing a song opens its stream with a fresh login; other rows do nothing', async () => {
  const { lib, opened } = library([ok({})])
  lib.playFromMediaId('song:s1')
  assert.equal(opened.length, 0, 'not connected')
  await lib.connect(lib.listBrowsableApps()[0])
  lib.playFromMediaId('album:4')
  assert.equal(opened.length, 0)
  assert.equal(await lib.playFromMediaId('song:s1'), true)
  assert.equal(opened.length, 1)
  const query = new URL(opened[0]).searchParams
  assert.equal(new URL(opened[0]).pathname, '/rest/stream.view')
  assert.equal(query.get('id'), 's1')
  assert.equal(query.get('t'), model.md5Hex('sesamesalt'))
})

test('Albums reaches the 501st album once, with no gaps or empty trailing page', async () => {
  const albums = Array.from({ length: 501 }, (_, i) => ({ id: String(i + 1), name: 'Album ' + (i + 1) }))
  const page = url => {
    const query = new URL(url).searchParams
    const start = Number(query.get('offset'))
    assert.equal(query.get('type'), 'alphabeticalByName')
    return ok({ albumList2: { album: albums.slice(start, start + Number(query.get('size'))) } })
  }
  const { lib } = library([ok({}), page, page])
  const root = await lib.connect(model.NAVIDROME_APP)
  const all = (await lib.browse(root)).find(item => item.title === 'Albums')
  const first = await lib.browse(all.mediaId)
  const more = first.pop()
  assert.equal(more.title, 'More albums')
  assert.ok(more.browsable && !more.playable)
  const last = await lib.browse(more.mediaId)
  assert.deepEqual([...first, ...last].map(row => row.mediaId), albums.map(album => 'album:' + album.id))
  assert.equal(model.listRequest('albums:alpha:-1'), null)
})

for (const platform of ['android', 'ios']) {
  test(platform + ' failed playback keeps the song selected without logging the signed URL', async () => {
    const { loader } = require('./helpers/load-typescript.cjs')
    const logs = [], attempts = [], drawn = []
    let success = false, played = 0
    class Intent {
      constructor(action, url) { this.url = url }
      addCategory() { throw new Error("this player only handles ACTION_VIEW") }
      addFlags() {}
    }
    const Utils = {
      openUrl(url) { logs.push(url); return false },
      openUrlAsync: async url => { attempts.push(url); return success },
      android: { getApplicationContext: () => ({ startActivity(intent) {
        attempts.push(intent.url)
        if (!success) throw new Error('No handler for ' + intent.url)
      } }) },
    }
    const mocks = {
      '@nativescript/core': { Utils },
      '../util/http': { fetchTextWithUserAgent: async () => ({ status: 200, text: () => ok({}).body }) },
      '../ui/dashboard-settings': {
        navidromeUrlSetting: { get: () => CONFIG.url }, navidromeUserSetting: { get: () => CONFIG.user },
        navidromePasswordSetting: { get: () => CONFIG.password },
      },
      './spotify': {}, './spotify.ios': {}, './spotify-player': {}, './media-apps': {}, './settings-store': {},
      '../../graphics/ui-fonts': { getDefaultSmallFont: () => ({ lineHeight: 12, measureText: text => text.length * 6 }) },
      '../../graphics/image': { GrayImage: class { drawText(_font, _x, _y, value) { drawn.push(value) } } },
      '../../ui/gestures': {}, '../../ui/menu': {}, '../../ui/menu-core': {}, '../../ui/metrics': { lineStep: () => 14 },
    }
    const record = (...args) => logs.push(...args)
    const load = loader({
      global: { isAndroid: platform === 'android' }, console: { warn: record, error: record, log: record },
      android: { content: { Intent }, net: { Uri: { parse: url => url } } },
    }, mocks)
    const bridge = load(platform === 'android' ? 'app/native/media-browser.ts' : 'app/native/media-browser.ios.ts')
    mocks['../../native/media-browser'] = bridge
    await bridge.mediaBrowserBridge.connect(model.NAVIDROME_APP)
    const { MediaBrowseLayer } = load('app/apps/music/media-browse.ts')
    const layer = new MediaBrowseLayer({ app: model.NAVIDROME_APP, onPlayed: () => played++ })
    const song = { mediaId: 'song:5', title: 'Track', playable: true, browsable: false }
    const menu = { selectedItem: song, paint() {}, drawScrollbar() {} }
    layer.phase = 'ready'
    layer.levels = [{ items: [song], title: 'Tracks', menu }]
    const ctx = {
      stack: { isFocused: () => true, getBaseSize: () => require('./helpers/viewport.cjs').bordered(576, 288) },
      actions: { requestRender() {} },
    }
    await layer.handleInput({ type: 'click' }, ctx)
    assert.ok(new URL(attempts[0]).searchParams.get('t'))
    assert.equal(played, 0)
    layer.paint(ctx)
    assert.ok(drawn.includes('Could not open player. Click to retry.'))
    assert.ok(!drawn.join(' ').includes(attempts[0]))
    assert.deepEqual(logs, [])
    success = true
    await layer.handleInput({ type: 'click' }, ctx)
    assert.equal(played, 1)
    assert.equal(new URL(attempts[1]).searchParams.get('id'), '5')
  })
}
