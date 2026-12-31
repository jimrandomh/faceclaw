import type { Point } from "./route-types";

export const EARTH_RADIUS_M = 6_371_000;
const RADIANS = Math.PI / 180;
export const METERS_PER_DEGREE = RADIANS * EARTH_RADIUS_M;

export function haversineMeters(a: Point, b: Point): number {
  const dLat = (b[1] - a[1]) * RADIANS;
  const dLon = (b[0] - a[0]) * RADIANS;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * RADIANS) * Math.cos(b[1] * RADIANS) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Initial bearing (degrees clockwise from north) from a to b. */
export function bearingDegrees(a: Point, b: Point): number {
  const lat1 = a[1] * RADIANS;
  const lat2 = b[1] * RADIANS;
  const dLon = (b[0] - a[0]) * RADIANS;
  const y = Math.sin(dLon) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
  return (Math.atan2(y, x) / RADIANS + 360) % 360;
}

/** How far to turn from one bearing to another: -180..180, right is positive. */
export function turnDegrees(from: number, to: number): number {
  return ((((to - from) % 360) + 540) % 360) - 180;
}

/** Meters from the first point to each point of a line. */
export function cumulativeMeters(line: readonly Point[]): number[] {
  const out: number[] = [0];
  for (let i = 1; i < line.length; i++) out.push(out[i - 1]! + haversineMeters(line[i - 1]!, line[i]!));
  return out;
}

/** The point `meters` along a line, clamped to its ends. */
export function pointAlong(line: readonly Point[], cumulative: readonly number[], meters: number): Point {
  const last = line.length - 1;
  if (meters <= 0) return line[0]!;
  if (meters >= cumulative[last]!) return line[last]!;
  let i = 1;
  while (cumulative[i]! < meters) i++;
  const length = cumulative[i]! - cumulative[i - 1]!;
  const t = length > 0 ? (meters - cumulative[i - 1]!) / length : 0;
  const a = line[i - 1]!;
  const b = line[i]!;
  return [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
}

export type Snap = { point: Point; alongMeters: number; crossTrackMeters: number; bearingDeg: number };

/**
 * Where on a line a position is. Only the stretch between `fromMeters` and
 * `toMeters` counts, and `penalty` (in meters, for a segment's bearing) lets
 * the caller prefer the side of the road the wearer is moving along.
 */
export function snapToLine(
  line: readonly Point[], cumulative: readonly number[], position: Point,
  fromMeters = 0, toMeters = Infinity, penalty: (bearingDeg: number) => number = () => 0,
): Snap | null {
  let best: Snap | null = null;
  let bestCost = Infinity;
  // Flat approximation around the position: fine at the length of a segment.
  const cosLat = Math.cos(position[1] * RADIANS);
  for (let i = 0; i + 1 < line.length; i++) {
    if (cumulative[i + 1]! < fromMeters) continue;
    if (cumulative[i]! > toMeters) break;
    const a = line[i]!;
    const b = line[i + 1]!;
    const ax = (a[0] - position[0]) * cosLat;
    const ay = a[1] - position[1];
    const dx = (b[0] - a[0]) * cosLat;
    const dy = b[1] - a[1];
    const lengthSq = dx * dx + dy * dy;
    if (lengthSq === 0) continue;
    const t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / lengthSq));
    const crossTrackMeters = Math.hypot(ax + t * dx, ay + t * dy) * METERS_PER_DEGREE;
    if (crossTrackMeters >= bestCost) continue;
    const bearingDeg = (Math.atan2(dx, dy) / RADIANS + 360) % 360;
    const cost = crossTrackMeters + penalty(bearingDeg);
    if (cost >= bestCost) continue;
    bestCost = cost;
    best = {
      point: [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])],
      alongMeters: cumulative[i]! + t * (cumulative[i + 1]! - cumulative[i]!),
      crossTrackMeters,
      bearingDeg,
    };
  }
  return best;
}

/** A line with fewer points that stays within `toleranceMeters` of the whole one. */
export function simplified(line: readonly Point[], toleranceMeters: number): Point[] {
  const keep = new Set([0, line.length - 1]);
  const spans: [number, number][] = [[0, line.length - 1]];
  for (let span = spans.pop(); span; span = spans.pop()) {
    const [from, to] = span;
    const chord = [line[from]!, line[to]!];
    let farthest = -1;
    let most = toleranceMeters;
    for (let i = from + 1; i < to; i++) {
      const meters = snapToLine(chord, [0, 0], line[i]!)?.crossTrackMeters ?? haversineMeters(chord[0]!, line[i]!);
      if (meters > most) [farthest, most] = [i, meters];
    }
    if (farthest < 0) continue;
    keep.add(farthest);
    spans.push([from, farthest], [farthest, to]);
  }
  return line.filter((_, i) => keep.has(i));
}

/** How sharply a line bends at a point along it, from the direction just before to just after. */
export function bendAt(line: readonly Point[], cumulative: readonly number[], atMeters: number, reachMeters: number): number {
  const here = pointAlong(line, cumulative, atMeters);
  const before = pointAlong(line, cumulative, atMeters - reachMeters);
  const after = pointAlong(line, cumulative, atMeters + reachMeters);
  if (haversineMeters(before, here) < 1 || haversineMeters(here, after) < 1) return 0;
  return turnDegrees(bearingDegrees(before, here), bearingDegrees(here, after));
}
