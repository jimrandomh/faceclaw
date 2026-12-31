/**
 * What the calculator holds: the sum being entered, its answer, and the
 * answers before it. Keys and words both end up in the same sum, so a sum
 * that was said can be corrected with the keys and one that was typed can be
 * finished by voice. It outlives the window, and the earlier answers outlive
 * the app.
 */
import { getStringSetting, setStringSetting } from "../../native/settings-store";
import { errorForLog } from "../../util/error-for-log";
import { type QuestionAnswer } from "./questions";
import { readSpokenSum, THAT, type SpokenSum } from "./spoken-sum";
import {
  answerMark,
  CLOSE,
  completeSum,
  endsValue,
  engineSum,
  evaluateSum,
  formatNumber,
  formatSum,
  fraction,
  type Fraction,
  groupDigits,
  hasOperation,
  isDigit,
  isOperator,
  MINUS,
  type NumberText,
  numberLine,
  OPEN,
  openBrackets,
  SumError,
  type SumProblem,
  type SumText,
  TIMES,
  ZERO,
} from "./sum";

export const BACKSPACE = "backspace";
export const CLEAR = "C";
export const EQUALS = "=";
/** One key for both: whichever fits. */
export const BRACKETS = "( )";
/** A digit, ".", an operator, "%", or one of the above. */
export type CalculatorKey = string;

export type EarlierSum = { sum: string; answer: string; value: Fraction };

export type CalculatorAnswer =
  | { kind: "number"; number: NumberText; unit: string; isFinal: boolean }
  /** Said in words: why there is no number, or an answer that isn't one. */
  | { kind: "words"; text: string };

/** What a question that isn't a sum comes to; null when it can't be answered. */
export type QuestionAnswerer = (question: string) => Promise<QuestionAnswer | null>;

export const HISTORY_KEY = "calculator.history";
const MAX_HISTORY = 30;
/** Answers with more digits than this aren't kept for the next time. */
const MAX_STORED_DIGITS = 400;
/** More than fits any display; a stuck key stops here, and something said that is longer is no sum. */
const MAX_SUM_LENGTH = 60;
/** Digits an answer in another unit is rounded to. */
const UNIT_DIGITS = 7;

const PROBLEM_WORDS: Record<SumProblem, string> = {
  "divided-by-zero": "Can't divide by zero",
  "too-big": "Too big to work out",
  "not-real": "No real answer",
  "unreadable": "That isn't a whole sum",
};
const NOT_UNDERSTOOD = "Didn't understand";
const WORKING = "Working on it";
const CLEAR_WORDS = /^(?:clear|clear all|clear it|start over|reset|delete all)[.!]?$/i;
const CANCEL_WORDS = /^(?:cancel|never ?mind|forget it)[.!]?$/i;

/** Asks for something of its own, and doesn't finish a sum. */
const QUESTION = /^\s*(?:what|how)\b/i;

const LONE_NUMBER = new RegExp(`^${MINUS}?[\\d.]*$`);

type StoredSum = { sum: string; answer: string; n: string; d: string };

function loadHistory(): EarlierSum[] {
  try {
    const stored: unknown = JSON.parse(getStringSetting(HISTORY_KEY, "[]"));
    if (!Array.isArray(stored)) return [];
    return stored.slice(0, MAX_HISTORY).map(({ sum, answer, n, d }: StoredSum) => ({
      sum: String(sum), answer: String(answer), value: fraction(BigInt(n), BigInt(d)),
    }));
  } catch {
    return [];
  }
}

export class CalculatorModel {
  /** Rebound by the window; answers can come later than the question. */
  onChanged: () => void = () => {};

  private sum: SumText = "";
  /** The exact earlier answers within the sum (see answerMark). */
  private answers: Fraction[] = [];
  /** The sum is finished: a digit starts the next one, an operator goes on from the answer. */
  private isDone = false;
  /** The words said, shown in place of a sum that wasn't put that way, and what its answer is in. */
  private asked: { text: string; unit: string } | null = null;
  /** Said about the last question; the next key puts it away, the sum under it unharmed. */
  private reply: { heard: string; text: string } | null = null;
  /** Grows with every change, so that a late answer to an old question is dropped. */
  private revision = 0;
  private earlier: EarlierSum[] | null = null;

