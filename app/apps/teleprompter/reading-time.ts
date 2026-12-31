import { clamp } from "../../util/numeric-util";

/** How many words a minute the script scrolls by itself, and the pace assumed until the speaker's own is known. */
export const DEFAULT_WORDS_PER_MINUTE = 140;
export const MIN_WORDS_PER_MINUTE = 60;
export const MAX_WORDS_PER_MINUTE = 300;

const MINUTE_MS = 60_000;
/** Longer silences are pauses, not slow speech. */
const LONGEST_GAP_MS = 4_000;
/** More words at once were skipped, not said. */
const LARGEST_STEP = 8;
/** Speech heard before its pace is believed. */
const SETTLED_MS = 10_000;
/** Speech longer ago than about this no longer counts. */
const MEMORY_MS = 60_000;
/** Under a minute, the time left is rounded up to a multiple of this. */
const SECONDS_STEP = 10;

/** How fast the speaker goes through the script, from where they are over time. */
export class SpeakingPace {
  private words = 0;
  private durationMs = 0;
  private lastPosition = 0;
  private lastAtMs: number | null = null;

  at(position: number, nowMs: number): void {
    const step = position - this.lastPosition;
    const gapMs = this.lastAtMs === null ? Infinity : nowMs - this.lastAtMs;
    this.lastPosition = position;
    this.lastAtMs = nowMs;
    if (step <= 0 || step > LARGEST_STEP || gapMs > LONGEST_GAP_MS) return;
    this.words += step;
    this.durationMs += gapMs;
    if (this.durationMs > MEMORY_MS) {
      this.words *= MEMORY_MS / this.durationMs;
      this.durationMs = MEMORY_MS;
    }
  }

  /** Words a minute; `fallback` until enough was heard. */
  wordsPerMinute(fallback: number): number {
    if (this.durationMs < SETTLED_MS) return fallback;
    return clamp((this.words * MINUTE_MS) / this.durationMs, MIN_WORDS_PER_MINUTE, MAX_WORDS_PER_MINUTE);
  }
}

/** How long `words` take, in a few characters: "4 min", "30 s". */
export function readingTimeLabel(words: number, wordsPerMinute: number): string {
  const seconds = (words * 60) / wordsPerMinute;
  const rounded = Math.ceil(seconds / SECONDS_STEP) * SECONDS_STEP;
  return rounded < 60 ? `${rounded} s` : `${Math.round(Math.max(seconds, 60) / 60)} min`;
}
