/** Calls and banners in the real shell: what shows, what each input does, and what never happens by accident. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { appLoader, shellEnv } = require('./helpers/shell-env.cjs');
const { phoneNotifications } = require('./helpers/phone-notifications.cjs');

const SETTLE_MS = 1000;
/** After this long a call that was answered but rings on says so. */
const RESULT_MS = 5000;
const ANSWER = 0, DECLINE = 1;

const bdffont = appLoader({})('graphics/bdffont');
const [font, nameFont] = [16, 32].map((size) => bdffont.BdfFont.parse(fs.readFileSync(path.join(__dirname, `../app/fonts/terminus/ter-u${size}n.bdf`), 'utf8')));
const FONTS = {
  'graphics/bdffont': { ...bdffont, getTerminusFont: () => nameFont },
  'graphics/ui-fonts': { getDefaultSmallFont: () => font, getDefaultMediumFont: () => font, getDefaultLargeFont: () => font, getUiFontSelection: () => ({ kind: 'bitmap' }) },
};

function setup(t, settings = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.UTC(2026, 11, 27, 12) });
  const phone = phoneNotifications();
  const config = { getScreenTimeoutMs: () => null };
  const env = shellEnv({ config: { getScreenTimeoutMs: () => config.getScreenTimeoutMs() },
    settings: { 'notifications.newNotificationDisplay': '5s', 'notifications.style': 'banner', ...settings },
    native: { ...FONTS, 'native/notification-icons': phone.native, 'native/notification-icon-size': { notificationIconSize: () => 25 } } });
  const { GrayImage } = env.load('graphics/image');
  env.openApp('files');
  const text = () => {
    const seen = [], drawText = GrayImage.prototype.drawText;
    GrayImage.prototype.drawText = function (font, x, y, line, value) { seen.push(line); return drawText.call(this, font, x, y, line, value); };
    try { env.shell.paintSurface(); } finally { GrayImage.prototype.drawText = drawText; }
    // What the glasses get has to encode too.
    env.shell.paintScene();
    return seen;
  };
  return { ...env, phone, config, text, wait: (ms) => t.mock.timers.tick(ms),
    shows: (line) => text().some((seen) => seen.includes(line)),
    /** What is in front: "off", the app's window, or a shell layer. */
    where: () => !env.shell.isScreenOn() ? 'off' : env.shell.stack.isAtBase() ? 'app' : env.shell.stack.layers.at(-1).constructor.name,
    isAlone: () => env.shell.paintSurface()[0].image.getPixel(0, 0) === 1,
    /** As the controllers do for a notification that just arrived. */
    arrive(fields, key = phone.add(fields)) {
      const woke = !env.shell.isScreenOn() && env.shell.wake('sidebar');
      env.shell.showPhoneNotification(key, woke);
      return key;
    } };
}
const message = (text, fields = {}) => ({ title: 'Alex', text, ...fields });

test('a call over an app: who, the app, both choices, and the rest steps back', (t) => {
  // Whatever the style is.
  for (const style of ['window', 'banner']) {
    const e = setup(t, { 'notifications.style': style });
    e.arrive(e.phone.call({ packageName: 'com.apple.facetime', appName: 'facetime' }));
    const text = e.text();
    for (const line of ['Incoming call', 'Alex', 'FaceTime', 'Decline', 'Answer']) assert.ok(text.includes(line), `${line} in ${text}`);
    assert.ok(e.shell.underlayDim() < 1);
    t.mock.timers.reset();
  }
});

test('no stray input answers or declines a call', async (t) => {
  const e = setup(t);
  e.arrive(e.phone.call());
  // On its way to the app when the call came up.
  await e.send('scroll-down', 'click', 'click');
  e.wait(SETTLE_MS);
  // And later, with nothing chosen.
  await e.send('click', 'click');
  assert.deepEqual(e.phone.actions, []);
  assert.deepEqual(e.input, [], 'nor does the app get it');
  assert.ok(e.shows('Incoming call'));
});

