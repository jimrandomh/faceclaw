/**
 * Right-to-left text (Persian/Farsi, Arabic, Hebrew) for fonts that draw one
 * codepoint at a time, like TtfFont.
 *
 * Per-codepoint drawing can't join Arabic-script letters or order a line
 * right to left, so text goes through two steps first:
 *
 * 1. shapeArabic (logical order, before wrapping): replaces each letter with
 *    its contextual form from the Arabic Presentation Forms blocks (U+FB50..,
 *    U+FE70..), so a font that covers those blocks draws joined letters, and
 *    makes the lam-alef ligatures. Widths of the shaped text are what the line
 *    really takes, so wrap the shaped text.
 * 2. toVisualOrder (per wrapped line, before drawing): a reduced Unicode
 *    Bidirectional Algorithm that reorders the line left to right for drawing.
 *    It covers one paragraph level, strong L/R runs, European and Arabic
 *    numbers and neutrals between runs, and mirrors brackets in RTL runs. It
 *    ignores explicit embeddings and isolates (U+202A..U+202E, U+2066..U+2069).
 *
 * Text with no RTL characters is returned unchanged by both steps.
 */

/** Contextual forms of one Arabic-script letter: [isolated, final, initial, medial]. Right-joining letters have only the first two. */
type LetterForms = readonly [number, number, number?, number?];

const ARABIC_FORMS: ReadonlyMap<number, LetterForms> = new Map<number, LetterForms>([
  [0x0621, [0xfe80, 0xfe80]],
  [0x0622, [0xfe81, 0xfe82]],
  [0x0623, [0xfe83, 0xfe84]],
  [0x0624, [0xfe85, 0xfe86]],
  [0x0625, [0xfe87, 0xfe88]],
  [0x0626, [0xfe89, 0xfe8a, 0xfe8b, 0xfe8c]],
  [0x0627, [0xfe8d, 0xfe8e]],
  [0x0628, [0xfe8f, 0xfe90, 0xfe91, 0xfe92]],
  [0x0629, [0xfe93, 0xfe94]],
  [0x062a, [0xfe95, 0xfe96, 0xfe97, 0xfe98]],
  [0x062b, [0xfe99, 0xfe9a, 0xfe9b, 0xfe9c]],
  [0x062c, [0xfe9d, 0xfe9e, 0xfe9f, 0xfea0]],
  [0x062d, [0xfea1, 0xfea2, 0xfea3, 0xfea4]],
  [0x062e, [0xfea5, 0xfea6, 0xfea7, 0xfea8]],
  [0x062f, [0xfea9, 0xfeaa]],
  [0x0630, [0xfeab, 0xfeac]],
  [0x0631, [0xfead, 0xfeae]],
  [0x0632, [0xfeaf, 0xfeb0]],
  [0x0633, [0xfeb1, 0xfeb2, 0xfeb3, 0xfeb4]],
  [0x0634, [0xfeb5, 0xfeb6, 0xfeb7, 0xfeb8]],
  [0x0635, [0xfeb9, 0xfeba, 0xfebb, 0xfebc]],
  [0x0636, [0xfebd, 0xfebe, 0xfebf, 0xfec0]],
  [0x0637, [0xfec1, 0xfec2, 0xfec3, 0xfec4]],
  [0x0638, [0xfec5, 0xfec6, 0xfec7, 0xfec8]],
  [0x0639, [0xfec9, 0xfeca, 0xfecb, 0xfecc]],
  [0x063a, [0xfecd, 0xfece, 0xfecf, 0xfed0]],
  [0x0641, [0xfed1, 0xfed2, 0xfed3, 0xfed4]],
  [0x0642, [0xfed5, 0xfed6, 0xfed7, 0xfed8]],
  [0x0643, [0xfed9, 0xfeda, 0xfedb, 0xfedc]],
  [0x0644, [0xfedd, 0xfede, 0xfedf, 0xfee0]],
  [0x0645, [0xfee1, 0xfee2, 0xfee3, 0xfee4]],
  [0x0646, [0xfee5, 0xfee6, 0xfee7, 0xfee8]],
  [0x0647, [0xfee9, 0xfeea, 0xfeeb, 0xfeec]],
  [0x0648, [0xfeed, 0xfeee]],
  [0x0649, [0xfeef, 0xfef0]],
  [0x064a, [0xfef1, 0xfef2, 0xfef3, 0xfef4]],
  // Persian letters (Presentation Forms-A).
  [0x0671, [0xfb50, 0xfb51]],
  [0x067e, [0xfb56, 0xfb57, 0xfb58, 0xfb59]],
  [0x0686, [0xfb7a, 0xfb7b, 0xfb7c, 0xfb7d]],
  [0x0698, [0xfb8a, 0xfb8b]],
  [0x06a9, [0xfb8e, 0xfb8f, 0xfb90, 0xfb91]],
  [0x06af, [0xfb92, 0xfb93, 0xfb94, 0xfb95]],
  [0x06c0, [0xfba4, 0xfba5]],
  [0x06cc, [0xfbfc, 0xfbfd, 0xfbfe, 0xfbff]],
]);

