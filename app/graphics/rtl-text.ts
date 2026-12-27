/**
 * Lines with right-to-left text (Farsi, Arabic, Hebrew), alone or mixed with
 * Latin: the characters as they stand on the screen, from left to right. The
 * fonts' measureText and drawText go through here only when containsRtl(text).
 */
import { isArabicScript, shapeArabic, type ShapedCharacter } from "./arabic-forms";
import { baseLevel, bidiLevels, containsRtl, mirrored, visualOrder } from "./bidi";

export type LineCharacter = ShapedCharacter & {
  /** Drawn by the Arabic face; the others by the line's own font. */
  arabic: boolean;
};

const LRM = "\u200e";
const RLM = "\u200f";

/** Characters that only steer layout and have neither ink nor width. */
function isInvisible(codePoint: number): boolean {
  return (codePoint >= 0x200b && codePoint <= 0x200f) || (codePoint >= 0x202a && codePoint <= 0x202e)
    || (codePoint >= 0x2060 && codePoint <= 0x2069) || codePoint === 0x061c || codePoint === 0xfeff;
}

export function toCodePoints(text: string): number[] {
  return Array.from(text, (char) => char.codePointAt(0)!);
}

/** Laid-out lines by text: a line is measured, wrapped and drawn from the same one, frame after frame. */
const lines = new Map<string, readonly LineCharacter[]>();
const MAX_LINES = 256;

/** The characters of one line (no "\n") from left to right. */
export function visualLine(text: string): readonly LineCharacter[] {
  const cached = lines.get(text);
  if (cached) return cached;
  const codePoints = toCodePoints(text);
  const levels = bidiLevels(codePoints);
  const shaped = shapeArabic(codePoints);
  const line: LineCharacter[] = [];
  for (const at of visualOrder(Uint8Array.from(shaped, ({ index }) => levels[index]!))) {
    const character = shaped[at]!;
    if (isInvisible(character.codePoint)) continue;
    const arabic = isArabicScript(character.codePoint);
    const codePoint = !arabic && levels[character.index]! & 1 ? mirrored(character.codePoint) : character.codePoint;
    line.push({ ...character, codePoint, arabic });
  }
  if (lines.size >= MAX_LINES) lines.clear();
  lines.set(text, line);
  return line;
}

export type TextDirection = "ltr" | "rtl";

/** Direction of a paragraph from its first strong character; "ltr" when it has none. */
export function paragraphDirection(text: string): TextDirection {
  return containsRtl(text) && baseLevel(toCodePoints(text)) === 1 ? "rtl" : "ltr";
}

/**
 * A wrapped line, marked so that it keeps its paragraph's direction when it
 * is measured, aligned and drawn on its own: its first word may run the other
 * way. The mark has no width and no ink.
 */
export function withParagraphDirection(line: string, direction: TextDirection): string {
  if (!line || paragraphDirection(line) === direction) return line;
  return (direction === "rtl" ? RLM : LRM) + line;
}

/** The lines a paragraph was wrapped to, each with withParagraphDirection. */
export function keepDirection(paragraph: string, wrapped: string[]): string[] {
  if (!containsRtl(paragraph)) return wrapped;
  const direction = paragraphDirection(paragraph);
  return wrapped.map((line) => withParagraphDirection(line, direction));
}

/** Where a line starts in a column at `x`: at its left, or for a right-to-left line so that it ends at its right. */
export function lineLeft(font: { measureText(text: string): number }, line: string, x: number, width: number): number {
  return paragraphDirection(line) === "rtl" ? x + Math.max(0, Math.floor(width - font.measureText(line))) : x;
}
