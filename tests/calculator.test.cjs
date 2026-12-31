/** The calculator: its keys, the questions it takes, and every way of reaching them. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { shellEnv, appLoader } = require('./helpers/shell-env.cjs');

const { answerLocally: askEngine, notationIn, questionAnswerer } = appLoader({})('apps/calculator/questions');
const answerLocally = (question, usesDegrees) => askEngine(question, usesDegrees)?.text ?? null;
const settle = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Questions that aren't sums

test('the engine answers what it is sure of, and keeps quiet otherwise', () => {
  assert.equal(answerLocally('2x+7=19', false), 'x = 6');
  assert.equal(answerLocally('solve x squared minus 5x plus 6 equals 0', false), 'x = 2,  x = 3');
  assert.equal(answerLocally('is 91 prime', false), '91 is not prime');
  assert.equal(answerLocally('sine of 30 degrees', false), '0.5');
  assert.equal(answerLocally('sine of 30', true), '0.5');
  assert.notEqual(answerLocally('sine of 30', false), '0.5', 'radians unless Settings say degrees');
  for (const question of ['hello there', '1e30*1e30', '5 factorial', 'the hypotenuse of 3 and 4', 'graph it', 'explain it', 'clear', 'call mom', '3.5k more']) {
    assert.equal(answerLocally(question, false), null, question);
  }
});

test('inequalities, expressions and equations without an answer are answered too', () => {
  for (const [question, answer] of Object.entries({
    '2x + 3 > 7': 'x > 2', 'simplify 2x + 3x': '5*x', '2x - 3': '2*x - 3', 'x^2 + 1 = 0': 'No real solution', 'x^2 = 2': 'x = 1/2*sqrt(8),  x = (-1/2)*sqrt(8)',
    '4! / 2!': '12', '52! / (5! * 47!)': '2598960', '0x = 5': 'No solution',
  })) assert.equal(answerLocally(question, false), answer, question);
  // Read as letters times each other, or with two unknowns: nothing it can be sure of.
  for (const question of ['5 apples plus 3', '48 plus 15 percent tip divided by 2', 'x + y = 3']) assert.equal(answerLocally(question, false), null, question);
});

test('a model only puts the question as a sum, and is asked last', async () => {
  const asked = [];
  const answer = questionAnswerer(async (question) => { asked.push(question); return '```\n1000 * 1.05^3\n```'; }, () => false);
  assert.equal((await answer('is 91 prime')).text, '91 is not prime');
  assert.deepEqual(asked, []);
  assert.deepEqual(await answer('a thousand at five percent for three years'), { text: '1000 * 1.05^3', reading: null, isSum: true });
  assert.equal((await questionAnswerer(async () => '3x = 12', () => false)('what times three is a dozen')).text, 'x = 4');
  for (const reply of [null, '', 'none', 'None.', 'I am sorry, I cannot help with that.', `The answer is 5 ${'because '.repeat(30)}`]) {
    assert.equal(notationIn(reply), null, String(reply));
  }
});

// ---------------------------------------------------------------------------
// The keys

function model({ answer = async () => null, settings = {} } = {}) {
  const env = shellEnv({ settings });
  const { CalculatorModel, HISTORY_KEY } = env.load('apps/calculator/calculator-model');
  const { numberLine } = env.load('apps/calculator/sum');
  const calculator = new CalculatorModel(answer);
  const display = () => {
    const shown = calculator.answer;
    return [calculator.sumLine, shown === null ? '' : shown.kind === 'words' ? shown.text : numberLine(shown.number) + shown.unit];
  };
  const press = (keys) => { for (const key of Array.isArray(keys) ? keys : keys) calculator.press(key === '<' ? 'backspace' : key === '(' || key === ')' ? '( )' : key); return display(); };
  return { calculator, press, display, env, HISTORY_KEY, fresh: () => new CalculatorModel(answer) };
}

test('the answer is there with every key', () => {
  const { press } = model();
  assert.deepEqual(press(''), ['', '0']);
  assert.deepEqual(press('45'), ['', '45']);
  assert.deepEqual(press('×'), ['45 ×', '45']);
  assert.deepEqual(press('1'), ['45 × 1', '45']);
  assert.deepEqual(press('2'), ['45 × 12', '540']);
  assert.deepEqual(press('+'), ['45 × 12 +', '540']);
  assert.deepEqual(press('9'), ['45 × 12 + 9', '549']);
  assert.deepEqual(press('='), ['45 × 12 + 9 =', '549']);
});

test('keys do the sensible thing in the wrong order', () => {
  const cases = [
    ['007', '', '7'], ['0.50', '', '0.50'], ['1..2', '', '1.2'], ['.5', '', '0.5'], ['1234567', '', '1,234,567'], ['+5', '', '5'], ['×÷=', '', '0'],
    ['5+×2', '5 × 2', '10'], ['5×−2', '5 × −2', '−10'], ['5×−+2', '5 + 2', '7'], ['5−−2', '5 − 2', '3'], ['−5+2', '−5 + 2', '−3'], ['−', '', '−'], ['−5', '', '−5'], ['−.5', '', '−0.5'], ['−1234', '', '−1,234'],
    ['(2+3)×4', '(2 + 3) × 4', '20'], ['2(3', '2 × (3', '6'], ['(2)3', '(2) × 3', '6'], ['50%2', '50% × 2', '1'], ['((2+3', '((2 + 3', '5'],
    ['200+10%', '200 + 10%', '220'], ['5%', '5%', '0.05'], ['%', '', '0'], ['12<', '', '1'], ['12<<<', '', '0'], ['5+<', '', '5'], ['12+3C', '', '0'],
    ['5÷0', '5 ÷ 0', "Can't divide by zero"], ['5÷0.', '5 ÷ 0.', ''], ['5÷0.5', '5 ÷ 0.5', '10'], ['5÷0=', '5 ÷ 0', "Can't divide by zero"], ['5÷0<2', '5 ÷ 2', '2.5'],
    ['5+3+=', '5 + 3 =', '8'], ['(5+3=', '(5 + 3) =', '8'], ['5=', '', '5'],
  ];
  for (const [keys, sum, answer] of cases) assert.deepEqual(model().press(keys), [sum, answer], keys);
});

test('after an answer: a digit starts over, an operator goes on, backspace takes the sum up again', () => {
  assert.deepEqual(model().press('5+3=2'), ['', '2']);
  assert.deepEqual(model().press('5+3=×2'), ['8 × 2', '16']);
  assert.deepEqual(model().press('5+3=<4'), ['5 + 4', '9']);
  assert.deepEqual(model().press('1÷3=×3='), ['0.3333333333 × 3 =', '1'], 'exact however it was shown');
  assert.deepEqual(model().press('1−3=%'), ['−2%', '−0.02']);
  assert.deepEqual(model().press('5+3==='), ['5 + 3 =', '8']);
  assert.deepEqual(model().press('5+3=×<<'), ['', '0'], 'an answer goes in one');
});

test('a key held down stops somewhere', () => {
  const { press, display } = model();
  press('9'.repeat(500));
  assert.ok(display()[1].length < 100);
  assert.deepEqual(model().press('('.repeat(300)).length, 2);
});

test('earlier answers are kept, for the next time too, and can be used again', () => {
  const m = model();
  m.press('1÷3='); m.press('C'); m.press('2+2C'); m.press('7C'); m.press('5÷0C'); m.press('6+C');
  assert.deepEqual(m.calculator.earlierSums.map(({ sum, answer }) => [sum, answer]), [['2 + 2', '4'], ['1 ÷ 3', '0.3333333333']]);
  const next = m.fresh();
  assert.equal(next.earlierSums.length, 2);
  next.press('6'); next.press('×'); next.reuse(next.earlierSums[1]);
  assert.equal(next.sumLine, '6 × 0.3333333333');
  assert.equal(next.answer.number.digits, '2', 'exactly a third');
  next.press('=');
  assert.equal(next.earlierSums.length, 2, 'the one standing there is not among the earlier ones');
  next.reuse(next.earlierSums[0]);
  assert.equal(next.answer.number.digits, '4', 'after an answer it starts a new sum');
  next.clearHistory();
  assert.equal(m.fresh().hasHistory, false);
});

test('a history that went wrong is no history', () => {
  for (const stored of ['', 'x', '{}', '[null]', '[{}]', '[{"sum":"1","answer":"1","n":"1","d":"0"}]', '[{"sum":"1","answer":"1","n":"a","d":"1"}]']) {
    assert.equal(model({ settings: { 'calculator.history': stored } }).calculator.hasHistory, false, stored);
  }
  const m = model();
  for (let i = 0; i < 50; i++) m.press(`${i}+1=`);
  assert.equal(JSON.parse(m.env.values.get(m.HISTORY_KEY)).length, 30);
});

// ---------------------------------------------------------------------------
// Words and keys together

test('words are answered at once, and go on from what is there', async () => {
  const { calculator, press, display } = model();
  void calculator.say("what's 18 percent of 64");
  assert.deepEqual(display(), ['18% × 64 =', '11.52'], 'before anything is awaited');
  void calculator.say('times 2');
  assert.deepEqual(display(), ['11.52 × 2 =', '23.04']);
  void calculator.say('half of that');
  assert.deepEqual(display(), ['0.5 × 23.04 =', '11.52']);
  void calculator.say('100 plus 1');
  assert.deepEqual(display(), ['100 + 1 =', '101'], 'a whole sum starts over');
  assert.deepEqual(press('<5'), ['100 + 5', '105'], 'and the keys can correct it');
});

test('a sum begun with keys is finished by voice, and the other way round', async () => {
  const { calculator, press, display } = model();
  press('45×');
  void calculator.say('twelve');
  assert.deepEqual(display(), ['45 × 12 =', '540']);
  void calculator.say('100 minus');
  assert.deepEqual(display(), ['100 −', '100']);
  assert.deepEqual(press('1='), ['100 − 1 =', '99']);
  press('C10×');
  void calculator.say('2 plus 3');
  assert.deepEqual(display(), ['10 × (2 + 3) =', '50']);
  void calculator.say('clear');
  assert.deepEqual(display(), ['', '0']);
  assert.deepEqual(await calculator.say('times 2'), { ok: false, text: "Didn't understand" }, 'nothing to go on from');
});

test('units and percentages answer the question as it was put', () => {
  const { calculator, press, display } = model();
  void calculator.say('5 feet in cm');
  assert.deepEqual(display(), ['5 feet in cm', '152.4 cm']);
  assert.deepEqual(press('×2'), ['152.4 × 2', '304.8']);
  void calculator.say('70 kg to pounds');
  assert.deepEqual(display(), ['70 kg to pounds', '154.3236 lb']);
  assert.deepEqual(press('<'), ['', '0']);
});

test('a question it cannot read leaves the sum alone', async () => {
  const { calculator, press, display } = model();
  press('45×12');
  const reply = calculator.say('hello there');
  assert.deepEqual(display(), ['hello there', 'Working on it']);
  assert.deepEqual(await reply, { ok: false, text: "Didn't understand" });
  assert.deepEqual(display(), ['hello there', "Didn't understand"]);
  assert.deepEqual(press('<'), ['45 × 12', '540'], 'backspace only puts the message away');
  await calculator.say('hello there');
  assert.deepEqual(press('3'), ['45 × 123', '5,535']);
  await calculator.say('never mind');
  assert.deepEqual(display(), ['45 × 123', '5,535']);
});

test('a late answer never lands on another sum', async () => {
  const waiting = [], SUM = { text: '1000 * 1.05^3', reading: null, isSum: true };
  const { calculator, press, display } = model({ answer: () => new Promise((resolve) => waiting.push(resolve)) });
  let renders = 0;
  calculator.onChanged = () => { renders++; };
  const slow = calculator.say('a thousand at five percent for three years');
  press('7');
  waiting[0](SUM);
  await slow;
  assert.deepEqual([display(), renders], [['', '7'], 0]);
  const quick = calculator.say('a thousand at five percent for three years');
  waiting[1](SUM);
  assert.deepEqual(await quick, { ok: true, text: '1,000 × 1.05³ → 1,157.625' });
  assert.deepEqual([display(), renders], [['1,000 × 1.05³ =', '1,157.625'], 1], 'how it was understood shows');
});

test('a question is one of its own, whatever was left unfinished', async () => {
  const { calculator, press, display } = model();
  press('45×');
  void calculator.say('what is 15 percent of 240');
  assert.deepEqual(display(), ['15% × 240 =', '36']);
  void calculator.say("what's half of that");
  assert.deepEqual(display(), ['0.5 × 36 =', '18'], 'but it can be about the answer');
});

test('an answer in words is never taken for a sum', async () => {
  const answers = { 'how many times does 7 appear in pi': { text: '970 times', reading: '', isSum: false }, 'sine of 30': { text: '0.5', reading: 'sin(30) → 0.5', isSum: true } };
  const { calculator, display } = model({ answer: async (question) => answers[question] });
  await calculator.say('how many times does 7 appear in pi');
  assert.deepEqual(display(), ['how many times does 7 appear in pi', '970 times']);
  await calculator.say('2 plus 2');
  assert.deepEqual(display(), ['2 + 2 =', '4']);
  await calculator.say('sine of 30');
  await calculator.say('times 4');
  assert.deepEqual(display(), ['0.5 × 4 =', '2'], 'a number can be gone on from');
});

test('a sum longer than the calculator holds is refused, however it comes', async () => {
  const long = Array.from({ length: 40 }, () => '9').join(' + ');
  const { calculator, press, display } = model({ answer: async () => ({ text: long, reading: null, isSum: true }) });
  press('45×');
  assert.deepEqual(await calculator.say(long), { ok: false, text: "Didn't understand" });
  assert.deepEqual(await calculator.say('forty nines'), { ok: false, text: "Didn't understand" }, 'from a model');
  assert.deepEqual(press('<'), ['45 ×', '45'], 'the sum there is unharmed');
  press('C');
  for (let i = 0; i < 40; i++) await calculator.say(i % 2 ? 'nine' : 'plus nine plus');
  assert.ok(calculator.sum.length <= 60, 'nor does it grow bit by bit');
});

test('an answer that fails to come says so', async () => {
  const { calculator, display } = model({ answer: async () => { throw new Error('offline'); } });
  await calculator.say('something else');
  assert.deepEqual(display(), ['something else', "Didn't understand"]);
});

// ---------------------------------------------------------------------------
// The window: every way of putting something in

function opened({ settings = {} } = {}) {
  const transcripts = new Set(), microphone = [];
  const voiceControlBridge = {
    onTranscript: (listener) => { transcripts.add(listener); return () => transcripts.delete(listener); },
    onStatus: () => () => {}, onSpeechEnd: () => () => {}, cancelPushToTalk() {},
  };
  const env = shellEnv({ settings, native: { 'native/voice-control': { voiceControlBridge } } });
  env.load('graphics/ui-fonts').getUiFontSelection = () => ({ kind: 'bitmap', face: 'terminus' });
  const { createCalculatorAppWindow } = env.load('apps/calculator/calculator-app');
  const { noopLayerActions } = env.load('ui/layers');
  const actions = { ...noopLayerActions,
    startVoiceCapture: async () => { microphone.push('on'); }, stopVoiceCapture: async () => { microphone.push('off'); },
    startContinuousVoiceCapture: async () => { microphone.push('stays on'); }, stopContinuousVoiceCapture: async () => { microphone.push('no longer on'); } };
  let closed = false;
  const app = createCalculatorAppWindow({ actions, submitFrame: async () => {}, setSurfaceVisible() {}, removeSurface() {}, onClosed: () => { closed = true; } });
  env.shell.registerWindow(app.window);
  env.shell.focusWindow('calculator');
  app.window.setForeground(true);
  const top = () => app.stack.layers.at(-1);
  const layer = top();
  const from = (source) => async (...types) => { for (const type of types) await env.shell.receiveInput(env.makeInputEvent({ type, source })); };
  const { numberLine } = env.load('apps/calculator/sum');
  const answer = () => { const shown = layer.model.answer; return shown?.kind === 'words' ? shown.text : shown && numberLine(shown.number) + shown.unit; };
  const KEYS = ['789÷<', '456×%', '123−(', 'C0.+='];
  const place = (key) => { const row = KEYS.findIndex((keys) => keys.includes(key)); return [row, KEYS[row].indexOf(key)]; };
  return { env, app, layer, microphone, place, answer, arms: from('right-arm'), watch: from('watch'), ring: from('ring'),
    lit: () => layer.lit, key: () => KEYS[layer.row][layer.column], isClosed: () => closed,
    view: () => (top() === layer ? 'keypad' : top().constructor.name), problems: top,
    /** The app's own column of the open menu, without the row that switches columns. */
    menu: () => top().app.items.slice(1).map((item) => item.label),
    pick: async (label) => { await top().app.items.find((item) => item.label === label).onSelect({ stack: app.stack }); await settle(); },
    hear: (text, isFinal = true) => { for (const listener of [...transcripts]) listener({ text, isFinal }); } };
}

