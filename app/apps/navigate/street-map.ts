/**
 * A street map around the wearer from Mapbox, for those who set a token.
 * Fetched only when meaningfully stale: each picture is a download and a
 * full repaint of the glasses.
 */
import { GrayImage } from "../../graphics/image";
import { fetchStaticMapGray, isMapboxConfigured } from "../../native/mapbox";
import { haversineMeters } from "./geo";
import type { Point, TravelMode } from "./route-types";

const BEARING_BUCKET_DEG = 15;
/** Moved by this part of the map's size, it is fetched again. */
const MOVE_REFRESH_FRACTION = 0.15;
const RETRY_MS = 5_000;
const ZOOMS: Record<TravelMode, number> = { walk: 16.5, bike: 15.5, drive: 14.5, transit: 14.5 };
/** Mapbox zoom levels per step of the app's own zoom. */
const ZOOM_PER_STEP = 0.5;
const MAX_PATH_POINTS = 80;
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
    const isStale = key !== this.key || moved > Math.min(width, height) * metersPerPixel * MOVE_REFRESH_FRACTION;
    if (isStale && !this.busy && Date.now() >= this.retryAtMs) this.fetch(view, zoom, bearingDeg, key);
    return this.image?.width === width && this.image.height === height ? this.image : null;
  }

  private fetch(view: StreetView, zoom: number, bearingDeg: number, key: string): void {
    this.busy = true;
    const [longitude, latitude] = view.center;
    const path = thinned(view.path);
    fetchStaticMapGray({
      camera: { kind: "center", longitude, latitude, zoom, bearingDeg },
      width: view.width, height: view.height, routePath: path.length >= 2 ? path : undefined,
    }).then((image) => {
      level(image);
      Object.assign(this, { image, key, center: view.center, bearingDeg });
    }, () => {
      this.retryAtMs = Date.now() + RETRY_MS;
    }).finally(() => {
      this.busy = false;
      this.changed();
    });
  }
}

/** Every Nth point, ends included, to bound the request's length. */
function thinned(path: readonly Point[]): Point[] {
  if (path.length <= MAX_PATH_POINTS) return [...path];
  const step = (path.length - 1) / (MAX_PATH_POINTS - 1);
  return Array.from({ length: MAX_PATH_POINTS }, (_, i) => path[Math.round(i * step)]!);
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
