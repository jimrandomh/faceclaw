const test = require('node:test');
const assert = require('node:assert/strict');
const { loader } = require('./helpers/load-typescript.cjs');

function setup() {
  const mod = loader({ global: { isIOS: true } }, {
    '../apps/microphones/mic-settings': { wearerCommandsOnlySetting: { get: () => false } },
    './speaker-profile': { loadWearerPrint: () => null },
    './speaker-model': { speakerModelId: () => 'm', speakerModelPath: () => '/model.onnx' },
    './speaker-tracking': { speakerTrackingSupported: () => true },
  })('app/native/speaker-auto.ts');
  let active = false;
  const calls = [];
  const bridge = {
    get speakerTrackingActive() { return active; },
    wearerOnly: null,
    startSpeakerTracking: () => { active = true; calls.push('start'); return ''; },
    stopSpeakerTracking: () => { active = false; calls.push('stop'); },
  };
  return { mod, bridge, calls };
}

test('tracking starts for the first holder and stops when the last lets go', () => {
  const { mod, bridge, calls } = setup();
  assert.equal(mod.startAutoSpeakerTracking(bridge, 'continuous'), '');
  assert.equal(mod.startAutoSpeakerTracking(bridge, 'evenhub:a'), '');
  mod.stopAutoSpeakerTracking(bridge, 'continuous');
  assert.deepEqual(calls, ['start']);
  mod.stopAutoSpeakerTracking(bridge, 'evenhub:a');
  assert.deepEqual(calls, ['start', 'stop']);
});
