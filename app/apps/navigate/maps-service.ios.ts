/** Places and routes from Apple Maps, which needs no key. */
import { askMaps } from "./maps-bridge";
import type { MapsPoint } from "./navigation-sensors-messages";
import { parsePlaces, parseRoutes, parseSeconds } from "./mapkit-parse";
import { NavigateError } from "./navigate-error";
import type { Place, Point, TravelMode, Route } from "./route-types";

const SEARCH_RADIUS_M = 20_000;

const at = ([longitude, latitude]: Point): MapsPoint => ({ latitude, longitude });

/** Null when ready, else what is missing. */
export function mapsProblem(): NavigateError | null {
  return null;
}

export async function searchPlaces(query: string, near: Point): Promise<Place[]> {
  try {
    return parsePlaces(await askMaps({ kind: "search", query, near: at(near), radiusMeters: SEARCH_RADIUS_M }), near);
  } catch (error) {
    if (error instanceof NavigateError && error.code === "not-found") return [];
    throw error;
  }
}

/** The best route first, then the alternatives. */
export async function findRoutes(from: Point, to: Point, mode: TravelMode): Promise<Route[]> {
  return parseRoutes(await askMaps({ kind: "routes", mode, from: at(from), to: at(to) }), mode);
}

/** Seconds by road from here, with the traffic there is now. */
export async function roadSeconds(from: Point, to: Point, mode: TravelMode): Promise<number> {
  return parseSeconds(await askMaps({ kind: "travel-time", mode, from: at(from), to: at(to) }));
}
