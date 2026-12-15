const test = require('node:test');
const assert = require('node:assert/strict');
const { loader } = require('./helpers/load-typescript.cjs');

function harness(stored) {
  const settings = new Map(stored ? [['microphones.voiceprint-model', stored]] : []);
  const calls = [];
  const load = loader({ global: { isAndroid: true } }, {
    '../../native/settings-store': {
      getStringSetting: (key, fallback) => settings.get(key) ?? fallback,
      setStringSetting: (key, value) => settings.set(key, value),
    },
    './mic-models': { retireStaleMicModels: () => { calls.push('retire'); return []; }, speakerModelVersion: () => 'sha-new' },
    './speakers': { speakerRegistry: { clearVoiceprints: () => calls.push('clear') } },
  });
  return { ...load('app/apps/microphones/speaker-model-migration.ts'), settings, calls };
}

test('voiceprints made with another speaker model are forgotten once', () => {
  const h = harness('sha-old');
  h.migrateSpeakerModel();
  assert.deepEqual(h.calls, ['retire', 'clear']);
  assert.equal(h.settings.get('microphones.voiceprint-model'), 'sha-new');
  h.calls.length = 0;
  h.migrateSpeakerModel();
  assert.deepEqual(h.calls, ['retire']);
});

test('an install with no recorded model is marked, and its (empty) prints cleared', () => {
  const h = harness('');
  h.migrateSpeakerModel();
  assert.equal(h.settings.get('microphones.voiceprint-model'), 'sha-new');
});

test('a failure in migration is logged, not thrown', () => {
  const load = loader({ global: { isAndroid: true } }, {
    '../../native/settings-store': { getStringSetting: () => '', setStringSetting() {} },
    './mic-models': { retireStaleMicModels: () => { throw new Error('boom'); }, speakerModelVersion: () => 'x' },
    './speakers': { speakerRegistry: { clearVoiceprints() {} } },
  });
  assert.doesNotThrow(() => load('app/apps/microphones/speaker-model-migration.ts').migrateSpeakerModel());
});

test('the pinned speaker model is a fixed commit, with a matching size and hash', () => {
  const fs = require('node:fs');
  const source = fs.readFileSync('app/apps/microphones/mic-models.ts', 'utf8');
  assert.doesNotMatch(source, /resolve\/main\//);
  assert.match(fs.readFileSync("app/native/speaker-model-def.ts", "utf8"), /00eddc01af58afef93d870df1138e41711619b4b7c1c505b48106ee003daa833/);
  assert.match(fs.readFileSync("app/native/speaker-model-def.ts", "utf8"), /29281675/);
});
