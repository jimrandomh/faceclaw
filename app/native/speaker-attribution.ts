import { type SpeakerTimeline, type SpeakerWho } from "./speaker-timeline";

/** Who spoke a transcript phrase, as far as the speaker tracker could tell. Never a saved name. */
export type SpeakerAttribution = {
  who: SpeakerWho;
  /** Which other voice (1, 2, ...) for `other`, else 0. */
  id: number;
  /** Share of the phrase's labelled speech that is this speaker's, in (0, 1]. */
  share: number;
  /** Share of it that is the wearer's. */
  wearerShare: number;
};

/** A phrase's first words reach the transcript this long after they were spoken, so look back that far. */
export const PHRASE_LEAD_MS = 1500;
/** Less labelled speech than this is not enough to name a speaker. */
export const MIN_SPEECH_MS = 500;
/** A speaker must have at least this share of a phrase for an app to act on it. */
export const CONFIDENT_SHARE = 0.6;

/**
 * Attributes the phrases of a transcript stream: a phrase runs from its first event to its final one,
 * and is given to whoever the timeline says spoke most of that time.
 */
export class PhraseSpeaker {
  private startMs: number | null = null;

  constructor(private readonly timeline: () => SpeakerTimeline | null) {}

  /** The speaker for a transcript event arriving at `nowMs`, or undefined when unknown. */
  attribute(isFinal: boolean, nowMs: number): SpeakerAttribution | undefined {
    if (this.startMs === null) this.startMs = nowMs;
    const span = this.timeline()?.between(this.startMs - PHRASE_LEAD_MS, nowMs) ?? null;
    if (isFinal) this.startMs = null;
    if (!span || span.speechMs < MIN_SPEECH_MS) return undefined;
    return { who: span.who, id: span.id, share: span.share, wearerShare: span.wearerShare };
  }

  reset(): void {
    this.startMs = null;
  }
}

/** Whether an app should treat this transcript as someone else's speech (it is sure enough). */
export function isOtherSpeech(speaker: SpeakerAttribution | undefined): boolean {
  return speaker !== undefined && speaker.who === "other" && speaker.share >= CONFIDENT_SHARE;
}

/** Whether an app should treat this transcript as the wearer's own speech. */
export function isWearerSpeech(speaker: SpeakerAttribution | undefined): boolean {
  return speaker !== undefined && speaker.who === "wearer" && speaker.share >= CONFIDENT_SHARE;
}

/** Whether the phone is fairly sure this transcript is someone else's: the wearer has under the leftover share of it. */
export function isNotWearerSpeech(speaker: SpeakerAttribution | undefined): boolean {
  return speaker !== undefined && speaker.wearerShare < 1 - CONFIDENT_SHARE;
}

/** The label a transcript shows for a speaker ("Me", "Speaker 2"), or "" when it should show none. */
export function speakerLabel(speaker: Pick<SpeakerAttribution, "who" | "id"> | undefined): string {
  if (!speaker) return "";
  if (speaker.who === "wearer") return "Me";
  if (speaker.who === "other") return `Speaker ${speaker.id}`;
  return "";
}
