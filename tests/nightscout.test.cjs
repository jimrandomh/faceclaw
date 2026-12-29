const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { bordered, unbordered, edged } = require('./helpers/viewport.cjs');
const alerts = require('../.test-build/app/apps/nightscout/nightscout-alerts.js');
const detector = require('../.test-build/app/apps/nightscout/missed-bolus-detector.js');
const now = 1_800_000_000_000;
const limits = { maxCannulaAgeHours: 72, cartridgeLowUnits: 20, batteryLowVoltage: 1.2, maxLoopAgeMinutes: 15 };
const healthy = { cageTimestampMs: now, reservoirUnits: 100, batteryVoltage: 1.5, loopTimestampMs: now };

function load(file, dependencies, globals = {}) {
  const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  const context = { exports: {}, require(name) { assert.ok(name in dependencies, name); return dependencies[name]; }, ...globals };
  vm.runInNewContext(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, context);
  return context.exports;
}

test('each threshold breaches independently, with strict boundaries and zero disabling it', () => {
  const cases = [
    ['cageTimestampMs', 'maxCannulaAgeHours', 'cannula', now - 72 * 3_600_000, -1],
    ['reservoirUnits', 'cartridgeLowUnits', 'cartridge', 20, -0.01],
    ['batteryVoltage', 'batteryLowVoltage', 'battery', 1.2, -0.01],
    ['loopTimestampMs', 'maxLoopAgeMinutes', 'loop', now - 15 * 60_000, -1],
  ];
  for (const [field, threshold, warning, boundary, delta] of cases) {
    assert.equal(alerts.evaluateNightscoutAlerts({ ...healthy, [field]: boundary }, limits, now).any, false);
    const result = alerts.evaluateNightscoutAlerts({ ...healthy, [field]: boundary + delta }, limits, now);
    assert.equal(result[warning], true);
    assert.equal(result.any, true);
    assert.equal(Object.values(result).filter(Boolean).length, 2);
    assert.equal(alerts.evaluateNightscoutAlerts({ ...healthy, [field]: boundary + delta }, { ...limits, [threshold]: 0 }, now).any, false);
  }
});

test('missing/invalid measurements do not alert; real empty reservoirs do', () => {
  for (const value of [null, NaN, -1, Infinity]) {
    const values = Object.fromEntries(Object.keys(healthy).map(key => [key, value]));
    assert.equal(alerts.evaluateNightscoutAlerts(values, limits, now).any, false);
  }
  assert.equal(alerts.evaluateNightscoutAlerts({ ...healthy, reservoirUnits: 0 }, limits, now).cartridge, true);
  assert.equal(alerts.evaluateNightscoutAlerts({ ...healthy, loopTimestampMs: now + 60_000 }, limits, now).loop, false);
  for (const value of ['', '-2', 'NaN', 'Infinity', '12abc', null]) assert.equal(alerts.normalizeNightscoutThreshold(value), '0');
  assert.equal(alerts.normalizeNightscoutThreshold(' 1.25 '), '1.25');
  assert.equal(alerts.normalizeNightscoutThreshold('.5'), '0.5');
});

class Image {
  constructor(width, height) { this.width = width; this.height = height; this.draws = []; }
  drawText(font, ...args) { this.draws.push(['text', ...args]); }
  drawLine(...args) { this.draws.push(['line', ...args]); }
  fillRect(...args) { this.draws.push(['rect', ...args]); }
  drawRect(...args) { this.draws.push(['frame', ...args]); }
}
const font = { measureText: text => text.length * 6, lineHeight: 12, hasGlyph: () => true };

