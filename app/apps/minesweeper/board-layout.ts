/**
 * The Minesweeper board's measures that follow the window's height: cells
 * are 26px in a window with the rows for nine of them, and shrink in a
 * shorter one (every window on a RayNeo iO), the panel beside the board
 * closing up to match. Pure arithmetic, so it can be tested without the
 * worker.
 */

export const COLS = 12;
export const ROWS = 9;
/** A cell's pitch at full size, and the least it shrinks to. */
export const CELL = 26;
const MIN_CELL = 12;
/** How far outside its cells the board's frame is drawn. */
export const BOARD_FRAME = 2;

/** A cell's pitch for a window whose padded height is `availableHeight` rows, the board's frame included. */
export function cellSize(availableHeight: number): number {
  return Math.max(MIN_CELL, Math.min(CELL, Math.floor((availableHeight - 2 * BOARD_FRAME) / ROWS)));
}

/** A length drawn for a full-size cell (a flag's pole, a mine's spike), at `cell`'s scale. */
export function scaled(length: number, cell: number): number {
  return Math.round((length * cell) / CELL);
}

/** A stat's value, down from its label. */
export const STAT_VALUE_OFFSET = 18;
/** At full size: the rows from one stat to the next, and the difficulty's drop under the last. */
const STAT_STEP = 62;
const DIFFICULTY_GAP = 2;
/** In a short window the two stats share a row, this far apart, and the difficulty follows this far under their values. */
const STAT_COLUMN = 96;
const COMPACT_DIFFICULTY_GAP = 6;
/** The lines at the panel's foot, up from the board's bottom: the two hint lines, or a result and its two. */
const HINT_OFFSETS = [48, 26];
const RESULT_OFFSETS = [82, 56, 36];

export type PanelLayout = {
  /** Each stat's offset from the panel's top left. */
  mines: { x: number; y: number };
  time: { x: number; y: number };
  /** Whether stat values take the large font (else the medium one). */
  largeValues: boolean;
  /** The difficulty line's top, or null where the foot's lines leave it no room. */
  difficultyY: number | null;
  /** Tops of the foot's lines, from the panel's top. */
  hintYs: number[];
  resultYs: number[];
};

/**
 * The panel beside a board of `cell`-sized cells, given the line heights of
 * the small font and of the stat values' medium one, and whether the game
 * is over (the result takes more of the foot than the hints do).
 */
export function panelLayout(cell: number, smallLineHeight: number, mediumLineHeight: number, gameOver: boolean): PanelLayout {
  const boardHeight = ROWS * cell;
  const hintYs = HINT_OFFSETS.map((offset) => boardHeight - offset);
  const resultYs = RESULT_OFFSETS.map((offset) => boardHeight - offset);
  if (cell === CELL) {
    return {
      mines: { x: 0, y: 0 }, time: { x: 0, y: STAT_STEP }, largeValues: true,
      difficultyY: 2 * STAT_STEP + DIFFICULTY_GAP, hintYs, resultYs,
    };
  }
  const difficultyY = STAT_VALUE_OFFSET + mediumLineHeight + COMPACT_DIFFICULTY_GAP;
  const footTop = gameOver ? resultYs[0]! : hintYs[0]!;
  return {
    mines: { x: 0, y: 0 }, time: { x: STAT_COLUMN, y: 0 }, largeValues: false,
    difficultyY: difficultyY + smallLineHeight <= footTop ? difficultyY : null, hintYs, resultYs,
  };
}
