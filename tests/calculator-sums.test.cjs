/** The calculator's arithmetic, and the words it takes for it. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { appLoader } = require('./helpers/shell-env.cjs');

const load = appLoader({});
const sums = load('apps/calculator/sum');
const { readSpokenSum } = load('apps/calculator/spoken-sum');

const show = (sum) => sums.numberLine(sums.formatNumber(sums.evaluateSum(sum)));
const problem = (sum) => { try { sums.evaluateSum(sum); return null; } catch (error) { return error.problem ?? String(error); } };
/** What a sum in words comes to, as shown; null when it isn't understood. */
const spoken = (text) => {
  const read = readSpokenSum(text);
  return read && show(sums.completeSum(read.sum)) + (read.unit ?? '');
};

// ---------------------------------------------------------------------------
// Arithmetic

test('sums are exact, in the right order', () => {
  for (const [sum, answer] of Object.entries({
    '0.1+0.2': '0.3', '2+3×4': '14', '(2+3)×4': '20', '1÷3×3': '1', '10÷4': '2.5', '1÷3': '0.3333333333', '2÷3': '0.6666666667',
    '8÷4÷2': '1', '10−4−3': '3', '−5+3': '−2', '5×−3': '−15', '−2^2': '−4', '2^3^2': '512', '2^−2': '0.25', '√9': '3', '√2×√2': '2', '√(9÷16)': '0.75',
    '0^0': '1', '(−1)^999999999': '−1', '1^99999999999999': '1', '4^0.5': '2', '2^0.5': '1.414213562', '.5+.5': '1', '5.+1': '6', '1.005×100': '100.5',
  })) assert.equal(show(sum), answer, sum);
});

test('percentages mean what people mean by them', () => {
  for (const [sum, answer] of Object.entries({
    '200+10%': '220', '200−15%': '170', '18%×64': '11.52', '64×18%': '11.52', '50%': '0.5', '10%+5%': '0.15', '100+10%+10%': '121',
    '200+10%×50': '205', '80÷20%': '400', '(100+100)+50%': '300', '100+−10%': '90', '5+(10%)': '5.1',
  })) assert.equal(show(sum), answer, sum);
});

test('numbers read as people write them, the very big and small as powers of ten', () => {
  for (const [sum, text] of Object.entries({
    '1234567×1000': '1,234,567,000', '999999999999999+0': '999,999,999,999,999', '999999999999999+1': '1 × 10¹⁵', '9999999999×9999999999': '9.999999998 × 10¹⁹',
    '2^100': '1.2676506 × 10³⁰', '1÷1000000': '0.000001', '1÷10000000': '1 × 10⁻⁷', '1÷3÷1000000000': '3.333333333 × 10⁻¹⁰', '0−1234.5': '−1,234.5',
    '1234567.891234+0': '1,234,567.891234', '100÷3': '33.33333333', '99999999999÷99999999999.5': '1', '5−5': '0',
    '(10^20−1)+0': '1 × 10²⁰', '1−1÷10^30': '1',
  })) assert.equal(show(sum), text, sum);
});

test('what has no answer says why, at once', () => {
  assert.equal(problem('5÷0'), 'divided-by-zero');
  assert.equal(problem('5÷(3−3)'), 'divided-by-zero');
  assert.equal(problem('0^−1'), 'divided-by-zero');
  assert.equal(problem('√−4'), 'unreadable');
  assert.equal(problem('√(0−4)'), 'not-real');
  assert.equal(problem('(0−8)^0.5'), 'not-real');
  const started = Date.now();
  for (const sum of ['9^9^9', '9^999999999999', '(1÷7)^99999', '2^(2^40)', '1.0000001^99999999', '10^300^0.99999']) {
    const reason = problem(sum);
    assert.ok(reason === 'too-big' || reason === null, `${sum}: ${reason}`);
  }
  assert.ok(Date.now() - started < 1000);
  for (const sum of ['', '+', '5+', '(5', '5)', '()', '1.2.3', '5 5', '..', '%', '5%%%5', '×5', 'abc', '√', '@']) assert.equal(problem(sum), 'unreadable', sum);
});