// A G2 card (288 wide, 8px of padding) unless `card` says otherwise.
function paintWidget(smallHeight, largeHeight, height = 144, measurements = {}, card = { width: 288, padding: 8 }) {
  const { GrayImage } = require('../.test-build/app/graphics/image.js');
  const textDraws = [];
  const small = {
    ...font, lineHeight: smallHeight, ascent: 1,
    drawText(image, x, y, text, value) {
      textDraws.push({ x, y, text, value });
      // A tiny deferred glyph leaves room to inspect the opaque background.
      image.drawGlyph(this, { bbxWidth: 1, bbxHeight: 1, bbxX: 2, bbxY: 0, bitmapRows: [128] }, x, y, value);
    },
  };
  const state = {
    available: true, latest: { sgv: 100, timestampMs: now }, units: 'mg/dL', delta: 0, direction: '', iob: 1,
    cageTimestampMs: now - 100 * 3_600_000, reservoirUnits: 1, batteryVoltage: 1, loopTimestampMs: now - 60 * 60_000,
    ...measurements,
  };
  const { NightscoutWidget } = load('app/apps/glanceboard/widgets/nightscout-widget.ts', {
    '../../../graphics/image': { GrayImage },
    '../glance-font': { glanceFont: { small: () => small, large: () => ({ ...small, lineHeight: largeHeight }) } },
    '../../../graphics/textwrap': require('../.test-build/app/graphics/textwrap.js'),
    '../../../native/nightscout-bridge': { nightscoutBridge: { snapshot: () => state } },
    '../../../ui/dashboard-settings': { isNightscoutSettingsConfigured: () => true, loadNightscoutThresholds: () => limits },
    '../../../ui/metrics': { lineStep: font => font.lineHeight + 2 },
    '~/util/date-util': { formatAgeShortFromTimestamp: () => '1h' },
    '../../nightscout/nightscout-alerts': alerts,
    '../../nightscout/nightscout': {
      formatDelta: () => '+0', isNightscoutPointStale: () => false, drawDirectionIndicator() {},
      drawNightscoutGraph(image, bounds) {
        image.fillRect(bounds.x, bounds.y, bounds.width, bounds.height, 56);
        image.drawText(small, bounds.x - 2, bounds.y, 'graph label', 150);
      },
    },
  }, { Date: { now: () => now } });
  const image = new GrayImage(card.width, height);
  new NightscoutWidget().paint(image, { padding: card.padding });
  return { image, textDraws, warnings: textDraws.filter(draw => draw.value === 1) };
}

test('glanceboard keeps fitting warnings in the readout and flows the rest over the graph', () => {
  for (const [small, large] of [[8, 24], [12, 24], [16, 26], [21, 30]]) {
    const { warnings } = paintWidget(small, large);
    assert.deepEqual(warnings.map(draw => draw.text.split(' ')[0]), ['CAGE', 'Reservoir', 'Battery', 'Loop']);
    assert.ok(warnings.every(draw => draw.y >= 8 && draw.y + small <= 142));
    const firstY = 8 + 4 * (small + 2) + large + 2;
    const fitting = Math.max(0, Math.min(4, Math.floor((142 - firstY - small) / (small + 2)) + 1));
    assert.equal(warnings.filter(draw => draw.x === 8).length, fitting);
    if (fitting < 4) {
      assert.equal(warnings[fitting].y, 8);
      assert.ok(warnings.slice(fitting).every(draw => draw.x === 112));
    }
  }
});

test('glanceboard wraps only when a warning exceeds the bottom margin', () => {
  assert.equal(paintWidget(12, 24, 104).warnings[0].x, 8);
  assert.equal(paintWidget(12, 24, 103).warnings[0].x, 112);
  assert.ok(paintWidget(21, 30, 240).warnings.every(draw => draw.x === 8));
  assert.equal(paintWidget(21, 30, 144, healthy).warnings.length, 0);
});

test('on a RayNeo iO\'s 269x109 card the readout fits under its name, and gives the name up before a line', () => {
  const io = { width: 269, padding: 4 };
  const lines = (draws) => draws.filter(draw => draw.x === io.padding).map(draw => draw.text);
  // The iO's default font: everything, each line a step under the last.
  const fits = paintWidget(14, 26, 109, healthy, io).textDraws;
  assert.deepEqual(lines(fits), ['Nightscout', '100', '+0 ', '1h ago', 'IOB 1.00']);
  assert.ok(fits.every(draw => draw.y >= io.padding && draw.y + (draw.text === '100' ? 26 : 14) <= 109 - 2));
  // The largest font allowed: no room for the name, but all of the readout.
  const large = paintWidget(21, 30, 109, healthy, io).textDraws;
  assert.deepEqual(lines(large), ['100', '+0 ', '1h ago', 'IOB 1.00']);
  assert.equal(large.find(draw => draw.text === '100').y, io.padding);
  assert.ok(large.every(draw => draw.y + (draw.text === '100' ? 30 : 21) <= 109 - 2));
  // Shorter still, the readout's last lines go rather than run off the card.
  assert.deepEqual(lines(paintWidget(21, 30, 90, healthy, io).textDraws), ['100', '+0 ', '1h ago']);
  // The graph takes what is left of the card's width, inside its padding.
  const graph = paintWidget(14, 26, 109, healthy, io).textDraws.find(draw => draw.text === 'graph label');
  assert.deepEqual([graph.x + 2, graph.y], [4 + 96 + 4, 4]);
});