/** Enter keys one by one; returns how many inputs it took. */
async function enter(c, keys, way) {
  let inputs = 0;
  const send = async (from, type) => { await from(type); inputs++; };
  const shortest = (from, to, count) => { const down = (to - from + count) % count; return down <= count - down ? ['scroll-down', down] : ['scroll-up', count - down]; };
  for (const key of keys) {
    const [row, column] = c.place(key);
    if (way === 'swipes') {
      while (c.layer.row !== row) await send(c.watch, c.layer.row < row ? 'swipe-down' : 'swipe-up');
      while (c.layer.column !== column) await send(c.watch, c.layer.column < column ? 'swipe-right' : 'swipe-left');
      if (c.lit() === 'nothing') { await send(c.watch, 'swipe-up'); await send(c.watch, 'swipe-down'); }
      await send(c.watch, 'click');
    } else if (way === 'crown') {
      const [type, steps] = shortest(c.layer.row * 5 + c.layer.column, row * 5 + column, 20);
      for (let i = 0; i < steps; i++) await send(c.watch, type);
      await send(c.watch, 'click');
    } else {
      const [type, steps] = shortest(c.layer.row, row, 4);
      if (c.lit() === 'nothing' && steps === 0) { await send(c.arms, 'scroll-down'); await send(c.arms, 'scroll-up'); }
      for (let i = 0; i < steps; i++) await send(c.arms, type);
      await send(c.arms, 'click');
      const [across, columns] = shortest(c.layer.column, column, 5);
      for (let i = 0; i < columns; i++) await send(c.arms, across);
      await send(c.arms, 'click');
    }
  }
  return inputs;
}

