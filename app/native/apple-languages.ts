/** Apple's code where it differs from the one in speech/languages.ts. */
const APPLE_CODES: Record<string, string> = { no: "nb" };

export function toAppleLanguage(code: string): string {
  return APPLE_CODES[code] ?? code;
}

export function fromAppleLanguage(code: string): string {
  return Object.keys(APPLE_CODES).find((ours) => APPLE_CODES[ours] === code) ?? code;
}

/**
 * The languages Apple's language detection doesn't know (ours; tried with a
 * sentence in each on macOS 27.2). Told to choose between one of them and one
 * it does know, it names the latter for any text.
 */
const NOT_DETECTED: ReadonlySet<string> = new Set([
  "af", "az", "be", "bs", "cy", "et", "eu", "gl", "lt", "lv", "mk", "ms", "sl", "sq", "sr", "su", "sw", "tl", "uz",
]);

export function appleDetects(language: string): boolean {
  return !NOT_DETECTED.has(language);
}
