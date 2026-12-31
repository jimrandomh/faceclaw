/** Reads the JSON FaceclawMaps.m answers with; keep both in step. */
import { feedText } from "./feed-text";
import { bendAt, cumulativeMeters, haversineMeters } from "./geo";
import { readInstruction } from "./instruction";
import { isNavigateErrorCode, NavigateError } from "./navigate-error";
import type { Maneuver, Place, Point, TravelMode, Route } from "./route-types";

/** How far around a junction to look for which way the road goes: wider roads are drawn with longer curves. */
const BEND_REACH_M: Record<TravelMode, number> = { walk: 12, bike: 18, drive: 30 };

/** Two steps closer than this can belong to one junction. */
const SAME_JUNCTION_M = 30;

type Json = Record<string, unknown>;

function read(json: string): Json {
  let answer: Json;
  try {
    answer = JSON.parse(json) as Json;
  } catch {
    throw new NavigateError("failed");
  }
  if (answer?.error !== undefined) throw new NavigateError(isNavigateErrorCode(answer.error) ? answer.error : "failed");
  return answer ?? {};
}

const list = (value: unknown): Json[] => (Array.isArray(value) ? (value as Json[]) : []);
const amount = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);

/** A name that is only coordinates: Apple's way of saying it matched nothing by that name. */
const COORDINATES_NAME = /^-?\d+\.\d+, ?-?\d+\.\d+$/;

export function parsePlaces(json: string, near: Point): Place[] {
  const places: Place[] = [];
  for (const item of list(read(json).places)) {
    const name = feedText(item.name);
    if (!name || COORDINATES_NAME.test(name)) continue;
    const longitude = amount(item.longitude);
    const latitude = amount(item.latitude);
    const street = feedText(item.street);
    places.push({
      name,
      // An address found by its street is already named after it.
      address: [street === name ? "" : street, feedText(item.city)].filter(Boolean).join(", "),
      longitude,
      latitude,
      distanceMeters: haversineMeters(near, [longitude, latitude]),
    });
  }
  return places;
}

export function parseSeconds(json: string): number {
  return amount(read(json).seconds);
}

export function parseRoutes(json: string, mode: TravelMode): Route[] {
  const routes = list(read(json).routes).map((route) => parseRoute(route, mode)).filter((route): route is Route => route !== null);
  if (!routes.length) throw new NavigateError("no-route");
  return routes;
}

function parseRoute(route: Json, mode: TravelMode): Route | null {
  const coordinates: Point[] = [];
  /** An instruction belongs to the END of its step: the step is the way up to it. */
  const ends: { instruction: string; index: number }[] = [];
  for (const step of list(route.steps)) {
    const flat = Array.isArray(step.points) ? (step.points as number[]) : [];
    for (let i = 0; i + 1 < flat.length; i += 2) {
      const point: Point = [flat[i]!, flat[i + 1]!];
      const last = coordinates[coordinates.length - 1];
      if (!last || last[0] !== point[0] || last[1] !== point[1]) coordinates.push(point);
    }
    ends.push({ instruction: feedText(step.instruction), index: Math.max(0, coordinates.length - 1) });
  }
  if (coordinates.length < 2) return null;
  const cumulative = cumulativeMeters(coordinates);
  const total = cumulative[cumulative.length - 1]!;
  const maneuvers: Maneuver[] = [];
  for (const { instruction, index } of ends) {
    const atMeters = cumulative[index]!;
    // The first step only says to get going, and the end is always the arrival below.
    if (atMeters <= 0 || atMeters >= total) continue;
    const turn = readInstruction(instruction, bendAt(coordinates, cumulative, atMeters, BEND_REACH_M[mode]));
    if (!turn) continue;
    // One junction can come as several short steps: the same turn onto the same road is said once.
    const last = maneuvers[maneuvers.length - 1];
    const isRepeat = last && atMeters - last.atMeters < SAME_JUNCTION_M && last.turn === turn.turn && last.street === turn.street;
    if (!isRepeat) maneuvers.push({ atMeters, ...turn });
  }
  maneuvers.push({ atMeters: total, turn: "arrive", street: "", exit: null });
  return {
    name: feedText(route.name),
    distanceMeters: amount(route.meters) || total,
    durationSec: amount(route.seconds),
    coordinates,
    maneuvers,
    tolls: route.tolls === true,
  };
}