test('any sum can be entered with four ways, with the crown, and with up, down and tap', async () => {
  for (const way of ['swipes', 'crown', 'arms']) {
    for (const [keys, answer] of [['45×12+9', '549'], ['64×18%', '11.52'], ['200+15%', '230'], ['3.5×12', '42'], ['1250÷4', '312.5']]) {
      const c = opened();
      const inputs = await enter(c, keys, way);
      assert.equal(c.answer(), answer, `${keys} by ${way}`);
      assert.ok(inputs <= keys.length * 6, `${keys} by ${way}: ${inputs}`);
    }
  }
});

test('a tap listens once while nothing is lit, and presses the key once one is', async () => {
  const c = opened();
  await c.arms('click');
  assert.deepEqual(c.microphone, ['on']);
  c.hear('45 times', false);
  c.hear('45 times 12');
  assert.equal(c.answer(), '540');
  c.hear('and something else');
  assert.equal(c.answer(), '540', 'only what was asked for');
  await c.watch('swipe-up');
  assert.deepEqual([c.lit(), c.key()], ['key', '8']);
  await c.watch('click');
  assert.equal(c.answer(), '8');
  assert.deepEqual(c.microphone, ['on', 'off']);
});

test('a tap, a double tap or "cancel" stops the listening and nothing else', async () => {
  for (const stop of [(c) => c.arms('click'), (c) => c.arms('double-click'), (c) => c.hear('never mind')]) {
    const c = opened();
    c.app.window.receiveTextInput('2+2');
    await c.arms('click');
    await stop(c);
    assert.deepEqual([c.microphone, c.answer(), c.env.shell.getFocus()], [['on', 'off'], '4', 'window']);
  }
});

