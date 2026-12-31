// The voice dialog when there is nothing to send, and when a click comes too soon to mean "done".
const test = require('node:test');
const assert = require('node:assert/strict');
const { loader } = require('./helpers/load-typescript.cjs');
const { Menu } = require('../.test-build/app/ui/menu-core.js');

function dialog(options = {}, ios = null) {
  const timers = new Map(), sent = [], bridge = {};
  let now = 0, timerId = 0, frame, closed = false;
  const { VoiceInputLayer } = loader({
    global: { isIOS: ios !== null }, Date: { now: () => now },
    setTimeout: (callback) => { timers.set(++timerId, callback); return timerId; },
    clearTimeout: (id) => { timers.delete(id); },
  }, {
    '../../graphics/image': {}, '../layers': {}, '../menu-core': {},
    '../../native/voice-control': { voiceControlBridge: ios?.bridge ?? {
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
    actions: { requestRender() {}, startVoiceCapture: () => ios?.start(), stopVoiceCapture: () => ios?.bridge.stopPushToTalk() },
    onClosed() {}, dismiss: () => { closed = true; layer.onRemoved(); },
    sendTargets: [{ id: 'send', label: 'Send', onSend: (text) => sent.push(text) }],
    ...options,
  });
  layer.startCapture();
  return {
    layer, sent, closed: () => closed, timers: () => timers.size,
    listen: () => bridge.status({ status: 'Listening...', listening: true, detail: '' }),
    fail: (status) => bridge.status({ status, listening: false, problem: true, detail: '' }),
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

/** The real iPhone bridge, with a stand-in for the recognizer and the glasses' microphone. */
function iphone(provider = 'onboard') {
  const timers = [], clouds = [];
  const native = { startWithEndpointing: () => '', startPcmCaptureWithEndpointingPhone: () => '', acceptPacket() {}, cancel() {}, finish() {} };
  const { IosVoiceControlBridge } = loader({
    FaceclawSpeech: { new: () => native }, NSData: { dataWithBytesLength: () => null }, interop: { handleof: () => null },
    setTimeout: (callback) => { timers.push(callback); return callback; }, clearTimeout: (callback) => { timers.splice(timers.indexOf(callback) >>> 0, 1); },
  }, {
    './cloud-stt-provider': {
      ...loader()('app/native/cloud-stt-provider.ts'),
      createCloudSttClient: (_voice, options) => {
        if (provider === 'onboard') return null;
        clouds.push(options);
        return { start: () => options.onStatus('Listening (Soniox)...'), finish: () => options.onTranscript({ text: '', isFinal: true }), stop() {} };
      },
    },
    './speech-analyzer-stt.ios': { speechAnalyzerSupported: () => false, SpeechAnalyzerSttClient: class {} }, './mic-recorder.ios': {}, '../util/audio-level': {},
  })('app/native/voice-control.ios.ts');
  const bridge = new IosVoiceControlBridge();
  let packet;
  const session = { setMicrophone: async (enabled, listener) => { if (enabled) packet = listener; } };
  const event = (value) => native.eventHandler(JSON.stringify(value));
  return {
    bridge, clouds, event, start: () => { void bridge.startGlassesCapture(session, { provider, sonioxApiKey: 'key' }, () => {}, true); },
    hear: () => { event({ kind: 'status', message: 'Listening on glasses (en-US, on-device)…' }); packet(new Uint8Array(1)); },
    seconds: (seconds) => event({ kind: 'audio', seconds }),
    silence: () => { event({ kind: 'finishing' }); event({ kind: 'ended', message: 'Ready to send' }); },
    noAudio: () => { for (const callback of timers.splice(0)) callback(); },
  };
}
const settle = () => new Promise(setImmediate);

test('on an iPhone, silence says "Nothing heard." with any provider', async () => {
  for (const provider of ['onboard', 'soniox']) {
    const phone = iphone(provider), env = dialog(HANDS_FREE, phone);
    phone.hear(); if (provider === 'onboard') phone.seconds(3);
    phone.silence(); await settle(); env.fire();
    assert.equal(env.frame().text, 'Nothing heard.', provider);
  }
});

test('on an iPhone, a click right after listening starts is ignored, a later one ends it', async () => {
  const phone = iphone(), env = dialog(HANDS_FREE, phone);
  phone.hear(); phone.seconds(0); env.advance(300); env.send('click');
  assert.match(env.frame().status, /^Listening/);
  phone.seconds(2); env.advance(1700); env.send('click');
  assert.equal(env.frame().status, 'Finishing transcription...');
});

test('on an iPhone, what ended the capture is named, also when it comes after the silence', async () => {
  const cases = {
    'No microphone audio received. Reconnect the glasses and try again.': async (phone) => { await settle(); phone.noAudio(); },
    'Glasses disconnected. Start voice input again after reconnecting.': (phone) => phone.bridge.handleSessionEnded(),
    'Speech recognition: Failed': (phone) => { phone.event({ kind: 'finishing' }); phone.event({ kind: 'ended', message: 'Speech recognition: Failed' }); },
  };
  for (const [problem, end] of Object.entries(cases)) {
    const phone = iphone(), env = dialog(HANDS_FREE, phone);
    if (!problem.startsWith('No microphone')) phone.hear();
    await end(phone); await settle(); env.fire();
    assert.equal(env.frame().text, problem);
  }
  const phone = iphone('soniox'), env = dialog(HANDS_FREE, phone);
  phone.hear(); phone.clouds[0].onError('Soniox rejected the key.'); await settle(); env.fire();
  assert.equal(env.frame().text, 'Soniox rejected the key.');
});

test('a problem the last capture left behind is not the next one\'s', async () => {
  const phone = iphone();
  phone.start(); phone.bridge.handleSessionEnded();
  const env = dialog(HANDS_FREE, phone);
  phone.silence(); await settle(); env.fire();
  assert.equal(env.frame().text, 'Nothing heard.');
});
