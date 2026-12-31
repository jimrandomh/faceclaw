/**
 * The arithmetic of the calculator: a sum written in its own small alphabet
 * (see SumText) in, an exact fraction out, and the fraction as people write
 * numbers. Values stay exact (0.1 + 0.2 is 0.3, 1 ÷ 3 × 3 is 1); only roots
 * and powers with a fraction in them are rounded, far past what is shown.
 */

/** An exact fraction in lowest terms; `d` is positive. */
export type Fraction = { readonly n: bigint; readonly d: bigint };

/**
 * A sum as it is entered: digits and ".", the operators below, brackets, and
 * earlier answers, each a single character (see answerMark) standing for its
 * exact value.
 */
export type SumText = string;

export const PLUS = "+";
export const MINUS = "−";
export const TIMES = "×";
export const DIVIDE = "÷";
export const PERCENT = "%";
export const POWER = "^";
export const ROOT = "√";
export const OPEN = "(";
export const CLOSE = ")";

const OPERATORS = PLUS + MINUS + TIMES + DIVIDE;
/** What a sum can't end in: there is more to come. */
const UNFINISHED = OPERATORS + POWER + ROOT + OPEN;

export type SumProblem = "divided-by-zero" | "too-big" | "not-real" | "unreadable";

export class SumError extends Error {
  constructor(readonly problem: SumProblem) {
    super(problem);
  }
}

// ---------------------------------------------------------------------------
// Fractions

/** Values of more bits than this (about 4900 digits) are refused, so no sum can hang the app. */
const MAX_BITS = 16_384;
/** Decimal places kept of a root. */
const ROOT_PLACES = 60;
/** Digits a double is good for. */
const DOUBLE_DIGITS = 15;

export const ZERO: Fraction = { n: 0n, d: 1n };
const ONE: Fraction = { n: 1n, d: 1n };
const HUNDREDTH: Fraction = { n: 1n, d: 100n };

const abs = (value: bigint): bigint => (value < 0n ? -value : value);
const powerOfTen = (exponent: number): bigint => 10n ** BigInt(exponent);
const BITS_PER_HEX_DIGIT = 4;
const bitLength = (value: bigint): number => abs(value).toString(16).length * BITS_PER_HEX_DIGIT;

function commonDivisor(a: bigint, b: bigint): bigint {
  while (b) [a, b] = [b, a % b];
  return a;
}

export function fraction(n: bigint, d: bigint = 1n): Fraction {
  if (d === 0n) throw new SumError("divided-by-zero");
  const divisor = commonDivisor(abs(n), abs(d)) * (d < 0n ? -1n : 1n);
  const reduced = { n: n / divisor, d: d / divisor };
  if (bitLength(reduced.n) > MAX_BITS || bitLength(reduced.d) > MAX_BITS) throw new SumError("too-big");
  return reduced;
}

export const add = (a: Fraction, b: Fraction): Fraction => fraction(a.n * b.d + b.n * a.d, a.d * b.d);
export const negate = (a: Fraction): Fraction => ({ n: -a.n, d: a.d });
export const multiply = (a: Fraction, b: Fraction): Fraction => fraction(a.n * b.n, a.d * b.d);
export const divide = (a: Fraction, b: Fraction): Fraction => fraction(a.n * b.d, a.d * b.n);

/** A number written with digits and at most one ".". */
export function parseDecimal(text: string): Fraction {
  if (!/^(\d+\.?\d*|\.\d+)$/.test(text)) throw new SumError("unreadable");
  const [whole, places = ""] = text.split(".");
  return fraction(BigInt((whole || "0") + places), powerOfTen(places.length));
}

function fromDouble(value: number): Fraction {
  if (!Number.isFinite(value)) throw new SumError(Number.isNaN(value) ? "not-real" : "too-big");
  const [mantissa, exponent] = value.toExponential(DOUBLE_DIGITS - 1).split("e") as [string, string];
  const size = parseDecimal(mantissa.replace("-", ""));
  const scaled = Number(exponent) < 0
    ? divide(size, fraction(powerOfTen(-Number(exponent))))
    : multiply(size, fraction(powerOfTen(Number(exponent))));
  return value < 0 ? negate(scaled) : scaled;
}

/** The whole part of a square root (Newton's method). */
function wholeRoot(value: bigint): bigint {
  if (value < 2n) return value;
  let guess = 1n << BigInt(Math.ceil(bitLength(value) / 2) + 1);
  for (;;) {
    const next = (guess + value / guess) >> 1n;
    if (next >= guess) return guess;
    guess = next;
  }
}