test('listening all the time only answers what sounds like maths, and stops in the background', async () => {
  const c = opened({ settings: { 'calculator.listening': 'continuous' } });
  assert.deepEqual(c.microphone, ['stays on']);
  c.hear("I'll see you at four");
  assert.equal(c.answer(), '0');
  c.hear('what is two plus two');
  assert.equal(c.answer(), '4');
  c.app.window.setForeground(false);
  c.hear('what is two plus three');
  assert.equal(c.answer(), '4');
  c.app.window.setForeground(true);
  c.app.window.close();
  assert.deepEqual(c.microphone, ['stays on', 'no longer on', 'stays on', 'no longer on']);
});

test('while it listens all the time, the keypad says so', async (t) => {
  for (const [listening, isShown] of [['continuous', true], ['tap', false]]) {
    const c = opened({ settings: { 'calculator.listening': listening } });
    const { GrayImage } = c.env.load('graphics/image');
    const drawText = t.mock.method(GrayImage.prototype, 'drawText');
    for (const text of ['clear', '45 times 12', 'hello there']) {
      c.app.window.receiveTextInput(text); await settle();
      drawText.mock.resetCalls();
      c.layer.paint({ stack: c.app.stack });
      assert.equal(drawText.mock.calls.some((call) => call.arguments[3] === 'mic on'), isShown, `${listening}: ${text}`);
    }
    drawText.mock.restore();
  }
});

