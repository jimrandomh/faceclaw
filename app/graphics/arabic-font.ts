/**
 * Draws Arabic-script words (Farsi, Arabic, Urdu) inside a line of any font.
 * An installed font with the joined letter forms (Arabic Presentation Forms)
 * draws its own; for all others, which have no such letters, it is Vazirmatn
 * (SIL OFL, app/fonts/vazirmatn, built by scripts/build_arabic_font.py), sized
 * to the font around it.
 *
 * A word is one glyph. Its letters touch, and rounding each to whole pixels as
 * Latin glyphs are would break or thicken the joins, so they are put together
 * at OVERSAMPLE times the size, where they lie to a fraction of a pixel, and
 * scaled down.
 */
import { knownFolders } from "@nativescript/core";
import type { Glyph } from "./bdffont";
import { coverageToNibble, type GlyphFont, type GrayImage } from "./image";
import { isMarkBelow } from "./arabic-forms";
import { fontFileCovers } from "./font-cmap";
import { toCodePoints, visualLine, type LineCharacter } from "./rtl-text";
import { readBinaryFile } from "../native/file-access";
import { fontRenderer } from "../native/font-renderer";
import { toUint8Array } from "../util/array-util";
import { RecentMap } from "../util/recent-map";

declare const console: { warn(message: string): void };

type ArabicStyle = "Light" | "Regular" | "Bold";

/** Vazirmatn's letters are small in their em next to the Latin UI faces'; this evens the two out. */
const VAZIRMATN_SIZE_RATIO = 1.1;
/** What an installed font needs to draw the words itself: a joined beh, and a lam-alef. */
const REQUIRED_FORMS = [0xfe91, 0xfefb];
const OVERSAMPLE = 4;
/** Advances come from the renderer in 26.6 fixed point, after a 10-byte header (FaceclawFontRenderer, FontFileRenderer). */
const ADVANCE_UNITS = 64;
const CELL_HEADER_BYTES = 10;
/** Space between a letter and a mark that would touch it, in ems. */
const MARK_GAP = 0.05;
/** Kept rasters per face: large ones of single letters, and finished words. */
const KEPT_LETTERS = 160;
const KEPT_WORDS = 1024;
/** Kept line widths per font: a long transcript is wrapped again for each paint, which measures every word of it. */
const KEPT_WIDTHS = 8192;
/** Words are numbered from past the last code point, so their fingerprints are no character's. */
const FIRST_WORD_ENCODING = 0x110000;
let nextWordEncoding = FIRST_WORD_ENCODING;

/** A letter at OVERSAMPLE times the size: ink box relative to its pen position on the baseline, y down. */
type Letter = { advance: number; left: number; top: number; width: number; height: number; coverage: Uint8Array };
type PlacedLetter = { letter: Letter; x: number; y: number };

const joinedForms = new Map<string, boolean>();

function hasJoinedForms(fontPath: string): boolean {
  let has = joinedForms.get(fontPath);
  if (has === undefined) {
    const file = readBinaryFile(fontPath);
    has = file !== null && fontFileCovers(file, REQUIRED_FORMS);
    joinedForms.set(fontPath, has);
  }
  return has;
}

/** Vazirmatn's weight nearest a font file's, by the style in its name ("Inter_18pt-Bold.ttf"). */
function styleOf(fontPath: string): ArabicStyle {
  const file = fontPath.slice(fontPath.lastIndexOf("/") + 1);
  if (/bold|black|heavy/i.test(file)) return "Bold";
  return /light|thin/i.test(file) ? "Light" : "Regular";
}

export class ArabicFace {
  private static readonly faces = new Map<string, ArabicFace | null>();
  private readonly letters = new RecentMap<number, Letter>(KEPT_LETTERS);
  private readonly advances = new Map<number, number>();
  private readonly words = new RecentMap<string, Glyph>(KEPT_WORDS);

  private constructor(private readonly path: string, readonly sizePx: number, private readonly largeAscent: number) {}

  private get largeSize(): number {
    return this.sizePx * OVERSAMPLE;
  }

  /** The face for the words in an installed font's text: the font's own letters when it has them. Null when it can't be loaded. */
  static forFont(fontPath: string, sizePx: number): ArabicFace | null {
    return hasJoinedForms(fontPath) ? ArabicFace.load(fontPath, sizePx) : ArabicFace.beside(sizePx, styleOf(fontPath));
  }

  /** Vazirmatn to stand next to a font of this size, or null when it can't be loaded. */
  static beside(sizePx: number, style: ArabicStyle): ArabicFace | null {
    const path = knownFolders.currentApp().getFile(`fonts/vazirmatn/Vazirmatn-${style}.ttf`).path;
    return ArabicFace.load(path, Math.round(sizePx * VAZIRMATN_SIZE_RATIO));
  }

