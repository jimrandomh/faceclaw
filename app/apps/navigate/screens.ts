/** Draws the Navigate app's screens. What they show is decided elsewhere. */
import { getFont } from "../../graphics/bdffont";
import { GrayImage, type UiFont } from "../../graphics/image";
import { ensurePreinstalledFonts, installedFontPath } from "../../graphics/installed-fonts";
import { truncateText, wrapText } from "../../graphics/textwrap";
import { TtfFont } from "../../graphics/ttf-font";
import { getDefaultLargeFont, getDefaultMediumFont, getDefaultSmallFont } from "../../graphics/ui-fonts";
import { Menu, type MenuDrawArgs } from "../../ui/menu-core";
import { centeredTextY, textInkBounds } from "../../ui/metrics";
import { paddedRect, type Viewport } from "../../ui/viewport";
import { distanceParts, formatDistance, formatDuration, formatTime } from "./format";
import { drawTurn, ROUNDABOUT_CENTER } from "./maneuver-icons";
import type { Area } from "./route-map";
import type { Turn } from "./route-types";
import { drawTravelIcon, type TravelIcon } from "./travel-icons";
import type { Guidance } from "./trip";

export const BRIGHT = 250;
const TEXT = 215;
const DIM = 135;
/** Between the padding the viewport asks for and what is drawn. */
const MARGIN = 12;
const GAP = 8;

export function contentArea(viewport: Viewport): Area {
  const area = paddedRect(viewport);
  const margin = MARGIN;
  return { x: area.x + margin, y: area.y + margin, width: area.width - 2 * margin, height: area.height - 2 * margin };
}

// ---------------------------------------------------------------------------
// Lists

export type Row = {
  /** What it is, for keeping the selection when the list changes. */
  id: string;
  icon?: TravelIcon;
  turn?: Turn;
  title: string;
  detail?: string;
  /** On the right, e.g. how long it takes. */
  value?: string;
  /** Under the value. */
  valueDetail?: string;
  /** Can be looked at, not picked. */
  dim?: boolean;
  run?: () => void;
};

const ROW_PADDING = 6;
const ROW_GAP = 4;
const ROW_RADIUS = 10;
const ICON_GAP = 12;
const SCROLLBAR_WIDTH = 3;
/** The least of a row's width that its title keeps beside a long value. */
const MIN_TITLE_FRACTION = 0.4;

export function createList(): Menu<Row> {
  return new Menu<Row>({
    wrap: false,
    rowGap: ROW_GAP,
    highlight: { radius: ROW_RADIUS },
    getHeight: (row) => rowHeight(row) + ROW_GAP,
    draw: drawRow,
  });
}

function rowHeight(row: Row): number {
  const detail = row.detail || row.valueDetail ? getDefaultSmallFont().lineHeight : 0;
  return getDefaultMediumFont().lineHeight + detail + 2 * ROW_PADDING;
}

function drawRow({ image, item: row, x, y, width, height, selected }: MenuDrawArgs<Row>): void {
  const title = getDefaultMediumFont();
  const small = getDefaultSmallFont();
  const pad = ROW_PADDING;
  const strong = row.dim ? DIM : selected ? BRIGHT : TEXT;
  let left = x + pad + 2;
  let right = x + width - pad - 2;
  if (row.icon || row.turn) {
    const size = title.lineHeight;
    const iconY = y + (height - size) / 2;
    if (row.turn) drawTurn(image, left, iconY, size, row.turn, strong);
    else drawTravelIcon(image, row.icon!, left, iconY, size, strong);
    left += size + ICON_GAP;
  }
  const hasTwoLines = Boolean(row.detail || row.valueDetail);
  const titleY = hasTwoLines ? y + pad : centeredTextY(title, y, height);
  const detailY = y + pad + title.lineHeight;
  if (row.value || row.valueDetail) {
    const room = (right - left) * (1 - MIN_TITLE_FRACTION);
    const value = truncateText(title, row.value ?? "", room);
    const detail = truncateText(small, row.valueDetail ?? "", room);
    image.drawText(title, right - title.measureText(value), titleY, value, strong);
    image.drawText(small, right - small.measureText(detail), detailY, detail, DIM);
    right -= Math.max(title.measureText(value), small.measureText(detail)) + GAP;
  }
  image.drawText(title, left, titleY, truncateText(title, row.title, right - left), strong);
  if (row.detail) image.drawText(small, left, detailY, truncateText(small, row.detail, right - left), DIM);
}

export type ListPage = {
  title: string;
  /** Beside the title: where it is, or that it is still loading. */
  detail?: string;
  /** Drawn in the right part of the page, e.g. the route picked. */
  preview?: (area: Area) => void;
};
/** The list's share of the width beside a preview. */
const LIST_FRACTION = 0.56;