function squareRoot(value: Fraction): Fraction {
  if (value.n < 0n) throw new SumError("not-real");
  const n = wholeRoot(value.n), d = wholeRoot(value.d);
  if (n * n === value.n && d * d === value.d) return fraction(n, d);
  const scale = powerOfTen(ROOT_PLACES);
  return fraction(wholeRoot((value.n * scale * scale) / value.d), scale);
}

function raise(base: Fraction, exponent: Fraction): Fraction {
  if (exponent.d !== 1n) {
    if (base.n < 0n) throw new SumError("not-real");
    if (exponent.n === 1n && exponent.d === 2n) return squareRoot(base);
    return fromDouble((Number(base.n) / Number(base.d)) ** (Number(exponent.n) / Number(exponent.d)));
  }
  if (exponent.n < 0n) return divide(ONE, raise(base, negate(exponent)));
  const isUnit = base.d === 1n && abs(base.n) <= 1n;
  if (isUnit) return base.n === -1n && exponent.n % 2n === 0n ? ONE : exponent.n === 0n ? ONE : base;
  const times = Number(exponent.n);
  // Checked first: the power itself could take forever.
  if ((bitLength(base.n) - BITS_PER_HEX_DIGIT) * times > MAX_BITS || (bitLength(base.d) - BITS_PER_HEX_DIGIT) * times > MAX_BITS || times > MAX_BITS) {
    throw new SumError("too-big");
  }
  return fraction(base.n ** exponent.n, base.d ** exponent.n);
}

// ---------------------------------------------------------------------------
// Earlier answers within a sum

/** Characters of the private use area, which nothing typed or said contains. */
const FIRST_ANSWER_MARK = 0xe000;
const LAST_ANSWER_MARK = 0xf8ff;

/** The character standing for the `index`th of the answers a sum is evaluated with. */
export function answerMark(index: number): string {
  return String.fromCharCode(FIRST_ANSWER_MARK + index);
}

function answerIndex(char: string): number {
  const code = char.charCodeAt(0);
  return code >= FIRST_ANSWER_MARK && code <= LAST_ANSWER_MARK ? code - FIRST_ANSWER_MARK : -1;
}

export const isAnswerMark = (char: string): boolean => char !== "" && answerIndex(char) >= 0;
export const isDigit = (char: string): boolean => char >= "0" && char <= "9" && char.length === 1;
export const isOperator = (char: string): boolean => char !== "" && OPERATORS.includes(char);
/** Whether a value ends with this character, so that an operator can follow it. */
export const endsValue = (char: string): boolean =>
  char !== "" && (isDigit(char) || char === "." || char === CLOSE || char === PERCENT || isAnswerMark(char));

export function openBrackets(sum: SumText): number {
  let open = 0;
  for (const char of sum) open += char === OPEN ? 1 : char === CLOSE ? -1 : 0;
  return open;
}

/** The sum without the operators and brackets it breaks off in, and with every bracket closed. */
export function completeSum(sum: SumText): SumText {
  let end = sum.length;
  while (end > 0 && UNFINISHED.includes(sum[end - 1]!)) end--;
  const complete = sum.slice(0, end);
  return complete + CLOSE.repeat(Math.max(0, openBrackets(complete)));
}

/** Whether there is anything to work out, rather than one plain number. */
export function hasOperation(sum: SumText): boolean {
  return Array.from(sum.replace(new RegExp(`^${MINUS}`), "")).some((char) => !isDigit(char) && char !== "." && !isAnswerMark(char));
}

// ---------------------------------------------------------------------------
// Working it out

/** What working a sum out needs: done to numbers it gives the answer, done to text the sum in other notation. */
type Arithmetic<Value> = {
  add(a: Value, b: Value): Value;
  subtract(a: Value, b: Value): Value;
  multiply(a: Value, b: Value): Value;
  divide(a: Value, b: Value): Value;
  negate(a: Value): Value;
  raise(base: Value, exponent: Value): Value;
  squareRoot(a: Value): Value;
  hundredth(a: Value): Value;
  /** `a` and a share of it more, or less when the share is negative: a × (1 + share). */
  grow(a: Value, share: Value): Value;
  number(digits: string): Value;
  answer(value: Fraction): Value;
};

