import { nextBucketStart } from "./health-derive";
import {
  DEFAULT_HEALTH_UNITS,
  healthDayStarts,
  hourlyCounts,
  type HealthSnapshot,
  type HealthUnits,
  type Range,
  type Reading,
  type SleepNight,
  type SleepSegment,
  type SleepStage,
  type VitalKind,
  type Workout,
} from "./health-snapshot";

/**
 * One read of Apple Health, as FaceclawHealth.m's readDays writes it (keep
 * the two in sync). Days are "2026-12-27", the wearer's calendar day when it
 * was read. A kind with nothing recorded, or that the wearer keeps private
 * (Health doesn't tell which), is absent or empty.
 */
export type AppleHealthRead = {
  readAtMs: number;
  /** HKUnit names. */
  units?: { distance?: string; energy?: string; temperature?: string };
  /** Day, then value and goal of move, exercise and stand, then whether move counts minutes. */
  rings?: [string, number, number, number, number, number, number, boolean | number][];
  daily?: {
    steps?: DayValue[];
    /** Meters. */
    distance?: DayValue[];
    flights?: DayValue[];
    heart?: DayRange[];
  } & { [kind in VitalKind]?: DayRange[] };
  latest?: { [kind in VitalKind | "heart"]?: [atMs: number, value: number] };
  stepHours?: [startMs: number, steps: number][];
  heartToday?: [startMs: number, min: number, max: number, avg: number][];
  /** Any order; `source` tells apart the devices and apps that recorded them. */
  sleep?: [startMs: number, endMs: number, value: number, source: number][];
  /** Newest first. */
  workouts?: [startMs: number, durationMs: number, activity: number, kcal: number | null, meters: number | null][];
};
type DayValue = [day: string, value: number];
type DayRange = [day: string, min: number, max: number, avg: number];

/** Length of one heartToday point: HEART_POINT_MINUTES in FaceclawHealth.m. */
const HEART_POINT_MS = 10 * 60_000;
/** Sleep from this hour of the evening on belongs to the next day, as in Apple's Health app. */
const SLEEP_DAY_START_HOUR = 18;
const HOURS_PER_DAY = 24;
/** Sleep further apart than this is a night and a nap; awake for less, or awake and told so, is one night. */
const NAP_GAP_MS = 3 * 3_600_000;
/** A source with sleep stages tells the night only if it saw at least this share of it. */
const MOST_OF_NIGHT = 0.5;
const PERCENT = 100;

/** HKCategoryValueSleepAnalysis. */
const SLEEP = { inBed: 0, asleep: 1, awake: 2, core: 3, deep: 4, rem: 5 } as const;
const STAGE_OF: { [value: number]: SleepStage | undefined } = {
  [SLEEP.awake]: "awake",
  [SLEEP.core]: "core",
  [SLEEP.deep]: "deep",
  [SLEEP.rem]: "rem",
};

/** HKWorkoutActivityType, for the sports a watch offers most; the rest are "Workout". */
const WORKOUT_NAMES: { [activity: number]: string | undefined } = {
  1: "Football", 4: "Badminton", 5: "Baseball", 6: "Basketball", 8: "Boxing", 9: "Climbing", 13: "Cycling", 14: "Dance",
  16: "Elliptical", 20: "Strength", 21: "Golf", 24: "Hiking", 25: "Hockey", 28: "Martial arts", 35: "Rowing", 37: "Running",
  39: "Skating", 41: "Soccer", 43: "Squash", 44: "Stairs", 46: "Swimming", 47: "Table tennis", 48: "Tennis", 50: "Strength",
  51: "Volleyball", 52: "Walking", 57: "Yoga", 59: "Core", 60: "Cross-country skiing", 61: "Skiing", 62: "Flexibility", 63: "HIIT",
  64: "Jump rope", 65: "Kickboxing", 66: "Pilates", 67: "Snowboarding", 68: "Stairs", 72: "Tai chi", 73: "Mixed cardio",
  79: "Pickleball", 80: "Cooldown",
};
const OTHER_WORKOUT = "Workout";

