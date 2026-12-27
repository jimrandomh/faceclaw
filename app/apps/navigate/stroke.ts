/** Smooth lines and shapes: at arrow size, and on a map, stepped edges are what makes a drawing look cheap. */
import type { GrayImage } from "../../graphics/image";

export type Dot = [number, number];

function blend(image: GrayImage, x: number, y: number, value: number, coverage: number): void {
  if (coverage <= 0) return;
  const index = y * image.width + x;
  const amount = Math.min(1, coverage);
  image.pixels[index] = Math.round(image.pixels[index]! * (1 - amount) + value * amount);
}

/** Every pixel of a box that lies in the image. */
function eachPixel(image: GrayImage, x0: number, y0: number, x1: number, y1: number, visit: (x: number, y: number) => void): void {
  const right = Math.min(image.width - 1, Math.ceil(x1));
  const bottom = Math.min(image.height - 1, Math.ceil(y1));
  for (let y = Math.max(0, Math.floor(y0)); y <= bottom; y++) {
    for (let x = Math.max(0, Math.floor(x0)); x <= right; x++) visit(x, y);
  }
}

/** A line through the points with round ends and joints. */
export function strokePath(image: GrayImage, points: readonly Dot[], width: number, value: number): void {
  const radius = width / 2;
  const reach = radius + 1;
  for (let i = 1; i < points.length; i++) {
    const [ax, ay] = points[i - 1]!;
    const [bx, by] = points[i]!;
    const dx = bx - ax;
    const dy = by - ay;
    const lengthSq = dx * dx + dy * dy;
    eachPixel(image, Math.min(ax, bx) - reach, Math.min(ay, by) - reach, Math.max(ax, bx) + reach, Math.max(ay, by) + reach, (x, y) => {
      const t = lengthSq ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / lengthSq)) : 0;
      blend(image, x, y, value, radius + 0.5 - Math.hypot(x - ax - t * dx, y - ay - t * dy));
    });
  }
}

export function fillCircle(image: GrayImage, [cx, cy]: Dot, radius: number, value: number): void {
  eachPixel(image, cx - radius - 1, cy - radius - 1, cx + radius + 1, cy + radius + 1, (x, y) =>
    blend(image, x, y, value, radius + 0.5 - Math.hypot(x - cx, y - cy)));
}

/** A shape without dents, its corners given in either direction. */
export function fillConvex(image: GrayImage, corners: readonly Dot[], value: number): void {
  const xs = corners.map(([x]) => x);
  const ys = corners.map(([, y]) => y);
  let area = 0;
  corners.forEach(([x, y], i) => {
    const [nx, ny] = corners[(i + 1) % corners.length]!;
    area += x * ny - nx * y;
  });
  const side = area < 0 ? -1 : 1;
  eachPixel(image, Math.min(...xs) - 1, Math.min(...ys) - 1, Math.max(...xs) + 1, Math.max(...ys) + 1, (x, y) => {
    let inside = Infinity;
    for (let i = 0; i < corners.length; i++) {
      const [ax, ay] = corners[i]!;
      const [bx, by] = corners[(i + 1) % corners.length]!;
      const length = Math.hypot(bx - ax, by - ay) || 1;
      inside = Math.min(inside, (side * ((bx - ax) * (y - ay) - (by - ay) * (x - ax))) / length);
    }
    blend(image, x, y, value, inside + 0.5);
  });
}