  constructor(private readonly answerQuestion: QuestionAnswerer) {}

  /** The finished sums, the latest first. */
  private get history(): readonly EarlierSum[] {
    return (this.earlier ??= loadHistory());
  }

  /** The sums before the one standing there, the latest first. */
  get earlierSums(): readonly EarlierSum[] {
    return this.isDone && this.isRemembered ? this.history.slice(1) : this.history;
  }

  get hasHistory(): boolean {
    return this.history.length > 0;
  }

  get isEmpty(): boolean {
    return this.sum === "" && this.reply === null;
  }

  /** Whether the wearer is partway through entering something. */
  get isEntering(): boolean {
    return this.sum !== "" && !this.isDone;
  }

  /** The line over the answer: the sum, or what was heard. Empty while it would only repeat the answer. */
  get sumLine(): string {
    if (this.reply) return this.reply.heard;
    if (this.asked) return this.asked.text;
    if (!hasOperation(this.sum)) return "";
    return formatSum(this.sum, this.answers) + (this.isDone ? ` ${EQUALS}` : "");
  }

  /** The answer so far, worked out again with every key. */
  get answer(): CalculatorAnswer | null {
    if (this.reply) return { kind: "words", text: this.reply.text };
    if (this.sum === "") return { kind: "number", number: formatNumber(ZERO), unit: "", isFinal: false };
    // A lone number shows as it is typed: "12.", "0.50".
    if (!this.isDone && LONE_NUMBER.test(this.sum)) return { kind: "number", number: { digits: groupDigits(this.sum), exponent: null }, unit: "", isFinal: false };
    const result = this.result();
    if (typeof result !== "string") return this.numberAnswer(result);
    if (result === "unreadable" && !this.isDone) return null;
    // Partway into "÷ 0.5" it only looks like dividing by zero.
    if (/\.0*$/.test(this.sum)) return null;
    return { kind: "words", text: PROBLEM_WORDS[result] };
  }

  /** What stands there, for the Explain and Graph view; null when that is no problem at all. */
  get problem(): string | null {
    if (this.reply) return this.reply.heard;
    if (this.asked && !this.asked.unit) return this.asked.text;
    return engineSum(completeSum(this.sum), this.answers);
  }

  press(key: CalculatorKey): void {
    this.revision++;
    if (this.reply) {
      this.reply = null;
      if (key === BACKSPACE) return;
    }
    switch (key) {
      case CLEAR:
        this.clear();
        return;
      case EQUALS:
        this.finish();
        return;
      case BACKSPACE:
        // After an answer this takes its sum up again, to put something right.
        if (this.asked) this.startOver();
        this.isDone = false;
        this.sum = this.sum.slice(0, -1);
        return;
      case BRACKETS:
        this.enterBracket();
        return;
      default:
        if (isDigit(key) || key === ".") this.enterDigit(key);
        else this.enterOperator(key);
    }
  }

  clear(): void {
    this.revision++;
    this.remember();
    this.reply = null;
    this.startOver();
  }

  clearHistory(): void {
    this.earlier = [];
    this.storeHistory();
  }

  /** Put an earlier answer into the sum. */
  reuse(entry: EarlierSum): void {
    this.revision++;
    this.reply = null;
    this.enterValue(entry.value);
  }

