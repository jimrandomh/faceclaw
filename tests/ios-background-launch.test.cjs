const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

/**
 * The app as iOS launches it. With UIApplicationSceneManifest in Info.plist, @nativescript/core creates
 * the root view when a scene connects, not at didFinishLaunching (application.ios.js), and
 * applicationState reads Background on every launch until then.
 */
function launchApp({ onboarded = true, addressError = null } = {}) {
  const timers = [], observers = [], connects = [], controllers = [], bluetooth = [], settings = { suppressed: false };
  const application = { applicationState: 'background' };
  let create;
  class IosPreviewController {
    constructor(onFrame, onError, onConnectionState, onKeyboardInputChanged, onEvenHubPhoneUiChanged) {
      Object.assign(this, { onFrame, onError, onConnectionState, onKeyboardInputChanged, onEvenHubPhoneUiChanged });
      controllers.push(this);
    }
    connect(fromBackground) { connects.push(fromBackground); }
  }
  const mocks = {
    '@nativescript/core': { Frame: class { navigate() {} }, Application: { launchEvent: 'launch', on() {}, run: entry => { create = entry.create; },
      ios: { addNotificationObserver: (name, fn) => observers.push({ name, fn }) } } },
    './phone-ui/onboarding-register.ios': {},
    './phone-ui/onboarding-state': { hasCompletedOnboarding: () => onboarded },
    '../phone-ui/onboarding-state': { hasCompletedOnboarding: () => onboarded, isPreviewOnlyMode: () => false },
    './ios-preview-controller': { IosPreviewController },
    './reconnect-policy': { isAutoReconnectSuppressed: () => settings.suppressed },
    './device-addresses': { loadDeviceAddresses: () => ({}) },
    './ios-peripheral-identity': { deviceAddressError: () => addressError },
    '../native/ios-bluetooth': { BLE_STATE_POWERED_ON: 5, iosBluetooth: () => ({ onEvent: fn => bluetooth.push(fn) }) },
  };
  const loaded = new Map();
  function load(file) {
    if (loaded.has(file)) return loaded.get(file);
    const exports = {};
    loaded.set(file, exports);
    const source = ts.transpileModule(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'),
      { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
    vm.runInNewContext(source, { exports, require: id => mocks[id] ?? load(`${path.join(path.dirname(file), id)}.ts`),
      FaceclawConfigPort: { processPendingRequest() {} }, UIApplicationDidFinishLaunchingNotification: 'did-finish-launching',
      UIApplication: { sharedApplication: application }, UIApplicationState: { Background: 'background' },
      setTimeout: fn => timers.push(fn) });
    return exports;
  }
  load('app/bootstrap.ios.ts');
  for (const { name, fn } of observers) if (name === 'did-finish-launching') fn();
  return { application, connects, controllers, bluetooth, settings, create, connection: () => load('app/g2/ios-glasses-connection.ts'),
    runTimers: () => { for (const fn of timers.splice(0)) fn(); } };
}

test('launched in the background without a scene, the app connects without a page', () => {
  const app = launchApp();
  app.runTimers();
  assert.deepEqual(app.connects, [true]);
  assert.equal(app.controllers.length, 1);
});

test('an ordinary launch leaves the connection to the page', () => {
  const app = launchApp();
  assert.deepEqual(app.connects, [], 'every launch starts in the Background state');
  app.application.applicationState = 'inactive'; // The scene connected.
  app.runTimers();
  assert.deepEqual(app.connects, []);
});

test('a background launch dials nothing before onboarding or without glasses', () => {
  for (const options of [{ onboarded: false }, { addressError: 'no glasses' }]) {
    const app = launchApp(options);
    app.runTimers();
    assert.deepEqual(app.connects, []);
    assert.equal(app.controllers.length, 0);
  }
});

test('a page opened later takes over the running controller and what it missed', () => {
  const app = launchApp();
  app.runTimers();
  const [controller] = app.controllers, seen = [];
  controller.onConnectionState('before any page');
  controller.onKeyboardInputChanged('session'); controller.onEvenHubPhoneUiChanged('button');
  const view = name => Object.fromEntries(['onFrame', 'onError', 'onConnectionState', 'onKeyboardInputChanged', 'onEvenHubPhoneUiChanged']
    .map(event => [event, value => seen.push([name, event, value])]));
  assert.equal(app.connection().showGlassesOn(view('first')), controller);
  assert.deepEqual(seen.splice(0), [['first', 'onKeyboardInputChanged', 'session'], ['first', 'onEvenHubPhoneUiChanged', 'button']]);
  // A page that replaces it gets the same controller, and the old one hears nothing more.
  assert.equal(app.connection().showGlassesOn(view('second')), controller);
  seen.length = 0;
  controller.onConnectionState('connected');
  assert.deepEqual(seen, [['second', 'onConnectionState', 'connected']]);
  assert.equal(app.controllers.length, 1);
});

test('Bluetooth coming on dials, unless the user disconnected', () => {
  const app = launchApp();
  app.runTimers();
  assert.equal(app.bluetooth.length, 1);
  const [event] = app.bluetooth;
  event({ kind: 'state', state: 4 }); assert.equal(app.connects.length, 1);
  event({ kind: 'state', state: 5 }); assert.deepEqual(app.connects, [true, true]);
  app.settings.suppressed = true;
  event({ kind: 'state', state: 5 }); assert.equal(app.connects.length, 2);
});
