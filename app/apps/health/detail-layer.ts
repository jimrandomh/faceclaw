import { GrayImage, type UiFont } from "../../graphics/image";
import { truncateText } from "../../graphics/textwrap";
import { getDefaultMediumFont, getDefaultSmallFont } from "../../graphics/ui-fonts";
import type { HealthSource } from "../../health/health-source";
import {
  averageOf,
  energyValue,
  formatAge,
  formatCount,
  formatDistance,
  formatSpan,
  hourStarts,
  lastOf,
  NO_VALUE,
  SLEEP_STAGES,
  stageDuration,
  temperatureValue,
  weekday,
  type HealthSnapshot,
  type HealthUnits,
  type Range,
  type SleepNight,
  type SleepStage,
  type Vital,
} from "../../health/health-snapshot";
import { nextBucketStart } from "../../health/health-derive";
import { formatClockTime } from "../../ui/clock-format";
import type { InputEvent } from "../../ui/gestures";
import type { Layer, LayerContext } from "../../ui/layers";
import { drawSelectionHighlight } from "../../ui/menu";
import { centeredTextY, lineStep, listRowHeight } from "../../ui/metrics";
import { clamp } from "../../util/numeric-util";
import {
  digitHeight,
  drawBars,
  drawDayRanges,
  drawHealthIcon,
  drawHypnogram,
  drawReadingLine,
  drawRight,
  drawRings,
  drawSparkline,
  drawValue,
  INK,
  numberFont,
  readingScale,
  type AxisLabel,
  type Box,
} from "./drawing";
import { healthView, isNotice, nextPage, PAGE_ICONS, PAGE_TITLES, PAGES, staleNote, VITAL_NAMES, type Choice, type PageId } from "./pages";
import { drawFooter, drawNotice, drawRingDot, ringFractions, ringLines } from "./summary-layer";

/** Pages a click switches between today and the week. */
const RANGED: Partial<Record<PageId, string>> = { heart: "Today", steps: "Today", sleep: "Last night" };
const WEEK_LABEL = "7 days";

const HEADER_ICON_SIZE = 20;
const HEADER_GAP = 8;
const SECTION_GAP = 10;
const TOGGLE_PAD = 10;
const TOGGLE_RADIUS = 8;
/** The column of dots at the right edge: which page this is, of how many. */
const DOTS_WIDTH = 18;
const DOT_SIZE = 4;
const DOT_PITCH = 14;
/** The big number's share of the page's height, within bounds. */
const HERO_SHARE = 0.15;
const HERO_MIN = 32;
const HERO_MAX = 52;
/** Lines beside the number; their room is always kept, so that pages line up. */
const HERO_SIDE_LINES = 2;

const HOURS_PER_LABEL = 6;
const HOURS_PER_DAY = 24;
const HOUR_MS = 3_600_000;
const HEART_SCALE_STEP = 20;
/** A line runs on over a gap up to this long; the watch measures every few minutes at rest. */
const HEART_LINE_MAX_GAP_MS = 45 * 60_000;
const THOUSAND = 1_000;

const RINGS_SHARE = 0.55;
const RINGS_TEXT_GAP = 24;
const WEEK_RING_SHARE = 0.82;
const TODAY_VALUE_SHARE = 0.5;

const STAGE_NAMES: Readonly<Record<SleepStage, string>> = { awake: "Awake", rem: "REM", core: "Core", deep: "Deep" };
const COLUMN_GAP = 10;
const SPARK_SHARE = 0.26;
const SPARK_HEIGHT_SHARE = 0.55;
const MAX_ROW_HEIGHT = 64;

/** One subject's page. Scrolling goes on to the next one, a click between today and the week. */
export class DetailLayer implements Layer {
  private week = false;
  /** Which screenful of workouts shows; past the last it starts over. */
  private workoutScreen = 0;

  constructor(private readonly source: HealthSource, private readonly choice: Choice) {}

  handleInput(event: InputEvent, ctx: LayerContext): void {
    switch (event.type) {
      case "double-click":
        ctx.stack.pop();
        return;
      case "scroll-down":
        this.choice.page = nextPage(this.choice.page, 1);
        return;
      case "scroll-up":
        this.choice.page = nextPage(this.choice.page, -1);
        return;
      case "click":
        if (RANGED[this.choice.page]) this.week = !this.week;
        else if (this.choice.page === "workouts") this.workoutScreen++;
        return;
      default:
        return;
    }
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
    drawDots(image, box, PAGES.indexOf(this.choice.page));
    box.width -= DOTS_WIDTH;
    const header = this.drawHeader(image, box, ctx.stack.isFocused());
    const body = { ...box, y: box.y + header, height: box.height - header };
    this.drawPage(image, body, view, nowMs);
    return image;
  }

