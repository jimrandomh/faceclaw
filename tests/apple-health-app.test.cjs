// Health on an iPhone in the real shell, driven gesture by gesture, in every
// state and at every window size.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { HOUR, fullRead, load: loadPure } = require('./helpers/health.cjs');
const { shellEnv } = require('./helpers/shell-env.cjs');

const NOW = new Date(2026, 11, 27, 16, 20).getTime();
const { appleHealthSnapshot } = loadPure('health/apple-health');

const NUMBER_SIZE = 32;
const LAYOUTS = {
  band: { 'display.layout': 'band-middle', 'display.appSwitcherPosition': 'bottom' },
  immersive: { 'display.layout': 'immersive', 'display.appSwitcherPosition': 'left' },
  fullscreen: { 'display.layout': 'fullscreen', 'display.appSwitcherPosition': 'bottom' },
};

function healthApp(t, { read = fullRead(NOW), settings = LAYOUTS.band, screen, textSize = 16, ...fields } = {}) {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: NOW });
  const watch = { on: 0, changed: null };
  const source = {
    asked: 0, phase: () => 'ready', snapshot: (now) => appleHealthSnapshot(read, now), locked: () => false, requestAccess() { this.asked++; },
    watch(changed) { watch.on++; watch.changed = changed; return () => { watch.on--; }; }, ...fields,
  };
  const texts = [];
  const env = shellEnv({ settings, native: {
    ...(screen ? { 'graphics/screen-size': { screenWidth: () => screen.width, screenHeight: () => screen.height, GLASSES_TYPE_KEY: 'x', isRayNeoIoConfigured: () => true } } : {}),
    'graphics/ui-fonts': { getDefaultSmallFont: () => terminus(textSize), getUnscaledSmallFont: () => terminus(textSize), getDefaultMediumFont: () => terminus(textSize), getDefaultLargeFont: () => terminus(NUMBER_SIZE) },
  } });
  // Bitmap faces stand in for the glasses' own font renderer, which isn't here.
  const bdf = env.load('graphics/bdffont');
  const fonts = new Map();
  const terminus = (size) => {
    if (!fonts.has(size)) fonts.set(size, bdf.BdfFont.parse(fs.readFileSync(path.join(__dirname, `../app/fonts/terminus/ter-u${size}n.bdf`), 'utf8')));
    return fonts.get(size);
  };
  bdf.getFont = () => terminus(NUMBER_SIZE);
  const { GrayImage } = env.load('graphics/image');
  const draw = GrayImage.prototype.drawText;
  GrayImage.prototype.drawText = function (font, x, y, text, value) {
    texts.push({ image: this, x, y, text, width: font.measureText(text), height: font.lineHeight });
    return draw.call(this, font, x, y, text, value);
  };
  const { noopLayerActions } = env.load('ui/layers');
  const app = env.load('apps/health/apple-health-app').createAppleHealthAppWindow({
    actions: noopLayerActions, submitFrame: async () => {}, setSurfaceVisible() {}, removeSurface() {}, onClosed() {},
  }, source);
  env.shell.registerWindow(app.window);
  env.shell.focusWindow('health');
  t.after(() => env.shell.closeWindow('health'));
  /** What a fresh paint says, checked to lie on whole pixels within the window. */
  const read_ = () => {
    texts.length = 0;
    app.stack.paint();
    for (const { image, x, y, text, width, height } of texts) {
      assert.ok(Number.isInteger(x) && Number.isInteger(y), `"${text}" at ${x},${y}`);
      assert.ok(x >= 0 && x + width <= image.width && y >= -4 && y + height <= image.height + 4, `"${text}" at ${x},${y} leaves ${image.width}x${image.height}`);
    }
    return texts.map(({ text }) => text);
  };
  return { ...env, app, source, watch, texts: read_, detail: () => app.stack.layers.length > 1 };
}

const PAGES = ['Activity', 'Heart', 'Steps', 'Sleep', 'Vitals', 'Workouts'];

test('the summary says the day: heart with its age, steps, sleep, rings', (t) => {
  const e = healthApp(t);
  const texts = e.texts();
  for (const text of ['72', 'bpm', '3 min ago', '6,420', '4.6 km', '7h 15m', 'up 7:00', '600/600', '38/30', 'Resting 56', '3 in 7 days']) assert.ok(texts.includes(text), `${text} in ${texts}`);
});

test('scrolling and a tap reach every page; a double tap goes back to where it was, then out', async (t) => {
  const e = healthApp(t);
  for (let index = 0; index < PAGES.length; index++) {
    await e.send('click');
    assert.ok(e.detail());
    assert.equal(e.texts().find((text) => PAGES.includes(text)), PAGES[index]);
    await e.send('double-click');
    assert.ok(!e.detail());
    assert.equal(e.shell.getFocus(), 'window');
    await e.send('scroll-down');
  }
  await e.send('click');
  assert.ok(e.texts().includes('Activity'), 'round to the first');
  await e.send('scroll-up');
  assert.ok(e.texts().includes('Workouts'));
  await e.send('double-click');
  await e.send('click');
  assert.ok(e.texts().includes('Workouts'), 'the summary follows the page left');
  await e.send('double-click');
  await e.send('double-click');
  assert.equal(e.shell.getFocus(), 'sidebar');
});

test('watch swipes do the same: right opens, up and down move, left goes back', async (t) => {
  const e = healthApp(t);
  const swipe = (type) => e.shell.receiveInput(e.makeInputEvent({ type, source: 'watch' }));
  await swipe('swipe-down');
  await swipe('swipe-right');
  assert.ok(e.texts().includes('Heart'));
  await swipe('swipe-down');
  assert.ok(e.texts().includes('Steps'));
  await swipe('swipe-left');
  assert.ok(!e.detail());
});

