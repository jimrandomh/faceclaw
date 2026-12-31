/**
 * The languages Transcribe and Translate can be told to expect (Transcribe
 * only those in READABLE_LANGUAGE_CODES), by ISO 639-1
 * code (the form every provider accepts): those Soniox knows, the shortest list
 * among the cloud providers (docs.soniox.com/stt/concepts/supported-languages),
 * by English name. `own` is what its speakers call it.
 */
export const SPOKEN_LANGUAGES = {
  af: { name: "Afrikaans", own: "Afrikaans" },
  sq: { name: "Albanian", own: "Shqip" },
  ar: { name: "Arabic", own: "العربية" },
  az: { name: "Azerbaijani", own: "Azərbaycanca" },
  eu: { name: "Basque", own: "Euskara" },
  be: { name: "Belarusian", own: "Беларуская" },
  bn: { name: "Bengali", own: "বাংলা" },
  bs: { name: "Bosnian", own: "Bosanski" },
  bg: { name: "Bulgarian", own: "Български" },
  ca: { name: "Catalan", own: "Català" },
  zh: { name: "Chinese", own: "中文" },
  hr: { name: "Croatian", own: "Hrvatski" },
  cs: { name: "Czech", own: "Čeština" },
  da: { name: "Danish", own: "Dansk" },
  nl: { name: "Dutch", own: "Nederlands" },
  en: { name: "English", own: "English" },
  et: { name: "Estonian", own: "Eesti" },
  fa: { name: "Farsi", own: "فارسی" },
  fi: { name: "Finnish", own: "Suomi" },
  fr: { name: "French", own: "Français" },
  gl: { name: "Galician", own: "Galego" },
  de: { name: "German", own: "Deutsch" },
  el: { name: "Greek", own: "Ελληνικά" },
  gu: { name: "Gujarati", own: "ગુજરાતી" },
  he: { name: "Hebrew", own: "עברית" },
  hi: { name: "Hindi", own: "हिन्दी" },
  hu: { name: "Hungarian", own: "Magyar" },
  is: { name: "Icelandic", own: "Íslenska" },
  id: { name: "Indonesian", own: "Bahasa Indonesia" },
  it: { name: "Italian", own: "Italiano" },
  ja: { name: "Japanese", own: "日本語" },
  kn: { name: "Kannada", own: "ಕನ್ನಡ" },
  kk: { name: "Kazakh", own: "Қазақша" },
  ko: { name: "Korean", own: "한국어" },
  lv: { name: "Latvian", own: "Latviešu" },
  lt: { name: "Lithuanian", own: "Lietuvių" },
  mk: { name: "Macedonian", own: "Македонски" },
  ms: { name: "Malay", own: "Bahasa Melayu" },
  ml: { name: "Malayalam", own: "മലയാളം" },
  mr: { name: "Marathi", own: "मराठी" },
  no: { name: "Norwegian", own: "Norsk" },
  pl: { name: "Polish", own: "Polski" },
  pt: { name: "Portuguese", own: "Português" },
  pa: { name: "Punjabi", own: "ਪੰਜਾਬੀ" },
  ro: { name: "Romanian", own: "Română" },
  ru: { name: "Russian", own: "Русский" },
  sr: { name: "Serbian", own: "Српски" },
  sk: { name: "Slovak", own: "Slovenčina" },
  sl: { name: "Slovenian", own: "Slovenščina" },
  es: { name: "Spanish", own: "Español" },
  su: { name: "Sundanese", own: "Basa Sunda" },
  sw: { name: "Swahili", own: "Kiswahili" },
  sv: { name: "Swedish", own: "Svenska" },
  tl: { name: "Tagalog", own: "Tagalog" },
  ta: { name: "Tamil", own: "தமிழ்" },
  te: { name: "Telugu", own: "తెలుగు" },
  th: { name: "Thai", own: "ไทย" },
  tr: { name: "Turkish", own: "Türkçe" },
  uk: { name: "Ukrainian", own: "Українська" },
  ur: { name: "Urdu", own: "اردو" },
  uz: { name: "Uzbek", own: "Oʻzbekcha" },
  vi: { name: "Vietnamese", own: "Tiếng Việt" },
  cy: { name: "Welsh", own: "Cymraeg" },
} as const;

export type SpokenLanguage = keyof typeof SPOKEN_LANGUAGES;

export const SPOKEN_LANGUAGE_CODES = Object.keys(SPOKEN_LANGUAGES) as SpokenLanguage[];

/** Written in scripts whose letters combine and move, which the text renderer can't do yet. */
const NOT_DRAWN: ReadonlySet<string> = new Set<SpokenLanguage>(["bn", "gu", "hi", "kn", "ml", "mr", "pa", "ta", "te", "th"]);

/** The languages whose transcript can be read on the glasses. */
export const READABLE_LANGUAGE_CODES = SPOKEN_LANGUAGE_CODES.filter((code) => !NOT_DRAWN.has(code));

export function isSpokenLanguage(code: string): code is SpokenLanguage {
  return Object.prototype.hasOwnProperty.call(SPOKEN_LANGUAGES, code);
}