test('down then tap answers, up then tap declines, once, and it closes when it stops ringing', async (t) => {
  for (const [swipe, index] of [['scroll-down', ANSWER], ['scroll-up', DECLINE], ['swipe-down', ANSWER], ['swipe-up', DECLINE], ['swipe-right', ANSWER]]) {
    await t.test(swipe, async (t) => {
      const e = setup(t);
      const key = e.arrive(e.phone.call());
      e.wait(SETTLE_MS);
      await e.send(swipe);
      assert.equal(e.shows('You will talk on your iPhone'), index === ANSWER);
      assert.equal(e.phone.actions.length, 0, 'choosing is not doing');
      await e.send('click', 'click');
      assert.deepEqual(e.phone.actions, [[key, index]]);
      assert.ok(e.shows(index === ANSWER ? 'Answering' : 'Declining'));
      e.phone.remove(key);
      assert.equal(e.where(), 'app');
      e.wait(60_000);
      assert.equal(e.where(), 'app');
    });
  }
});

test('a call that rings on after being answered says so and can be tried again', async (t) => {
  const e = setup(t);
  e.arrive(e.phone.call());
  e.wait(SETTLE_MS);
  await e.send('scroll-down', 'click');
  e.wait(RESULT_MS);
  assert.ok(e.shows('Still ringing. Use your iPhone.') && e.shows('Answer'));
  await e.send('click');
  assert.equal(e.phone.actions.length, 2);
});

test('and at once when the iPhone cannot be asked', async (t) => {
  const e = setup(t);
  e.arrive(e.phone.call());
  e.wait(SETTLE_MS);
  e.phone.reachable = false;
  await e.send('scroll-up', 'click');
  assert.ok(e.shows('Still ringing. Use your iPhone.'));
});

test('a call answered elsewhere or ended is gone at once, however long it rang', (t) => {
  const e = setup(t);
  const key = e.arrive(e.phone.call());
  e.wait(60_000);
  assert.ok(e.shows('Incoming call'), 'it stays for as long as it rings');
  e.phone.remove(key);
  assert.equal(e.where(), 'app');
  assert.equal(e.phone.listeners.size, 0, 'and nothing is left watching');
});

test('going back hides a call and leaves it ringing', async (t) => {
  for (const back of ['double-click', 'swipe-left']) {
    await t.test(back, async (t) => {
      const e = setup(t);
      const key = e.arrive(e.phone.call());
      await e.send(back);
      assert.equal(e.where(), 'app');
      assert.deepEqual(e.phone.actions, []);
      e.phone.change(key, { text: 'Incoming Call…' });
      assert.equal(e.where(), 'app', 'it does not come back');
    });
  }
});

test('two calls take turns, and one that stopped ringing meanwhile is skipped', (t) => {
  const e = setup(t);
  const first = e.arrive(e.phone.call({ title: 'First' }));
  const second = e.arrive(e.phone.call({ title: 'Second' })), third = e.arrive(e.phone.call({ title: 'Third' }));
  assert.ok(e.shows('First') && !e.shows('Second'));
  e.phone.remove(second);
  e.phone.remove(first);
  assert.ok(e.shows('Third'));
  e.phone.remove(third);
  assert.equal(e.where(), 'app');
});

test('a call from a dark display shows alone, holds off the screen timeout, and leaves it dark', (t) => {
  const e = setup(t);
  e.config.getScreenTimeoutMs = () => 15_000;
  e.shell.sleep();
  const key = e.arrive(e.phone.call());
  assert.ok(e.isAlone());
  e.wait(40_000);
  assert.equal(e.shell.applyScreenTimeout(), false);
  assert.ok(e.shows('Incoming call'));
  e.phone.remove(key);
  assert.equal(e.where(), 'off');
  assert.equal(e.phone.listeners.size, 0);
});

