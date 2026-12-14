const test = require('node:test')
const assert = require('node:assert/strict')
const ha = require('../.test-build/app/apps/home-assistant/ha-model.js')

const device = (id, name, state, area = '') => ({ id, name, domain: id.split('.')[0], state, area })

test('normalizes the server address', () => {
  assert.equal(ha.normalizeHaUrl('  https://ha.example.com/ \n'), 'https://ha.example.com')
  assert.equal(ha.normalizeHaUrl('ha.tailnet.ts.net'), 'https://ha.tailnet.ts.net')
  assert.equal(ha.normalizeHaUrl('http://homeassistant.local:8123//'), 'http://homeassistant.local:8123')
  assert.equal(ha.normalizeHaUrl(''), '')
  assert.equal(ha.normalizeHaUrl(undefined), '')
})

test('maps HTTP status to an error', () => {
  assert.equal(ha.errorFromStatus(200), null)
  assert.equal(ha.errorFromStatus(201), null)
  assert.equal(ha.errorFromStatus(401), 'unauthorized')
  assert.equal(ha.errorFromStatus(403), 'unauthorized')
  assert.equal(ha.errorFromStatus(404), 'server')
  assert.equal(ha.errorFromStatus(500), 'server')
})

test('the snapshot template asks for exactly the supported domains', () => {
  for (const domain of ha.HA_DOMAINS) assert.match(ha.HA_SNAPSHOT_TEMPLATE, new RegExp(`'${domain}'`))
  assert.match(ha.HA_SNAPSHOT_TEMPLATE, /area_name\(s\.entity_id\)/)
  assert.match(ha.HA_SNAPSHOT_TEMPLATE, /tojson/)
})

test('parses a snapshot and skips entries it cannot use', () => {
  const text = JSON.stringify([
    { id: 'light.couch', name: 'Couch', domain: 'light', state: 'on', area: ' Living room ' },
    { id: 'sensor.temp', name: 'Temp', domain: 'sensor', state: '20', area: '' },
    { id: 'lock.front', domain: 'lock', state: 5 },
    null,
    'text',
    { domain: 'light' },
  ])
  assert.deepEqual(ha.parseSnapshot(text), [
    { id: 'light.couch', name: 'Couch', domain: 'light', state: 'on', area: 'Living room' },
    { id: 'lock.front', name: 'lock.front', domain: 'lock', state: 'unknown', area: '' },
  ])
})

test('rejects a snapshot that is not a list', () => {
  assert.equal(ha.parseSnapshot('not json'), null)
  assert.equal(ha.parseSnapshot('{"a":1}'), null)
  assert.deepEqual(ha.parseSnapshot(' [] \n'), [])
})

test('groups by room, with scenes and room-less devices apart', () => {
  const groups = ha.groupDevices([
    device('light.b', 'B lamp', 'off', 'Kitchen'),
    device('light.a', 'A lamp', 'on', 'Kitchen'),
    device('switch.fan', 'Fan', 'on', 'Bedroom'),
    device('scene.movie', 'Movie', 'unknown', 'Bedroom'),
    device('switch.pump', 'Pump', 'off'),
  ])
  assert.deepEqual(groups.rooms.map(room => room.name), ['Bedroom', 'Kitchen'])
  assert.deepEqual(groups.rooms[1].devices.map(item => item.name), ['A lamp', 'B lamp'])
  assert.deepEqual(groups.scenes.map(item => item.id), ['scene.movie'])
  assert.deepEqual(groups.other.map(item => item.id), ['switch.pump'])
})

test('counts only lights, switches and fans that are on', () => {
  assert.equal(ha.countOn([
    device('light.a', 'A', 'on'), device('light.b', 'B', 'off'), device('fan.c', 'C', 'on'),
    device('cover.d', 'D', 'on'), device('lock.e', 'E', 'unlocked'),
  ]), 2)
})

test('chooses how each row is drawn and labelled', () => {
  assert.equal(ha.rowKind(device('light.a', 'A', 'on')), 'toggle')
  assert.equal(ha.rowKind(device('fan.a', 'A', 'on')), 'toggle')
  assert.equal(ha.rowKind(device('cover.a', 'A', 'open')), 'value')
  assert.equal(ha.rowKind(device('lock.a', 'A', 'locked')), 'value')
  assert.equal(ha.rowKind(device('scene.a', 'A', 'unknown')), 'scene')
  assert.equal(ha.stateLabel(device('cover.a', 'A', 'opening')), 'Opening')
  assert.equal(ha.stateLabel(device('lock.a', 'A', 'jammed')), 'Jammed')
})

