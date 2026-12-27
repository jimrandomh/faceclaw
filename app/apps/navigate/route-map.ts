/** A map of nothing but the way: the route's line, its turns or stops, and the wearer. */
import type { GrayImage } from "../../graphics/image";
import { bearingDegrees, cumulativeMeters, haversineMeters, METERS_PER_DEGREE, pointAlong } from "./geo";
import type { Point, TravelMode } from "./route-types";
import { fillCircle, fillConvex, strokePath, type Dot } from "./stroke";
import type { TripLine } from "./trip";

const RADIANS = Math.PI / 180;
const LINE_WIDTH = 7;
const BEHIND_WIDTH = 4;
const MARK_RADIUS = 6;
const END_RADIUS = 9;
const VALUE_AHEAD = 200;
const VALUE_BEHIND = 60;
const VALUE_BRIGHT = 255;

/** Meters a pixel stands for when following the wearer. */
const FOLLOW_SCALE: Record<TravelMode, number> = { walk: 0.8, bike: 1.8, drive: 3.5, transit: 6 };
/** Each step in or out changes the scale by this much. */
const ZOOM_STEP = 1.5;
export const ZOOM_LIMIT = 4;
/** The wearer sits this far down the map, with the way ahead above. */
const WEARER_AT = 0.7;
/** The map points along the road this far ahead, in steps so it doesn't tremble. */
const LOOK_AHEAD_M = 40;
const BEARING_STEP_DEG = 5;
/** Room around a whole route. */
const FIT_MARGIN = 26;

export type Area = { x: number; y: number; width: number; height: number };
type Projection = (point: Point) => Dot;

/** Which way is up while following: along the road ahead. */
export function followBearing(line: TripLine): number {
  if (line.coordinates.length < 2) return 0;
  const cumulative = cumulativeMeters(line.coordinates);
  const here = pointAlong(line.coordinates, cumulative, line.alongMeters);
  const ahead = pointAlong(line.coordinates, cumulative, line.alongMeters + LOOK_AHEAD_M);
  if (haversineMeters(here, ahead) < 1) return 0;
  return Math.round(bearingDegrees(here, ahead) / BEARING_STEP_DEG) * BEARING_STEP_DEG;
}

/** The wearer in the middle, their way ahead pointing up. `headingDeg` is where they look, if known. */
export function paintFollowMap(image: GrayImage, area: Area, line: TripLine, mode: TravelMode, zoom: number, headingDeg: number | null): void {
  const center = line.position ?? line.coordinates[0];
  if (!center) return;
  const bearing = followBearing(line);
  const scale = FOLLOW_SCALE[mode] / ZOOM_STEP ** zoom;
  const cos = Math.cos(bearing * RADIANS);
  const sin = Math.sin(bearing * RADIANS);
  const cosLat = Math.cos(center[1] * RADIANS);
  const project: Projection = ([longitude, latitude]) => {
    const east = ((longitude - center[0]) * cosLat * METERS_PER_DEGREE) / scale;
    const north = ((latitude - center[1]) * METERS_PER_DEGREE) / scale;
    return [area.x + area.width / 2 + east * cos - north * sin, area.y + area.height * WEARER_AT - east * sin - north * cos];
  };
  paintLine(image, area, line, project);
  drawWearer(image, project(center), headingDeg === null ? 0 : headingDeg - bearing);
}

/** The whole way in view, north up. */
export function paintWholeMap(image: GrayImage, area: Area, line: TripLine): void {
  const all = line.position ? [...line.coordinates, line.position] : line.coordinates;
  if (all.length < 2) return;
  const longitudes = all.map((point) => point[0]);
  const latitudes = all.map((point) => point[1]);
  // Reduced over, not spread: a long route has more points than a call takes arguments.
  const least = (values: number[]): number => values.reduce((a, b) => Math.min(a, b));
  const most = (values: number[]): number => values.reduce((a, b) => Math.max(a, b));
  const [west, east, south, north] = [least(longitudes), most(longitudes), least(latitudes), most(latitudes)];
  const cosLat = Math.cos(((south + north) / 2) * RADIANS);
  const margin = FIT_MARGIN;
  const width = Math.max(1, (east - west) * cosLat * METERS_PER_DEGREE);
  const height = Math.max(1, (north - south) * METERS_PER_DEGREE);
  const scale = Math.max(width / (area.width - 2 * margin), height / (area.height - 2 * margin));
  const project: Projection = ([longitude, latitude]) => [
    area.x + area.width / 2 + ((longitude - (west + east) / 2) * cosLat * METERS_PER_DEGREE) / scale,
    area.y + area.height / 2 - ((latitude - (south + north) / 2) * METERS_PER_DEGREE) / scale,
  ];
  paintLine(image, area, line, project);
  if (line.position) fillWearerDot(image, project(line.position));
}

