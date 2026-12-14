const test = require('node:test');
const assert = require('node:assert/strict');
const { loader } = require('./helpers/load-typescript.cjs');

const PACKAGE = 'com.example.parcels';
const CARD = `evenhub-card:${encodeURIComponent(PACKAGE)}`;
const INTERVAL_MS = 300_000;
const text = (id, name, y) => ({ containerID: id, containerName: name, xPosition: 16, yPosition: y, width: 320, height: 56 });
const widgetFiles = () => ({
  layout: {
    card: { containerTotalNum: 2, textObject: [text(1, 'summary', 16), text(2, 'count', 100)] },
    expanded: { containerTotalNum: 2, textObject: [text(1, 'summary', 16), text(2, 'count', 100)] },
  },
  manifest: {
    layout: 'layout.json',
    config: { scope: { type: 'string', source: { localStorage: 'deliveryScope' }, required: true, enum: ['inTransit', 'all'] } },
    data: {
      interval: INTERVAL_MS / 1000, endpoint: 'https://api.example.com/widget',
      request: { method: 'GET', query: { scope: { from: 'config.scope' } } },
      responseMap: { summary: '$.summary', count: '$.totals.inTransit' },
    },
    defaultData: { config: {}, response: { summary: 'Loading parcels', totals: { inTransit: 0 } } },
    bindings: { summary: { from: 'data.summary' }, count: { template: '{{n}} in transit', values: { n: { from: 'data.count' } } } },
  },
});
const DEFAULTS = { summary: 'Loading parcels', count: '0 in transit' };
const answer = (summary, inTransit) => ({ status: 200, body: JSON.stringify({ summary, totals: { inTransit } }) });
const flush = () => new Promise((resolve) => setImmediate(resolve));

// The runtime over a clock, a network and a disk the test owns. `files` and `storage` outlive a harness, as a restart.
function harness({ files = new Map(), storage = { deliveryScope: 'all' } } = {}) {
  let now = 1_000_000, nextTimer = 1;
  const timers = new Map();
  const requests = [], settingListeners = [], storageListeners = [];
  const state = { app: { packageId: PACKAGE, name: 'Parcels', version: '1.2.0', installedAt: 'first', widget: true }, inUse: [], respond: () => answer('3 in transit', 3) };
  const load = loader({
    Date: { now: () => now },
    setTimeout: (fn, ms = 0) => { timers.set(nextTimer, { at: now + ms, fn }); return nextTimer++; },
    clearTimeout: (id) => { timers.delete(id); },
  }, {
    fzstd: require('fzstd'), 'upng-js': require('upng-js'),
    '../../../native/file-access': {
      readTextFile: (path) => (files.has(path) ? Buffer.from(files.get(path)).toString('utf8') : null),
      writeBinaryFile: (path, bytes) => { files.set(path, bytes); return true; },
    },
    '../../../ui/dashboard-settings': { onAnySettingChanged: (listener) => { settingListeners.push(listener); return () => {}; } },
    '../../../util/http': {
      fetchTextWithUserAgent: async (url, init) => {
        requests.push({ url, ...init });
        const response = await state.respond(url);
        return { ok: response.status >= 200 && response.status < 300, status: response.status, text: async () => response.body };
      },
    },
    '../../glanceboard/configuration': { glanceChoicesInUse: () => state.inUse },
    '../installed-apps': {
      getInstalledEvenHubApp: (packageId) => (state.app?.packageId === packageId ? state.app : null),
      getInstalledEvenHubApps: () => (state.app ? [state.app] : []),
      installedEvenHubWidgetDataPath: (packageId) => `/installed/${packageId}/widget-data.json`,
      readInstalledEvenHubWidgetFiles: () => widgetFiles(),
    },
    '../local-storage': {
      readEvenHubStorage: (packageId, key) => (packageId === PACKAGE && key in storage ? storage[key] : null),
      onEvenHubStorageChanged: (listener) => { storageListeners.push(listener); return () => {}; },
    },
  });
  const runtimeModule = load('app/apps/evenhub/widget/widget-runtime.ts');
  const presence = load('app/g2/glasses-presence.ts');
  /** Run every timer due within `ms`, in order, letting each one's promises settle. */
  const advance = async (ms) => {
    const end = now + ms;
    for (;;) {
      await flush();
      const due = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      now = due[1].at;
      due[1].fn();
    }
    now = end;
    await flush();
  };
  return {
    ...runtimeModule, presence, files, storage, requests, state, advance,
    values: (runtime) => ({ ...runtime.values }),
    settingsChanged: () => settingListeners.forEach((listener) => listener()),
    storageChanged: () => storageListeners.forEach((listener) => listener(PACKAGE)),
  };
}

