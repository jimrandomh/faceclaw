import { getFont } from "../../graphics/bdffont";
import { ICON_SVGS, renderSvgIcon } from "../../graphics/icons";
import { GrayImage, type UiFont } from "../../graphics/image";
import { ensurePreinstalledFonts, installedFontPath } from "../../graphics/installed-fonts";
import { TtfFont } from "../../graphics/ttf-font";
import { getDefaultSmallFont } from "../../graphics/ui-fonts";
import { clamp } from "../../util/numeric-util";
import type { Range, SleepNight, SleepStage } from "../../health/health-snapshot";
import { SLEEP_STAGES } from "../../health/health-snapshot";

export type Box = { x: number; y: number; width: number; height: number };

/** Brightness by role; the display has 16 steps of it. */
export const INK = { value: 255, text: 205, label: 140, faint: 85, track: 40, grid: 28 } as const;

const FULL_VALUE = 255;

// --- Icons ---

/** Lucide icons only this app uses. */
const OWN_ICONS = {
  footprints:
    '<svg viewBox="0 0 24 24" fill="none"><path d="M4 16v-2.38C4 11.5 2.97 10.5 3 8c.03-2.72 1.49-6 4.5-6C9.37 2 10 3.8 10 5.5c0 3.11-2 5.66-2 8.68V16a2 2 0 1 1-4 0Z"/><path d="M20 20v-2.38c0-2.12 1.03-3.12 1-5.62-.03-2.72-1.49-6-4.5-6C14.63 6 14 7.8 14 9.5c0 3.11 2 5.66 2 8.68V20a2 2 0 1 0 4 0Z"/><path d="M16 17h4"/><path d="M4 13h4"/></svg>',
  dumbbell:
    '<svg viewBox="0 0 24 24" fill="none"><path d="M6.5 6.5v11"/><path d="M17.5 6.5v11"/><path d="M3 9.5v5"/><path d="M21 9.5v5"/><path d="M6.5 12h11"/></svg>',
  rings:
    '<svg viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="5"/></svg>',
  heart:
    '<svg viewBox="0 0 24 24" fill="none"><path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"/></svg>',
  moon:
    '<svg viewBox="0 0 24 24" fill="none"><path d="M20.985 12.486a9 9 0 1 1-9.473-9.472c.405-.022.617.46.402.803a6 6 0 0 0 8.268 8.268c.344-.215.825-.004.803.401"/></svg>',
  activity: ICON_SVGS.activity,
} as const;
export type HealthIcon = keyof typeof OWN_ICONS;

/** Drawn images are kept: the glasses cache them by content. */
const icons = new Map<string, GrayImage | null>();

export function drawHealthIcon(image: GrayImage, name: HealthIcon, size: number, x: number, y: number, value: number): void {
  const key = `${name}:${size}:${value}`;
  let icon = icons.get(key);
  if (icon === undefined) {
    icon = renderSvgIcon(`health-${name}`, OWN_ICONS[name], size)?.dimmed(value / FULL_VALUE) ?? null;
    icons.set(key, icon);
  }
  if (icon) image.drawImage(icon, Math.round(x), Math.round(y));
}

// --- Numbers ---

const NUMBER_FONT_FILE = "Roboto-Regular.ttf";
const UNIT_GAP = 5;

/** The font of the big numbers, which no text size setting reaches. */
export function numberFont(sizePx: number): UiFont {
  ensurePreinstalledFonts();
  return TtfFont.load(installedFontPath(NUMBER_FONT_FILE), Math.round(sizePx)) ?? getFont("terminus32");
}

/** How tall a font's digits stand. */
export function digitHeight(font: UiFont): number {
  return font.getGlyph("0".charCodeAt(0))?.bbxHeight ?? font.ascent;
}

/** A number and its unit on one baseline; returns where they end. */
export function drawValue(image: GrayImage, font: UiFont, x: number, baseline: number, value: string, unit: string, ink: number = INK.value): number {
  image.drawText(font, x, baseline - font.ascent, value, ink);
  const end = x + font.measureText(value);
  if (!unit) return end;
  const small = getDefaultSmallFont();
  image.drawText(small, end + UNIT_GAP, baseline - small.ascent, unit, INK.label);
  return end + UNIT_GAP + small.measureText(unit);
}

export function drawRight(image: GrayImage, font: UiFont, right: number, y: number, text: string, value: number): void {
  image.drawText(font, right - font.measureText(text), y, text, value);
}

function drawCentered(image: GrayImage, font: UiFont, center: number, y: number, text: string, value: number, within: Box): void {
  const width = font.measureText(text);
  image.drawText(font, Math.round(clamp(center - width / 2, within.x, within.x + within.width - width)), y, text, value);
}

