const test = require('node:test');
const assert = require('node:assert/strict');
const { loader } = require('./helpers/load-typescript.cjs');
const { shellEnv } = require('./helpers/shell-env.cjs');

const le32 = (n) => [n & 255, n >>> 8 & 255, n >>> 16 & 255, n >>> 24];
/** ANCS event, flag and command numbers. */
const ADDED = 0, REMOVED = 2, EXISTING = 4, NEGATIVE = 16, PERFORM_ACTION = 2;
/** Response parts carry up to 9 bytes after the relay's 11-byte header. */
const PART = 9;

/** What an iPhone shows, over notification-icons.ios.ts and ancs-client.ts, which are real; `settings` outlast a connection. */
function iphone(t, settings = new Map()) {
  const load = loader({ setTimeout, clearTimeout, setInterval, clearInterval, Date }, {
    './settings-store': { getStringSetting: (key, fallback) => settings.get(key) ?? fallback, setStringSetting: (key, value) => settings.set(key, value) },
    './notification-sources': { rememberNotificationSources() {} },
    './notification-app-icons': {}, '../graphics/pebble-icons': {},
  });
  const { AncsClient } = load('app/g2/ancs-client.ts');
  const icons = load('app/native/notification-icons.ios.ts');
  let token = 0, sequence = 0, client, sent;
  const frame = (kind, bytes, flags = 3) => client.receive(new Uint8Array([65, 78, 1, kind, ...le32(token), sequence & 255, sequence++ >> 8, flags, ...bytes]));
  const feed = (kind, bytes) => {
    for (let i = 0; i < bytes.length; i += PART) frame(kind, bytes.slice(i, i + PART), (i === 0 ? 1 : 0) | (i + PART >= bytes.length ? 2 : 0));
  };
  const written = () => frame(3, []);
  const attributes = (values) => Object.entries(values).flatMap(([id, text]) => {
    const bytes = [...Buffer.from(text)];
    return [Number(id), bytes.length & 255, bytes.length >> 8, ...bytes];
  });
  const api = {
    icons, settings,
    connect() {
      client?.stop();
      sequence = 0;
      sent = [];
      client = new AncsClient(async (packet) => { sent.push([...packet].slice(8)); }, () => {});
      icons.bindIosNotifications(client);
      client.start(++token, 20);
      frame(0, [0]);
      frame(0, [1]);
    },
    /** One the iPhone shows: new, or (`existing`) sent again because the glasses have just connected. */
    show(uid, title, { existing = false, text = 'Hello', at = new Date(), negative = '' } = {}) {
      const two = (n) => String(n).padStart(2, '0');
      const date = `${at.getFullYear()}${two(at.getMonth() + 1)}${two(at.getDate())}T${two(at.getHours())}${two(at.getMinutes())}${two(at.getSeconds())}`;
      feed(1, [ADDED, (existing ? EXISTING : 0) | (negative ? NEGATIVE : 0), 4, 1, ...le32(uid)]);
      written();
      feed(2, [0, ...le32(uid), ...attributes({ 0: 'com.example', 1: title, 3: text })]);
      api.beforeDate?.();
      written();
      feed(2, [0, ...le32(uid), ...attributes({ 2: '', 4: '', 5: date, 6: '', 7: negative })]);
      written();
      // The app's name is asked for once.
      if (client.pending?.appId) { feed(2, [1, ...Buffer.from('com.example'), 0, ...attributes({ 0: 'Example' })]); written(); }
    },
    remove: (uid) => feed(1, [REMOVED, 0, 4, 0, ...le32(uid)]),
    titles: () => Array.from(icons.readActiveNotifications(), (n) => n.title),
    key: (title) => icons.readActiveNotifications().find((n) => n.title === title).key,
    actionsSent: () => sent.filter(([command]) => command === PERFORM_ACTION),
  };
  t.after(() => client.stop());
  api.connect();
  return api;
}
const minutesAgo = (n) => new Date(Date.now() - n * 60_000);

test('a cleared notification stays gone when the iPhone sends it again after a reconnect or a restart', (t) => {
  const phone = iphone(t);
  const at = minutesAgo(5);
  phone.show(1, 'Alex', { at });
  phone.show(2, 'Sam', { at });
  assert.equal(phone.icons.dismissNotification(phone.key('Alex')), true);
  assert.deepEqual(phone.titles(), ['Sam']);

  const restarted = iphone(t, phone.settings);
  for (const again of [phone, restarted]) {
    again.connect();
    // Not even for the moment until its date is known.
    again.beforeDate = () => assert.deepEqual(again.titles(), []);
    again.show(11, 'Alex', { existing: true, at });
    again.show(12, 'Sam', { existing: true, at });
    assert.deepEqual(again.titles(), ['Sam']);
  }
});