  private drawHeader(image: GrayImage, box: Box, focused: boolean): number {
    const { page } = this.choice;
    const font = getDefaultSmallFont();
    const height = listRowHeight(font);
    const y = centeredTextY(font, box.y, height);
    drawHealthIcon(image, PAGE_ICONS[page], HEADER_ICON_SIZE, box.x, box.y + (height - HEADER_ICON_SIZE) / 2, INK.text);
    image.drawText(font, box.x + HEADER_ICON_SIZE + HEADER_GAP, y, PAGE_TITLES[page], INK.text);
    const today = RANGED[page];
    let right = box.x + box.width;
    if (today) {
      for (const [label, chosen] of [[WEEK_LABEL, this.week], [today, !this.week]] as const) {
        const width = font.measureText(label) + 2 * TOGGLE_PAD;
        if (chosen) drawSelectionHighlight(image, right - width, box.y, width, height, focused, TOGGLE_RADIUS);
        image.drawText(font, right - width + TOGGLE_PAD, y, label, chosen ? INK.value : INK.label);
        right -= width;
      }
    } else if (page !== "activity") {
      drawRight(image, font, right, y, WEEK_LABEL, INK.label);
    }
    return height + SECTION_GAP;
  }

  private drawPage(image: GrayImage, box: Box, view: HealthSnapshot, nowMs: number): void {
    switch (this.choice.page) {
      case "activity": return drawActivity(image, box, view);
      case "heart": return this.week ? drawHeartWeek(image, box, view) : drawHeartToday(image, box, view, nowMs);
      case "steps": return this.week ? drawStepsWeek(image, box, view) : drawStepsToday(image, box, view);
      case "sleep": return this.week ? drawSleepWeek(image, box, view) : drawLastNight(image, box, view);
      case "vitals": return drawVitals(image, box, view, nowMs);
      case "workouts": return drawWorkouts(image, box, view, this.workoutScreen);
    }
  }
}

function drawDots(image: GrayImage, box: Box, current: number): void {
  const x = box.x + box.width - DOT_SIZE;
  const top = box.y + Math.round((box.height - (PAGES.length - 1) * DOT_PITCH - DOT_SIZE) / 2);
  PAGES.forEach((_, index) => {
    image.fillRoundedRect(x, top + index * DOT_PITCH, DOT_SIZE, DOT_SIZE, index === current ? INK.value : INK.faint, 1);
  });
}

/** The page's one big number, with what goes with it at the right; returns the box left under it. */
function drawHero(image: GrayImage, box: Box, value: string, unit: string, sides: readonly string[]): Box {
  const small = getDefaultSmallFont();
  const font = numberFont(clamp(box.height * HERO_SHARE, HERO_MIN, HERO_MAX));
  const height = Math.max(digitHeight(font), HERO_SIDE_LINES * lineStep(small));
  const baseline = box.y + Math.round((height + digitHeight(font)) / 2);
  const end = drawValue(image, font, box.x, baseline, value, unit, value === NO_VALUE ? INK.faint : INK.value);
  // The last line shares the number's baseline.
  sides.forEach((side, index) => {
    const text = truncateText(small, side, box.x + box.width - end - COLUMN_GAP);
    drawRight(image, small, box.x + box.width, baseline - small.ascent - (sides.length - 1 - index) * lineStep(small), text, INK.label);
  });
  const used = height + 2 * SECTION_GAP;
  return { ...box, y: box.y + used, height: box.height - used };
}

/** Where a chart would be, when there is nothing to draw in it. Of today, nothing is known before today's first read. */
function drawNothing(image: GrayImage, box: Box, nothing: string, today?: HealthSnapshot): void {
  const font = getDefaultSmallFont();
  const text = today && today.readAtMs < lastOf(today.dayStarts)! ? "Not updated yet today" : nothing;
  image.drawText(font, box.x + Math.round((box.width - font.measureText(text)) / 2), centeredTextY(font, box.y, box.height), text, INK.label);
}

