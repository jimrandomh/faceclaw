const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const build = (name) => require(`../.test-build/app/${name}.js`);
const { GrayImage } = build('graphics/image');
const { NOTIFICATION_ICON_SIZE, RAYNEO_IO_NOTIFICATION_ICON_SIZE } = build('native/notification-types');
const timerModel = build('apps/timer/timer-model');
const layout = build('apps/glanceboard/layout');

// The system and music cards at each card size a board hands out: a G2's
// 288x144 with 8px of padding, and a RayNeo iO's 269x109 with 4px.
// Each with the size of notification icon its glasses fetch.
const G2_CARD = { width: layout.QUADRANT_LAYOUT.slots[0].rect.width, height: layout.QUADRANT_LAYOUT.slots[0].rect.height,
  padding: layout.QUADRANT_LAYOUT.padding, notificationIcon: NOTIFICATION_ICON_SIZE };
const IO_CARD = { width: layout.RAYNEO_IO_QUADRANT_LAYOUT.slots[0].rect.width, height: layout.RAYNEO_IO_QUADRANT_LAYOUT.slots[0].rect.height,
  padding: layout.RAYNEO_IO_QUADRANT_LAYOUT.padding, notificationIcon: RAYNEO_IO_NOTIFICATION_ICON_SIZE };
// And the cards beside an EvenHub app's card: a G2's, at the 223 columns that card leaves.
const NARROW_CARD = { width: layout.EVEN_CARD_LAYOUT.slots[0].rect.width, height: layout.EVEN_CARD_LAYOUT.slots[0].rect.height,
  padding: layout.EVEN_CARD_LAYOUT.padding, notificationIcon: NOTIFICATION_ICON_SIZE };
// Line heights of the small, medium and large font roles at each glasses'
// default UI font (Roboto Light 16 and 12; medium and large have floors of 20 and 26).
const G2_FONTS = { small: 19, medium: 20, large: 27 };
const IO_FONTS = { small: 14, medium: 20, large: 27 };
const NOW = new Date(2026, 10, 30, 9, 41).getTime();

function load(file, dependencies, globals = {}) {
  const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  const context = { exports: {}, console, require(name) { assert.ok(name in dependencies, `${name} in ${file}`); return dependencies[name]; }, ...globals };
  vm.runInNewContext(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, context);
  return context.exports;
}

/** Fonts that record every line they draw, as the box it takes: about half an em a character. */
function recordingFonts(lineHeights) {
  const text = [];
  const font = (role) => {
    const lineHeight = lineHeights[role];
    return {
      role, lineHeight,
      measureText: (value) => Math.ceil(value.length * lineHeight * 0.45),
      drawText(_image, x, y, value) { text.push({ kind: 'text', role, text: value, x, y, width: this.measureText(value), height: lineHeight }); },
    };
  };
  const fonts = { small: font('small'), medium: font('medium'), large: font('large') };
  return { text, glanceFont: { small: () => fonts.small, medium: () => fonts.medium, large: () => fonts.large } };
}

class Setting {
  constructor(options) { Object.assign(this, options); Setting.all.set(options.storageKey, this); }
  get() { return Setting.values.get(this.storageKey) ?? this.defaultValue; }
}
Setting.all = new Map();
Setting.values = new Map();

/** Everything a paint drew: recorded text lines, and the image's deferred images. */
function boxes(image, text) {
  const images = image.draws.filter((draw) => draw.kind === 'image')
    .map((draw) => ({ kind: 'image', x: draw.x, y: draw.y, width: draw.source.width, height: draw.source.height }));
  return [...text, ...images];
}
const overlaps = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
function assertInside(all, card, label) {
  for (const box of all) {
    assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= card.width && box.y + box.height <= card.height,
      `${label}: ${box.text ?? box.kind} at ${[box.x, box.y, box.width, box.height]} leaves the ${card.width}x${card.height} card`);
  }
}
function assertApart(all, label) {
  for (let i = 0; i < all.length; i++) {
    for (let j = i + 1; j < all.length; j++) {
      assert.ok(!overlaps(all[i], all[j]), `${label}: ${all[i].text ?? all[i].kind} at ${[all[i].x, all[i].y, all[i].width, all[i].height]} `
        + `overlaps ${all[j].text ?? all[j].kind} at ${[all[j].x, all[j].y, all[j].width, all[j].height]}`);
    }
  }
}

