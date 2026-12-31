import { NON_WORD_RUN } from "../../util/unicode-class";

/**
 * Follows a speaker through a script from live speech-to-text. Pure logic
 * (no NativeScript imports) so it runs under plain node for the tests.
 *
 * The script is tokenized once into display tokens; the subset with a
 * non-empty normalized key are the "words" the tracker aligns against. The
 * tracker keeps `position`: the index (in word space) of the next word the
 * speaker is expected to say. Each transcript update (replace semantics: the
 * whole current utterance, partial or final) re-aligns the tail of the
 * transcript against a window of script words around the current position,
 * with a local alignment that tolerates misrecognized, skipped and ad-libbed
 * words, and moves the position to just after the last aligned script word.
 * The farther away that is, the more words have to match (matchesNeeded).
 */

export type ScriptToken = {
  /** The token as written, for display. */
  text: string;
  /** Paragraph number (newline-separated), for layout. */
  paragraph: number;
  /** Follows the token before it without a space (Chinese and Japanese characters). */
  joined: boolean;
  /** What is compared with speech (see normalizeWord), or "" for punctuation-only tokens. */
  key: string;
  /** Index into the tracker's word list, or -1 when key is empty. */
  wordIndex: number;
};

export type TokenizedScript = {
  tokens: ScriptToken[];
  /** Normalized keys of the trackable tokens, in order. */
  words: string[];
  /** Token index of each word. */
  wordTokens: number[];
};