export function paintListPage(image: GrayImage, viewport: Viewport, page: ListPage, list: Menu<Row>, focused: boolean): void {
  const area = contentArea(viewport);
  const small = getDefaultSmallFont();
  let top = area.y;
  if (page.title) {
    const font = getDefaultLargeFont();
    const title = truncateText(font, page.title, area.width);
    image.drawText(font, area.x, top, title, BRIGHT);
    top += font.lineHeight;
    if (page.detail) {
      image.drawText(small, area.x, top, truncateText(small, page.detail, area.width), DIM);
      top += small.lineHeight;
    }
    top += GAP;
  }
  // A list runs to the window's edge, with its padding scrolling along.
  const padBottom = viewport.height - area.y - area.height;
  const bottom = viewport.height;
  const width = page.preview ? Math.round(area.width * LIST_FRACTION) : area.width;
  // Selection boxes reach out a little, so their text lines up with the title.
  const inset = ROW_PADDING + 2;
  list.paint(image, { x: area.x - inset, y: top, width: width + (page.preview ? inset : 2 * inset), height: bottom - top, padBottom }, focused);
  if (!page.preview) list.drawScrollbar(image, viewport.width - viewport.padding.right - SCROLLBAR_WIDTH, top, area.y + area.height - top);
  else {
    const x = area.x + width + MARGIN;
    page.preview({ x, y: top, width: area.x + area.width - x, height: area.y + area.height - top });
  }
}

// ---------------------------------------------------------------------------
// One thing to read

/** A state, in as few words as it takes, in the middle of the window. */
export function paintMessage(image: GrayImage, viewport: Viewport, title: string, hint: string, icon?: TravelIcon): void {
  const area = contentArea(viewport);
  const large = getDefaultLargeFont();
  const medium = getDefaultMediumFont();
  const lines = wrapText(large, title, area.width);
  const hints = hint ? wrapText(medium, hint, area.width) : [];
  const iconSize = icon ? 56 : 0;
  const height = (icon ? iconSize + 2 * GAP : 0) + lines.length * large.lineHeight + (hints.length ? GAP : 0) + hints.length * medium.lineHeight;
  let y = area.y + Math.max(0, Math.floor((area.height - height) / 2));
  const center = (font: UiFont, text: string, value: number): void => {
    image.drawText(font, area.x + Math.floor((area.width - font.measureText(text)) / 2), y, text, value);
    y += font.lineHeight;
  };
  if (icon) {
    drawTravelIcon(image, icon, area.x + (area.width - iconSize) / 2, y, iconSize, TEXT);
    y += iconSize + 2 * GAP;
  }
  for (const line of lines) center(large, line, BRIGHT);
  y += GAP;
  for (const line of hints) center(medium, line, DIM);
}

// ---------------------------------------------------------------------------
// Guidance

/** The numbers that matter are read at a glance, on the move. */
const NUMBER_SIZE = 72;
const UNIT_SIZE = 34;
/** The arrow's size as fractions of the space it has. */
const ARROW_HEIGHT_FRACTION = 0.62;
const ARROW_WIDTH_FRACTION = 0.36;
const MAX_LABEL_LINES = 2;

let digitsInstalled = false;

function numberFont(size: number): UiFont {
  if (!digitsInstalled) {
    digitsInstalled = true;
    try {
      ensurePreinstalledFonts();
    } catch (error) {
      console.warn(`navigate number font failed: ${error}`);
    }
  }
  return TtfFont.load(installedFontPath("Roboto-Bold.ttf"), size) ?? getFont("terminus32");
}

/** A number and its unit on one baseline; returns the height of the number's ink. */
function drawNumber(image: GrayImage, x: number, inkTop: number, value: string, unit: string): number {
  const big = numberFont(NUMBER_SIZE);
  const small = numberFont(UNIT_SIZE);
  const digits = textInkBounds(big);
  const y = inkTop - (big.ascent - capHeight(big));
  image.drawText(big, x, y, value, BRIGHT);
  if (unit) image.drawText(small, x + big.measureText(value) + GAP, y + big.ascent - small.ascent, unit, TEXT);
  return digits.bottom > digits.top ? capHeight(big) : big.lineHeight;
}

function capHeight(font: UiFont): number {
  const glyph = font.getGlyph("0".codePointAt(0)!);
  return glyph ? glyph.bbxHeight + glyph.bbxY : font.ascent;
}

type Hero = {
  drawSymbol: (x: number, y: number, size: number) => void;
  number: string;
  unit: string;
  label: string;
  following?: Turn | null;
};

