// The voice dialog when there is nothing to send, and when a click comes too soon to mean "done".
const test = require('node:test');
const assert = require('node:assert/strict');
const { loader } = require('./helpers/load-typescript.cjs');
const { Menu } = require('../.test-build/app/ui/menu-core.js');

function dialog(options = {}) {
  const timers = new Map(), sent = [], bridge = {};
  let now = 0, timerId = 0, frame, closed = false;
  const { VoiceInputLayer } = loader({
    global: { isIOS: false }, Date: { now: () => now },
    setTimeout: (callback) => { timers.set(++timerId, callback); return timerId; },
    clearTimeout: (id) => { timers.delete(id); },
  }, {
    '../../graphics/image': {}, '../layers': {}, '../menu-core': {},
    '../../native/voice-control': { voiceControlBridge: {
      onTranscript: (listener) => { bridge.transcript = listener; return () => {}; },
      onStatus: (listener) => { bridge.status = listener; return () => {}; },
      onSpeechEnd: (listener) => { bridge.speechEnd = listener; return () => {}; },
    } },
    '../../native/anthropic': {},
    '../dashboard-settings': { anthropicApiKeySetting: { get: () => '' } },
    '../gestures': { GESTURE_CLICK: '●', GESTURE_DOUBLE_CLICK: '●●', gestureHints: () => '' },
    './input-dialog': {
      paintInputDialog: (_image, painted) => { frame = painted; },
      createInputDialogMenu: (items, selectedIndex) => new Menu({ items, selectedIndex, wrap: true, getHeight: () => 1, draw() {} }),
    },
  })('app/ui/shell/voice-input.ts');
  const layer = new VoiceInputLayer({
    actions: { requestRender() {}, startVoiceCapture() {}, stopVoiceCapture() {} },
    onClosed() {}, dismiss: () => { closed = true; layer.onRemoved(); },
    sendTargets: [{ id: 'send', label: 'Send', onSend: (text) => sent.push(text) }],
    ...options,
  });
  layer.startCapture();
  return {
    layer, sent, closed: () => closed, timers: () => timers.size,
    listen: () => bridge.status({ status: 'Listening...', listening: true, detail: '' }),
    fail: (status) => bridge.status({ status, listening: false, detail: '' }),
    hear: (text) => bridge.transcript({ text, isFinal: true }),
    silence: () => bridge.speechEnd(),
    advance: (ms) => { now += ms; },
    send: (type) => layer.handleInput({ type }, {}),
    fire: () => { for (const [id, callback] of [...timers]) { timers.delete(id); callback(); } },
    frame: () => { layer.paint({}, () => ({})); return frame; },
  };
}
const HANDS_FREE = { autoSend: true, handsFree: true };

test('a request that would send itself says "Nothing heard." and closes', () => {
  const env = dialog(HANDS_FREE);
  env.listen(); env.silence();
  assert.equal(env.frame().status, 'Sending...');
  env.fire();
  const { text, status, menu, hint } = env.frame();
  assert.deepEqual([text, status, menu, hint], ['Nothing heard.', '', null, undefined]);
  assert.equal(env.closed(), false);
  env.fire();
  assert.equal(env.closed(), true);
  assert.deepEqual(env.sent, []);
});

test('a click or double-click closes the notice at once, and leaves no timer', () => {
  for (const type of ['click', 'double-click']) {
    const env = dialog(HANDS_FREE);
    env.listen(); env.silence(); env.fire();
    env.send('scroll-down');
    assert.equal(env.closed(), false);
    env.send(type);
    assert.equal(env.closed(), true);
    assert.equal(env.timers(), 0);
  }
});

test('a problem with the microphone is named instead of "Sending..."', () => {
  const env = dialog(HANDS_FREE);
  env.listen(); env.fail('No microphone audio received.'); env.silence();
  assert.equal(env.frame().status, 'No microphone audio received.');
  env.fire();
  assert.equal(env.frame().text, 'No microphone audio received.');
});

test('words are sent as before', () => {
  const env = dialog(HANDS_FREE);
  env.listen(); env.hear('Set a timer'); env.silence(); env.fire();
  assert.deepEqual(env.sent, ['Set a timer']);
  assert.equal(env.closed(), true);
});

test('with a confirmation step the menu still opens when nothing was heard', () => {
  const env = dialog({ finishOnClick: true });
  env.listen(); env.advance(3000); env.send('click');
  assert.ok(env.frame().menu);
  assert.equal(env.frame().text, '(no speech detected)');
});

test('a click right after the start does not end the capture, a later one does', () => {
  const env = dialog({ finishOnClick: true });
  env.send('click');
  assert.equal(env.frame().menu, null, 'the microphone is not on yet');
  env.listen(); env.advance(1000); env.send('click');
  assert.equal(env.frame().menu, null);
  env.advance(1000); env.send('click');
  assert.ok(env.frame().menu);
});

test('a click ends it at once when words were heard, or the microphone failed', () => {
  const quick = dialog({ finishOnClick: true });
  quick.listen(); quick.hear('Yes'); quick.send('click');
  assert.ok(quick.frame().menu);
  const failed = dialog({ finishOnClick: true });
  failed.fail('Microphone unavailable.'); failed.send('click');
  assert.ok(failed.frame().menu);
  assert.equal(failed.frame().status, 'Microphone unavailable.');
});
