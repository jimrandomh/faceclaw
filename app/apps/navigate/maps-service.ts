/** Places and routes from Mapbox, with the token from Settings (Android; iOS uses Apple Maps, see maps-service.ios.ts). */
import { fetchRoute, geocodeForward, isMapboxConfigured, MapboxError, type MapboxErrorReason, type Route as MapboxRoute, type RouteProfile, type RouteStep } from "../../native/mapbox";
import { feedText } from "./feed-text";
import { cumulativeMeters, haversineMeters, snapToLine } from "./geo";
import { signName } from "./instruction";
import { NavigateError, type NavigateErrorCode } from "./navigate-error";
import type { Maneuver, Place, Point, RoadMode, Route, Turn } from "./route-types";

const PROFILES: Record<RoadMode, RouteProfile> = { walk: "walking", bike: "cycling", drive: "driving" };
const SEARCH_LIMIT = 8;

export function mapsProblem(): NavigateError | null {
  return isMapboxConfigured() ? null : new NavigateError("needs-token");
}

const ERROR_CODES: Record<Exclude<MapboxErrorReason, "failed">, NavigateErrorCode> = {
  "no-token": "needs-token", "bad-token": "bad-token", offline: "offline", busy: "busy", "no-route": "no-route",
};

/** Anything unexpected stays as it is, so the log says what it was. */
function rethrow(error: unknown): never {
  if (error instanceof MapboxError && error.reason !== "failed") throw new NavigateError(ERROR_CODES[error.reason]);
  throw error;
}

const at = ([longitude, latitude]: Point) => ({ longitude, latitude });

export async function searchPlaces(query: string, near: Point): Promise<Place[]> {
  const found = await geocodeForward(query, at(near), SEARCH_LIMIT).catch(rethrow);
  return found.map((place) => ({
    name: feedText(place.name),
    address: feedText(place.placeFormatted),
    longitude: place.longitude,
    latitude: place.latitude,
    distanceMeters: place.distanceMeters ?? haversineMeters(near, [place.longitude, place.latitude]),
  }));
}

export async function findRoutes(from: Point, to: Point, mode: RoadMode): Promise<Route[]> {
  return [fromMapbox(await fetchRoute(at(from), at(to), PROFILES[mode]).catch(rethrow))];
}

/** Mapbox has no public transport; the mode shows its time once its own trips are in. */
export async function transitSeconds(_from: Point, _to: Point): Promise<number> {
  throw new NavigateError("no-route");
}

export async function roadSeconds(from: Point, to: Point, mode: RoadMode): Promise<number> {
  return (await fetchRoute(at(from), at(to), PROFILES[mode]).catch(rethrow)).durationSec;
}

const MODIFIERS: Record<string, Turn> = {
  uturn: "uturn", "sharp left": "sharp-left", left: "left", "slight left": "slight-left",
  straight: "straight", "slight right": "slight-right", right: "right", "sharp right": "sharp-right",
};

/** Where a road parts or joins, going straight on is a choice too. */
const JUNCTIONS: ReadonlySet<string> = new Set(["on ramp", "off ramp", "fork", "merge"]);

/** What to look for. A ramp often has no name of its own: the number and the sign are in the instruction. */
function signFor({ maneuverType, name, instruction }: RouteStep): string {
  if (!JUNCTIONS.has(maneuverType)) return feedText(name);
  const sign = signName(feedText(instruction));
  return (maneuverType === "off ramp" ? sign || feedText(name) : feedText(name) || sign) || feedText(instruction);
}

/** Mapbox maneuvers start their step, and some only name a road that goes on straight. */
export function fromMapbox(route: MapboxRoute): Route {
  const cumulative = cumulativeMeters(route.coordinates);
  const total = cumulative[cumulative.length - 1]!;
  const maneuvers: Maneuver[] = [];
  let reached = 0;
  for (const step of route.steps) {
    const type = step.maneuverType;
    if (type === "depart" || type === "arrive") continue;
    const snap = snapToLine(route.coordinates, cumulative, step.location, reached);
    if (!snap) continue;
    reached = snap.alongMeters;
    const roundabout = type === "roundabout" || type === "rotary";
    const turn = roundabout ? "roundabout" : MODIFIERS[step.maneuverModifier] ?? "straight";
    if ((turn === "straight" && !JUNCTIONS.has(type)) || type.startsWith("exit r")) continue;
    maneuvers.push({ atMeters: snap.alongMeters, turn, street: signFor(step), exit: roundabout ? step.exit : null });
  }
  maneuvers.push({ atMeters: total, turn: "arrive", street: "", exit: null });
  return {
    name: "", distanceMeters: route.distanceMeters, durationSec: route.durationSec,
    coordinates: route.coordinates, maneuvers, tolls: false,
  };
}