function systemCard(card, lineHeights, { timers = [], notifications = 3, weather = true, settings = {} } = {}) {
  Setting.values = new Map(Object.entries(settings));
  const fonts = recordingFonts(lineHeights);
  const battery = build('graphics/battery');
  const weatherIcon = { width: 0, height: 0 };
  const { SystemCardWidget } = load('app/apps/glanceboard/widgets/system-card.ts', {
    '../../../graphics/battery': battery,
    '../../../graphics/textwrap': build('graphics/textwrap'),
    '../../../native/location-permissions': { hasLocationPermission: () => true, ensureLocationPermission: async () => true },
    '../../../native/notification-icons': {
      onAndroidNotificationsChanged: () => () => {},
      readActiveNotificationIcons: (max) => ({
        icons: Array.from({ length: Math.min(max, notifications) }, () => new GrayImage(card.notificationIcon, card.notificationIcon, 200)),
        stale: false,
      }),
    },
    '../../../native/notification-icon-size': { notificationIconSize: () => card.notificationIcon },
    '../../../native/phone-battery': { readPhoneBatteryState: () => ({ battery: 80, charging: false }) },
    '../../../native/voice-control': { voiceControlBridge: { recording: false, onRecordingChange: () => () => {} } },
    '../../../native/weather': { weatherBridge: { snapshot: () => ({}), onStateChange: () => () => {}, refreshNow: async () => {} } },
    '../../../ui/clock-format': { formatClockTime: () => '9:41', formatClockDate: () => 'Mon Nov 30' },
    '../../../ui/dashboard-settings': {
      ConfigSettingBoolean: Setting, toggleSettingMenuItem: () => ({}), onAnySettingChanged: () => () => {},
      batteryDisplayModeSetting: { get: () => 'dense' }, batteryIndicatorVisible: () => true, glassesModelName: () => 'iO',
      phoneBatteryVisibilitySetting: { get: () => 'always' }, watchBatteryVisibilitySetting: { get: () => 'always' },
      glassesBatteryVisibilitySetting: { get: () => 'always' }, ringBatteryVisibilitySetting: { get: () => 'always' },
    },
    '../../../ui/listening-header': { RECORDING_ICON: new GrayImage(10, 10, 255) },
    '../../../ui/shell/shell': { shell: { getBatteryLevels: () => ({ headset: 60, headsetCharging: false, watch: 50, watchCharging: false, ring: 40, ringCharging: false }) } },
    '../../../util/render-freshness': { noteStaleDataUsed() {}, renderPassAllowsStaleData: () => false },
    '../../timer/timer-engine': { timerEngine: { timers: () => timers, onChange: () => () => {} } },
    '../../timer/timer-model': timerModel,
    '../../../ui/metrics': build('ui/metrics'),
    // A reading as the Weather app's painter lays it out: an icon square, then the temperature.
    '../../weather/weather-icons': {
      weatherReading: () => (weather ? { text: '72°' } : null),
      measureWeatherReading: (reading, font, iconSize) => iconSize + 4 + font.measureText(reading.text),
      drawWeatherReading(image, reading, font, iconSize, left, top, height, value) {
        Object.assign(weatherIcon, { width: iconSize, height: iconSize });
        image.drawImage(new GrayImage(iconSize, iconSize, 200), left, top);
        image.drawText(font, left + iconSize + 4, top + ((height - font.lineHeight) >> 1), reading.text, value);
      },
    },
    '../../weather/weather-settings': { weatherShowOnSystemCardSetting: { get: () => true } },
    '../glance-font': { glanceFont: fonts.glanceFont },
  }, { Date: class extends Date { constructor(...args) { super(...(args.length ? args : [NOW])); } static now() { return NOW; } } });
  const image = new GrayImage(card.width, card.height, 0);
  new SystemCardWidget().paint(image, { padding: card.padding });
  return { image, text: fonts.text, all: boxes(image, fonts.text) };
}

const timer = (label, minutes) => timerModel.createTimer(minutes * 60_000, label, NOW);

