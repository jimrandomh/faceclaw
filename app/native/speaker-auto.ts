import { loadWearerPrint } from "./speaker-profile";
import { speakerModelId, speakerModelPath } from "./speaker-model";
import { speakerTrackingSupported, type SpeakerTrackingOptions } from "./speaker-tracking";

/**
 * Speaker tracking for the ordinary continuous captures (Transcribe, Translate, Teleprompter): started with
 * the capture when the speaker model is downloaded, using the wearer's voice-print if one is enrolled, and
 * stopped with it. It leaves alone a tracking session something else started (the My voice check).
 */

type Bridge = {
  readonly speakerTrackingActive: boolean;
  startSpeakerTracking(options: SpeakerTrackingOptions): string;
  stopSpeakerTracking(): void;
};

let startedHere = false;

/** Returns what stopped it from starting ("" when it runs, or already did). */
export function startAutoSpeakerTracking(bridge: Bridge): string {
  if (!speakerTrackingSupported() || bridge.speakerTrackingActive) return "";
  const modelPath = speakerModelPath();
  if (!modelPath) return "";
  const problem = bridge.startSpeakerTracking({ modelPath, wearerPrint: loadWearerPrint(speakerModelId()) });
  startedHere = problem === "";
  return problem;
}

export function stopAutoSpeakerTracking(bridge: Bridge): void {
  if (!startedHere) return;
  startedHere = false;
  bridge.stopSpeakerTracking();
}