function paintLine(image: GrayImage, area: Area, line: TripLine, project: Projection): void {
  const { coordinates, alongMeters, marks } = line;
  if (coordinates.length < 2) return;
  const cumulative = cumulativeMeters(coordinates);
  const split = pointAlong(coordinates, cumulative, alongMeters);
  const behind = coordinates.filter((_, i) => cumulative[i]! < alongMeters);
  const ahead = coordinates.filter((_, i) => cumulative[i]! > alongMeters);
  strokeVisible(image, area, [...behind, split].map(project), BEHIND_WIDTH, VALUE_BEHIND);
  strokeVisible(image, area, [split, ...ahead].map(project), LINE_WIDTH, VALUE_AHEAD);
  for (const mark of marks) {
    const dot = project(mark);
    if (!isInside(area, dot, 0)) continue;
    fillCircle(image, dot, MARK_RADIUS, VALUE_BRIGHT);
    fillCircle(image, dot, MARK_RADIUS / 2, 0);
  }
  const end = project(coordinates[coordinates.length - 1]!);
  if (isInside(area, end, 0)) {
    fillCircle(image, end, END_RADIUS, VALUE_BRIGHT);
    fillCircle(image, end, END_RADIUS * 0.55, 0);
    fillCircle(image, end, END_RADIUS * 0.25, VALUE_BRIGHT);
  }
}

/** Points closer together than this on the glass draw as one. */
const MIN_STEP_PX = 2;

/** Only what shows: a cross-country route has thousands of points. */
function strokeVisible(image: GrayImage, area: Area, path: readonly Dot[], width: number, value: number): void {
  let from = path[0]!;
  path.forEach((to, i) => {
    if (i === 0 || (i < path.length - 1 && Math.hypot(to[0] - from[0], to[1] - from[1]) < MIN_STEP_PX)) return;
    const clipped = clip(area, from, to, width);
    if (clipped) strokePath(image, clipped, width, value);
    from = to;
  });
}

function isInside({ x, y, width, height }: Area, [px, py]: Dot, margin: number): boolean {
  return px >= x - margin && px <= x + width + margin && py >= y - margin && py <= y + height + margin;
}

/** The part of a segment within the area and a margin around it (Liang-Barsky). */
function clip({ x, y, width, height }: Area, a: Dot, b: Dot, margin: number): [Dot, Dot] | null {
  let [t0, t1] = [0, 1];
  const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
  const edges: [number, number][] = [
    [-dx, a[0] - (x - margin)], [dx, x + width + margin - a[0]], [-dy, a[1] - (y - margin)], [dy, y + height + margin - a[1]],
  ];
  for (const [p, q] of edges) {
    if (p === 0) {
      if (q < 0) return null;
    } else if (p < 0) t0 = Math.max(t0, q / p);
    else t1 = Math.min(t1, q / p);
  }
  if (t0 > t1) return null;
  return [[a[0] + t0 * dx, a[1] + t0 * dy], [a[0] + t1 * dx, a[1] + t1 * dy]];
}

const OVERLAP = 0.1;

/** The wearer's marker, pointing where they look; also used on top of a street map. */
export function drawWearer(image: GrayImage, [cx, cy]: Dot, angleDeg: number): void {
  const cos = Math.cos(angleDeg * RADIANS);
  const sin = Math.sin(angleDeg * RADIANS);
  const shape = (size: number): void => {
    const at = (x: number, y: number): Dot => [cx + size * (x * cos - y * sin), cy + size * (x * sin + y * cos)];
    // Two halves, for the notch at the back; they overlap so no seam shows between them.
    for (const side of [-1, 1]) {
      fillConvex(image, [at(-side * OVERLAP, -1 + OVERLAP), at(0, -1), at(side * 0.8, 0.9), at(-side * OVERLAP, 0.5)], size === outer ? 0 : VALUE_BRIGHT);
    }
  };
  const outer = 22;
  shape(outer);
  shape(15);
}

function fillWearerDot(image: GrayImage, dot: Dot): void {
  fillCircle(image, dot, 9, 0);
  fillCircle(image, dot, 6, VALUE_BRIGHT);
}
