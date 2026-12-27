import { GrayImage } from "../../graphics/image";
import { truncateText, wrapText } from "../../graphics/textwrap";
import { getDefaultMediumFont, getDefaultSmallFont } from "../../graphics/ui-fonts";
import type { HealthSource } from "../../health/health-source";
import {
  averageOf,
  energyValue,
  formatAge,
  formatCount,
  formatDistance,
  formatSpan,
  lastOf,
  NO_VALUE,
  ringFraction,
  type HealthSnapshot,
  type RingsDay,
} from "../../health/health-snapshot";
import { formatClockTime } from "../../ui/clock-format";
import type { InputEvent } from "../../ui/gestures";
import type { Layer, LayerContext } from "../../ui/layers";
import { drawSelectionHighlight } from "../../ui/menu";
import { centeredTextY, lineStep } from "../../ui/metrics";
import { clamp } from "../../util/numeric-util";
import { digitHeight, drawHealthIcon, drawHypnogram, drawRight, drawRings, drawValue, INK, numberFont, RING_INKS, type Box } from "./drawing";
import { healthView, isNotice, nextPage, PAGE_ICONS, PAGE_TITLES, staleNote, type Choice, type Notice, type PageId } from "./pages";

/** The rings' share of the window's width. */
const RINGS_SHARE = 0.42;
const TILE_GAP = 4;
const TILE_PAD = 12;
const TILE_RADIUS = 10;
/** The three main rows stand this much taller than the two under them. */
const MAIN_ROW_WEIGHT = 2;
const MAIN_ICON_SIZE = 26;
const SMALL_ICON_SIZE = 18;
const ICON_GAP = 12;
/** A main row's number stands this share of the row, within bounds. */
const NUMBER_SHARE = 0.5;
const NUMBER_MIN = 26;
const NUMBER_MAX = 40;
/** A main row taller than this has room for a small chart. */
const CHART_ROW_MIN_HEIGHT = 86;
const CHART_HEIGHT = 26;
const RING_LINE_DOT = 8;
const RINGS_MIN_SIZE = 100;
const RINGS_TEXT_GAP = 10;
const NOTICE_ICON_SIZE = 48;
const NOTICE_GAP = 12;
const NOTICE_TEXT_SHARE = 0.8;

const MAIN_ROWS = ["heart", "steps", "sleep"] as const;
const SMALL_ROWS = ["vitals", "workouts"] as const;

/** The whole day at a look: rings, heart, steps, sleep, and the way into each. */
export class SummaryLayer implements Layer {
  constructor(
    private readonly source: HealthSource,
    private readonly choice: Choice,
    private readonly open: (ctx: LayerContext) => void,
  ) {}

  get clickOnlyOpens(): boolean {
    return !isNotice(healthView(this.source, Date.now()));
  }

  handleInput(event: InputEvent, ctx: LayerContext): void {
    if (isNotice(healthView(this.source, Date.now()))) {
      if (event.type === "click" && this.source.phase() === "ask") this.source.requestAccess();
      return;
    }
    if (event.type === "scroll-down") this.choice.page = nextPage(this.choice.page, 1);
    else if (event.type === "scroll-up") this.choice.page = nextPage(this.choice.page, -1);
    else if (event.type === "click") this.open(ctx);
  }

  paint(ctx: LayerContext): GrayImage {
    const { width, height, padding } = ctx.stack.getBaseSize();
    const image = new GrayImage(width, height, 0);
    const nowMs = Date.now();
    const view = healthView(this.source, nowMs);
    const box = { x: padding.left, y: padding.top, width: width - padding.left - padding.right, height: height - padding.top - padding.bottom };
    if (isNotice(view)) {
      drawNotice(image, view, box);
      return image;
    }
    const note = staleNote(this.source, view, nowMs);
    if (note) box.height -= drawFooter(image, note, box);

    const focused = ctx.stack.isFocused();
    const tile = (page: PageId, at: Box, draw: (inner: Box) => void) => {
      if (this.choice.page === page) drawSelectionHighlight(image, at.x, at.y, at.width, at.height, focused, TILE_RADIUS);
      draw({ x: at.x + TILE_PAD, y: at.y, width: at.width - 2 * TILE_PAD, height: at.height });
    };
    const ringsWidth = Math.round(box.width * RINGS_SHARE);
    tile("activity", { ...box, width: ringsWidth }, (inner) => drawRingsTile(image, inner, view));

    const x = box.x + ringsWidth + TILE_GAP;
    const rowWidth = box.x + box.width - x;
    const gaps = (MAIN_ROWS.length + SMALL_ROWS.length - 1) * TILE_GAP;
    const unit = (box.height - gaps) / (MAIN_ROWS.length * MAIN_ROW_WEIGHT + SMALL_ROWS.length);
    let y = box.y;
    for (const page of MAIN_ROWS) {
      const rowHeight = Math.floor(unit * MAIN_ROW_WEIGHT);
      tile(page, { x, y, width: rowWidth, height: rowHeight }, (inner) => drawMainRow(image, inner, page, view, nowMs));
      y += rowHeight + TILE_GAP;
    }
    for (const page of SMALL_ROWS) {
      const rowHeight = Math.floor(unit);
      tile(page, { x, y, width: rowWidth, height: rowHeight }, (inner) => drawSmallRow(image, inner, page, view));
      y += rowHeight + TILE_GAP;
    }
    return image;
  }
}

