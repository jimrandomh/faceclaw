// The Teleprompter as it is used: the list, reading along with a voice or by
// itself, and every gesture on the way.
const test = require('node:test');
const assert = require('node:assert/strict');
const { teleprompter } = require('./helpers/teleprompter.cjs');

const LINES = ['Alpha bravo charlie delta.', '', 'Echo foxtrot golf hotel.', 'India juliet kilo lima.', 'Mike november oscar papa.'];
const TEXT = LINES.join('\n');
const PATH = '/talk.txt';
const listening = { status: 'Listening...', listening: true };

/** A teleprompter with one phone file, opened. */
async function reading(t, { text = TEXT, settings = {}, files, ...rest } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_800_000_000_000 });
  const contents = files ?? { [PATH]: text };
  const recents = Object.keys(contents).map((file, i) => ({ path: file, name: file.slice(file.lastIndexOf('/') + 1), openedMs: 100 - i }));
  const app = teleprompter({ ...rest, settings: { 'teleprompter.recents': JSON.stringify(recents), ...settings }, native: {
    'native/file-access': { appFilesDirPath: () => '/none', readBinaryFile: () => null, writeBinaryFile: () => true, deletePathRecursively() {}, readTextFile: (file) => contents[file] ?? null },
  } });
  t.after(() => app.close());
  await app.send('click');
  const reader = app.top();
  /** What the glasses show: text by brightness, the footer apart. */
  const shown = () => {
    const draws = [], image = app.load('graphics/image').GrayImage.prototype, original = image.drawText;
    image.drawText = function (font, x, y, textDrawn, value) { draws.push({ x, y, text: textDrawn, value }); return original.call(this, font, x, y, textDrawn, value); };
    try { app.app.stack.paint(); } finally { image.drawText = original; }
    const footerY = Math.max(...draws.map((draw) => draw.y));
    const at = (value) => draws.filter((draw) => draw.y !== footerY && draw.value === value).map((draw) => draw.text).join(' ');
    return { past: at(90), current: at(255), upcoming: at(190), footer: draws.filter((draw) => draw.y === footerY).sort((a, b) => a.x - b.x).map((draw) => draw.text).filter(Boolean), draws };
  };
  shown();
  return { ...app, reader, shown, tick: (ms) => t.mock.timers.tick(ms), place: () => JSON.parse(app.values.get('teleprompter.places') ?? '[]')[0] };
}
/** The reader's own entries of the context menu, whose first row leads to the System column. */
const menu = (app) => app.top().app.items.slice(1).map((item) => item.label);
async function choose(app, label) {
  await app.send('short-then-long-press');
  const at = menu(app).indexOf(label);
  assert.notEqual(at, -1, `${label} in ${menu(app)}`);
  for (let i = 0; i <= at; i++) await app.send('scroll-down');
  await app.send('click');
}

test('opening a script listens at once, on the whole panel', async (t) => {
  const app = await reading(t);
  assert.deepEqual(app.captures, ['start']);
  const { width, height } = app.app.stack.getBaseSize();
  assert.deepEqual([width, height], [640, 480]);
  assert.deepEqual(app.sizes.at(-1).width, 640);
  assert.ok(app.app.window.keepsScreenOn());
  const { current, past, upcoming } = app.shown();
  assert.equal(current, 'Alpha');
  assert.equal(past, '');
  assert.match(upcoming, /^bravo charlie delta\. Echo/);
});

test('the script follows the voice, and says how it is doing', async (t) => {
  const app = await reading(t);
  app.voice.status({ status: 'Starting microphone...', notListening: 'starting' });
  assert.equal(app.shown().footer[0], 'Starting microphone...');
  app.voice.status(listening);
  assert.deepEqual(app.shown().footer, ['Listening', '10 s']);
  app.voice.say('alpha bravo');
  assert.equal(app.shown().past, 'Alpha bravo');
  assert.equal(app.shown().current, 'charlie');
  app.voice.say('alpha bravo charlie delta', true);
  app.voice.say('well as I was saying');
  assert.equal(app.shown().current, 'Echo');
});

