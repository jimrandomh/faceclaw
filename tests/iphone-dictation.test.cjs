const test = require('node:test');
const assert = require('node:assert/strict');
const { loader } = require('./helpers/load-typescript.cjs');

const settle = () => new Promise((resolve) => setImmediate(resolve));

/** The iPhone voice bridge with the real settler and analyzer client, over fake native classes. */
function harness({ installed = true, supported = true } = {}) {
  const analyzers = [], timers = new Set(), texts = [], statuses = [];
  let answer = null, ends = 0;
  const speech = {
    pcm: [], started: 0,
    startWithEndpointing() { this.started++; return this.error ?? ''; },
    startPhoneWithEndpointing() { this.started++; return this.error ?? ''; },
    startPcmCaptureWithEndpointingPhone() { return ''; },
    acceptPacket() {}, finish() {}, cancel() {},
  };
  class Analyzer {
    static new() { const analyzer = new Analyzer(); analyzers.push(analyzer); return analyzer; }
    static isSupported() { return supported; }
    pcm = []; finished = 0; cancelled = 0;
    startWithLanguage(language) { this.language = language; }
    acceptPcm(data) { this.pcm.push(...data); }
    finish() { this.finished++; }
    cancel() { this.cancelled++; }
    emit(event) { this.eventHandler(JSON.stringify(event)); }
  }
  const { IosVoiceControlBridge } = loader({
    FaceclawSpeech: { new: () => speech },
    FaceclawSpeechAnalyzer: Analyzer,
    FaceclawSpeechModel: { isInstalledWithCompletion(done) { if (installed === 'asking') answer = done; else done(installed); } },
    NSData: { dataWithBytesLength: (buffer, length) => new Uint8Array(buffer, 0, length) },
    interop: { handleof: (buffer) => buffer, bufferFromData: (data) => data },
    setTimeout(fn, ms) { const timer = { fn, ms }; timers.add(timer); return timer; },
    clearTimeout(timer) { timers.delete(timer); },
  }, {
    './mic-recorder.ios': {},
  })('app/native/voice-control.ios.ts');
  const bridge = new IosVoiceControlBridge();
  bridge.onTranscript(({ text, isFinal }) => texts.push([text, isFinal]));
  bridge.onStatus(({ status }) => statuses.push(status));
  bridge.onSpeechEnd(() => ends++);
  const event = (value) => speech.eventHandler(JSON.stringify(value));
  return {
    bridge, speech, analyzers, timers, texts, statuses, event, ends: () => ends,
    answer: (value) => answer(value),
    start: () => bridge.startPhoneCapture({ provider: 'onboard' }, () => {}),
    /** The recognizer's last words, after the button was released. */
    recognizerEnds(text, between = () => {}) {
      const done = bridge.stopPushToTalk();
      if (text) event({ kind: 'transcript', text, final: true });
      between();
      event({ kind: 'ended', message: 'Ready to send' });
      return done;
    },
    fire(ms) { for (const timer of [...timers]) if (timer.ms === ms) { timers.delete(timer); timer.fn(); } },
  };
}

// Finals of SpeechTranscriber, recorded on macOS 27.2 with synthesized speech.
const RECORDED = [
  { kind: 'transcript', final: true, text: 'Good morning.', start: 0.06, end: 0.84, speechEnd: 0.78 },
  { kind: 'transcript', final: false, text: ' How are you', start: 0.84, end: 4.1, speechEnd: 4.1 },
  { kind: 'transcript', final: true, text: ' How are you today?', start: 0.84, end: 1.98, speechEnd: 1.92 },
];

