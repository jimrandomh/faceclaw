import { renderIcon, type IconName } from "../../graphics/icons";
import type { GrayImage } from "../../graphics/image";

const FULL_VALUE = 255;

/** Icons at each brightness drawn so far: drawImage sources must be long-lived (the glasses cache them by content). */
const tinted = new Map<string, GrayImage | null>();

/** Draw an icon with its brightest pixels at `value`. */
export function drawIcon(image: GrayImage, name: IconName, size: number, x: number, y: number, value: number): void {
  const key = `${name}:${size}:${value}`;
  let icon = tinted.get(key);
  if (icon === undefined) {
    icon = renderIcon(name, size)?.dimmed(value / FULL_VALUE) ?? null;
    tinted.set(key, icon);
  }
  if (icon) image.drawImage(icon, Math.round(x + (size - icon.width) / 2), Math.round(y + (size - icon.height) / 2));
}
