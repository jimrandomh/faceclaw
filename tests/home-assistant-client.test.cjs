const test = require('node:test')
const assert = require('node:assert/strict')
const { loader } = require('./helpers/load-typescript.cjs')

// Values built inside the loader's vm context have its own Object, so compare them as plain data.
const plain = value => JSON.parse(JSON.stringify(value))

const URL = 'https://ha.test'
const TOKEN = 'secret-token'
const LAMP = { id: 'light.couch', name: 'Couch lamp', domain: 'light', state: 'on', area: 'Living room' }

/** The client and tools over a scripted fetch: each call takes the next reply (a status and body, or an Error). */
function setup({ url = URL, token = TOKEN, replies = [] } = {}) {
  const settings = { url, token }
  const calls = []
  const queue = [...replies]
  const fetchTextWithUserAgent = async (address, init) => {
    calls.push({ address, init, body: JSON.parse(init.body) })
    const reply = queue.shift()
    if (reply instanceof Error) throw reply
    return { status: reply.status, text: async () => reply.body }
  }
  const load = loader({}, {
    '../../ui/dashboard-settings': {
      homeAssistantUrlSetting: { get: () => settings.url },
      homeAssistantTokenSetting: { get: () => settings.token },
    },
    '../../util/http': { fetchTextWithUserAgent },
  })
  const { homeAssistant } = load('app/apps/home-assistant/ha-client.ts')
  const registered = new Map()
  load('app/assistant/home-tools.ts').registerHomeTools({
    registerSystemTool: (spec, handler) => registered.set(spec.name, { spec, handler }),
  })
  return { settings, calls, queue, homeAssistant, registered }
}

const ok = body => ({ status: 200, body })
const snapshot = devices => ok(JSON.stringify(devices))
const reply = (type, speech) => ok(JSON.stringify({ response: { response_type: type, speech: { plain: { speech } } } }))

test('without a URL and token it makes no request and shows the setup error', async () => {
  const x = setup({ url: '', token: '' })
  await x.homeAssistant.refresh()
  assert.equal(x.calls.length, 0)
  assert.deepEqual(plain(x.homeAssistant.snapshot()), { devices: [], error: 'not-configured', loaded: true, version: 1 })
})

test('refresh posts the snapshot template with the bearer token', async () => {
  const x = setup({ replies: [snapshot([LAMP])] })
  await x.homeAssistant.refresh()
  assert.equal(x.calls[0].address, 'https://ha.test/api/template')
  assert.equal(x.calls[0].init.method, 'POST')
  assert.equal(x.calls[0].init.headers.Authorization, `Bearer ${TOKEN}`)
  assert.match(x.calls[0].body.template, /area_name/)
  assert.deepEqual(plain(x.homeAssistant.snapshot().devices), [LAMP])
  assert.equal(x.homeAssistant.snapshot().error, null)
})

test('a network failure keeps the last list; a rejected token clears it', async () => {
  const x = setup({ replies: [snapshot([LAMP]), new Error('offline'), { status: 401, body: '' }] })
  await x.homeAssistant.refresh()
  await x.homeAssistant.refresh()
  assert.equal(x.homeAssistant.snapshot().error, 'unreachable')
  assert.deepEqual(plain(x.homeAssistant.snapshot().devices), [LAMP])
  await x.homeAssistant.refresh()
  assert.equal(x.homeAssistant.snapshot().error, 'unauthorized')
  assert.deepEqual(plain(x.homeAssistant.snapshot().devices), [])
})

test('a reply that is not a device list is an error and keeps the last list', async () => {
  const x = setup({ replies: [snapshot([LAMP]), ok('<html>')] })
  await x.homeAssistant.refresh()
  await x.homeAssistant.refresh()
  assert.equal(x.homeAssistant.snapshot().error, 'bad-reply')
  assert.deepEqual(plain(x.homeAssistant.snapshot().devices), [LAMP])
})

