import { MULTILINGUAL_PROVIDERS, multilingualProvider, type MultilingualProvider } from "../../speech/engine";
import { SPOKEN_LANGUAGE_CODES, SPOKEN_LANGUAGES, type SpokenLanguage } from "../../speech/languages";
import { ConfigSettingBoolean, ConfigSettingEnum, isVoiceProviderSetUp, voiceProviderSetting } from "../../ui/dashboard-settings";

export type TranslateProvider = "auto" | MultilingualProvider;

/**
 * The provider Translate transcribes with, or null when none is set up. Auto
 * uses the main Transcription Provider when it is multilingual, else the
 * first multilingual provider that is set up.
 */
export function resolveTranslateProvider(choice: TranslateProvider = translateProviderSetting.get()): MultilingualProvider | null {
  if (choice !== "auto") return isVoiceProviderSetUp(choice) ? choice : null;
  return multilingualProvider();
}

export const translateProviderSetting = new ConfigSettingEnum<TranslateProvider>({
  id: "translate-provider",
  label: "Transcription provider",
  storageKey: "translate.provider",
  defaultValue: "auto",
  values: ["auto", ...MULTILINGUAL_PROVIDERS],
  formatValue: (value) => {
    if (value !== "auto") return voiceProviderSetting.displayValue(value);
    const resolved = resolveTranslateProvider("auto");
    return `Auto (${resolved ? voiceProviderSetting.displayValue(resolved) : "none set up"})`;
  },
  isDisabled: (value) => value !== "auto" && !isVoiceProviderSetUp(value),
  description:
    "Speech-to-text for Translate. Only cloud providers recognize any language (the on-device engines don't), so each needs its API key in Settings > API Keys, or for Whisper server its URL (choose Whisper server in Settings > Voice to set it). Auto uses the main Transcription Provider when it is one of these.",
});

/** Speech is translated into English, so that isn't one to choose. */
type SourceLanguage = Exclude<SpokenLanguage, "en">;
const isSource = (language: SpokenLanguage): language is SourceLanguage => language !== "en";

export const translateLanguageSetting = new ConfigSettingEnum<"auto" | SourceLanguage>({
  id: "translate-language",
  label: "Spoken language",
  storageKey: "translate.language",
  defaultValue: "auto",
  values: ["auto", ...SPOKEN_LANGUAGE_CODES.filter(isSource)],
  formatValue: (value) => (value === "auto" ? "Auto-detect" : SPOKEN_LANGUAGES[value].name),
  description:
    "The language being spoken. Auto-detect can mistake it, especially in short or noisy speech, and then transcribes nonsense in the wrong language; naming it makes transcription much more reliable. ElevenLabs then transcribes only that language.",
});

/** The language to tell the transcription provider (ISO 639-1), or "" to let it detect one. */
export function resolveTranslateLanguage(): SourceLanguage | "" {
  const value = translateLanguageSetting.get();
  return value === "auto" ? "" : value;
}

/** The English name of a spoken language, for the translation prompt. */
export function spokenLanguageName(language: SpokenLanguage): string {
  return SPOKEN_LANGUAGES[language].name;
}

export const translateShowOriginalSetting = new ConfigSettingBoolean({
  id: "translate-show-original",
  label: "Show original",
  storageKey: "translate.showOriginal",
  defaultValue: false,
  description: "Show what was said, dimmed, above each translation.",
});
