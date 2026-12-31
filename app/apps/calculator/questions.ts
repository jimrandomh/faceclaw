/**
 * What the calculator is asked that isn't a sum: an equation, whether a
 * number is prime, the sine of an angle. The maths engine (math/) answers on
 * the phone. Only when it can't, and a model is set up for the assistant, is
 * the model asked to put the question as a sum or an equation; it never does
 * the working out.
 */
import { MathSession, parseCommand } from "./math/session";
import { readSpokenSum } from "./spoken-sum";

/**
 * What a question comes to: the answer in one line, and with how the question
 * was understood (null for a sum that is still to be worked out). `isSum` when
 * it is a number or a sum, to be gone on from; anything else is only words.
 */
export type QuestionAnswer = { text: string; reading: string | null; isSum: boolean };

const DECIMAL = /^[-−]?\d[\d,]*(?:\.\d+)?$/;
const FRACTION = /^([-−]?\d+)\/(\d+)$/;
const DEGREES = / degrees?\b/;
/** The engine takes these for questions they aren't, and would answer those. */
const MISREAD = /factorial|hypotenuse/;
/** What the engine calls by name; any other letter is an unknown. */
const ENGINE_NAMES = new Set("sqrt sin cos tan asin acos atan ln log exp abs pi e".split(" "));
/** A model says more than this only when it isn't a sum. */
const MAX_NOTATION_LENGTH = 120;

/** Whether the engine took words it doesn't know for letters: "5 apples" for 5·a·p·p·l·e·s. */
function isSpelledOut(detail: string): boolean {
  const reading = detail.split("→")[0]!;
  const unknowns = new Set((reading.match(/[a-z]\w*/g) ?? []).filter((name) => !ENGINE_NAMES.has(name)));
  return unknowns.size > 1 || Array.from(unknowns).some((name) => name.length > 1);
}

/** What the maths engine makes of a question; null when it isn't sure. */
export function answerLocally(question: string, usesDegrees: boolean): QuestionAnswer | null {
  const asked = question.toLowerCase();
  if (MISREAD.test(asked)) return null;
  const command = parseCommand(asked.replace(DEGREES, ""));
  if (command?.kind !== "problem" && command?.kind !== "advanced") return null;
  const { payload, headline, detail } = new MathSession(usesDegrees || DEGREES.test(asked)).execute(command);
  if (payload.kind !== "topic" && (payload.kind !== "solution" || isSpelledOut(detail))) return null;
  const text = headline.split("\n")[0]!;
  return { text, reading: detail, isSum: DECIMAL.test(text) || FRACTION.test(text) };
}

/** The sum or equation in a model's reply, or null when it declined or explained instead. */
export function notationIn(reply: string | null): string | null {
  const notation = (reply ?? "").replace(/^```\w*$/gm, "").replace(/`/g, "").trim();
  if (!notation || notation.length > MAX_NOTATION_LENGTH || /^none\b/i.test(notation)) return null;
  return /\d/.test(notation) ? notation : null;
}

/** Answers questions with the engine first and `reword` (a model) last. */
export function questionAnswerer(reword: (question: string) => Promise<string | null>, usesDegrees: () => boolean) {
  return async (question: string): Promise<QuestionAnswer | null> => {
    const local = answerLocally(question, usesDegrees());
    if (local !== null) return local;
    const notation = notationIn(await reword(question));
    if (notation === null) return null;
    return readSpokenSum(notation) ? { text: notation, reading: null, isSum: true } : answerLocally(notation, usesDegrees());
  };
}
