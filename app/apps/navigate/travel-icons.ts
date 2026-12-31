import { renderIcon, renderSvgIcon, type IconName } from "../../graphics/icons";
import type { GrayImage } from "../../graphics/image";
import type { TravelMode } from "./route-types";
import type { Vehicle } from "./transit";

const open = '<svg viewBox="0 0 24 24" fill="none">';
/** Lucide icons, apart from the walker. */
const SVGS = {
  walk: `${open}<circle cx="13" cy="4" r="1.5"/><path d="M12.5 8 11 14l3.5 3L16 21.5M11 14l-1.5 4L6.5 21.5M12.5 8 9 9.5 7.5 13M12.5 8l2.5 3 3 1"/></svg>`,
  bus: `${open}<path d="M8 6v6M15 6v6M2 12h19.6M18 18h3s.5-1.7.8-2.8c.1-.4.2-.8.2-1.2s-.1-.8-.2-1.2l-1.4-5C20.1 6.8 19.1 6 18 6H4a2 2 0 0 0-2 2v10h3M9 18h5"/><circle cx="7" cy="18" r="2"/><circle cx="16" cy="18" r="2"/></svg>`,
  train: `${open}<rect width="16" height="16" x="4" y="3" rx="2"/><path d="M4 11h16M12 3v8M8 19l-2 3M18 22l-2-3M8 15h.01M16 15h.01"/></svg>`,
  ferry: `${open}<path d="M2 21c.6.5 1.2 1 2.5 1 2.5 0 2.5-2 5-2 1.3 0 1.9.5 2.5 1 .6.5 1.2 1 2.5 1 2.5 0 2.5-2 5-2 1.3 0 1.9.5 2.5 1M19 17l1.5-3L12 10l-8.5 4L5 17M19 13V7a2 2 0 0 0-2-2H7a2 2 0 0 0-2 2v6M12 10V3"/></svg>`,
  drive: `${open}<path d="M19 17h2c.6 0 1-.4 1-1v-3c0-.9-.7-1.7-1.5-1.9C18.7 10.6 16 10 16 10s-1.3-1.4-2.2-2.3c-.5-.4-1.1-.7-1.8-.7H5c-.6 0-1.1.4-1.4.9l-1.4 2.9A3.7 3.7 0 0 0 2 12v4c0 .6.4 1 1 1h2M9 17h6"/><circle cx="7" cy="17" r="2"/><circle cx="17" cy="17" r="2"/></svg>`,
  bike: `${open}<circle cx="18.5" cy="17.5" r="3.5"/><circle cx="5.5" cy="17.5" r="3.5"/><circle cx="15" cy="5" r="1"/><path d="M12 17.5V14l-3-3 4-3 2 3h2"/></svg>`,
  house: `${open}<path d="M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8"/><path d="M3 10a2 2 0 0 1 .709-1.528l7-5.999a2 2 0 0 1 2.582 0l7 5.999A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>`,
  heart: `${open}<path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"/></svg>`,
  search: `${open}<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>`,
  recent: `${open}<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/></svg>`,
  list: `${open}<path d="M3 6h.01M3 12h.01M3 18h.01M8 6h13M8 12h13M8 18h13"/></svg>`,
  stop: `${open}<path d="M18 6 6 18M6 6l12 12"/></svg>`,
  check: `${open}<path d="M20 6 9 17l-5-5"/></svg>`,
} as const;

export type TravelIcon = keyof typeof SVGS | IconName;

export const MODE_ICONS: Record<TravelMode, TravelIcon> = { walk: "walk", transit: "bus", drive: "drive", bike: "bike" };
export const VEHICLE_ICONS: Record<Vehicle, TravelIcon> = { bus: "bus", metro: "train", tram: "train", train: "train", ferry: "ferry" };

const FULL_VALUE = 255;
/** Icons at each brightness drawn so far: drawImage sources must be long-lived (the glasses cache them by content). */
const drawn = new Map<string, GrayImage | null>();

export function drawTravelIcon(image: GrayImage, name: TravelIcon, x: number, y: number, size: number, value: number): void {
  const key = `${name}:${size}:${value}`;
  let icon = drawn.get(key);
  if (icon === undefined) {
    const own = (SVGS as Record<string, string>)[name];
    const full = own ? renderSvgIcon(`navigate-${name}`, own, size) : renderIcon(name as IconName, size);
    icon = full?.dimmed(value / FULL_VALUE) ?? null;
    drawn.set(key, icon);
  }
  if (icon) image.drawImage(icon, Math.round(x), Math.round(y));
}
