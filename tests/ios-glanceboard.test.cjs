const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const images = require('../.test-build/app/graphics/image.js');
const events = require('../.test-build/app/g2/events.js');

// The real restart backoff: it has no dependencies, and what is under test constructs it.
const captureRestart = require('./helpers/load-typescript.cjs').loader()('app/native/capture-restart.ts');
function load(file, modules, globals = {}) {
  const context = { exports: {}, require: id => {
    if (id.endsWith('/capture-restart')) return captureRestart;
    if (!(id in modules)) throw new Error(`Unstubbed import: ${id}`);
    return modules[id];
  }, ...globals };
  vm.runInNewContext(ts.transpileModule(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText, context);
  return context.exports;
}
const planes = load('app/graphics/plane.ts', { './image': images });
const timings = load('app/native/frame-timings.ts', {});
const LAUNCHER_GRAY = 75;

let glassesType = 'g2';

function fixture() {
  const relay = { available: true, starts: 0, client: null, message: undefined };
  const observers = new Map(), phoneState = { protectedDataAvailable: true };
  let settingsChanged, remoteHost, wearOptions, controller, bridge = null;
  let now = 1000, nextTask = 0, screenOn = true, shellOptions;
  const agentBridge = [];
  const battery = {};
  const tasks = new Map(), sent = [], previews = [], received = [], errors = [];
  // The keyboard bridge's service, as the controller sees it: what it was told, and the host it was given.
  const keyboard = { host: null, calls: [], setHost(host) { this.host = host; }, linkReady() { this.calls.push('ready'); },
    linkLost(release) { this.calls.push(release ? 'lost+release' : 'lost'); }, retryNow() { this.calls.push('retry'); }, handleUnhandledKey() {} };
  const boardStats = { starts: 0, stops: 0, paints: 0, standby: null, requestRender: null };
  const registered = [], inProcessApps = [];
  const settings = { lock: true, enabled: true, tap: true, tilt: true, duration: 3000, depth: 0 };
  // Settings > Wake gestures, as before it had settings: a double-tap wakes, either hold shows the Glanceboard.
  const wake = { 'double-tap': 'switcher', hold: 'glanceboard', 'short-then-long': 'glanceboard' };
  const clock = { Date: class extends Date { static now() { return now; } },
    setTimeout: (fn, ms) => { tasks.set(++nextTask, { fn, at: now + ms }); return nextTask; },
    clearTimeout: id => tasks.delete(id), setInterval: () => ++nextTask, clearInterval() {} };
  const { GlanceHost } = load('app/g2/glance-host.ts', {
    '../graphics/image': images, '../graphics/plane': planes,
    '../graphics/glyph-wire': { prepareFrameDraws: () => null }, '../native/frame-timings': timings,
    '../ui/shell/geometry': { minWindowTop: () => 48, screenWidth: () => 640, screenHeight: () => 480 },
    '../util/render-freshness': { beginRenderPass() {}, endRenderPass: () => false },
    './glance-state': require('../.test-build/app/g2/glance-state.js'),
    './wake-gestures': require('../.test-build/app/g2/wake-gestures.js'),
  }, clock);
  const launcherPixels = new Uint8Array(640 * 480).fill(LAUNCHER_GRAY), fullRect = { x: 0, y: 0, width: 640, height: 480 };
  const window = { windowId: 'launcher', surfaceId: 'launcher', appId: 'launcher', title: 'Apps',
    // The launcher repaints into whichever display target the controller has after a switch.
    requestRender() { void controller?.displayReady.then(() => controller.display?.submitSurfaceFrame('launcher', launcherPixels, fullRect, 'launcher')); }, setScreenOn() {} };
  const shell = {
    configure: options => { shellOptions = options; }, registerWindow: window => registered.push(window), focusWindow() {},
    wake: () => { screenOn = true; shellOptions.onScreenStateChanged(true); },
    sleep: () => { screenOn = false; shellOptions.onScreenStateChanged(false); },
    isScreenOn: () => screenOn, getWindows: () => [window], foregroundWindow: () => window,
    // Only the launcher is open, which counts as no app.
    getForegroundApp: () => null, getBatteryLevels: () => battery,
    setBatteryLevels: levels => Object.assign(battery, levels), underlayDim: () => 1, getFocus: () => 'app', hasOverlay: () => false,
    describeInputTarget: () => 'test app',
    paintScene: () => new Uint8Array([0, 0]), paintSurface: () => [{ image: new images.GrayImage(640, 480, 0), x: 0, y: 0 }],
    receiveInput: async input => {
      received.push(input);
      if (input.type === 'display-wake' || !screenOn && input.type === 'double-click') shell.wake();
      return { shell: true, window: false };
    },
  };
  // Both display targets share a minimal compositor (z-ordered opaque and
  // color-keyed surfaces, visibility, blanking) so the pixel assertions below
  // exercise layering, blanking and lock surfaces.
  class Display {
    surfaces = new Map(); blanked = false; depths = [];
    async configureCompositorScreen() {}
    async configureSurface(id, options) {
      const previous = this.surfaces.get(id);
      const pixels = previous?.width === options.width && previous.height === options.height
        ? previous.pixels : new Uint8Array(options.width * options.height);
      this.surfaces.set(id, { ...options, pixels, visible: previous?.visible ?? true });
    }
    async removeSurface(id) { this.surfaces.delete(id); this.changed(); }
    async setSurfaceVisible(id, visible) { const surface = this.surfaces.get(id); if (surface) surface.visible = visible; this.changed(); }
    async setSurfaceDepth(id, depth) { this.depths.push([id, depth]); }
    async setUnderlayDim() { this.changed(); }
    async setScreenBlanked(blanked) { this.blanked = blanked; this.changed(); }
    async submitSurfaceFrame(id, pixels, rect) {
      const surface = this.surfaces.get(id);
      if (!surface) throw new Error(`Unknown surface: ${id}`);
      for (let y = 0; y < rect.height; y++) {
        surface.pixels.set(pixels.subarray(y * rect.width, (y + 1) * rect.width), (rect.y + y) * surface.width + rect.x);
      }
      this.changed();
    }
    async submitShellScene() { this.changed(); }
    isSurfaceCurrent() { return false; }
    getCompositePreview() {
      const output = new Uint8Array(640 * 480);
      if (this.blanked) return output;
      for (const s of [...this.surfaces.values()].filter(s => s.visible).sort((a, b) => a.zOrder - b.zOrder)) {
        for (let y = 0; y < s.height; y++) for (let x = 0; x < s.width; x++) {
          const value = s.pixels[y * s.width + x];
          if (s.transparency !== 'color-key' || value) output[(s.y + y) * 640 + s.x + x] = value;
        }
      }
      return output;
    }
    changed() {}
  }
  class PreviewDisplayTarget extends Display {
    activate(fn) { this.onFrame = fn; } release() { this.onFrame = null; }
    changed() { this.onFrame?.(); }
    waitForFrameFinished() { return Promise.resolve('composited'); }
  }
  const noop = () => () => {};
  class FaceclawCommunicatorBridge extends Display {
    phase = 'disconnected'; listeners = {}; preloads = 0;
    async preloadSurface() { this.preloads++; }
    constructor(addresses) { super(); bridge = this; this.addresses = addresses; }
    on(kind, fn) { this.listeners[kind] = fn; return () => { if (this.listeners[kind] === fn) delete this.listeners[kind]; }; }
    onStateChange(fn) { return this.on('state', fn); } onRingEvent(fn) { return this.on('ring', fn); }
    onWearState(fn) { return this.on('wear', fn); } onBatteryState(fn) { return this.on('battery', fn); } onCaseState(fn) { return this.on('case', fn); } onFirmwareInfo(fn) { return this.on('firmware', fn); }
    onFrameMetrics() { return noop(); } onPreviewAnimationFrame() { return noop(); } addCompassListener() { return noop(); } onAncsRelayFrame() { return noop(); }
    onAncsAuthorization() { return noop(); } setRequiresAncs() {} ancsRelayAvailable() { return relay.available; } rightWriteLimit() { return 20; } onPhoneLockSignal() {}
    async writeRawToRight() {} async configureBrightness() {} async setBrightness() {} async enableWearDetectionAndRequestState() {} async playBuzzerSequence() {} async close() {}
    emitState(phase, status = phase) { if (phase === 'connected' || phase === 'disconnected') this.phase = phase; this.listeners.state?.({ phase, status }); }
    emitRing(input) { this.listeners.ring?.(input); }
    emitWear(wearing) { this.listeners.wear?.(wearing); }
    emitBattery(state) { this.listeners.battery?.(state); }
    emitCase(state) { this.listeners.case?.(state); }
    async start() { this.emitState('connected', 'Connected.'); }
    async disconnect() { this.emitState('disconnected', 'Disconnected.'); }
    waitForFrameFinished() { return Promise.resolve('sent'); }
    changed() { if (this.phase === 'connected') sent.push(this.getCompositePreview()); }
  }
  const provider = {
    isEnabled: () => settings.enabled, showOnTap: () => settings.tap, showOnHeadTilt: () => settings.tilt,
    tapTimeoutMs: () => settings.duration, tiltTimeoutMs: () => null, depth: () => settings.depth,
    createBoard: requestRender => ({
      start: (standby = false) => { boardStats.starts++; boardStats.standby = standby; boardStats.requestRender = requestRender; },
      setStandby: standby => { boardStats.standby = standby; }, stop: () => boardStats.stops++,
      paint: () => { boardStats.paints++; return new images.GrayImage(100, 80, 200); } }),
  };
  const inputMonitor = load("app/ui/input-monitor.ts", {});
  const modules = {
    "../ui/input-monitor": inputMonitor,
    '../remote/service': { startRemoteInput(host) { remoteHost = host; } },
    '../assistant/system-tools': { registerSystemTools() {} },
    '../assistant/window-tools': { registerWindowTools() {} },
    '../assistant/navigate-tools': { registerNavigateTools() {} },
    '../assistant/roam-tools': { registerRoamTools() {} },
    '../assistant/bridge-sync': { syncAssistantBridge: () => agentBridge.push('sync'), stopAssistantBridge: () => agentBridge.push('stop') },
    "../native/ios-navigation-sensors": {},
    '../native/notification-icons.ios': { bindIosNotifications() {}, iosNotificationsChanged() {}, onIosNotificationPopup: () => () => {}, readActiveNotifications: () => [] },
    '../native/notification-sources': { shouldShowNotificationOnGlasses: () => true },
    "../native/compass.ios": { bindCompassSession() {}, receiveCompassEvent() {} },
    '../native/bandwidth-benchmark.ios': { bindBandwidthBenchmarkSession() {} },
    '@nativescript/core': { File: { fromPath: () => ({ writeTextSync() {} }) },
      knownFolders: { documents: () => ({ path: '/tmp' }) }, path },
    '../native/ios-voice-input': { iosVoiceInput: { handleSessionEnded() {}, stopPhoneCapture() {}, setRawSession() {}, recordTo() {}, onSpeechEnd: () => () => {} } },
    '../native/cloud-stt-provider': { transcriptionKey: voice => voice.provider },
    '../ui/shell/voice-activity': { voiceActivity: { setActive() {}, isActive: () => false, subscribe: () => () => {} } },
    '../native/faceclaw-communicator.ios': { FaceclawCommunicatorBridge, resolveIosPeripherals: async addresses => addresses },
    '../native/preview-display.ios': { PreviewDisplayTarget },
    '../g1/firmware/g1v0-image': { G1V0_IMAGE: { version: '0.5.65' } },
    './ancs-client': { AncsClient: class { state = 'disconnected'; constructor() { relay.client = this; }
      start() { this.state = 'starting'; relay.starts++; } stop(message) { this.state = 'disconnected'; relay.message = message; }
      stopCommand() { return new Uint8Array(); } receive() { return false; } } },
    '../native/nightscout-bridge': { nightscoutBridge: { async start() {}, async stop() {} } },
    '../native/weather': { weatherBridge: { setSessionActive() {} } },
    './glance-host': { GlanceHost }, './events': events,
    '../ui/wake-gesture-settings': { wakeGestureDestination: gesture => wake[gesture] },
    // Whole-panel mirror: the pixel assertions below index the full 640x480 preview.
    './phone-preview-crop': { phonePreviewCrop: () => null, mirrorToPanelFraction: (_crop, nx, ny) => ({ nx, ny }) },
    './lock-screen': { LOCK_SCREEN_SURFACE_ID: 'lock-screen', createLockScreenImage: () => new images.GrayImage(640, 480, 123) },
    './glasses-presence': load('app/g2/glasses-presence.ts', {}),
    './glasses-display-state': require('../.test-build/app/g2/glasses-display-state.js'),
    './device-addresses': { loadDeviceAddresses: () => ({ right: 'AA', left: 'BB', ring: '' }) }, './ios-peripheral-identity': { deviceAddressError: () => null },
    './wear-remote': { WearRemote: class { constructor(options) { wearOptions = options; } schedulePublish() {} } },
    './firmware-compat': load('app/g2/firmware-compat.ts', {}), './reconnect-policy': load('app/g2/reconnect-policy.ts', {}),
    './ring-connection': { directRingRole: () => 'phone', noteRingSessionMode() {}, handRingBackToGlassesIfNeeded: () => false },
    './keyboard/service': { keyboardService: keyboard },
    '../apps/launcher': { launcherEntries: () => [] },
    '../apps/evenhub/installed-apps': {}, '../apps/evenhub/manager': { onPhoneShownChanged: () => () => {}, phoneUiButton: () => null },
    '../apps/evenhub/updates': {}, '../apps/evenhub': {},
    '../apps/launcher/launcher-app': { createLauncherWindow: () => window, LAUNCHER_SURFACE_ID: 'launcher' },
    '../apps/notifications/notifications-app': { NOTIFICATIONS_SURFACE_ID: 'window:notifications', NOTIFICATIONS_WINDOW_ID: 'notifications',
      createNotificationsAppWindow: options => {
        const app = { options, window: { windowId: 'notifications', surfaceId: 'window:notifications', appId: 'notifications', heightMode: 'min' } };
        inProcessApps.push(app);
        return app;
      } },
    '../apps/all-apps': { ALL_APPS: [{ appId: 'glanceboard', glanceboard: provider }] },
    '../apps/onboarding/onboarding-progress': { claimGlassesOnboardingAutoLaunch: () => false },
    '../ui/shell/worker-window': {}, '../ui/shell/in-process-window': {},
    '../ui/dashboard-settings': { glassesTypeSetting: { get: () => glassesType }, glassesModelName: () => glassesType.toUpperCase(), brightnessSetting: { get: () => 'auto' }, brightnessSettingToLevel: () => null, getBrightnessPreferences: () => ({ auto: true, level: 50, minimum: 2, maximum: 100, curve: '0:0,1000:100', fadeMs: 280 }), lockScreenEnabledSetting: { get: () => settings.lock }, ringConnectionModeSetting: { get: () => 'glasses' }, effectiveRingConnectionMode: () => glassesType === 'g2' ? 'glasses' : 'direct', onAnySettingChanged: fn => { settingsChanged = fn; return () => {}; }, previewColorSetting: { get: () => 'white' }, saveRecordingSetting: { get: () => false } },
    '../native/phone-battery': { readPhoneBatteryState: () => ({ battery: 80, charging: false }) },
    '../apps/ios-availability': { iosAppUnavailableReason: () => null },
    '../graphics/glyph-wire': { prepareFrameDraws: () => null },
    '../graphics/plane': planes, '../graphics/image': images,
    '../ui/gestures': { makeInputEvent: event => event }, '../ui/layers': { noopLayerActions: {} },
    '../apps/files/text-viewer': {},
    '../ui/shell/shell': { shell, rawInputEventToInputEvent: event => ({
      ringInput: event.ringInput, timestampMs: now,
      ...(event.kind === 'display-wake' && event.eventType === 3 ? { doubleTap: true } : {}),
      type: event.kind === 'display-wake' ? 'display-wake'
        : ({ 0: 'click', 1: 'scroll-up', 2: 'scroll-down', 3: 'double-click', 9: 'long-press',
          10: 'long-press-release', 11: 'short-then-long-press' })[event.eventType] ?? 'unknown', source: 'ring',
    }) },
    '../ui/shell/geometry': {
      appViewportRect: () => ({ x: 0, y: 0, width: 640, height: 480 }),
      windowEdges: () => ({ top: 'offscreen', right: 'offscreen', bottom: 'offscreen', left: 'offscreen' }),
    },
  };
  modules['../util/minute-timer'] = load('app/util/minute-timer.ts', {}, clock);
  const { IosPreviewController } = load('app/g2/ios-preview-controller.ts', modules, {
    ...clock, console: { log() {}, warn() {}, error: text => errors.push(text) },
    UIDevice: { currentDevice: {} }, UIApplication: { sharedApplication: phoneState },
    UIApplicationProtectedDataWillBecomeUnavailable: 'lock', UIApplicationProtectedDataDidBecomeAvailable: 'unlock',
    UIDeviceBatteryLevelDidChangeNotification: 'level', UIDeviceBatteryStateDidChangeNotification: 'state',
    NSNotificationCenter: { defaultCenter: { addObserverForNameObjectQueueUsingBlock(name, _object, _queue, fn) { observers.set(name, fn); return name; }, removeObserver(name) { observers.delete(name); } } },
    NSOperationQueue: { mainQueue: {} },
  });
  controller = new IosPreviewController((pixels, pad) => previews.push({ pixels, pad: { ...pad } }), message => errors.push(message));
  window.requestRender();
  controller.resume();
  async function drain() { await controller.inputQueue; await controller.glance.queue; }
  async function advance(ms) {
    now += ms;
    for (const [id, task] of [...tasks]) if (task.at <= now && tasks.delete(id)) task.fn();
    await drain();
  }
  async function render() { await drain(); await advance(33); await drain(); assert.deepEqual(errors, []); }
  async function hardware(type, source = 2, ringTick) {
    const input = { kind: type === 12 || type === DISPLAY_WAKE_DOUBLE_TAP ? 'display-wake' : 'sys-event', containerName: '',
      eventType: type === DISPLAY_WAKE_DOUBLE_TAP ? 3 : type, eventSource: source,
      systemExitReasonCode: 0, frameId: 0 };
    if (ringTick !== undefined) input.ringInput = { type: type === 3 ? 2 : 1, tick: ringTick, aux: 0, speed: 0 };
    bridge.emitRing(input);
    await render();
  }
  async function phone(type, origin = 'ring') { controller.gesture(type, origin); await render(); }
  async function connect() { await controller.connect(); await render(); }
  return { relay, controller, shell, battery, remoteHost, keyboard, keyboardChanged: session => shellOptions.onKeyboardInputChanged(session), settings, wake, phoneState, observers,
    watch: async kind => { await wearOptions.injectInput(kind); await render(); },
    get shellOptions() { return shellOptions; }, registered, inProcessApps, agentBridge,
    get bridge() { return bridge; }, connect, wear: wearing => bridge.emitWear(wearing), settingsChanged: () => settingsChanged(), sent, previews, received, boardStats, hardware, phone, advance, render };
}
test('the session is told which glasses it drives, as a G2 session gets nowhere on a G1', async () => {
  for (const type of ['g1', 'g2']) {
    glassesType = type;
    const f = fixture();
    await f.connect();
    assert.equal(f.bridge.addresses.glassesType, type);
    assert.ok('right' in f.bridge.addresses && 'left' in f.bridge.addresses, 'the arms still come with it');
  }
  glassesType = 'g2';
});

test('a link that comes back asks for the notification relay again; a G1 without one is told to update', async () => {
  const f = fixture();
  await f.connect();
  const firmware = { leftVersion: 'g1v0 0.5.65', rightVersion: 'g1v0 0.5.65', extension: 'Faceclaw/45' };
  f.bridge.listeners.firmware(firmware);
  assert.equal(f.relay.starts, 1);
  // Connected and running: nothing to do.
  f.bridge.emitState('connected');
  assert.equal(f.relay.starts, 1);
  // The firmware's relay ended with the link, so the client must not go on thinking it's ready.
  f.bridge.emitState('retrying', 'Reconnecting');
  assert.equal(f.relay.client.state, 'disconnected');
  f.bridge.emitState('connected');
  assert.equal(f.relay.starts, 2);
  f.bridge.emitState('retrying', 'Reconnecting');
  f.relay.available = false;
  f.bridge.emitState('connected');
  assert.equal(f.relay.starts, 2);
  assert.match(f.relay.message, /firmware 0\.5\.65/);
});
const assertBlank = pixels => assert.ok(pixels.every(p => p === 0));
/** For fixture().hardware: a display-wake carrying the double-click event type (a physical double tap on a dark display). */
const DISPLAY_WAKE_DOUBLE_TAP = 'display-wake-double-tap';
const assertBoard = pixels => {
  assert.equal(pixels[48 * 640 + 270], 200);
  assert.equal(pixels[0], 0, 'opaque Glanceboard hides the retained app and shell');
};

test('phone preview gestures use Glanceboard; losing runtime cleans up holds and timers', async () => {
  const f = fixture(); f.shell.sleep();
  await f.phone('tap', 'mirror'); assertBoard(f.previews.at(-1).pixels);
  await f.phone('double-tap', 'mirror'); assert.equal(f.shell.isScreenOn(), true);
  f.shell.sleep(); await f.phone('long-press', 'ring');
  await f.phone('long-press-release', 'ring'); assertBlank(f.previews.at(-1).pixels);
  await f.phone('short-then-long-press', 'ring'); assert.equal(f.controller.glance.isVisible(), true);
  f.controller.pause(); await f.render(); assert.equal(f.controller.glance.isVisible(), false);
  assert.equal(f.boardStats.starts, f.boardStats.stops);
  f.controller.resume(); await f.render(); assertBlank(f.previews.at(-1).pixels);
  assert.deepEqual([f.boardStats.starts, f.boardStats.standby], [f.boardStats.stops + 1, true], 'still asleep, so a board is ready');
});

test('wake gestures show the Glanceboard only when set to it, and dismiss it on their way elsewhere', async () => {
  const f = fixture(); f.shell.sleep();
  // A hold set to something else is the shell's: no board, and its release is not a board event either.
  f.wake.hold = 'voice'; f.received.length = 0;
  await f.phone('long-press', 'ring');
  assert.equal(f.controller.glance.isVisible(), false);
  assert.deepEqual(f.received.map(input => input.type), ['long-press']);
  // With the board up (from a tap), that hold dismisses it and still reaches the shell.
  await f.phone('tap', 'mirror'); assert.equal(f.controller.glance.isVisible(), true);
  f.received.length = 0;
  await f.phone('long-press', 'ring');
  assert.equal(f.controller.glance.isVisible(), false);
  assert.deepEqual(f.received.map(input => input.type), ['long-press']);
  // A double-tap set to the board shows it for the tap duration, and the next one puts it away, the shell asleep throughout.
  f.wake['double-tap'] = 'glanceboard'; f.received.length = 0;
  await f.phone('double-tap', 'ring'); assertBoard(f.previews.at(-1).pixels);
  await f.phone('double-tap', 'ring'); assertBlank(f.previews.at(-1).pixels);
  await f.phone('double-tap', 'ring'); assertBoard(f.previews.at(-1).pixels);
  await f.advance(f.settings.duration); await f.render(); assertBlank(f.previews.at(-1).pixels);
  assert.deepEqual(f.received, []);
  assert.equal(f.shell.isScreenOn(), false);
  // The watch's short-then-long is no longer dropped while the display is off.
  await f.watch('short-then-long-press');
  assert.equal(f.controller.glance.isVisible(), true);
});

test('a double tap that the glasses report as a display wake is the Double-tap wake gesture', async () => {
  const f = fixture(); await f.connect();
  f.shell.sleep(); await f.render();
  f.wake['double-tap'] = 'glanceboard';
  await f.hardware(DISPLAY_WAKE_DOUBLE_TAP, 0);
  assert.equal(f.controller.glance.isVisible(), true);
  assert.equal(f.shell.isScreenOn(), false);
  // Set to the regular UI, it reaches the shell, which wakes.
  f.wake['double-tap'] = 'last-app';
  await f.hardware(DISPLAY_WAKE_DOUBLE_TAP, 0);
  assert.equal(f.controller.glance.isVisible(), false);
  assert.equal(f.shell.isScreenOn(), true);
});

test('the watch pad names what the next gesture lands on, and reads "Display off" while the display sleeps', async () => {
  const f = fixture(), pad = () => f.previews.at(-1).pad;
  // No glasses: the headless preview's screen stands in for them.
  await f.render();
  assert.deepEqual(pad(), { label: 'Launcher', asleep: false, detail: '' });
  f.shell.getForegroundApp = () => ({ appId: 'music', title: 'Music' }); await f.phone('tap', 'watch');
  assert.deepEqual(pad(), { label: 'Music', asleep: false, detail: '' });
  // Asleep, the foreground window is not what a gesture reaches: the pad says so, with the wake hint.
  f.shell.sleep(); await f.render();
  assert.deepEqual(pad(), { label: 'Display off', asleep: true, detail: '' });
  // The Glanceboard shows over a sleeping shell, as on Android.
  await f.phone('tap', 'mirror'); assertBoard(f.previews.at(-1).pixels);
  assert.equal(pad().label, 'Display off');
  await f.phone('double-tap', 'watch');
  assert.deepEqual(pad(), { label: 'Music', asleep: false, detail: '' });

  await f.connect();
  assert.equal(pad().label, 'Music');
  f.shell.sleep(); await f.render();
  assert.deepEqual(pad(), { label: 'Display off', asleep: true, detail: '' });
  // A dropped link outranks the screen state: nothing reaches the glasses.
  f.bridge.emitState('retrying', 'Reconnecting'); await f.render();
  await f.render(); // The mirror may still have been showing the frame before.
  assert.deepEqual(pad(), { label: 'Glasses disconnected', asleep: false, detail: '' });
});

test('while the screen is off the board is kept ready, painted and uploaded, and a head tilt only reveals it', async () => {
  const f = fixture(); await f.connect();
  assert.equal(f.boardStats.starts, 0, 'nothing is kept while the regular UI shows');
  f.shell.sleep(); await f.render();
  assert.deepEqual([f.boardStats.starts, f.boardStats.standby, f.bridge.preloads], [1, true, 1]);
  assertBlank(f.sent.at(-1));

  await f.hardware(12); assertBoard(f.sent.at(-1));
  assert.deepEqual([f.boardStats.starts, f.boardStats.standby], [1, false], 'the same board shows, with nothing to start');
  await f.hardware(15); assertBlank(f.sent.at(-1));
  assert.deepEqual([f.boardStats.stops, f.boardStats.standby], [0, true], 'it goes back to being ready');

  // Whatever changes in the dark is gathered: one repaint soon, then one per ten seconds.
  const paints = f.boardStats.paints;
  for (let i = 0; i < 60; i++) { f.boardStats.requestRender(); await f.advance(500); }
  assert.ok(f.boardStats.paints - paints >= 3 && f.boardStats.paints - paints <= 5, `${f.boardStats.paints - paints} repaints in 30 s`);
  assertBlank(f.sent.at(-1));

  await f.hardware(3); assert.equal(f.shell.isScreenOn(), true);
  assert.equal(f.boardStats.stops, 1, 'the regular UI woke, so the board stops');
  const after = f.boardStats.paints;
  await f.advance(60_000); assert.equal(f.boardStats.paints, after);
});

test('a board is not kept ready while the glasses are locked or the Glanceboard is off', async () => {
  const f = fixture(); await f.connect(); f.shell.sleep(); await f.render();
  f.wear(false); f.observers.get('lock')(); await f.render();
  assert.equal(f.boardStats.starts, f.boardStats.stops, 'locked');
  f.observers.get('unlock')(); await f.render();
  if (f.shell.isScreenOn()) { f.shell.sleep(); await f.render(); }
  assert.equal(f.boardStats.starts, f.boardStats.stops + 1, 'ready again once unlocked');
  f.settings.enabled = false; f.settingsChanged(); await f.render();
  assert.equal(f.boardStats.starts, f.boardStats.stops, 'turned off');
});

test('waking before the board got ready leaves none running', async () => {
  const f = fixture(); await f.connect();
  f.shell.sleep(); f.shell.wake(); await f.render();
  assert.equal(f.boardStats.starts, f.boardStats.stops);
});

test('the agent bridge follows the runtime: synced as it starts and on each settings change, dropped when it stops', async () => {
  const f = fixture(); await f.render();
  assert.deepEqual(f.agentBridge, ['sync'], 'the runtime started with the page in the foreground');
  f.settingsChanged();
  assert.deepEqual(f.agentBridge, ['sync', 'sync'], 'bridge-sync itself ignores changes to unrelated settings');
  f.controller.pause(); await f.render();
  assert.deepEqual(f.agentBridge, ['sync', 'sync', 'stop'], 'no glasses and no page: iOS will suspend the app');
  f.controller.resume(); await f.render();
  assert.equal(f.agentBridge.at(-1), 'sync');
  await f.connect(); f.agentBridge.length = 0;
  f.controller.pause(); await f.render();
  assert.deepEqual(f.agentBridge, [], 'a glasses session keeps the runtime, and the bridge, up in the background');
});

test('keyboard sessions cannot deliver text after the glasses lock or phone leaves the foreground', () => {
  const f = fixture();
  let editor;
  f.controller.onKeyboardInputChanged = session => { editor = session; };
  const calls = [];
  f.keyboardChanged({ targets: [{ id: 'app', label: 'Type into App' }],
    setText: text => calls.push(['text', text]), send: () => calls.push(['send']),
    sendTo: id => calls.push(['target', id]), discard: () => calls.push(['discard']) });
  editor.setText('hello'); editor.sendTo('app');
  assert.deepEqual(calls, [['text', 'hello'], ['target', 'app']]);
  f.controller.glassesLocked = true;
  editor.setText('locked'); editor.send(); editor.sendTo('app');
  assert.equal(calls.length, 2);
  f.controller.glassesLocked = false; f.controller.pause();
  editor.setText('background'); editor.sendTo('app');
  assert.equal(calls.length, 2);
  editor.discard(); assert.deepEqual(calls.at(-1), ['discard']);
});


test('ring battery reported through the glasses reaches the shell while connected', async () => {
  const f = fixture();
  await f.connect();
  f.bridge.emitBattery({ battery: 70, chargingStatus: 0, ringBattery: 55, ringChargingStatus: 1 });
  assert.deepEqual([f.battery.headset, f.battery.ring, f.battery.ringCharging], [70, 55, true]);
  // An unavailable ring reading clears the indicator; the headset keeps its last level.
  f.bridge.emitBattery({ battery: -1, chargingStatus: 0, ringBattery: -1, ringChargingStatus: -1 });
  assert.deepEqual([f.battery.headset, f.battery.ring, f.battery.ringCharging], [70, null, null]);
  f.bridge.emitBattery({ battery: 70, chargingStatus: 0, ringBattery: 40, ringChargingStatus: 0 });
  assert.deepEqual([f.battery.ring, f.battery.ringCharging], [40, false]);
  await f.controller.disconnect(); await f.render();
  assert.deepEqual([f.battery.ring, f.battery.ringCharging], [null, null]);
});

test('the charging case reading reaches the shell and keeps its level once the glasses leave the case', async () => {
  const f = fixture();
  await f.connect();
  f.bridge.emitCase({ battery: 64, charging: true, docked: true });
  assert.deepEqual([f.battery.case, f.battery.caseCharging], [64, true]);
  // Out of the case there is no level, and whether the case is on USB is unknown.
  f.bridge.emitCase({ battery: null, charging: false, docked: false });
  assert.deepEqual([f.battery.case, f.battery.caseCharging], [64, null]);
});

test('the switcher can open the Notifications window in the background, once, with a live surface', async () => {
  const f = fixture();
  await f.render();
  const opened = f.shellOptions.openNotificationsWindow();
  assert.equal(opened.opened, true);
  const [app] = f.inProcessApps;
  assert.equal(opened.window, app);
  assert.ok(f.registered.includes(app.window), 'registered with the shell for the switcher to foreground');
  // A frame painted at once (the shell foregrounds and repaints the window
  // straight away) lands on the surface configured ahead of it.
  void app.options.submitFrame([{ image: new images.GrayImage(640, 480, 90), x: 0, y: 0 }], 0, 1);
  await f.render();
  const surface = f.controller.display.surfaces.get('window:notifications');
  assert.ok(surface, 'surface configured');
  assert.equal(surface.pixels[0], 90);
  assert.equal(surface.visible, false, 'stays hidden until the shell foregrounds it');
  // Already open: the same window, nothing new created or registered.
  const registeredBefore = f.registered.length;
  const again = f.shellOptions.openNotificationsWindow();
  assert.deepEqual([again.opened, again.window, f.inProcessApps.length, f.registered.length], [false, app, 1, registeredBefore]);
  // Closed (the selection moved on): frames stop, and the next open makes a new window.
  app.options.removeSurface(); app.options.onClosed();
  void app.options.submitFrame([{ image: new images.GrayImage(640, 480, 90), x: 0, y: 0 }], 0, 2);
  await f.render();
  assert.equal(f.controller.display.surfaces.has('window:notifications'), false);
  assert.equal(f.shellOptions.openNotificationsWindow().opened, true);
  assert.equal(f.inProcessApps.length, 2);
});

test('a paired keyboard: the bridge follows the G2 link, and its keys\' gestures go in with physical input', async () => {
  const f = fixture();
  await f.connect();
  // Connected is not enough: the firmware has to be one with the bridge.
  f.bridge.emitState('connected');
  assert.ok(!f.keyboard.calls.includes('ready'));
  f.bridge.listeners.firmware({ leftVersion: '2.3.0.24', rightVersion: '2.3.0.24', extension: 'Faceclaw/44' });
  assert.ok(!f.keyboard.calls.includes('ready'));
  f.bridge.listeners.firmware({ leftVersion: '2.3.0.24', rightVersion: '2.3.0.24', extension: 'Faceclaw/45' });
  assert.equal(f.keyboard.calls.at(-1), 'ready');
  assert.equal(f.keyboard.host.ready(), true);
  // The link dropping on its own ends it without a word to the firmware; coming back restores it.
  f.bridge.emitState('retrying', 'Reconnecting');
  assert.equal(f.keyboard.calls.at(-1), 'lost'); assert.equal(f.keyboard.host.ready(), false);
  f.bridge.emitState('connected');
  assert.equal(f.keyboard.calls.at(-1), 'ready');

  // A key's gesture is ordinary input from there on, tagged with the device it stands in for.
  f.received.length = 0;
  await f.keyboard.host.gesture('swipe-left', 'watch'); await f.keyboard.host.gesture('click', 'ring');
  await f.keyboard.host.gesture('long-press', 'watch');
  assert.deepEqual(f.received.map(input => `${input.type}/${input.source}`),
    ['swipe-left/watch', 'click/ring', 'long-press/watch', 'long-press-release/watch']);
  // A dark display: the bridge stops looking for an absent keyboard, a key wakes it, and it looks again.
  f.shell.sleep();
  assert.equal(f.keyboard.host.shouldReconnect(), false);
  f.keyboard.calls.length = 0; f.received.length = 0;
  f.keyboard.host.wake(); await f.render();
  assert.deepEqual(f.received.map(input => input.type), ['display-wake']);
  assert.equal(f.shell.isScreenOn(), true); assert.ok(f.keyboard.calls.includes('retry'));
  assert.equal(f.keyboard.host.shouldReconnect(), true);

  // Disconnecting on purpose lets the keyboard go while the link is still up.
  f.keyboard.calls.length = 0;
  await f.controller.disconnect();
  assert.equal(f.keyboard.calls[0], 'lost+release');
  assert.equal(f.keyboard.host.ready(), false);
});

test('a keyboard needs a G2: other glasses never bring the bridge up', async () => {
  glassesType = 'g1';
  try {
    const f = fixture();
    await f.connect();
    f.bridge.emitState('connected');
    f.bridge.listeners.firmware({ leftVersion: 'g1v0 0.5.66', rightVersion: 'g1v0 0.5.66', extension: 'Faceclaw/45' });
    assert.ok(!f.keyboard.calls.includes('ready'), f.keyboard.calls.join());
  } finally { glassesType = 'g2'; }
});
