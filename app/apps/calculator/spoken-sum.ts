/**
 * Reads a sum the way people say or type it ("what's 18 percent of 64",
 * "45 times 12 plus 9", "20% off 80", "(3+4)*2") into the calculator's own
 * alphabet (sum.ts). Entirely on the phone and at once: no model is asked.
 *
 * Every word has to be understood. One that isn't makes the whole thing
 * unreadable (null) rather than being skipped, as a sum that lost a word
 * would have a wrong answer that looks right. So does a sentence that can be
 * meant in two ways: the engine or a model may still make something of it.
 */
import {
  CLOSE,
  completeSum,
  DIVIDE,
  endsValue,
  hasOperation,
  isOperator,
  MINUS,
  OPEN,
  PERCENT,
  PLUS,
  POWER,
  ROOT,
  TIMES,
  type SumText,
} from "./sum";
import { readConversion } from "./units";

export type SpokenSum = {
  /** May break off after an operator, when that is where the words did. */
  sum: SumText;
  /** It begins with an operator: it goes on from the answer standing there. */
  continues: boolean;
  /** What the answer is in (" cm", "%"); such an answer is shown with the words said, not the sum. */
  unit?: string;
};

/** In a SpokenSum's sum: "that", "it", the answer standing there. */
export const THAT = "@";

/** Longer than anything said in one breath. */
const MAX_TEXT_LENGTH = 200;

/** Whole phrases first, then what they are made of; replaced in this order. */
const PHRASES: readonly (readonly [phrases: string, meaning: string])[] = [
  ["to the power of|raised to the power of|to the power|raised to", POWER],
  ["the square root of|square root of|the root of|root of|square root", ROOT],
  ["multiplied by|multiply by", TIMES],
  ["divided by|divide by|over", DIVIDE],
  ["added to", PLUS],
  ["take away|taken away|less", "minus"],
  ["per cent|percents|percentage|percent", PERCENT],
  ["open brackets|open bracket|open parenthesis|open paren", OPEN],
  ["close brackets|close bracket|close parenthesis|close paren", CLOSE],
  ["is equal to|equal to|equals to|equals|equal|makes", "="],
  ["squared", `${POWER} 2`],
  ["cubed", `${POWER} 3`],
  ["plus", PLUS],
  ["times", TIMES],
  ["how much is|how much|what is|whats|what does", "what"],
];

/** Say nothing about the sum. */
const FILLERS = new Set(("a an what calculate compute work out the please hey hi ok okay so um uh tell me can you could "
  + "do and then find answer result value now power dollars dollar euros euro bucks").split(" "));

/** What a percentage can be of, and then needs no saying. */
const PERCENT_NOUNS = new Set("tip tax vat interest markup increase raise".split(" "));
const DISCOUNT_NOUNS = new Set("discount off reduction".split(" "));
/** Between a percentage and what it is of. */
const PERCENT_LINKS = new Set("of on for".split(" "));

const SMALL_NUMBERS: Record<string, number> = {
  zero: 0, oh: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
  twenty: 20, thirty: 30, forty: 40, fourty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
  dozen: 12,
};
const HUNDRED = "hundred";
const MAGNITUDES: Record<string, number> = {
  thousand: 1e3, grand: 1e3, k: 1e3, million: 1e6, billion: 1e9, trillion: 1e12,
};
/** Parts of a whole: "half", "three quarters", "two thirds". */
const PARTS: Record<string, number> = {
  half: 2, halves: 2, third: 3, thirds: 3, quarter: 4, quarters: 4, fifth: 5, fifths: 5, tenth: 10, tenths: 10,
};
const ORDINALS = "zeroth first second third fourth fifth sixth seventh eighth ninth tenth".split(" ");
const DECIMAL_POINT = new Set(["point", "dot"]);
const NUMBER_JOINERS = new Set(["and"]);
/** What a recognizer writes for a number it took for another word. */
const SOUNDS_LIKE: Record<string, string> = { to: "2", too: "2", for: "4", fore: "4", won: "1", ate: "8" };
const MULTIPLES: Record<string, string> = { double: "2", twice: "2", triple: "3" };
const PRONOUNS = new Set("that it this them".split(" "));
/** Before an operator they begin another step: "add 5 to 10 and multiply by 2". */
const NEXT_STEP = new Set(["and", "then"]);
/** Operators that begin a step as verbs do (see reorder). */
const STEP_VERBS = new Set(["add", "subtract", "minus"]);