// --- Rings ---

/** Outermost first: move, exercise, stand. Brightness alone tells them apart, so it steps well down. */
export const RING_INKS = [255, 170, 100] as const;
/** Share of a ring set's radius that one ring, and the gap between two, takes. */
const RING_THICKNESS = 0.2;
const RING_GAP = 0.045;
/** The dark line that sets a ring's head off from its tail once it is past full. */
const LAP_GAP_PX = 2;
const TAU = 2 * Math.PI;

const rings = new Map<string, GrayImage>();
const MAX_KEPT_RINGS = 24;

/** Activity rings, `size` across; a fraction past 1 laps itself. Null draws empty rings. */
export function drawRings(image: GrayImage, x: number, y: number, size: number, fractions: readonly number[] | null): void {
  const shown = RING_INKS.map((_, index) => Math.round(Math.max(0, fractions?.[index] ?? 0) * 100) / 100);
  const key = `${size}:${shown.join(":")}`;
  let drawn = rings.get(key);
  if (!drawn) {
    drawn = renderRings(size, shown);
    if (rings.size >= MAX_KEPT_RINGS) rings.delete(rings.keys().next().value!);
    rings.set(key, drawn);
  }
  image.bitBlt(drawn, Math.round(x), Math.round(y), { transparentZero: true });
}

function renderRings(size: number, fractions: readonly number[]): GrayImage {
  const image = new GrayImage(size, size, 0);
  const outer = size / 2;
  const thickness = outer * RING_THICKNESS;
  const step = thickness + outer * RING_GAP;
  const cap = thickness / 2;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      const dx = px + 0.5 - outer;
      const dy = py + 0.5 - outer;
      const radius = Math.hypot(dx, dy);
      const index = Math.floor((outer - radius) / step);
      const ink = RING_INKS[index];
      if (ink === undefined || radius > outer) continue;
      const middle = outer - index * step - cap;
      const body = coverage(cap - Math.abs(radius - middle));
      if (body === 0) continue;
      const fraction = fractions[index]!;
      // Clockwise from the top, 0 to 1.
      const turn = (Math.atan2(dx, -dy) / TAU + 1) % 1;
      const fromCap = (at: number) => Math.hypot(dx - middle * Math.sin(at * TAU), dy + middle * Math.cos(at * TAU));
      let lit = 0;
      if (fraction > 0) {
        const head = fromCap(fraction % 1);
        lit = Math.max(turn <= Math.min(1, fraction) ? body : 0, Math.min(body, coverage(cap - head)), Math.min(body, coverage(cap - fromCap(0))));
        if (fraction > 1) {
          // Dark just past the head's edge, on the side it is heading for.
          const ahead = (turn - (fraction % 1) + 1) % 1 < 0.5;
          if (ahead) lit = Math.min(lit, coverage(cap - head) + coverage(head - cap - LAP_GAP_PX));
        }
      }
      image.setPixel(px, py, Math.round(INK.track * body * (1 - lit) + ink * lit));
    }
  }
  return image;
}

/** Share of a pixel inside an edge `distance` away. */
function coverage(distance: number): number {
  return clamp(distance + 0.5, 0, 1);
}

// --- Charts ---

const AXIS_GAP = 3;
const DASH = 2;
const DASH_PITCH = 8;
const MAX_BAR_WIDTH = 34;
const BAR_SHARE = 0.62;
const BAR_RADIUS = 3;
const MIN_BAR_HEIGHT = 2;

export type AxisLabel = { at: number; text: string };

function dashedLine(image: GrayImage, x: number, y: number, width: number): void {
  for (let at = 0; at < width; at += DASH_PITCH) image.fillRect(x + at, y, Math.min(DASH, width - at), 1, INK.faint);
}

/** The room a chart's own marks have above its labels. */
export function plotHeight(box: Box): number {
  return box.height - getDefaultSmallFont().lineHeight - AXIS_GAP;
}

function drawAxis(image: GrayImage, box: Box, labels: readonly { x: number; text: string; ink?: number }[]): number {
  const font = getDefaultSmallFont();
  const bottom = box.y + plotHeight(box);
  image.fillRect(box.x, bottom, box.width, 1, INK.track);
  for (const { x, text, ink } of labels) drawCentered(image, font, x, bottom + AXIS_GAP, text, ink ?? INK.label, box);
  return bottom;
}

export type Bar = { value: number | null; label?: string; top?: string; bright?: boolean };

