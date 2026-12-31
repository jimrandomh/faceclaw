/**
 * Terminal rows with right-to-left text. The program put one letter in each
 * cell, in reading order; each stretch of the row is put in the order it reads
 * on screen, within the cells it had, so everything around it stays in its
 * column.
 */
import type { Glyph } from "../../graphics/bdffont";
import type { ArabicFace } from "../../graphics/arabic-font";
import type { GrayImage, UiFont } from "../../graphics/image";
import { containsRtl, isMark } from "../../graphics/bidi";
import { isInvisible, toCodePoints, visualLine, type LineCharacter } from "../../graphics/rtl-text";

/** How far Arabic-script words may reach into the space around their cells before the row's text gets smaller, in cells. */
const OVERHANG = 1;
/** The least space between two words, in cells. */
const MIN_GAP = 0.5;
/** Letters smaller than this can't be read: wider words overlap their neighbours instead. */
const MIN_ARABIC_SIZE = 10;

/** What stands in some of a row's cells: a joined Arabic-script word, or one character of the terminal's font. */
export type RowPiece = { column: number; columns: number; characters: readonly LineCharacter[]; arabic: boolean };
export type RowLayout = {
  pieces: RowPiece[];
  /** Where each cell of the program's row is on screen. */
  screenColumn: number[];
};

/** Box drawing, block elements and the "|" of a plain text table frame text and stay where they are. */
const isFrame = (codePoint: number) => (codePoint >= 0x2500 && codePoint <= 0x259f) || codePoint === 0x7c;
const SPACE = 0x20;
/** What a program puts in front of a line of text: its number, a time, the signs of a diff. */
const LINE_FRONT = /^[ 0-9+\-:.,/]*/;

/** Lay out a row for which containsRtl holds. */
export function layoutRtlRow(text: string): RowLayout {
  const codePoints = toCodePoints(text);
  const pieces: RowPiece[] = [];
  const screenColumn: number[] = [];
  let column = 0;

  /** The cells of code points [from, to), on their way from left to right. */
  const place = (from: number, to: number) => {
    const line = visualLine(String.fromCodePoint(...codePoints.slice(from, to)));
    const start = column;
    const cellOf = cellsBefore(codePoints.slice(from, to));
    let word: { column: number; columns: number; characters: LineCharacter[]; arabic: boolean } | null = null;
    for (const character of line) {
      const firstCell = cellOf[character.index]!;
      const columns = cellOf[character.index + character.length]! - firstCell;
      // Within a merged lam-alef the lam, read first, is at the right.
      for (let i = 0; i < columns; i++) screenColumn[start + firstCell + i] = column + (columns - 1 - i);
      if (character.arabic && word) {
        word.characters.push(character);
        word.columns += columns;
      } else {
        const piece = { column, columns, characters: [character], arabic: character.arabic };
        word = character.arabic ? piece : null;
        if (character.codePoint !== SPACE) pieces.push(piece);
      }
      column += columns;
    }
  };

  for (let from = 0; from < codePoints.length;) {
    // A stretch ends at a frame or a gap of more than one space, which line up columns.
    let to = from;
    while (to < codePoints.length && !isFrame(codePoints[to]!) && !(codePoints[to] === SPACE && codePoints[to + 1] === SPACE)) to++;
    if (to === from) to++;
    const stretch = String.fromCodePoint(...codePoints.slice(from, to));
    let body = to;
    let end = to;
    if (containsRtl(stretch)) {
      // What leads up to the text (a line number, a prompt, a bullet) stays at the left, and the space after it at the right.
      body = from;
      if (codePoints.slice(0, from).every((codePoint) => codePoint === SPACE)) body += LINE_FRONT.exec(stretch)![0].length;
      while (isLead(codePoints[body]!)) body++;
      while (codePoints[end - 1] === SPACE) end--;
    }
    for (let i = from; i < body; i++) place(i, i + 1);
    if (body < end) place(body, end);
    for (let i = end; i < to; i++) place(i, i + 1);
    from = to;
  }
  return { pieces, screenColumn };
}

/** Symbols and spaces; not letters, digits, or what opens a phrase. */
function isLead(codePoint: number): boolean {
  const char = String.fromCodePoint(codePoint);
  return !containsRtl(char) && !/[0-9"'([{<]/.test(char) && char.toLowerCase() === char.toUpperCase();
}

/** For each code point, and past the last, how many cells the ones before it take: marks and invisible characters take none. */
function cellsBefore(codePoints: readonly number[]): number[] {
  const cells = [0];
  for (const codePoint of codePoints) cells.push(cells[cells.length - 1]! + (takesCell(codePoint) ? 1 : 0));
  return cells;
}

const takesCell = (codePoint: number) => !isMark(codePoint) && !isInvisible(codePoint);

/** Arabic-script words with one space between each: they share the room their cells give them. */
type WordRun = { column: number; columns: number; words: (readonly LineCharacter[])[] };

function wordRuns(pieces: readonly RowPiece[]): WordRun[] {
  const runs: WordRun[] = [];
  for (const { arabic, column, columns, characters } of pieces) {
    if (!arabic) continue;
    const last = runs[runs.length - 1];
    if (last && column === last.column + last.columns + 1) {
      last.columns += columns + 1;
      last.words.push(characters);
    } else runs.push({ column, columns, words: [characters] });
  }
  return runs;
}

const wordsWidth = (face: ArabicFace, { words }: WordRun) => words.reduce((width, word) => width + face.widthOf(word), 0);

/** The largest face, from the font's own size down, at which every run fits its cells. */
function fittingFace(face: ArabicFace, runs: readonly WordRun[], cellWidth: number): ArabicFace {
  const fits = (candidate: ArabicFace) => runs.every((run) =>
    wordsWidth(candidate, run) + (run.words.length - 1) * MIN_GAP * cellWidth <= (run.columns + OVERHANG) * cellWidth);
  let fitting = face;
  while (!fits(fitting) && fitting.sizePx > MIN_ARABIC_SIZE) {
    const smaller = fitting.smaller();
    if (!smaller) break;
    fitting = smaller;
  }
  return fitting;
}

/** Draw a row for which containsRtl holds, on the grid of drawGridRow. */
export function drawRtlGridRow(image: GrayImage, font: UiFont, cellWidth: number, rowY: number, text: string, value: number): void {
  const draw = (glyph: Glyph | undefined, x: number) => {
    if (glyph && glyph.bbxWidth > 0) image.drawGlyph(font, glyph, Math.round(x), rowY, value);
  };
  const { pieces } = layoutRtlRow(text);
  const runs = font.arabic ? wordRuns(pieces) : [];
  const face = font.arabic && fittingFace(font.arabic, runs, cellWidth);
  for (const { column, characters, arabic } of pieces) {
    if (arabic && face) continue;
    characters.forEach(({ codePoint }, index) => draw(font.getGlyph(codePoint), (column + index) * cellWidth));
  }
  if (!face) return;
  for (const run of runs) {
    const room = run.columns * cellWidth - wordsWidth(face, run);
    const between = run.words.length - 1;
    const gap = between ? Math.max(room / between, MIN_GAP * cellWidth) : 0;
    let x = run.column * cellWidth + (room - gap * between) / 2;
    for (const word of run.words) {
      draw(face.word(word), x);
      x += face.widthOf(word) + gap;
    }
  }
}

/** The column on screen of a cell of the program's row: where the cursor shows. */
export function rtlScreenColumn(text: string, column: number): number {
  return containsRtl(text) ? layoutRtlRow(text).screenColumn[column] ?? column : column;
}