/** The hours along the bottom of a day, every sixth. */
function hourLabels(view: HealthSnapshot): AxisLabel[] {
  const start = lastOf(view.dayStarts)!;
  const length = nextBucketStart(start, "day") - start;
  const labels: AxisLabel[] = [];
  for (let hour = 0; hour <= HOURS_PER_DAY; hour += HOURS_PER_LABEL) {
    const at = new Date(start);
    at.setHours(hour);
    labels.push({ at: (at.getTime() - start) / length, text: hourName(at) });
  }
  return labels;
}

/** "18", or "6 PM" */
function hourName(at: Date): string {
  return formatClockTime(at).replace(":00", "");
}

const dayLabels = (view: HealthSnapshot) => view.dayStarts.map(weekday);
const isToday = (view: HealthSnapshot, index: number) => index === view.dayStarts.length - 1;

function drawActivity(image: GrayImage, box: Box, view: HealthSnapshot): void {
  const small = getDefaultSmallFont();
  const day = lastOf(view.rings);
  const lines = ringLines(day, view);
  const size = Math.round(Math.min(box.height * RINGS_SHARE, box.width / 2));
  drawRings(image, box.x, box.y, size, ringFractions(day));

  const x = box.x + size + RINGS_TEXT_GAP;
  const right = box.x + box.width;
  const pitch = size / lines.length;
  const font = numberFont(clamp(pitch * TODAY_VALUE_SHARE, HERO_MIN / 2, HERO_MIN));
  lines.forEach((line, index) => {
    const baseline = Math.round(box.y + index * pitch + (pitch + digitHeight(font)) / 2);
    const top = baseline - small.ascent;
    drawRingDot(image, x, top, index);
    image.drawText(small, x + RINGS_TEXT_GAP - COLUMN_GAP, top, line.name, INK.label);
    const goal = `${line.goal ? `/ ${line.goal} ` : ""}${line.unit}`;
    const goalX = right - small.measureText(goal);
    image.drawText(small, goalX, top, goal, INK.label);
    image.drawText(font, goalX - COLUMN_GAP / 2 - font.measureText(line.value), baseline - font.ascent, line.value, day ? INK.value : INK.faint);
  });

  const week = { ...box, y: box.y + size + SECTION_GAP, height: box.height - size - SECTION_GAP };
  const labelHeight = lineStep(small);
  const dayPitch = week.width / view.rings.length;
  const daySize = Math.round(Math.min(dayPitch * WEEK_RING_SHARE, week.height - labelHeight));
  const top = week.y + Math.round((week.height - daySize - labelHeight) / 2);
  view.rings.forEach((rings, index) => {
    const center = week.x + (index + 0.5) * dayPitch;
    drawRings(image, center - daySize / 2, top, daySize, ringFractions(rings));
    const label = weekday(view.dayStarts[index]!);
    image.drawText(small, Math.round(center - small.measureText(label) / 2), top + daySize + 2, label, isToday(view, index) ? INK.text : INK.label);
  });
}

function rangeText(ranges: readonly Range[]): string {
  if (ranges.length === 0) return "";
  return `${Math.round(Math.min(...ranges.map((range) => range.min)))}-${Math.round(Math.max(...ranges.map((range) => range.max)))} bpm`;
}

function drawHeartToday(image: GrayImage, box: Box, view: HealthSnapshot, nowMs: number): void {
  const { latest, today } = view.heart;
  const chart = drawHero(image, box, latest ? formatCount(latest.value) : NO_VALUE, "bpm",
    [latest ? formatAge(latest.atMs, nowMs) : "", rangeText(today)].filter(Boolean));
  const scale = readingScale(today, HEART_SCALE_STEP);
  if (!scale) return drawNothing(image, chart, "No heart rate today", view);
  const start = lastOf(view.dayStarts)!;
  const length = nextBucketStart(start, "day") - start;
  const points = today.map((point) => ({ ...point, from: (point.startMs - start) / length, to: (point.endMs - start) / length }));
  drawReadingLine(image, chart, points, scale, HEART_LINE_MAX_GAP_MS / length, hourLabels(view));
}

function drawHeartWeek(image: GrayImage, box: Box, view: HealthSnapshot): void {
  const known = view.heart.days.filter((day): day is Range => day !== null);
  const average = averageOf(view.heart.days.map((day) => day && day.avg));
  const resting = averageOf(view.vitals.find((vital) => vital.kind === "resting")?.days ?? []);
  const chart = drawHero(image, box, formatCount(average), "bpm average", [rangeText(known), resting === null ? "" : `Resting ${Math.round(resting)}`].filter(Boolean));
  const scale = readingScale(known, HEART_SCALE_STEP);
  if (!scale) return drawNothing(image, chart, "No heart rate this week");
  drawDayRanges(image, chart, view.heart.days, dayLabels(view), scale);
}