const FORM_ISOLATED = 0;
const FORM_FINAL = 1;
const FORM_INITIAL = 2;
const FORM_MEDIAL = 3;

const LAM = 0x0644;
/** Lam followed by an alef: [isolated ligature, final ligature]. */
const LAM_ALEF: ReadonlyMap<number, readonly [number, number]> = new Map([
  [0x0622, [0xfef5, 0xfef6]],
  [0x0623, [0xfef7, 0xfef8]],
  [0x0625, [0xfef9, 0xfefa]],
  [0x0627, [0xfefb, 0xfefc]],
]);

const HAMZA = 0x0621;
const TATWEEL = 0x0640;
const ZWJ = 0x200d;
/** LEFT-TO-RIGHT MARK and RIGHT-TO-LEFT MARK: zero-width characters with a strong direction. */
const LRM = 0x200e;
const RLM = 0x200f;

/** Harakat and other marks that sit on a letter without breaking its joining. */
function isTransparent(cp: number): boolean {
  return (cp >= 0x0610 && cp <= 0x061a) || (cp >= 0x064b && cp <= 0x065f) || cp === 0x0670
    || (cp >= 0x06d6 && cp <= 0x06dc) || (cp >= 0x06df && cp <= 0x06e4) || cp === 0x06e7 || cp === 0x06e8
    || (cp >= 0x06ea && cp <= 0x06ed);
}

/** Whether the letter joins to the letter after it (dual-joining). */
function joinsForward(cp: number): boolean {
  if (cp === TATWEEL || cp === ZWJ) return true;
  const forms = ARABIC_FORMS.get(cp);
  return forms !== undefined && forms[FORM_INITIAL] !== undefined;
}

/** Whether the letter joins to the letter before it (dual- or right-joining). */
function joinsBackward(cp: number): boolean {
  if (cp === TATWEEL || cp === ZWJ) return true;
  return cp !== HAMZA && ARABIC_FORMS.has(cp);
}

function toCodePoints(text: string): number[] {
  const cps: number[] = [];
  for (const char of text) cps.push(char.codePointAt(0)!);
  return cps;
}

/** Index of the nearest non-transparent codepoint from `from` in steps of `step`, or -1. */
function neighbor(cps: readonly number[], from: number, step: 1 | -1): number {
  for (let i = from + step; i >= 0 && i < cps.length; i += step) {
    if (!isTransparent(cps[i]!)) return i;
  }
  return -1;
}

/** Whether the text has any right-to-left character. */
export function containsRtl(text: string): boolean {
  for (const char of text) {
    const cls = bidiClass(char.codePointAt(0)!);
    if (cls === "R" || cls === "AL" || cls === "AN") return true;
  }
  return false;
}

/** Replace Arabic-script letters with their joined presentation forms (logical order in and out). */
export function shapeArabic(text: string): string {
  if (!containsRtl(text)) return text;
  const cps = toCodePoints(text);
  const out: number[] = [];
  for (let i = 0; i < cps.length; i++) {
    const cp = cps[i]!;
    const forms = ARABIC_FORMS.get(cp);
    if (!forms) {
      out.push(cp);
      continue;
    }
    const prev = neighbor(cps, i, -1);
    const joinsPrev = prev >= 0 && joinsForward(cps[prev]!) && joinsBackward(cp);

    if (cp === LAM) {
      const next = neighbor(cps, i, 1);
      const ligature = next >= 0 ? LAM_ALEF.get(cps[next]!) : undefined;
      if (ligature) {
        out.push(joinsPrev ? ligature[1] : ligature[0]);
        // Keep marks between lam and alef; drop the alef, which the ligature includes.
        for (let j = i + 1; j < next; j++) out.push(cps[j]!);
        i = next;
        continue;
      }
    }

    const next = neighbor(cps, i, 1);
    const joinsNext = next >= 0 && joinsForward(cp) && joinsBackward(cps[next]!);
    let form = FORM_ISOLATED;
    if (joinsPrev && joinsNext) form = FORM_MEDIAL;
    else if (joinsPrev) form = FORM_FINAL;
    else if (joinsNext) form = FORM_INITIAL;
    out.push(forms[form] ?? forms[FORM_ISOLATED]);
  }
  return String.fromCodePoint(...out);
}

