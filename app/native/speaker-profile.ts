import { getStringSetting, setStringSetting } from "./settings-store";

/**
 * The wearer's enrolled voice-print, kept in the settings store as a JSON
 * array of numbers beside the id of the speaker model that made it (prints
 * from another model do not compare, so they are ignored). It never leaves
 * the phone: the settings export and import skip both keys (`internalKeys` in
 * SettingsTransfer.kt; keep the names in sync).
 */

export const WEARER_PRINT_KEY = "speaker.wearer-print";
export const WEARER_PRINT_MODEL_KEY = "speaker.wearer-print-model";

/** The wearer's print, or null when none is enrolled or it came from a model other than `modelId`. */
export function loadWearerPrint(modelId: string): Float32Array | null {
  if (getStringSetting(WEARER_PRINT_MODEL_KEY, "") !== modelId) return null;
  return parsePrint(getStringSetting(WEARER_PRINT_KEY, ""));
}

export function saveWearerPrint(print: Float32Array, modelId: string): void {
  setStringSetting(WEARER_PRINT_KEY, formatPrint(print));
  setStringSetting(WEARER_PRINT_MODEL_KEY, modelId);
}

export function clearWearerPrint(): void {
  setStringSetting(WEARER_PRINT_KEY, "");
  setStringSetting(WEARER_PRINT_MODEL_KEY, "");
}

/** A print as comma-separated numbers: how it crosses to the native tracker too. */
export function formatPrint(print: ArrayLike<number>): string {
  return Array.prototype.join.call(print, ",");
}

export function parsePrint(text: string): Float32Array | null {
  if (!text) return null;
  const parts = text.split(",");
  const out = new Float32Array(parts.length);
  for (let i = 0; i < parts.length; i++) {
    const value = Number(parts[i]);
    if (!Number.isFinite(value)) return null;
    out[i] = value;
  }
  return out.length >= 2 ? out : null;
}
