const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loader } = require('./helpers/load-typescript.cjs');
const flush = () => new Promise(resolve => setImmediate(resolve));

function fixture() {
  const sent = [], stopped = [], removed = [], focused = [], timers = new Map(), published = [];
  let kills = 0, resolveSurface, rejectSurface, foreground;
  const visible = [];
  const worker = { postMessage: message => sent.push(message), terminate: () => kills++ };
  const shellWindows = new Map();
  const load = loader({ global: {}, setTimeout: (fn, ms) => { timers.set(fn, ms); return fn; }, clearTimeout: fn => timers.delete(fn) }, {
    '../../graphics/image': {}, './chrome-layer': { windowIcon() {} },
    '../../assistant/tool-registry': { toolRegistry: { removeAppTools() {} } },
    './geometry': { appViewport: () => ({ width: 576, height: 288 }) },
    '../../native/frame-timings': {}, './worker-state': { publishWorkerState: (...args) => published.push(args) },
    './shell': { shell: { registerWindow: w => shellWindows.set(w.windowId, w), setTrayIcon() {}, setWindowAttention() {},
      getWindows: () => [...shellWindows.values()],
      closeWindow: id => { shellWindows.get(id)?.close(); shellWindows.delete(id); },
      focusWindow: id => {
        focused.push(id);
        const next = shellWindows.get(id);
        if (foreground === next) return;
        foreground = next;
        foreground?.setForeground(true);
        foreground?.requestRender();
      },
      foregroundWindow: () => foreground, isWindowFocused: id => foreground?.windowId === id } },
  });
  const { WorkerAppHost } = load('app/ui/shell/worker-window.ts');
  const host = new WorkerAppHost({ appId: 'game', worker, onStopped: () => stopped.push(host),
    configureSurface: (id, show) => new Promise((resolve, reject) => {
      rejectSurface = reject;
      resolveSurface = () => { visible.push([id, typeof show === 'function' ? show() : show]); resolve(); };
    }),
    setSurfaceVisible: (id, show) => visible.push([id, show]), removeSurface: id => removed.push(id), requestShellRender() {} });
  return { host, sent, stopped, timers, removed, focused, published, visible,
    focus: id => { foreground = shellWindows.get(id); foreground.setForeground(true); foreground.requestRender(); }, get kills() { return kills; },
    ready: () => worker.onmessage({ data: { type: 'worker-ready' } }),
    reply: data => worker.onmessage({ data }),
    open: id => host.openWindow({ windowId: id, title: id, focus: true }),
    surfaceReady: () => resolveSurface(),
    get failSurface() { return rejectSurface; },
    windows: shellWindows,
  };
}

test('last window drains close cleanup, then exits the worker and releases its cached host', () => {
  const f = fixture(); f.ready(); const a = f.open('a'), b = f.open('b');
  a.close(); assert.equal(f.sent.some(m => m.type === 'check-idle'), false);
  b.close(); assert.deepEqual(f.sent.slice(-2).map(m => m.type), ['close-window', 'check-idle']);
  f.reply({ type: 'publish-state', key: 'test', state: 1 });
  f.reply({ type: 'worker-idle' });
  assert.equal(f.stopped.length, 0); assert.equal(f.kills, 0);
  assert.equal(f.host.isStopping(), true);
  assert.equal(f.sent.at(-1).type, 'shutdown');
  assert.deepEqual(f.published.at(-1), ['test', undefined]);
  f.reply({ type: 'open-window-request', windowId: 'late', title: 'late' });
  assert.equal(f.host.windowCount(), 0);
  f.reply({ type: 'worker-stopped' }); f.reply({ type: 'worker-stopped' });
  assert.equal(f.kills, 1); assert.equal(f.timers.size, 0);
  assert.equal(f.stopped.length, 1);
  assert.throws(() => f.open('reopen'), /shutting down/);
});

test('closing before worker-ready still delivers open/close/idle in order', async () => {
  const f = fixture(); f.open('loading').close(); assert.equal(f.sent.length, 0);
  f.ready(); assert.deepEqual(f.sent.map(m => m.type), ['open-window', 'close-window', 'check-idle']);
  f.surfaceReady(); await flush(); assert.deepEqual(f.focused, []);
  f.reply({ type: 'worker-idle' }); f.reply({ type: 'worker-stopped' }); assert.equal(f.kills, 1);
});

test('a late idle report cannot kill a reopened window, and background ownership can end later', () => {
  const f = fixture(); f.ready(); f.open('first').close();
  // A background worker does not report idle while it still owns connections.
  assert.equal(f.stopped.length, 0);
  const reopened = f.open('second'); f.reply({ type: 'worker-idle' });
  assert.equal(f.stopped.length, 0);
  reopened.close(); f.reply({ type: 'worker-idle' });
  assert.equal(f.stopped.length, 0);
  for (const timeout of [...f.timers.keys()]) timeout();
  assert.equal(f.kills, 1, 'a hung shutdown cannot leave the thread alive');
});

