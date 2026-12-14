import { RAYNEO_IO_HEIGHT, RAYNEO_IO_WIDTH } from "../../graphics/image";
import { WIDGET_VIEW_SIZES } from "../evenhub/widget/view-size";

/**
 * Board geometry. A layout names its slots and places them on the board;
 * the Glanceboard app's slot pickers and the board renderer are both driven
 * by it, so a replacement layout (different slot count, sizes, positions) is
 * a matter of swapping this object out and reusing the same widgets.
 */
export const GLANCEBOARD_WIDTH = 576;
export const GLANCEBOARD_HEIGHT = 288;

export type GlanceSlotRect = { x: number; y: number; width: number; height: number };

/**
 * What a slot takes: one of the Glanceboard's own widgets, or the dashboard
 * card of an installed EvenHub app (evenhub/widget), which is laid out for
 * one size only and so has a slot of exactly that size.
 */
export type GlanceSlotKind = "widget" | "even-card";

export type GlanceSlot = {
  label: string;
  rect: GlanceSlotRect;
  kind: GlanceSlotKind;
  /**
   * The setting that holds the slot's choice. Slots of different layouts that
   * are the same place on the board share one, so a choice survives a change
   * of layout (or of glasses).
   */
  storageKey: string;
};

export type GlanceLayout = {
  id: string;
  width: number;
  height: number;
  /**
   * Rows and columns left between neighbouring slots for the line that
   * divides them. With none, the line takes the first row or column of the
   * slot after it.
   */
  gap: number;
  /** Columns left between side-by-side slots, where that differs from `gap`. */
  columnGap?: number;
  /** Distance each widget keeps between its card's edges and its content. */
  padding: number;
  slots: readonly GlanceSlot[];
};

/** The setting for a slot of `layoutId` that no other layout shares. */
function slotStorageKey(layoutId: string, index: number): string {
  return `glanceboard.${layoutId}.slot.${index}`;
}

/** Padding of a card with room to spare, and of one on a screen without. */
const CARD_PADDING = 8;
const COMPACT_CARD_PADDING = 4;

/** Thickness of the line between slots, where a layout keeps room for it. */
const DIVIDER_THICKNESS = 1;

const COLUMN_LABELS = ["left", "right"] as const;

/** The first layout's id: every grid's slots are stored under it (see GRID_LAYOUTS). */
const QUADRANT_LAYOUT_ID = "quadrants";

/**
 * A grid of equal slots, two to a row: a row per name in `rowLabels`, top
 * first, `gap` apart.
 */
function gridLayout(options: {
  id: string;
  slotWidth: number;
  slotHeight: number;
  gap: number;
  padding: number;
  rowLabels: readonly string[];
}): GlanceLayout {
  const { id, slotWidth, slotHeight, gap, padding, rowLabels } = options;
  return {
    id,
    width: COLUMN_LABELS.length * slotWidth + (COLUMN_LABELS.length - 1) * gap,
    height: rowLabels.length * slotHeight + (rowLabels.length - 1) * gap,
    gap,
    padding,
    slots: rowLabels.flatMap((row, rowIndex) => COLUMN_LABELS.map((column, columnIndex): GlanceSlot => ({
      label: `${row} ${column}`,
      rect: { x: columnIndex * (slotWidth + gap), y: rowIndex * (slotHeight + gap), width: slotWidth, height: slotHeight },
      kind: "widget",
      storageKey: slotStorageKey(QUADRANT_LAYOUT_ID, rowIndex * COLUMN_LABELS.length + columnIndex),
    }))),
  };
}

const G2_SLOT = { slotWidth: GLANCEBOARD_WIDTH / 2, slotHeight: GLANCEBOARD_HEIGHT / 2, gap: 0, padding: CARD_PADDING };

/** The first layout: four equal quadrants, each 288x144. */
export const QUADRANT_LAYOUT: GlanceLayout = gridLayout({ id: QUADRANT_LAYOUT_ID, ...G2_SLOT, rowLabels: ["Top", "Bottom"] });

/** Six 288x144 slots: the same first two rows, plus a third at the bottom. */
export const SIX_SLOT_LAYOUT: GlanceLayout = gridLayout({ id: "six-slots", ...G2_SLOT, rowLabels: ["Top", "Middle", "Bottom"] });

/** Half of a screen dimension, once the line between the halves has its pixel, rounded down. */
function halfBesideDivider(extent: number): number {
  return Math.floor((extent - DIVIDER_THICKNESS) / 2);
}