function drawStepsToday(image: GrayImage, box: Box, view: HealthSnapshot): void {
  const { hours, days, distanceM, flights } = view.steps;
  const floors = lastOf(flights);
  const distance = lastOf(distanceM);
  const chart = drawHero(image, box, formatCount(lastOf(days)), "steps", [
    distance === null ? "" : formatDistance(distance, view.units),
    floors === null ? "" : `${Math.round(floors)} ${Math.round(floors) === 1 ? "floor" : "floors"}`,
  ].filter(Boolean));
  if (!hours.some((hour) => hour)) return drawNothing(image, chart, "No steps yet today", view);
  const starts = hourStarts(lastOf(view.dayStarts)!).map((start) => new Date(start));
  drawBars(image, chart, hours.map((value, index) => ({
    value, bright: true, label: starts[index]!.getHours() % HOURS_PER_LABEL === 0 ? hourName(starts[index]!) : undefined,
  })));
}

function drawStepsWeek(image: GrayImage, box: Box, view: HealthSnapshot): void {
  const { days, distanceM } = view.steps;
  // Today isn't over; a day so far would drag the average down.
  const average = averageOf(days.slice(0, -1));
  const distance = averageOf(distanceM.slice(0, -1));
  const chart = drawHero(image, box, formatCount(average), "a day", distance === null ? [] : [formatDistance(distance, view.units)]);
  if (!days.some((day) => day)) return drawNothing(image, chart, "No steps this week");
  const short = (steps: number) => steps < THOUSAND ? String(Math.round(steps)) : `${(steps / THOUSAND).toFixed(1)}k`;
  drawBars(image, chart, days.map((value, index) => ({
    value, label: weekday(view.dayStarts[index]!), top: value === null ? undefined : short(value), bright: isToday(view, index),
  })), average);
}

const nightTimes = (night: SleepNight) => `${formatClockTime(new Date(night.startMs))} - ${formatClockTime(new Date(night.endMs))}`;

function drawLastNight(image: GrayImage, box: Box, view: HealthSnapshot): void {
  const night = lastOf(view.sleep);
  const chart = drawHero(image, box, formatSpan(night && night.asleepMs), night?.inBedOnly ? "in bed" : "asleep", night ? [nightTimes(night)] : []);
  if (!night) return drawNothing(image, chart, "No sleep recorded last night", view);
  if (!night.segments.length) return drawNothing(image, chart, "No sleep stages recorded");
  const font = getDefaultSmallFont();
  const names = Math.max(...SLEEP_STAGES.map((stage) => font.measureText(STAGE_NAMES[stage]))) + COLUMN_GAP;
  const spans = SLEEP_STAGES.map((stage) => formatSpan(stageDuration(night, stage)));
  const totals = Math.max(...spans.map((span) => font.measureText(span))) + COLUMN_GAP;
  const lane = chart.height / SLEEP_STAGES.length;
  SLEEP_STAGES.forEach((stage, index) => {
    const y = Math.round(centeredTextY(font, chart.y + index * lane, lane));
    image.drawText(font, chart.x, y, STAGE_NAMES[stage], INK.label);
    drawRight(image, font, chart.x + chart.width, y, spans[index]!, INK.text);
    if (index) image.fillRect(chart.x + names, Math.round(chart.y + index * lane), chart.width - names - totals, 1, INK.grid);
  });
  drawHypnogram(image, { ...chart, x: chart.x + names, width: chart.width - names - totals }, night);
}

function drawSleepWeek(image: GrayImage, box: Box, view: HealthSnapshot): void {
  const days = view.sleep.map((night) => night && night.asleepMs);
  const average = averageOf(days);
  const chart = drawHero(image, box, formatSpan(average), "a night", []);
  if (average === null) return drawNothing(image, chart, "No sleep recorded this week");
  const hours = (ms: number) => `${(ms / HOUR_MS).toFixed(1)}h`;
  drawBars(image, chart, days.map((value, index) => ({
    value, label: weekday(view.dayStarts[index]!), top: value === null ? undefined : hours(value), bright: isToday(view, index),
  })), average);
}