test('a tap pauses and goes on, and nothing moves in between', async (t) => {
  const app = await reading(t);
  app.voice.status(listening);
  app.voice.say('alpha bravo');
  await app.send('click');
  assert.deepEqual(app.captures, ['start', 'stop']);
  app.voice.say('alpha bravo charlie delta echo');
  assert.equal(app.shown().current, 'charlie');
  assert.equal(app.shown().footer[0], 'Paused');
  assert.deepEqual(app.place(), { key: `file:${PATH}`, position: 2, words: 16 });
  assert.ok(!app.app.window.keepsScreenOn(), 'paused, the display may turn off');
  await app.send('click');
  assert.deepEqual(app.captures, ['start', 'stop', 'start']);
});

test('up and down go a line back and forward, past blank lines, listening or not', async (t) => {
  const app = await reading(t);
  await app.send('scroll-down');
  assert.equal(app.shown().current, 'Echo');
  await app.send('scroll-down', 'scroll-down');
  assert.equal(app.shown().current, 'Mike');
  await app.send('scroll-down');
  assert.equal(app.shown().current, 'Mike');
  await app.send('click', 'scroll-up', 'scroll-up', 'scroll-up');
  assert.equal(app.shown().current, 'Alpha');
  await app.send('scroll-up');
  assert.equal(app.shown().current, 'Alpha');
  assert.equal(app.shown().footer[0], 'Paused');
});

test('up gets past lines without a word to say, and past a long address', async (t) => {
  const address = `https://example.com/${'abcdefghij'.repeat(12)}`;
  const app = await reading(t, { text: `First line\n---\nSecond line\n* * *\n\n…\nThird line\n${address}\nLast line\n---` });
  const seen = [];
  for (let i = 0; i < 4; i++) { await app.send('scroll-down'); seen.push(app.shown().current); }
  assert.deepEqual([seen[0], seen[1], seen[3]], ['Second', 'Third', 'Last']);
  assert.ok(address.startsWith(seen[2].split(' ')[0]) && seen[2], seen[2]);
  await app.send('scroll-down');
  assert.equal(app.shown().current, 'Last', 'there is no line to go to below it');
  const back = [];
  for (let i = 0; i < 4; i++) { await app.send('scroll-up'); back.push(app.shown().current); }
  assert.deepEqual([back[0], back[1], back[2], back[3]], [seen[2], 'Third', 'Second', 'First']);
});

test('taken to the end by mistake, it goes on listening and comes back', async (t) => {
  const words = Array.from({ length: 520 }, (_, i) => `q${(i + 36).toString(36)}`);
  // From within the words it used to look back over, and from farther away.
  for (const from of [468, 400]) {
    await t.test(`from word ${from}`, async (t) => {
      const app = await reading(t, { text: `${words.join(' ')} Thank you very much indeed everybody.`,
        settings: { 'teleprompter.places': JSON.stringify([{ key: `file:${PATH}`, position: from, words: 526 }]) } });
      app.voice.status(listening);
      app.voice.say('thank you very much indeed everybody', true);
      assert.deepEqual(app.shown().footer, ['End, still listening']);
      assert.deepEqual(app.captures, ['start']);
      assert.equal(app.place().position, from, 'not kept as finished yet');
      app.tick(30_000);
      app.voice.say(words.slice(from, from + 8).join(' '), true);
      assert.equal(app.shown().current, words[from + 8]);
      app.tick(120_000);
      assert.equal(app.shown().footer[0], 'Listening', 'back in the script it goes on');
    });
  }
});

test('at the end it stops listening after a while, and a tap starts over', async (t) => {
  const app = await reading(t);
  app.voice.status(listening);
  await app.send('scroll-down', 'scroll-down', 'scroll-down');
  app.voice.say('mike november oscar papa');
  assert.deepEqual(app.shown().footer, ['End, still listening']);
  assert.deepEqual(app.captures, ['start']);
  app.tick(60_000);
  assert.deepEqual(app.shown().footer, ['End']);
  assert.deepEqual(app.captures, ['start', 'stop']);
  assert.equal(app.place().position, 16);
  await app.send('click');
  assert.equal(app.shown().current, 'Alpha');
  assert.equal(app.captures.at(-1), 'start');
});