  /**
   * Take in something said, or typed on the phone, and answer it; the reply
   * is also returned with how the question was understood, for the assistant,
   * whose questions stand alone: they don't finish a sum the wearer began.
   * Sums are answered before this returns; only what isn't one is worth
   * waiting for.
   */
  async say(text: string, standsAlone = QUESTION.test(text)): Promise<{ ok: boolean; text: string }> {
    const heard = text.trim();
    const revision = ++this.revision;
    this.reply = null;
    if (!heard || CANCEL_WORDS.test(heard)) return { ok: true, text: "" };
    if (CLEAR_WORDS.test(heard)) {
      this.clear();
      return { ok: true, text: "" };
    }
    if (this.enterSpoken(heard, standsAlone)) return this.spokenReply();

    this.reply = { heard, text: WORKING };
    let answer: QuestionAnswer | null = null;
    try {
      answer = await this.answerQuestion(heard);
    } catch (error) {
      console.warn(`calculator question failed: ${errorForLog(error)}`);
    }
    const isCurrent = revision === this.revision;
    // A number, or reworded into a sum by the model: worked out here like any other.
    if (isCurrent && answer?.isSum) {
      this.reply = null;
      if (this.enterSpoken(answer.text, standsAlone, heard)) {
        this.onChanged();
        return this.spokenReply(answer.reading);
      }
    }
    const reading = answer?.reading ?? null;
    if (isCurrent) {
      this.reply = { heard, text: answer && reading !== null ? answer.text : NOT_UNDERSTOOD };
      this.onChanged();
    }
    return { ok: reading !== null, text: reading ?? NOT_UNDERSTOOD };
  }

  // -------------------------------------------------------------------------

  private result(): Fraction | SumProblem {
    try {
      return evaluateSum(completeSum(this.sum), this.answers);
    } catch (error) {
      if (error instanceof SumError) return error.problem;
      throw error;
    }
  }

  private numberAnswer(value: Fraction): Extract<CalculatorAnswer, { kind: "number" }> {
    const unit = this.asked?.unit ?? "";
    return { kind: "number", number: formatNumber(value, unit ? UNIT_DIGITS : undefined), unit, isFinal: this.isDone };
  }

  /** The sum with its answer; `reading` of an answer that came without a sum. */
  private spokenReply(reading: string | null = null): { ok: boolean; text: string } {
    const answer = this.answer;
    if (answer?.kind !== "number") return { ok: false, text: answer?.text ?? NOT_UNDERSTOOD };
    const result = numberLine(answer.number) + answer.unit;
    if (reading && !hasOperation(this.sum)) return { ok: true, text: reading };
    const sum = this.asked?.text ?? (hasOperation(this.sum) ? formatSum(this.sum, this.answers) : "");
    return { ok: true, text: sum ? `${sum} → ${result}` : result };
  }

  private get last(): string {
    return this.sum[this.sum.length - 1] ?? "";
  }

  private startOver(): void {
    this.sum = "";
    this.answers = [];
    this.isDone = false;
    this.asked = null;
  }

  private append(text: SumText): void {
    if (this.sum.length + text.length <= MAX_SUM_LENGTH) this.sum += text;
  }

  /** Make the answer the start of the next sum, exact however it was shown. */
  private goOnFromAnswer(): void {
    const result = this.result();
    this.startOver();
    if (typeof result === "string") return;
    this.answers = [result];
    this.sum = answerMark(0);
  }

  private enterDigit(key: string): void {
    if (this.isDone) this.startOver();
    const number = /[\d.]*$/.exec(this.sum)![0];
    if (key === "." && number.includes(".")) return;
    if (number === "0" && key !== ".") this.sum = this.sum.slice(0, -1);
    const isAfterValue = number === "" && endsValue(this.last);
    this.append((isAfterValue ? TIMES : "") + (key === "." && number === "" ? "0." : key));
  }

