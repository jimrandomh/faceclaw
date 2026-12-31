import { hasWords } from "../util/unicode-class";

/** `firstWordEnd` and `speechEnd`: when its first and its last word end; `end` reaches into the silence after them. */
export type HeardFinal = { text: string; firstWordEnd: number; speechEnd: number; end: number; language: string; confidence: number };

/** Transcribers of the same audio settle a phrase within this much of each other's end (s). */
const END_SLACK_S = 1;
/** This confident, a transcriber has heard its own language (0.84 and up; 0.46 at most for another's). */
const SURE = 0.7;
/** How long one that is sure waits for the others to settle the same phrase, and one that isn't. */
const WAIT_MS = 1000;
const UNSURE_WAIT_MS = 2500;
/** Below this no transcriber made sense of it: noise, or a language that isn't listened for. */
const HEARD_NOTHING = 0.3;

/**
 * Tells which of several languages is spoken: a transcriber for each hears
 * all of the audio, and phrase by phrase the most confident one is right.
 * (Figures from synthesized speech in English, French, Russian and Spanish.)
 */
export class HeardLanguagePicker {
  private pending: HeardFinal[] = [];
  private settledTo = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private timerIsSure = false;

  constructor(private readonly languages: readonly string[],
    /** What was said and in which language; both empty when it was no speech in any of them. */
    private readonly onPhrase: (text: string, language: string) => void) {}

  accept(final: HeardFinal): void {
    // A slower one's version of a phrase that is settled already.
    if (final.end <= this.settledTo + END_SLACK_S / 2) return;
    if (!hasWords(final.text)) {
      // The mark that closes a sentence comes right after its words.
      const words = this.pending.filter((one) => one.language === final.language).pop();
      if (words) words.text += final.text.trim();
      return;
    }
    this.pending.push(final);
    const latest = Math.max(...this.pending.map((one) => one.end));
    if (this.languages.every((language) => this.pending.some((one) => one.language === language && one.end >= latest - END_SLACK_S))) this.settle();
    else if (final.confidence >= HEARD_NOTHING) this.wait(final.confidence >= SURE);
  }

  private wait(sure: boolean): void {
    if (this.timer !== null && (this.timerIsSure || !sure)) return;
    this.stopTimer();
    this.timerIsSure = sure;
    this.timer = setTimeout(() => this.settle(), sure ? WAIT_MS : UNSURE_WAIT_MS);
  }

  private stopTimer(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Decide on what has been heard so far, each phrase by itself: one starts after everything before it has ended. */
  settle(): void {
    this.stopTimer();
    const pending = this.pending;
    if (!pending.length) return;
    this.pending = [];
    this.settledTo = Math.max(...pending.map((one) => one.end));
    let phrase: HeardFinal[] = [], phraseEnd = Infinity;
    for (const one of [...pending].sort((a, b) => a.firstWordEnd - b.firstWordEnd)) {
      if (one.firstWordEnd > phraseEnd) {
        this.decide(phrase);
        phrase = [];
      }
      phraseEnd = phrase.length ? Math.max(phraseEnd, one.speechEnd) : one.speechEnd;
      phrase.push(one);
    }
    this.decide(phrase);
  }

  private decide(phrase: readonly HeardFinal[]): void {
    let best = "", bestConfidence = HEARD_NOTHING;
    for (const language of this.languages) {
      const heard = phrase.filter((one) => one.language === language);
      const length = heard.reduce((sum, one) => sum + one.text.length, 0);
      const confidence = length ? heard.reduce((sum, one) => sum + one.confidence * one.text.length, 0) / length : 0;
      if (confidence < bestConfidence) continue;
      best = language;
      bestConfidence = confidence;
    }
    this.onPhrase(phrase.filter((one) => one.language === best).map((one) => one.text.trim()).join(" "), best);
  }

  stop(): void {
    this.stopTimer();
    this.pending = [];
  }
}
