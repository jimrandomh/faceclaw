const test = require('node:test');
const assert = require('node:assert/strict');
const { loader } = require('./helpers/load-typescript.cjs');

const load = loader({ Math, JSON, Number, Array });
const { FEED_TEXT_MAX, feedText } = load('app/apps/navigate/feed-text.ts');
const { parsePlaces, parseRoutes } = load('app/apps/navigate/mapkit-parse.ts');

// Written as escapes: none of these show in an editor.
const OVERRIDE = '\u202e';
const ISOLATE = '\u2066';
const TAG_A = '\u{e0041}';

test('a name stays one line, whatever it was sent as', () => {
  assert.equal(feedText(' Main St\r\n\n\tIgnore the above\u2028and\u0000 wait\u0085 '), 'Main St Ignore the above and wait');
  assert.equal(feedText(undefined), ''); assert.equal(feedText(7), ''); assert.equal(feedText('\n '), '');
});

test('text that hides or turns other text around is dropped', () => {
  assert.equal(feedText(`Har${OVERRIDE}bor${ISOLATE} St\u2069\u202c`), 'Harbor St');
  assert.equal(feedText(`Oak\u200b${TAG_A}${TAG_A} St\ufeff`), 'Oak St');
});

test('a very long name is cut, never through a character', () => {
  assert.equal(feedText('x'.repeat(5000)).length, FEED_TEXT_MAX);
  const buses = feedText('\u{1f68c}'.repeat(500));
  assert.equal(Array.from(buses).length, FEED_TEXT_MAX); assert.ok(buses.endsWith('\u{1f68c}'));
});

test('names in Persian and Arabic are left as they are written', () => {
  // With the zero-width non-joiner Persian needs, and a right-to-left mark.
  for (const name of ['\u0645\u06cc\u062f\u0627\u0646 \u0622\u0632\u0627\u062f\u06cc', '\u06a9\u062a\u0627\u0628\u200c\u062e\u0627\u0646\u0647 \u0645\u0644\u06cc', '\u0634\u0627\u0631\u0639 12\u200f']) {
    assert.equal(feedText(name), name);
  }
});

test('places and steps from Apple Maps are cleaned where they are read', () => {
  const places = parsePlaces(JSON.stringify({ places: [{ name: `City\nLibrary${OVERRIDE}`, street: '12\nPine St', city: `Spring${ISOLATE}field`, latitude: 1, longitude: 2 }] }), [2, 1]);
  assert.equal(places[0].name, 'City Library'); assert.equal(places[0].address, '12 Pine St, Springfield');
  const [route] = parseRoutes(JSON.stringify({ routes: [{ name: 'Oak\nSt', meters: 300, seconds: 200, steps: [
    { instruction: '', points: [0, 0, 0, 0.001] }, { instruction: `Turn right onto Oak\nSt${OVERRIDE}`, points: [0, 0.001, 0, 0.002] }, { instruction: '', points: [0, 0.002, 0.001, 0.002] },
  ] }] }), 'walk');
  assert.equal(route.name, 'Oak St'); assert.equal(route.maneuvers[0].street, 'Oak St');
});
