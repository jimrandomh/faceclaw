/**
 * The Blocks layout's measures that follow the window's height: the board is
 * fixed art at 12px a cell in a window with the rows for it, and shrinks,
 * the panel beside it closing up to match, in a shorter one (every window on
 * a RayNeo iO). Pure arithmetic, so it can be tested without the worker.
 */

export const COLS = 10;
export const ROWS = 20;
/** A cell's pitch at full size, and the least it shrinks to. */
const CELL = 12;
const MIN_CELL = 6;
/** The board's top at full size, and the least kept clear above and below a shrunken board. */
const BOARD_Y = 10;
const MIN_BOARD_MARGIN = 4;
/**
 * Height the full-size layout is drawn for: a min-height window's viewport
 * under the standard top bar. A taller viewport (the status bar folded into
 * the switcher row, a Tall or Full Screen display) centers it vertically.
 */
export const LAYOUT_HEIGHT = 260;
/** At full size the first stat sits this far under the board's top, and each stat this far under the last. */
const STAT_TOP = 10;
const STAT_STEP = 60;
/** A stat's value, down from its label. */
export const STAT_VALUE_OFFSET = 18;
/** Stats in the panel: score, lines, level. */
const STAT_COUNT = 3;

export type BoardLayout = {
  /** A cell's pitch; a tile is one pixel less each way. */
  cell: number;
  /** The board's top row, and its height. */
  boardY: number;
  boardHeight: number;
  /** Height the layout is drawn at: the window's, or LAYOUT_HEIGHT to be centred in a taller one. */
  height: number;
  /** The first stat's top, and the rows from one stat to the next. */
  statTop: number;
  statStep: number;
  /** Whether the layout is the full-size art. Otherwise the panel uses its closer arrangement. */
  full: boolean;
};

/** The layout for a window `viewportHeight` rows tall. */
export function boardLayout(viewportHeight: number): BoardLayout {
  if (viewportHeight >= LAYOUT_HEIGHT) {
    return {
      cell: CELL, boardY: BOARD_Y, boardHeight: ROWS * CELL, height: LAYOUT_HEIGHT,
      statTop: BOARD_Y + STAT_TOP, statStep: STAT_STEP, full: true,
    };
  }
  const cell = Math.max(MIN_CELL, Math.min(CELL, Math.floor((viewportHeight - 2 * MIN_BOARD_MARGIN) / ROWS)));
  const boardHeight = ROWS * cell;
  const boardY = Math.max(0, Math.floor((viewportHeight - boardHeight) / 2));
  // The stats share the board's rows between them.
  return { cell, boardY, boardHeight, height: viewportHeight, statTop: boardY, statStep: Math.floor(boardHeight / STAT_COUNT), full: false };
}

/** Whether a stat's value fits its step in a font `valueLineHeight` rows tall. */
export function statValueFits(layout: BoardLayout, valueLineHeight: number): boolean {
  return STAT_VALUE_OFFSET + valueLineHeight <= layout.statStep;
}