test('long, missing and emoji names, and calls the iPhone offers less for, all draw', async (t) => {
  for (const fields of [{ title: 'A Company With Quite A Long Name Of Its Own, Main St Office '.repeat(3) }, { title: '', text: '' },
    { title: '👩‍👩‍👧 Mom ❤️' }, { actions: [] }, { actions: [{ index: DECLINE, title: 'Decline', enabled: true }] }]) {
    for (const layout of ['fullscreen', 'tall', 'band-middle']) {
      const e = setup(t, { 'display.layout': layout });
      e.arrive(e.phone.call(fields));
      e.wait(SETTLE_MS);
      await e.send('scroll-down');
      const text = e.text();
      assert.ok(text.includes('Incoming call'));
      if (fields.title === '') assert.ok(text.includes('Unknown caller'));
      if (fields.actions) {
        await e.send('click');
        assert.equal(e.phone.actions.length, fields.actions.length);
      }
      t.mock.timers.reset();
    }
  }
});

test('with the style as it was, a notification opens the popup, and so does an Android call with either', (t) => {
  const e = setup(t, { 'notifications.style': 'window' });
  e.arrive(message('Hello'));
  assert.equal(e.where(), 'ShellModalLayer');
  t.mock.timers.reset();
  const banner = setup(t);
  banner.arrive(message('Call in progress', { category: 'call', packageName: 'com.example.dialer' }));
  assert.equal(banner.where(), 'ShellModalLayer');
});

test('a banner shows over the app without taking its input', async (t) => {
  const e = setup(t);
  e.arrive(message('Are you still coming?'));
  assert.equal(e.where(), 'app');
  const text = e.text();
  for (const line of ['Alex', 'Are you still coming?', 'WhatsApp']) assert.ok(text.includes(line), `${line} in ${text}`);
  // Busy with the app: taps and scrolling are the app's, for as long as they keep coming.
  await e.send('click', 'scroll-down');
  e.wait(SETTLE_MS - 1);
  await e.send('click');
  e.wait(SETTLE_MS - 1);
  await e.send('click');
  assert.deepEqual(e.input, ['click', 'scroll-down', 'click', 'click']);
  assert.ok(e.shows('Are you still coming?'));
});

test('after a pause a tap opens the banner, and scrolling is still the app\'s', async (t) => {
  const e = setup(t);
  e.arrive(message('Are you still coming?'));
  e.wait(SETTLE_MS);
  await e.send('scroll-down');
  assert.deepEqual(e.input, ['scroll-down']);
  e.wait(SETTLE_MS);
  await e.send('click');
  assert.equal(e.where(), 'ShellModalLayer');
  assert.ok(e.shows('Are you still coming?'));
  assert.deepEqual(e.input, ['scroll-down']);
  await e.send('double-click');
  assert.equal(e.where(), 'app');
  assert.ok(!e.shows('Alex'), 'the banner does not come back');
});

test('after a pause going back hides the banner and those behind it, not the notifications', async (t) => {
  for (const back of ['double-click', 'swipe-left']) {
    await t.test(back, async (t) => {
      const e = setup(t);
      e.arrive(message('One')); e.arrive(message('Two', { title: 'Sam' }));
      e.wait(SETTLE_MS);
      await e.send(back);
      assert.deepEqual([e.where(), e.shows('Alex'), e.shows('Sam')], ['app', false, false]);
      assert.deepEqual(e.input, []);
      assert.equal(e.phone.native.readActiveNotifications().length, 2);
      assert.equal(e.phone.listeners.size, 0);
    });
  }
});

test('messages from one chat share a banner; other chats take turns', (t) => {
  const e = setup(t);
  e.arrive(message('Hey')); e.arrive(message('Are you there?'));
  e.arrive(message('Lunch?', { title: 'Sam' }));
  e.arrive(message('We moved it to 8'));
  const text = e.text();
  assert.ok(text.indexOf('Hey') >= 0 && text.indexOf('Hey') < text.indexOf('Are you there?') && text.indexOf('Are you there?') < text.indexOf('We moved it to 8'), `${text}`);
  assert.ok(e.shows('3 new') && !e.shows('Sam'));
  e.wait(6000);
  assert.ok(e.shows('Lunch?') && !e.shows('Alex'));
  e.wait(6000);
  assert.ok(!e.shows('Lunch?'));
});

