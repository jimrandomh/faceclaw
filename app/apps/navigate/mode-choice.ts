import { getStringSetting, setStringSetting } from "../../native/settings-store";
import { TRAVEL_MODES, type TravelMode } from "./route-types";

/** The way there the wearer last set off with. */
const LAST_MODE_KEY = "navigate.lastMode";
/** A walk this short beats finding a bus, a bike or a parking space. */
const SHORT_WALK_SEC = 12 * 60;
/** Minutes nobody counts but everybody spends: parking, unlocking, getting to the platform. */
const OVERHEAD_SEC: Record<TravelMode, number> = { walk: 0, bike: 3 * 60, transit: 4 * 60, drive: 6 * 60 };
/** What someone rode last time they likely have with them again. */
const HABIT_FACTOR = 0.7;

export function lastMode(): TravelMode | null {
  const saved = getStringSetting(LAST_MODE_KEY, "");
  return TRAVEL_MODES.find((mode) => mode === saved) ?? null;
}

export function rememberMode(mode: TravelMode): void {
  if (mode !== lastMode()) setStringSetting(LAST_MODE_KEY, mode);
}

/** Every mode, best first; those without a time (yet) go last in their usual order. */
export function rankModes(seconds: Partial<Record<TravelMode, number>>, habit: TravelMode | null): TravelMode[] {
  const cost = (mode: TravelMode): number => {
    const time = seconds[mode];
    if (time === undefined) return Infinity;
    if (mode === "walk" && time <= SHORT_WALK_SEC) return 0;
    return (time + OVERHEAD_SEC[mode]) * (mode === habit ? HABIT_FACTOR : 1);
  };
  return [...TRAVEL_MODES].sort((a, b) => {
    const [first, second] = [cost(a), cost(b)];
    return first === second ? TRAVEL_MODES.indexOf(a) - TRAVEL_MODES.indexOf(b) : first - second;
  });
}