/**
 * The RayNeo iO's quadrants: its 540x220 screen in quarters of 269x109, with
 * the lines between them in a pixel of their own. The screen is too short
 * for a third row.
 */
export const RAYNEO_IO_QUADRANT_LAYOUT: GlanceLayout = gridLayout({
  id: "rayneo-io-quadrants",
  slotWidth: halfBesideDivider(RAYNEO_IO_WIDTH),
  slotHeight: halfBesideDivider(RAYNEO_IO_HEIGHT),
  gap: DIVIDER_THICKNESS,
  padding: COMPACT_CARD_PADDING,
  rowLabels: ["Top", "Bottom"],
});

/**
 * The grid layouts. They keep their slots' choices under the same settings,
 * so the first four survive a change of row count or of glasses.
 */
export const GRID_LAYOUTS: readonly GlanceLayout[] = [QUADRANT_LAYOUT, SIX_SLOT_LAYOUT, RAYNEO_IO_QUADRANT_LAYOUT];

/**
 * An EvenHub app's dashboard card on the right, at the 352x288 it is laid
 * out for, and two widgets in the column that leaves on the left: the split
 * of the stock firmware's own home screen. The line between the columns has
 * a pixel column of its own, so the card keeps all of its width and the
 * widgets get 223; the line between the two widgets takes the lower one's
 * first row, as on the other G2 layouts.
 *
 * The left slots are the quadrants' left column, under the same settings.
 * A RayNeo iO's screen is shorter than a card, so the layout is not for it.
 */
export const EVEN_CARD_LAYOUT: GlanceLayout = (() => {
  const id = "even-card";
  const card = WIDGET_VIEW_SIZES.card;
  const columnWidth = GLANCEBOARD_WIDTH - card.width - DIVIDER_THICKNESS;
  const slotHeight = GLANCEBOARD_HEIGHT / 2;
  const leftSlot = (row: number): GlanceSlot => ({
    label: QUADRANT_LAYOUT.slots[row * COLUMN_LABELS.length]!.label,
    rect: { x: 0, y: row * slotHeight, width: columnWidth, height: slotHeight },
    kind: "widget",
    storageKey: QUADRANT_LAYOUT.slots[row * COLUMN_LABELS.length]!.storageKey,
  });
  const slots = [leftSlot(0), leftSlot(1)];
  return {
    id,
    width: GLANCEBOARD_WIDTH,
    height: GLANCEBOARD_HEIGHT,
    gap: 0,
    columnGap: DIVIDER_THICKNESS,
    padding: CARD_PADDING,
    slots: [
      ...slots,
      {
        label: "Right",
        rect: { x: columnWidth + DIVIDER_THICKNESS, y: 0, width: card.width, height: card.height },
        kind: "even-card",
        storageKey: slotStorageKey(id, slots.length),
      },
    ],
  };
})();

/** Values of the Layout setting (glanceboard-settings.ts glanceLayoutSetting). */
export type GlanceLayoutChoice = "2x2" | "2x3" | "even-card";

/**
 * The board's layout: the Layout setting's on glasses with room for it, and
 * the RayNeo iO's quadrants there.
 */
export function glanceLayoutFor(choice: string, rayNeoIo: boolean): GlanceLayout {
  if (rayNeoIo) return RAYNEO_IO_QUADRANT_LAYOUT;
  if (choice === "2x3") return SIX_SLOT_LAYOUT;
  return choice === "even-card" ? EVEN_CARD_LAYOUT : QUADRANT_LAYOUT;
}

/** Whether two slots stack vertically with matching width (one region if merged). */
export function slotsVerticallyAdjacent(layout: GlanceLayout, a: number, b: number): boolean {
  const first = layout.slots[a]?.rect;
  const second = layout.slots[b]?.rect;
  if (!first || !second || a === b) return false;
  if (first.x !== second.x || first.width !== second.width) return false;
  return first.y + first.height + layout.gap === second.y || second.y + second.height + layout.gap === first.y;
}

/** A painted area of the board: one slot, or two vertically adjacent slots merged. */
export type GlanceRegion = {
  /** The slot choice (widget id) filling the region. */
  choice: string;
  rect: GlanceSlotRect;
  /** Indices into layout.slots, ascending. */
  slots: number[];
};

/**
 * Turn per-slot choices into regions. A widget chosen for two vertically
 * adjacent slots, when `canSpan` says it supports it, becomes one
 * double-height region; every other non-empty slot is a region of its own
 * (a duplicate that cannot merge simply paints twice). Regions come out in
 * slot order.
 */