test('the system card fits a G2 card and a RayNeo iO card: clock, batteries, weather, a timer and notification icons, none overlapping', () => {
  for (const [name, card, fonts, timerLines] of [['G2', G2_CARD, G2_FONTS, 2], ['iO', IO_CARD, IO_FONTS, 1]]) {
    const { text, all } = systemCard(card, fonts, { timers: [timer('Tea', 3), timer('Pasta', 9), timer('Laundry', 40)] });
    assertInside(all, card, name);
    assertApart(all, name);
    const time = text.find((line) => line.text === '9:41');
    assert.deepEqual([time.role, time.x, time.y], ['large', card.padding, card.padding], `${name}: the time, top left, in the large font`);
    const date = text.find((line) => line.text === 'Mon Nov 30');
    assert.equal(date.y, time.y + fonts.large + 2, name);
    // The soonest timers, as many lines as fit between the date and the notification icons.
    const names = text.filter((line) => ['Tea', 'Pasta', 'Laundry'].includes(line.text)).map((line) => line.text);
    assert.deepEqual(names, ['Tea', 'Pasta', 'Laundry'].slice(0, timerLines), name);
    // The notification icons run along the bottom, inside the padding; the batteries and weather stack top right.
    const icons = all.filter((box) => box.kind === 'image' && box.width === card.notificationIcon && box.y > card.height / 2);
    assert.equal(icons.length, 3, name);
    assert.ok(icons.every((icon) => icon.y + icon.height === card.height - card.padding), name);
    assert.deepEqual(icons.map((icon) => icon.x), [0, 1, 2].map((index) => card.padding + index * (card.notificationIcon + 4)), name);
    const weather = text.find((line) => line.text === '72°');
    assert.equal(weather.x + weather.width, card.width - card.padding, name);
  }
});

test('the system card mirrored either way still fits a RayNeo iO card', () => {
  for (const flips of [['glanceboard.systemCard.flipHorizontal'], ['glanceboard.systemCard.flipVertical'],
    ['glanceboard.systemCard.flipHorizontal', 'glanceboard.systemCard.flipVertical']]) {
    const { all, text } = systemCard(IO_CARD, IO_FONTS, { timers: [timer('Tea', 3)], settings: Object.fromEntries(flips.map((key) => [key, true])) });
    assertInside(all, IO_CARD, flips.join('+'));
    assertApart(all, flips.join('+'));
    assert.ok(text.some((line) => line.text === 'Tea'), flips.join('+'));
  }
});

function musicCard(card, lineHeights, { media = {}, showArt = true } = {}) {
  Setting.values = new Map([['glanceboard.music.showAlbumArt', showArt]]);
  const fonts = recordingFonts(lineHeights);
  const artRequests = [];
  const state = {
    available: true, accessEnabled: true, title: 'Blue in Green', artist: 'Miles Davis', album: 'Kind of Blue',
    playbackState: 'playing', durationMs: 337_000, positionMs: 61_000, artVersion: 1, ...media,
  };
  const { MusicWidget } = load('app/apps/glanceboard/widgets/music-widget.ts', {
    '../../../graphics/image': { GrayImage },
    '../../../graphics/icons': { renderIcon: (_name, size) => new GrayImage(size, size, 255) },
    '../../../graphics/textwrap': build('graphics/textwrap'),
    '../../../native/media-controller': { mediaControllerBridge: {
      snapshot: () => state, onStateChange: () => () => {}, accessLabel: 'Grant notification access',
      getAlbumArt: (size) => { artRequests.push(size); return new GrayImage(size, size, 180); },
    } },
    '../../../ui/dashboard-settings': { ConfigSettingBoolean: Setting, toggleSettingMenuItem: () => ({}), onAnySettingChanged: () => () => {} },
    '../../../util/numeric-util': build('util/numeric-util'),
    '../glance-font': { glanceFont: fonts.glanceFont },
  });
  const widget = new MusicWidget();
  const paint = (size = card) => {
    fonts.text.length = 0;
    const image = new GrayImage(size.width, size.height, 0);
    widget.paint(image, { padding: size.padding });
    return { image, text: [...fonts.text], all: boxes(image, fonts.text) };
  };
  return { paint, artRequests, state };
}