test('after Clear all only what is newer shows, also after a reconnect', (t) => {
  const phone = iphone(t);
  phone.show(1, 'Alex', { at: minutesAgo(5) });
  phone.show(2, 'Sam', { at: minutesAgo(3) });
  assert.equal(phone.icons.dismissAllNotifications(), true);
  assert.deepEqual(phone.titles(), []);
  assert.equal(phone.icons.dismissAllNotifications(), false);

  phone.connect();
  phone.show(11, 'Alex', { existing: true, at: minutesAgo(5) });
  phone.show(12, 'Sam', { existing: true, at: minutesAgo(3) });
  phone.show(13, 'Later', { existing: true, at: minutesAgo(-1) });
  phone.show(14, 'New');
  assert.deepEqual(phone.titles().sort(), ['Later', 'New']);
});

test('the same words sent again later are a new notification', (t) => {
  const phone = iphone(t);
  phone.show(1, 'Alex', { at: minutesAgo(5) });
  phone.icons.dismissNotification(phone.key('Alex'));
  phone.show(2, 'Alex');
  assert.deepEqual(phone.titles(), ['Alex']);
  phone.connect();
  phone.show(3, 'Alex', { existing: true, at: minutesAgo(-1) });
  assert.deepEqual(phone.titles(), ['Alex']);
});

test('clearing one does the iPhone\'s own Clear, and never another action, such as declining a call', (t) => {
  const phone = iphone(t);
  phone.show(1, 'Alex', { negative: 'Clear' });
  phone.show(2, 'Call', { negative: 'Decline' });
  const [call, alex] = ['Call', 'Alex'].map((title) => phone.icons.readActiveNotifications().find((n) => n.title === title));
  assert.equal(alex.dismissLabel, 'Clear');
  assert.equal(alex.actions.length, 0);
  assert.equal(call.dismissLabel, 'Hide on glasses');
  assert.deepEqual(Array.from(call.actions, (action) => action.title), ['Decline']);
  phone.icons.dismissNotifications([alex.key, call.key]);
  assert.deepEqual(phone.titles(), []);
  assert.deepEqual(phone.actionsSent(), [[PERFORM_ACTION, ...le32(1), 1]]);
});

test('what was cleared is stored without its words, up to a limit, and unreadable data clears nothing', (t) => {
  const phone = iphone(t);
  for (let uid = 1; uid <= 300; uid++) {
    phone.show(uid, `Alex ${uid}`, { text: 'private words' });
    phone.icons.dismissNotification(phone.key(`Alex ${uid}`));
  }
  const saved = phone.settings.get('notifications.cleared');
  assert.equal(JSON.parse(saved).length, 256);
  assert.doesNotMatch([...phone.settings.values()].join(), /Alex|private/);
  for (const raw of ['', '{}', 'null', '[null, 1, {"id": 4}]']) {
    phone.settings.set('notifications.cleared', raw);
    phone.settings.set('notifications.clearedAtMs', raw);
    phone.connect();
    phone.show(1, 'Alex', { existing: true, at: minutesAgo(5) });
    assert.deepEqual(phone.titles(), ['Alex'], raw);
  }
});

test('on Android, Clear all dismisses each notification on the phone', () => {
  const dismissed = [];
  const active = [{ key: 'a', packageName: 'com.example' }, { key: 'b', packageName: 'com.example' }];
  const service = { dismissNotification: (key) => dismissed.push(key) > 0, getActiveNotificationsJson: () => JSON.stringify(active) };
  const load = loader({ global: { isAndroid: true }, com: { faceclaw: { app: { FaceclawMediaNotificationListenerService: service } } } }, {
    '../graphics/image': {}, './frame-timings': { spanCurrent: (_name, fn) => fn() }, '../util/array-util': {}, './image-files': { PHOTO_TONE: {} }, './notification-icon-size': {},
    './notification-sources': { rememberNotificationSources() {} },
  });
  const icons = load('app/native/notification-icons.ts');
  assert.equal(icons.dismissAllNotifications(), true);
  assert.deepEqual(dismissed, ['a', 'b']);
  assert.equal(icons.dismissNotifications([]), false);
});