test('it goes on where it was, unless it was finished or rewritten', async (t) => {
  const app = await reading(t);
  await app.send('scroll-down', 'scroll-down', 'double-click');
  assert.equal(app.top().constructor.name, 'YieldAtRootLayer');
  assert.ok(app.app.stack.getBaseSize().width < 640, 'the window has its frame back');
  await app.send('click');
  assert.equal(app.shown().current, 'India');
  const { resumePosition, savePlace } = app.load('apps/teleprompter/script-places');
  assert.equal(resumePosition(`file:${PATH}`, 16), 8);
  assert.equal(resumePosition(`file:${PATH}`, 17), 8, 'a word was added');
  assert.equal(resumePosition(`file:${PATH}`, 40), 0, 'rewritten');
  savePlace('done', { position: 16, words: 16 });
  assert.equal(resumePosition('done', 16), 0);
  for (let i = 0; i < 100; i++) savePlace(`many ${i}`, { position: 1, words: 9 });
  assert.equal(JSON.parse(app.values.get('teleprompter.places')).length, 60);
  app.values.set('teleprompter.places', '{broken');
  assert.equal(resumePosition('done', 16), 0);
});

test('double tap and a swipe left go back to the list and let go of the microphone', async (t) => {
  for (const back of ['double-click', 'swipe-left']) {
    await t.test(back, async (t) => {
      const app = await reading(t);
      await app.shell.receiveInput(app.makeInputEvent({ type: back, source: back === 'swipe-left' ? 'watch' : 'right-arm' }));
      assert.equal(app.top().constructor.name, 'YieldAtRootLayer');
      assert.equal(app.captures.at(-1), 'stop');
      assert.equal(app.voice.listeners(), 0);
    });
  }
});

test('leaving for another app pauses, and the script is still there', async (t) => {
  const app = await reading(t);
  app.voice.status(listening);
  app.shell.focusWindow('other');
  assert.equal(app.captures.at(-1), 'stop');
  app.shell.focusWindow('teleprompter');
  assert.equal(app.top(), app.reader);
  assert.equal(app.shown().footer[0], 'Paused');
});

test('the display going off pauses, reading along or by itself, and with the menu open too', async (t) => {
  for (const [mode, open] of [['voice', false], ['scroll', false], ['voice', true]]) {
    await t.test(`${mode}${open ? ', menu open' : ''}`, async (t) => {
      const app = await reading(t, { settings: { 'teleprompter.mode': mode } });
      if (open) await app.send('short-then-long-press');
      app.app.window.setScreenOn(false);
      app.tick(600_000);
      if (mode === 'voice') assert.equal(app.captures.at(-1), 'stop');
      app.app.window.setScreenOn(true);
      if (open) await app.send('double-click');
      assert.equal(app.shown().footer[0], 'Paused');
      assert.match(app.shown().current, /^Alpha/);
    });
  }
});

test('by itself it goes a line at a time, at the speed shown, which up and down change', async (t) => {
  const app = await reading(t, { settings: { 'teleprompter.mode': 'scroll', 'teleprompter.wordsPerMinute': '120' } });
  assert.deepEqual(app.captures, []);
  assert.deepEqual(app.shown().footer, ['120 words/min', '10 s']);
  assert.equal(app.shown().current, 'Alpha bravo charlie delta.');
  const frames = app.frames();
  app.tick(1900);
  assert.equal(app.frames(), frames, 'nothing to draw within a line');
  app.tick(200);
  assert.equal(app.shown().current, 'Echo foxtrot golf hotel.');
  assert.equal(app.shown().past, 'Alpha bravo charlie delta.');
  // Twice as fast, after half the line.
  app.tick(900);
  for (let i = 0; i < 12; i++) await app.send('scroll-down');
  assert.equal(app.shown().footer[0], '240 words/min');
  app.tick(400);
  assert.equal(app.shown().current, 'Echo foxtrot golf hotel.');
  app.tick(200);
  assert.equal(app.shown().current, 'India juliet kilo lima.');
  for (let i = 0; i < 40; i++) await app.send('scroll-up');
  assert.equal(app.shown().footer[0], '60 words/min');
  for (let i = 0; i < 40; i++) await app.send('scroll-down');
  assert.equal(app.shown().footer[0], '300 words/min');
  app.tick(1000);
  app.tick(1000);
  assert.deepEqual(app.shown().footer, ['End']);
  app.tick(60_000);
  assert.deepEqual(app.shown().footer, ['End']);
});