type BidiClass = "L" | "R" | "AL" | "EN" | "AN" | "ES" | "ET" | "CS" | "NSM" | "WS" | "ON";

function bidiClass(cp: number): BidiClass {
  if (cp === 0x20 || cp === 0x09 || cp === 0x0c || (cp >= 0x2000 && cp <= 0x200a)) return "WS";
  if (cp >= 0x30 && cp <= 0x39) return "EN";
  // Persian digits are European numbers in Unicode; Arabic-Indic digits are Arabic numbers.
  if (cp >= 0x06f0 && cp <= 0x06f9) return "EN";
  if ((cp >= 0x0660 && cp <= 0x0669) || cp === 0x066b || cp === 0x066c) return "AN";
  if (cp === 0x2b || cp === 0x2d) return "ES";
  if (cp === 0x23 || cp === 0x24 || cp === 0x25 || cp === 0xb0 || cp === 0x066a || (cp >= 0x20a0 && cp <= 0x20cf)) return "ET";
  if (cp === 0x2c || cp === 0x2e || cp === 0x2f || cp === 0x3a || cp === 0x060c || cp === 0xa0) return "CS";
  if (isTransparent(cp) || (cp >= 0x0300 && cp <= 0x036f) || (cp >= 0x0591 && cp <= 0x05bd)) return "NSM";
  if (cp === 0x200c || cp === ZWJ) return "ON";
  if (cp === RLM) return "R";
  if (cp === LRM) return "L";
  if ((cp >= 0x05be && cp <= 0x05ff) || (cp >= 0xfb1d && cp <= 0xfb4f)) return "R";
  // Presentation Forms-B end at U+FEFC: U+FEFF, the byte order mark, is not a letter.
  if ((cp >= 0x0600 && cp <= 0x07bf) || (cp >= 0x0860 && cp <= 0x08ff) || (cp >= 0xfb50 && cp <= 0xfdff) || (cp >= 0xfe70 && cp <= 0xfefc)) return "AL";
  if ((cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a) || (cp >= 0xc0 && cp <= 0x024f && cp !== 0xd7 && cp !== 0xf7)
    || (cp >= 0x0370 && cp <= 0x058f) || (cp >= 0x0900 && cp <= 0x1fff) || (cp >= 0x2c00 && cp <= 0x2dff)
    || (cp >= 0x3040 && cp <= 0xd7ff) || (cp >= 0xf900 && cp <= 0xfb1c)) return "L";
  return "ON";
}

/** Direction of a paragraph from its first strong character; "ltr" when it has none. */
export function paragraphDirection(text: string): "ltr" | "rtl" {
  for (const char of text) {
    const cls = bidiClass(char.codePointAt(0)!);
    if (cls === "L") return "ltr";
    if (cls === "R" || cls === "AL") return "rtl";
  }
  return "ltr";
}

const DIRECTION_MARKS = new RegExp("[" + String.fromCodePoint(LRM, RLM) + "]", "g");

/**
 * A wrapped line, marked so that it keeps its paragraph's direction when it
 * is measured, aligned and reordered on its own: its first word may run the
 * other way. A line of a left-to-right paragraph needs a mark only when it
 * has right-to-left characters. Take the marks off with stripDirectionMarks
 * before measuring or drawing.
 */
export function withParagraphDirection(line: string, direction: "ltr" | "rtl"): string {
  if (!line) return line;
  if (direction === "rtl") return String.fromCodePoint(RLM) + line;
  return containsRtl(line) ? String.fromCodePoint(LRM) + line : line;
}

/** Remove direction marks, which have nothing to draw. */
export function stripDirectionMarks(text: string): string {
  return text.replace(DIRECTION_MARKS, "");
}

const MIRRORED: ReadonlyMap<number, number> = new Map([
  [0x28, 0x29], [0x29, 0x28], [0x3c, 0x3e], [0x3e, 0x3c], [0x5b, 0x5d], [0x5d, 0x5b],
  [0x7b, 0x7d], [0x7d, 0x7b], [0xab, 0xbb], [0xbb, 0xab], [0x2039, 0x203a], [0x203a, 0x2039],
]);

/**
 * Reorder one line (no newlines) from logical to visual order, left to
 * right. `direction` is the paragraph's base direction; by default, the
 * line's own first strong character decides.
 */