export function resolveGlanceRegions(
  layout: GlanceLayout,
  choices: readonly string[],
  canSpan: (choice: string) => boolean,
): GlanceRegion[] {
  const regions: GlanceRegion[] = [];
  const consumed = new Set<number>();
  layout.slots.forEach((slot, index) => {
    if (consumed.has(index)) return;
    const choice = choices[index] ?? "none";
    if (choice === "none") return;
    consumed.add(index);
    let rect = { ...slot.rect };
    const slots = [index];
    if (canSpan(choice)) {
      const partner = layout.slots.findIndex(
        (_, other) => !consumed.has(other) && choices[other] === choice && slotsVerticallyAdjacent(layout, index, other),
      );
      if (partner >= 0) {
        consumed.add(partner);
        slots.push(partner);
        const other = layout.slots[partner]!.rect;
        const top = Math.min(rect.y, other.y);
        rect = { x: rect.x, y: top, width: rect.width, height: Math.max(rect.y + rect.height, other.y + other.height) - top };
      }
    }
    regions.push({ choice, rect, slots });
  });
  return regions;
}

/** A divider line between slots, in board coordinates (inclusive endpoints). */
export type GlanceDivider = { x0: number; y0: number; x1: number; y1: number };

/**
 * The hairlines between slots: one along every slot's left edge (when not at
 * the board's left) and top edge (when not at the top), except the top edge
 * of the lower slot of a merged double-height region, which is that region's
 * interior. A line is in the layout's gap before the slot, where it has one,
 * and runs back through the gap at its start, so the lines of neighbouring
 * slots meet; without a gap it is the slot's own first column or row. Shared
 * by the board painter and the config app's preview.
 */
export function slotDividers(layout: GlanceLayout, regions: readonly GlanceRegion[]): GlanceDivider[] {
  const { gap } = layout;
  const columnGap = layout.columnGap ?? gap;
  const dividers: GlanceDivider[] = [];
  layout.slots.forEach(({ rect }, index) => {
    const lineX = rect.x - columnGap;
    const lineY = rect.y - gap;
    if (rect.x > 0) dividers.push({ x0: lineX, y0: rect.y > 0 ? lineY : rect.y, x1: lineX, y1: rect.y + rect.height - 1 });
    if (rect.y === 0) return;
    const interior = regions.some(
      (region) => region.slots.length > 1 && region.slots.includes(index) && region.rect.y < rect.y,
    );
    if (!interior) dividers.push({ x0: rect.x > 0 ? lineX : rect.x, y0: lineY, x1: rect.x + rect.width - 1, y1: lineY });
  });
  return dividers;
}

/**
 * A whole divider: slot dividers that continue one another, joined, with the
 * point it grows from as the board appears. That is the point on it nearest
 * the board's centre, so the lines spread outwards from where they meet.
 */
export type GlanceDividerLine = GlanceDivider & { originX: number; originY: number };

/** slotDividers as whole lines (see GlanceDividerLine), verticals first, each group in board order. */
export function dividerLines(layout: GlanceLayout, regions: readonly GlanceRegion[]): GlanceDividerLine[] {
  const centerX = Math.floor(layout.width / 2);
  const centerY = Math.floor(layout.height / 2);
  const between = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));
  const dividers = slotDividers(layout, regions);
  const lines: GlanceDividerLine[] = [];
  const vertical = dividers.filter((line) => line.x0 === line.x1).sort((a, b) => a.x0 - b.x0 || a.y0 - b.y0);
  for (const part of vertical) {
    const last = lines[lines.length - 1];
    if (last && last.x0 === part.x0 && last.y1 + 1 === part.y0) last.y1 = part.y1;
    else lines.push({ ...part, originX: part.x0, originY: 0 });
  }
  const firstHorizontal = lines.length;
  const horizontal = dividers.filter((line) => line.x0 !== line.x1).sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
  for (const part of horizontal) {
    const last = lines.length > firstHorizontal ? lines[lines.length - 1] : undefined;
    if (last && last.y0 === part.y0 && last.x1 + 1 === part.x0) last.x1 = part.x1;
    else lines.push({ ...part, originX: 0, originY: part.y0 });
  }
  lines.forEach((line, index) => {
    if (index < firstHorizontal) line.originY = between(centerY, line.y0, line.y1);
    else line.originX = between(centerX, line.x0, line.x1);
  });
  return lines;
}
