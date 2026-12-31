const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { shellEnv } = require('./helpers/shell-env.cjs');

// The glasses report a swipe, then the finger lifting.
test('a finger lifting after a swipe does not repaint the menu', async () => {
  const { shell, makeInputEvent } = shellEnv();
  const outcome = type => shell.receiveInput(makeInputEvent({ type, source: 'ring' }));
  shell.openFallbackSystemMenu('launcher');
  assert.equal((await outcome('scroll-down')).shell, true);
  assert.deepEqual({ ...await outcome('long-press-release') }, { shell: false, window: false });
});

test('a finger lifting after a swipe does not repaint the app switcher', async () => {
  const { shell, makeInputEvent } = shellEnv();
  const outcome = type => shell.receiveInput(makeInputEvent({ type, source: 'ring' }));
  shell.yieldFocusToSidebar();
  await outcome('scroll-down');
  assert.deepEqual({ ...await outcome('long-press-release') }, { shell: false, window: false });
});

test('a release still reaches the window that has focus', async () => {
  const { openApp, send, input } = shellEnv();
  openApp('terminal');
  await send('scroll-down', 'long-press-release');
  assert.deepEqual(input, ['scroll-down', 'long-press-release']);
});

/** The iOS controller's shell render loop, with a display that confirms a frame only when told to. */
function renderLoop({ outcome = { shell: true, window: false } } = {}) {
  const inert = () => new Proxy(function () {}, { get: (_target, name) => name === Symbol.toPrimitive ? () => '' : name === 'then' ? undefined : inert(),
    apply: () => inert(), construct: () => inert() });
  const shell = { paintScene: () => new Uint8Array(1), isScreenOn: () => true, takeSilentInput: () => false, receiveInput: async () => outcome };
  const file = path.join(__dirname, '../app/g2/ios-preview-controller.ts');
  const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } });
  const context = { exports: {}, setTimeout, clearTimeout, console,
    require: id => id.endsWith('/shell/shell') ? { shell } : id.endsWith('/input-monitor') ? { acceptInput: () => true } : inert() };
  vm.runInNewContext(outputText, context);
  const sent = [], confirm = new Map();
  const controller = Object.assign(Object.create(context.exports.IosPreviewController.prototype), {
    nextFrameId: 1, shellRenderInProgress: false, shellRenderQueued: false, shellInputQueued: false, endShellRenderWait: null,
    displayReady: Promise.resolve(), schedulePreviewUpdate() {}, fail(error) { throw error; },
    communicator: { submitShellScene: async (_bytes, _ms, frameId) => { sent.push(frameId); },
      waitForFrameFinished: frameId => new Promise(resolve => confirm.set(frameId, () => resolve('sent'))) } });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  return { controller, sent, settle, confirm: async frameId => { confirm.get(frameId)(); await settle(); },
    input: async type => { await controller.receiveInput({ type }); await settle(); } };
}

test('on iOS an input is drawn before the last frame is confirmed', async () => {
  const loop = renderLoop();
  await loop.input('scroll-down');
  assert.deepEqual(loop.sent, [1]);
  await loop.input('scroll-down');
  assert.deepEqual(loop.sent, [1, 2]);
  await Promise.all([loop.controller.receiveInput({ type: 'scroll-down' }), loop.controller.receiveInput({ type: 'scroll-down' })]);
  await loop.settle();
  assert.equal(loop.sent.at(-1), 3, 'inputs that come together share a frame');
});

test('on iOS other repaints still wait for the last frame, and share one', async () => {
  const loop = renderLoop();
  await loop.input('scroll-down');
  loop.controller.requestShellRender();
  loop.controller.requestShellRender();
  await loop.settle();
  assert.deepEqual(loop.sent, [1]);
  await loop.confirm(1);
  assert.deepEqual(loop.sent, [1, 2]);
  await loop.confirm(2);
  assert.deepEqual(loop.sent, [1, 2]);
  assert.equal(loop.controller.shellRenderInProgress, false);
});

test('on iOS a release that did nothing is not drawn, and one that did something is', async () => {
  const idle = renderLoop({ outcome: { shell: false, window: false } });
  await idle.input('long-press-release');
  assert.deepEqual(idle.sent, []);
  await idle.input('scroll-down');
  assert.deepEqual(idle.sent, [1], 'only releases are skipped');
  for (const outcome of [{ shell: true, window: false }, { shell: false, window: true }]) {
    const loop = renderLoop({ outcome });
    await loop.input('long-press-release');
    assert.deepEqual(loop.sent, [1]);
  }
});