  private enterOperator(key: string): void {
    if (this.isDone) this.goOnFromAnswer();
    const isSign = key === MINUS && (this.sum === "" || /[×÷(^√]$/.test(this.sum));
    if (isSign) {
      this.append(key);
      return;
    }
    // Changing one's mind about an operator replaces it.
    while (isOperator(this.last)) this.sum = this.sum.slice(0, -1);
    if (endsValue(this.last)) this.append(key);
  }

  private enterBracket(): void {
    if (this.isDone) this.startOver();
    if (openBrackets(this.sum) > 0 && endsValue(this.last)) this.append(CLOSE);
    else this.append((endsValue(this.last) ? TIMES : "") + OPEN);
  }

  private enterValue(value: Fraction): void {
    if (this.isDone) this.startOver();
    // A number standing alone, or just begun, gives way to it.
    if (!hasOperation(this.sum)) this.startOver();
    else if (/[\d.]$/.test(this.sum)) this.sum = this.sum.replace(/[\d.]+$/, "");
    this.answers.push(value);
    this.append((endsValue(this.last) ? TIMES : "") + answerMark(this.answers.length - 1));
  }

  private finish(): void {
    if (this.isDone || !hasOperation(this.sum)) return;
    const complete = completeSum(this.sum);
    if (!hasOperation(complete) || typeof this.result() === "string") return;
    this.sum = complete;
    this.isDone = true;
    this.remember();
  }

  /** Enter a sum put in words; false when it isn't one. `question` is what was asked, if that was put otherwise. */
  private enterSpoken(text: string, standsAlone: boolean, question = ""): boolean {
    const spoken = readSpokenSum(text);
    if (!spoken) return false;
    const before = { sum: this.sum, answers: [...this.answers], isDone: this.isDone, asked: this.asked };
    if (!this.placeSpoken(spoken, standsAlone) || this.sum.length > MAX_SUM_LENGTH || this.result() === "unreadable") {
      Object.assign(this, before);
      return false;
    }
    // An answer that is a lone number needs its question beside it.
    const isOnlyAnswer = question !== "" && !hasOperation(this.sum);
    if (spoken.unit || isOnlyAnswer) this.asked = { text: question || text.trim(), unit: spoken.unit ?? "" };
    // Breaking off after an operator, it waits for the rest.
    if (completeSum(this.sum) === this.sum) {
      this.isDone = isOnlyAnswer || hasOperation(this.sum);
      this.remember();
    }
    return true;
  }

  private placeSpoken(spoken: SpokenSum, standsAlone: boolean): boolean {
    const usesAnswer = spoken.sum.includes(THAT);
    const isStanding = (this.isDone || !standsAlone) && completeSum(this.sum) !== "" && typeof this.result() !== "string";
    if (spoken.continues || usesAnswer) {
      if (isStanding) {
        if (this.isDone || usesAnswer) this.goOnFromAnswer();
        else this.sum = completeSum(this.sum);
        this.sum = usesAnswer ? spoken.sum.split(THAT).join(this.sum) : this.sum + spoken.sum;
        this.isDone = false;
        return true;
      }
      if (usesAnswer || !spoken.sum.startsWith(MINUS)) return false;
    }
    // "45 times" ... "12".
    const isAwaited = !standsAlone && !this.isDone && this.sum !== "" && !endsValue(this.last) && !spoken.unit;
    if (isAwaited) {
      this.sum += hasOperation(spoken.sum) ? OPEN + spoken.sum + CLOSE : spoken.sum;
      return true;
    }
    this.remember();
    this.startOver();
    this.sum = spoken.sum;
    return true;
  }

  /** Keep the sum among the earlier ones, unless it is unfinished or there already. */
  private remember(): void {
    const entry = this.entry();
    if (!entry || this.isRemembered) return;
    this.earlier = [entry, ...this.history].slice(0, MAX_HISTORY);
    this.storeHistory();
  }

  private get isRemembered(): boolean {
    const entry = this.entry(), latest = this.history[0];
    return entry !== null && latest?.sum === entry.sum && latest.answer === entry.answer;
  }

  private entry(): EarlierSum | null {
    if (!hasOperation(this.sum) || completeSum(this.sum) !== this.sum) return null;
    const value = this.result();
    if (typeof value === "string") return null;
    const { number, unit } = this.numberAnswer(value);
    return { sum: this.asked?.text ?? formatSum(this.sum, this.answers), answer: numberLine(number) + unit, value };
  }

  private storeHistory(): void {
    const stored: StoredSum[] = this.history
      .map(({ sum, answer, value }) => ({ sum, answer, n: String(value.n), d: String(value.d) }))
      .filter(({ n, d }) => n.length + d.length <= MAX_STORED_DIGITS);
    setStringSetting(HISTORY_KEY, JSON.stringify(stored));
  }
}
