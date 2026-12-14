/**
 * How the Pinball table is drawn in a window: the physics runs in the
 * table's own coordinates (a 260-row layout), which are drawn one to one in
 * a window with the rows for it and scaled down to a shorter one's height
 * (every window on a RayNeo iO), the panel beside the table closing up to
 * match. Pure arithmetic, so it can be tested without the worker.
 */

/**
 * Height the table and panel are drawn for at full size: a min-height
 * window's viewport under the standard top bar. A taller viewport (the
 * status bar folded into the switcher row, a Tall or Full Screen display)
 * centers the layout vertically.
 */
export const LAYOUT_HEIGHT = 260;

export type TableView = {
  /** Screen pixels per table unit: 1, or less in a window shorter than the layout. */
  scale: number;
  /** Height the layout is drawn at: the window's, or LAYOUT_HEIGHT to be centred in a taller one. */
  height: number;
};

export function tableView(viewportHeight: number): TableView {
  if (viewportHeight >= LAYOUT_HEIGHT) return { scale: 1, height: LAYOUT_HEIGHT };
  return { scale: viewportHeight / LAYOUT_HEIGHT, height: viewportHeight };
}

/** A table coordinate or length on screen: itself at full size, else scaled to a whole pixel. */
export function onScreen(view: TableView, value: number): number {
  return view.scale === 1 ? value : Math.round(value * view.scale);
}

/** A table radius on screen: at least a pixel, so nothing scales away. */
export function radiusOnScreen(view: TableView, radius: number): number {
  return Math.max(1, Math.round(radius * view.scale));
}

/** A stat's value, down from its label, at full size and in the closer panel. */
const STAT_VALUE_OFFSET = 18;
const COMPACT_STAT_VALUE_OFFSET = 16;
/** Tops of the full-size panel's three labels (score, ball, high score) and its two hint lines. */
const STAT_LABEL_YS = [12, 84, 148];
const HINT_YS = [216, 236];
/** The closer panel: its top margin, the second row's drop, the second column's offset, and the hints up from the bottom. */
const COMPACT_TOP = 4;
const COMPACT_ROW_STEP = 48;
const COMPACT_COLUMN = 96;
const COMPACT_HINT_OFFSETS = [44, 24];

export type PanelLayout = {
  /** Offsets of the score, ball and high-score labels from the panel's left and the layout's top. */
  stats: { x: number; y: number }[];
  /** A value's drop under its label, and whether values take the large font (else the medium one). */
  valueOffset: number;
  largeValues: boolean;
  /** Tops of the two hint lines. */
  hintYs: number[];
};

/**
 * The panel beside the table. At full size the three stats stack; scaled
 * down, the score keeps the first row and the ball and high score share the
 * second, over hints at the foot.
 */
export function panelLayout(view: TableView): PanelLayout {
  if (view.scale === 1) {
    return { stats: STAT_LABEL_YS.map((y) => ({ x: 0, y })), valueOffset: STAT_VALUE_OFFSET, largeValues: true, hintYs: HINT_YS };
  }
  const second = COMPACT_TOP + COMPACT_ROW_STEP;
  return {
    stats: [{ x: 0, y: COMPACT_TOP }, { x: 0, y: second }, { x: COMPACT_COLUMN, y: second }],
    valueOffset: COMPACT_STAT_VALUE_OFFSET,
    largeValues: false,
    hintYs: COMPACT_HINT_OFFSETS.map((offset) => view.height - offset),
  };
}