test('a refresh asked for while one runs makes one more request, not several', async () => {
  const x = setup({ replies: [snapshot([LAMP]), snapshot([]), snapshot([])] })
  const first = x.homeAssistant.refresh()
  const second = x.homeAssistant.refresh()
  const third = x.homeAssistant.refresh()
  await Promise.all([first, second, third])
  assert.equal(x.calls.length, 2)
  assert.deepEqual(plain(x.homeAssistant.snapshot().devices), [])
})

test('listeners hear each refresh until they unsubscribe', async () => {
  const x = setup({ replies: [snapshot([]), snapshot([]), snapshot([])] })
  let heard = 0
  const stop = x.homeAssistant.onChange(() => heard++)
  await x.homeAssistant.refresh()
  stop()
  await x.homeAssistant.refresh()
  assert.equal(heard, 1)
})

test('configKey changes with the URL or the token', () => {
  const x = setup()
  const before = x.homeAssistant.configKey()
  x.settings.token = 'other'
  assert.notEqual(x.homeAssistant.configKey(), before)
})

test('runService calls the service with the entity id', async () => {
  const x = setup({ replies: [ok('[]'), { status: 500, body: '' }] })
  const action = { domain: 'light', service: 'toggle', confirm: false }
  assert.equal(await x.homeAssistant.runService(action, 'light.couch'), null)
  assert.equal(x.calls[0].address, 'https://ha.test/api/services/light/toggle')
  assert.deepEqual(plain(x.calls[0].body), { entity_id: 'light.couch' })
  assert.equal(await x.homeAssistant.runService(action, 'light.couch'), 'server')
})

test('home.command returns the spoken reply and reports failures as errors', async () => {
  const x = setup({ replies: [reply('action_done', 'Turned off the light'), reply('error', 'Sorry, I did not understand'), { status: 401, body: '' }, ok('{}')] })
  const command = x.registered.get('home.command').handler
  assert.deepEqual(plain(await command({ text: ' turn off couch lights ' })), { ok: true, content: 'Turned off the light' })
  assert.equal(x.calls[0].address, 'https://ha.test/api/conversation/process')
  assert.deepEqual(plain(x.calls[0].body), { text: 'turn off couch lights' })
  assert.deepEqual(plain(await command({ text: 'blah' })), { ok: false, error: 'Home Assistant: Sorry, I did not understand' })
  assert.deepEqual(plain(await command({ text: 'x' })), { ok: false, error: 'Token rejected' })
  assert.deepEqual(plain(await command({ text: 'x' })), { ok: false, error: 'Unexpected reply' })
  assert.equal((await command({ text: '  ' })).ok, false)
  assert.equal(x.calls.length, 4)
})

test('home.command says so when Home Assistant is not set up', async () => {
  const x = setup({ url: '' })
  assert.deepEqual(plain(await x.registered.get('home.command').handler({ text: 'hi' })), { ok: false, error: 'Set the URL and token' })
})

test('home.list refreshes, then lists by room', async () => {
  const x = setup({ replies: [snapshot([LAMP, { id: 'cover.blind', name: 'Blind', domain: 'cover', state: 'closed', area: 'Bedroom' }])] })
  const list = x.registered.get('home.list').handler
  assert.deepEqual(plain(await list({})), { ok: true, content: 'Bedroom:\n- Blind (cover): closed\nLiving room:\n- Couch lamp (light): on' })
  assert.deepEqual(plain(await list({ room: 'bedroom' })), { ok: true, content: 'Bedroom:\n- Blind (cover): closed' })
})

test('home.list reports the failure when there is no list to give', async () => {
  const x = setup({ replies: [new Error('offline')] })
  assert.deepEqual(plain(await x.registered.get('home.list').handler({})), { ok: false, error: 'Cannot reach Home Assistant' })
})

test('both tools are registered, none proactive, and the command tool has a longer timeout', () => {
  const x = setup()
  assert.deepEqual(plain([...x.registered.keys()]), ['home.command', 'home.list'])
  for (const { spec } of x.registered.values()) assert.ok(!spec.proactive)
  assert.ok(x.registered.get('home.command').spec.timeoutMs > 10000)
})