test('the music card fits a G2 card and a RayNeo iO card: art, title, artist, album and progress, none overlapping', () => {
  for (const [name, card, fonts] of [['G2', G2_CARD, G2_FONTS], ['iO', IO_CARD, IO_FONTS]]) {
    const music = musicCard(card, fonts);
    const { text, all, image } = music.paint();
    assertInside(all, card, name);
    assertApart(all, name);
    assert.deepEqual(text.map((line) => line.text), ['Blue in Green', 'Miles Davis', 'Kind of Blue', '1:01', '5:37'], name);
    // The full-size art, a card's padding from its left edge, centred in its height.
    assert.deepEqual(music.artRequests, [96], name);
    const art = all.find((box) => box.kind === 'image');
    assert.deepEqual([art.x, art.y, art.width, art.height], [card.padding, (card.height - 96) >> 1, 96, 96], name);
    // The progress bar's frame ends on the art's bottom row, the text column's width.
    const baked = image.withDrawsBaked();
    const textLeft = card.padding + 96 + 12;
    assert.ok(baked.getPixel(textLeft, art.y + 96 - 1) > 0, name);
    assert.ok(baked.getPixel(card.width - card.padding - 1, art.y + 96 - 1) > 0, name);
  }
});

test('the music card shrinks its art to a shorter card and drops the lines its larger fonts leave no room for', () => {
  // A card shorter than the art and its padding: the art is as tall as fits, and fetched again at that size only.
  const short = { width: 269, height: 90, padding: 4 };
  const music = musicCard(short, IO_FONTS);
  const { all } = music.paint();
  assertInside(all, short, 'short');
  assertApart(all, 'short');
  const art = all.find((box) => box.kind === 'image');
  assert.deepEqual([art.x, art.y, art.width, art.height], [4, 4, 82, 82]);
  music.paint();
  assert.deepEqual(music.artRequests, [82]);
  music.paint(IO_CARD);
  assert.deepEqual(music.artRequests, [82, 96], 'the same widget on a larger card asks for its size');

  // The largest font allowed: the album, then the artist, give way to the elapsed and total times.
  const large = musicCard(IO_CARD, { small: 21, medium: 24, large: 30 }).paint();
  assertInside(large.all, IO_CARD, 'large font');
  assertApart(large.all, 'large font');
  assert.deepEqual(large.text.map((line) => line.text), ['Blue in Green', 'Miles Davis', '1:01', '5:37']);
  // With nothing below them (no known duration, playing), the lines have the art's whole height.
  const live = musicCard(IO_CARD, { small: 21, medium: 24, large: 30 }, { media: { durationMs: 0 } }).paint();
  assertInside(live.all, IO_CARD, 'no duration');
  assert.deepEqual(live.text.map((line) => line.text), ['Blue in Green', 'Miles Davis', 'Kind of Blue']);

  // Without the art the text takes the card's width, inside its padding.
  const bare = musicCard(IO_CARD, IO_FONTS, { showArt: false }).paint();
  assert.equal(bare.all.filter((box) => box.kind === 'image').length, 0);
  assert.ok(bare.text.slice(0, 4).every((line) => line.x === 4));
  const total = bare.text.find((line) => line.text === '5:37');
  assert.equal(total.x + total.width, 269 - 4);
});

test('the system and music cards fit the narrower cards beside an EvenHub app\'s card', () => {
  assert.deepEqual([NARROW_CARD.width, NARROW_CARD.height], [223, 144]);
  for (const settings of [{}, { 'glanceboard.systemCard.flipHorizontal': true }, { 'glanceboard.systemCard.flipVertical': true }]) {
    const name = `system card ${Object.keys(settings).join()}`;
    const { all, text } = systemCard(NARROW_CARD, G2_FONTS, { timers: [timer('Tea', 3), timer('Pasta', 9), timer('Laundry', 40)], notifications: 6, settings });
    assertInside(all, NARROW_CARD, name);
    assertApart(all, name);
    // Nothing gives way to the narrower card: the clock, the date, the weather and a timer are all there.
    for (const line of ['9:41', 'Mon Nov 30', '72°', 'Tea']) assert.ok(text.some((drawn) => drawn.text === line), `${name}: ${line}`);
  }
  for (const [name, options] of [
    ['music', {}],
    ['music, long names', { media: { title: 'A Considerably Longer Song Title Than Fits', artist: 'An Artist With A Long Name Too', album: 'The Album Of The Long Names' } }],
    ['music, no art', { showArt: false }],
  ]) {
    const { all, text } = musicCard(NARROW_CARD, G2_FONTS, options).paint();
    assertInside(all, NARROW_CARD, name);
    assertApart(all, name);
    assert.deepEqual(text.slice(-2).map((line) => line.text), ['1:01', '5:37'], name);
  }
});

