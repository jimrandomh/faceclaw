/**
 * The languages the phone transcribes by itself (ISO 639-1), without a key or
 * a connection. Android's engines (Moonshine, Whisper base.en) know English;
 * iOS has more (phone-languages.ios.ts).
 */
export function phoneSpeechLanguages(): readonly string[] {
  return ["en"];
}