export function toVisualOrder(line: string, direction: "ltr" | "rtl" = paragraphDirection(line)): string {
  if (!containsRtl(line)) return line;
  const cps = toCodePoints(line);
  const n = cps.length;
  const baseLevel = direction === "rtl" ? 1 : 0;
  const types: BidiClass[] = cps.map(bidiClass);

  // W1: a mark takes the type of what it sits on.
  for (let i = 0; i < n; i++) {
    if (types[i] === "NSM") types[i] = i > 0 ? types[i - 1]! : (baseLevel ? "R" : "L");
  }
  // W2: a European number after Arabic letters is an Arabic number. W3: AL is R.
  let lastStrong: BidiClass = baseLevel ? "R" : "L";
  for (let i = 0; i < n; i++) {
    const t = types[i]!;
    if (t === "L" || t === "R" || t === "AL") lastStrong = t;
    else if (t === "EN" && lastStrong === "AL") types[i] = "AN";
  }
  for (let i = 0; i < n; i++) if (types[i] === "AL") types[i] = "R";
  // W4: one separator between two numbers of the same kind joins them.
  for (let i = 1; i < n - 1; i++) {
    const t = types[i]!;
    const before = types[i - 1]!;
    const after = types[i + 1]!;
    if (t === "ES" && before === "EN" && after === "EN") types[i] = "EN";
    else if (t === "CS" && before === after && (before === "EN" || before === "AN")) types[i] = before;
  }
  // W5: terminators next to a European number belong to it.
  for (let i = 0; i < n; i++) {
    if (types[i] !== "ET") continue;
    let end = i;
    while (end < n && types[end] === "ET") end++;
    const touchesNumber = (i > 0 && types[i - 1] === "EN") || (end < n && types[end] === "EN");
    for (let j = i; j < end; j++) types[j] = touchesNumber ? "EN" : "ON";
    i = end - 1;
  }
  // W6: leftover separators and terminators are neutral. W7: European numbers after L are L.
  for (let i = 0; i < n; i++) {
    const t = types[i]!;
    if (t === "ES" || t === "ET" || t === "CS") types[i] = "ON";
  }
  lastStrong = baseLevel ? "R" : "L";
  for (let i = 0; i < n; i++) {
    const t = types[i]!;
    if (t === "L" || t === "R") lastStrong = t;
    else if (t === "EN" && lastStrong === "L") types[i] = "L";
  }
  // N1/N2: neutrals between runs of one direction take it (numbers count as R); otherwise the base direction.
  const strongDir = (t: BidiClass): "L" | "R" | null => (t === "L" ? "L" : t === "R" || t === "EN" || t === "AN" ? "R" : null);
  for (let i = 0; i < n; i++) {
    if (types[i] !== "WS" && types[i] !== "ON") continue;
    let end = i;
    while (end < n && (types[end] === "WS" || types[end] === "ON")) end++;
    const before = i > 0 ? strongDir(types[i - 1]!) : (baseLevel ? "R" : "L");
    const after = end < n ? strongDir(types[end]!) : (baseLevel ? "R" : "L");
    const resolved: BidiClass = before === after && before ? before : (baseLevel ? "R" : "L");
    for (let j = i; j < end; j++) types[j] = resolved;
    i = end - 1;
  }
  // I1/I2: embedding levels.
  const levels = types.map((t) => {
    if (baseLevel === 0) return t === "R" ? 1 : t === "AN" || t === "EN" ? 2 : 0;
    return t === "L" || t === "EN" || t === "AN" ? 2 : 1;
  });
  // L1: trailing whitespace goes back to the base level.
  for (let i = n - 1; i >= 0 && bidiClass(cps[i]!) === "WS"; i--) levels[i] = baseLevel;
  // L4: mirror brackets drawn right to left.
  const glyphs = cps.map((cp, i) => (levels[i]! % 2 === 1 ? MIRRORED.get(cp) ?? cp : cp));
  // L2: reverse every run at or above each level, from the highest down to the lowest odd level.
  const order = glyphs.map((_, i) => i);
  const maxLevel = Math.max(...levels);
  for (let level = maxLevel; level >= 1; level--) {
    for (let i = 0; i < n; i++) {
      if (levels[order[i]!]! < level) continue;
      let end = i;
      while (end < n && levels[order[end]!]! >= level) end++;
      order.splice(i, end - i, ...order.slice(i, end).reverse());
      i = end - 1;
    }
  }
  return String.fromCodePoint(...order.map((i) => glyphs[i]!));
}
