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

export function isReadable(language: SpokenLanguage): boolean {
  return !NOT_DRAWN.has(language);
}

/** The languages whose text can be read on the glasses. */
export const READABLE_LANGUAGE_CODES = SPOKEN_LANGUAGE_CODES.filter(isReadable);

export function isSpokenLanguage(code: string): code is SpokenLanguage {
  return Object.prototype.hasOwnProperty.call(SPOKEN_LANGUAGES, code);
}

/** Between languages any one of which may be spoken, where a request travels as one string ("es,en"; "" for whatever is). */
const LANGUAGE_SEPARATOR = ",";

export function joinLanguages(languages: readonly string[]): string {
  return languages.join(LANGUAGE_SEPARATOR);
}

export function splitLanguages(text = ""): string[] {
  return text.toLowerCase().split(LANGUAGE_SEPARATOR).map((code) => code.trim()).filter(Boolean);
}

/** For an engine that takes one language at most: "", to have it find out, when there are several. */
export function onlyLanguage(text = ""): string {
  const languages = splitLanguages(text);
  return languages.length === 1 ? languages[0]! : "";
}

type Script = "latin" | "arabic" | "hebrew" | "cyrillic" | "greek" | "kana" | "han" | "hangul" | "thai" | "devanagari" |
  "bengali" | "gurmukhi" | "gujarati" | "tamil" | "telugu" | "kannada" | "malayalam";

/** First and last code point of each block of letters, in ascending order. */
const SCRIPT_RANGES: ReadonlyArray<readonly [number, number, Script]> = [
  [0x41, 0x5a, "latin"], [0x61, 0x7a, "latin"], [0xc0, 0x24f, "latin"], [0x370, 0x3ff, "greek"], [0x400, 0x52f, "cyrillic"],
  [0x590, 0x5ff, "hebrew"], [0x620, 0x77f, "arabic"], [0x900, 0x97f, "devanagari"], [0x980, 0x9ff, "bengali"],
  [0xa00, 0xa7f, "gurmukhi"], [0xa80, 0xaff, "gujarati"], [0xb80, 0xbff, "tamil"], [0xc00, 0xc7f, "telugu"],
  [0xc80, 0xcff, "kannada"], [0xd00, 0xd7f, "malayalam"], [0xe00, 0xe7f, "thai"], [0x1e00, 0x1eff, "latin"],
  [0x3040, 0x30ff, "kana"], [0x4e00, 0x9fff, "han"], [0xac00, 0xd7af, "hangul"], [0xfb50, 0xfdff, "arabic"], [0xfe70, 0xfefc, "arabic"],
];

function scriptOf(word: string): Script | null {
  for (const char of word) {
    const code = char.codePointAt(0)!;
    const range = SCRIPT_RANGES.find(([first, last]) => code >= first && code <= last);
    if (range) return range[2];
  }
  return null;
}

function writes(language: string, script: Script): boolean {
  if (script === "kana") return language === "ja";
  // Written in both alphabets.
  if (language === "sr" && script === "latin") return true;
  return isSpokenLanguage(language) && scriptOf(SPOKEN_LANGUAGES[language].own) === script;
}

/**
 * Which of the languages a text is in, by its letters: the one most of its
 * words are written in, words of the others being loans ("یک meeting دارم" is
 * Farsi). Null when the letters don't tell them apart.
 */
export function languageByScript(text: string, languages: readonly string[]): string | null {
  const words = new Map<Script, number>();
  for (const word of text.split(/\s+/)) {
    const script = scriptOf(word);
    if (script) words.set(script, (words.get(script) ?? 0) + 1);
  }
  let best: string | null = null, most = 0;
  // Kana settles Japanese, whose Chinese characters say nothing.
  if (languages.includes("ja") && Array.from(text).some((char) => scriptOf(char) === "kana")) return "ja";
  for (const [script, count] of words) {
    const matching = languages.filter((language) => writes(language, script));
    if (!matching.length) continue;
    // English words turn up in every language, hardly the other way around.
    const wins = count > most || (count === most && script !== "latin");
    if (!wins) continue;
    most = count;
    best = matching.length === 1 ? matching[0]! : null;
  }
  return best;
}
