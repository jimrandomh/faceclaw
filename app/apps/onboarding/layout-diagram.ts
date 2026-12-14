/**
 * Schematic diagrams of the shell's layouts for the onboarding's Layout
 * page: to scale in real-display pixels, simplified, and drawn brighter
 * than the real chrome, which they shrink to a few pixels.
 */
import type { GrayImage } from "../../graphics/image";
import { statusBarPositionSetting, type AppSwitcherPosition } from "../../ui/dashboard-settings";
import { MIN_WINDOW_HEIGHT, screenHeight, screenWidth, SIDEBAR_WIDTH, switcherSingleRowHeight, TOP_BAR_HEIGHT } from "../../ui/shell/geometry";

export const AREA_OUTLINE = 30;
const CHROME_LINE = 100;
const WINDOW_FRAME = 140;
const ICON = 160;
const SELECTED_ICON = 230;
const STATUS = 140;
const CONTENT = 110;
const CONTENT_TITLE = 170;
/** Window content under a popup switcher, which dims it. */
const DIM = 0.5;

// The switcher's own measures, as ui/shell/chrome-layer.ts has them (keep
// in step with it): an icon's margin in its slot and the gap to the next,
// the icon list's margin under the top bar, and the popup's padding, the
// margin of an icon in its cell, the gap between cells, and the room its
// title takes under them (a gap and a line of the medium font).
const ICON_MARGIN = 2;
const ICON_GAP = 8;
const LIST_MARGIN = 10;
const POPUP_PADDING = 12;
const POPUP_CELL_MARGIN = 6;
const POPUP_CELL_GAP = 4;
const POPUP_TITLE_ROOM = 30;
const POPUP_WIDTH = 272;
/** Icons the diagrams show in a strip or row, and in the popup. */
const SWITCHER_ICONS = 4;
const POPUP_ICONS = 3;

/** A switcher icon's size on the paired glasses: a bottom row's height less the icon's margins (32px, or a RayNeo iO's 24). */
function switcherIconSize(): number {
  return switcherSingleRowHeight() - 2 * ICON_MARGIN;
}

/** Draws in real-display pixels, scaled into an image at (x, y). */
export class Diagram {
  constructor(
    private readonly image: GrayImage,
    private readonly x: number,
    private readonly y: number,
    private readonly scale: number,
  ) {}

  private box(x: number, y: number, width: number, height: number) {
    const left = this.x + Math.round(x * this.scale), top = this.y + Math.round(y * this.scale);
    return {
      x: left,
      y: top,
      width: Math.max(1, this.x + Math.round((x + width) * this.scale) - left),
      height: Math.max(1, this.y + Math.round((y + height) * this.scale) - top),
    };
  }

  fill(x: number, y: number, width: number, height: number, value: number, radius = 0): void {
    const box = this.box(x, y, width, height);
    if (radius) this.image.fillRoundedRect(box.x, box.y, box.width, box.height, value, Math.max(1, Math.round(radius * this.scale)));
    else this.image.fillRect(box.x, box.y, box.width, box.height, value);
  }

  outline(x: number, y: number, width: number, height: number, value: number, radius = 0): void {
    const box = this.box(x, y, width, height);
    this.image.drawRoundedRect(box.x, box.y, box.width, box.height, value, Math.max(0, Math.round(radius * this.scale)));
  }

  /** A one-pixel line along a real-pixel row (horizontal) or column. */
  hline(x: number, y: number, width: number, value: number): void {
    const box = this.box(x, y, width, 1);
    this.image.fillRect(box.x, box.y, box.width, 1, value);
  }

  vline(x: number, y: number, height: number, value: number): void {
    const box = this.box(x, y, 1, height);
    this.image.fillRect(box.x, box.y, 1, box.height, value);
  }
}

/**
 * The foreground window's band, in real-display rows: its top and height
 * (header and content; a bottom switcher row hangs under it), and whether
 * it spans the panel's whole width (Full Screen; never beside a side strip).
 */
export type DiagramBand = { top: number; height: number; fullWidth: boolean };

