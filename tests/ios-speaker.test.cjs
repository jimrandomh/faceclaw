const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

// The iPhone voice bridge with a fake FaceclawSpeech and a fake Kotlin tracker.
function harness(failStart = false) {
  const trackers = [], bound = [];
  const speechInstances = [];
  const sandbox = { exports: {}, console, Date,
    FaceclawSpeech: { new: () => { const n = { cancel() {}, speakerTracker: 'unset' }; speechInstances.push(n); return n; },
      bindSpeakerTracker: tracker => bound.push(tracker), authorizationStatus: () => 3, microphoneAuthorizationStatus: () => 3 },
    FaceclawKitIosSpeakerTracker: { new: () => { const t = { started: [], stopped: 0, fail: failStart,
      startModelPathWearerPrintEnrolling(...args) { this.started.push(args); if (this.fail) throw new Error('model gone'); }, stop() { this.stopped++; } }; trackers.push(t); return t; } },
    NSData: {}, interop: {}, setTimeout, clearTimeout,
    require: name => name === './speaker-timeline' ? timeline : name === './speaker-attribution' ? attribution : {} };
  const timeline = (() => { const out = {}; vm.runInNewContext(ts.transpileModule(fs.readFileSync('app/native/speaker-timeline.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText, { exports: out }); return out; })();
  const attribution = (() => { const out = {}; vm.runInNewContext(ts.transpileModule(fs.readFileSync('app/native/speaker-attribution.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText, { exports: out, require: () => ({}) }); return out; })();
  vm.runInNewContext(ts.transpileModule(fs.readFileSync('app/native/voice-control.ios.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText, sandbox);
  return { bridge: new sandbox.exports.IosVoiceControlBridge(), trackers, bound, speechInstances };
}

test('tracking starts the Kotlin tracker with the model, the print and the enrol flag, and binds the embedder', () => {
  const h = harness();
  assert.equal(h.bridge.speakers, null);
  assert.equal(h.bridge.startSpeakerTracking({ modelPath: '/m.onnx', wearerPrint: Float32Array.from([0.5, 0.25]), enrolling: false }), '');
  const [tracker] = h.trackers;
  assert.deepEqual(h.bound, [tracker]);
  assert.deepEqual(tracker.started, [['/m.onnx', '0.5,0.25', false]]);
  assert.equal(h.bridge.speakerTrackingActive, true);
  assert.notEqual(h.bridge.speakers, null);
});

test('speaker events become wall-clock slots for listeners, status lines reach their listeners', () => {
  const h = harness();
  h.bridge.startSpeakerTracking({ modelPath: '/m', wearerPrint: null });
  const slots = [], statuses = [];
  h.bridge.onSpeaker(slot => slots.push(slot));
  h.bridge.onSpeakerStatus(status => statuses.push(status));
  const tracker = h.trackers[0];
  tracker.eventHandler(JSON.stringify({ speaker: { kind: 1, id: 0, startMs: 1000, endMs: 1500, confidence: 0.61, angle: -12, ssr: 4 } }));
  tracker.eventHandler(JSON.stringify({ status: 'Loading voice model...' }));
  assert.equal(slots.length, 1);
  assert.deepEqual([slots[0].kind, slots[0].angleDegrees, slots[0].ssr, slots[0].endMs - slots[0].startMs], [1, -12, 4, 500]);
  assert.deepEqual(statuses, ['Loading voice model...']);
  assert.equal(h.bridge.speakers.current(slots[0].endMs + 100).kind, 1);
});

test('an enrolment result reaches its handler once, as numbers', () => {
  const h = harness();
  const prints = [];
  h.bridge.startSpeakerTracking({ modelPath: '/m', wearerPrint: null, enrolling: true, onEnrolled: p => prints.push([...p]) });
  const tracker = h.trackers[0];
  tracker.eventHandler(JSON.stringify({ enrolled: '0.5,-0.25' }));
  tracker.eventHandler(JSON.stringify({ enrolled: '9,9' }));
  assert.deepEqual(prints, [[0.5, -0.25]]);
});

test('the speech captures get the tracker, in either order, and lose it when tracking stops', () => {
  const h = harness();
  h.bridge.startSpeakerTracking({ modelPath: '/m', wearerPrint: null });
  const tracker = h.trackers[0];
  h.bridge.ensureNative(); h.bridge.ensureRawNative();
  assert.deepEqual(h.speechInstances.map(n => n.speakerTracker), [tracker, tracker]);
  h.bridge.stopSpeakerTracking();
  assert.deepEqual(h.speechInstances.map(n => n.speakerTracker), [null, null]);
  assert.equal(tracker.stopped, 1);
  assert.equal(h.bridge.speakerTrackingActive, false);
});

test('a failure to start is an error message and leaves nothing attached', () => {
  const h = harness(true);
  h.bridge.ensureNative();
  const result = h.bridge.startSpeakerTracking({ modelPath: '/m', wearerPrint: null });
  assert.match(result, /Could not start speaker tracking: .*model gone/);
  assert.equal(h.bridge.speakerTrackingActive, false);
  assert.equal(h.speechInstances[0].speakerTracker, null);
  assert.equal(h.trackers[0].stopped, 1);
});

test('"My voice only" drops transcripts of other people, and still ends a push-to-talk capture', () => {
  const h = harness();
  h.bridge.startSpeakerTracking({ modelPath: '/m', wearerPrint: null });
  const heard = [];
  h.bridge.onTranscript(event => heard.push(event.text));
  // Two seconds of someone else (kind 2), reported up to now.
  const now = Date.now();
  for (let age = 1500; age >= 0; age -= 500) h.bridge.speakers.add({ kind: 2, id: 1, startMs: 0, endMs: 500, confidence: 0.9, angle: 0, ssr: 0 }, now - age);
  h.bridge.capturing = true;
  h.bridge.cloudEndStatus = 'done';
  let completed = 0;
  h.bridge.completeCloud = () => { completed++; };
  h.bridge.receiveCloudTranscript({ text: 'hello', isFinal: false });
  assert.deepEqual(heard, ['hello']); // setting off: everything passes
  h.bridge.wearerOnly = () => true;
  h.bridge.receiveCloudTranscript({ text: 'not for you', isFinal: false });
  h.bridge.receiveCloudTranscript({ text: 'not for you', isFinal: true });
  assert.deepEqual(heard, ['hello']);
  assert.equal(completed, 1);
});