/** The Notifications app's list over a phone showing `active`, driven by gestures. */
function list(active) {
  const native = {
    'native/notification-icons': { ALL_NOTIFICATIONS: 128, readActiveNotifications: () => active,
      dismissNotifications: (keys) => { active = active.filter((n) => !keys.includes(n.key)); return true; },
      dismissAllNotifications: () => { active = []; return true; },
      dismissNotification: (key) => { active = active.filter((n) => n.key !== key); return true; },
      readNotificationIconByKey: () => ({ icon: null, stale: false }) },
    'native/notification-access': { notificationEmptyMessage: () => 'Nothing new' },
    'native/notification-icon-size': { notificationIconSize: () => 25 },
  };
  const { load, makeInputEvent } = shellEnv({ native });
  const { NotificationsListLayer } = load('ui/notifications');
  const { GrayImage } = load('graphics/image');
  let drawn = [];
  const drawText = GrayImage.prototype.drawText;
  GrayImage.prototype.drawText = function (font, x, y, text, value) { drawn.push(text); return drawText.call(this, font, x, y, text, value); };
  const layers = [new NotificationsListLayer()];
  const stack = { push: (layer) => layers.push(layer), pop: () => layers.pop(), isFocused: () => true,
    getBaseSize: () => ({ width: 540, height: 400, padding: { left: 8, right: 8, top: 8, bottom: 8 } }) };
  const paint = (index = layers.length - 1) => layers[index].paint({ stack }, () => paint(index - 1));
  return {
    texts: () => { drawn = []; paint(); return drawn; },
    async send(...types) { for (const type of types) await layers.at(-1).handleInput(makeInputEvent({ type, source: 'ring' }), { stack }); },
    depth: () => layers.length, keys: () => active.map((n) => n.key), arrive: (n) => { active = [n, ...active]; },
  };
}
const MESSAGES = 'com.apple.MobileSMS', PARCEL = 'com.example.parcel';
const notification = (key, packageName, title, category = '4') => ({ key, packageName, title, category, appName: packageName === PARCEL ? 'Parcel' : 'Messages',
  text: `text ${key}`, bigText: '', subText: '', infoText: '', summaryText: '', lines: [], postTime: 0, when: 0, actions: [] });
const phoneful = () => [notification('a1', MESSAGES, 'Alex'), notification('p1', PARCEL, 'Delivered', '0'), notification('s1', MESSAGES, 'Sam'),
  notification('a2', MESSAGES, 'Alex'), notification('p2', PARCEL, 'On its way', '0')];
const has = (texts, pattern) => texts.some((text) => pattern.test(text));

test('a chat has one card with a count, and so has an app whose titles name no chat', () => {
  const texts = list(phoneful()).texts();
  assert.equal(texts.filter((text) => /^Alex \(2\)/.test(text)).length, 1);
  assert.ok(has(texts, /^Parcel \(2\)/) && has(texts, /^Delivered: text p1/));
  assert.ok(has(texts, /^Sam(?! \()/));
});

test('a card for several opens those alone, one card each, and leaves with the last of them', async () => {
  const app = list(phoneful());
  await app.send('click');
  assert.equal(app.depth(), 2);
  const texts = app.texts();
  assert.ok(has(texts, /text a1/) && has(texts, /text a2/) && !has(texts, /Sam|Parcel/));
  // Clear all is above the first card, and clears only these.
  await app.send('scroll-up', 'click');
  assert.deepEqual(app.keys(), ['p1', 's1', 'p2']);
  assert.ok(has(app.texts(), /^Notifications$/));
  assert.equal(app.depth(), 1);
});

test('a single notification opens directly, and the next card is selected once it is cleared', async () => {
  const app = list(phoneful());
  await app.send('scroll-down', 'scroll-down', 'click');
  assert.ok(has(app.texts(), /text s1/));
  await app.send('double-click');
  assert.equal(app.depth(), 1);
  // Dismiss Y: Z takes its place.
  const three = list(['X', 'Y', 'Z'].map((name) => notification(name, MESSAGES, name)));
  await three.send('scroll-down', 'click', 'scroll-down', 'click');
  assert.deepEqual(three.keys(), ['X', 'Z']);
  three.texts();
  assert.equal(three.depth(), 1);
  await three.send('click');
  assert.ok(has(three.texts(), /text Z/));
});

test('Clear all is one step above the first card and one below the last, and is never where the list starts', async () => {
  const app = list(phoneful());
  assert.ok(has(app.texts(), /^Clear all$/));
  await app.send('scroll-up', 'scroll-up', 'scroll-down', 'scroll-down', 'scroll-down', 'scroll-down', 'click');
  assert.deepEqual(app.keys(), []);
  const empty = app.texts();
  assert.ok(has(empty, /Nothing new/) && !has(empty, /Clear all/));
  await app.send('click', 'scroll-down', 'click');
  // The next one to arrive is selected, not Clear all.
  app.arrive(notification('n', MESSAGES, 'New'));
  await app.send('click');
  assert.equal(app.depth(), 2);
  assert.deepEqual(app.keys(), ['n']);
});