test('overflow warning backgrounds cover graph pixels and deferred graph labels', () => {
  const { image } = paintWidget(21, 30);
  const baked = image.withDrawsBaked();
  assert.equal(baked.getPixel(114, 7), 230, 'background covers the graph');
  assert.equal(baked.getPixel(112, 8), 230, 'background covers the deferred graph label');
  assert.equal(baked.getPixel(114, 8), 1, 'warning glyph remains visible');
  assert.equal(baked.getPixel(200, 8), 56, 'uncovered graph remains visible');
});

function fixture(always = false, GrayImage = Image, uiFont = font) {
  let time = now, icon, tick, changed, notify, renders = 0;
  const state = { ...healthy, available: true, latest: { sgv: 100, timestampMs: now }, history: [], units: 'mg/dL', delta: 0, direction: '', iob: 1, cob: 0, pumpStatus: '0m ago', configurationMissing: false };
  const bridge = { snapshot: () => state, onStateChange(fn) { notify = fn; fn(state); } };
  const settings = { loadNightscoutThresholds: () => limits, nightscoutAlwaysShowInTopBarSetting: { get: () => always }, onAnySettingChanged(fn) { changed = fn; }, isNightscoutSettingsConfigured: () => true };
  const deps = {
    '../../graphics/image': { GrayImage },
    '../../graphics/ui-fonts': { getDefaultSmallFont: () => uiFont, getDefaultLargeFont: () => uiFont },
    '../../native/nightscout-bridge': { nightscoutBridge: bridge },
    '../../ui/dashboard-settings': settings,
    './nightscout-alerts': alerts,
  };
  const app = load('app/apps/nightscout/nightscout-app.ts', {
    ...deps,
    './nightscout': { NightscoutLayer: class {}, nightscoutMenuItems() {} },
    '../../ui/shell/shell': { shell: { setTrayIcon(id, value) { icon = value; } } },
    '../../ui/shell/in-process-window': { YieldAtRootLayer: class {}, createInProcessWindow: options => ({ close: options.onClosed, requestRender() { renders++; } }) },
  }, { Date: { now: () => time }, setInterval(fn) { tick = fn; return 1; }, clearInterval() { tick = null; } });
  return { app, deps, state, icon: () => icon, tick: () => tick?.(), advance(ms) { time += ms; }, notify: () => notify(), toggle(value) { always = value; changed(); }, renders: () => renders };
}

test('tray boots without a window, persists on close, and responds to settings and elapsed time', () => {
  const f = fixture(true);
  f.app.startNightscoutTrayIcon();
  assert.ok(f.icon());
  const width = f.icon().width;
  f.advance(16 * 60_000); f.tick();
  assert.equal(f.icon().width, width + 24);
  const triangle = f.icon().draws.filter(d => d[0] === 'line' && d.at(-1) === 255);
  assert.equal(triangle.length, 3);
  assert.ok(triangle.every(d => d[1] > width && d[3] > width));
  f.toggle(false); assert.equal(f.icon(), null);
  const window = f.app.createNightscoutAppWindow({ onClosed() {} });
  assert.ok(f.icon());
  f.toggle(true); window.close(); assert.ok(f.icon());
  const renders = f.renders(); f.notify(); assert.equal(f.renders(), renders);
  f.toggle(false); assert.equal(f.icon(), null);
  const reopened = f.app.createNightscoutAppWindow({ onClosed() {} });
  reopened.close(); assert.equal(f.icon(), null);
});

test('tray is hidden by default and clears recovered measurement warnings immediately', () => {
  const f = fixture();
  f.app.startNightscoutTrayIcon();
  assert.equal(f.icon(), null);
  const first = f.app.createNightscoutAppWindow({ onClosed() {} });
  const width = f.icon().width;
  f.state.batteryVoltage = 1;
  f.notify(); assert.equal(f.icon().width, width + 24);
  f.state.batteryVoltage = 1.5;
  f.notify(); assert.equal(f.icon().width, width);
  const second = f.app.createNightscoutAppWindow({ onClosed() {} });
  first.close(); assert.ok(f.icon());
  second.close(); assert.equal(f.icon(), null);
});

test('tray keeps every pixel row when a TTF font measures the reading fractionally', () => {
  const { GrayImage } = require('../.test-build/app/graphics/image.js');
  // 8.875 is Roboto-Light 16's digit advance under iOS Core Text.
  const f = fixture(true, GrayImage, { ...font, measureText: text => text.length * 8.875, drawText() {} });
  f.state.latest = { sgv: 142, timestampMs: now };
  // Spans the graph's full 60..200 range, so its line crosses every row.
  f.state.history = [{ timestampMs: now - 10 * 60_000, sgv: 200 }, { timestampMs: now, sgv: 60 }];
  f.app.startNightscoutTrayIcon();
  const icon = f.icon();
  assert.ok(Number.isInteger(icon.width), `width ${icon.width}`);
  for (let y = 0; y < icon.height; y++) {
    const row = Array.from({ length: icon.width }, (_, x) => icon.getPixel(x, y));
    assert.ok(row.some(value => value !== 0), `row ${y} of the graph is drawn`);
  }
});