test('a sum begun with the arms can be finished by voice', async () => {
  const c = opened();
  await enter(c, '45×', 'arms');
  assert.equal(c.lit(), 'row');
  await c.arms('double-click');
  assert.deepEqual([c.lit(), c.env.shell.getFocus()], ['nothing', 'window']);
  await c.arms('click');
  c.hear('twelve');
  assert.equal(c.answer(), '540');
});

test('left of the keys are the earlier sums, and left of them the way out', async () => {
  const c = opened();
  c.app.window.receiveTextInput('2+2'); c.app.window.receiveTextInput('10/4'); c.app.window.receiveTextInput('6*7');
  await c.watch('swipe-left', 'swipe-left');
  assert.equal(c.lit(), 'history');
  await c.watch('swipe-down', 'swipe-down', 'swipe-down');
  await c.watch('click');
  assert.deepEqual([c.answer(), c.lit(), c.key()], ['4', 'key', '4']);
  await c.watch('swipe-left', 'swipe-right');
  assert.equal(c.lit(), 'key');
  await c.watch('swipe-left', 'double-click');
  assert.equal(c.lit(), 'key', 'back only leaves the earlier sums');
  await c.watch('swipe-left', 'swipe-left');
  assert.equal(c.env.shell.getFocus(), 'sidebar');
});

