/**
 * The real shell and window host with only the native modules stubbed, to be
 * driven gesture by gesture.
 */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const ROOT = path.resolve(__dirname, '../..');
const APP = path.join(ROOT, 'app');
const FONT = path.join(APP, 'fonts/terminus/ter-u16n.bdf');
const compiled = new Map();

function compile(file) {
  if (!compiled.has(file)) {
    const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    });
    compiled.set(file, vm.runInThisContext(`(function (exports, require, global) {${outputText}\n})`, { filename: file }));
  }
  return compiled.get(file);
}

/** Stands in for a native module the test doesn't care about: any property, call or construction gives another one. */
function inert() {
  return new Proxy(function () {}, {
    get: (_target, name) => name === Symbol.toPrimitive ? () => '' : name === 'then' ? undefined : inert(),
    apply: () => inert(),
    construct: () => inert(),
  });
}

/** Load app modules; `native` maps module paths under app/, or packages, to stand-ins. */
function appLoader(native, globals = {}) {
  const cache = new Map();
  const resolve = (from, name) => {
    const base = name.startsWith('~/') ? path.join(APP, name.slice(2)) : path.resolve(path.dirname(from), name);
    return [`${base}.ts`, path.join(base, 'index.ts')].find((candidate) => fs.existsSync(candidate)) ?? `${base}.ts`;
  };
  const load = (file) => {
    if (cache.has(file)) return cache.get(file);
    const id = path.relative(APP, file).replace(/\.ts$/, '');
    if (id in native) return native[id];
    if (id.startsWith('native/')) return inert();
    const exports = {};
    cache.set(file, exports);
    compile(file)(exports, (name) => name.startsWith('.') || name.startsWith('~') ? load(resolve(file, name)) : native[name] ?? inert(), globals);
    return exports;
  };
  return (id) => load(path.join(APP, `${id}.ts`));
}

function settingsStore(values) {
  const listeners = new Set();
  const read = (key, fallback) => values.has(key) ? values.get(key) : fallback;
  const write = (key, value) => { values.set(key, value); for (const listener of [...listeners]) listener(key); };
  return { getStringSetting: read, getBooleanSetting: read, setStringSetting: write, setBooleanSetting: write,
    onSettingsStoreChanged: (listener) => { listeners.add(listener); return () => listeners.delete(listener); } };
}

/** `settings`: stored values by key; `native`: more stand-ins; `config`: shell.configure options. */
function shellEnv({ settings = {}, native = {}, globals = {}, config = {} } = {}) {
  const values = new Map(Object.entries(settings));
  const mocks = {
    'native/settings-store': settingsStore(values),
    'native/frame-timings': { span: (_frame, _name, fn) => fn(), spanAsync: (_frame, _name, fn) => fn(), spanCurrent: (_name, fn) => fn(),
      runWithFrame: (_frame, fn) => fn(), startFrame: () => 0, annotateFrame() {}, finishFrame() {}, logFrame() {}, spanStart() {}, spanEnd() {} },
    'native/svg-rasterizer': { rasterizeSvg: () => null },
    'native/notification-icons': { ALL_NOTIFICATIONS: 128, readActiveNotifications: () => [],
      readActiveNotificationIcons: () => ({ icons: [], keys: [], stale: false }), onAndroidNotificationsChanged: () => () => {} },
    'native/notification-types': { NOTIFICATION_ICON_SIZE: 24 },
    'native/phone-battery': { readPhoneBatteryState: () => ({ battery: 80, charging: false }) },
    ...native,
  };
  const font = appLoader(mocks)('graphics/bdffont').BdfFont.parse(fs.readFileSync(FONT, 'utf8'));
  mocks['graphics/ui-fonts'] ??= { getDefaultSmallFont: () => font, getDefaultMediumFont: () => font, getDefaultLargeFont: () => font };
  const load = appLoader(mocks, globals);
  const { shell } = load('ui/shell/shell');
  const { makeInputEvent } = load('ui/gestures');
  const { createInProcessWindow, YieldAtRootLayer } = load('ui/shell/in-process-window');
  const { GrayImage } = load('graphics/image');
  const { noopLayerActions } = load('ui/layers');
  const actions = { ...noopLayerActions };
  /** Gestures that reached an app's window. */
  const input = [];
  shell.configure({ actions, getScreenTimeoutMs: () => null, requestShellRender() {}, onScreenStateChanged() {}, ...config });

  /** Open a window that records the input its root gets, and focus it. */
  function openApp(appId) {
    const root = { paint: (ctx) => new GrayImage(ctx.stack.getBaseSize().width, ctx.stack.getBaseSize().height),
      handleInput: (event) => { input.push(event.type); } };
    const { window } = createInProcessWindow({ appId, windowId: appId, title: appId, iconLetter: 'X', closeable: appId !== 'launcher',
      actions, submitFrame: async () => {}, setSurfaceVisible() {}, baseLayer: new YieldAtRootLayer(root) });
    shell.registerWindow(window);
    shell.focusWindow(appId);
    return window;
  }
  openApp('launcher');

  const send = async (...types) => {
    for (const type of types) await shell.receiveInput(makeInputEvent({ type, source: 'right-arm' }));
  };
  return { shell, load, send, input, values, openApp, makeInputEvent };
}

module.exports = { shellEnv, appLoader };
