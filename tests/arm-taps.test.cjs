const test = require('node:test');
const assert = require('node:assert/strict');
const { shellEnv } = require('./helpers/shell-env.cjs');

/** Send [ms, gesture, source] in turn; returns whether the display is still on after each. */
async function play(env, inputs) {
  const on = [];
  for (const [timestampMs, type, source = 'right-arm'] of inputs) {
    await env.shell.receiveInput({ type, source, timestampMs });
    on.push(env.shell.isScreenOn());
  }
  return on;
}

function app(settings = { 'display.armTapsSleep': true }) {
  const env = shellEnv({ settings });
  // An app that keeps every gesture, double taps too.
  const window = env.openApp('game');
  window.handleInput = async (event) => { env.input.push(event.type); };
  return env;
}

test('a triple tap on the glasses turns the display off, and its last tap reaches nothing', async () => {
  const env = app();
  assert.deepEqual(await play(env, [[0, 'double-click'], [400, 'click']]), [true, false]);
  assert.deepEqual(env.input, ['double-click']);
});

test('double taps that keep coming turn it off at the third', async () => {
  assert.deepEqual(await play(app(), [[0, 'double-click', 'left-arm'], [1000, 'double-click'], [2000, 'double-click']]), [true, true, false]);
});

test('going back twice, or tapping what a double tap brought up, does not', async () => {
  assert.deepEqual(await play(app(), [[0, 'double-click'], [1000, 'double-click'], [2500, 'click']]), [true, true, true]);
  assert.deepEqual(await play(app(), [[0, 'double-click'], [1000, 'double-click'], [3000, 'double-click']]), [true, true, true]);
});

test('another gesture between ends the run', async () => {
  assert.deepEqual(await play(app(), [[0, 'double-click'], [300, 'scroll-down'], [600, 'click']]), [true, true, true]);
});

test('the ring, a watch and the setting off are as before', async () => {
  for (const source of ['ring', 'watch']) {
    assert.deepEqual(await play(app(), [[0, 'double-click', source], [300, 'click', source]]), [true, true], source);
  }
  assert.deepEqual(await play(app({}), [[0, 'double-click'], [300, 'click']]), [true, true]);
});

test('it also turns off under a shell overlay', async () => {
  const env = app();
  env.shell.showAlert('Hello');
  assert.equal(env.shell.hasOverlay(), true);
  await play(env, [[0, 'double-click'], [300, 'click']]);
  assert.equal(env.shell.isScreenOn(), false);
});