test('a tap toggles, runs a scene, or locks', () => {
  assert.deepEqual(ha.tapAction(device('light.a', 'A', 'off')), { domain: 'light', service: 'toggle', confirm: false })
  assert.deepEqual(ha.tapAction(device('cover.a', 'A', 'open')), { domain: 'cover', service: 'toggle', confirm: false })
  assert.deepEqual(ha.tapAction(device('scene.a', 'A', '2026-01-01T00:00:00')), { domain: 'scene', service: 'turn_on', confirm: false })
  assert.deepEqual(ha.tapAction(device('lock.a', 'A', 'unlocked')), { domain: 'lock', service: 'lock', confirm: false })
})

test('unlocking needs a confirmation, locking does not', () => {
  assert.deepEqual(ha.tapAction(device('lock.a', 'A', 'locked')), { domain: 'lock', service: 'unlock', confirm: true })
  for (const state of ['unlocked', 'locking', 'unlocking', 'jammed', 'open']) {
    assert.equal(ha.tapAction(device('lock.a', 'A', state)).confirm, false, state)
    assert.equal(ha.tapAction(device('lock.a', 'A', state)).service, 'lock', state)
  }
})

test('an unavailable device cannot be operated', () => {
  for (const state of ['unavailable', 'unknown']) {
    for (const id of ['light.a', 'cover.a', 'lock.a', 'scene.a']) assert.equal(ha.tapAction(device(id, 'A', state)), null)
  }
})

test('reads the assistant reply', () => {
  const reply = (type, speech) => JSON.stringify({ response: { response_type: type, speech: { plain: { speech } } } })
  assert.deepEqual(ha.parseConversationReply(reply('action_done', 'Turned off the light')), { text: 'Turned off the light', failed: false })
  assert.deepEqual(ha.parseConversationReply(reply('error', 'Sorry, I did not understand')), { text: 'Sorry, I did not understand', failed: true })
  assert.deepEqual(ha.parseConversationReply(reply('action_done', '')), { text: 'Done.', failed: false })
  assert.equal(ha.parseConversationReply('{}'), null)
  assert.equal(ha.parseConversationReply('nope'), null)
})

test('describes devices for the assistant, optionally for one room', () => {
  const devices = [
    device('light.a', 'Couch lamp', 'on', 'Living room'),
    device('cover.b', 'Blind', 'closed', 'Bedroom'),
    device('scene.c', 'Movie', 'unknown', 'Living room'),
    device('switch.d', 'Pump', 'off'),
  ]
  assert.equal(ha.describeDevices(devices),
    'Bedroom:\n- Blind (cover): closed\nLiving room:\n- Couch lamp (light): on\nScenes:\n- Movie (scene): unknown\nNo room:\n- Pump (switch): off')
  assert.equal(ha.describeDevices(devices, 'living ROOM'), 'Living room:\n- Couch lamp (light): on')
  assert.equal(ha.describeDevices(devices, 'garage'), 'No devices in that room. Rooms: Bedroom, Living room.')
  assert.equal(ha.describeDevices([]), 'No devices.')
})

test('caps the list it gives the assistant', () => {
  const many = Array.from({ length: ha.HA_LIST_MAX_DEVICES + 5 }, (_, i) => device(`light.l${i}`, `L${String(i).padStart(3, '0')}`, 'off', 'Big'))
  const lines = ha.describeDevices(many).split('\n')
  assert.equal(lines.length, 1 + ha.HA_LIST_MAX_DEVICES + 1)
  assert.match(lines.at(-1), /^\(5 more not shown/)
})

test('glance summary counts what is on and lists busy rooms first', () => {
  const glance = ha.summarizeHome([
    device('light.a', 'A', 'on', 'Den'),
    device('light.b', 'B', 'on', 'Kitchen'),
    device('switch.c', 'C', 'on', 'Kitchen'),
    device('light.d', 'D', 'off', 'Hall'),
    device('lock.e', 'E', 'locked', 'Den'),
    device('light.f', 'F', 'on'),
  ])
  assert.equal(glance.on, 4)
  assert.deepEqual(JSON.parse(JSON.stringify(glance.rooms)), [{ name: 'Kitchen', on: 2 }, { name: 'Den', on: 1 }])
})