const VITALS: readonly VitalKind[] = ["resting", "hrv", "oxygen", "breathing", "wristTemperature"];

function dayKey(ms: number): string {
  const date = new Date(ms);
  const two = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

/** The snapshot for the day `nowMs` is in, which may be later than the day of the read. */
export function appleHealthSnapshot(read: AppleHealthRead, nowMs: number): HealthSnapshot {
  const dayStarts = healthDayStarts(nowMs);
  const today = dayStarts[dayStarts.length - 1]!;
  const tomorrow = nextBucketStart(today, "day");
  const keys = dayStarts.map(dayKey);
  const readToday = read.readAtMs >= today;
  const { daily = {}, latest = {} } = read;

  const perDay = <Row extends [string, ...unknown[]], Value>(rows: readonly Row[] | undefined, value: (row: Row) => Value): (Value | null)[] => {
    const byDay = new Map(rows?.map((row) => [row[0], row]));
    return keys.map((key) => { const row = byDay.get(key); return row ? value(row) : null; });
  };
  const reading = (row: [number, number] | undefined, scale = 1): Reading | null => row ? { atMs: row[0], value: row[1] * scale } : null;

  /**
   * A day without a count, among days with: none yet today, which is 0, or
   * unknown when the read is from before today.
   */
  const counts = (rows: DayValue[] | undefined): (number | null)[] => {
    const days = perDay(rows, (row) => row[1]);
    if (days[days.length - 1] === null && readToday && rows?.length) days[days.length - 1] = 0;
    return days;
  };
  const steps = counts(daily.steps);

  return {
    readAtMs: read.readAtMs,
    units: healthUnits(read.units),
    dayStarts,
    rings: perDay(read.rings, ([, move, moveGoal, exercise, exerciseGoal, stand, standGoal, inMinutes]) => ({
      move: { value: move, goal: moveGoal }, moveInMinutes: !!inMinutes,
      exercise: { value: exercise, goal: exerciseGoal }, stand: { value: stand, goal: standGoal },
    })),
    heart: {
      latest: reading(latest.heart),
      today: (read.heartToday ?? []).filter(([start]) => start >= today && start < tomorrow)
        .map(([startMs, min, max, avg]) => ({ startMs, endMs: startMs + HEART_POINT_MS, min, max, avg })),
      days: perDay(daily.heart, ([, min, max, avg]): Range => ({ min, max, avg })),
    },
    steps: {
      hours: steps[steps.length - 1] === null ? [] : hourlyCounts(new Map(read.stepHours), today, read.readAtMs),
      days: steps,
      distanceM: counts(daily.distance),
      flights: counts(daily.flights),
    },
    sleep: sleepNights(read.sleep ?? [], keys),
    vitals: VITALS.map((kind) => {
      const scale = kind === "oxygen" ? PERCENT : 1;
      return { kind, latest: reading(latest[kind], scale), days: perDay(daily[kind], (row) => row[3] * scale) };
    }),
    workouts: (read.workouts ?? []).filter(([start]) => start >= dayStarts[0]!)
      .map(([startMs, durationMs, activity, energyKcal, distanceM]): Workout =>
        ({ startMs, durationMs, name: WORKOUT_NAMES[activity] ?? OTHER_WORKOUT, energyKcal, distanceM })),
  };
}

function healthUnits(units: AppleHealthRead["units"]): HealthUnits {
  return {
    distance: units?.distance === "mi" ? "mi" : DEFAULT_HEALTH_UNITS.distance,
    energy: units?.energy === "kJ" ? "kJ" : DEFAULT_HEALTH_UNITS.energy,
    temperature: units?.temperature === "degF" ? "°F" : DEFAULT_HEALTH_UNITS.temperature,
  };
}

type SleepSample = { startMs: number; endMs: number; value: number };

/** The longest sleep that ends on each day, from whichever device or app tells most about it. */
function sleepNights(rows: NonNullable<AppleHealthRead["sleep"]>, keys: readonly string[]): (SleepNight | null)[] {
  const days = new Map<string, Map<number, SleepSample[]>>(keys.map((key) => [key, new Map()]));
  for (const [startMs, endMs, value, source] of rows) {
    if (endMs <= startMs) continue;
    const day = days.get(sleepDayKey((startMs + endMs) / 2));
    if (!day) continue;
    const samples = day.get(source) ?? [];
    samples.push({ startMs, endMs, value });
    day.set(source, samples);
  }
  return keys.map((key) => {
    const all = [...days.get(key)!.values()].flatMap(sessions).map(sleepNight).filter((night) => night.asleepMs > 0);
    const [longest] = [...all].sort((a, b) => b.endMs - b.startMs - (a.endMs - a.startMs));
    if (!longest) return null;
    const nights = all.filter((night) => night.startMs < longest.endMs && night.endMs > longest.startMs);
    const asleep = Math.max(...nights.map((night) => (night.inBedOnly ? 0 : night.asleepMs)));
    const rank = (night: SleepNight) => night.inBedOnly ? 0 : night.segments.length && night.asleepMs >= asleep * MOST_OF_NIGHT ? 2 : 1;
    return nights.sort((a, b) => rank(b) - rank(a) || b.asleepMs - a.asleepMs)[0]!;
  });
}

/** One source's samples of a day, parted where nothing was recorded for long. */
function sessions(samples: SleepSample[]): SleepSample[][] {
  const parts: SleepSample[][] = [];
  let endMs = Number.NEGATIVE_INFINITY;
  for (const sample of [...samples].sort((a, b) => a.startMs - b.startMs)) {
    if (sample.startMs - endMs > NAP_GAP_MS) parts.push([]);
    parts[parts.length - 1]!.push(sample);
    endMs = Math.max(endMs, sample.endMs);
  }
  return parts;
}

/** The calendar day a moment of sleep counts for. */
function sleepDayKey(ms: number): string {
  const date = new Date(ms);
  date.setHours(date.getHours() + HOURS_PER_DAY - SLEEP_DAY_START_HOUR);
  return dayKey(date.getTime());
}

/** One source's samples of one sleep. */
function sleepNight(samples: SleepSample[]): SleepNight {
  const ofKind = (kept: (value: number) => boolean) => merged(samples.filter((sample) => kept(sample.value)));
  const asleep = ofKind((value) => value === SLEEP.asleep || (STAGE_OF[value] !== undefined && value !== SLEEP.awake));
  const inBedOnly = asleep.length === 0;
  const spans = inBedOnly ? ofKind((value) => value === SLEEP.inBed) : asleep;
  const staged = samples.some((sample) => STAGE_OF[sample.value] && sample.value !== SLEEP.awake);
  const segments = staged
    ? samples.flatMap(({ startMs, endMs, value }): SleepSegment[] => { const stage = STAGE_OF[value]; return stage ? [{ startMs, endMs, stage }] : []; })
      .sort((a, b) => a.startMs - b.startMs)
    : [];
  return {
    startMs: spans[0]?.startMs ?? 0,
    endMs: spans[spans.length - 1]?.endMs ?? 0,
    asleepMs: spans.reduce((sum, span) => sum + span.endMs - span.startMs, 0),
    inBedOnly,
    segments,
  };
}

/** The time spans samples cover, with overlaps counted once. */
function merged(samples: readonly SleepSample[]): { startMs: number; endMs: number }[] {
  const spans: { startMs: number; endMs: number }[] = [];
  for (const { startMs, endMs } of [...samples].sort((a, b) => a.startMs - b.startMs)) {
    const last = spans[spans.length - 1];
    if (last && startMs <= last.endMs) last.endMs = Math.max(last.endMs, endMs);
    else spans.push({ startMs, endMs });
  }
  return spans;
}
