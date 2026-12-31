import { fromAppleLanguage } from "./apple-languages";
import { getStringSetting, setStringSetting } from "./settings-store";
import { loadSpeechAnalyzerLanguages, speechAnalyzerSupported } from "./speech-analyzer-stt.ios";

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
