const test = require('node:test');
const assert = require('node:assert/strict');
const { loader } = require('./helpers/load-typescript.cjs');
const load = loader();
const { SpeakerCheck, speakerLine, ENROL_TIMEOUT_MS, LISTEN_TIMEOUT_MS } = load('app/native/speaker-check.ts');

function harness({ ready = true, print = null, rawOk = true, problem = '' } = {}) {
  let saved = print;
  const calls = [], timers = [];
  const listeners = { speaker: null, status: null };
  let tracking = null;
  const bridge = {
    startRawCapture: (o) => { assert.equal(o.communicator, 'glasses-session'); calls.push(`raw:${o.owner}`); return rawOk; },
    stopRawCapture: (owner) => calls.push(`stopRaw:${owner}`),
    startSpeakerTracking: (o) => { calls.push('track'); tracking = o; return problem; },
    stopSpeakerTracking: () => calls.push('stopTrack'),
    onSpeaker: (fn) => { listeners.speaker = fn; return () => { listeners.speaker = null; }; },
    onSpeakerStatus: (fn) => { listeners.status = fn; return () => { listeners.status = null; }; },
  };
  const check = new SpeakerCheck({
    bridge, communicator: () => 'glasses-session', modelReady: () => ready, modelPath: () => (ready ? '/m.onnx' : null), modelId: () => 'id1',
    loadPrint: (id) => (id === 'id1' ? saved : null), savePrint: (p, id) => { assert.equal(id, 'id1'); saved = p; },
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimeout: () => {},
  });
  return { check, calls, timers, listeners, tracking: () => tracking, saved: () => saved };
}

test('enrolling tracks first, then starts the capture, and saves the print it is handed', () => {
  const h = harness();
  h.check.enrol();
  assert.deepEqual(h.calls.slice(-2), ['track', 'raw:speaker-check']);
  assert.deepEqual([h.check.state.mode, h.check.state.line, h.tracking().enrolling, h.tracking().wearerPrint], ['enrolling', 'speak now', true, null]);
  assert.equal(h.timers[0].ms, ENROL_TIMEOUT_MS);
  h.tracking().onEnrolled(Float32Array.from([1, 0]));
  assert.deepEqual([h.check.state.mode, h.check.state.line, h.check.state.saved], ['idle', 'voice saved', true]);
  assert.deepEqual(h.calls.slice(-2), ['stopTrack', 'stopRaw:speaker-check']);
});

test('listening shows who is speaking from the saved print', () => {
  const h = harness({ print: Float32Array.from([1, 0]) });
  h.check.listen();
  assert.equal(h.tracking().wearerPrint[0], 1);
  assert.equal(h.timers[0].ms, LISTEN_TIMEOUT_MS);
  h.listeners.speaker({ kind: 1, id: 0 });
  assert.equal(h.check.state.line, 'you');
  h.listeners.speaker({ kind: 2, id: 2 });
  assert.equal(h.check.state.line, 'someone else (2)');
  h.listeners.speaker({ kind: 0, id: 0 });
  assert.equal(h.check.state.line, 'quiet');
  h.timers[0].fn(); // the time limit
  assert.equal(h.check.state.mode, 'idle');
  assert.equal(h.listeners.speaker, null);
});

test('each way it cannot start says why, and leaves nothing running', () => {
  let h = harness({ ready: false });
  h.check.enrol();
  assert.equal(h.check.state.line, 'download the voice model first');
  h = harness();
  h.check.listen();
  assert.equal(h.check.state.line, 'enrol your voice first');
  h = harness({ rawOk: false });
  h.check.enrol();
  assert.equal(h.check.state.line, 'connect the glasses (or stop other voice input)');
  assert.deepEqual([h.check.state.mode, h.calls.at(-1)], ['idle', 'stopRaw:speaker-check']);
  h = harness({ problem: 'Could not start speaker tracking: x' });
  h.check.enrol();
  assert.equal(h.check.state.line, 'Could not start speaker tracking: x');
  assert.ok(!h.calls.includes('raw:speaker-check'));
});

test('an enrolment nobody speaks into times out, and stop() clears the line', () => {
  const h = harness();
  h.check.enrol();
  h.timers[0].fn();
  assert.equal(h.check.state.line, 'not enough speech heard');
  h.check.stop();
  assert.equal(h.check.state.line, 'not set');
});

test('tracker status lines show while it works', () => {
  const h = harness();
  h.check.enrol();
  h.listeners.status('Loading voice model...');
  assert.equal(h.check.state.line, 'loading voice model...');
  assert.equal(speakerLine(null), 'quiet');
});