  private static load(path: string, sizePx: number): ArabicFace | null {
    const key = `${path}@${sizePx}`;
    let face = ArabicFace.faces.get(key);
    if (face === undefined) {
      face = null;
      try {
        const ascent = parseInt(String(fontRenderer.getFontMetrics(path, sizePx * OVERSAMPLE)), 10);
        if (Number.isFinite(ascent)) face = new ArabicFace(path, sizePx, ascent);
      } catch (error) {
        console.warn(`Arabic font failed to load: ${error}`);
      }
      ArabicFace.faces.set(key, face);
    }
    return face;
  }

  /** The next size down. */
  smaller(): ArabicFace | null {
    return ArabicFace.load(this.path, this.sizePx - 1);
  }

  widthOf(characters: readonly LineCharacter[]): number {
    return characters.reduce((width, { codePoint }) => width + this.advanceOf(codePoint), 0);
  }

  advanceOf(codePoint: number): number {
    let advance = this.advances.get(codePoint);
    if (advance === undefined) {
      advance = this.letter(codePoint).advance / OVERSAMPLE;
      this.advances.set(codePoint, advance);
    }
    return advance;
  }

  /** The characters, given from left to right, as one glyph whose pen starts at the first. */
  word(characters: readonly LineCharacter[]): Glyph {
    const key = String.fromCodePoint(...characters.flatMap(({ codePoint, marks }) => [codePoint, ...marks]));
    let glyph = this.words.get(key);
    if (!glyph) {
      glyph = this.render(characters);
      this.words.set(key, glyph);
    }
    return glyph;
  }

  private letter(codePoint: number): Letter {
    const cached = this.letters.get(codePoint);
    if (cached) return cached;
    const cell = toUint8Array(fontRenderer.renderGlyphCell(this.path, this.largeSize, codePoint, 1));
    const u16 = (offset: number) => (cell[offset] ?? 0) | ((cell[offset + 1] ?? 0) << 8);
    const s16 = (offset: number) => (u16(offset) << 16) >> 16;
    const letter: Letter = {
      advance: u16(0) / ADVANCE_UNITS, left: s16(2), top: s16(4) - this.largeAscent, width: u16(6), height: u16(8),
      coverage: cell.subarray(CELL_HEADER_BYTES),
    };
    this.letters.set(codePoint, letter);
    return letter;
  }

  private render(characters: readonly LineCharacter[]): Glyph {
    const placed: PlacedLetter[] = [];
    let pen = 0;
    for (const { codePoint, marks } of characters) {
      const letter = this.letter(codePoint);
      const x = Math.round(pen);
      if (letter.width) placed.push({ letter, x, y: 0 });
      this.placeMarks(placed, letter, x, marks);
      pen += letter.advance;
    }
    const advance = pen / OVERSAMPLE;
    const glyph: Glyph = {
      encoding: nextWordEncoding++, dwidthX: Math.round(advance), advance,
      bbxWidth: 0, bbxHeight: 0, bbxX: 0, bbxY: 0, bitmapRows: [],
    };
    if (!placed.length) return glyph;

    const edge = (of: (item: PlacedLetter) => number, pick: (...values: number[]) => number) => pick(...placed.map(of));
    const left = Math.floor(edge(({ letter, x }) => x + letter.left, Math.min) / OVERSAMPLE);
    const top = Math.floor(edge(({ letter, y }) => y + letter.top, Math.min) / OVERSAMPLE);
    const width = Math.ceil(edge(({ letter, x }) => x + letter.left + letter.width, Math.max) / OVERSAMPLE) - left;
    const height = Math.ceil(edge(({ letter, y }) => y + letter.top + letter.height, Math.max) / OVERSAMPLE) - top;
    const largeWidth = width * OVERSAMPLE;
    const large = new Uint8Array(largeWidth * height * OVERSAMPLE);
    for (const { letter, x, y } of placed) {
      const column = x + letter.left - left * OVERSAMPLE;
      const firstRow = y + letter.top - top * OVERSAMPLE;
      for (let row = 0; row < letter.height; row++) {
        const to = (firstRow + row) * largeWidth + column;
        const from = row * letter.width;
        // Letters meet edge to edge, each covering its part of the pixels there.
        for (let i = 0; i < letter.width; i++) large[to + i] = Math.min(255, large[to + i]! + letter.coverage[from + i]!);
      }
    }
    const coverage = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      let sum = 0;
      for (let row = 0; row < OVERSAMPLE; row++) {
        const from = (y * OVERSAMPLE + row) * largeWidth + x * OVERSAMPLE;
        for (let i = 0; i < OVERSAMPLE; i++) sum += large[from + i]!;
      }
      coverage[y * width + x] = coverageToNibble(sum / (OVERSAMPLE * OVERSAMPLE));
    }
    return { ...glyph, bbxWidth: width, bbxHeight: height, bbxX: left, bbxY: -(top + height), coverage };
  }

  /** Marks go over (or under) the middle of their letter's ink, clear of it and of each other. */
  private placeMarks(placed: PlacedLetter[], letter: Letter, x: number, marks: readonly number[]): void {
    const gap = Math.round(this.largeSize * MARK_GAP);
    let top = letter.top;
    let bottom = letter.top + letter.height;
    for (const codePoint of marks) {
      const mark = this.letter(codePoint);
      if (!mark.width) continue;
      const markX = x + letter.left + Math.round((letter.width - mark.width) / 2) - mark.left;
      let y: number;
      if (isMarkBelow(codePoint)) {
        y = Math.max(0, bottom + gap - mark.top);
        bottom = y + mark.top + mark.height;
      } else {
        y = Math.min(0, top - gap - mark.top - mark.height);
        top = y + mark.top;
      }
      placed.push({ letter: mark, x: markX, y });
    }
  }
}