test('Terminal stays alive only for a configured visible-layout widget and an enabled valid connection', () => {
  const settings = new Map();
  const store = { getStringSetting: (key, fallback) => settings.get(key) ?? fallback };
  // Under both of the paths it is imported by (the apps', and graphics/screen-size.ts's).
  const load = loader({}, { '../../native/settings-store': store, '../native/settings-store': store });
  const { hasTerminalBackgroundWork } = load('app/apps/terminal/background.ts');
  settings.set('terminal.connections', JSON.stringify([{ id: 'test', url: 'g2mirror://token@localhost', enabled: true }]));
  assert.equal(hasTerminalBackgroundWork(), false);
  settings.set('glanceboard.quadrants.slot.1', 'terminal'); assert.equal(hasTerminalBackgroundWork(), true);
  settings.set('glanceboard.enabled', false); assert.equal(hasTerminalBackgroundWork(), true, 'configured cards also appear in the Glanceboard app');
  settings.delete('glanceboard.quadrants.slot.1'); settings.set('glanceboard.quadrants.slot.5', 'terminal');
  assert.equal(hasTerminalBackgroundWork(), false);
  settings.set('glanceboard.layout', '2x3'); assert.equal(hasTerminalBackgroundWork(), true);
  // A RayNeo iO's board has the first four slots whatever the Layout setting says.
  settings.set('deviceType', 'rayneo-io'); assert.equal(hasTerminalBackgroundWork(), false);
  settings.set('glanceboard.quadrants.slot.1', 'terminal'); assert.equal(hasTerminalBackgroundWork(), true);
  settings.delete('glanceboard.quadrants.slot.1'); settings.delete('deviceType');
  assert.equal(hasTerminalBackgroundWork(), true);
  for (const connections of [[], [{ id: 'test', url: 'invalid' }], [{ id: 'test', url: 'g2mirror://token@localhost', enabled: false }]]) {
    settings.set('terminal.connections', JSON.stringify(connections)); assert.equal(hasTerminalBackgroundWork(), false);
  }
});

test('worker shutdown unregisters the isolate settings observer before acknowledging', () => {
  const calls = [];
  const { finishWorkerShutdown } = loader({ global: { postMessage: message => calls.push(message.type) } }, {
    '../../native/settings-store': { disposeSettingsStore: () => calls.push('dispose') },
  })('app/ui/shell/worker-lifecycle.ts');
  finishWorkerShutdown(); assert.deepEqual(calls, ['dispose', 'worker-stopped']);
});