test('with nothing earlier, left of the keys is the way out', async () => {
  const c = opened();
  await c.watch('swipe-left', 'swipe-left');
  assert.equal(c.env.shell.getFocus(), 'sidebar');
});

test('the edges of the keypad hold', async () => {
  const c = opened();
  await c.watch(...Array(9).fill('swipe-up'), ...Array(9).fill('swipe-right'));
  assert.equal(c.key(), '<');
  await c.watch(...Array(9).fill('swipe-down'));
  assert.equal(c.key(), '=');
});

test('a double tap goes back a step: from the key to the rows, to nothing lit, then out, the sum kept', async () => {
  const c = opened();
  await c.arms('scroll-down', 'click', 'click');
  assert.equal(c.answer(), '2');
  await c.arms('click');
  assert.equal(c.lit(), 'key');
  await c.arms('double-click');
  assert.equal(c.lit(), 'row');
  await settle(5);
  await c.ring('double-click');
  assert.deepEqual([c.lit(), c.env.shell.getFocus()], ['nothing', 'window'], 'ready to speak again');
  await settle(5);
  await c.ring('double-click');
  assert.equal(c.env.shell.getFocus(), 'sidebar');
  c.env.shell.focusWindow('calculator');
  assert.equal(c.answer(), '2');
  await c.watch('swipe-up', 'double-click');
  assert.deepEqual([c.lit(), c.env.shell.getFocus()], ['nothing', 'window'], 'on the watch there are no rows to go back to');
});

test('coming back to a finished sum, it is ready to listen', async () => {
  const c = opened();
  await enter(c, '2+2=', 'swipes');
  assert.equal(c.lit(), 'key');
  await c.watch('double-click', 'click');
  assert.deepEqual([c.env.shell.getFocus(), c.lit(), c.answer()], ['window', 'nothing', '4']);
});

test('the menu has the earlier sums once there are any', async () => {
  const c = opened();
  await c.arms('short-then-long-press');
  assert.deepEqual(c.menu(), ['Explain', 'Graph', 'Calculator settings']);
  await c.arms('double-click');
  c.app.window.receiveTextInput('2+2'); c.app.window.receiveTextInput('3+3');
  await c.arms('short-then-long-press');
  assert.deepEqual(c.menu(), ['Explain', 'Graph', 'Earlier sums', 'Clear earlier sums', 'Calculator settings']);
  await c.pick('Earlier sums');
  assert.equal(c.lit(), 'history');
  await c.arms('click');
  assert.equal(c.answer(), '4');
  await c.arms('short-then-long-press');
  await c.pick('Clear earlier sums');
  await c.arms('short-then-long-press');
  assert.deepEqual(c.menu(), ['Explain', 'Graph', 'Calculator settings']);
});

test('Explain and Graph take up what stands on the keypad, and a double tap comes back', async () => {
  for (const [text, headline] of [['45 times 12 plus 9', '549'], ['2x + 7 = 19', 'x = 6']]) {
    const c = opened();
    c.app.window.receiveTextInput(text); await settle();
    const shown = c.answer();
    await c.arms('short-then-long-press');
    await c.pick('Explain');
    assert.equal(c.view(), 'CalculatorLayer');
    assert.ok(c.problems().coordinator.explanationSteps.length > 1);
    assert.equal(c.problems().coordinator.run('solve', '').text, headline);
    c.app.window.receiveTextInput('x squared minus 4'); await settle();
    assert.equal(c.view(), 'CalculatorLayer', 'what is said there stays there');
    await c.arms('double-click');
    assert.deepEqual([c.view(), c.answer()], ['keypad', shown]);
  }
});

test('"graph it" and "explain it" open the other view from the keypad', async () => {
  const c = opened();
  c.app.window.receiveTextInput('2x + 7 = 19'); await settle();
  await c.arms('click'); c.hear('graph it'); await settle();
  assert.equal(c.view(), 'CalculatorLayer');
  assert.notEqual(c.problems().coordinator.lastGraph, null);
  await c.arms('short-then-long-press');
  assert.deepEqual(c.menu(), ['Solve it', 'Explain it', 'Graph it', 'Clear', 'Calculator settings']);
});