test('held, a widget asks at once and then once an interval, counted from the end of each request; released, it stops', async () => {
  const h = harness();
  const runtime = h.widgetRuntime(PACKAGE);
  assert.equal(h.widgetRuntime(PACKAGE), runtime);
  assert.deepEqual(h.values(runtime), DEFAULTS);
  let changes = 0;
  runtime.subscribe(() => changes++);
  await h.advance(INTERVAL_MS);
  assert.equal(h.requests.length, 0, 'nothing asks for data while nothing shows it');

  const release = runtime.retain();
  await h.advance(0);
  assert.equal(h.requests.length, 1);
  const { url, method, headers, timeoutMs, dontFollowRedirects, body } = h.requests[0];
  assert.deepEqual([url, method, timeoutMs, dontFollowRedirects, body], ['https://api.example.com/widget?scope=all', 'GET', 15_000, false, undefined]);
  // What the stock app sends, with no credential and no glasses serial.
  assert.deepEqual({ ...headers }, { Accept: 'application/json', 'X-EvenHub-Plugin-Version': '1.2.0' });
  assert.deepEqual(h.values(runtime), { summary: '3 in transit', count: '3 in transit' });
  assert.equal(changes, 1);
  const stored = JSON.parse(Buffer.from(h.files.get(`/installed/${PACKAGE}/widget-data.json`)).toString('utf8'));
  assert.deepEqual(stored.data, { summary: '3 in transit', count: 3 });

  // The same answer again: nothing to repaint, nothing to write.
  h.files.clear();
  await h.advance(INTERVAL_MS - 1);
  assert.equal(h.requests.length, 1);
  await h.advance(1);
  assert.equal(h.requests.length, 2);
  assert.equal(changes, 1);
  assert.equal(h.files.size, 0);

  // A second holder changes nothing; the widget asks until the last one lets go.
  const other = runtime.retain();
  release();
  release();
  h.state.respond = () => answer('1 out for delivery', 1234);
  await h.advance(INTERVAL_MS);
  assert.equal(h.requests.length, 3);
  assert.deepEqual(h.values(runtime), { summary: '1 out for delivery', count: '1,234 in transit' });
  assert.equal(changes, 2);
  other();
  await h.advance(10 * INTERVAL_MS);
  assert.equal(h.requests.length, 3);

  // Held again after more than an interval: at once.
  runtime.retain();
  await h.advance(0);
  assert.equal(h.requests.length, 4);
});

test('a restart shows the last answer and waits out its interval; an answer for other settings is not shown', async () => {
  const first = harness();
  first.widgetRuntime(PACKAGE).retain();
  await first.advance(100_000);
  assert.equal(first.requests.length, 1);

  // The same clock start, so the stored answer is 0 ms old: nothing is asked for until its interval is up.
  const again = harness({ files: first.files });
  const runtime = again.widgetRuntime(PACKAGE);
  assert.deepEqual(again.values(runtime), { summary: '3 in transit', count: '3 in transit' });
  runtime.retain();
  await again.advance(INTERVAL_MS - 1);
  assert.equal(again.requests.length, 0);
  await again.advance(1);
  assert.equal(again.requests.length, 1);

  const other = harness({ files: first.files, storage: { deliveryScope: 'inTransit' } });
  const changed = other.widgetRuntime(PACKAGE);
  assert.deepEqual(other.values(changed), DEFAULTS);
  changed.retain();
  await other.advance(0);
  assert.equal(other.requests[0].url, 'https://api.example.com/widget?scope=inTransit');
});

