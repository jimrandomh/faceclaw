/** Apple's code where it differs from the one in speech/languages.ts. */
const APPLE_CODES: Record<string, string> = { no: "nb" };

export function toAppleLanguage(code: string): string {
  return APPLE_CODES[code] ?? code;
}

export function fromAppleLanguage(code: string): string {
  return Object.keys(APPLE_CODES).find((ours) => APPLE_CODES[ours] === code) ?? code;
}
