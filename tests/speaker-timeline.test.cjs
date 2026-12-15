const test = require('node:test');
const assert = require('node:assert/strict');
const { loader } = require('./helpers/load-typescript.cjs');
const load = loader();
const { SpeakerTimeline, SPEAKER_KIND, SLOT_REPORT_LAG_MS, SPEAKER_HISTORY_MS, speakerWho } = load('app/native/speaker-timeline.ts');

const event = (kind, id, startMs) => ({ kind, id, startMs, endMs: startMs + 500, confidence: 0.6, angle: -10, ssr: 3 });
// Slots arrive half a second apart, each reported SLOT_REPORT_LAG_MS after it ended.
function fill(timeline, kinds, t0 = 100_000) {
  kinds.forEach(([kind, id], i) => timeline.add(event(kind, id, i * 500), t0 + i * 500 + 500 + SLOT_REPORT_LAG_MS));
  return t0;
}

test('slots land on the wall clock where their audio was', () => {
  const t = new SpeakerTimeline();
  const slot = t.add(event(SPEAKER_KIND.wearer, 0, 7000), 50_000);
  assert.equal(slot.endMs, 50_000 - SLOT_REPORT_LAG_MS);
  assert.equal(slot.startMs, slot.endMs - 500);
  assert.deepEqual([slot.angleDegrees, slot.ssr, slot.confidence], [-10, 3, 0.6]);
});

test('between() names the speaker with most of the speech, and the wearer share', () => {
  const t = new SpeakerTimeline();
  const t0 = fill(t, [[1, 0], [1, 0], [1, 0], [2, 1], [2, 1], [0, 0], [0, 0]]);
  const span = t.between(t0, t0 + 3500);
  assert.equal(span.who, 'wearer');
  assert.ok(Math.abs(span.share - 0.6) < 1e-9);
  assert.ok(Math.abs(span.wearerShare - 0.6) < 1e-9);
  assert.equal(span.speechMs, 2500);
  const other = t.between(t0 + 1500, t0 + 2500);
  assert.deepEqual([other.who, other.id, other.share], ['other', 1, 1]);
  assert.equal(t.between(t0 + 2500, t0 + 3500), null); // only silence
  assert.equal(t.between(t0 + 90_000, t0 + 91_000), null);
});

test('current() is the latest speech while it is recent, not silence and not stale', () => {
  const t = new SpeakerTimeline();
  const t0 = fill(t, [[2, 2], [0, 0]]);
  const lastEnd = t0 + 500; // the speech slot's wall end
  assert.equal(t.current(lastEnd + 800).id, 2);
  assert.equal(t.current(lastEnd + 10_000), null);
  assert.equal(new SpeakerTimeline().current(1), null);
});

test('old slots are dropped and kinds map to what apps are told', () => {
  const t = new SpeakerTimeline();
  t.add(event(1, 0, 0), 1_000);
  t.add(event(2, 1, 0), 1_000 + SPEAKER_HISTORY_MS + 5_000);
  assert.equal(t.between(0, 10_000), null);
  assert.deepEqual([1, 2, 3, 0, 9].map(speakerWho), ['wearer', 'other', 'unknown', null, null]);
});

test('the kind codes match the Kotlin SpeakerKind', () => {
  const fs = require('node:fs');
  const kotlin = fs.readFileSync('native/kotlin/shared/src/commonMain/kotlin/com/faceclaw/app/audio/SpeakerTracker.kt', 'utf8');
  for (const [name, value] of Object.entries(SPEAKER_KIND)) {
    assert.match(kotlin, new RegExp(`const val ${name.toUpperCase()} = ${value}\\b`));
  }
  const session = fs.readFileSync('native/kotlin/shared/src/commonMain/kotlin/com/faceclaw/app/audio/SpeakerTrackSession.kt', 'utf8');
  assert.match(session, new RegExp(`HOP_SAMPLES = SAMPLE_RATE / 2`)); // SLOT_REPORT_LAG_MS is one hop
  assert.equal(SLOT_REPORT_LAG_MS, 500);
});
