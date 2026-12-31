/**
 * A street map around the wearer from Mapbox, for those who set a token.
 * Fetched only when meaningfully stale: each picture is a download and a
 * full repaint of the glasses.
 */
import { GrayImage } from "../../graphics/image";
import { fetchStaticMapGray, isMapboxConfigured } from "../../native/mapbox";
import { cumulativeMeters, haversineMeters, simplified, snapToLine } from "./geo";
import type { Point, TravelMode } from "./route-types";

const BEARING_BUCKET_DEG = 15;
/** Moved by this part of the map's size, it is fetched again. */
const MOVE_REFRESH_FRACTION = 0.15;
/** Moved less than that but at all, it is fetched again at this age. */
const MOVING_REFRESH_MS = 5_000;
const MOVING_MIN_METERS = 10;
const RETRY_MS = 5_000;
const ZOOMS: Record<TravelMode, number> = { walk: 16.5, bike: 15.5, drive: 14.5, transit: 14.5 };
/** Mapbox zoom levels per step of the app's own zoom. */
const ZOOM_PER_STEP = 0.5;
/** Bounds the length of the request, which Mapbox caps at 8 KB. */
const MAX_PATH_POINTS = 200;
/** The route is sent this much further than the picture shows, in parts of its half diagonal. */
const PATH_REACH = 1.2;
/** Ground covered by a pixel at zoom 0 on the equator, for a 256 px world. */
const METERS_PER_PIXEL_ZOOM_0 = 156_543.03392;
/** A land color darker than this becomes black; a brighter one isn't land. */
const MAX_BLACK_POINT = 64;
const CONTRAST = 1.7;

export type StreetView = {
  center: Point; bearingDeg: number; mode: TravelMode; zoom: number; width: number; height: number;
  /** The route ahead, or nothing. */
  path: readonly Point[];
};

export class StreetMap {
  private image: GrayImage | null = null;
  private key = "";
  private center: Point | null = null;
  private fetchedAtMs = 0;
  private busy = false;
  private retryAtMs = 0;
  /** Up on the current picture. */
  bearingDeg = 0;

  constructor(private readonly changed: () => void) {}

  get isAvailable(): boolean {
    return isMapboxConfigured();
  }

  /** The latest picture for this view, asking for a new one when it is out of date. Null until the first arrives. */
  show(view: StreetView): GrayImage | null {
    if (!this.isAvailable) return null;
    const bearingDeg = Math.round(view.bearingDeg / BEARING_BUCKET_DEG) * BEARING_BUCKET_DEG;
    const zoom = ZOOMS[view.mode] + view.zoom * ZOOM_PER_STEP;
    const { width, height } = view;
    const last = view.path[view.path.length - 1];
    const key = `${zoom}|${bearingDeg}|${width}x${height}|${last ?? ""}`;
    const metersPerPixel = (METERS_PER_PIXEL_ZOOM_0 * Math.cos((view.center[1] * Math.PI) / 180)) / 2 ** zoom;
    const moved = this.center ? haversineMeters(this.center, view.center) : Infinity;
    const now = Date.now();
    const isStale = key !== this.key || moved > Math.min(width, height) * metersPerPixel * MOVE_REFRESH_FRACTION
      || (moved > MOVING_MIN_METERS && now - this.fetchedAtMs > MOVING_REFRESH_MS);
    if (isStale && !this.busy && now >= this.retryAtMs) this.fetch(view, zoom, bearingDeg, key, metersPerPixel);
    return this.image?.width === width && this.image.height === height ? this.image : null;
  }

  private fetch(view: StreetView, zoom: number, bearingDeg: number, key: string, metersPerPixel: number): void {
    this.busy = true;
    const [longitude, latitude] = view.center;
    const path = pathInView(view, metersPerPixel);
    fetchStaticMapGray({
      camera: { kind: "center", longitude, latitude, zoom, bearingDeg },
      width: view.width, height: view.height, routePath: path.length >= 2 ? path : undefined,
    }).then((image) => {
      level(image);
      Object.assign(this, { image, key, center: view.center, bearingDeg, fetchedAtMs: Date.now() });
    }, () => {
      this.retryAtMs = Date.now() + RETRY_MS;
    }).finally(() => {
      this.busy = false;
      this.changed();
    });
  }
}

/** The route around the wearer as far as the picture reaches, without the points that make no difference in it. */
function pathInView({ path, center, width, height }: StreetView, metersPerPixel: number): Point[] {
  const cumulative = cumulativeMeters(path);
  const here = snapToLine(path, cumulative, center)?.alongMeters;
  if (here === undefined) return [];
  const reach = (Math.hypot(width, height) / 2) * metersPerPixel * PATH_REACH;
  const isOutside = (point: Point): boolean => haversineMeters(center, point) > reach;
  let to = cumulative.findIndex((meters) => meters >= here);
  let from = Math.max(0, to - 1);
  while (from > 0 && !isOutside(path[from]!)) from--;
  while (to < path.length - 1 && !isOutside(path[to]!)) to++;
  const part = path.slice(from, to + 1);
  let tolerance = metersPerPixel;
  let line = simplified(part, tolerance);
  while (line.length > MAX_PATH_POINTS) line = simplified(part, tolerance *= 2);
  return line;
}

/** The most common tone is land: make it black, and stretch the rest so roads survive 16 shades. */
function level(image: GrayImage): void {
  const histogram = new Uint32Array(256);
  for (const value of image.pixels) histogram[value]!++;
  let black = histogram.indexOf(Math.max(...histogram));
  if (black > MAX_BLACK_POINT) black = 0;
  for (let i = 0; i < image.pixels.length; i++) {
    image.pixels[i] = Math.min(255, Math.max(0, Math.round((image.pixels[i]! - black) * CONTRAST)));
  }
}