test('the engine only gets sums it reads the same way', () => {
  const { calculator, press, env } = model();
  const problemFor = (keys) => { press('C'); press(keys); return calculator.problem; };
  assert.equal(problemFor('45×12−9÷3'), '45*12-9/3');
  assert.equal(problemFor('1÷3=×3='), '(1/3)*3');
  assert.equal(problemFor('5×−3+'), '5*-3');
  for (const keys of ['', '12']) assert.equal(problemFor(keys), null, keys);
  // The engine has no percentages of its own, so they are written out.
  const { MathSession, parseCommand } = env.load('apps/calculator/math/session');
  const engine = (problem) => new MathSession(false).execute(parseCommand(problem)).headline;
  for (const [keys, answer] of [['200+10%', '220'], ['200−15%', '170'], ['64×25%', '16'], ['100+10%+10%', '121'], ['10%+15%', '1/4'], ['(100+100)+50%', '300'], ['50%', '1/2'], ['2×(80−25%)', '120']]) {
    assert.equal(engine(problemFor(keys)), answer, keys);
  }
  for (const [text, answer] of [['the square root of 9 plus 1', '4'], ['the square root of 144', '12'], ['what percent of 80 is 20', '25'], ['5 feet in cm', '152.4'], ['20% off 80', '64']]) {
    void calculator.say(text);
    assert.equal(engine(calculator.problem), answer, text);
  }
});

test('a sum for the engine is as long as the sum, and comes to the same', () => {
  const { env } = model();
  const { engineSum, evaluateSum, fraction } = env.load('apps/calculator/sum');
  const { MathSession, parseCommand } = env.load('apps/calculator/math/session');
  const lengths = [5, 10, 15, 20].map((count) => engineSum('9' + '+9%'.repeat(count), []).length);
  assert.deepEqual([lengths[1] - lengths[0], lengths[2] - lengths[1], lengths[3] - lengths[2]], Array(3).fill(lengths[1] - lengths[0]));
  assert.ok(lengths[3] < 500, String(lengths[3]));

  let seed = 5, compared = 0;
  const random = (n) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  const make = (depth) => {
    if (depth === 0 || random(4) === 0) return `${1 + random(200)}${random(3) ? '' : '%'}`;
    const inner = `${make(depth - 1)}${'+−×÷'[random(4)]}${make(depth - 1)}`;
    return random(2) ? `(${inner})` : inner;
  };
  for (let i = 0; i < 1500; i++) {
    const sum = make(3);
    let value;
    try { value = evaluateSum(sum); } catch { continue; } // Divided by zero.
    if (!sum.includes('%')) continue;
    const headline = new MathSession(false).execute(parseCommand(engineSum(sum, []))).headline;
    const exact = /^(-?\d+)(?:\/(\d+))?$/.exec(headline);
    if (exact) assert.deepEqual(fraction(BigInt(exact[1]), BigInt(exact[2] ?? 1)), value, sum);
    else assert.ok(Math.abs(Number(headline) - Number(value.n) / Number(value.d)) <= 1e-5 * Math.max(1, Math.abs(Number(headline))), `${sum}: ${headline}`);
    compared++;
  }
  assert.ok(compared > 400, String(compared));
});

test('a touch on the phone presses what is there', async () => {
  const c = opened();
  c.app.window.receiveTextInput('2+2'); c.app.window.receiveTextInput('3+3');
  const { width, height } = c.app.window.layoutSize();
  assert.equal(await c.app.window.hitTest(width - 12, height - 12), true);
  await c.app.window.hitTest(Math.round(width * 0.42 + width * 0.58 * 0.3), Math.round(height * 0.36 + height * 0.64 * 0.1));
  assert.equal(c.answer(), '8');
  await c.app.window.hitTest(30, Math.round(height * 0.4));
  assert.equal(c.answer(), '6', 'the latest earlier sum');
  assert.equal(await c.app.window.hitTest(30, 5), true);
});

test('the assistant gets the answer, and the glasses show it', async () => {
  const c = opened();
  const { toolRegistry } = c.env.load('assistant/tool-registry');
  const calculate = (args) => toolRegistry.registrations.get('app.calculator.calculate').handler(args);
  assert.deepEqual(await calculate({ problem: 'what is 15 percent of 240' }), { ok: true, content: '15% × 240 → 36' });
  assert.equal(c.answer(), '36');
  assert.deepEqual(await calculate({ problem: '5/0' }), { ok: false, error: "Can't divide by zero" });
  assert.deepEqual(await calculate({ problem: '2x + 7 = 19' }), { ok: true, content: '2*x + 7 = 19  →  x = 6' });
  assert.equal((await calculate({ problem: 'explain it' })).ok, true);
  assert.equal(c.view(), 'CalculatorLayer');
  assert.deepEqual(await calculate({ problem: '1+1' }), { ok: true, content: '1 + 1 → 2' });
  assert.equal(c.view(), 'keypad', 'the answer is in front');
  assert.equal((await calculate({ problem: ' ' })).ok, false);
  assert.equal((await calculate(null)).ok, false);
  c.app.window.close();
  assert.equal(toolRegistry.registrations.has('app.calculator.calculate'), false);
});

