import { startAutoSpeakerTracking, stopAutoSpeakerTracking } from "../../native/speaker-auto";
import { speakerWho, type SpeakerSlot } from "../../native/speaker-timeline";
import { voiceControlBridge } from "../../native/voice-control";

/**
 * What an EvenHub app is told about who is speaking (extension addSpeakerListener, apiVersion 2): the
 * speaker tracker's half-second labels. Never a saved name, a voice-print or audio. Keep in sync with
 * `SpeakerReading` in evenhub-extensions/src/index.ts.
 */
export type EvenHubSpeakerReading = {
  /** `silence` when nobody spoke in the slot. */
  who: "wearer" | "other" | "unknown" | "silence";
  /** Which other voice (1, 2, ...) for `other`, else 0. */
  id: number;
  /** Wall-clock milliseconds since the epoch. */
  startMs: number;
  endMs: number;
  /** How well the voice matched, 0 to 1. */
  confidence: number;
};

export function toSpeakerReading(slot: SpeakerSlot): EvenHubSpeakerReading {
  return {
    who: speakerWho(slot.kind) ?? "silence",
    id: slot.id,
    startMs: slot.startMs,
    endMs: slot.endMs,
    confidence: slot.confidence,
  };
}

type Bridge = {
  onSpeaker(listener: (slot: SpeakerSlot) => void): () => void;
};

let feedCount = 0;

/** One app's feed of speaker readings, on while the app listens and its window is in front. */
export class EvenHubSpeakerFeed {
  private off: (() => void) | null = null;
  /** Unique per feed: two windows of one app must not release each other's hold on the tracker. */
  private readonly holder: string;

  constructor(
    holder: string,
    private readonly deliver: (reading: EvenHubSpeakerReading) => void,
    private readonly isForeground: () => boolean,
    private readonly bridge: Bridge = voiceControlBridge,
    private readonly log: (message: string) => void = () => {},
  ) {
    this.holder = `${holder}#${++feedCount}`;
  }

  get active(): boolean {
    return this.off !== null;
  }

  /** Start the tracker if no one has and send readings; a no-op while already on. Returns "" or why it cannot. */
  start(): string {
    if (this.off) return "";
    const problem = startAutoSpeakerTracking(voiceControlBridge, this.holder);
    if (problem) this.log(`evenhub: speaker tracking: ${problem}`);
    this.off = this.bridge.onSpeaker((slot) => {
      if (this.isForeground()) this.deliver(toSpeakerReading(slot));
    });
    return problem;
  }

  stop(): void {
    if (!this.off) return;
    this.off();
    this.off = null;
    stopAutoSpeakerTracking(voiceControlBridge, this.holder);
  }
}