/** Any letters but a lone x. */
const WORDS = /[a-z]{2}/i;
/** The engine knows factorials. */
const FACTORIAL = /[\d)]\s*!/;
/** Digits in groups, as in 1,250.50 and, in India, 1,00,000. */
const GROUPED_DIGITS = /\d{1,3}(?:,\d{2,3})*,\d{3}(?!\d)/g;

/** Only the table's own words: "constructor" is in every object. */
const has = (table: object, word: string | undefined): boolean => word !== undefined && Object.hasOwn(table, word);

/** The words, numbers and signs, with every way of writing a sign made one. */
function tokenize(text: string): string[] {
  const plain = text.toLowerCase()
    .replace(/['’`$€£¥]/g, "")
    .replace(GROUPED_DIGITS, (digits) => digits.replace(/,/g, ""))
    .replace(/(\d),(?=\d)/g, "$1.")
    .replace(/([a-z])-(?=[a-z])/g, "$1 ")
    .replace(/[,;:!?]/g, " ")
    .replace(/\.(?!\d)/g, " ");
  const tokens = plain.match(/\d+(?:\.\d+)*|\.\d+|[a-z]+|\S/g) ?? [];
  return tokens.map((token) => {
    if ("*·∙".includes(token)) return TIMES;
    if ("/:".includes(token)) return DIVIDE;
    if ("-–—".includes(token)) return MINUS;
    return token;
  });
}

function replacePhrases(tokens: readonly string[]): string[] {
  let text = ` ${tokens.join(" ")} `;
  text = text.replace(/ to the (\d+) (?:st|nd|rd|th) /g, ` ${POWER} $1 `)
    .replace(new RegExp(` to the (${ORDINALS.join("|")}) (?=power|$)`, "g"), (_all, word: string) => ` ${POWER} ${ORDINALS.indexOf(word)} `);
  for (const [phrases, meaning] of PHRASES) {
    for (const phrase of phrases.split("|")) text = text.split(` ${phrase} `).join(` ${meaning} `);
  }
  return text.trim().split(/ +/);
}

// ---------------------------------------------------------------------------
// Numbers

const isNumeral = (token: string | undefined): boolean => token !== undefined && /^(\d|\.\d)/.test(token);
/** A number, or a part of a whole kept as a small sum in brackets. */
const isOperand = (token: string | undefined): boolean => isNumeral(token) || (token !== undefined && token.length > 1 && token.startsWith(OPEN)) || token === THAT;
const startsValue = (token: string | undefined): boolean =>
  isOperand(token) || token === ROOT || token === OPEN || has(SOUNDS_LIKE, token) || has(MULTIPLES, token);
/** Whether `next` can still be said after `sum` within one number: "twenty five", not "five twenty". */
const fitsUnder = (sum: number, next: number): boolean => next > 0 && sum > 0 && sum % 10 ** String(next).length === 0;

function plainNumber(value: number): string {
  return Number.isSafeInteger(value) ? String(value) : value.toFixed(6).replace(/\.?0+$/, "");
}

/** Read the number that starts at `at`, in digits, words or both ("2.5 million"); null if none does. */
function readNumber(tokens: readonly string[], at: number): { text: string; next: number } | null {
  let total = 0;
  let group: number | null = null;
  let smallest = Infinity;
  let isLiteral = false;
  let next = at;
  const start = tokens[at]!;
  // "a hundred", "a third".
  if ((start === "a" || start === "an") && (tokens[at + 1] === HUNDRED || tokens[at + 1] === "dozen" || has(MAGNITUDES, tokens[at + 1]) || has(PARTS, tokens[at + 1]))) next++;
  const first = next;

  for (; next < tokens.length; next++) {
    const token = tokens[next]!;
    if (isNumeral(token)) {
      if (token.split(".").length > 2) return null;
      if (group !== null || (total > 0 && Number(token) >= smallest)) break;
      // Long numbers stay as they are written: a double would round them.
      const following = tokens[next + 1] ?? "";
      if (total === 0 && !has(MAGNITUDES, following) && following !== HUNDRED && following !== "dozen" && !NUMBER_JOINERS.has(following) && !DECIMAL_POINT.has(following)) {
        return partOf(tokens, token, next + 1);
      }
      group = Number(token);
      isLiteral = true;
    } else if (has(SMALL_NUMBERS, token)) {
      const value = SMALL_NUMBERS[token]!;
      if (token === "dozen") {
        if (group !== null && group >= 100) break;
        group = (group ?? 1) * value;
      } else if (group === null) {
        if (total > 0 && value >= smallest) break;
        group = value;
      } else if (!isLiteral && fitsUnder(group, value)) {
        group += value;
      } else {
        break;
      }
    } else if (token === HUNDRED) {
      if (group !== null && group >= 100) break;
      group = (group ?? 1) * 100;
      isLiteral = false;
    } else if (has(MAGNITUDES, token)) {
      const size = MAGNITUDES[token]!;
      if (size >= smallest || (group === null && next > first && total > 0)) break;
      if (token === "k" && !isLiteral) break;
      total += (group ?? 1) * size;
      group = null;
      smallest = size;
      isLiteral = false;
    } else if (NUMBER_JOINERS.has(token) && next > first && continuesNumber(tokens, next + 1, group, smallest)) {
      continue;
    } else if (DECIMAL_POINT.has(token)) {
      const places = readDigits(tokens, next + 1);
      if (!places) break;
      const whole = total + (group ?? 0);
      const text = `${plainNumber(whole)}.${places.text}`;
      return has(MAGNITUDES, tokens[places.next])
        ? { text: plainNumber(Number(text) * MAGNITUDES[tokens[places.next]!]!), next: places.next + 1 }
        : { text, next: places.next };
    } else {
      break;
    }
  }
  if (next === first) return partOf(tokens, "1", next, true);
  const value = total + (group ?? 0);
  // "one and a half", "two and a quarter".
  const after = tokens[next + 1] === "a" ? next + 2 : next + 1;
  const joined = tokens[after] ?? "";
  const part = NUMBER_JOINERS.has(tokens[next] ?? "") && has(PARTS, joined) ? PARTS[joined] : undefined;
  if (part === 2 || part === 4) return { text: plainNumber(value + 1 / part), next: after + 1 };
  return partOf(tokens, plainNumber(value), next);
}

/** Whether what follows an "and" belongs to the number before it. */
function continuesNumber(tokens: readonly string[], at: number, group: number | null, smallest: number): boolean {
  const token = tokens[at] ?? "";
  const value = isNumeral(token) ? Number(token) : has(SMALL_NUMBERS, token) ? SMALL_NUMBERS[token] : undefined;
  if (value === undefined || token === "dozen") return false;
  return group === null ? value < smallest && smallest !== Infinity : fitsUnder(group, value);
}

/** Digits said after "point", one by one or as a number: "two five", "twenty five". */
function readDigits(tokens: readonly string[], at: number): { text: string; next: number } | null {
  let text = "";
  let next = at;
  let tens = 0;
  for (; next < tokens.length; next++) {
    const token = tokens[next]!;
    const digit = /^\d+$/.test(token) ? token : has(SMALL_NUMBERS, token) ? String(SMALL_NUMBERS[token]) : null;
    if (digit === null || token === "dozen") break;
    const value = Number(digit);
    if (tens > 0 && fitsUnder(tens, value)) text = text.slice(0, -digit.length);
    text += digit;
    tens = has(SMALL_NUMBERS, token) && value >= 20 ? value : 0;
  }
  return text ? { text, next } : null;
}

/** `count` of a part named next ("two thirds"), or the number itself; `isBare` when no count was said. */
function partOf(tokens: readonly string[], count: string, at: number, isBare = false): { text: string; next: number } | null {
  const token = tokens[at] ?? "";
  if (!has(PARTS, token)) return isBare ? null : { text: count, next: at };
  const part = PARTS[token]!;
  const isExact = part !== 3 && /^\d{1,6}$/.test(count);
  return { text: isExact ? plainNumber(Number(count) / part) : `${OPEN}${count}${DIVIDE}${part}${CLOSE}`, next: at + 1 };
}

function numbersToDigits(tokens: readonly string[]): string[] {
  const read: string[] = [];
  for (let at = 0; at < tokens.length;) {
    const number = readNumber(tokens, at);
    if (number) read.push(number.text);
    else read.push(PRONOUNS.has(tokens[at]!) ? THAT : tokens[at]!);
    at = number ? number.next : at + 1;
  }
  return read;
}

// ---------------------------------------------------------------------------
// Words in another order than the sum's

/** "what percent of 80 is 20", "20 is what percent of 80". */
function readPercentQuestion(tokens: readonly string[]): SpokenSum | null {
  const words = tokens.filter((token) => token !== "=").join(" ");
  const operand = String.raw`(\S+)`;
  const partFirst = new RegExp(`^${operand} (?:is )?what ${PERCENT} (?:of|is) ${operand}$`).exec(words);
  const wholeFirst = new RegExp(`^what ${PERCENT} of ${operand} is ${operand}$`).exec(words);
  const part = partFirst?.[1] ?? wholeFirst?.[2], whole = partFirst?.[2] ?? wholeFirst?.[1];
  if (!isOperand(part) || !isOperand(whole)) return null;
  return { sum: `${part}${DIVIDE}${whole}${TIMES}100`, continues: false, unit: PERCENT };
}

const isSign = (token: string): boolean => isOperator(token) || token === "minus" || token === "x" || token === "by";

/** Whether adding `amount` to `base` comes to the same wherever in the base it is done. */
function isSameInAnyOrder(base: readonly string[], amount: readonly string[]): boolean {
  const hasPercentage = [base, amount].some((part) => part.includes(PERCENT) && part.some(isSign));
  const isSum = base.filter(isSign).every((sign) => sign === PLUS || sign === MINUS || sign === "minus");
  return isSum && !hasPercentage && !(amount.includes(PERCENT) && base.some(isSign));
}

/**
 * The verbs that put the sum's halves in the order of the sentence: "add 5 to
 * 20", "take 5 from 20". Null when that leaves open what goes first.
 */
function reorder(tokens: readonly string[]): string[] | null {
  const [verb, ...rest] = tokens;
  const split = (...links: string[]): [string[], string[]] | null => {
    const at = rest.findIndex((token) => links.includes(token));
    return at > 0 && at < rest.length - 1 ? [rest.slice(0, at), rest.slice(at + 1)] : null;
  };
  /** The part named first keeps together when the sentence puts it second. */
  const whole = (part: string[]): string[] => (part.some(isSign) ? [OPEN, ...part, CLOSE] : part);
  switch (verb) {
    case "add": {
      const to = split("to", "and");
      if (!to) return [PLUS, ...rest];
      return isSameInAnyOrder(to[1], to[0]) ? [...to[1], PLUS, ...to[0]] : null;
    }
    case "minus":
    case "subtract":
    case "take": {
      const from = split("from") ?? split("off");
      if (!from) return [MINUS, ...rest];
      const amount = from[0].filter((token) => token !== "away");
      return isSameInAnyOrder(from[1], amount) ? [...from[1], MINUS, ...whole(amount)] : null;
    }
    case "divide":
    case "split": {
      const into = split("into");
      if (into && verb === "divide") {
        // "5 into 100" is 100 ÷ 5, but "100 into 4" may well be 100 ÷ 4.
        const [divisor, dividend] = into.map((part) => part.join(" ")) as [string, string];
        return isNumeral(divisor) && isNumeral(dividend) && Number(divisor) < Number(dividend) ? [dividend, DIVIDE, divisor] : null;
      }
      const by = into ?? split("by", "between", "among");
      return by ? [...whole(by[0]), DIVIDE, ...by[1]] : [DIVIDE, ...rest];
    }
    case "multiply": {
      const by = split("by", "and", "with");
      return by ? [...whole(by[0]), TIMES, ...by[1]] : [TIMES, ...rest];
    }
    case "halve":
      return isOperand(rest[0]) ? [rest[0]!, DIVIDE, "2", ...rest.slice(1)] : null;
    case "square":
      return isOperand(rest[0]) ? [rest[0]!, POWER, "2", ...rest.slice(1)] : null;
    default:
      return [...tokens];
  }
}

// ---------------------------------------------------------------------------
// The sum itself

/** What a value's last number and its percent sign are in a sum being put together. */
const LAST_PERCENTAGE = /(?:[\d.]+|\([^()]*\))%$/;
/** A percentage of what stands before it. */
const ADDED_PERCENTAGE = /.[+−](?:[\d.]+|\([^()]*\))%$/;

/**
 * Put the tokens together, supplying the signs that go without saying; null
 * if they aren't a sum. In something said, unlike in something written, a
 * percentage added on is not then taken for the start of a product.
 */
function assemble(tokens: readonly string[], isWritten: boolean): SumText | null {
  let sum = "";
  let discount = "";
  /** The price less its discount, in brackets it only needs beside something else. */
  let discounted = "";
  const hasValue = () => endsValue(sum[sum.length - 1] ?? "") || sum.endsWith(THAT);
  for (let at = 0; at < tokens.length; at++) {
    const said = tokens[at]!;
    const token = said === "minus" ? MINUS : said === "x" || said === "by" ? TIMES : said;
    const afterPercent = sum.endsWith(PERCENT);
    // "2x - 3" isn't 2 × −3 but an expression.
    if (said === "x" && !startsValue(tokens[at + 1])) return null;
    if (afterPercent && (PERCENT_NOUNS.has(token) || token === "discount" || token === "reduction")) {
      if (!DISCOUNT_NOUNS.has(token)) continue;
      // "20% discount on 80" is 20% off 80; "80 with 20% discount" isn't understood.
      if (!PERCENT_LINKS.has(tokens[at + 1] ?? "")) return null;
      at++;
    }
    if (afterPercent && DISCOUNT_NOUNS.has(token)) {
      const percentage = LAST_PERCENTAGE.exec(sum)?.[0];
      if (!percentage) return null;
      discount = percentage;
      sum = sum.slice(0, -percentage.length);
      if (hasValue()) return null;
      continue;
    }
    if (hasValue() && PERCENT_LINKS.has(token)) {
      if (tokens[at - 1] === TIMES || (!afterPercent && token !== "of" && token !== "x")) return null;
      sum += TIMES;
      continue;
    }
    if (has(MULTIPLES, token)) {
      if (hasValue()) return null;
      sum += MULTIPLES[token]! + TIMES;
      if (tokens[at + 1] === "of") at++;
      continue;
    }
    const operand = !hasValue() && sum !== "" && has(SOUNDS_LIKE, token) ? SOUNDS_LIKE[token]! : token;
    if (isOperand(operand)) {
      if (hasValue()) {
        if (!afterPercent && !sum.endsWith(CLOSE)) return null;
        sum += TIMES;
      }
      if (discount) {
        discounted = OPEN + operand + MINUS + discount + CLOSE;
        sum += discounted;
        discount = "";
      } else {
        sum += operand;
      }
    } else if (operand === ROOT || operand === OPEN) {
      if (discount) return null;
      if (hasValue()) sum += TIMES;
      sum += operand;
    } else if (operand === CLOSE || operand === PERCENT) {
      if (!hasValue()) return null;
      sum += operand;
    } else if (operand === MINUS) {
      if (sum.endsWith(MINUS + MINUS)) return null;
      sum += operand;
    } else if (isOperator(operand) || operand === POWER) {
      if (!hasValue() && sum !== "") return null;
      if (!isWritten && operand !== PLUS && ADDED_PERCENTAGE.test(sum)) return null;
      sum += operand;
    } else {
      return null;
    }
  }
  if (discount) return null;
  return sum === discounted ? sum.slice(1, -1) : sum;
}

/** What a sentence does one after the other: "add 5 to 10 | × 2". */
function splitSteps(words: readonly string[]): string[][] {
  const steps: string[][] = [[]];
  for (let at = 0; at < words.length; at++) {
    let next = at;
    while (NEXT_STEP.has(words[next]!)) next++;
    const first = words[next] ?? "";
    if (next > at && (isOperator(first) || first === POWER || STEP_VERBS.has(first))) {
      steps.push([]);
      at = next;
    }
    steps[steps.length - 1]!.push(words[at]!);
  }
  return steps;
}

/** One sum out of the steps, each done to all that went before; null if one of them isn't understood. */
function joinSteps(steps: readonly string[][], isWritten: boolean, isNegative: boolean): SumText | null {
  let sum = "";
  for (const [index, step] of steps.entries()) {
    const ordered = reorder(step);
    const part = ordered && assemble(ordered.filter((word) => !FILLERS.has(word)), isWritten);
    if (!part) return null;
    if (index === 0) {
      sum = part;
      continue;
    }
    const goesOn = !isNegative && isOperator(sum[0]!);
    if (goesOn || completeSum(sum) !== sum || !(isOperator(part[0]!) || part[0] === POWER)) return null;
    const isAdding = part[0] === PLUS || part[0] === MINUS;
    sum = (isAdding || !hasOperation(sum) ? sum : OPEN + sum + CLOSE) + part;
  }
  return sum;
}

/** The sum in what was said or typed, or null when it isn't one this understands. */
export function readSpokenSum(text: string): SpokenSum | null {
  if (text.length > MAX_TEXT_LENGTH || FACTORIAL.test(text)) return null;
  const tokens = numbersToDigits(replacePhrases(tokenize(text)));
  if (!tokens.length || tokens[0] === "") return null;

  const percentQuestion = readPercentQuestion(tokens);
  if (percentQuestion) return percentQuestion;

  const isIdle = (token: string) => FILLERS.has(token) || token === "is" || token === "=";
  const words = [...tokens];
  while (words.length && isIdle(words[words.length - 1]!)) words.pop();
  const asked = words.join(" ");
  while (words.length && isIdle(words[0]!)) words.shift();
  const conversion = readConversion(asked) ?? readConversion(words.join(" "));
  if (conversion) return { ...conversion, continues: false };

  // "is" within it makes it an equation, or something else altogether.
  if (words.some((word) => word === "is" || word === "=")) return null;
  // "-5 + 3" starts at minus five; "minus 5" takes five from what there is.
  const isNegative = /^\s*[-–—−][\d.(]/.test(text);
  const sum = joinSteps(splitSteps(words), !WORDS.test(text), isNegative);
  if (!sum) return null;
  const continues = !isNegative && (isOperator(sum[0]!) || sum[0] === POWER);
  return { sum, continues };
}