/** Bars from zero, with an optional dashed line at `average`. Null leaves a gap. */
export function drawBars(image: GrayImage, box: Box, bars: readonly Bar[], average: number | null = null): void {
  const font = getDefaultSmallFont();
  const pitch = box.width / bars.length;
  const center = (index: number) => box.x + (index + 0.5) * pitch;
  const bottom = drawAxis(image, box, bars.flatMap((bar, index) => bar.label ? [{ x: center(index), text: bar.label, ink: bar.bright ? INK.text : INK.label }] : []));
  const headroom = bars.some((bar) => bar.top) ? font.lineHeight + AXIS_GAP : 0;
  const height = bottom - box.y - headroom;
  const max = Math.max(...bars.map((bar) => bar.value ?? 0), average ?? 0);
  if (max <= 0) return;
  if (average) dashedLine(image, box.x, Math.round(bottom - average / max * height), box.width);
  const width = Math.max(2, Math.min(MAX_BAR_WIDTH, Math.floor(pitch * BAR_SHARE)));
  bars.forEach((bar, index) => {
    if (!bar.value) return;
    const barHeight = Math.max(MIN_BAR_HEIGHT, Math.round(bar.value / max * height));
    const x = Math.round(center(index) - width / 2);
    const ink = bar.bright ? INK.value : INK.label;
    image.fillRoundedRect(x, bottom - barHeight, width, barHeight, ink, Math.min(BAR_RADIUS, width >> 1, barHeight >> 1));
    // Bars stand on the line: only their tops are round.
    image.fillRect(x, bottom - Math.min(barHeight >> 1, BAR_RADIUS), width, Math.min(barHeight >> 1, BAR_RADIUS), ink);
    if (!bar.top) return;
    // The average's line stops short of a label it would cross.
    const room = font.measureText(bar.top) + 2 * AXIS_GAP;
    image.fillRect(Math.round(center(index) - room / 2), bottom - barHeight - headroom, room, headroom, 0);
    drawCentered(image, font, center(index), bottom - barHeight - headroom, bar.top, bar.bright ? INK.text : INK.label, box);
  });
}

/** What a chart of readings spans: a little beyond its lowest and highest, on round numbers. */
export function readingScale(ranges: readonly Range[], step: number): { low: number; high: number } | null {
  if (ranges.length === 0) return null;
  const low = Math.floor(Math.min(...ranges.map((range) => range.min)) / step) * step;
  const high = Math.ceil(Math.max(...ranges.map((range) => range.max)) / step) * step;
  return { low, high: high > low ? high : low + step };
}

const SCALE_LABEL_GAP = 8;

/** The plot beside its scale's labels: `low` and `high` at the left edge, on faint lines. */
function drawScale(image: GrayImage, box: Box, scale: { low: number; high: number }): Box {
  const font = getDefaultSmallFont();
  const room = Math.max(font.measureText(String(scale.low)), font.measureText(String(scale.high))) + SCALE_LABEL_GAP;
  const height = plotHeight(box);
  const plot = { x: box.x + room, y: box.y, width: box.width - room, height: box.height };
  image.fillRect(plot.x, box.y, plot.width, 1, INK.grid);
  image.drawText(font, box.x, box.y, String(scale.high), INK.label);
  image.drawText(font, box.x, box.y + height - font.lineHeight, String(scale.low), INK.label);
  return plot;
}

export type LinePoint = Range & { from: number; to: number };

/** Readings over a span, 0 to 1 across: the average as a line over its range. A gap longer than `maxGap` breaks it. */
export function drawReadingLine(image: GrayImage, box: Box, points: readonly LinePoint[], scale: { low: number; high: number }, maxGap: number, labels: readonly AxisLabel[]): void {
  const plot = drawScale(image, box, scale);
  const bottom = drawAxis(image, plot, labels.map(({ at, text }) => ({ x: plot.x + at * plot.width, text })));
  const yOf = (value: number) => bottom - 1 - (value - scale.low) / (scale.high - scale.low) * (bottom - 1 - plot.y);
  const xOf = (at: number) => plot.x + clamp(at, 0, 1) * (plot.width - 1);
  for (const point of points) {
    const left = Math.round(xOf(point.from));
    const top = Math.round(yOf(point.max));
    image.fillRect(left, top, Math.max(1, Math.round(xOf(point.to)) - left), Math.max(1, Math.round(yOf(point.min)) - top), INK.track + INK.grid);
  }
  let previous: LinePoint | null = null;
  for (const point of points) {
    const x = xOf((point.from + point.to) / 2);
    const joined = previous && point.from - previous.to <= maxGap;
    thickLine(image, joined ? xOf((previous!.from + previous!.to) / 2) : x, joined ? yOf(previous!.avg) : yOf(point.avg), x, yOf(point.avg), INK.value);
    previous = point;
  }
}