test('the assistant gets its own answer, whatever stands half entered on the keypad', async () => {
  const c = opened();
  const { toolRegistry } = c.env.load('assistant/tool-registry');
  const calculate = async (problem) => (await toolRegistry.registrations.get('app.calculator.calculate').handler({ problem })).content;
  const press = (keys) => { for (const key of keys) c.layer.model.press(key); };
  for (const [keys, problem, content] of [
    ['45×', '15 percent of 240', '15% × 240 → 36'], ['7+', '12 * 12', '12 × 12 → 144'], ['45×', '4! / 2!', '(4)!/2  →  12'], ['45×3', '-5 + 3', '−5 + 3 → −2'],
    ['45×', 'how many times does 7 appear in pi', '7 appears 970 times in the first 10,000 digits of pi.'], ['45×', '5 feet in cm', '5 feet in cm → 152.4 cm'],
  ]) {
    press(['C', ...keys]);
    assert.equal(await calculate(problem), content, `${problem} over ${keys}`);
  }
  assert.equal(await calculate('2 plus 2'), '2 + 2 → 4');
  assert.equal(await calculate('times 3'), '4 × 3 → 12', 'a finished answer can be gone on from');
  press('C45×3');
  void calculate('times 2'); await settle();
  assert.equal(c.answer(), 'Working on it', 'an unfinished one is not');
});

test('"explain it" is about what stands there, never about an older problem', async () => {
  const c = opened();
  const explained = async (...texts) => {
    for (const text of texts) { c.app.window.receiveTextInput(text); await settle(); }
    const text = c.problems().coordinator.hasProblem ? c.problems().coordinator.run('solve', '').text : null;
    await c.arms('double-click');
    return text;
  };
  assert.equal(await explained('2x + 7 = 19', 'explain it'), 'x = 6');
  assert.equal(await explained('18 percent of 50', 'explain it'), '9');
  assert.equal(await explained('70 kg in g', 'explain it'), '70000');
  assert.equal(await explained('clear', '12', 'explain it'), null, 'a lone number');
});

test('everything it can show fits, in every size of window', async (t) => {
  const c = opened({ settings: { 'calculator.listening': 'continuous' } });
  const { viewportWith, uniformEdges } = c.env.load('ui/viewport');
  const { GrayImage } = c.env.load('graphics/image');
  const drawText = GrayImage.prototype.drawText;
  let drawn = [];
  GrayImage.prototype.drawText = function (font, x, y, text, value) {
    drawn.push({ text, left: x, right: x + font.measureText(text), top: y, bottom: y + font.lineHeight });
    return drawText.call(this, font, x, y, text, value);
  };
  t.after(() => { GrayImage.prototype.drawText = drawText; });
  const texts = ['clear', '45 times 12', '123456789012 × 987.654321', '2^4000', '1/3', '5/0', 'where does 11 first appear in pi', '(1234.5 + 6789) * 12 / 7 - 15% + 99999 * 3.14159 - 12', '70 kg to pounds'];
  for (const [width, height] of [[576, 260], [576, 452], [640, 444], [540, 192], [476, 164]]) {
    c.app.stack.setBaseSize(viewportWith({ width, height }, uniformEdges('border')));
    for (const text of texts) {
      c.app.window.receiveTextInput(text); await settle();
      for (const lit of ['nothing', 'row', 'key', 'history']) {
        c.layer.lit = lit;
        drawn = [];
        c.layer.paint({ stack: c.app.stack });
        assert.ok(drawn.length >= 20, 'the keys at least');
        const [sign, sum] = drawn;
        assert.ok(sign.text === 'mic on' && (sum.top > sign.top || sum.left > sign.right), `"${sum.text}" beside "${sign.text}"`);
        for (const { text: shown, left, right, top, bottom } of drawn) {
          assert.ok(left >= 0 && right <= width && top >= 0 && bottom <= height, `"${shown}" for "${text}" at ${width}x${height}: ${left}-${right}, ${top}-${bottom}`);
        }
      }
    }
  }
});

test('closing it takes its tool away and keeps the sum', () => {
  const c = opened();
  c.app.window.receiveTextInput('2+2');
  c.app.window.close();
  assert.equal(c.isClosed(), true);
  assert.equal(c.answer(), '4');
});

test('a question that fails is logged without its words', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const { calculator } = model({ answer: async () => { throw new Error('HTTP 400: cannot answer "how much does Robin owe me"'); } });
  await calculator.say('how much does Robin owe me');
  assert.deepEqual(warn.mock.calls.map((call) => call.arguments.join()), ['calculator question failed: Error, HTTP 400']);
});
