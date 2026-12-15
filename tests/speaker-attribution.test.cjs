const test = require('node:test');
const assert = require('node:assert/strict');
const { loader } = require('./helpers/load-typescript.cjs');
const load = loader();
const { SpeakerTimeline, SLOT_REPORT_LAG_MS } = load('app/native/speaker-timeline.ts');
const { PhraseSpeaker, isOtherSpeech, isWearerSpeech, isNotWearerSpeech, speakerLabel } = load('app/native/speaker-attribution.ts');
const { TranscriptModel } = load('app/apps/transcribe/transcript-model.ts');

// Half-second slots starting at wall time t0: [kind, id] each.
function timeline(t0, slots) {
  const t = new SpeakerTimeline();
  slots.forEach(([kind, id], i) => t.add({ kind, id, startMs: 0, endMs: 500, confidence: 0.6, angle: 0, ssr: 0 }, t0 + i * 500 + 500 + SLOT_REPORT_LAG_MS));
  return t;
}

test('a phrase goes to whoever spoke most of it, from its first event to its final', () => {
  const t0 = 100_000;
  const phrase = new PhraseSpeaker(() => timeline(t0, [[1, 0], [1, 0], [1, 0], [2, 1]]));
  assert.equal(phrase.attribute(false, t0 + 400), undefined); // under half a second of labelled speech so far
  const done = phrase.attribute(true, t0 + 2000);
  assert.deepEqual([done.who, done.id], ['wearer', 0]);
  assert.ok(done.share >= 0.6 && done.wearerShare >= 0.6);
  // The next phrase starts afresh.
  assert.equal(phrase.attribute(true, t0 + 90_000), undefined);
});

test('no timeline, or none labelled, means no attribution', () => {
  assert.equal(new PhraseSpeaker(() => null).attribute(true, 1), undefined);
  assert.equal(new PhraseSpeaker(() => timeline(0, [[0, 0]])).attribute(true, 5000), undefined);
});

test('apps act only on a confident attribution', () => {
  assert.equal(isOtherSpeech({ who: 'other', id: 1, share: 0.9, wearerShare: 0 }), true);
  assert.equal(isOtherSpeech({ who: 'other', id: 1, share: 0.5, wearerShare: 0 }), false);
  assert.equal(isOtherSpeech(undefined), false);
  assert.equal(isWearerSpeech({ who: 'wearer', id: 0, share: 0.7, wearerShare: 0.7 }), true);
  assert.equal(isWearerSpeech({ who: 'unknown', id: 0, share: 1, wearerShare: 0 }), false);
  assert.equal(isNotWearerSpeech({ who: 'other', id: 1, share: 0.9, wearerShare: 0.1 }), true);
  assert.equal(isNotWearerSpeech({ who: 'other', id: 1, share: 0.5, wearerShare: 0.45 }), false);
  assert.equal(isNotWearerSpeech(undefined), false);
  assert.deepEqual(['wearer', 'other', 'unknown'].map((who) => speakerLabel({ who, id: 2 })), ['Me', 'Speaker 2', '']);
});

test('Transcribe starts a labelled paragraph when the speaker changes, and not otherwise', () => {
  const me = { who: 'wearer', id: 0, share: 1, wearerShare: 1 };
  const bob = { who: 'other', id: 1, share: 1, wearerShare: 0 };
  const m = new TranscriptModel();
  m.accept({ text: 'Hello', isFinal: false, speaker: me });
  assert.equal(m.text, 'Me: Hello');
  m.accept({ text: 'Hello there.', isFinal: true, speaker: me });
  m.accept({ text: 'Still me.', isFinal: true, speaker: me });
  m.accept({ text: 'Hi', isFinal: false, speaker: bob });
  assert.equal(m.text, 'Me: Hello there. Still me.\nSpeaker 1: Hi');
  m.accept({ text: 'Hi.', isFinal: true, speaker: bob });
  m.accept({ text: 'And me again', isFinal: true, speaker: me });
  assert.equal(m.text, 'Me: Hello there. Still me.\nSpeaker 1: Hi.\nMe: And me again');
});

test('without speakers Transcribe is unchanged', () => {
  const m = new TranscriptModel();
  m.accept({ text: 'a', isFinal: true });
  m.accept({ text: 'b', isFinal: true });
  assert.equal(m.text, 'a b');
});
