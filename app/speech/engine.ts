import type { Transcription } from "../native/cloud-stt-provider";
import { phoneSpeechLanguages } from "../native/phone-languages";
import { isVoiceProviderSetUp, onAnySettingChanged, voiceProviderSetting, whisperServerLanguageSetting, type VoiceProvider } from "../ui/dashboard-settings";
import type { TranscriptionChoice } from "../ui/layers";
import { joinLanguages, SPOKEN_LANGUAGES, type SpokenLanguage } from "./languages";

/** The transcription providers that recognize any spoken language, in picker order. */
export const MULTILINGUAL_PROVIDERS = ["elevenlabs", "whisper", "soniox", "whisper-server"] as const satisfies readonly VoiceProvider[];
export type MultilingualProvider = (typeof MULTILINGUAL_PROVIDERS)[number];

function isMultilingual(provider: VoiceProvider): provider is MultilingualProvider {
  return (MULTILINGUAL_PROVIDERS as readonly VoiceProvider[]).includes(provider);
}

/** The multilingual provider to use: the Transcription Provider setting's when it is one, else the first one set up. */
export function multilingualProvider(): MultilingualProvider | null {
  const main = voiceProviderSetting.get();
  if (isMultilingual(main) && isVoiceProviderSetUp(main)) return main;
  return MULTILINGUAL_PROVIDERS.find(isVoiceProviderSetUp) ?? null;
}

/** The phone's own engine, or null when it doesn't know every language. */
function phoneEngine(languages: readonly SpokenLanguage[]): TranscriptionChoice | null {
  const known = phoneSpeechLanguages();
  if (!languages.length || !languages.every((language) => known.includes(language))) return null;
  // Android has two on-device engines.
  const main = voiceProviderSetting.get();
  return { provider: main === "onboard-whisper" ? main : "onboard", language: joinLanguages(languages) };
}

/**
 * What transcribes a language, or several any of which may be spoken, or (none
 * given) whatever is: the Transcription Provider if it knows them, else the
 * phone, else any provider set up that does. Null when nothing here can.
 */
export function chooseEngine(...languages: SpokenLanguage[]): TranscriptionChoice | null {
  const language = joinLanguages(languages);
  const provider = multilingualProvider();
  if (provider && provider === voiceProviderSetting.get()) return { provider, language };
  return phoneEngine(languages) ?? (provider && { provider, language });
}

/** What transcribes when no language is asked for, by Settings > Voice. */
export function defaultEngine(): TranscriptionChoice {
  const main = voiceProviderSetting.get();
  return { provider: isVoiceProviderSetUp(main) ? main : "onboard", language: main === "whisper-server" ? whisperServerLanguageSetting.get() : "" };
}

const SERVICE_NAMES: Record<MultilingualProvider, string> = {
  elevenlabs: "ElevenLabs", whisper: "OpenAI", soniox: "Soniox", "whisper-server": "Whisper server",
};

/**
 * What a listening view's header says: `name` for the language it asked for,
 * and whose service hears it if the audio leaves the phone. That goes by the
 * capture that runs, which another window may share or a missing key change;
 * one that listens for something else keeps its own status.
 */
export function listeningStatus(status: string, name: string, language: string, running: Transcription | null): string {
  if (running?.language !== language || !status.startsWith("Listening")) return status;
  return isMultilingual(running.provider) ? `${name} via ${SERVICE_NAMES[running.provider]}` : name;
}

/** What a service set up here transcribes with, or null when there is none. */
export function chooseService(...languages: SpokenLanguage[]): TranscriptionChoice | null {
  const provider = multilingualProvider();
  return provider && { provider, language: joinLanguages(languages) };
}

const SERVICES_TO_ADD = "an ElevenLabs, OpenAI or Soniox key in Settings > API Keys, or your own Whisper server in Settings > Voice.";
export const ADD_A_SERVICE = `Add ${SERVICES_TO_ADD}`;

/** Why nothing here transcribes what chooseEngine was asked for, and what would change that. */
export function cannotHear(...languages: SpokenLanguage[]): string {
  const known = phoneSpeechLanguages();
  const names = languages.filter((language) => !known.includes(language)).map((language) => SPOKEN_LANGUAGES[language].name);
  return (names.length ? `This phone can't transcribe ${names.join(" or ")} by itself.\n\n${ADD_A_SERVICE}`
    : "This phone can't tell by itself which language is spoken.\n\nChoose it in the app menu, or add " + SERVICES_TO_ADD);
}

/** Long enough to type the next letter of an API key. */
const SETTINGS_SETTLE_MS = 1000;

/** Calls back when settings have changed and then stay as they are, so that a key being typed isn't tried letter by letter. */
export function onSettingsSettled(listener: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const unsubscribe = onAnySettingChanged(() => {
    clearTimeout(timer);
    timer = setTimeout(listener, SETTINGS_SETTLE_MS);
  });
  return () => {
    unsubscribe();
    clearTimeout(timer);
  };
}
