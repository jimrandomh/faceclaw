// The EvenHub store after a failed load, and its app page while an app opens.
const test = require('node:test');
const assert = require('node:assert/strict');
const { shellEnv } = require('./helpers/shell-env.cjs');
const { bordered } = require('./helpers/viewport.cjs');

const app = { id: 1, packageId: 'com.example.app', name: 'Example', version: '1.0.0', creatorName: 'Alex', tagline: 'An example.', description: '',
  categories: [], installCount: 3, likeCount: 2, firstPublishedAt: '', iconPath: '', changelog: '', fileSize: 0 };
const page = { apps: [app], total: 1, page: 1, pageSize: 20 };
const settle = () => new Promise((resolve) => setImmediate(resolve));

function store() {
  const server = { fails: true, requests: 0 };
  const listApps = async () => {
    server.requests++;
    if (server.fails) throw new Error('The network connection was lost.');
    return page;
  };
  const installed = { packageId: app.packageId, name: app.name, version: app.version };
  const env = shellEnv({ native: {
    'apps/evenhub/even-api': { evenHubApi: { listApps, listNewApps: listApps, searchApps: listApps, getStoreAppDetail: async () => null },
      EvenHubAuthenticationError: class extends Error {}, isEvenHubStoreConfigured: () => true },
    'apps/evenhub/glasses-compat': { isEvenHubStoreAvailable: () => true },
    'apps/evenhub/installed-apps': { getInstalledEvenHubApps: () => [], getInstalledEvenHubApp: () => installed,
      installedEvenHubAppId: (id) => `evenhub:${id}`, uninstallEvenHubPackage: () => true, setInstalledEvenHubIcon() {} },
    'apps/evenhub/updates': { checkForEvenHubUpdates: async () => [], describeUpdate: () => ({ updateAvailable: false, packageMissing: false }) },
  } });
  const { GrayImage } = env.load('graphics/image');
  const ctx = { actions: { requestRender() {}, endTextSettingEdit() {}, startTextSettingsEdit() {} },
    stack: { getBaseSize: () => bordered(576, 288), isFocused: () => true, clearToBase() {}, push() {}, pop() {} } };
  const paint = (layer) => {
    const texts = [];
    const drawText = GrayImage.prototype.drawText;
    GrayImage.prototype.drawText = function (font, x, y, text, value) { texts.push(text); return drawText.call(this, font, x, y, text, value); };
    try { layer.paint(ctx); } finally { GrayImage.prototype.drawText = drawText; }
    return texts.join('\n');
  };
  const send = async (layer, type) => { await layer.handleInput(env.makeInputEvent({ type, source: 'ring' }), ctx); await settle(); };
  return { server, load: env.load, ctx, paint, send };
}

test('a tab that failed to load offers a retry, and a tap loads it', async () => {
  const { server, load, paint, send } = store();
  const { EvenHubStoreLayer } = load('apps/evenhub/store-layer');
  const layer = new EvenHubStoreLayer({ launchApp: async () => {}, appendLog() {} });
  paint(layer);
  await settle();
  const failed = paint(layer);
  assert.match(failed, /network connection was lost/);
  assert.match(failed, /. retry/);
  server.fails = false;
  const before = server.requests;
  await send(layer, 'click');
  assert.equal(server.requests, before + 1);
  const loaded = paint(layer);
  assert.match(loaded, /Example/);
  assert.doesNotMatch(loaded, /retry/);
});

test('the app page says it is launching, not installing, until the app is open', async () => {
  const { load, paint, send } = store();
  const { EvenHubStoreDetailLayer } = load('apps/evenhub/store-detail-layer');
  let opened;
  const layer = new EvenHubStoreDetailLayer(app, { launchApp: () => new Promise((resolve) => { opened = resolve; }), appendLog() {} });
  assert.match(paint(layer), /Launch$/m);
  await send(layer, 'click');
  await settle();
  const busy = paint(layer);
  assert.match(busy, /Launching\.\.\./);
  assert.doesNotMatch(busy, /Installing/);
  opened();
  await settle();
  assert.match(paint(layer), /Launch$/m);
});