/** The note that the data isn't current, along the bottom; returns the height it takes. */
export function drawFooter(image: GrayImage, note: string, box: Box): number {
  const font = getDefaultSmallFont();
  const text = truncateText(font, note, box.width);
  image.drawText(font, box.x + Math.round((box.width - font.measureText(text)) / 2), box.y + box.height - font.lineHeight, text, INK.label);
  return lineStep(font);
}

export function drawNotice(image: GrayImage, notice: Notice, box: Box): void {
  const title = getDefaultMediumFont();
  const small = getDefaultSmallFont();
  const width = Math.round(box.width * NOTICE_TEXT_SHARE);
  const lines = [
    ...wrapText(title, notice.title, width).map((text) => ({ font: title, text, ink: INK.value })),
    ...(notice.text ? wrapText(small, notice.text, width).map((text) => ({ font: small, text, ink: INK.label })) : []),
  ];
  const height = NOTICE_ICON_SIZE + NOTICE_GAP + lines.reduce((sum, line) => sum + lineStep(line.font), 0);
  let y = box.y + Math.max(0, Math.round((box.height - height) / 2));
  drawHealthIcon(image, "heart", NOTICE_ICON_SIZE, box.x + (box.width - NOTICE_ICON_SIZE) / 2, y, INK.text);
  y += NOTICE_ICON_SIZE + NOTICE_GAP;
  for (const { font, text, ink } of lines) {
    image.drawText(font, box.x + Math.round((box.width - font.measureText(text)) / 2), y, text, ink);
    y += lineStep(font);
  }
}

export function ringFractions(day: RingsDay | null): number[] | null {
  return day && [day.move, day.exercise, day.stand].map(ringFraction);
}

/** Each ring in words: its name, how far, of how much. */
export function ringLines(day: RingsDay | null, view: HealthSnapshot): { name: string; value: string; goal: string; unit: string }[] {
  const move = (value: number) => String(day?.moveInMinutes ? Math.round(value) : energyValue(value, view.units));
  const whole = (value: number) => String(Math.round(value));
  const line = (name: string, ring: RingsDay["move"] | undefined, unit: string, format: (value: number) => string) => ({
    name, unit, value: ring ? format(ring.value) : NO_VALUE, goal: ring && ring.goal > 0 ? format(ring.goal) : "",
  });
  return [
    line("Move", day?.move, day?.moveInMinutes ? "min" : view.units.energy, move),
    line("Exercise", day?.exercise, "min", whole),
    line("Stand", day?.stand, "h", whole),
  ];
}

function drawRingsTile(image: GrayImage, box: Box, view: HealthSnapshot): void {
  const font = getDefaultSmallFont();
  const day = lastOf(view.rings);
  const lines = ringLines(day, view);
  const step = lineStep(font);
  const textHeight = RINGS_TEXT_GAP + lines.length * step;
  const room = box.height - 2 * TILE_PAD;
  const withText = room - textHeight >= RINGS_MIN_SIZE;
  const size = Math.min(box.width, withText ? room - textHeight : room);
  const top = box.y + Math.round((box.height - size - (withText ? textHeight : 0)) / 2);
  drawRings(image, box.x + (box.width - size) / 2, top, size, ringFractions(day));
  if (!withText) return;
  let y = top + size + RINGS_TEXT_GAP;
  lines.forEach((line, index) => {
    drawRingDot(image, box.x, y, index);
    image.drawText(font, box.x + 2 * RING_LINE_DOT, y, line.name, INK.label);
    drawRight(image, font, box.x + box.width, y, line.goal ? `${line.value}/${line.goal}` : line.value, INK.text);
    y += step;
  });
}

/** The mark that ties a line of text to its ring. */
export function drawRingDot(image: GrayImage, x: number, lineTop: number, index: number): void {
  const font = getDefaultSmallFont();
  const y = centeredTextY(font, 0, 0);
  image.fillRoundedRect(x, lineTop - y - (RING_LINE_DOT >> 1), RING_LINE_DOT, RING_LINE_DOT, RING_INKS[index]!, RING_LINE_DOT >> 1);
}

