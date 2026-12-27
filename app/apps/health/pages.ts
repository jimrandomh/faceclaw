import type { HealthPhase, HealthSource } from "../../health/health-source";
import { formatAge, isEmptySnapshot, type HealthSnapshot, type VitalKind } from "../../health/health-snapshot";
import { startOfLocalDay } from "../../health/health-types";
import { formatClockTime } from "../../ui/clock-format";
import type { HealthIcon } from "./drawing";

/** What the app has a page for, in the order scrolling goes through them. */
export const PAGES = ["activity", "heart", "steps", "sleep", "vitals", "workouts"] as const;
export type PageId = (typeof PAGES)[number];

export const PAGE_TITLES: Readonly<Record<PageId, string>> = {
  activity: "Activity", heart: "Heart", steps: "Steps", sleep: "Sleep", vitals: "Vitals", workouts: "Workouts",
};
export const PAGE_ICONS: Readonly<Record<PageId, HealthIcon>> = {
  activity: "rings", heart: "heart", steps: "footprints", sleep: "moon", vitals: "activity", workouts: "dumbbell",
};

export const VITAL_NAMES: Readonly<Record<VitalKind, string>> = {
  resting: "Resting heart rate", hrv: "Heart variability", oxygen: "Blood oxygen", breathing: "Breathing", wristTemperature: "Wrist temperature",
};

/** The page now chosen, which the summary and the page itself share. */
export type Choice = { page: PageId };

/** The page `delta` further on, round either end. */
export function nextPage(page: PageId, delta: -1 | 1): PageId {
  return PAGES[(PAGES.indexOf(page) + delta + PAGES.length) % PAGES.length]!;
}

/** What stands in for the data while there is none to show. */
export type Notice = { title: string; text: string };

const EMPTY: Notice = {
  title: "Nothing to show yet",
  text: `If your watch has been recording, check on your iPhone: Settings > Privacy & Security > Health > Faceclaw, and turn everything on.`,
};
const NOTICES: Readonly<Record<Exclude<HealthPhase, "ready">, Notice>> = {
  loading: { title: "Reading Health...", text: "" },
  ask: { title: "See what your watch records", text: "Tap here, then allow it on your iPhone." },
  asking: { title: "Look at your iPhone", text: "Choose Turn On All, then Allow." },
  "open-phone": { title: `Open Faceclaw on your iPhone`, text: "It will ask to read your Health data." },
  locked: { title: "Unlock your iPhone once", text: "Health can't be read while it is locked." },
  unsupported: { title: "Health isn't available", text: `This iPhone, or this copy of Faceclaw, can't read Apple Health.` },
  error: { title: "Health couldn't be read", text: "Trying again in a minute." },
};

/** The snapshot to show, or the notice in its place. */
export function healthView(source: HealthSource, nowMs: number): HealthSnapshot | Notice {
  const phase = source.phase();
  if (phase !== "ready") return NOTICES[phase];
  const snapshot = source.snapshot(nowMs);
  if (!snapshot) return NOTICES.loading;
  return isEmptySnapshot(snapshot) ? EMPTY : snapshot;
}

export function isNotice(view: HealthSnapshot | Notice): view is Notice {
  return "title" in view;
}

/** Data older than this says so. */
const STALE_MS = 5 * 60_000;

/** The line under data that isn't current: when it is from, and what it waits for. */
export function staleNote(source: HealthSource, snapshot: HealthSnapshot, nowMs: number): string {
  if (nowMs - snapshot.readAtMs < STALE_MS) return "";
  const time = formatClockTime(new Date(snapshot.readAtMs));
  const from = snapshot.readAtMs >= startOfLocalDay(nowMs) ? time : `${formatAge(snapshot.readAtMs, nowMs)} ${time}`;
  return source.locked() ? `From ${from}. Unlock iPhone to update.` : `From ${from}`;
}
