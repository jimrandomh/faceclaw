import type { TravelMode } from "./route-types";

/** How near the next turn is, as far as the wearer cares. */
export type TurnStage = "far" | "soon" | "now";

type Lead = { sec: number; min: number; max: number };
/** Seconds of warning at the current speed, kept between two distances in meters. */
const SOON: Record<TravelMode, Lead> = {
  walk: { sec: 25, min: 25, max: 60 },
  bike: { sec: 22, min: 60, max: 250 },
  drive: { sec: 28, min: 150, max: 1_200 },
};
const NOW: Record<TravelMode, Lead> = {
  walk: { sec: 8, min: 10, max: 20 },
  bike: { sec: 6, min: 18, max: 60 },
  drive: { sec: 7, min: 30, max: 220 },
};

const reach = ({ sec, min, max }: Lead, speedMps: number): number => Math.min(max, Math.max(min, speedMps * sec));

export function turnStage(mode: TravelMode, metersToTurn: number, speedMps: number): TurnStage {
  if (metersToTurn <= reach(NOW[mode], speedMps)) return "now";
  return metersToTurn <= reach(SOON[mode], speedMps) ? "soon" : "far";
}

/** Whether a turn follows the one before so closely that it needs saying with it. */
export function followsClosely(mode: TravelMode, metersBetween: number, speedMps: number): boolean {
  return metersBetween <= reach(SOON[mode], speedMps);
}
