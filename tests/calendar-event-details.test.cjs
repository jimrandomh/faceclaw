// Calendar: a tap opens the selected event with its text whole.
const test = require('node:test');
const assert = require('node:assert/strict');
const { shellEnv } = require('./helpers/shell-env.cjs');
const { bordered } = require('./helpers/viewport.cjs');

const HOUR_MS = 60 * 60 * 1000;
const start = Date.now() + HOUR_MS;
const event = (id, title, location = '') => ({ id, title, location, startMs: start, endMs: start + HOUR_MS, allDay: false, calendarName: 'Home' });
const LONG_TITLE = 'Quarterly planning with the design, support and field teams, and a review of everything left over from last time';
const ADDRESS = 'Room 12, Second Floor, Community Center, 100 Main St, Springfield, next to the library and behind the old station';

function calendar(events, permission = true) {
  const { load, makeInputEvent } = shellEnv({ native: {
    'native/calendar': { readUpcomingEvents: () => events, getCalendarReadState: () => 'ready' },
    'native/calendar-permissions': { hasCalendarPermission: () => permission },
  } });
  const { CalendarLayer } = load('apps/calendar/calendar');
  const { GrayImage } = load('graphics/image');
  const pushed = [];
  let requests = 0;
  const ctx = { stack: { getBaseSize: () => bordered(576, 288), isFocused: () => true, push: (layer) => pushed.push(layer) } };
  const layer = new CalendarLayer(() => { requests++; });
  const textsOf = (painted) => {
    const texts = [];
    const drawText = GrayImage.prototype.drawText;
    GrayImage.prototype.drawText = function (font, x, y, text, value) { texts.push(text); return drawText.call(this, font, x, y, text, value); };
    try { painted.paint(ctx); } finally { GrayImage.prototype.drawText = drawText; }
    return texts;
  };
  return { layer, pushed, textsOf, requests: () => requests, send: (type) => layer.handleInput(makeInputEvent({ type, source: 'ring' }), ctx) };
}

test('a tap shows a long title and address that the row cuts off', () => {
  const { layer, pushed, textsOf, send } = calendar([event(1, 'Lunch'), event(2, LONG_TITLE, ADDRESS)]);
  assert.ok(!textsOf(layer).join(' ').includes(LONG_TITLE), 'the list cuts it to one line');
  send('scroll-down');
  send('click');
  assert.equal(pushed.length, 1);
  const whole = textsOf(pushed[0]).join(' ').replace(/\s+/g, ' ');
  assert.ok(whole.includes(LONG_TITLE), whole);
  assert.ok(whole.includes(ADDRESS), whole);
  assert.match(whole, /Today|Tomorrow/);
});

test('an event without a title still opens', () => {
  const { pushed, textsOf, send } = calendar([event(1, '')]);
  send('click');
  assert.ok(textsOf(pushed[0]).some((text) => text.includes('(untitled)')));
});

test('a tap opens nothing without events, and asks for permission without it', () => {
  const empty = calendar([]);
  empty.send('click');
  assert.equal(empty.pushed.length, 0);
  const locked = calendar([event(1, 'Lunch')], false);
  locked.send('click');
  assert.equal(locked.pushed.length, 0);
  assert.equal(locked.requests(), 1);
});
