/**
 * Bus and train trips from Transitous (https://transitous.org), a community
 * service over open timetables with live times where the operator publishes
 * them. MapKit only tells how long such a trip takes.
 *
 * It is told where the trip starts and ends, and nothing about who asks.
 * Its usage policy (https://transitous.org/api/) wants open-source,
 * non-commercial apps that are light on it, a User-Agent with the app's name,
 * version and a way of contact, and its sources named, which the trip list
 * does.
 */
import { fetchTextWithUserAgent } from "../../util/http";
import { USER_AGENT } from "../../version";
import { feedText } from "./feed-text";
import { cumulativeMeters, haversineMeters, snapToLine } from "./geo";
import { NavigateError } from "./navigate-error";
import type { Point } from "./route-types";

const API_ROOT = "https://api.transitous.org/api/v5";
const CONTACT_USER_AGENT = `${USER_AGENT} (https://github.com/jimrandomh/faceclaw)`;
const TIMEOUT_MS = 20_000;
const TRIPS_WANTED = 5;
const TRIPS_SHOWN = 4;
/** Departures looked through for the wearer's own bus. */
const DEPARTURES_WANTED = 12;
/** Look this far back, so a late bus is still in the list. */
const DEPARTURES_LOOKBACK_MS = 10 * 60_000;
/** A walk shorter than this between two rides is a change on the spot. */
const NEGLIGIBLE_WALK_M = 15;

export type Vehicle = "bus" | "metro" | "tram" | "train" | "ferry";
export type Stop = { name: string; point: Point; arriveMs: number };

export type WalkLeg = {
  kind: "walk"; toName: string; to: Point; meters: number; seconds: number; coordinates: Point[]; startMs: number; endMs: number;
};
export type RideLeg = {
  kind: "ride"; vehicle: Vehicle; line: string; headsign: string; tripId: string;
  fromName: string; fromStopId: string; from: Point; track: string;
  /** Every stop after boarding; the last is where to get off. */
  stops: Stop[];
  /** Meters along `coordinates` of each of those stops. */
  stopMeters: number[];
  coordinates: Point[];
  departMs: number; plannedDepartMs: number; arriveMs: number;
  /** Times are the vehicle's real ones, not the timetable's. */
  live: boolean;
};
export type TransitLeg = WalkLeg | RideLeg;
export type TransitTrip = { legs: TransitLeg[]; departMs: number; arriveMs: number; changes: number; walkMeters: number };

type Json = Record<string, any>;

const VEHICLES: Record<string, Vehicle> = {
  BUS: "bus", COACH: "bus", SUBWAY: "metro", TRAM: "tram", CABLE_CAR: "tram", FUNICULAR: "tram", AERIAL_LIFT: "tram", FERRY: "ferry",
};
const STREET_MODES = new Set(["WALK", "BIKE", "CAR", "RENTAL", "ODM", "FLEX"]);

export async function planTransit(from: Point, to: Point, nowMs = Date.now()): Promise<TransitTrip[]> {
  const trips = parseTrips(await get("plan", {
    fromPlace: place(from), toPlace: place(to), numItineraries: String(TRIPS_WANTED), time: new Date(nowMs).toISOString(),
  }));
  if (!trips.length) throw new NavigateError("no-transit");
  return trips;
}

export type Departure = { departMs: number; live: boolean; cancelled: boolean };

/** When the ride really leaves, or null when the stop's list doesn't have it (any more). */
export async function fetchDeparture(ride: RideLeg): Promise<Departure | null> {
  if (!ride.fromStopId || !ride.tripId) return null;
  return parseDeparture(await get("stoptimes", {
    stopId: ride.fromStopId, n: String(DEPARTURES_WANTED), time: new Date(ride.plannedDepartMs - DEPARTURES_LOOKBACK_MS).toISOString(),
  }), ride.tripId);
}

async function get(path: string, params: Record<string, string>): Promise<Json> {
  const query = Object.entries(params).map(([key, value]) => `${key}=${encodeURIComponent(value)}`).join("&");
  let status: number;
  try {
    const response = await fetchTextWithUserAgent(`${API_ROOT}/${path}?${query}`, {
      headers: { "User-Agent": CONTACT_USER_AGENT }, timeoutMs: TIMEOUT_MS,
    });
    if (response.ok) return (await response.json<Json>()) ?? {};
    status = response.status;
  } catch {
    throw new NavigateError("offline");
  }
  throw new NavigateError(status === 429 || status >= 500 ? "busy" : "failed");
}

const place = ([longitude, latitude]: Point): string => `${latitude.toFixed(5)},${longitude.toFixed(5)}`;
const time = (value: unknown): number => Date.parse(String(value ?? ""));
/** For ids and shapes; whatever is shown goes through feedText. */
const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const list = (value: unknown): Json[] => (Array.isArray(value) ? value : []);

export function parseDeparture(body: Json, tripId: string): Departure | null {
  const match = list(body.stopTimes).find((stopTime) => stopTime.tripId === tripId);
  const departMs = time(match?.place?.departure);
  if (!match || !Number.isFinite(departMs)) return null;
  return { departMs, live: match.realTime === true, cancelled: match.cancelled === true || match.place?.cancelled === true };
}

export function parseTrips(body: Json): TransitTrip[] {
  const trips: TransitTrip[] = [];
  for (const itinerary of list(body.itineraries)) {
    const trip = parseTrip(itinerary);
    if (trip) trips.push(trip);
  }
  // A trip that leaves earlier and arrives later than another helps no one.
  const useful = trips.filter((trip) => !trips.some((other) => other !== trip
    && other.departMs >= trip.departMs && other.arriveMs <= trip.arriveMs && other.changes <= trip.changes
    && (other.departMs > trip.departMs || other.arriveMs < trip.arriveMs || other.changes < trip.changes)));
  return useful.sort((a, b) => a.arriveMs - b.arriveMs || a.changes - b.changes).slice(0, TRIPS_SHOWN);
}