test('without a required setting there is no request; once the app saves it, there is', async () => {
  const h = harness({ storage: {} });
  const runtime = h.widgetRuntime(PACKAGE);
  runtime.retain();
  await h.advance(2 * INTERVAL_MS);
  assert.equal(h.requests.length, 0);
  assert.deepEqual(h.values(runtime), DEFAULTS);

  // The app writes its keys in a burst: one request, a moment after the last.
  h.storage.deliveryScope = 'inTransit';
  h.storageChanged();
  await h.advance(500);
  h.storageChanged();
  await h.advance(999);
  assert.equal(h.requests.length, 0);
  await h.advance(1);
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].url, 'https://api.example.com/widget?scope=inTransit');
  assert.deepEqual(h.values(runtime), { summary: '3 in transit', count: '3 in transit' });

  // The setting cleared again: back to the default data at the next interval, with no request.
  delete h.storage.deliveryScope;
  await h.advance(INTERVAL_MS);
  assert.equal(h.requests.length, 1);
  assert.deepEqual(h.values(runtime), DEFAULTS);
});

test('a failed request, or an answer that is too large or not JSON, leaves the last data showing until the next interval', async () => {
  const h = harness();
  const runtime = h.widgetRuntime(PACKAGE);
  runtime.retain();
  await h.advance(0);
  const shown = { summary: '3 in transit', count: '3 in transit' };
  const failures = [
    () => { throw new Error('offline'); },
    () => ({ status: 503, body: '{}' }),
    () => ({ status: 200, body: '<html>captive portal</html>' }),
    () => ({ status: 200, body: JSON.stringify({ summary: 'x'.repeat(256 * 1024) }) }),
  ];
  for (const [index, failure] of failures.entries()) {
    h.state.respond = failure;
    await h.advance(INTERVAL_MS);
    assert.equal(h.requests.length, index + 2);
    assert.deepEqual(h.values(runtime), shown);
  }
  h.state.respond = () => answer('back', 2);
  await h.advance(INTERVAL_MS);
  assert.deepEqual(h.values(runtime), { summary: 'back', count: '2 in transit' });

  // Refresh asks now rather than at the interval.
  h.state.respond = () => answer('fresh', 5);
  runtime.refresh();
  await h.advance(0);
  assert.equal(h.requests.length, failures.length + 3);
  assert.deepEqual(h.values(runtime), { summary: 'fresh', count: '5 in transit' });
});

test('an updated package gets a new runtime and the old one stops; an uninstalled one has none', async () => {
  const h = harness();
  const old = h.widgetRuntime(PACKAGE);
  old.retain();
  await h.advance(0);
  h.state.app = { ...h.state.app, installedAt: 'second', version: '1.3.0' };
  const updated = h.widgetRuntime(PACKAGE);
  assert.notEqual(updated, old);
  await h.advance(INTERVAL_MS);
  assert.equal(h.requests.length, 1, 'the old runtime no longer asks');
  updated.retain();
  await h.advance(INTERVAL_MS);
  assert.equal(h.requests.at(-1).headers['X-EvenHub-Plugin-Version'], '1.3.0');
  h.state.app = { ...h.state.app, widget: false };
  assert.equal(h.widgetRuntime(PACKAGE), updated, 'the same install is the same runtime');
  h.state.app = null;
  assert.equal(h.widgetRuntime(PACKAGE), null);
  assert.equal(h.widgetRuntime('com.example.other'), null);
});

test('the card on the Glanceboard is kept current while the glasses are connected, and only then', async () => {
  const h = harness();
  h.keepGlanceboardCardsCurrent();
  h.state.inUse = ['system-card', CARD, 'none'];
  h.settingsChanged();
  await h.advance(INTERVAL_MS);
  assert.equal(h.requests.length, 0, 'not while the glasses are away');

  h.presence.updateGlassesPresence({ connected: true });
  await h.advance(0);
  assert.equal(h.requests.length, 1);
  await h.advance(INTERVAL_MS);
  assert.equal(h.requests.length, 2);
  // Any other setting changing leaves it held once.
  h.settingsChanged();
  await h.advance(INTERVAL_MS);
  assert.equal(h.requests.length, 3);

  h.presence.updateGlassesPresence({ connected: false });
  await h.advance(3 * INTERVAL_MS);
  assert.equal(h.requests.length, 3);
  h.presence.updateGlassesPresence({ connected: true });
  await h.advance(0);
  assert.equal(h.requests.length, 4);

  // Off the board (or the Glanceboard disabled): let go.
  h.state.inUse = ['system-card'];
  h.settingsChanged();
  await h.advance(3 * INTERVAL_MS);
  assert.equal(h.requests.length, 4);
});
