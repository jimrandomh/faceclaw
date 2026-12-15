import { wearerCommandsOnlySetting } from "../apps/microphones/mic-settings";
import { loadWearerPrint } from "./speaker-profile";
import { speakerModelId, speakerModelPath } from "./speaker-model";
import { speakerTrackingSupported, type SpeakerTrackingOptions } from "./speaker-tracking";

/**
 * Speaker tracking for the ordinary continuous captures (Transcribe, Translate, Teleprompter): started with
 * the capture when the speaker model is downloaded, using the wearer's voice-print if one is enrolled, and
 * stopped with it. While the "My voice only" setting is on, the bridge drops other people's speech. It leaves
 * alone a tracking session something else started (the My voice check). Several holders can want tracking at
 * once (the continuous capture, an EvenHub app listening for speakers); it stops when the last lets go.
 */

/** The holder name of the continuous captures. */
export const CONTINUOUS_HOLDER = "continuous";

type Bridge = {
  readonly speakerTrackingActive: boolean;
  wearerOnly: (() => boolean) | null;
  startSpeakerTracking(options: SpeakerTrackingOptions): string;
  stopSpeakerTracking(): void;
};

let startedHere = false;
const holders = new Set<string>();

/** Returns what stopped it from starting ("" when it runs, or already did). */
export function startAutoSpeakerTracking(bridge: Bridge, holder: string): string {
  holders.add(holder);
  if (!speakerTrackingSupported() || bridge.speakerTrackingActive) return "";
  const modelPath = speakerModelPath();
  if (!modelPath) return "";
  bridge.wearerOnly = () => wearerCommandsOnlySetting.get();
  const problem = bridge.startSpeakerTracking({ modelPath, wearerPrint: loadWearerPrint(speakerModelId()) });
  startedHere = problem === "";
  return problem;
}

export function stopAutoSpeakerTracking(bridge: Bridge, holder: string): void {
  holders.delete(holder);
  if (holders.size > 0 || !startedHere) return;
  startedHere = false;
  bridge.wearerOnly = null;
  bridge.stopSpeakerTracking();
}