test('the recognizer writes while you speak, and the settled text takes its place', async () => {
  const h = harness();
  await h.start();
  assert.equal(h.speech.sharesPcm, true);
  const [analyzer] = h.analyzers;
  assert.equal(analyzer.language, '', "the phone's language, as the recognizer");
  // Audio from before the model is ready is not lost.
  h.speech.pcmHandler([1, 2]);
  analyzer.emit({ kind: 'ready', locale: 'en_US' });
  h.speech.pcmHandler([3, 4]);
  assert.deepEqual(analyzer.pcm, [1, 2, 3, 4]);

  h.event({ kind: 'transcript', text: 'Good mourning how', final: false });
  for (const event of RECORDED) analyzer.emit(event);
  assert.deepEqual(h.texts, [['Good mourning how', false]], "the settler doesn't write over the recognizer");
  h.event({ kind: 'audio', seconds: 3, packets: 60 });
  assert.equal(h.statuses.at(-1), 'Listening on phone… 3s');

  let done = false;
  void h.recognizerEnds('Good mourning how are you today').then(() => { done = true; });
  await settle();
  assert.equal(analyzer.finished, 1);
  assert.equal(h.texts.length, 1);
  assert.equal(done, false, 'the dialog waits');
  analyzer.emit({ kind: 'finished' });
  await settle();
  assert.deepEqual(h.texts.at(-1), ['Good morning. How are you today?', true]);
  assert.equal(h.texts.length, 2);
  assert.equal(done, true);
  assert.equal(h.statuses.at(-1), 'Ready to send');
  assert.equal(h.ends(), 1);
  assert.equal(h.timers.size, 0);
});

test("the recognizer's text stands when nothing settles it", async () => {
  const cases = {
    'the model is not installed': [{ installed: false }, () => {}],
    'the analyzer fails while listening': [{}, (h) => h.analyzers[0].emit({ kind: 'error', message: 'no' })],
    'the analyzer fails at the end': [{}, () => {}, (h) => h.analyzers[0].emit({ kind: 'error', message: 'no' })],
    'the analyzer hears nothing': [{}, (h) => h.analyzers[0].emit({ kind: 'ready' }), (h) => h.analyzers[0].emit({ kind: 'finished' })],
    'it takes too long': [{}, (h) => h.analyzers[0].emit({ kind: 'ready' }), (h) => h.fire(2000)],
    'iOS is still asked about the model': [{ installed: 'asking' }, () => {}, (h) => h.fire(2000)],
    'there is no SpeechAnalyzer': [{ supported: false }, (h) => assert.equal(h.speech.sharesPcm, false)],
  };
  for (const [name, [options, during, after = () => {}]] of Object.entries(cases)) {
    const h = harness(options);
    await h.start();
    during(h);
    const done = h.recognizerEnds('hello world');
    after(h);
    await done;
    assert.deepEqual(h.texts, [['hello world', true]], name);
    assert.equal(h.statuses.at(-1), 'Ready to send', name);
    assert.equal(h.timers.size, 0, name);
  }
});

test('the analyzer failing between the last words and the end loses nothing', async () => {
  const h = harness();
  await h.start();
  await h.recognizerEnds('hello world', () => h.analyzers[0].emit({ kind: 'error', message: 'no' }));
  assert.deepEqual(h.texts, [['hello world', true]]);
  assert.equal(h.statuses.at(-1), 'Ready to send');
  assert.equal(h.ends(), 1);
  assert.equal(h.timers.size, 0);
});

test('what the recognizer missed is still written, and silence writes nothing', async () => {
  for (const [settled, expected] of [['Yes.', [['Yes.', true]]], ['', []]]) {
    const h = harness();
    await h.start();
    h.analyzers[0].emit({ kind: 'ready' });
    if (settled) h.analyzers[0].emit({ kind: 'transcript', final: true, text: settled, start: 0, end: 1, speechEnd: 1 });
    const done = h.recognizerEnds('');
    h.analyzers[0].emit({ kind: 'finished' });
    await done;
    assert.deepEqual(h.texts, expected);
  }
});

test('a dictation called off leaves nothing behind for the next one', async () => {
  const h = harness({ installed: 'asking' });
  await h.start();
  h.bridge.cancelPushToTalk();
  h.answer(true);
  assert.equal(h.analyzers.length, 0, 'the answer comes too late');

  const again = harness();
  await again.start();
  again.analyzers[0].emit({ kind: 'ready' });
  void again.recognizerEnds('first');
  again.bridge.cancelPushToTalk();
  assert.equal(again.analyzers[0].cancelled, 1);
  await again.start();
  again.analyzers[0].emit({ kind: 'finished' });
  const done = again.recognizerEnds('second');
  again.fire(2000);
  await done;
  assert.deepEqual(again.texts, [['second', true]]);
});

test('continuous capture is not settled a second time', async () => {
  const h = harness();
  await h.bridge.startPhoneCapture({ provider: 'onboard' }, () => {}, false, true);
  assert.equal(h.analyzers.length, 1);
  assert.equal(h.speech.started, 0);
});
