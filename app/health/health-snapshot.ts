import { formatClockTime } from "../ui/clock-format";
import { startOfLocalDay } from "./health-types";
import { nextBucketStart } from "./health-derive";

/**
 * What the Health app shows on an iPhone, made from an Apple Health read
 * (apple-health.ts). Anything not recorded is null, never zero.
 */

/** Today and the six days before it. */
export const HEALTH_DAYS = 7;

const SECOND_MS = 1_000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MINUTES = 60;
const METERS_PER_KM = 1_000;
const METERS_PER_MILE = 1_609.344;
const KJ_PER_KCAL = 4.184;
const FAHRENHEIT_PER_CELSIUS = 1.8;
const FAHRENHEIT_AT_ZERO_CELSIUS = 32;
/** A reading this fresh is "now". */
const NOW_MS = MINUTE_MS;
const THOUSANDS = /\B(?=(\d{3})+(?!\d))/g;

export type Reading = { value: number; atMs: number };
export type Range = { min: number; max: number; avg: number };
export type RangePoint = Range & { startMs: number; endMs: number };

/** A ring's progress; a goal of 0 is no goal. */
export type Ring = { value: number; goal: number };
export type RingsDay = {
  move: Ring;
  /** Move counts minutes for wearers whose watch is set so (children), else kilocalories. */
  moveInMinutes: boolean;
  exercise: Ring;
  stand: Ring;
};

export type SleepStage = "awake" | "rem" | "core" | "deep";
/** Lightest first, as a hypnogram draws them from the top. */
export const SLEEP_STAGES: readonly SleepStage[] = ["awake", "rem", "core", "deep"];
export type SleepSegment = { startMs: number; endMs: number; stage: SleepStage };
export type SleepNight = {
  startMs: number;
  endMs: number;
  asleepMs: number;
  /** Only the time in bed is known; asleepMs is that. */
  inBedOnly: boolean;
  /** In time order; empty when whatever recorded the night doesn't tell stages apart. */
  segments: SleepSegment[];
};

export type VitalKind = "resting" | "hrv" | "oxygen" | "breathing" | "wristTemperature";
export type Vital = { kind: VitalKind; latest: Reading | null; days: (number | null)[] };

export type Workout = {
  startMs: number;
  durationMs: number;
  name: string;
  energyKcal: number | null;
  distanceM: number | null;
};

export type HealthUnits = { distance: "km" | "mi"; energy: "kcal" | "kJ"; temperature: "°C" | "°F" };
export const DEFAULT_HEALTH_UNITS: HealthUnits = { distance: "km", energy: "kcal", temperature: "°C" };

/** Every `days` list has HEALTH_DAYS entries, today last; each matches the day in `dayStarts`. */
export type HealthSnapshot = {
  readAtMs: number;
  units: HealthUnits;
  dayStarts: number[];
  rings: (RingsDay | null)[];
  heart: { latest: Reading | null; today: RangePoint[]; days: (Range | null)[] };
  /** `hours` has an entry per hour of today, null for those still to come. */
  steps: { hours: (number | null)[]; days: (number | null)[]; distanceM: (number | null)[]; flights: (number | null)[] };
  sleep: (SleepNight | null)[];
  vitals: Vital[];
  workouts: Workout[];
};

/** The local midnights of the days a snapshot covers, today's last. A day may be 23 or 25 hours. */
export function healthDayStarts(nowMs: number): number[] {
  const today = new Date(startOfLocalDay(nowMs));
  return Array.from({ length: HEALTH_DAYS }, (_, index) =>
    new Date(today.getFullYear(), today.getMonth(), today.getDate() - (HEALTH_DAYS - 1 - index)).getTime());
}

/** The hours of a day by when they start: 24, or 23 or 25 when the clocks change. */
export function hourStarts(dayStartMs: number): number[] {
  const end = nextBucketStart(dayStartMs, "day");
  const hours: number[] = [];
  // A step in elapsed time meets each hour once, also the one the clocks repeat.
  for (let at = dayStartMs; at < end; at += HOUR_MINUTES * MINUTE_MS) hours.push(at);
  return hours;
}