const FRACTIONS: Arithmetic<Fraction> = {
  add, subtract: (a, b) => add(a, negate(b)), multiply, divide, negate, raise, squareRoot,
  hundredth: (a) => multiply(a, HUNDREDTH), grow: (a, share) => multiply(a, add(ONE, share)), number: parseDecimal, answer: (value) => value,
};

/**
 * The notation of the maths engine (math/), which has no percentages, and
 * doesn't take "sqrt(9)" alone for a problem. Every operand is written once,
 * or a row of percentages would double the text with each.
 */
const ENGINE_NOTATION: Arithmetic<string> = {
  add: (a, b) => `(${a}+${b})`, subtract: (a, b) => `(${a}-${b})`, multiply: (a, b) => `(${a}*${b})`, divide: (a, b) => `(${a}/${b})`,
  negate: (a) => `(-${a})`, raise: (base, exponent) => `(${base}^${exponent})`, squareRoot: (a) => `(${a}^(1/2))`,
  hundredth: (a) => `(${a}/100)`, grow: (a, share) => `(${a}*(1+${share}))`, number: (digits) => digits, answer: ({ n, d }) => `(${n}/${d})`,
};

/** `isPercent`: nothing but a percentage, which + and − take of what stands before them. */
type Term<Value> = { value: Value; isPercent: boolean };

/**
 * What a complete sum comes to; throws a SumError. × and ÷ go before + and −,
 * powers before both. A percentage added or taken away is one of what it is
 * added to: 200 + 10% is 220.
 */
export function evaluateSum(sum: SumText, answers: readonly Fraction[] = []): Fraction {
  return workOut(sum, answers, FRACTIONS);
}

function workOut<Value>(sum: SumText, answers: readonly Fraction[], arithmetic: Arithmetic<Value>): Value {
  let at = 0;
  const peek = (): string => sum[at] ?? "";
  const take = (char: string): boolean => {
    if (peek() !== char) return false;
    at++;
    return true;
  };

  function total(): Value {
    let left = product();
    for (;;) {
      const isMinus = peek() === MINUS;
      if (!take(PLUS) && !take(MINUS)) return left.value;
      const right = product();
      const changed = right.isPercent && !left.isPercent
        ? arithmetic.grow(left.value, isMinus ? arithmetic.negate(right.value) : right.value)
        : arithmetic[isMinus ? "subtract" : "add"](left.value, right.value);
      left = { value: changed, isPercent: left.isPercent && right.isPercent };
    }
  }

  function product(): Term<Value> {
    let left = signed();
    for (;;) {
      if (take(TIMES)) left = { value: arithmetic.multiply(left.value, signed().value), isPercent: false };
      else if (take(DIVIDE)) left = { value: arithmetic.divide(left.value, signed().value), isPercent: false };
      else return left;
    }
  }

  function signed(): Term<Value> {
    if (!take(MINUS)) return power();
    const operand = signed();
    return { ...operand, value: arithmetic.negate(operand.value) };
  }

  function power(): Term<Value> {
    let base = value();
    let isPercent = false;
    while (take(PERCENT)) {
      base = arithmetic.hundredth(base);
      isPercent = true;
    }
    return take(POWER) ? { value: arithmetic.raise(base, signed().value), isPercent: false } : { value: base, isPercent };
  }

  function value(): Value {
    if (take(ROOT)) return arithmetic.squareRoot(value());
    if (take(OPEN)) {
      const inside = total();
      if (!take(CLOSE)) throw new SumError("unreadable");
      return inside;
    }
    const answer = isAnswerMark(peek()) ? answers[answerIndex(peek())] : undefined;
    if (answer) {
      at++;
      return arithmetic.answer(answer);
    }
    const start = at;
    while (isDigit(peek()) || peek() === ".") at++;
    return arithmetic.number(sum.slice(start, at));
  }

  const result = total();
  if (at < sum.length) throw new SumError("unreadable");
  return result;
}

// ---------------------------------------------------------------------------
// Numbers and sums as text

/** Whole numbers, and decimals that end, are shown in full up to this many digits. */
const MAX_FULL_DIGITS = 15;
/** Decimals that go on are rounded to this many. */
const ROUNDED_DIGITS = 10;
/** From this many zeros after the point on, a number is shown as a power of ten. */
const MAX_LEADING_ZEROS = 6;

/** "−1,234.5", and for the very big and the very small a power of ten to multiply it by. */
export type NumberText = { digits: string; exponent: number | null };