test('paused while it goes by itself, up and down move a line, and it goes on from there', async (t) => {
  const app = await reading(t, { settings: { 'teleprompter.mode': 'scroll', 'teleprompter.wordsPerMinute': '120' } });
  await app.send('click');
  app.tick(60_000);
  assert.equal(app.shown().current, 'Alpha bravo charlie delta.');
  await app.send('scroll-down', 'scroll-down', 'click');
  app.tick(1900);
  assert.equal(app.shown().current, 'India juliet kilo lima.');
  app.tick(200);
  assert.equal(app.shown().current, 'Mike november oscar papa.');
});

test('the menu changes how it moves and its size, and restarts', async (t) => {
  const app = await reading(t);
  await app.send('scroll-down', 'short-then-long-press');
  assert.deepEqual(menu(app), ['Scroll by itself', 'Restart', 'Larger text']);
  await app.send('double-click');
  await choose(app, 'Scroll by itself');
  assert.equal(app.values.get('teleprompter.mode'), 'scroll');
  assert.equal(app.captures.at(-1), 'stop');
  assert.equal(app.shown().current, 'Echo foxtrot golf hotel.');
  await choose(app, 'Restart');
  assert.equal(app.shown().current, 'Alpha bravo charlie delta.');
  await choose(app, 'Larger text');
  assert.equal(app.values.get('teleprompter.textSize'), 'large');
  await choose(app, 'Follow my voice');
  assert.equal(app.captures.at(-1), 'start');
  await app.send('short-then-long-press');
  assert.ok(menu(app).includes('Smaller text'));
});

test('without a voice to follow it offers to scroll instead, this once, and says what is wrong', async (t) => {
  const app = await reading(t);
  const reason = 'Allow Microphone access for Faceclaw in iPhone Settings.';
  app.voice.status({ status: reason });
  assert.equal(app.shown().footer[0], reason);
  app.tick(15_000);
  assert.match(app.shown().footer[0], /^Allow Microphone access for Faceclaw .* Tap to scroll$/);
  await app.send('click');
  assert.equal(app.captures.at(-1), 'stop');
  assert.match(app.shown().footer[0], /words\/min/);
  await app.send('click');
  assert.equal(app.shown().footer[0], 'Paused');
  assert.equal(app.values.get('teleprompter.mode'), undefined, 'next time it listens again');
});

test('a microphone that comes back is followed again, however long it was gone', async (t) => {
  const app = await reading(t);
  app.voice.status(listening);
  app.voice.status({ status: 'Waiting for the glasses...' });
  app.tick(16_000);
  assert.equal(app.shown().footer[0], 'Waiting for the glasses... Tap to scroll');
  assert.deepEqual(app.captures, ['start'], 'still asked for');
  app.voice.status(listening);
  assert.equal(app.shown().footer[0], 'Listening');
  app.voice.say('alpha bravo');
  assert.equal(app.shown().current, 'charlie');
  await app.send('click');
  assert.equal(app.shown().footer[0], 'Paused');
});

test('a silent speaker is waited for as long as the microphone works', async (t) => {
  const app = await reading(t);
  app.voice.status({ status: 'Starting microphone...', notListening: 'starting' });
  app.tick(10_000);
  app.voice.status(listening);
  app.tick(3_600_000);
  assert.equal(app.shown().footer[0], 'Listening');
});