/**
 * A layout as the real chrome lays it out (geometry.ts, chrome-layer.ts):
 * the window band with its status bar and frame, and the switcher with a
 * few icons, the first selected. A popup switcher shows only with
 * `popupOpen`, dimming the window as it does. Status bar placement follows
 * the current setting.
 */
export function drawLayout(d: Diagram, position: AppSwitcherPosition, band: DiagramBand, popupOpen: boolean): void {
  const statusAtBottom = statusBarPositionSetting.get() === "bottom";
  const { top, height } = band;
  switch (position) {
    case "left":
    case "right": {
      const stripLeft = position === "left" ? 0 : screenWidth() - SIDEBAR_WIDTH;
      const contentLeft = position === "left" ? SIDEBAR_WIDTH : 0;
      const windowWidth = screenWidth() - SIDEBAR_WIDTH;
      drawStatusBar(d, contentLeft, top, windowWidth, TOP_BAR_HEIGHT - 1);
      drawContent(d, contentLeft, top + TOP_BAR_HEIGHT, windowWidth, height - TOP_BAR_HEIGHT, 1);
      // The strip keeps to the min band's height (288px, or the whole short screen), even beside taller windows.
      const separator = position === "left" ? SIDEBAR_WIDTH - 1 : stripLeft;
      d.vline(separator, top + TOP_BAR_HEIGHT, diagramBandHeight("left") - TOP_BAR_HEIGHT, CHROME_LINE);
      // One column of icons against the separator.
      const icon = switcherIconSize();
      const column = position === "left" ? SIDEBAR_WIDTH - (icon + 2 * ICON_MARGIN) : stripLeft;
      for (let slot = 0; slot < SWITCHER_ICONS; slot++) {
        drawIcon(d, column + ICON_MARGIN, top + TOP_BAR_HEIGHT + LIST_MARGIN + slot * (icon + ICON_GAP), icon, slot === 0);
      }
      return;
    }
    case "bottom": {
      const { left, width, framed } = windowSpan(band);
      // With the status bar in the row, the window's header is just the frame's top.
      const header = !statusAtBottom ? TOP_BAR_HEIGHT : framed ? 1 : 0;
      if (!statusAtBottom) drawStatusBar(d, left, top, width, framed ? null : TOP_BAR_HEIGHT - 1);
      drawContent(d, left, top + header, width, height - header, 1);
      if (framed) d.outline(left - 1, top + header - 1, width + 2, height - header + 2, WINDOW_FRAME, 8);
      else d.hline(left, top + height, width, CHROME_LINE);
      // The first cell starts at the frame's side, or inset like a scrolled row's (chrome-layer switcherLayout).
      const cellsLeft = framed ? left - 1 : left + 8;
      const icon = switcherIconSize();
      for (let slot = 0; slot < SWITCHER_ICONS; slot++) {
        drawIcon(d, cellsLeft + ICON_MARGIN + slot * (icon + ICON_GAP), top + height + ICON_MARGIN, icon, slot === 0);
      }
      // The status bar's rows, centred in the row's.
      if (statusAtBottom) drawStatusItems(d, left + width, top + height + (switcherSingleRowHeight() - TOP_BAR_HEIGHT) / 2);
      return;
    }
    case "popup": {
      const { left, width, framed } = windowSpan(band);
      const edge = framed ? 1 : 0;
      const statusTop = statusAtBottom ? top + height - TOP_BAR_HEIGHT : top;
      const contentTop = statusAtBottom ? top + edge : top + TOP_BAR_HEIGHT;
      const contentHeight = height - TOP_BAR_HEIGHT - edge;
      drawStatusBar(d, left, statusTop, width, framed ? null : statusAtBottom ? 0 : TOP_BAR_HEIGHT - 1);
      drawContent(d, left, contentTop, width, contentHeight, popupOpen ? DIM : 1);
      if (framed) d.outline(left - 1, contentTop - 1, width + 2, contentHeight + 2, WINDOW_FRAME, 8);
      if (!popupOpen) return;
      // The popup: a row of icons, each in its cell, over the selected window's title, centred on the content.
      const icon = switcherIconSize();
      const cell = icon + 2 * POPUP_CELL_MARGIN;
      const step = cell + POPUP_CELL_GAP;
      const box = { width: POPUP_WIDTH, height: 2 * POPUP_PADDING + cell + POPUP_TITLE_ROOM };
      const boxLeft = left + (width - box.width) / 2;
      const boxTop = contentTop + (contentHeight - box.height) / 2;
      d.fill(boxLeft, boxTop, box.width, box.height, 0);
      d.outline(boxLeft, boxTop, box.width, box.height, WINDOW_FRAME);
      const iconsLeft = boxLeft + (box.width - (POPUP_ICONS * step - POPUP_CELL_GAP)) / 2;
      for (let slot = 0; slot < POPUP_ICONS; slot++) {
        drawIcon(d, iconsLeft + slot * step + POPUP_CELL_MARGIN, boxTop + POPUP_PADDING + POPUP_CELL_MARGIN, icon, slot === 0);
      }
      d.fill(boxLeft + box.width / 2 - 50, boxTop + POPUP_PADDING + cell + 14, 100, 12, STATUS, 6);
      return;
    }
  }
}

