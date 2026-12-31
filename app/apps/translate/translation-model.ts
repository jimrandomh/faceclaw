import type { SpokenLanguage } from "../../speech/languages";
import { hasWords } from "../../util/unicode-class";
import { wrapTranscribeText } from "../transcribe/transcript-model";

type TranscriptEvent = { text: string; isFinal: boolean; language?: string };

/**
 * The language something was said in ("" when it isn't known) and the one to
 * translate it into. `back`: in a conversation where it isn't known, what to
 * translate it into if it turns out to be in `to`.
 */
export type Route = { from: SpokenLanguage | ""; to: SpokenLanguage; back?: SpokenLanguage };

/**
 * One block of speech (up to a pause) and its translation. The last
 * block may still be live, its transcript revising; it is translated
 * provisionally as it grows, then again once final if its text changed.
 */
export type TranslationSegment = {
  source: string;
  route: Route;
  /** Committed by the transcriber; a live block's source still revises. */
  final: boolean;
  /** The latest finished translation, of `translatedSource`. */
  translation: string;
  /** What `translation` translates: null until one finishes, behind `source` while provisional. */
  translatedSource: string | null;
  /** The text streamed so far by the request in flight for this block, else null. */
  streaming: string | null;
  /** A source whose translation failed; not retried until the source changes. */
  failedSource: string | null;
};

export type TranslationTurn = { source: string; translation: string };

/** A request: a block's source as sent, with the finished turns before it. */
export type TranslationJob = {
  segment: TranslationSegment;
  /** The source sent (a live block's moves on while the request is in flight). */
  source: string;
  /** Earlier translated turns, oldest first. */
  context: TranslationTurn[];
};

export type TranslationLine = { text: string; gray: number };

// Earlier turns sent with each request, so pronouns, names, and topic carry
// over between requests; bounded so a long session's requests stay small.
const CONTEXT_TURNS = 4;
const CONTEXT_CHARS = 800;
// A live block is translated again once its text has changed length by this
// much since the last request, so a trickle of revisions (punctuation, one
// corrected word) doesn't spend a request each. A final is always redone.
const PROVISIONAL_MIN_CHANGE = 3;

const TRANSLATION_GRAY = 230;
const PROVISIONAL_GRAY = 170;
const ORIGINAL_GRAY = 120;
const LIVE_GRAY = 90;

function newSegment(source: string, route: Route, final: boolean): TranslationSegment {
  return { source, route, final, translation: "", translatedSource: null, streaming: null, failedSource: null };
}

/** Whether a block's current source still needs a translation request. */
function wantsTranslation(segment: TranslationSegment): boolean {
  const { source, translatedSource } = segment;
  if (!hasWords(source) || source === translatedSource || source === segment.failedSource) return false;
  return segment.final || translatedSource === null || Math.abs(source.length - translatedSource.length) >= PROVISIONAL_MIN_CHANGE;
}

/**
 * The Translate app's conversation: blocks of speech with their translations.
 * Translation is serial (one request at a time, in order, so each can carry
 * the turns before it as context): final blocks first, then the live one.
 * Finals that arrive while a request is in flight merge into one waiting
 * block, so a slow model batches the backlog instead of falling further
 * behind one request per pause.
 */
export class TranslationModel {
  readonly segments: TranslationSegment[] = [];
  private active: TranslationJob | null = null;
  // The block endBlock ended, while its capture may still have its last words.
  private ended: TranslationSegment | null = null;

  /** `route` tells which way something said is to be translated, given the language it was heard as if that is known. */
  constructor(private readonly route: (text: string, language?: string) => Route) {}

  /**
   * Take a transcript event (replace semantics within the live block).
   * Returns true when it made the request in flight moot (its block was
   * finalized as other text, goes the other way, or was dropped); that request is abandoned here, and
   * the caller should cancel it. `late`: it comes from the capture whose block
   * endBlock ended, and belongs to that.
   */
  accept(event: TranscriptEvent, late = false): boolean {
    const text = event.text.trim();
    if (this.ended) {
      if (late && !text && !event.isFinal) return false;
      this.ended.final = !late;
      if (!late || event.isFinal) this.ended = null;
    }
    const last = this.segments[this.segments.length - 1];
    const live = last && !last.final ? last : null;
    if (!event.isFinal) {
      if (live) {
        live.source = text;
        return this.reroute(live, event.language);
      }
      if (text) this.segments.push(newSegment(text, this.route(text, event.language), false));
      return false;
    }
    const finalText = text || live?.source || "";
    if (!live) {
      const route = this.route(finalText, event.language);
      if (finalText && !this.mergeIntoWaiting(finalText, route)) this.segments.push(newSegment(finalText, route, true));
      return false;
    }
    let moot = this.active?.segment === live && this.active.source !== finalText;
    if (moot) this.abandonActive();
    live.source = finalText;
    if (finalText) moot = this.reroute(live, event.language) || moot;
    if (!finalText || (this.active?.segment !== live && live.translatedSource === null && this.mergeIntoWaiting(finalText, live.route, live))) {
      this.segments.pop();
      return moot;
    }
    live.final = true;
    return moot;
  }

