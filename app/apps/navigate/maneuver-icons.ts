/** The arrows of turn-by-turn guidance, drawn at any size. */
import type { GrayImage } from "../../graphics/image";
import type { Turn } from "./route-types";
import { fillCircle, fillConvex, strokePath, type Dot } from "./stroke";

/** All lengths are fractions of the arrow's box. */
const LINE_WIDTH = 0.13;
const HEAD_LENGTH = 0.3;
const HEAD_HALF_WIDTH = 0.21;
/** The road before the turn, and after it up to the arrow's tip. */
const STEM_LENGTH = 0.5;
const EXIT_LENGTH = 0.46;
const STRAIGHT_LENGTH = 0.9;
/** How much of the corner is rounded off, and in how many pieces. */
const CORNER = 0.15;
const CURVE_STEPS = 10;
const RADIANS = Math.PI / 180;

/** Degrees the road bends at the turn; right is positive. */
const BENDS: Partial<Record<Turn, number>> = {
  "slight-left": -45, left: -90, "sharp-left": -135, "slight-right": 45, right: 90, "sharp-right": 135,
};

/** Draw the arrow for a turn centered in a size x size box at (x, y). */
export function drawTurn(image: GrayImage, x: number, y: number, size: number, turn: Turn, value: number): void {
  if (turn === "arrive") drawPin(image, x, y, size, value);
  else if (turn === "roundabout") drawRoundabout(image, x, y, size, value);
  else if (turn === "stairs") drawStairs(image, x, y, size, value);
  else drawArrow(image, x, y, size, turn === "uturn" ? uturnPath() : bendPath(BENDS[turn] ?? 0), value);
}

/** Up the road, around the bend, and on: in box fractions from the bend. */
function bendPath(bendDeg: number): Dot[] {
  if (bendDeg === 0) return [[0, STRAIGHT_LENGTH], [0, 0]];
  const out: Dot = [Math.sin(bendDeg * RADIANS), -Math.cos(bendDeg * RADIANS)];
  const path: Dot[] = [[0, STEM_LENGTH]];
  for (let i = 0; i <= CURVE_STEPS; i++) {
    // A quadratic curve with the bend itself as its control point.
    const t = i / CURVE_STEPS;
    const before = (1 - t) ** 2 * CORNER;
    const after = t ** 2 * CORNER;
    path.push([out[0] * after, before + out[1] * after]);
  }
  path.push([out[0] * EXIT_LENGTH, out[1] * EXIT_LENGTH]);
  return path;
}

const UTURN_RADIUS = 0.19;
const UTURN_LEG = 0.55;
const UTURN_EXIT = 0.4;

function uturnPath(): Dot[] {
  const path: Dot[] = [[UTURN_RADIUS, UTURN_LEG]];
  for (let i = 0; i <= CURVE_STEPS; i++) {
    const angle = (i / CURVE_STEPS) * Math.PI;
    path.push([UTURN_RADIUS * Math.cos(angle), -UTURN_RADIUS * Math.sin(angle)]);
  }
  path.push([-UTURN_RADIUS, UTURN_EXIT]);
  return path;
}

function drawArrow(image: GrayImage, x: number, y: number, size: number, path: readonly Dot[], value: number): void {
  // Centered by what is drawn, so every arrow sits in the middle of its box.
  const tip = path[path.length - 1]!;
  const [hx, hy] = path[path.length - 2]!;
  const angle = Math.atan2(tip[1] - hy, tip[0] - hx);
  const along: Dot = [Math.cos(angle), Math.sin(angle)];
  const neck: Dot = [tip[0] - along[0] * HEAD_LENGTH, tip[1] - along[1] * HEAD_LENGTH];
  const wing = (side: number): Dot => [neck[0] - side * along[1] * HEAD_HALF_WIDTH, neck[1] + side * along[0] * HEAD_HALF_WIDTH];
  const head: Dot[] = [tip, wing(1), wing(-1)];
  const all = [...path, ...head];
  const middle = (axis: 0 | 1): number => (Math.min(...all.map((dot) => dot[axis])) + Math.max(...all.map((dot) => dot[axis]))) / 2;
  const [mx, my] = [middle(0), middle(1)];
  const place = ([px, py]: Dot): Dot => [x + size * (0.5 + px - mx), y + size * (0.5 + py - my)];
  // The line stops inside the head, whose tip stays sharp.
  const overlap = HEAD_LENGTH * 0.8;
  const line = [...path.slice(0, -1), [tip[0] - along[0] * overlap, tip[1] - along[1] * overlap] as Dot];
  strokePath(image, line.map(place), size * LINE_WIDTH, value);
  fillConvex(image, head.map(place), value);
}

/** Center and radius of the roundabout's ring in its box, for the exit's number. */
export const ROUNDABOUT_CENTER: Dot = [0.5, 0.7];
/** Small enough to leave a stretch of road between the ring and the arrow's head. */
const ROUNDABOUT_RADIUS = 0.23;
const RING_STEPS = 32;

function drawRoundabout(image: GrayImage, x: number, y: number, size: number, value: number): void {
  const [cx, cy] = [x + size * ROUNDABOUT_CENTER[0], y + size * ROUNDABOUT_CENTER[1]];
  const ring = Array.from({ length: RING_STEPS + 1 }, (_, i): Dot => {
    const angle = (i / RING_STEPS) * 2 * Math.PI;
    return [cx + size * ROUNDABOUT_RADIUS * Math.cos(angle), cy + size * ROUNDABOUT_RADIUS * Math.sin(angle)];
  });
  strokePath(image, ring, size * LINE_WIDTH * 0.8, value);
  const top = cy - size * ROUNDABOUT_RADIUS;
  fillConvex(image, [[cx, y + size * 0.02], [cx + size * HEAD_HALF_WIDTH, y + size * HEAD_LENGTH], [cx - size * HEAD_HALF_WIDTH, y + size * HEAD_LENGTH]], value);
  strokePath(image, [[cx, top], [cx, y + size * HEAD_LENGTH * 0.8]], size * LINE_WIDTH, value);
}

const STAIR_STEPS = 4;

function drawStairs(image: GrayImage, x: number, y: number, size: number, value: number): void {
  const step = 0.8 / STAIR_STEPS;
  const path: Dot[] = [[x + size * 0.1, y + size * 0.9]];
  for (let i = 1; i <= STAIR_STEPS; i++) {
    const rise = y + size * (0.9 - i * step);
    path.push([x + size * (0.1 + (i - 1) * step), rise], [x + size * (0.1 + i * step), rise]);
  }
  strokePath(image, path, size * LINE_WIDTH * 0.8, value);
}

function drawPin(image: GrayImage, x: number, y: number, size: number, value: number): void {
  const center: Dot = [x + size * 0.5, y + size * 0.36];
  const radius = size * 0.3;
  fillConvex(image, [[center[0] - radius * 0.93, center[1] + radius * 0.38], [center[0] + radius * 0.93, center[1] + radius * 0.38],
    [center[0], y + size * 0.96]], value);
  fillCircle(image, center, radius, value);
  fillCircle(image, center, radius * 0.42, 0);
}