function drawMainRow(image: GrayImage, box: Box, page: (typeof MAIN_ROWS)[number], view: HealthSnapshot, nowMs: number): void {
  const small = getDefaultSmallFont();
  const { value, unit, side } = mainRow(page, view, nowMs);
  const chart = box.height >= CHART_ROW_MIN_HEIGHT;
  const line = chart ? box.height - CHART_HEIGHT - TILE_PAD : box.height;
  drawHealthIcon(image, PAGE_ICONS[page], MAIN_ICON_SIZE, box.x, box.y + (line - MAIN_ICON_SIZE) / 2, INK.text);
  const x = box.x + MAIN_ICON_SIZE + ICON_GAP;
  const font = numberFont(clamp(line * NUMBER_SHARE, NUMBER_MIN, NUMBER_MAX));
  const baseline = Math.round(box.y + (line + digitHeight(font)) / 2);
  const end = drawValue(image, font, x, baseline, value, unit, value === NO_VALUE ? INK.faint : INK.value);
  const right = box.x + box.width;
  if (side && small.measureText(side) + ICON_GAP <= right - end) drawRight(image, small, right, baseline - small.ascent, side, INK.label);
  if (chart) drawMiniChart(image, { x, y: box.y + line, width: right - x, height: CHART_HEIGHT }, page, view);
}

function mainRow(page: (typeof MAIN_ROWS)[number], view: HealthSnapshot, nowMs: number): { value: string; unit: string; side: string } {
  switch (page) {
    case "heart": {
      const { latest } = view.heart;
      return latest
        ? { value: formatCount(latest.value), unit: "bpm", side: formatAge(latest.atMs, nowMs) }
        : { value: NO_VALUE, unit: "bpm", side: "" };
    }
    case "steps": {
      const distance = lastOf(view.steps.distanceM);
      return { value: formatCount(lastOf(view.steps.days)), unit: "steps", side: distance === null ? "" : formatDistance(distance, view.units) };
    }
    case "sleep": {
      const night = lastOf(view.sleep);
      return {
        value: formatSpan(night && night.asleepMs), unit: night ? (night.inBedOnly ? "in bed" : "") : "sleep",
        side: night ? `up ${formatClockTime(new Date(night.endMs))}` : "",
      };
    }
  }
}

function drawMiniChart(image: GrayImage, box: Box, page: (typeof MAIN_ROWS)[number], view: HealthSnapshot): void {
  const height = box.height;
  if (page === "sleep") {
    const night = lastOf(view.sleep);
    if (night?.segments.length) drawHypnogram(image, box, night);
    return;
  }
  // Only the marks: these rows are too small for scales.
  const values = page === "steps" ? view.steps.hours : heartHours(view);
  const known = values.filter((value): value is number => value !== null);
  if (known.length === 0) return;
  const low = page === "steps" ? 0 : Math.min(...known) * HEART_BASE_SHARE;
  const high = Math.max(...known);
  const pitch = box.width / values.length;
  const barWidth = Math.max(2, Math.floor(pitch * MINI_BAR_SHARE));
  values.forEach((value, index) => {
    const x = Math.round(box.x + index * pitch);
    const barHeight = value === null || high <= low ? 0 : Math.round((value - low) / (high - low) * height);
    if (value === null || barHeight === 0) image.fillRect(x, box.y + height - 1, barWidth, 1, INK.track);
    else image.fillRect(x, box.y + height - barHeight, barWidth, barHeight, INK.label);
  });
}

/** The hours' bars start a little under the lowest heart rate, so that it shows too. */
const HEART_BASE_SHARE = 0.8;
const MINI_BAR_SHARE = 0.6;
const HOUR_MS = 3_600_000;

/** Today's average heart rate hour by hour. */
function heartHours(view: HealthSnapshot): (number | null)[] {
  const today = view.dayStarts[view.dayStarts.length - 1]!;
  const hours: number[][] = Array.from({ length: Math.max(24, view.steps.hours.length) }, () => []);
  for (const point of view.heart.today) hours[Math.floor((point.startMs - today) / HOUR_MS)]?.push(point.avg);
  return hours.map((values) => averageOf(values));
}

function drawSmallRow(image: GrayImage, box: Box, page: (typeof SMALL_ROWS)[number], view: HealthSnapshot): void {
  const font = getDefaultSmallFont();
  const y = centeredTextY(font, box.y, box.height);
  drawHealthIcon(image, PAGE_ICONS[page], SMALL_ICON_SIZE, box.x + (MAIN_ICON_SIZE - SMALL_ICON_SIZE) / 2, box.y + (box.height - SMALL_ICON_SIZE) / 2, INK.label);
  const x = box.x + MAIN_ICON_SIZE + ICON_GAP;
  image.drawText(font, x, y, PAGE_TITLES[page], INK.text);
  const right = box.x + box.width;
  const room = right - x - font.measureText(PAGE_TITLES[page]) - ICON_GAP;
  const side = smallRowSide(page, view);
  if (side && font.measureText(side) <= room) drawRight(image, font, right, y, side, INK.label);
}

function smallRowSide(page: (typeof SMALL_ROWS)[number], view: HealthSnapshot): string {
  if (page === "workouts") return view.workouts.length ? `${view.workouts.length} in 7 days` : "";
  const resting = view.vitals.find((vital) => vital.kind === "resting")?.latest;
  return resting ? `Resting ${Math.round(resting.value)}` : "";
}
