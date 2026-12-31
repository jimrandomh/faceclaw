import { ADD_A_SERVICE, cannotHear, chooseEngine, chooseService, MULTILINGUAL_PROVIDERS, type MultilingualProvider } from "../../speech/engine";
import { isReadable, joinLanguages, READABLE_LANGUAGE_CODES, SPOKEN_LANGUAGE_CODES, SPOKEN_LANGUAGES, type SpokenLanguage } from "../../speech/languages";
import { ConfigSettingBoolean, ConfigSettingEnum, isVoiceProviderSetUp, voiceProviderSetting } from "../../ui/dashboard-settings";
import type { TranscriptionChoice } from "../../ui/layers";
import type { Route } from "./translation-model";

/** Whatever is spoken, translated into the wearer's language. */
export const ANY_LANGUAGE = "auto";

/** The other person's language. */
export const translateLanguageSetting = new ConfigSettingEnum<SpokenLanguage | typeof ANY_LANGUAGE>({
  id: "translate-language",
  label: "They speak",
  storageKey: "translate.language",
  defaultValue: ANY_LANGUAGE,
  values: [ANY_LANGUAGE, ...SPOKEN_LANGUAGE_CODES],
  formatValue: (value) => (value === ANY_LANGUAGE ? "Any language" : SPOKEN_LANGUAGES[value].name),
});

/** The wearer's language. */
export const translateToSetting = new ConfigSettingEnum<SpokenLanguage>({
  id: "translate-to",
  label: "I speak",
  storageKey: "translate.to",
  defaultValue: "en",
  values: READABLE_LANGUAGE_CODES,
  formatValue: (value) => SPOKEN_LANGUAGES[value].name,
});

/** Whose speech is translated: the other person's, both (each into the other's language), or the wearer's. */
export type Direction = "to-me" | "both" | "to-them";
const DIRECTIONS = ["to-me", "both", "to-them"] as const satisfies readonly Direction[];

export const translateDirectionSetting = new ConfigSettingEnum<Direction>({
  id: "translate-direction",
  label: "Direction",
  storageKey: "translate.direction",
  defaultValue: "to-me",
  values: DIRECTIONS,
  formatValue: directionLabel,
  isDisabled: (value) => !directions().includes(value),
});

/** The directions there are: nothing can be translated into "any language", or shown in one the glasses can't write. */
export function directions(): readonly Direction[] {
  const they = translateLanguageSetting.get();
  return they === ANY_LANGUAGE || !isReadable(they) ? ["to-me"] : DIRECTIONS;
}

export function currentDirection(): Direction {
  const chosen = translateDirectionSetting.get();
  return directions().includes(chosen) ? chosen : "to-me";
}

/** The one a tap changes to; the same one when there is no other. */
export function nextDirection(): Direction {
  const all = directions();
  return all[(all.indexOf(currentDirection()) + 1) % all.length]!;
}

/** "Spanish ↔ English" */
export function directionLabel(direction: Direction): string {
  const they = translateLanguageSetting.displayValue(), me = translateToSetting.displayValue();
  if (direction === "both") return `${they} ↔ ${me}`;
  return direction === "to-me" ? `${they} → ${me}` : `${me} → ${they}`;
}

/** The languages spoken in a direction, each with the one it is translated into. */
export function spokenRoutes(direction: Direction): Route[] {
  const they = translateLanguageSetting.get(), me = translateToSetting.get();
  if (they === ANY_LANGUAGE) return [{ from: "", to: me }];
  const toMe = { from: they, to: me }, toThem = { from: me, to: they };
  return direction === "both" ? [toMe, toThem] : [direction === "to-me" ? toMe : toThem];
}

export type TranslateProvider = "auto" | MultilingualProvider;

export const translateProviderSetting = new ConfigSettingEnum<TranslateProvider>({
  id: "translate-provider",
  label: "Transcription provider",
  storageKey: "translate.provider",
  defaultValue: "auto",
  values: ["auto", ...MULTILINGUAL_PROVIDERS],
  formatValue: (value) => {
    if (value !== "auto") return voiceProviderSetting.displayValue(value);
    const engine = autoEngine(spokenLanguages(currentDirection()));
    return `Auto (${engine ? voiceProviderSetting.displayValue(engine.provider) : "none set up"})`;
  },
  isDisabled: (value) => value !== "auto" && !isVoiceProviderSetUp(value),
  description:
    "Speech-to-text for Translate. Auto uses the main Transcription Provider when it recognizes any language, else an iPhone itself for the languages it knows, else a provider with an API key in Settings > API Keys (or a Whisper server, set up in Settings > Voice).",
});

const spokenLanguages = (direction: Direction): SpokenLanguage[] => spokenRoutes(direction).flatMap(({ from }) => from || []);

/**
 * Android's own recognizers are left out: in a continuous capture they send
 * everything since its start as one text that never settles, and Translate
 * needs phrases.
 */
const autoEngine = (languages: readonly SpokenLanguage[]): TranscriptionChoice | null =>
  global.isAndroid ? chooseService(...languages) : chooseEngine(...languages);

/** What transcribes the languages spoken (any one, when none are named), or null when nothing here can. */
export function translateEngine(languages: readonly SpokenLanguage[]): TranscriptionChoice | null {
  const chosen = translateProviderSetting.get();
  if (chosen === "auto") return autoEngine(languages);
  return isVoiceProviderSetUp(chosen) ? { provider: chosen, language: joinLanguages(languages) } : null;
}

export const directionEngine = (direction: Direction): TranscriptionChoice | null => translateEngine(spokenLanguages(direction));

/** Why nothing transcribes a direction, and what would change that. */
export function cannotListen(direction: Direction): string {
  const chosen = translateProviderSetting.get();
  if (chosen === "auto" && global.isAndroid) return `Translate can't listen without a transcription service on Android.\n\n${ADD_A_SERVICE}`;
  if (chosen === "auto") return cannotHear(...spokenLanguages(direction));
  return `${voiceProviderSetting.displayValue(chosen)} isn't set up.\n\nAdd its API key or URL in Settings, or choose another provider under Translate settings.`;
}

export const translateShowOriginalSetting = new ConfigSettingBoolean({
  id: "translate-show-original",
  label: "Show original",
  storageKey: "translate.showOriginal",
  defaultValue: false,
  description: "Show what was said, dimmed, above each translation.",
});