test('random sums agree with ordinary arithmetic', () => {
  let seed = 7;
  const random = (n) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  const make = (depth) => {
    if (depth === 0 || random(4) === 0) return `${random(500)}${random(3) ? '' : `.${1 + random(99)}`}`;
    const inner = `${make(depth - 1)}${'+−×÷'[random(4)]}${make(depth - 1)}`;
    return random(2) ? `(${inner})` : inner;
  };
  let compared = 0;
  for (let i = 0; i < 3000; i++) {
    const sum = make(3);
    const expected = Number(new Function(`return ${sum.replaceAll('−', '-').replaceAll('×', '*').replaceAll('÷', '/')}`)());
    if (!Number.isFinite(expected)) { assert.equal(problem(sum), 'divided-by-zero', sum); continue; }
    const { n, d } = (() => { try { return sums.evaluateSum(sum); } catch (error) { return { n: null, d: error.problem }; } })();
    if (n === null) continue; // Exactly zero underneath, which a double only comes near.
    const actual = Number((n * 10n ** 30n) / d) / 1e30;
    assert.ok(Math.abs(actual - expected) <= 1e-6 * Math.max(1, Math.abs(expected)), `${sum}: ${actual} against ${expected}`);
    compared++;
  }
  assert.ok(compared > 2000);
});

// ---------------------------------------------------------------------------
// Words

test('sums the way they are said', () => {
  for (const [text, answer] of Object.entries({
    "what's 18 percent of 64": '11.52', 'What is 18% of 64?': '11.52', '45 times 12 plus 9': '549', '45 * 12 + 9 =': '549', 'forty-five times twelve, plus nine': '549',
    'one hundred and twenty three plus seven': '130', 'two million three hundred thousand plus one': '2,300,001', '2.5 million divided by 4': '625,000', '3.5k + 200': '3,700',
    'one point five times two': '3', 'three point one four times two': '6.28', 'point five times 8': '4', 'half of 90': '45', 'a third of 90': '30', 'two thirds of 90': '60',
    'three quarters of 80': '60', 'one and a half times 3': '4.5', 'double 45': '90', '7 x 8': '56', '7×8÷2': '28', '6 by 7': '42', 'sixteen over four': '4',
    'what is 20% off 80': '64', '20 percent discount on 80': '64', '15 percent tip on 48': '7.2', '48 plus 15 percent tip': '55.2', 'add 20% to 50': '60',
    'take 5 from 20': '15', 'subtract 5 plus 2 from 20': '13', 'split 84 by 4': '21', 'divide 84 by 4 plus 1': '22', 'multiply 6 by 7': '42',
    '2 to the power of 10': '1,024', '2 to the 10th power': '1,024', 'two to the fifth power': '32', '12 squared': '144', 'square 12': '144', 'the square root of 144': '12',
    'what percent of 80 is 20': '25%', '20 is what percent of 80': '25%', '$1,250.50 + $20': '1,270.5', '(3+4)*2': '14', 'open bracket 3 plus 4 close bracket times 2': '14',
    'five times to': '10', 'a dozen times 3': '36', '12 dozen': '144', "what's a 15% tip on 48": '7.2', '-5+3': '−2', '5 - -3': '8', '1,234,567 + 1': '1,234,568',
    '12345678901234567 - 12345678901234566': '1', 'ninety nine percent of 1.5 million': '1,485,000', 'a hundred and five times two': '210',
  })) assert.equal(spoken(text), answer, text);
});

test('sentences with several steps are taken in the order they are said', () => {
  for (const [text, answer] of Object.entries({
    '20 percent off 80 times 3': '192', '15 plus 20% off 80': '79', '100 minus 20% off 80': '36', '20% off 80 plus 5': '69', '20% off half of 80': '32',
    'take 20 percent off 80': '64', 'take 5 off 20': '15', 'take 20% off 80 and add 10': '74', 'subtract 5 from 20% off 80': '59', 'subtract 5 minus 2 from 20': '17',
    'add 5 to 10 and multiply by 2': '30', 'add 20% to 50 and add 5': '65', 'add 5 to 10 plus 3': '18', 'take 5 from 20 and add 3': '18', '10 plus 5 then times 2': '30',
    '48 plus 15 percent tip, then divide by 2': '27.6', '48 plus 15 percent of 60': '57', '-5 + 3 and multiply by 2': '−4', '100 times 2 and then add 10%': '220',
    'square 5 plus 3': '28', 'halve 10 plus 4': '9', 'divide 5 into 100': '20', 'split 84 into 4': '21',
    'one point twenty five times 4': '5', 'three point one four one five times 1': '3.1415', '1,00,000 + 5': '100,005', '12,34,567 + 1': '1,234,568', '1,5 + 1': '2.5',
  })) assert.equal(spoken(text), answer, text);
});

