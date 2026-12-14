const test = require('node:test');
const assert = require('node:assert/strict');
const { loader } = require('./helpers/load-typescript.cjs');

const face = {
  lineHeight: 27,
  measureLine: text => text.length * 10,
  wrap: text => text.split('\n'),
  drawText() {},
  drawTextWrapped() {},
};

function fixture({ network = true } = {}) {
  const transports = [];
  const evaluations = [];
  class NativeHttp {
    constructor(origins) {
      this.origins = origins;
      this.calls = [];
      this.pending = [];
      this.closed = false;
      transports.push(this);
    }
    request(options, requestId) {
      this.calls.push(['request', options, requestId]);
      return new Promise((resolve, reject) => this.pending.push({ resolve, reject, requestId }));
    }
    read(requestId, offset, maxBytes) {
      this.calls.push(['read', requestId, offset, maxBytes]);
      return Promise.resolve({ data: '', done: true });
    }
    cancel(requestId) {
      this.calls.push(['cancel', requestId]);
      const pending = this.pending.find(item => item.requestId === requestId);
      pending?.reject(new Error('Native HTTP request cancelled.'));
    }
    close() {
      this.closed = true;
      this.calls.push(['close']);
      for (const pending of this.pending.splice(0)) pending.reject(new Error('The app session is closed.'));
    }
  }
  const load = loader({ global: { isAndroid: true, isIOS: false }, URL, Promise, setTimeout, clearTimeout }, {
    '@nativescript/core': { ApplicationSettings: { getString: (_k, d) => d, setString() {} } },
    'upng-js': require('upng-js'),
    '../../graphics/evenhub-font': { EvenHubFont: { get: () => face } },
    './fonts': { containerFace: () => face, availableFontFamilies: () => [], measureContainerText: () => ({ width: 0, lineHeight: 27 }) },
    '../../ui/dashboard-settings': {}, '../../ui/sound-effects': {}, './api-key-dialog': {},
    './mic-router': { evenHubMicRouter: {} }, './imu-router': { evenHubImuRouter: {} },
    './compass-router': { evenHubCompassRouter: {} }, '../../assistant/tool-registry': {},
    '../../native/location': {}, '../../native/location-tracker': {}, '../../native/location-permissions': {},
    '../../native/image-rgba': { decodeImageRgba: () => null },
    './native-http': {
      EvenHubNativeHttp: NativeHttp,
      NATIVE_HTTP_DEFAULT_CHUNK_BYTES: 262144,
      NATIVE_HTTP_MAX_CHUNK_BYTES: 1048576,
      nativeHttpOptions: value => value,
      nativeHttpRequestId: value => String(value),
      boundedNativeHttpInteger: (value, fallback) => value ?? fallback,
    },
  });
  const { EvenHubSession } = load('app/apps/evenhub/session.ts');
  const manifest = {
    name: 'Native HTTP probe', packageId: 'test.native',
    permissions: network ? [{ name: 'network', whitelist: ['https://books.example'] }] : [],
    networkWhitelist: network ? ['https://books.example'] : [],
  };
  const session = new EvenHubSession(manifest, '/test/dist', () => {}, '');
  session.attachWebView({ evaluateJs: script => evaluations.push(script), destroy() {} });
  return { session, transports, evaluations };
}

const flush = async () => {
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
};

function request(h, requestId, callId = 1) {
  h.session.handleBridgeCall('faceclawExt', JSON.stringify([
    'nativeHttpRequest', { requestId, url: 'https://books.example/opds' },
  ]), callId);
}

test('native HTTP requires the manifest network permission before constructing a transport', async () => {
  const h = fixture({ network: false });
  request(h, 'denied');
  await flush();
  assert.equal(h.transports.length, 0);
  assert.equal(h.evaluations.length, 1);
  assert.match(h.evaluations[0], /nativeHttpRequest requires the manifest's network permission/);
});

test('caller IDs cancel in-flight work and forward the declared network whitelist', async () => {
  const h = fixture();
  h.session.webViewStarted();
  request(h, 'reader-early');
  assert.equal(h.transports.length, 1);
  assert.deepEqual(h.transports[0].origins, ['https://books.example']);
  assert.equal(h.transports[0].calls[0][2], 'reader-early');
  h.session.handleBridgeCall('faceclawExt', JSON.stringify(['nativeHttpCancel', 'reader-early']), 2);
  await flush();
  assert.ok(h.transports[0].calls.some(call => call[0] === 'cancel' && call[1] === 'reader-early'));
  assert.ok(h.evaluations.some(script => /Native HTTP request cancelled/.test(script)));
});

test('navigation closes native responses and cannot deliver an old page result into a replacement page', async () => {
  const h = fixture();
  h.session.webViewStarted();
  request(h, 'old-request', 1);
  const oldTransport = h.transports[0];
  const oldPending = oldTransport.pending[0];
  h.session.webViewStarted();
  assert.equal(oldTransport.closed, true);
  oldPending.resolve({ requestId: 'old-request', status: 200, url: 'https://books.example/old', headers: [] });
  await flush();
  assert.equal(h.evaluations.length, 0, 'the replaced page must not receive its old RPC result');

  request(h, 'new-request', 1);
  const newTransport = h.transports[1];
  assert.notEqual(newTransport, oldTransport);
  newTransport.pending[0].resolve({ requestId: 'new-request', status: 200, url: 'https://books.example/new', headers: [] });
  await flush();
  assert.equal(h.evaluations.length, 1);
  assert.match(h.evaluations[0], /new-request/);
  assert.doesNotMatch(h.evaluations[0], /old-request/);
  h.session.close();
  assert.equal(newTransport.closed, true);
});
