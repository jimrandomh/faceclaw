import { type SpeakerSlot } from "./speaker-timeline";

/** What an app asks of the speaker tracker (see FaceclawVoiceControlBridge.startSpeakerTracking). */
export type SpeakerTrackingOptions = {
  /** The speaker model file (speaker-model.ts). */
  modelPath: string;
  /** The wearer's enrolled voice-print, or null when none is. */
  wearerPrint: Float32Array | null;
  /** Collect the speech into a voice-print for the wearer instead of labelling it. */
  enrolling?: boolean;
  onEnrolled?: (print: Float32Array) => void;
};

/** The speaker-tracking half of a voice bridge: what the speaker check (speaker-check.ts) needs. */
export type SpeakerTrackingBridge = {
  startRawCapture(options: { communicator: unknown; owner: string }): boolean;
  stopRawCapture(owner: string): void;
  startSpeakerTracking(options: SpeakerTrackingOptions): string;
  stopSpeakerTracking(): void;
  onSpeaker(listener: (slot: SpeakerSlot) => void): () => void;
  onSpeakerStatus(listener: (status: string) => void): () => void;
};

/** Whether this build can tell who is speaking (both phones: the capture feeds the tracker). */
export function speakerTrackingSupported(): boolean {
  return Boolean(global.isIOS || global.isAndroid);
}

declare const com: any;

/** The glasses session whose microphone the raw capture taps: Android's active one, none on iPhone (it binds its own). */
export function activeSpeakerCommunicator(): unknown {
  if (!global.isAndroid) return null;
  try {
    return com.faceclaw.app.FaceclawBleCommunicator.getActive();
  } catch {
    return null;
  }
}

export const SPEAKER_TRACKING_UNAVAILABLE = "Speaker tracking is not available on this phone yet.";