test('a long app name is cut, never the count after it', (t) => {
  const e = setup(t);
  const from = { appName: 'An App With Quite A Long Name Of Its Own', title: 'A Group With Quite A Long Name Of Its Own' };
  e.arrive(message('One', from)); e.arrive(message('Two', from));
  assert.ok(e.text().some((line) => /^An App.*\.\.\.  2 new$/.test(line)), `${e.text()}`);
});

test('a banner stays at least as long as set, longer with more to read, and until hidden if so set', (t) => {
  const e = setup(t);
  e.arrive(message('Hi'));
  e.wait(4999); assert.ok(e.shows('Hi'));
  e.wait(1); assert.ok(!e.shows('Hi'));
  e.arrive(message('word '.repeat(32)));
  e.wait(9000); assert.ok(e.shows('Alex'));
  e.wait(4000); assert.ok(!e.shows('Alex'));
  e.values.set('notifications.newNotificationDisplay', 'until-dismissed');
  e.arrive(message('Hi'));
  e.wait(600_000); assert.ok(e.shows('Hi'));
  // One that never leaves by itself must not keep the display on for good.
  e.config.getScreenTimeoutMs = () => 15_000;
  assert.equal(e.shell.applyScreenTimeout(), true);
  assert.equal(e.phone.listeners.size, 0);
});

test('a banner whose message is read or withdrawn on the phone goes at once', (t) => {
  const e = setup(t);
  const key = e.arrive(message('Hello'));
  e.phone.remove(key);
  assert.ok(!e.shows('Alex'));
  assert.equal(e.where(), 'app');
});

test('from a dark display only the banner lights up, and it goes dark again', async (t) => {
  const e = setup(t);
  e.shell.sleep();
  e.arrive(message('Hello'));
  assert.ok(e.shell.isScreenOn() && e.isAlone());
  await e.send('click');
  assert.ok(e.shows('Hello'), 'a tap this early is not for it');
  e.wait(6000);
  assert.equal(e.where(), 'off');
  // Asking for the display itself while it shows.
  e.arrive(message('Hello again'));
  await e.send('double-click');
  assert.ok(!e.isAlone());
  e.wait(6000);
  assert.equal(e.shell.isScreenOn(), true);
});

test('opened from dark, closing the popup goes dark again', async (t) => {
  const e = setup(t);
  e.shell.sleep();
  e.arrive(message('Hello'));
  e.wait(SETTLE_MS);
  await e.send('click');
  assert.equal(e.where(), 'ShellModalLayer');
  await e.send('double-click');
  assert.equal(e.where(), 'off');
});

test('a call goes over a banner and over an open popup, which are there again after it', async (t) => {
  const e = setup(t);
  e.arrive(message('Hello'));
  const first = e.arrive(e.phone.call({ title: 'Sam' }));
  assert.ok(e.shows('Sam') && !e.shows('Hello'));
  e.wait(20_000);
  e.phone.remove(first);
  assert.ok(e.shows('Hello'));
  e.wait(SETTLE_MS);
  await e.send('click');
  assert.equal(e.where(), 'ShellModalLayer');
  const second = e.arrive(e.phone.call({ title: 'Sam' }));
  assert.equal(e.where(), 'CallLayer');
  e.phone.remove(second);
  assert.equal(e.where(), 'ShellModalLayer');
});

test('over an open popup a banner leaves all input to it, and the open list needs none', async (t) => {
  const e = setup(t);
  e.arrive(message('Hello'));
  e.wait(SETTLE_MS);
  await e.send('click');
  e.arrive(message('More'));
  e.wait(SETTLE_MS);
  assert.ok(e.shows('More'));
  await e.send('double-click');
  assert.equal(e.where(), 'app', 'the popup got it');
  assert.ok(e.shows('More'));
  e.wait(10_000);
  e.openApp('notifications');
  e.arrive(message('In the list'));
  assert.ok(!e.shows('In the list'));
});
