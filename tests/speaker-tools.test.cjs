const test = require('node:test');
const assert = require('node:assert/strict');
const { loader } = require('./helpers/load-typescript.cjs');

const timelineModule = loader()('app/native/speaker-timeline.ts');

function setup(timeline) {
  const tools = new Map();
  const registry = { registerSystemTool: (spec, handler) => tools.set(spec.name, handler) };
  const mod = loader({}, {
    '../native/voice-control': { voiceControlBridge: { speakers: null } },
    './tool-registry': { toolRegistry: registry },
  })('app/assistant/speaker-tools.ts');
  mod.registerSpeakerTools(registry, () => timeline, () => 100000);
  return tools;
}

// One 500 ms slot ending `agoMs` before the fake clock (100000), reported 500 ms after its end.
function say(line, kind, id, agoMs) {
  line.add({ kind, id, startMs: 0, endMs: 500, confidence: 0.8, angle: 0, ssr: 0 }, 100000 - agoMs + 500);
}

test('without tracking both tools say how to turn it on', () => {
  const tools = setup(null);
  for (const name of ['speakers.who_is_speaking', 'speakers.recent_turns']) {
    const result = tools.get(name)({});
    assert.equal(result.ok, false);
    assert.match(result.error, /Transcribe, Translate or Teleprompter/);
  }
});

test('who_is_speaking names the wearer, another person or nobody, never a saved name', () => {
  const line = new timelineModule.SpeakerTimeline();
  const tools = setup(line);
  assert.equal(tools.get('speakers.who_is_speaking')({}).content, 'Nobody is speaking right now.');
  say(line, 2, 2, 500);
  assert.equal(tools.get('speakers.who_is_speaking')({}).content, 'another person (2) is speaking.');
  say(line, 1, 0, 0);
  assert.equal(tools.get('speakers.who_is_speaking')({}).content, 'you (the wearer) is speaking.');
});

test('recent_turns merges a speaker\'s slots into turns and keeps them in order', () => {
  const line = new timelineModule.SpeakerTimeline();
  const tools = setup(line);
  assert.equal(tools.get('speakers.recent_turns')({}).content, 'Nobody spoke in the last 5 minutes.');
  for (const ago of [30000, 29500, 29000]) say(line, 1, 0, ago); // wearer, 1.5 s
  for (const ago of [28000, 27500]) say(line, 2, 1, ago); // another person, 1 s
  say(line, 1, 0, 10000); // wearer again
  const result = tools.get('speakers.recent_turns')({ minutes: 2 });
  assert.deepEqual(result.content.split('\n'), [
    'you (the wearer): started 31 s ago, 2 s of speech',
    'another person (1): started 29 s ago, 1 s of speech',
    'you (the wearer): started 11 s ago, 1 s of speech',
  ]);
  assert.equal(tools.get('speakers.recent_turns')({ minutes: 0.4 }).content.split('\n').length, 3, 'minutes are clamped to at least 1');
});

test('recent_turns says when it shows only the latest turns', () => {
  const line = new timelineModule.SpeakerTimeline();
  const tools = setup(line);
  for (let i = 0; i < 40; i++) {
    say(line, i % 2 === 0 ? 1 : 2, 1, 60000 - i * 1000); // alternating speakers: 40 turns in the last minute
  }
  const lines = tools.get('speakers.recent_turns')({ minutes: 2 }).content.split('\n');
  assert.equal(lines.length, 31);
  assert.equal(lines[30], '(Only the latest 30 of 40 turns are shown.)');
});
