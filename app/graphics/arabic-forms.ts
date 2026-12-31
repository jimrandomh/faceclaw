/**
 * Joined letters of the Arabic script: which code point draws a letter as its
 * neighbours leave it (initial, medial, final). Fonts are asked for one code
 * point at a time, so shaping goes to Unicode's presentation forms instead of
 * the font's own tables; the bundled face has a glyph for each
 * (scripts/build_arabic_font.py).
 */

/**
 * Letters that join on both sides, each before its final form; the initial and
 * medial forms are the next two code points. A letter by itself is drawn from
 * its own code point.
 */
const DUAL_JOINING: readonly (readonly [string, number])[] = [
  ["ئ", 0xfe8a], ["ب", 0xfe90], ["ت", 0xfe96], ["ث", 0xfe9a], ["ج", 0xfe9e], ["ح", 0xfea2], ["خ", 0xfea6],
  ["س", 0xfeb2], ["ش", 0xfeb6], ["ص", 0xfeba], ["ض", 0xfebe], ["ط", 0xfec2], ["ظ", 0xfec6], ["ع", 0xfeca], ["غ", 0xfece],
  ["ف", 0xfed2], ["ق", 0xfed6], ["ك", 0xfeda], ["ل", 0xfede], ["م", 0xfee2], ["ن", 0xfee6], ["ه", 0xfeea], ["ي", 0xfef2],
  ["پ", 0xfb57], ["چ", 0xfb7b], ["ک", 0xfb8f], ["گ", 0xfb93], ["ی", 0xfbfd],
  ["ٹ", 0xfb67], ["ڤ", 0xfb6b], ["ڭ", 0xfbd4], ["ھ", 0xfbab], ["ہ", 0xfba7],
];

/** Letters that join only the one before them, each before its final form. */
const RIGHT_JOINING: readonly (readonly [string, number])[] = [
  ["آ", 0xfe82], ["أ", 0xfe84], ["ؤ", 0xfe86], ["إ", 0xfe88], ["ا", 0xfe8e], ["ة", 0xfe94], ["ى", 0xfef0],
  ["د", 0xfeaa], ["ذ", 0xfeac], ["ر", 0xfeae], ["ز", 0xfeb0], ["و", 0xfeee], ["ژ", 0xfb8b], ["ۀ", 0xfba5],
  ["ٱ", 0xfb51], ["ڈ", 0xfb89], ["ڑ", 0xfb8d], ["ں", 0xfb9f], ["ے", 0xfbaf], ["ۓ", 0xfbb1],
  ["ۇ", 0xfbd8], ["ۆ", 0xfbda], ["ۈ", 0xfbdc], ["ۋ", 0xfbdf], ["ۉ", 0xfbe3],
];

/** The alefs that merge with a lam before them, each with the pair's unjoined form; the joined one is next. */
const LAM_ALEF = new Map<number, number>([[0x0622, 0xfef5], [0x0623, 0xfef7], [0x0625, 0xfef9], [0x0627, 0xfefb]]);

const LAM = 0x0644;
const TATWEEL = 0x0640;
/** Zero width joiner: joins like a letter, without ink. */
const ZWJ = 0x200d;

type Joining = { final: number; dual: boolean };
const joining = new Map<number, Joining>();
for (const [letter, final] of DUAL_JOINING) joining.set(letter.codePointAt(0)!, { final, dual: true });
for (const [letter, final] of RIGHT_JOINING) joining.set(letter.codePointAt(0)!, { final, dual: false });

const joinsNext = (codePoint: number | undefined) =>
  codePoint === TATWEEL || codePoint === ZWJ || (codePoint !== undefined && joining.get(codePoint)?.dual === true);
const joinsPrevious = (codePoint: number | undefined) =>
  codePoint === TATWEEL || codePoint === ZWJ || (codePoint !== undefined && joining.has(codePoint));

/** Vowel signs and other marks written over or under the letter before them. */
export function isArabicMark(codePoint: number): boolean {
  return (codePoint >= 0x064b && codePoint <= 0x065f) || codePoint === 0x0670
    || (codePoint >= 0x0610 && codePoint <= 0x061a) || (codePoint >= 0x06d6 && codePoint <= 0x06dc)
    || (codePoint >= 0x06df && codePoint <= 0x06e4) || codePoint === 0x06e7 || codePoint === 0x06e8
    || (codePoint >= 0x06ea && codePoint <= 0x06ed);
}

/** Of the marks, those that go under the letter. */
export function isMarkBelow(codePoint: number): boolean {
  return codePoint === 0x064d || codePoint === 0x0650 || codePoint === 0x0655 || codePoint === 0x0656
    || codePoint === 0x065c || codePoint === 0x065f || codePoint === 0x06e3 || codePoint === 0x06ea || codePoint === 0x06ed;
}

/** Whether an Arabic face draws the character: the Arabic script's letters, digits and punctuation. */
export function isArabicScript(codePoint: number): boolean {
  return (codePoint >= 0x0600 && codePoint <= 0x06ff) || (codePoint >= 0x0750 && codePoint <= 0x077f)
    || (codePoint >= 0xfb50 && codePoint <= 0xfdff) || (codePoint >= 0xfe70 && codePoint <= 0xfefc);
}

/** One drawn character: what draws it, and the characters of the text it stands for. */
export type ShapedCharacter = {
  codePoint: number;
  marks: number[];
  /** Index of its first character, and how many it takes from the text (marks and a merged alef are its own). */
  index: number;
  length: number;
};

/** The characters of a text in reading order, joined. */
export function shapeArabic(codePoints: readonly number[]): ShapedCharacter[] {
  const shaped: ShapedCharacter[] = [];
  const pastMarks = (from: number) => {
    let i = from;
    while (i < codePoints.length && isArabicMark(codePoints[i]!)) i++;
    return i;
  };
  let previous: number | undefined;
  for (let i = 0; i < codePoints.length;) {
    const letter = codePoints[i]!;
    let end = pastMarks(i + 1);
    const forms = joining.get(letter);
    if (!forms) {
      shaped.push({ codePoint: letter, marks: isArabicScript(letter) ? codePoints.slice(i + 1, end) : [], index: i, length: 1 });
      // Marks on anything but a letter stand by themselves.
      if (!isArabicScript(letter)) end = i + 1;
      else shaped[shaped.length - 1]!.length = end - i;
      previous = letter;
      i = end;
      continue;
    }
    const joinedBefore = joinsNext(previous);
    const pair = letter === LAM ? LAM_ALEF.get(codePoints[end]!) : undefined;
    if (pair !== undefined) {
      const alef = end;
      end = pastMarks(alef + 1);
      const marks = codePoints.slice(i + 1, end).filter((_, offset) => i + 1 + offset !== alef);
      shaped.push({ codePoint: joinedBefore ? pair + 1 : pair, marks, index: i, length: end - i });
      previous = codePoints[alef]!;
    } else {
      const joinedAfter = forms.dual && joinsPrevious(codePoints[end]);
      const codePoint = joinedAfter ? forms.final + (joinedBefore ? 2 : 1) : joinedBefore ? forms.final : letter;
      shaped.push({ codePoint, marks: codePoints.slice(i + 1, end), index: i, length: end - i });
      previous = letter;
    }
    i = end;
  }
  return shaped;
}