/** The power of ten of a positive value's first digit. */
function magnitude(value: Fraction): number {
  const guess = value.n.toString().length - value.d.toString().length;
  const reaches = guess >= 0 ? value.n >= value.d * powerOfTen(guess) : value.n * powerOfTen(-guess) >= value.d;
  return reaches ? guess : guess - 1;
}

/** Rounded to a number of decimal places (halves up), without the zeros it ends in. */
function toPlaces(value: Fraction, places: number): string {
  const scale = powerOfTen(places);
  const rounded = (2n * value.n * scale + value.d) / (2n * value.d);
  const text = rounded.toString().padStart(places + 1, "0");
  const whole = text.slice(0, text.length - places);
  const decimals = text.slice(text.length - places).replace(/0+$/, "");
  return decimals ? `${whole}.${decimals}` : whole;
}

/** Thousands separators in a number written with digits, which may still be being typed ("1234.50", "12."). */
export function groupDigits(number: string): string {
  const [whole, ...places] = number.split(".");
  return [whole!.replace(/\B(?=(\d{3})+$)/g, ","), ...places].join(".");
}

export function formatNumber(value: Fraction, roundedDigits = ROUNDED_DIGITS): NumberText {
  if (value.n === 0n) return { digits: "0", exponent: null };
  const sign = value.n < 0n ? MINUS : "";
  const size = { n: abs(value.n), d: value.d };
  const first = magnitude(size);
  if (first >= MAX_FULL_DIGITS || first < -MAX_LEADING_ZEROS) {
    const shifted = first >= 0 ? { n: size.n, d: size.d * powerOfTen(first) } : { n: size.n * powerOfTen(-first), d: size.d };
    const digits = toPlaces(shifted, roundedDigits - 1);
    // 9.99… may have rounded up to 10.
    return digits === "10" ? { digits: `${sign}1`, exponent: first + 1 } : { digits: sign + digits, exponent: first };
  }
  const placesFor = (digits: number) => Math.max(0, digits - 1 - first);
  const ends = (size.n * powerOfTen(placesFor(MAX_FULL_DIGITS))) % size.d === 0n;
  return { digits: sign + groupDigits(toPlaces(size, placesFor(ends ? MAX_FULL_DIGITS : roundedDigits))), exponent: null };
}

const SUPERSCRIPTS: Record<string, string> = {
  "-": "⁻", "0": "⁰", "1": "¹", "2": "²", "3": "³", "4": "⁴", "5": "⁵", "6": "⁶", "7": "⁷", "8": "⁸", "9": "⁹",
};
const superscript = (digits: string): string => Array.from(digits).map((char) => SUPERSCRIPTS[char]).join("");

/** A number on one line of text: "1.5 × 10³⁰". */
export function numberLine({ digits, exponent }: NumberText): string {
  if (exponent === null) return digits;
  return `${digits} ${TIMES} 10${superscript(String(exponent))}`;
}

/**
 * A sum in the notation of the maths engine (math/), earlier answers written
 * out exactly. Null for one without an operation.
 */
export function engineSum(sum: SumText, answers: readonly Fraction[]): string | null {
  if (!hasOperation(sum)) return null;
  // The engine takes percentages and roots differently, or not at all.
  if (sum.includes(PERCENT) || sum.includes(ROOT)) return workOut(sum, answers, ENGINE_NOTATION);
  return Array.from(sum, (char) => {
    if (char === TIMES) return "*";
    if (char === DIVIDE) return "/";
    if (char === MINUS) return "-";
    const answer = isAnswerMark(char) ? answers[answerIndex(char)] : undefined;
    return answer ? `(${answer.n}/${answer.d})` : char;
  }).join("");
}

/** A sum as it is read: "1,234 × (5 + 6)". */
export function formatSum(sum: SumText, answers: readonly Fraction[] = []): string {
  let text = "";
  let previous = "";
  for (const piece of sum.match(/[\d.]+|[^\d.]/g) ?? []) {
    const isSign = piece === MINUS && !endsValue(previous);
    const answer = isAnswerMark(piece) ? answers[answerIndex(piece)] : undefined;
    if (answer) {
      const line = numberLine(formatNumber(answer));
      text += answer.n < 0n && previous !== "" ? `(${line})` : line;
    } else if (isOperator(piece) && !isSign) {
      text += ` ${piece} `;
    } else if (previous === POWER && /^\d+$/.test(piece)) {
      text = text.slice(0, -POWER.length) + superscript(piece);
    } else {
      text += groupDigits(piece);
    }
    previous = piece[piece.length - 1]!;
  }
  return text.trimEnd();
}