function thickLine(image: GrayImage, x0: number, y0: number, x1: number, y1: number, value: number): void {
  image.drawLine(x0, y0, x1, y1, value);
  image.drawLine(x0, y0 - 1, x1, y1 - 1, value);
}

/** Each day's lowest to highest reading, with its average marked. */
export function drawDayRanges(image: GrayImage, box: Box, days: readonly (Range | null)[], labels: readonly string[], scale: { low: number; high: number }): void {
  const plot = drawScale(image, box, scale);
  const pitch = plot.width / days.length;
  const center = (index: number) => plot.x + (index + 0.5) * pitch;
  const last = days.length - 1;
  const bottom = drawAxis(image, plot, labels.map((text, index) => ({ x: center(index), text, ink: index === last ? INK.text : INK.label })));
  const yOf = (value: number) => Math.round(bottom - 1 - (value - scale.low) / (scale.high - scale.low) * (bottom - 1 - plot.y));
  const width = Math.min(MAX_BAR_WIDTH >> 1, Math.floor(pitch * BAR_SHARE));
  days.forEach((day, index) => {
    if (!day) return;
    const x = Math.round(center(index) - width / 2);
    const top = yOf(day.max);
    image.fillRoundedRect(x, top, width, Math.max(width, yOf(day.min) - top), index === last ? INK.label : INK.faint, width >> 1);
    image.fillRect(x, yOf(day.avg) - 1, width, 3, INK.value);
  });
}

const SPARK_DOT = 4;

/** A bare week of values: a line through the days that have one, ending in a dot. */
export function drawSparkline(image: GrayImage, box: Box, days: readonly (number | null)[]): void {
  const known = days.flatMap((value, index) => value === null ? [] : [{ value, index }]);
  if (known.length === 0) return;
  const low = Math.min(...known.map(({ value }) => value));
  const high = Math.max(...known.map(({ value }) => value));
  const inset = SPARK_DOT / 2;
  const xOf = (index: number) => box.x + inset + index / (days.length - 1) * (box.width - SPARK_DOT);
  const yOf = (value: number) => box.y + inset + (high > low ? (high - value) / (high - low) : 0.5) * (box.height - SPARK_DOT);
  known.forEach(({ value, index }, at) => {
    const before = known[at - 1];
    if (before) thickLine(image, xOf(before.index), yOf(before.value), xOf(index), yOf(value), INK.label);
  });
  const end = known[known.length - 1]!;
  image.fillRoundedRect(Math.round(xOf(end.index) - inset), Math.round(yOf(end.value) - inset), SPARK_DOT, SPARK_DOT, INK.value, 1);
}

// --- Sleep ---

const STAGE_INKS: Readonly<Record<SleepStage, number>> = { awake: 90, rem: 170, core: 125, deep: 255 };
const MIN_SEGMENT_WIDTH = 2;
/** Share of a stage's lane its blocks fill. */
const LANE_FILL = 0.7;

/** The night as blocks in four lanes, lightest sleep at the top, joined where the stage changes. */
export function drawHypnogram(image: GrayImage, box: Box, night: SleepNight): void {
  const startMs = Math.min(night.startMs, night.segments[0]?.startMs ?? night.startMs);
  const endMs = Math.max(night.endMs, ...night.segments.map((segment) => segment.endMs));
  if (endMs <= startMs) return;
  const lane = box.height / SLEEP_STAGES.length;
  const blockHeight = Math.max(MIN_SEGMENT_WIDTH, Math.round(lane * LANE_FILL));
  const xOf = (ms: number) => Math.round(box.x + (ms - startMs) / (endMs - startMs) * box.width);
  const topOf = (stage: SleepStage) => Math.round(box.y + SLEEP_STAGES.indexOf(stage) * lane + (lane - blockHeight) / 2);
  night.segments.forEach((segment, index) => {
    const next = night.segments[index + 1];
    if (!next || next.stage === segment.stage || next.startMs - segment.endMs > 0) return;
    const [upper, lower] = [topOf(segment.stage), topOf(next.stage)].sort((a, b) => a - b) as [number, number];
    image.fillRect(xOf(segment.endMs), upper + blockHeight, 1, lower - upper - blockHeight, INK.faint);
  });
  for (const { stage, startMs: from, endMs: to } of night.segments) {
    const x = Math.min(xOf(from), box.x + box.width - MIN_SEGMENT_WIDTH);
    image.fillRoundedRect(x, topOf(stage), Math.max(MIN_SEGMENT_WIDTH, xOf(to) - x), blockHeight, STAGE_INKS[stage], 2);
  }
}