/** nightscout.ts (the app window's page) over a fixture's bridge and settings. */
function loadMainPage(f) {
  return load('app/apps/nightscout/nightscout.ts', {
    ...f.deps,
    './_nightscout-style': load('app/apps/nightscout/_nightscout-style.ts', {}),
    '../../graphics/textwrap': { truncateText: (font, text) => text },
    '../../ui/gestures': {}, '../../ui/layers': {}, '../../ui/menu': {},
    '../../ui/dashboard/settings-panel': {}, '../../ui/metrics': { lineStep: () => 16 },
    '~/util/date-util': { formatAgeShortFromTimestamp: () => '1m', formatTimestamp: () => '12:00' },
  }, { Date: { now: () => now } });
}

test('main page highlights only the breached field and removes highlights on recovery', () => {
  const f = fixture();
  const page = loadMainPage(f);
  const layer = new page.NightscoutLayer();
  const paint = () => layer.paint({ stack: { getBaseSize: () => bordered(576, 260) } });
  for (const [field, value, label] of [['reservoirUnits', 10, '10U'], ['batteryVoltage', 1, '1.00V'], ['cageTimestampMs', now - 73 * 3_600_000, 'CAGE 1m'], ['loopTimestampMs', now - 16 * 60_000, 'Loop 1m']]) {
    f.state[field] = value;
    const image = paint();
    const highlighted = image.draws.filter(d => d[0] === 'text' && d.at(-1) === 0);
    assert.equal(highlighted.length, 1);
    assert.equal(highlighted[0][3], label);
    f.state[field] = healthy[field];
    assert.equal(paint().draws.filter(d => d[0] === 'text' && d.at(-1) === 0).length, 0);
  }
});

test('main page puts its title, readout and graph at the padding suggested for each edge', () => {
  const f = fixture();
  Object.assign(f.state, { history: [{ timestampMs: now - 60_000, sgv: 120 }], basal: [], carbs: [], boluses: [] });
  const layer = new (loadMainPage(f).NightscoutLayer)();
  const paint = viewport => layer.paint({ stack: { getBaseSize: () => viewport } }).draws;
  const texts = draws => draws.filter(d => d[0] === 'text');
  const graph = draws => draws.find(d => d[0] === 'frame').slice(1, 5);

  // A border on every edge: 8px in from each. The caption is the last line above the bottom padding.
  const framed = paint(bordered(576, 260));
  assert.deepEqual(texts(framed)[0].slice(1, 4), [8, 8, 'Nightscout']);
  assert.deepEqual(texts(framed)[1].slice(1, 4), [8, 64, '100'], 'readout, centered between the title (to y=20) and the graph (from y=120)');
  assert.deepEqual(graph(framed), [8, 120, 560, 114]);
  assert.deepEqual(texts(framed).at(-1).slice(1, 3), [8, 240]);

  // No borders: the page runs to the window's edges and the graph takes the room.
  const bare = paint(unbordered(576, 260));
  assert.deepEqual(texts(bare)[0].slice(1, 3), [0, 0]);
  assert.deepEqual(graph(bare), [0, 112, 576, 130]);
  assert.deepEqual(texts(bare).at(-1).slice(1, 3), [0, 248]);

  // Each edge is padded on its own.
  assert.deepEqual(graph(paint(edged(576, 260, 'top', 'left'))), [8, 120, 568, 122]);
  assert.deepEqual(graph(paint(edged(576, 260, 'bottom', 'right'))), [0, 112, 568, 122]);

  // A window too short for the graph and its caption gives the graph the caption's room, inside the image.
  const short = paint(bordered(476, 155));
  assert.deepEqual(graph(short), [8, 120, 460, 27]);
  assert.ok(!texts(short).some(d => /glucose history/.test(d[3])));
});

