/**
 * Who spoke when, on the wall clock: the half-second labels the speaker
 * tracker reports (shared Kotlin SpeakerTracker) kept for a while, with the
 * questions apps ask of them. Pure TypeScript.
 */

/** Keep in sync with SpeakerKind in native/kotlin/shared/src/commonMain/kotlin/com/faceclaw/app/audio/SpeakerTracker.kt. */
export const SPEAKER_KIND = { silence: 0, wearer: 1, other: 2, unknown: 3 } as const;
export type SpeakerKindCode = (typeof SPEAKER_KIND)[keyof typeof SPEAKER_KIND];

/** What an app is told about a speaker: never a saved name. */
export type SpeakerWho = "wearer" | "other" | "unknown";

/** One labelled stretch of audio, in wall-clock milliseconds. */
export type SpeakerSlot = {
  kind: SpeakerKindCode;
  /** Which other voice (1, 2, ... in order of first hearing) for kind `other`, else 0. */
  id: number;
  startMs: number;
  endMs: number;
  confidence: number;
  /** The glasses' direction reading (degrees, 0 = ahead, positive to the right) and signal strength; 0 where there is none. */
  angleDegrees: number;
  ssr: number;
};

/** The tracker reports a window's middle half second once the window has ended: this much later than the slot's end. Keep in sync with SpeakerTrackSession.HOP_SAMPLES. */
export const SLOT_REPORT_LAG_MS = 500;
/** How long labels are kept. */
export const SPEAKER_HISTORY_MS = 30 * 60 * 1000;
/** A speaker counts as current while their last slot ended this recently. */
export const SPEAKER_CURRENT_MS = 2500;

/** The tracker's event as the bridge receives it (audio-clock times). */
export type SpeakerEvent = {
  kind: number;
  id: number;
  startMs: number;
  endMs: number;
  confidence: number;
  angle: number;
  ssr: number;
};

export function speakerWho(kind: number): SpeakerWho | null {
  switch (kind) {
    case SPEAKER_KIND.wearer:
      return "wearer";
    case SPEAKER_KIND.other:
      return "other";
    case SPEAKER_KIND.unknown:
      return "unknown";
    default:
      return null;
  }
}

/** One speaker's turn: their speech slots in a row, not separated by more than TURN_GAP_MS or by anyone else. */
export type SpeakerTurn = {
  who: SpeakerWho;
  id: number;
  startMs: number;
  endMs: number;
  /** Milliseconds of speech in the turn. */
  speechMs: number;
};

/** Two stretches of the same speaker this close together are one turn. */
export const TURN_GAP_MS = 2000;

export type SpeakerSpan = {
  who: SpeakerWho;
  id: number;
  /** Share of the span's speech time that belongs to this speaker, in (0, 1]. */
  share: number;
  /** Share of the span's speech time that is the wearer's. */
  wearerShare: number;
  /** Milliseconds of speech in the span. */
  speechMs: number;
};

export class SpeakerTimeline {
  private slots: SpeakerSlot[] = [];

  /** Add a slot reported at wall time `arrivalMs`. Slots arrive in order, half a second apart. */
  add(event: SpeakerEvent, arrivalMs: number): SpeakerSlot {
    const durationMs = Math.max(0, event.endMs - event.startMs);
    const endMs = arrivalMs - SLOT_REPORT_LAG_MS;
    const slot: SpeakerSlot = {
      kind: event.kind as SpeakerKindCode,
      id: event.id,
      startMs: endMs - durationMs,
      endMs,
      confidence: event.confidence,
      angleDegrees: event.angle,
      ssr: event.ssr,
    };
    this.slots.push(slot);
    const cutoff = endMs - SPEAKER_HISTORY_MS;
    let drop = 0;
    while (drop < this.slots.length && this.slots[drop]!.endMs < cutoff) drop++;
    if (drop > 0) this.slots.splice(0, drop);
    return slot;
  }

  clear(): void {
    this.slots = [];
  }

  /** The most recent speech slot if it ended within `maxAgeMs` of `nowMs`, else null. */
  current(nowMs: number, maxAgeMs = SPEAKER_CURRENT_MS): SpeakerSlot | null {
    for (let i = this.slots.length - 1; i >= 0; i--) {
      const slot = this.slots[i]!;
      if (nowMs - slot.endMs > maxAgeMs) return null;
      if (slot.kind !== SPEAKER_KIND.silence) return slot;
    }
    return null;
  }

  /** The turns that ended after `sinceMs`, oldest first. Silence and unlabelled gaps never start or end one by themselves. */
  turns(sinceMs: number): SpeakerTurn[] {
    const turns: SpeakerTurn[] = [];
    let last: SpeakerTurn | null = null;
    let lastKey = "";
    for (const slot of this.slots) {
      if (slot.kind === SPEAKER_KIND.silence || slot.endMs <= sinceMs) continue;
      const key = `${slot.kind}:${slot.id}`;
      const slotMs = slot.endMs - slot.startMs;
      if (last && key === lastKey && slot.startMs - last.endMs <= TURN_GAP_MS) {
        last.endMs = slot.endMs;
        last.speechMs += slotMs;
      } else {
        last = { who: speakerWho(slot.kind)!, id: slot.id, startMs: slot.startMs, endMs: slot.endMs, speechMs: slotMs };
        lastKey = key;
        turns.push(last);
      }
    }
    return turns;
  }

  /**
   * Who spoke between `startMs` and `endMs`: the speaker with most of the
   * span's speech time, or null when none of it was labelled.
   */
  between(startMs: number, endMs: number): SpeakerSpan | null {
    const time = new Map<string, number>();
    let total = 0;
    let wearer = 0;
    for (const slot of this.slots) {
      if (slot.kind === SPEAKER_KIND.silence) continue;
      const overlap = Math.min(endMs, slot.endMs) - Math.max(startMs, slot.startMs);
      if (overlap <= 0) continue;
      const key = `${slot.kind}:${slot.id}`;
      time.set(key, (time.get(key) ?? 0) + overlap);
      total += overlap;
      if (slot.kind === SPEAKER_KIND.wearer) wearer += overlap;
    }
    if (total <= 0) return null;
    let bestKey = "";
    let best = -1;
    for (const [key, ms] of time) {
      // Heard voices outrank "unknown" at the same share, and the wearer outranks other people.
      const rank = ms + (key.startsWith("3:") ? 0 : 0.001);
      if (rank > best) {
        best = rank;
        bestKey = key;
      }
    }
    const [kind, id] = bestKey.split(":").map(Number) as [number, number];
    return { who: speakerWho(kind)!, id, share: time.get(bestKey)! / total, wearerShare: wearer / total, speechMs: total };
  }
}