  /**
   * What is being said ends here, as far as it was heard: what comes next is
   * from another capture. Returns true when that made the request in flight moot.
   */
  endBlock(): boolean {
    const live = this.segments[this.segments.length - 1];
    if (!live || live.final) return false;
    const moot = this.active?.segment === live && (this.active.source !== live.source || !hasWords(live.source));
    if (moot) this.abandonActive();
    if (!hasWords(live.source)) {
      this.segments.pop();
      return moot;
    }
    live.final = true;
    this.ended = live;
    return moot;
  }

  /** More words can show the live block to be in the other language; true when that made the request in flight moot. */
  private reroute(live: TranslationSegment, language?: string): boolean {
    const before = live.route.to;
    live.route = this.route(live.source, language);
    if (live.route.to === before) return false;
    live.translation = "";
    live.translatedSource = null;
    live.failedSource = null;
    if (this.active?.segment !== live) return false;
    this.abandonActive();
    return true;
  }

  /**
   * Take the next request to make, or null while one is in flight or nothing
   * waits. `ready` can hold back a block that isn't to be translated yet.
   */
  nextJob(ready: (segment: TranslationSegment) => boolean = () => true): TranslationJob | null {
    if (this.active) return null;
    const segment = this.segments.find((candidate) => wantsTranslation(candidate) && ready(candidate));
    if (!segment) return null;
    segment.streaming = "";
    this.active = { segment, source: segment.source, context: this.contextBefore(segment) };
    return this.active;
  }

  isActive(job: TranslationJob): boolean {
    return this.active === job;
  }

  /** Streamed text for the request in flight; false when `job` isn't it any more. */
  progress(job: TranslationJob, textSoFar: string): boolean {
    if (this.active !== job) return false;
    job.segment.streaming = textSoFar;
    return true;
  }

  complete(job: TranslationJob, translation: string): void {
    if (this.active !== job) return;
    this.active = null;
    job.segment.streaming = null;
    job.segment.translation = translation;
    job.segment.translatedSource = job.source;
  }

  fail(job: TranslationJob): void {
    if (this.active !== job) return;
    this.active = null;
    job.segment.streaming = null;
    job.segment.failedSource = job.source;
  }

  private abandonActive(): void {
    if (this.active) this.active.segment.streaming = null;
    this.active = null;
  }

  /**
   * Append a final to the block before `before` (default: the end) when that
   * block is final, goes the same way and is still waiting for its first
   * request. Returns whether it did.
   */
  private mergeIntoWaiting(finalText: string, route: Route, before?: TranslationSegment): boolean {
    const index = (before ? this.segments.indexOf(before) : this.segments.length) - 1;
    const waiting = this.segments[index];
    if (!waiting?.final || waiting.translatedSource !== null || waiting.failedSource !== null) return false;
    if (this.active?.segment === waiting || waiting.route.from !== route.from || waiting.route.to !== route.to) return false;
    waiting.source = `${waiting.source} ${finalText}`;
    return true;
  }

  private contextBefore(segment: TranslationSegment): TranslationTurn[] {
    const turns: TranslationTurn[] = [];
    let chars = 0;
    for (let index = this.segments.indexOf(segment) - 1; index >= 0 && turns.length < CONTEXT_TURNS; index--) {
      const earlier = this.segments[index]!;
      if (!earlier.final || earlier.translatedSource !== earlier.source || !earlier.translation) continue;
      chars += earlier.source.length + earlier.translation.length;
      if (turns.length && chars > CONTEXT_CHARS) break;
      turns.unshift({ source: earlier.source, translation: earlier.translation });
    }
    return turns;
  }

  /**
   * Display lines: each block's translation, bright once settled (final, and
   * of its final text) and dimmer while provisional; its original, dim, above
   * it when `showOriginal` is on and in its place until a translation
   * arrives. A redo streams in over the translation it replaces only once it
   * is as long, so the text doesn't shrink and regrow.
   */
  lines(measure: (text: string) => number, maxWidth: number, showOriginal: boolean): TranslationLine[] {
    const lines: TranslationLine[] = [];
    const push = (text: string, gray: number) => {
      for (const line of wrapTranscribeText(measure, text, maxWidth)) lines.push({ text: line, gray });
    };
    for (const segment of this.segments) {
      if (!segment.source) continue;
      const settled = segment.final && segment.translatedSource === segment.source;
      const finished = segment.translation.trim();
      const streaming = segment.streaming?.trim() ?? "";
      const translation = streaming.length >= finished.length ? streaming : finished;
      // A settled, empty translation is noise the model chose to drop.
      if (showOriginal || (!translation && !settled)) push(segment.source, segment.final ? ORIGINAL_GRAY : LIVE_GRAY);
      if (translation) push(translation, settled ? TRANSLATION_GRAY : PROVISIONAL_GRAY);
    }
    return lines;
  }

  /** Plain-text transcript for saving: each final original, then its translation. */
  savedText(): string {
    return this.segments
      .filter((segment) => segment.final && hasWords(segment.source))
      .map((segment) => {
        const translation = segment.translation.trim();
        if (!translation && segment.failedSource === segment.source) return `${segment.source}\n→ (not translated)`;
        if (!translation || translation === segment.source.trim()) return segment.source;
        return `${segment.source}\n→ ${translation}`;
      })
      .join("\n\n");
  }
}
