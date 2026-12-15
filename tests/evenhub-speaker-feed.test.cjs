const test = require('node:test');
const assert = require('node:assert/strict');
const { loader } = require('./helpers/load-typescript.cjs');

function setup() {
  const calls = [];
  const bridge = {
    handler: null,
    onSpeaker(fn) { this.handler = fn; return () => { this.handler = null; calls.push('off'); }; },
  };
  const mod = loader({}, {
    '../../native/speaker-auto': {
      startAutoSpeakerTracking: (_bridge, holder) => { calls.push(`start:${holder}`); return ''; },
      stopAutoSpeakerTracking: (_bridge, holder) => { calls.push(`stop:${holder}`); },
    },
    '../../native/voice-control': { voiceControlBridge: bridge },
  })('app/apps/evenhub/speaker-feed.ts');
  return { mod, bridge, calls };
}

const slot = (kind, id) => ({ kind, id, startMs: 1000, endMs: 1500, confidence: 0.7, angleDegrees: 12, ssr: 3 });

test('readings carry who, which other voice and times, and nothing else', () => {
  const { mod } = setup();
  assert.deepEqual(JSON.parse(JSON.stringify(mod.toSpeakerReading(slot(2, 3)))), { who: 'other', id: 3, startMs: 1000, endMs: 1500, confidence: 0.7 });
  assert.equal(mod.toSpeakerReading(slot(1, 0)).who, 'wearer');
  assert.equal(mod.toSpeakerReading(slot(0, 0)).who, 'silence');
  assert.equal(mod.toSpeakerReading(slot(3, 0)).who, 'unknown');
});

test('the feed starts tracking once, delivers only while in front, and stops tracking when it ends', () => {
  const { mod, bridge, calls } = setup();
  const got = [];
  let front = true;
  const feed = new mod.EvenHubSpeakerFeed('evenhub:com.example', (r) => got.push(r.who), () => front, bridge);
  assert.equal(feed.start(), '');
  feed.start();
  assert.deepEqual(calls, ['start:evenhub:com.example#1']);
  bridge.handler(slot(1, 0));
  front = false;
  bridge.handler(slot(2, 1));
  front = true;
  bridge.handler(slot(2, 1));
  assert.deepEqual(got, ['wearer', 'other']);
  feed.stop();
  feed.stop();
  assert.deepEqual(calls, ['start:evenhub:com.example#1', 'off', 'stop:evenhub:com.example#1']);
  assert.equal(feed.active, false);
});