function vitalText(vital: Vital, value: number, units: HealthUnits): { value: string; unit: string } {
  switch (vital.kind) {
    case "resting": return { value: String(Math.round(value)), unit: "bpm" };
    case "hrv": return { value: String(Math.round(value)), unit: "ms" };
    case "oxygen": return { value: String(Math.round(value)), unit: "%" };
    case "breathing": return { value: value.toFixed(1), unit: "/min" };
    case "wristTemperature": return { value: temperatureValue(value, units).toFixed(1), unit: units.temperature };
  }
}

/** Rows share the page's height, up to a comfortable one. */
function rowHeight(box: Box, rows: number, font: UiFont): number {
  return clamp(Math.floor(box.height / rows), listRowHeight(font), MAX_ROW_HEIGHT);
}

function drawVitals(image: GrayImage, box: Box, view: HealthSnapshot, nowMs: number): void {
  const small = getDefaultSmallFont();
  const medium = getDefaultMediumFont();
  const vitals = view.vitals.filter((vital) => vital.latest);
  if (!vitals.length) return drawNothing(image, box, "Nothing recorded this week");
  const height = rowHeight(box, vitals.length, small);
  const twoLines = height >= 2 * lineStep(small);
  const sparkWidth = Math.round(box.width * SPARK_SHARE);
  const right = box.x + box.width - sparkWidth - RINGS_TEXT_GAP;
  vitals.forEach((vital, index) => {
    const y = box.y + index * height;
    if (index) image.fillRect(box.x, y, box.width, 1, INK.grid);
    const latest = vital.latest!;
    const age = formatAge(latest.atMs, nowMs);
    if (twoLines) {
      const top = y + Math.round((height - 2 * lineStep(small)) / 2);
      image.drawText(small, box.x, top, VITAL_NAMES[vital.kind], INK.text);
      image.drawText(small, box.x, top + lineStep(small), age, INK.label);
    } else {
      image.drawText(small, box.x, centeredTextY(small, y, height), VITAL_NAMES[vital.kind], INK.text);
    }
    const { value, unit } = vitalText(vital, latest.value, view.units);
    const baseline = centeredTextY(medium, y, height) + medium.ascent;
    const unitWidth = small.measureText("/min");
    image.drawText(small, right - unitWidth, baseline - small.ascent, unit, INK.label);
    drawRight(image, medium, right - unitWidth - COLUMN_GAP / 2, baseline - medium.ascent, value, INK.value);
    const sparkHeight = Math.round(height * SPARK_HEIGHT_SHARE);
    drawSparkline(image, { x: box.x + box.width - sparkWidth, y: y + ((height - sparkHeight) >> 1), width: sparkWidth, height: sparkHeight }, vital.days);
  });
}

function drawWorkouts(image: GrayImage, box: Box, view: HealthSnapshot, screen: number): void {
  const small = getDefaultSmallFont();
  const { workouts, units } = view;
  if (!workouts.length) return drawNothing(image, box, "No workouts this week");
  const twoLineHeight = 2 * lineStep(small) + SECTION_GAP;
  // More than fit are gone through by the screenful, with a line to say so.
  const allFit = workouts.length * twoLineHeight <= box.height;
  const fits = Math.max(1, Math.floor((box.height - (allFit ? 0 : lineStep(small))) / twoLineHeight));
  const first = screen % Math.ceil(workouts.length / fits) * fits;
  const shown = workouts.slice(first, first + fits);
  shown.forEach((workout, index) => {
    const y = box.y + index * twoLineHeight;
    if (index) image.fillRect(box.x, y, box.width, 1, INK.grid);
    const top = y + SECTION_GAP / 2;
    const start = new Date(workout.startMs);
    image.drawText(small, box.x, top, workout.name, INK.value);
    drawRight(image, small, box.x + box.width, top, formatSpan(workout.durationMs), INK.value);
    image.drawText(small, box.x, top + lineStep(small), `${weekday(workout.startMs)} ${formatClockTime(start)}`, INK.label);
    const facts = [
      workout.distanceM ? formatDistance(workout.distanceM, units) : "",
      workout.energyKcal ? `${energyValue(workout.energyKcal, units)} ${units.energy}` : "",
    ].filter(Boolean).join(" · ");
    drawRight(image, small, box.x + box.width, top + lineStep(small), facts, INK.label);
  });
  const more = workouts.length - first - shown.length;
  if (more) image.drawText(small, box.x, box.y + shown.length * twoLineHeight, `Tap for ${more} more`, INK.label);
}
