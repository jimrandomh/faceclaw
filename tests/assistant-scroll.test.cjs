// The assistant overlay: swipes go through a reply longer than its box.
const test = require('node:test');
const assert = require('node:assert/strict');
const { shellEnv } = require('./helpers/shell-env.cjs');

const { load, makeInputEvent } = shellEnv();
const { AssistantLayer } = load('ui/shell/assistant');
const { GrayImage } = load('graphics/image');

const LINE_COUNT = 40;
/** One word a line, so that each line on screen names its place in the reply. */
const longReply = Array.from({ length: LINE_COUNT }, (_, index) => `line${index}`).join('\n');

function overlay(reply) {
  const calls = [];
  const layer = new AssistantLayer({ requestRender() {} }, {
    onFollowUp: () => calls.push('follow-up'), onCancel: () => calls.push('cancel'), onClose: () => calls.push('close'),
  });
  layer.startTurn();
  layer.onTextDelta(reply, reply);
  const paint = () => {
    const drawn = [];
    const image = new GrayImage(640, 480, 0);
    const drawText = image.drawText;
    image.drawText = function (usedFont, x, y, text, value) { drawn.push(text); return drawText.call(this, usedFont, x, y, text, value); };
    layer.paint({}, () => image);
    const lines = drawn.filter((text) => /^line\d+$/.test(text)).map((text) => Number(text.slice(4)));
    return { first: lines[0], last: lines.at(-1), header: drawn.find((text) => text.includes('scroll')) ?? '' };
  };
  const send = (type) => { layer.handleInput(makeInputEvent({ type, source: 'ring' }), {}); return paint(); };
  return { layer, paint, send, calls };
}

test('a long reply opens on its end, and swipes go back to its start', () => {
  const { layer, paint, send } = overlay(longReply);
  layer.onTurnDone();
  const end = paint();
  assert.equal(end.last, LINE_COUNT - 1);
  assert.ok(end.header.includes('scroll'), 'the header says it scrolls');
  assert.equal(send('scroll-up').first, end.first - 3);
  let view;
  for (let i = 0; i < LINE_COUNT; i++) view = send('scroll-up');
  assert.equal(view.first, 0);
});

test('swiping down passes the end of the reply and goes on into the menu', () => {
  const { layer, paint, send, calls } = overlay(longReply);
  layer.onTurnDone();
  const end = paint();
  send('scroll-up');
  assert.deepEqual(send('scroll-down'), end);
  send('scroll-down');
  send('click');
  assert.deepEqual(calls, ['follow-up']);
});

test('the reply can be read back while it still streams, and stays put as it grows', () => {
  const { layer, paint, send } = overlay(longReply);
  paint();
  const back = send('scroll-up');
  layer.onTextDelta('', `${longReply}\nline${LINE_COUNT}\nline${LINE_COUNT + 1}`);
  assert.equal(paint().first, back.first);
});

test('a reply that fits leaves swipes to the menu and shows no hint', () => {
  const { layer, paint, send, calls } = overlay('line0');
  layer.onTurnDone();
  assert.equal(paint().header, '');
  send('scroll-down');
  send('click');
  assert.deepEqual(calls, ['follow-up']);
});

test('a follow-up starts from the end again', () => {
  const { layer, paint, send } = overlay(longReply);
  layer.onTurnDone();
  paint();
  send('scroll-up');
  layer.startTurn();
  layer.onTextDelta(longReply, longReply);
  assert.equal(paint().last, LINE_COUNT - 1);
});