test('every app worker answers idle checks and shutdown; Terminal releases controls only on shutdown', () => {
  const fs = require('node:fs'), vm = require('node:vm'), ts = require('typescript');
  for (const app of ['blocks', 'flappy', 'freecell', 'minesweeper', 'navigate', 'pinball', 'roam', 'terminal']) {
    const path = `app/apps/${app}/${app}-app.worker.ts`;
    const source = ts.createSourceFile(path, fs.readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
    const statements = source.statements.filter(s =>
      ts.isExpressionStatement(s) && ts.isBinaryExpression(s.expression) && s.expression.left.getText(source) === 'global.onmessage' ||
      app === 'terminal' && ts.isFunctionDeclaration(s) && s.name?.text === 'reportIdle' ||
      app === 'terminal' && ts.isExpressionStatement(s) && ts.isCallExpression(s.expression) && s.expression.expression.getText(source) === 'onSettingsStoreChanged');
    const messages = [], cleanup = []; let background = true, changed;
    const context = { global: {}, windows: new Map(), controls: new Map([['one', 1], ['two', 2]]),
      post: message => messages.push(message.type), hasTerminalBackgroundWork: () => background,
      finishWorkerShutdown: () => cleanup.push('shutdown'), stopControl: value => cleanup.push(value),
      onSettingsStoreChanged: callback => { changed = callback; },
    };
    vm.runInNewContext(ts.transpileModule(statements.map(s => s.getText(source)).join('\n'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    }).outputText, context);
    context.global.onmessage({ data: { type: 'check-idle' } });
    if (app === 'terminal') {
      assert.deepEqual(messages, []); assert.equal(context.controls.size, 2);
      background = false; changed('glanceboard.quadrants.slot.1');
    }
    assert.deepEqual(messages, ['worker-idle'], app);
    assert.deepEqual(cleanup, [], 'idle reports must not tear down a concurrently reopened app');
    context.global.onmessage({ data: { type: 'shutdown' } });
    assert.deepEqual(cleanup, app === 'terminal' ? [1, 2, 'shutdown'] : ['shutdown']);
    if (app === 'terminal') assert.equal(context.controls.size, 0);
  }
});

test('both controllers wait for termination and share one replacement on concurrent relaunch', async () => {
  const fs = require('node:fs'), vm = require('node:vm'), ts = require('typescript');
  for (const platform of ['dashboard', 'ios-preview']) {
    const path = `app/g2/${platform}-controller.ts`;
    const source = ts.createSourceFile(path, fs.readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
    const controller = source.statements.find(s => ts.isClassDeclaration(s) && s.name.text.endsWith('Controller'));
    const method = controller.members.find(s => s.name?.getText(source) === 'ensureWorkerHost');
    const context = { exports: {}, WorkerAppHost: class {
      constructor(options) {
        this.options = options;
        this.stopping = false;
        this.stopped = new Promise(resolve => { this.finish = resolve; });
      }
      isStopping() { return this.stopping; }
      whenStopped() { return this.stopped; }
    } };
    vm.runInNewContext(ts.transpileModule(`export class Controller { ${method.getText(source)} }`, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    }).outputText, context);
    const host = new context.exports.Controller(); host.appHosts = new Map();
    const first = await host.ensureWorkerHost('flappy', () => ({}));
    assert.equal(await host.ensureWorkerHost('flappy', assert.fail), first);
    first.stopping = true;
    let created = 0;
    const factory = () => { created++; return {}; };
    const reopening = host.ensureWorkerHost('flappy', factory);
    const duplicate = host.ensureWorkerHost('flappy', factory);
    await flush();
    assert.equal(created, 0);
    assert.equal(host.appHosts.get('flappy'), first);
    first.options.onStopped();
    first.finish();
    const [next, shared] = await Promise.all([reopening, duplicate]);
    assert.notEqual(next, first);
    assert.equal(next, shared);
    assert.equal(created, 1);
    first.options.onStopped();
    assert.equal(host.appHosts.get('flappy'), next);
  }
});

test('concurrent app launches register one window on the replacement worker', async () => {
  const windows = [];
  const focused = [];
  const { launchWorkerAppWindow } = loader({}, {
    '../ui/shell/shell': { shell: {
      getWindows: () => windows,
      focusWindow: id => focused.push(id),
    } },
  })('app/apps/app-definition.ts');
  let finishShutdown;
  const workerReady = new Promise(resolve => { finishShutdown = resolve; });
  const ctx = {
    appId: 'blocks',
    ensureWorkerHost: () => workerReady,
    requestShellRender() {},
    appendLog() {},
  };
  const options = { windowId: 'blocks:main', title: 'Blocks' };
  const first = launchWorkerAppWindow(ctx, options);
  const second = launchWorkerAppWindow(ctx, options);
  assert.deepEqual(windows, []);
  finishShutdown({ openWindow: spec => windows.push({ ...spec, appId: ctx.appId }) });
  await Promise.all([first, second]);
  assert.equal(windows.length, 1);
  assert.deepEqual(focused, ['blocks:main']);
});

test('focusing a worker twice during surface setup leaves the replacement visible', async () => {
  const f = fixture();
  f.ready();
  f.open('loading');
  f.focus('loading');
  assert.deepEqual(f.sent.map(m => m.type), ['open-window']);
  f.surfaceReady();
  await flush();
  assert.deepEqual(f.visible, [['window:loading', true], ['window:loading', true]]);
  assert.deepEqual(f.sent.map(m => m.type), ['open-window', 'foreground', 'render']);
});

test('a failed surface is removed so reopening can configure a fresh one', async () => {
  const f = fixture();
  f.ready();
  f.open('game');
  f.failSurface(new Error('display disconnected'));
  await flush();
  assert.equal(f.windows.size, 0);
  assert.equal(f.host.windowCount(), 0);
  assert.deepEqual(f.removed, ['window:game']);
  f.open('game');
  f.surfaceReady();
  await flush();
  assert.deepEqual(f.sent.slice(-2).map(m => m.type), ['foreground', 'render']);
});

test('a late surface failure cannot close the replacement with the same ID', async () => {
  const f = fixture();
  f.ready();
  const first = f.open('game');
  const rejectFirst = f.failSurface;
  first.close();
  const next = f.open('game');
  rejectFirst(new Error('old display'));
  f.surfaceReady();
  await flush();
  assert.equal(f.windows.get('game'), next);
  assert.equal(f.host.windowCount(), 1);
  assert.deepEqual(f.removed, ['window:game']);
});