test('bridge exposes numeric measurements and treats absent values as unknown', async () => {
  let pump = { reservoir: '10.5', battery: { voltage: '1.15' } };
  const module = load('app/native/nightscout-bridge.ts', {
    '../ui/dashboard-settings': { nightscoutSiteUrlSetting: { get: () => 'https://example.test' }, nightscoutApiTokenSetting: { get: () => 'test' } },
    '../apps/nightscout/missed-bolus-detector': detector,
    '../util/http': { async fetchTextWithUserAgent(url) {
      const body = url.includes('/entries.') ? [{ date: now, sgv: 100 }] : url.includes('/devicestatus.') ? [{ pump, openaps: { suggested: { mills: now - 60_000 } } }] : url.includes('/status.') ? {} : [];
      return { ok: true, json: async () => body };
    } },
  }, { Date, console });
  const bridge = new module.NightscoutBridge();
  await bridge.refreshNow();
  assert.equal(bridge.snapshot().reservoirUnits, 10.5);
  assert.equal(bridge.snapshot().batteryVoltage, 1.15);
  assert.equal(bridge.snapshot().loopTimestampMs, now - 60_000);
  pump = { reservoir: null, battery: { voltage: '' } };
  await bridge.refreshNow();
  assert.equal(bridge.snapshot().reservoirUnits, null);
  assert.equal(bridge.snapshot().batteryVoltage, null);
  pump = { reservoir: 0, battery: { voltage: 0 } };
  await bridge.refreshNow();
  assert.equal(bridge.snapshot().reservoirUnits, 0);
});

test('bridge tags bolus kinds and falls back to the last reading when the window is empty', async () => {
  const urls = [];
  let recent = [];
  const module = load('app/native/nightscout-bridge.ts', {
    '../ui/dashboard-settings': { nightscoutSiteUrlSetting: { get: () => 'https://example.test' }, nightscoutApiTokenSetting: { get: () => 'test' } },
    '../apps/nightscout/missed-bolus-detector': detector,
    '../util/http': { async fetchTextWithUserAgent(url) {
      urls.push(url);
      const iso = new Date(now - 30 * 60_000).toISOString();
      const body = url.includes('/entries.') ? (url.includes('%24gte') ? recent : [{ date: now - 5 * 3_600_000, sgv: 140 }])
        : url.includes('/treatments.') && !url.includes('Site%20Change') ? [
          { eventType: 'Meal Bolus', created_at: iso, insulin: 6, carbs: 50 },
          { eventType: 'Correction Bolus', created_at: iso, insulin: 0.3 },
          { eventType: 'Correction Bolus', created_at: iso, insulin: 0.2, automatic: true },
        ]
        : url.includes('/status.') ? {} : [];
      return { ok: true, json: async () => body };
    } },
  }, { Date: class extends Date { static now() { return now; } }, console });
  const bridge = new module.NightscoutBridge();
  await bridge.refreshNow();
  assert.deepEqual(Array.from(bridge.snapshot().boluses, b => b.kind).sort(), ['ambiguous', 'automatic', 'meal']);
  assert.equal(bridge.snapshot().latest.sgv, 140, 'a stale last reading still shows');
  assert.ok(urls.some(url => url.includes('/entries.json?count=1&')));
  recent = [{ date: now - 60_000, sgv: 120 }];
  urls.length = 0;
  await bridge.refreshNow();
  assert.equal(bridge.snapshot().latest.sgv, 120);
  assert.ok(!urls.some(url => url.includes('/entries.json?count=1&')), 'no fallback when the window has readings');
});

test('polling starts once and stops even while the initial HTTP request is pending', async () => {
  let resolveHttp, calls = 0, nextTimer = 0;
  const pending = new Promise(resolve => { resolveHttp = resolve; });
  const timers = new Map();
  const module = load('app/native/nightscout-bridge.ts', {
    '../ui/dashboard-settings': { nightscoutSiteUrlSetting: { get: () => 'https://example.test' }, nightscoutApiTokenSetting: { get: () => 'test' } },
    '../apps/nightscout/missed-bolus-detector': detector,
    '../util/http': { async fetchTextWithUserAgent() {
      calls++;
      await pending;
      return { ok: true, json: async () => [] };
    } },
  }, { Date, console, setInterval(fn) { const id = ++nextTimer; timers.set(id, fn); return id; }, clearInterval(id) { timers.delete(id); } });
  const bridge = new module.NightscoutBridge();
  const first = bridge.start(), second = bridge.start();
  assert.equal(timers.size, 1);
  assert.equal(calls, 5);
  const stopping = bridge.stop();
  assert.equal(timers.size, 0);
  resolveHttp();
  await Promise.all([first, second, stopping]);
  assert.equal(timers.size, 0, 'finishing the first refresh must not restart polling');
  await bridge.start();
  assert.equal(timers.size, 1);
  // Five requests per refresh, plus the last-reading fallback for the empty glucose window.
  assert.equal(calls, 12);
  await bridge.stop();
});