/** A bottom row or popup layout's window: centred, SIDEBAR_WIDTH narrower, framed; or the screen's width without a frame. */
function windowSpan(band: DiagramBand): { left: number; width: number; framed: boolean } {
  return band.fullWidth
    ? { left: 0, width: screenWidth(), framed: false }
    : { left: SIDEBAR_WIDTH / 2, width: screenWidth() - SIDEBAR_WIDTH, framed: true };
}

/**
 * A status bar's 28 rows from `y`; `divider` is the row (within them) of its
 * line toward the window, if it draws one rather than meeting a frame.
 */
function drawStatusBar(d: Diagram, x: number, y: number, width: number, divider: number | null): void {
  if (divider !== null) d.hline(x, y + divider, width, CHROME_LINE);
  drawStatusItems(d, x + width, y);
}

/** Notification icons, a battery and the clock, ending at `right`, in a status bar's 28 rows from `top`. */
function drawStatusItems(d: Diagram, right: number, top: number): void {
  d.fill(right - 64, top + 7, 56, 14, STATUS, 4);
  d.outline(right - 108, top + 8, 32, 12, STATUS, 2);
  d.outline(right - 148, top + 4, 20, 20, CHROME_LINE, 4);
  d.outline(right - 176, top + 4, 20, 20, CHROME_LINE, 4);
}

/** A switcher icon, `size` square; the selected one filled, as the switcher's selection tab is. */
function drawIcon(d: Diagram, x: number, y: number, size: number, selected: boolean): void {
  if (selected) d.fill(x, y, size, size, SELECTED_ICON, 6);
  else d.outline(x, y, size, size, ICON, 6);
}

/** Stand-in window content: a title and as many list rows as fit, the first selected. */
function drawContent(d: Diagram, x: number, y: number, width: number, height: number, brightness: number): void {
  const rowWidths = [width - 60, 300, 360, 240];
  d.fill(x + 18, y + 14, 150, 18, Math.round(CONTENT_TITLE * brightness), 6);
  d.outline(x + 8, y + 44, width - 16, 34, Math.round(CONTENT * brightness), 8);
  for (let row = 0; ; row++) {
    const rowTop = y + 52 + row * 44;
    if (rowTop + 18 > y + height - 8) break;
    d.fill(x + 18, rowTop, Math.min(rowWidths[row % rowWidths.length]!, width - 36), 18, Math.round(CONTENT * brightness), 6);
  }
}

/**
 * Real-display rows the Layout page's diagrams cover: a 288px band and a
 * bottom switcher row under it, or the whole screen where that is shorter
 * (the RayNeo iO's 220 rows).
 */
export function layoutAreaHeight(): number {
  return Math.min(MIN_WINDOW_HEIGHT + switcherSingleRowHeight(), screenHeight());
}

/** A layout's min-height band within the diagram area: 288px, less a bottom row where the screen is short. */
export function diagramBandHeight(position: AppSwitcherPosition): number {
  return Math.min(MIN_WINDOW_HEIGHT, layoutAreaHeight() - (position === "bottom" ? switcherSingleRowHeight() : 0));
}