// The host that shows the board while the shell sleeps, over a recording display.
async function showBoard(screen, boardSize, windowTop, { reset = true } = {}) {
  const calls = [];
  const display = {
    configureSurface: async (id, config) => { calls.push(['configure', id, config.x, config.y, config.width, config.height]); },
    setSurfaceVisible: async () => {}, setSurfaceDepth: async () => {}, setScreenBlanked: async () => {},
    submitSurfaceFrame: async (id, buffer, rect) => { calls.push(['frame', id, rect.width, rect.height, buffer.length]); },
  };
  const { GlanceHost } = load('app/g2/glance-host.ts', {
    '../graphics/image': build('graphics/image'), '../graphics/plane': build('graphics/plane'),
    '../graphics/glyph-wire': { prepareFrameDraws: () => null },
    '../native/frame-timings': { startFrame: () => 1, finishFrame() {}, annotateFrame() {}, span: (_id, _name, fn) => fn(),
      spanAsync: (_id, _name, fn) => fn(), runWithFrame: (_id, fn) => fn() },
    '../ui/shell/geometry': { minWindowTop: () => windowTop, screenWidth: () => screen.width, screenHeight: () => screen.height },
    '../util/render-freshness': { beginRenderPass() {}, endRenderPass: () => false },
    './glance-state': build('g2/glance-state'), './wake-gestures': build('g2/wake-gestures'),
  }, { Date, setTimeout, clearTimeout });
  const provider = {
    isEnabled: () => true, showOnTap: () => true, showOnHeadTilt: () => true,
    tapTimeoutMs: () => 60_000, tiltTimeoutMs: () => null, depth: () => 0,
    createBoard: () => ({ start() {}, stop() {}, paint: () => new GrayImage(boardSize.width, boardSize.height, 200) }),
  };
  const host = new GlanceHost({
    getDisplay: () => display, getProvider: () => provider, showsOnWakeGesture: () => true,
    canShow: () => true, ensureSessionActive: async () => true,
    onHiddenWhileAsleep() {}, onVisibilityChanged() {}, appendLog: (message) => assert.fail(message),
  });
  await host.handleEvent(host.eventForGesture('click'), 1);
  const rect = { ...host.screenRect() };
  if (reset) host.reset();
  return { calls, rect, host, screen };
}

test('the board shows on a surface the size of the paired glasses\' screen, whole on a RayNeo iO', async () => {
  // A G2: centred across the 640 columns, in the window band.
  const g2 = await showBoard({ width: 640, height: 480 }, layout.QUADRANT_LAYOUT, 96);
  assert.deepEqual(g2.calls, [['configure', 'glance', 0, 0, 640, 480], ['frame', 'glance', 640, 480, 640 * 480]]);
  assert.deepEqual(g2.rect, { x: 32, y: 96, width: 576, height: 288 });
  // A RayNeo iO: the surface and the frame are its 540x220, and its board is all on them.
  const io = await showBoard({ width: 540, height: 220 }, layout.RAYNEO_IO_QUADRANT_LAYOUT, 0);
  assert.deepEqual(io.calls, [['configure', 'glance', 0, 0, 540, 220], ['frame', 'glance', 540, 220, 540 * 220]]);
  assert.deepEqual(io.rect, { x: 0, y: 0, width: 539, height: 219 });
  // Wherever the window band would start, the board stays on the screen.
  const low = await showBoard({ width: 540, height: 220 }, layout.RAYNEO_IO_QUADRANT_LAYOUT, 40);
  assert.deepEqual(low.rect, { x: 0, y: 1, width: 539, height: 219 });
});

test('pairing other glasses resizes the board\'s surface before it next shows', async () => {
  const screen = { width: 640, height: 480 };
  const shown = await showBoard(screen, layout.QUADRANT_LAYOUT, 96, { reset: false });
  // Hidden and shown again on the same display, the surface stays as it was set up.
  shown.calls.length = 0;
  shown.host.dismiss();
  await shown.host.handleEvent(shown.host.eventForGesture('click'), 2);
  assert.deepEqual(shown.calls.map((call) => call[0]), ['frame']);
  // The same host and display, now on a RayNeo iO's screen.
  Object.assign(screen, { width: 540, height: 220 });
  shown.calls.length = 0;
  shown.host.dismiss();
  await shown.host.handleEvent(shown.host.eventForGesture('click'), 3);
  assert.deepEqual(shown.calls[0], ['configure', 'glance', 0, 0, 540, 220]);
  shown.host.reset();
});