/** A symbol on the left; the number and what it is about on the right. */
function paintHero(image: GrayImage, area: Area, hero: Hero): void {
  const large = getDefaultLargeFont();
  const medium = getDefaultMediumFont();
  const gap = GAP;
  const size = Math.round(Math.min(area.height * ARROW_HEIGHT_FRACTION, area.width * ARROW_WIDTH_FRACTION));
  const textX = area.x + size + MARGIN * 2;
  const textWidth = area.x + area.width - textX;
  const lines = clamp(large, hero.label, textWidth, MAX_LABEL_LINES);
  const thenSize = Math.round(large.lineHeight * 1.2);
  const numberHeight = capHeight(numberFont(NUMBER_SIZE));
  const height = numberHeight + 2 * gap + lines.length * large.lineHeight + (hero.following ? thenSize + gap : 0);
  const top = area.y + Math.max(0, Math.floor((area.height - Math.max(height, size)) / 2));
  hero.drawSymbol(area.x, top + Math.max(0, Math.floor((height - size) / 2)), size);
  let y = top + Math.max(0, Math.floor((size - height) / 2));
  drawNumber(image, textX, y, hero.number, hero.unit);
  y += numberHeight + 2 * gap;
  for (const line of lines) {
    image.drawText(large, textX, y, line, BRIGHT);
    y += large.lineHeight;
  }
  if (hero.following) {
    y += gap;
    const word = "Then";
    image.drawText(medium, textX, centeredTextY(medium, y, thenSize), word, DIM);
    drawTurn(image, textX + medium.measureText(word) + gap, y, thenSize, hero.following, TEXT);
  }
}

function clamp(font: UiFont, text: string, width: number, max: number): string[] {
  const lines = wrapText(font, text, width);
  if (lines.length <= max) return lines;
  return [...lines.slice(0, max - 1), truncateText(font, lines.slice(max - 1).join(" "), width)];
}

/** The line along the bottom: when the wearer gets there, and what is left. Returns its top. */
function paintBottomLine(image: GrayImage, area: Area, strong: string, rest: string, right = ""): number {
  const font = getDefaultMediumFont();
  const y = area.y + area.height - font.lineHeight;
  let x = area.x;
  const rightWidth = right ? font.measureText(right) : 0;
  const room = area.x + area.width - rightWidth - GAP;
  const shown = truncateText(font, strong, room - x);
  image.drawText(font, x, y, shown, TEXT);
  x += font.measureText(shown) + MARGIN;
  if (room > x) image.drawText(font, x, y, truncateText(font, rest, room - x), DIM);
  if (right) image.drawText(font, area.x + area.width - rightWidth, y, right, BRIGHT);
  return y;
}

export function paintGuidance(image: GrayImage, viewport: Viewport, guidance: Guidance, destination: string, nowMs: number): void {
  if (guidance.kind === "message") return paintMessage(image, viewport, guidance.title, guidance.hint);
  if (guidance.kind === "arrived") return paintMessage(image, viewport, "You're here", destination, "map-pin");
  const area = contentArea(viewport);
  const { turn, exit } = guidance;
  const top = paintBottomLine(image, area, formatTime(nowMs + guidance.remainingSec * 1000),
    `${formatDuration(guidance.remainingSec)}  ${formatDistance(guidance.remainingMeters)}`, guidance.note);
  const { value, unit } = distanceParts(guidance.meters);
  paintHero(image, { ...area, height: top - area.y - GAP }, {
    drawSymbol: (x, y, size) => {
      drawTurn(image, x, y, size, turn, BRIGHT);
      if (turn === "roundabout" && exit !== null) drawExit(image, x, y, size, exit);
    },
    number: value, unit, label: guidance.label, following: guidance.following,
  });
}
/** The exit's number in the middle of the ring. */
function drawExit(image: GrayImage, x: number, y: number, size: number, exit: number): void {
  const font = getDefaultLargeFont();
  const text = String(exit);
  image.drawText(font, Math.round(x + size * ROUNDABOUT_CENTER[0] - font.measureText(text) / 2),
    centeredTextY(font, Math.round(y + size * ROUNDABOUT_CENTER[1] - font.lineHeight / 2), font.lineHeight), text, BRIGHT);
}

/** The next thing to do in a corner of the map, over whatever is under it. */
export function paintMapCaption(image: GrayImage, viewport: Viewport, guidance: Guidance): void {
  const area = contentArea(viewport);
  const font = getDefaultLargeFont();
  const size = Math.round(font.lineHeight * 1.4);
  const text = guidance.kind === "turn" ? formatDistance(guidance.meters) : guidance.kind === "message" ? guidance.title : "";
  if (!text) return;
  const hasSymbol = guidance.kind === "turn";
  const pad = GAP;
  const width = (hasSymbol ? size + pad : 0) + font.measureText(text);
  // Cleared up to the corner, so no scrap of the route is left above or beside it.
  image.fillRect(0, 0, area.x + width + pad, area.y + size + pad, 0);
  if (guidance.kind === "turn") drawTurn(image, area.x, area.y, size, guidance.turn, BRIGHT);
  image.drawText(font, area.x + (hasSymbol ? size + pad : 0), centeredTextY(font, area.y, size), text, BRIGHT);
}