function parseTrip(itinerary: Json): TransitTrip | null {
  const legs: TransitLeg[] = [];
  const raw = list(itinerary.legs);
  for (let index = 0; index < raw.length; index++) {
    const leg = raw[index]!;
    if (leg.cancelled === true) return null;
    const isRide = !STREET_MODES.has(String(leg.mode));
    const parsed = isRide ? parseRide(leg) : parseWalk(leg, index === raw.length - 1);
    if (!parsed) return null;
    if (parsed.kind === "walk" && parsed.meters < NEGLIGIBLE_WALK_M) continue;
    legs.push(parsed);
  }
  const rides = legs.filter((leg) => leg.kind === "ride").length;
  const departMs = time(itinerary.startTime);
  const arriveMs = time(itinerary.endTime);
  if (!rides || !Number.isFinite(departMs) || !Number.isFinite(arriveMs)) return null;
  const walkMeters = legs.reduce((sum, leg) => sum + (leg.kind === "walk" ? leg.meters : 0), 0);
  return { legs, departMs, arriveMs, changes: rides - 1, walkMeters };
}

function parseWalk(leg: Json, isLast: boolean): WalkLeg | null {
  const from = pointOf(leg.from);
  const to = pointOf(leg.to);
  if (!from || !to) return null;
  const decoded = decodePolyline(text(leg.legGeometry?.points), Number(leg.legGeometry?.precision ?? 6));
  const coordinates = decoded.length >= 2 ? decoded : [from, to];
  const meters = cumulativeMeters(coordinates).pop()!;
  return {
    // The service calls the trip's own ends START and END.
    kind: "walk", toName: isLast ? "" : feedText(leg.to?.name), to, meters, seconds: Number(leg.duration) || 0, coordinates,
    startMs: time(leg.startTime), endMs: time(leg.endTime),
  };
}

function parseRide(leg: Json): RideLeg | null {
  const from = pointOf(leg.from);
  const stops: Stop[] = [];
  for (const stop of [...list(leg.intermediateStops), leg.to as Json]) {
    const point = pointOf(stop);
    if (point) stops.push({ name: feedText(stop?.name), point, arriveMs: time(stop?.arrival ?? stop?.departure) });
  }
  const departMs = time(leg.startTime);
  const arriveMs = time(leg.endTime);
  if (!from || !stops.length || !Number.isFinite(departMs) || !Number.isFinite(arriveMs)) return null;
  const decoded = decodePolyline(text(leg.legGeometry?.points), Number(leg.legGeometry?.precision ?? 6));
  const coordinates = decoded.length >= 2 ? decoded : [from, ...stops.map((stop) => stop.point)];
  const plannedDepartMs = time(leg.scheduledStartTime);
  return {
    kind: "ride", vehicle: VEHICLES[String(leg.mode)] ?? "train",
    line: feedText(leg.displayName) || feedText(leg.routeShortName) || feedText(leg.routeLongName),
    headsign: readableHeadsign(feedText(leg.headsign), feedText(leg.routeShortName)),
    tripId: text(leg.tripId), fromName: feedText(leg.from?.name), fromStopId: text(leg.from?.stopId), from,
    track: feedText(leg.from?.track), stops, stopMeters: metersOfStops(coordinates, stops), coordinates,
    departMs, plannedDepartMs: Number.isFinite(plannedDepartMs) ? plannedDepartMs : departMs, arriveMs, live: leg.realTime === true,
  };
}

/** Some operators repeat the line in where it goes: "4 - Santa Monica" on line 4. */
function readableHeadsign(headsign: string, line: string): string {
  return line && headsign.startsWith(`${line} - `) ? headsign.slice(line.length + 3) : headsign;
}

/** Stops in order along the line, each looked for past the one before. */
function metersOfStops(line: Point[], stops: Stop[]): number[] {
  const cumulative = cumulativeMeters(line);
  let reached = 0;
  return stops.map((stop, index) => {
    if (index === stops.length - 1) return cumulative[cumulative.length - 1]!;
    const snap = snapToLine(line, cumulative, stop.point, reached);
    reached = Math.max(reached, snap?.alongMeters ?? reached);
    return reached;
  });
}

function pointOf(value: Json | undefined): Point | null {
  const longitude = Number(value?.lon ?? NaN);
  const latitude = Number(value?.lat ?? NaN);
  return Number.isFinite(longitude) && Number.isFinite(latitude) ? [longitude, latitude] : null;
}

/** Google's polyline encoding, at the precision the service names. */
export function decodePolyline(encoded: string, precision: number): Point[] {
  const scale = 10 ** precision;
  const points: Point[] = [];
  let index = 0;
  let latitude = 0;
  let longitude = 0;
  const next = (): number => {
    let result = 0;
    let factor = 1;
    for (;;) {
      const chunk = encoded.charCodeAt(index++) - 63;
      if (!(chunk >= 0)) return NaN;
      // Multiplied, not shifted: six decimals of longitude don't fit in 32 bits once zigzagged and chunked.
      result += (chunk % 32) * factor;
      factor *= 32;
      if (chunk < 32) break;
    }
    return result % 2 ? -(result + 1) / 2 : result / 2;
  };
  while (index < encoded.length) {
    latitude += next();
    longitude += next();
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) break;
    const point: Point = [longitude / scale, latitude / scale];
    const last = points[points.length - 1];
    if (!last || haversineMeters(last, point) > 0) points.push(point);
  }
  return points;
}