/** Accents, Arabic vowel marks and the marks a decomposed letter leaves, the tatweel, and joiners: written or not, the word is the same. */
const MARKS = /[\u0300-\u036f\u0483-\u0487\u0591-\u05c7\u0610-\u061a\u0640\u064b-\u065f\u0670\u06d6-\u06ed\u200b-\u200f]/g;
const PUNCTUATION = new RegExp(NON_WORD_RUN.source, "g");
/** What NON_WORD_RUN leaves out: Arabic, Hebrew and Hindi punctuation. */
const MORE_PUNCTUATION = /[\u055a-\u055f\u0589\u05be\u05c0\u05c3\u05f3\u05f4\u060c\u060d\u061b\u061e\u061f\u066a-\u066d\u06d4\u0964\u0965\ufeff]/g;
/** Letters Persian and Arabic keyboards and recognizers write in different ways. */
const LETTER_VARIANTS: Record<string, string> = { "\u064a": "\u06cc", "\u0649": "\u06cc", "\u0643": "\u06a9", "\u0629": "\u0647", "\u06c0": "\u0647" };
const LETTER_VARIANT = /[\u064a\u0649\u0643\u0629\u06c0]/g;
const ARABIC_DIGIT = /[\u0660-\u0669\u06f0-\u06f9]/g;
/** Chinese and Japanese, which have no spaces between words: each character counts as a word. */
const UNSPACED = /[\u3041-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const UNSPACED_PIECES = /[\u3041-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff][^\u3041-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\w]*|[^\u3041-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g;

/** A word as it is compared: letters and digits only, in one spelling. */
export function normalizeWord(raw: string): string {
  return raw
    .normalize("NFKD")
    .replace(MARKS, "")
    .toLowerCase()
    .replace(PUNCTUATION, "")
    .replace(MORE_PUNCTUATION, "")
    .replace(LETTER_VARIANT, (letter) => LETTER_VARIANTS[letter]!)
    // Both sets of digits have their value in the low four bits.
    .replace(ARABIC_DIGIT, (digit) => String(digit.charCodeAt(0) & 0xf));
}

/** The words of a line as written, those of unspaced scripts character by character. */
function splitWords(line: string): { text: string; joined: boolean }[] {
  return line.split(/\s+/).filter(Boolean).flatMap((text) =>
    (UNSPACED.test(text) ? text.match(UNSPACED_PIECES)! : [text]).map((piece, index) => ({ text: piece, joined: index > 0 })));
}

export function tokenizeScript(text: string): TokenizedScript {
  const tokens: ScriptToken[] = [];
  const words: string[] = [];
  const wordTokens: number[] = [];
  text.replace(/\r\n?/g, "\n").split("\n").forEach((line, paragraph) => {
    for (const word of splitWords(line)) {
      const key = normalizeWord(word.text);
      if (key) {
        words.push(key);
        wordTokens.push(tokens.length);
      }
      tokens.push({ ...word, paragraph, key, wordIndex: key ? words.length - 1 : -1 });
    }
  });
  return { tokens, words, wordTokens };
}

/** Split a transcript into normalized keys, dropping empties. */
export function transcriptKeys(text: string): string[] {
  return splitWords(text).map((word) => normalizeWord(word.text)).filter(Boolean);
}

// Function words match so often that on their own they say little about
// where the speaker is; they count for less than content words.
const STOP_WORDS = new Set([
  "a", "an", "the", "and", "or", "but", "of", "to", "in", "on", "at", "for", "is", "it", "its",
  "i", "we", "you", "he", "she", "they", "that", "this", "as", "be", "are", "was", "were",
  "with", "by", "so", "if", "not", "no", "do", "have", "has", "had", "will", "can",
  // Persian: and, in, to, from, that, this, (object marker), with, is, for, a, that, (plural and verb parts), one.
  "و", "در", "به", "از", "که", "این", "را", "با", "است", "برای", "ان", "ها", "های", "می", "یک",
]);

const MATCH_SCORE = 3;
const STOP_WORD_MATCH_SCORE = 1.5;
/** A fuzzy (edit-distance 1) or prefix match: real evidence, but weaker. */
const FUZZY_MATCH_SCORE = 2;
const MISMATCH_SCORE = -2;
const GAP_SCORE = -1.5;
/** The alignment must be worth at least this for each word it needs, so that common words alone don't move the position. */
const MIN_SCORE_PER_NEEDED_MATCH = 2.25;
/** How many words must match to go that many script words away, in either direction. */
const EVIDENCE = [{ within: 8, matches: 2 }, { within: 30, matches: 3 }, { within: 80, matches: 4 }] as const;
const MAX_MATCHES_NEEDED = 5;
/** Steps back this small are the recognizer changing its mind, not the speaker going back. */
const MIN_STEP_BACK = 4;
/** Per-word cost of ending an alignment away from the expected position (a tie-breaker). */
const FORWARD_DISTANCE_COST = 0.02;
const BACKWARD_DISTANCE_COST = 0.1;

export type TrackerOptions = {
  /** Script words before the current position that stay in play (repeats, backtracking): no fewer than ahead, to come back from a wrong jump. */
  back?: number;
  /** Script words after the current position that stay in play (skipping ahead). */
  ahead?: number;
  /** Only the last this-many transcript words are aligned. */
  tailWords?: number;
};

const DEFAULT_OPTIONS: Required<TrackerOptions> = { back: 160, ahead: 160, tailWords: 10 };
/** Words of a finished utterance the next one is aligned together with, so its first words already count. */
const CONTEXT_WORDS = 6;

function matchesNeeded(distance: number): number {
  return EVIDENCE.find(({ within }) => Math.abs(distance) <= within)?.matches ?? MAX_MATCHES_NEEDED;
}

/**
 * Edit distance capped at 1 (true when the strings are within one edit),
 * which covers the typical STT slip: a dropped/extra letter or a substitution.
 */
export function withinOneEdit(a: string, b: string): boolean {
  if (a === b) return true;
  const lengthDelta = a.length - b.length;
  if (lengthDelta > 1 || lengthDelta < -1) return false;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < short.length && j < long.length) {
    if (short[i] === long[j]) {
      i++;
      j++;
      continue;
    }
    if (++edits > 1) return false;
    if (short.length === long.length) {
      i++;
    }
    j++;
  }
  return edits + (long.length - j) <= 1;
}

/** Score of aligning transcript key `spoken` with script key `expected`. */
function matchScore(spoken: string, expected: string, isLastSpoken: boolean): number {
  if (spoken === expected) {
    return STOP_WORDS.has(expected) || UNSPACED.test(expected) ? STOP_WORD_MATCH_SCORE : MATCH_SCORE;
  }
  // The final transcript word is often still being recognized: a prefix of
  // the script word counts, once it is long enough not to be noise.
  if (isLastSpoken && spoken.length >= 2 && expected.length > spoken.length && expected.startsWith(spoken)) {
    return FUZZY_MATCH_SCORE;
  }
  if (spoken.length >= 5 && expected.length >= 5 && withinOneEdit(spoken, expected)) {
    return FUZZY_MATCH_SCORE;
  }
  return MISMATCH_SCORE;
}

export type AlignmentResult = {
  /** Index (in the script word list) of the word after the last aligned one; the new position. */
  position: number;
  score: number;
  matchedWords: number;
};

/**
 * Align the transcript tail against script words [windowStart, windowEnd).
 * Local alignment (free start on both sides) that must consume the last
 * transcript word and may end anywhere in the window. A word written as two
 * and heard as one, or the other way around, matches too. Returns null when
 * no alignment has the evidence its distance asks for.
 */
export function alignTail(
  words: readonly string[],
  spoken: readonly string[],
  windowStart: number,
  windowEnd: number,
  expectedPosition: number,
): AlignmentResult | null {
  const m = spoken.length;
  const n = windowEnd - windowStart;
  if (m === 0 || n <= 0) return null;

  // score[i, j]: best score of an alignment ending with spoken[i-1] / window[j-1]
  // (or a gap), clamped at 0 (free start). Along the path that produced it,
  // matches counts the spoken words that matched and starts is the window
  // column it began after.
  const width = n + 1;
  const score = new Float64Array((m + 1) * width);
  const matches = new Uint16Array((m + 1) * width);
  const starts = new Uint16Array((m + 1) * width);
  for (let i = 1; i <= m; i++) {
    const heard = spoken[i - 1]!;
    const heardPair = i > 1 ? spoken[i - 2]! + heard : null;
    for (let j = 1; j <= n; j++) {
      const here = i * width + j;
      const expected = words[windowStart + j - 1]!;
      let best = 0;
      let bestMatches = 0;
      let bestStart = j;
      const consider = (from: number, column: number, gain: number, matched: number) => {
        const total = score[from]! + gain;
        if (total <= best) return;
        best = total;
        bestMatches = matches[from]! + matched;
        bestStart = score[from]! > 0 ? starts[from]! : column;
      };
      const single = matchScore(heard, expected, i === m);
      consider(here - width - 1, j - 1, single, single > 0 ? 1 : 0);
      if (heardPair === expected) consider(here - 2 * width - 1, j - 1, MATCH_SCORE, 1);
      if (j > 1 && heard.length > expected.length && words[windowStart + j - 2]! + expected === heard) {
        consider(here - width - 2, j - 2, MATCH_SCORE, 1);
      }
      consider(here - 1, j, GAP_SCORE, 0);
      consider(here - width, j, GAP_SCORE, 0);
      score[here] = best;
      matches[here] = bestMatches;
      starts[here] = bestStart;
    }
  }

  let result: AlignmentResult | null = null;
  let bestAdjusted = -Infinity;
  for (let j = 1; j <= n; j++) {
    const end = m * width + j;
    const needed = matchesNeeded(windowStart + starts[end]! - expectedPosition);
    if (matches[end]! < needed || score[end]! < needed * MIN_SCORE_PER_NEEDED_MATCH) continue;
    const position = windowStart + j;
    const distance = position - expectedPosition;
    const adjusted = score[end]! - (distance >= 0 ? distance * FORWARD_DISTANCE_COST : -distance * BACKWARD_DISTANCE_COST);
    if (adjusted <= bestAdjusted) continue;
    bestAdjusted = adjusted;
    result = { position, score: score[end]!, matchedWords: matches[end]! };
  }
  return result;
}

export class ScriptTracker {
  private readonly options: Required<TrackerOptions>;
  /** Index of the next word the speaker is expected to say (0..words.length). */
  position = 0;
  /** The last words of the utterance before this one. */
  private context: string[] = [];
  /** Words in the utterance so far, and how many of them were said before the position was last set by hand. */
  private heard = 0;
  private heardBeforeAnchor = 0;

  constructor(
    private readonly words: readonly string[],
    options: TrackerOptions = {},
  ) {
    this.options = { ...DEFAULT_OPTIONS, ...options };
  }

  get wordCount(): number {
    return this.words.length;
  }

  /** Jump the expected position (a line back or forward, restart). What was said until now no longer counts. */
  anchor(position: number): void {
    this.position = Math.max(0, Math.min(this.words.length, position));
    this.context = [];
    this.heardBeforeAnchor = this.heard;
  }

  /**
   * Apply a transcript update (the whole current utterance, partial or
   * final). Returns true when the position moved.
   */
  feed(text: string, isFinal = false): boolean {
    const all = transcriptKeys(text);
    // Far fewer words than before: another utterance began without the last one's final.
    if (all.length < this.heardBeforeAnchor / 2) this.heardBeforeAnchor = 0;
    const keys = all.slice(this.heardBeforeAnchor);
    this.heard = all.length;
    const moved = keys.length > 0 && this.follow([...this.context, ...keys].slice(-this.options.tailWords));
    if (isFinal) {
      this.context = [...this.context, ...keys].slice(-CONTEXT_WORDS);
      this.heard = this.heardBeforeAnchor = 0;
    }
    return moved;
  }

  private follow(tail: readonly string[]): boolean {
    const windowStart = Math.max(0, this.position - this.options.back);
    const windowEnd = Math.min(this.words.length, this.position + this.options.ahead);
    const result = alignTail(this.words, tail, windowStart, windowEnd, this.position);
    if (!result || result.position === this.position) return false;
    if (result.position < this.position && this.position - result.position < MIN_STEP_BACK) return false;
    this.position = result.position;
    return true;
  }
}
