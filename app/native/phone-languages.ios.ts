import type { LlmStreamHandle } from "../assistant/llm-protocol";
import { appleDetects, fromAppleLanguage, toAppleLanguage } from "./apple-languages";
import type { PhoneTranslationRequest, PhoneTranslationStatus } from "./phone-languages";
import { getStringSetting, setStringSetting } from "./settings-store";
import { loadSpeechAnalyzerLanguages, speechAnalyzerSupported } from "./speech-analyzer-stt.ios";
export type { PhoneTranslationRequest, PhoneTranslationStatus } from "./phone-languages";

declare const FaceclawTranslation: any;

/** What the phone answered last time, so that the next launch knows at once. */
const SPEECH_LANGUAGES_KEY = "speech.phoneLanguages";

let asked = false;

/** See phone-languages.ts. The first call also asks the phone; a new answer is a settings change. */
export function phoneSpeechLanguages(): readonly string[] {
  if (!speechAnalyzerSupported()) return [];
  const known = getStringSetting(SPEECH_LANGUAGES_KEY, "");
  if (!asked) {
    asked = true;
    loadSpeechAnalyzerLanguages((languages) => {
      const found = languages.map(fromAppleLanguage).join(" ");
      if (found !== getStringSetting(SPEECH_LANGUAGES_KEY, "")) setStringSetting(SPEECH_LANGUAGES_KEY, found);
    });
  }
  return known ? known.split(" ") : [];
}

const translationStatus = new Map<string, PhoneTranslationStatus>();

function translationAvailable(): boolean {
  return typeof FaceclawTranslation !== "undefined";
}

export function phoneTranslationStatus(from: string, to: string, onKnown: () => void): PhoneTranslationStatus {
  if (!translationAvailable()) return "unsupported";
  const pair = `${from}>${to}`;
  // Asked again every time: the wearer can download or delete a language in iPhone Settings.
  FaceclawTranslation.statusFromToCompletion(toAppleLanguage(from), toAppleLanguage(to), (status: string) => {
    if (translationStatus.get(pair) === status) return;
    translationStatus.set(pair, String(status) as PhoneTranslationStatus);
    onKnown();
  });
  return translationStatus.get(pair) ?? "unsupported";
}

export function translateOnPhone(request: PhoneTranslationRequest): LlmStreamHandle {
  let cancelled = false;
  FaceclawTranslation.translateFromToCompletion(request.text, toAppleLanguage(request.from), toAppleLanguage(request.to), (text: string, error: string) => {
    if (cancelled) return;
    if (error) request.onError(String(error));
    else request.onDone(String(text));
  });
  return { cancel: () => { cancelled = true; } };
}

export function downloadPhoneTranslation(from: string, to: string, done: (problem: string) => void): void {
  if (!translationAvailable()) return done("This phone can't translate by itself.");
  FaceclawTranslation.downloadFromToCompletion(toAppleLanguage(from), toAppleLanguage(to), (error: string) => done(String(error)));
}

export function detectLanguage(text: string, languages: readonly string[]): string | null {
  if (!translationAvailable() || !languages.every(appleDetects)) return null;
  return fromAppleLanguage(String(FaceclawTranslation.languageOfAmong(text, languages.map(toAppleLanguage)))) || null;
}