/** Today's hourly counts: 0 for an hour gone by without any, null for one to come. */
export function hourlyCounts(counts: ReadonlyMap<number, number>, dayStartMs: number, nowMs: number): (number | null)[] {
  return hourStarts(dayStartMs).map((start) => start > nowMs ? null : counts.get(start) ?? 0);
}

/** Whether there is anything at all to show. */
export function isEmptySnapshot(snapshot: HealthSnapshot): boolean {
  const { rings, heart, steps, sleep, vitals, workouts } = snapshot;
  const none = (days: readonly unknown[]) => days.every((day) => day === null);
  // Goals alone (rings with nothing in them) are not data: they come with a watch never worn.
  const ringsEmpty = rings.every((day) => !day || day.move.value + day.exercise.value + day.stand.value === 0);
  return ringsEmpty && !heart.latest && none(heart.days) && none(steps.days) && none(sleep)
    && vitals.every((vital) => !vital.latest && none(vital.days)) && workouts.length === 0;
}

export function lastOf<T>(days: readonly (T | null)[]): T | null {
  return days[days.length - 1] ?? null;
}

/** The mean of the days that have a value, or null. */
export function averageOf(days: readonly (number | null)[]): number | null {
  const known = days.filter((day): day is number => day !== null);
  return known.length ? known.reduce((sum, day) => sum + day, 0) / known.length : null;
}

export function ringFraction(ring: Ring): number {
  return ring.goal > 0 ? ring.value / ring.goal : 0;
}

export function stageDuration(night: SleepNight, stage: SleepStage): number {
  return night.segments.reduce((sum, segment) => segment.stage === stage ? sum + segment.endMs - segment.startMs : sum, 0);
}

// --- Wording ---

export const NO_VALUE = "--";

/** "6,420" */
export function formatCount(value: number | null): string {
  return value === null ? NO_VALUE : String(Math.round(value)).replace(THOUSANDS, ",");
}

/** "7h 12m" */
export function formatSpan(ms: number | null): string {
  if (ms === null) return NO_VALUE;
  const minutes = Math.round(ms / MINUTE_MS);
  const hours = Math.floor(minutes / HOUR_MINUTES);
  return hours > 0 ? `${hours}h ${minutes % HOUR_MINUTES}m` : `${minutes}m`;
}

/** "4.6 km" */
export function formatDistance(meters: number | null, units: HealthUnits): string {
  if (meters === null) return NO_VALUE;
  return `${(meters / (units.distance === "mi" ? METERS_PER_MILE : METERS_PER_KM)).toFixed(1)} ${units.distance}`;
}

export function energyValue(kcal: number, units: HealthUnits): number {
  return Math.round(units.energy === "kJ" ? kcal * KJ_PER_KCAL : kcal);
}

export function temperatureValue(celsius: number, units: HealthUnits): number {
  return units.temperature === "°F" ? celsius * FAHRENHEIT_PER_CELSIUS + FAHRENHEIT_AT_ZERO_CELSIUS : celsius;
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

export function weekday(ms: number): string {
  return WEEKDAYS[new Date(ms).getDay()]!;
}

/** How long ago, truthfully: "now", "3 min ago", "2 h ago", "yesterday", "Tue". */
export function formatAge(atMs: number, nowMs: number): string {
  const age = nowMs - atMs;
  if (age < NOW_MS) return "now";
  const minutes = Math.floor(age / MINUTE_MS);
  if (minutes < HOUR_MINUTES) return `${minutes} min ago`;
  const today = startOfLocalDay(nowMs);
  if (atMs >= today) return `${Math.floor(minutes / HOUR_MINUTES)} h ago`;
  if (atMs >= startOfLocalDay(today - 1)) return "yesterday";
  return weekday(atMs);
}

/** Data older than this says so. */
const STALE_MS = 5 * 60_000;

/** When the data is from, once that is a while ago; "" while it is current. */
export function readingTime(snapshot: HealthSnapshot, nowMs: number): string {
  if (nowMs - snapshot.readAtMs < STALE_MS) return "";
  const time = formatClockTime(new Date(snapshot.readAtMs));
  return snapshot.readAtMs >= startOfLocalDay(nowMs) ? time : `${formatAge(snapshot.readAtMs, nowMs)} ${time}`;
}
