/**
 * The real shell, window host and menus, with only the native modules
 * stubbed, for driving an app's window gesture by gesture.
 */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const ROOT = path.resolve(__dirname, '../..');
const APP = path.join(ROOT, 'app');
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

/** Stands in for a native module nothing here depends on: any property, call or construction gives another one. */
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

const TERMINUS_16 = 'app/fonts/terminus/ter-u16n.bdf';

function shellEnv(options = {}) {
  const { settings = {}, native = {}, globals = {}, bitmapFont = true, font: fontFile = TERMINUS_16 } = options;
  const values = new Map(Object.entries(settings));
  const timings = { span: (_f, _n, fn) => fn(), spanCurrent: (_n, fn) => fn(), spanAsync: (_f, _n, fn) => fn(),
    runWithFrame: (_f, fn) => fn(), startFrame: () => 0, annotateFrame() {}, finishFrame() {}, logFrame() {}, spanStart() {}, spanEnd() {} };
  const mocks = {
    'native/settings-store': settingsStore(values),
    'native/frame-timings': timings,
    'native/svg-rasterizer': { rasterizeSvg: () => null },
    'native/notification-icons': { ALL_NOTIFICATIONS: {}, readActiveNotifications: () => [], readActiveNotificationIcons: () => ({ icons: [], keys: [], stale: false }), onAndroidNotificationsChanged: () => () => {} },
    'native/notification-types': { NOTIFICATION_ICON_SIZE: 25 },
    'native/phone-battery': { readPhoneBatteryState: () => ({ battery: 80, charging: false }) },
    ...native,
  };
  if (bitmapFont) {
    const { BdfFont } = appLoader(mocks)('graphics/bdffont');
    const font = BdfFont.parse(fs.readFileSync(path.join(ROOT, fontFile), 'utf8'));
    mocks['graphics/ui-fonts'] = { getDefaultSmallFont: () => font, getDefaultMediumFont: () => font, getDefaultLargeFont: () => font, getUnscaledSmallFont: () => font,
      getUiFontSelection: () => ({ kind: 'bitmap', face: 'terminus' }) };
  }
  const load = appLoader(mocks, globals);
  const { shell } = load('ui/shell/shell');
  const { makeInputEvent } = load('ui/gestures');
  const { createInProcessWindow, YieldAtRootLayer } = load('ui/shell/in-process-window');
  const { GrayImage } = load('graphics/image');
  const { noopLayerActions } = load('ui/layers');
  const actions = { ...noopLayerActions, requestRender() {}, requestShellRender() {} };

  const frames = new Map();
  shell.configure({ actions, getScreenTimeoutMs: () => null, requestShellRender() {}, onScreenStateChanged() {} });

  /** A plain window, to have something else in front. */
  const other = createInProcessWindow({
    appId: 'other', windowId: 'other', title: 'Other', iconLetter: 'O', closeable: false, actions,
    baseLayer: new YieldAtRootLayer({ paint: (ctx) => new GrayImage(ctx.stack.getBaseSize().width, ctx.stack.getBaseSize().height), handleInput() {} }),
    submitFrame: async (planes) => { frames.set('other', planes); }, setSurfaceVisible() {},
  });
  shell.registerWindow(other.window);
  shell.wake('window');
  shell.focusWindow('other');

  /** Where the wearer is, in one word. */
  const where = () => {
    if (!shell.isScreenOn()) return 'off';
    if (shell.hasOverlay()) return shell.stack.top.constructor.name;
    const id = shell.foregroundWindow().windowId;
    return shell.getFocus() === 'sidebar' ? `switcher:${id}` : id;
  };
  return { shell, load, where, frames, values, makeInputEvent };
}

module.exports = { shellEnv, appLoader };
