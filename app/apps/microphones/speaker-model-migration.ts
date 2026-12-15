import { getStringSetting, setStringSetting } from "../../native/settings-store";
import { retireStaleMicModels, speakerModelVersion } from "./mic-models";
import { speakerRegistry } from "./speakers";

// The speaker model the stored voice-prints were made with (its sha256).
const VOICEPRINT_MODEL_KEY = "microphones.voiceprint-model";

/** Whether prints made with `stored` are unusable with `current`; "" is an install that has none. */
export function voiceprintsStale(stored: string, current: string): boolean {
  return stored !== current;
}

/**
 * At boot: remove voice models that were not downloaded as the pinned version,
 * and forget voice-prints made with another speaker model (they score a voice
 * differently, so keeping them would label people wrongly). The wearer enrols
 * again; names, notes and conversation text stay.
 */
export function migrateSpeakerModel(): void {
  if (!global.isAndroid) return;
  try {
    const retired = retireStaleMicModels();
    if (retired.length) console.log(`speaker models replaced by the pinned versions: ${retired.join(", ")}`);
    const current = speakerModelVersion();
    if (voiceprintsStale(getStringSetting(VOICEPRINT_MODEL_KEY, ""), current)) {
      speakerRegistry.clearVoiceprints();
      setStringSetting(VOICEPRINT_MODEL_KEY, current);
    }
  } catch (error) {
    console.warn(`speaker model migration failed: ${error}`);
  }
}