test('a script with nothing to say does nothing', async (t) => {
  const app = await reading(t, { text: ' \n — \n' });
  assert.deepEqual(app.captures, []);
  assert.deepEqual(app.shown().footer, ['Nothing to read']);
  await app.send('click', 'scroll-down', 'scroll-up');
  assert.deepEqual(app.captures, []);
});

test('a very long script opens and moves', async (t) => {
  const app = await reading(t, { text: 'word and another thing. '.repeat(25_000) });
  await app.send('scroll-down', 'scroll-down');
  app.voice.say('word and another thing');
  assert.match(app.shown().footer.at(-1), /^\d+ min$/);
});

test('moving by hand is kept on pausing or leaving, not line by line', async (t) => {
  const app = await reading(t, { text: Array.from({ length: 12 }, (_, i) => `line${i} two`).join('\n') });
  await app.send('scroll-down', 'scroll-down', 'scroll-down');
  assert.equal(app.place(), undefined);
  await app.send('double-click');
  assert.equal(app.place().position, 6);
});

test('opening a script puts it at the top of the list', async (t) => {
  const app = await reading(t, { files: { '/a.txt': 'one', '/b.txt': 'two', '/c.txt': 'three' } });
  await app.send('double-click');
  await app.send('scroll-down', 'scroll-down', 'click', 'double-click');
  assert.deepEqual(app.rows().slice(0, 3), ['c', 'a', 'b']);
  assert.equal(app.home.selectedItem.label, 'c');
});

test('files that would look the same show their folders', async (t) => {
  const app = await reading(t, { files: { '/work/speech.txt': 'one', '/work/speech.md': 'two', '/home/speech.md': 'three', '/home/other.md': 'four' } });
  await app.send('double-click');
  assert.deepEqual(app.rows().slice(0, 4).sort(), ['home/speech.md', 'other', 'work/speech.md', 'work/speech.txt']);
});

test('a file that is gone leaves the list, and says so', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const app = teleprompter({ settings: { 'teleprompter.recents': JSON.stringify([{ path: '/gone.txt', name: 'gone.txt', openedMs: 1 }]) } });
  t.after(() => app.close());
  assert.deepEqual(app.rows(), ['gone', 'Open a file']);
  await app.send('click');
  assert.deepEqual(app.alerts, ["Can't read gone"]);
  assert.deepEqual(app.rows(), ['Open a file']);
  assert.equal(app.home.selectedItem.label, 'Open a file');
});

test('the list shows how long each script is or how far it was read, and opened files can be cleared', async (t) => {
  const app = await reading(t);
  await app.send('scroll-down', 'double-click');
  const texts = [];
  const image = app.load('graphics/image').GrayImage.prototype, original = image.drawText;
  image.drawText = function (font, x, y, text, value) { texts.push(text); return original.call(this, font, x, y, text, value); };
  try { app.app.stack.paint(); } finally { image.drawText = original; }
  assert.ok(texts.includes('talk') && texts.includes('25%'), texts.join('|'));
  await choose(app, 'Clear opened files');
  assert.ok(!app.rows().includes('talk'));
});

test('a place kept by the version before this one still counts, until there is a newer one', async (t) => {
  const recents = JSON.stringify([{ path: PATH, name: 'talk.txt', openedMs: 1, position: 8 }]);
  const app = await reading(t, { settings: { 'teleprompter.recents': recents } });
  assert.equal(app.shown().current, 'India');
  await app.send('double-click', 'click');
  assert.equal(app.shown().current, 'India', 'opened again without moving');
  const { addRecentFile, getRecentFiles } = app.load('apps/teleprompter/recent-files');
  addRecentFile(PATH, 'talk.txt');
  assert.equal(getRecentFiles()[0].position, 8, 'picked again among the files');
  await app.send('scroll-up', 'double-click', 'click');
  assert.equal(app.shown().current, 'Echo');
});