/** What a line needs of the font it is set in, for all but the Arabic-script words. */
export interface LineFont {
  readonly arabic: ArabicFace | null;
  /** A character's advance, with kerning toward the next one when given. */
  advance(codePoint: number, next?: number): number;
}

export interface LineSink {
  character(codePoint: number, x: number): void;
  word(glyph: Glyph, x: number): void;
}

/**
 * Walk one line from left to right, drawing into `sink` when given, and
 * return its width. `at` hears where each drawn character's cell starts.
 */
export function walkRtlLine(font: LineFont, text: string, sink?: LineSink,
    at?: (character: LineCharacter, x: number, width: number) => void): number {
  const line = visualLine(text);
  const { arabic } = font;
  let x = 0;
  for (let i = 0; i < line.length; i++) {
    const character = line[i]!;
    if (arabic && character.arabic) {
      const wordX = x;
      const first = i;
      for (; i < line.length && line[i]!.arabic; i++) {
        const width = arabic.advanceOf(line[i]!.codePoint);
        at?.(line[i]!, x, width);
        x += width;
      }
      sink?.word(arabic.word(line.slice(first, i)), wordX);
      i--;
      continue;
    }
    const next = line[i + 1];
    const kerned = next && !(arabic && next.arabic) && next.index === character.index + 1;
    const width = font.advance(character.codePoint, kerned ? next.codePoint : undefined);
    sink?.character(character.codePoint, x);
    at?.(character, x, width);
    x += width;
  }
  return x;
}

const widths = new WeakMap<LineFont, RecentMap<string, number>>();

/** Width of the widest line of a text with right-to-left characters. */
export function measureRtlText(font: LineFont, text: string): number {
  let known = widths.get(font);
  if (!known) widths.set(font, known = new RecentMap(KEPT_WIDTHS));
  let width = known.get(text);
  if (width === undefined) {
    width = Math.max(...text.split("\n").map((line) => walkRtlLine(font, line)));
    known.set(text, width);
  }
  return width;
}

/** The fonts' drawText for a text with right-to-left characters. */
export function drawRtlText(image: GrayImage, font: LineFont & GlyphFont & { getGlyph(codePoint: number): Glyph | undefined },
    x: number, y: number, text: string, value: number): void {
  text.split("\n").forEach((line, index) => {
    const draw = (glyph: Glyph | undefined, penX: number) => {
      if (glyph && glyph.bbxWidth > 0) image.drawGlyph(font, glyph, Math.round(x + penX), y + index * font.lineHeight, value);
    };
    walkRtlLine(font, line, { character: (codePoint, penX) => draw(font.getGlyph(codePoint), penX), word: draw });
  });
}

/** Each code point's advance as its neighbours shape it, in the text's own order: what wrapping adds up. */
export function rtlAdvances(font: LineFont, text: string): Float64Array {
  const advances = new Float64Array(toCodePoints(text).length);
  walkRtlLine(font, text, undefined, ({ index }, _x, width) => { advances[index] = width; });
  return advances;
}

/** Where consecutive parts of one line stand in it: each part's left edge. */
export function rtlPartPositions(font: LineFont, parts: readonly string[]): number[] {
  const partOf = parts.flatMap((part, index) => toCodePoints(part).map(() => index));
  const lefts = parts.map(() => Infinity);
  const width = walkRtlLine(font, parts.join(""), undefined, ({ index }, x) => {
    const part = partOf[index]!;
    lefts[part] = Math.min(lefts[part]!, x);
  });
  return lefts.map((left) => (Number.isFinite(left) ? left : width));
}