test('any number of steps come to what they do one after the other', () => {
  const steps = {
    'and add': (value, by) => value + by, 'then subtract': (value, by) => value - by, 'and then multiply by': (value, by) => value * by, 'then divide by': (value, by) => value / by,
    'and add N percent': (value, by) => value * (1 + by / 100), 'then take away N percent': (value, by) => value * (1 - by / 100),
  };
  let seed = 11;
  const random = (n) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  for (let i = 0; i < 2000; i++) {
    let value = 1 + random(500), text = `${value}`;
    if (random(3) === 0) { const by = 1 + random(9); text = `add ${by} to ${value}`; value += by; }
    for (let count = 1 + random(4); count > 0; count--) {
      const [step, work] = Object.entries(steps)[random(6)], by = 1 + random(40);
      text += step.includes('N') ? ` ${step.replace('N', by)}` : ` ${step} ${by}`;
      value = work(value, by);
    }
    const { n, d } = sums.evaluateSum(readSpokenSum(text)?.sum ?? '');
    const actual = Number((n * 10n ** 20n) / d) / 1e20;
    assert.ok(Math.abs(actual - value) <= 1e-9 * Math.max(1, Math.abs(value)), `${text}: ${actual} against ${value}`);
  }
});

test('what could be meant in two ways, or is not a sum, is left to the engine or a model', () => {
  for (const text of ['4! / 2!', '5! + 1', '52! / (5! * 47!)', '(2+1)! + 1', '2x - 3', '2 x -3', '2x', '2x^2', 'x - 3', '48 plus 15 percent tip divided by 2', '48 plus 15 percent times 60',
    'add 20% to 50 plus 5', 'add 5 to 10 times 2', 'take 20% off 80 plus 5', 'add 5 to 20 plus 10%', 'divide 100 into 4', 'plus 5 then times 2', '45 times and then plus 3', '20% off (30 + 50)', 'square (3 + 4) + 1',
  ]) assert.equal(readSpokenSum(text), null, text);
  assert.equal(spoken('48 + 15% * 60'), '57', 'written down, × goes first');
});

test('one unit into another', () => {
  for (const [text, answer] of Object.entries({
    '5 feet in cm': '152.4 cm', 'how many cm in 5 feet': '152.4 cm', '5 foot 10 in cm': '177.8 cm', '212 fahrenheit to celsius': '100°C', '100 c to f': '212°F',
    '-40 degrees celsius to fahrenheit': '−40°F', 'minus 40 celsius to fahrenheit': '−40°F', 'how many fahrenheit in -10 celsius': '14°F', '90 minutes in hours': '1.5 h', 'five miles in kilometers': '8.04672 km',
  })) assert.equal(spoken(text), answer, text);
  assert.equal(readSpokenSum('5 feet in kilos'), null);
});

test('one word it does not know, and it is not a sum', () => {
  for (const text of ['', '   ', '...', 'hello there', 'what time is it', 'call mom at 5', '5 apples plus 3', 'five six', '5 10', '5 and 3', '2x is 10', '2x+7=19', 'is 91 prime',
    'plus plus', '20% off', 'times', 'constructor', 'one hundred and constructor', '__proto__ + 1', 'toString', '5 in cm', '1e30*1e30', '80 with 20% discount', 'half', '5; process.exit()',
    'x'.repeat(5000), '9'.repeat(5000), '('.repeat(150)]) {
    const read = readSpokenSum(text);
    if (text === 'half') { assert.equal(read.sum, '0.5'); continue; }
    if (read === null) continue;
    assert.equal(sums.completeSum(read.sum) === '' ? 'unreadable' : problem(sums.completeSum(read.sum)), 'unreadable', `${text} read as ${read.sum}`);
  }
});

test('nothing typed can break it', () => {
  const pieces = ['5', '12', '.', '%', '(', ')', '+', '-', '*', '/', '^', 'of', 'off', 'and', 'point', 'hundred', 'thousand', 'half', 'that', 'x', 'to', 'percent', 'minus', 'what', 'is', '=', '√', '\ue000', '👓', '\u0000', 'a', 'third', 'dozen', 'from', 'take', 'k'];
  let seed = 3;
  const random = (n) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  for (let i = 0; i < 20000; i++) {
    const text = Array.from({ length: 1 + random(9) }, () => pieces[random(pieces.length)]).join(random(3) ? ' ' : '');
    const read = readSpokenSum(text);
    if (read) problem(sums.completeSum(read.sum.replaceAll('@', '1')));
  }
});
