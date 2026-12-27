import { getStringSetting, setStringSetting } from "../../native/settings-store";
import { ConfigSettingEnum } from "../../ui/dashboard-settings";
import { clamp } from "../../util/numeric-util";
import { DEFAULT_WORDS_PER_MINUTE, MAX_WORDS_PER_MINUTE, MIN_WORDS_PER_MINUTE } from "./reading-time";

/** What moves the script: the speaker's voice, or time. */
export const readingModeSetting = new ConfigSettingEnum<"voice" | "scroll">({
  id: "teleprompter-mode",
  label: "Follow",
  storageKey: "teleprompter.mode",
  defaultValue: "voice",
  values: ["voice", "scroll"],
});

export const textSizeSetting = new ConfigSettingEnum<"medium" | "large">({
  id: "teleprompter-text-size",
  label: "Text size",
  storageKey: "teleprompter.textSize",
  defaultValue: "medium",
  values: ["medium", "large"],
});

const SPEED_KEY = "teleprompter.wordsPerMinute";

export function scrollSpeed(): number {
  const stored = Number(getStringSetting(SPEED_KEY, ""));
  return stored ? clamp(stored, MIN_WORDS_PER_MINUTE, MAX_WORDS_PER_MINUTE) : DEFAULT_WORDS_PER_MINUTE;
}

export function setScrollSpeed(wordsPerMinute: number): void {
  setStringSetting(SPEED_KEY, String(clamp(wordsPerMinute, MIN_WORDS_PER_MINUTE, MAX_WORDS_PER_MINUTE)));
}
