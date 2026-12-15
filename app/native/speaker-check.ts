import { type SpeakerSlot, SPEAKER_KIND } from "./speaker-timeline";
import { type SpeakerTrackingBridge } from "./speaker-tracking";

/**
 * "My voice" in Settings > Voice: enrol the wearer's voice from about ten seconds of their speech, and
 * check live who the tracker thinks is speaking. It runs on the glasses microphone through the raw
 * capture (a capture that transcribes nothing), so it needs no speech-to-text.
 */

const CAPTURE_OWNER = "speaker-check";
/** Enrolment gives up when the speech it needs has not come in this long. */
export const ENROL_TIMEOUT_MS = 90_000;
/** The live check stops by itself after this long, so the microphone is never left on. */
export const LISTEN_TIMEOUT_MS = 120_000;

export type SpeakerCheckMode = "idle" | "enrolling" | "listening";

export type SpeakerCheckState = {
  mode: SpeakerCheckMode;
  /** Whether a voice-print is saved for the current model. */
  saved: boolean;
  /** One short line for the settings row: what is happening, or what went wrong. */
  line: string;
};

export type SpeakerCheckDeps = {
  bridge: SpeakerTrackingBridge;
  /** The glasses session to listen through (see activeSpeakerCommunicator). */
  communicator: () => unknown;
  modelReady: () => boolean;
  modelPath: () => string | null;
  modelId: () => string;
  loadPrint: (modelId: string) => Float32Array | null;
  savePrint: (print: Float32Array, modelId: string) => void;
  setTimeout: (action: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
};

export function speakerLine(slot: SpeakerSlot | null): string {
  if (!slot || slot.kind === SPEAKER_KIND.silence) return "quiet";
  if (slot.kind === SPEAKER_KIND.wearer) return "you";
  if (slot.kind === SPEAKER_KIND.other) return `someone else (${slot.id})`;
  return "unknown voice";
}

export class SpeakerCheck {
  private mode: SpeakerCheckMode = "idle";
  private line = "";
  private offSpeaker: (() => void) | null = null;
  private offStatus: (() => void) | null = null;
  private timeout: unknown = null;
  private readonly listeners = new Set<(state: SpeakerCheckState) => void>();

  constructor(private readonly deps: SpeakerCheckDeps) {}

  get state(): SpeakerCheckState {
    const saved = this.deps.loadPrint(this.deps.modelId()) !== null;
    return { mode: this.mode, saved, line: this.line || (saved ? "voice saved" : "not set") };
  }

  onChange(listener: (state: SpeakerCheckState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Listen for about ten seconds of the wearer's speech and save it as their voice-print. */
  enrol(): void {
    this.begin("enrolling", null, "speak now");
  }

  /** Show live who is speaking, against the saved voice-print. */
  listen(): void {
    const print = this.deps.loadPrint(this.deps.modelId());
    if (!print) return this.fail("enrol your voice first");
    this.begin("listening", print, "quiet");
  }

  stop(): void {
    this.end();
    this.line = "";
    this.notify();
  }

  private begin(mode: SpeakerCheckMode, print: Float32Array | null, line: string): void {
    this.end();
    const modelPath = this.deps.modelPath();
    if (!this.deps.modelReady() || !modelPath) return this.fail("download the voice model first");
    this.offSpeaker = this.deps.bridge.onSpeaker((slot) => {
      if (this.mode !== "listening") return;
      this.line = speakerLine(slot);
      this.notify();
    });
    this.offStatus = this.deps.bridge.onSpeakerStatus((status) => {
      this.line = status.toLowerCase();
      this.notify();
    });
    const problem = this.deps.bridge.startSpeakerTracking({
      modelPath,
      wearerPrint: print,
      enrolling: mode === "enrolling",
      onEnrolled: (enrolled) => {
        this.deps.savePrint(enrolled, this.deps.modelId());
        this.end();
        this.line = "voice saved";
        this.notify();
      },
    });
    if (problem) return this.fail(problem);
    // Tracking first, so the capture's first audio is already heard.
    if (!this.deps.bridge.startRawCapture({ communicator: this.deps.communicator(), owner: CAPTURE_OWNER })) {
      return this.fail("connect the glasses (or stop other voice input)");
    }
    this.mode = mode;
    this.line = line;
    this.timeout =
      mode === "enrolling"
        ? this.deps.setTimeout(() => this.fail("not enough speech heard"), ENROL_TIMEOUT_MS)
        : this.deps.setTimeout(() => this.stop(), LISTEN_TIMEOUT_MS);
    this.notify();
  }

  private fail(message: string): void {
    this.end();
    this.line = message;
    this.notify();
  }

  private end(): void {
    this.mode = "idle";
    if (this.timeout !== null) this.deps.clearTimeout(this.timeout);
    this.timeout = null;
    this.offSpeaker?.();
    this.offSpeaker = null;
    this.offStatus?.();
    this.offStatus = null;
    this.deps.bridge.stopSpeakerTracking();
    this.deps.bridge.stopRawCapture(CAPTURE_OWNER);
  }

  private notify(): void {
    const state = this.state;
    for (const listener of Array.from(this.listeners)) listener(state);
  }
}
