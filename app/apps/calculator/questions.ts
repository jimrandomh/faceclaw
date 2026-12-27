/**
 * What the calculator is asked that isn't a sum: an equation, whether a
 * number is prime, the sine of an angle. The maths engine (math/) answers on
 * the phone. Only when it can't, and a model is set up for the assistant, is
 * the model asked to put the question as a sum or an equation; it never does
 * the working out.
 */
import { MathSession, parseCommand } from "./math/session";
import { readSpokenSum } from "./spoken-sum";

/** An equation's answers: "x = 2,  x = 3". Anything longer is the engine at a loss. */
const SOLVED = /^[a-z] = [^a-z*]+(?:,\s+[a-z] = [^a-z*]+)*$/;
const DECIMAL = /^[-−]?\d[\d,]*(?:\.\d+)?$/;
const FRACTION = /^([-−]?\d+)\/(\d+)$/;
const DEGREES = / degrees?\b/;
/** The engine takes these for questions they aren't, and would answer those. */
const MISREAD = /factorial|hypotenuse/;
/** A model says more than this only when it isn't a sum. */
const MAX_NOTATION_LENGTH = 120;

/** What the maths engine makes of a question, in one line; null when it isn't sure. */
export function answerLocally(question: string, usesDegrees: boolean): string | null {
  const asked = question.toLowerCase();
  if (MISREAD.test(asked)) return null;
  const command = parseCommand(asked.replace(DEGREES, ""));
  if (command?.kind !== "problem" && command?.kind !== "advanced") return null;
  const { payload, headline } = new MathSession(usesDegrees || DEGREES.test(asked)).execute(command);
  const line = headline.split("\n")[0]!;
  if (payload.kind === "topic") return line;
  if (payload.kind !== "solution") return null;
  const isAnswer = SOLVED.test(line) || DECIMAL.test(line) || FRACTION.test(line);
  return isAnswer ? line : null;
}

/** The sum or equation in a model's reply, or null when it declined or explained instead. */
export function notationIn(reply: string | null): string | null {
  const notation = (reply ?? "").replace(/^```\w*$/gm, "").replace(/`/g, "").trim();
  if (!notation || notation.length > MAX_NOTATION_LENGTH || /^none\b/i.test(notation)) return null;
  return /\d/.test(notation) ? notation : null;
}

/** Answers questions with the engine first and `reword` (a model) last. */
export function questionAnswerer(reword: (question: string) => Promise<string | null>, usesDegrees: () => boolean) {
  return async (question: string): Promise<string | null> => {
    const local = answerLocally(question, usesDegrees());
    if (local !== null) return local;
    const notation = notationIn(await reword(question));
    if (notation === null) return null;
    return readSpokenSum(notation) ? notation : answerLocally(notation, usesDegrees());
  };
}