test('a tap switches a page between today and the week', async (t) => {
  const e = healthApp(t);
  await e.send('scroll-down', 'scroll-down', 'click');
  assert.ok(e.texts().includes('steps'));
  await e.send('click');
  const week = e.texts();
  assert.ok(week.includes('a day') && week.includes('Mon'));
  assert.ok(week.includes('6,541'), 'the average leaves out today, which is not over');
  await e.send('click');
  assert.ok(e.texts().includes('steps'));
});

test('more workouts than fit are gone through by taps, and round again', async (t) => {
  const read = fullRead(NOW);
  read.workouts = Array.from({ length: 9 }, (_, index) => [NOW - index * HOUR, HOUR, 37, 100 + index, null]);
  const e = healthApp(t, { read });
  await e.send('scroll-up', 'click');
  const seen = new Set();
  const kcal = () => e.texts().filter((text) => text.endsWith('kcal'));
  const first = kcal();
  assert.ok(e.texts().some((text) => /^Tap for \d more$/.test(text)));
  for (let tap = 0; tap < 9; tap++) { kcal().forEach((text) => seen.add(text)); await e.send('click'); }
  assert.equal(seen.size, 9);
  assert.ok(first.length > 0);
});

test('without access, a tap asks and nothing else opens', async (t) => {
  let phase = 'ask';
  const e = healthApp(t, { phase: () => phase, snapshot: () => null });
  assert.ok(e.texts().some((text) => text.includes('allow it on your iPhone')));
  await e.send('scroll-down', 'click');
  assert.equal(e.source.asked, 1);
  assert.ok(!e.detail());
  for (phase of ['asking', 'open-phone', 'locked', 'unsupported', 'error', 'loading', 'ready']) {
    assert.ok(e.texts().length > 0, phase);
    await e.send('click');
  }
  assert.equal(e.source.asked, 1);
  assert.ok(!e.detail());
});

test('nothing recorded, or refused, points at the phone\'s settings', (t) => {
  const e = healthApp(t, { read: { readAtMs: NOW } });
  assert.match(e.texts().join(' '), /Nothing to show yet .*Privacy & Security > Health > Faceclaw/);
});

test('data that couldn\'t be updated says when it is from, and never shows yesterday as today', async (t) => {
  const e = healthApp(t, { read: fullRead(NOW - 18 * HOUR), locked: () => true });
  const texts = e.texts();
  assert.ok(texts.includes('From yesterday 22:20. Unlock iPhone to update.'), texts.join('|'));
  assert.ok(texts.includes('yesterday'));
  assert.ok(!texts.includes('6,420'));
  await e.send('scroll-down', 'scroll-down', 'click');
  assert.ok(e.texts().includes('Not updated yet today'));
});

test('it reads only while it is seen, and lets go when closed', async (t) => {
  const e = healthApp(t);
  assert.equal(e.watch.on, 1);
  e.app.window.setScreenOn(false);
  assert.equal(e.watch.on, 0);
  e.app.window.setScreenOn(true);
  assert.equal(e.watch.on, 1);
  e.shell.focusWindow('launcher');
  assert.equal(e.watch.on, 0);
  e.shell.focusWindow('health');
  e.shell.closeWindow('health');
  assert.equal(e.watch.on, 0);
});

const phoneOnly = () => { const { readAtMs, daily, stepHours } = fullRead(NOW); return { readAtMs, daily: { steps: daily.steps }, stepHours }; };
const goalless = () => { const read = fullRead(NOW); read.rings = read.rings.map((day) => [day[0], 2500, 0, 180, 0, 20, 0, 1]); read.daily.steps[6][1] = 123456; read.latest.heart[1] = 201; return read; };

for (const [name, settings] of Object.entries(LAYOUTS)) {
  for (const [data, read] of Object.entries({ full: () => fullRead(NOW), phoneOnly, goalless })) {
    test(`every page keeps its text on whole pixels inside the window: ${name}, ${data}`, async (t) => {
      const e = healthApp(t, { settings: { ...settings, 'display.timeFormat': '12h' }, read: read() });
      e.texts();
      await e.send('click');
      for (let page = 0; page < PAGES.length; page++) {
        e.texts();
        await e.send('click');
        e.texts();
        await e.send('scroll-down');
      }
    });
  }
}

test('and on the RayNeo iO\'s low screen', async (t) => {
  const e = healthApp(t, { screen: { width: 540, height: 220 } });
  e.texts();
  await e.send('click');
  for (let page = 0; page < PAGES.length; page++) { e.texts(); await e.send('click'); e.texts(); await e.send('scroll-down'); }
});

test('only an iPhone gets these pages: elsewhere Health opens on the ring\'s readings', () => {
  const opened = (source) => {
    const env = shellEnv({ native: {
      'native/apple-health': { appleHealth: () => source },
      'apps/health/health-app': { HEALTH_WINDOW_ID: 'health', HEALTH_SURFACE_ID: 'window:health', createHealthAppWindow: () => 'ring' },
      'apps/health/apple-health-app': { createAppleHealthAppWindow: (_options, given) => given },
    } });
    let window;
    env.load('apps/health/index').default.launch({ launchInProcessApp: (_window, _surface, create) => { window = create({}); } });
    return window;
  };
  assert.equal(opened(null), 'ring');
  assert.equal(opened('apple'), 'apple');
});
