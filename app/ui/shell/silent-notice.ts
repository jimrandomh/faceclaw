import { renderIcon } from "../../graphics/icons";
import { GrayImage } from "../../graphics/image";
import type { Plane } from "../../graphics/plane";
import { getDefaultMediumFont } from "../../graphics/ui-fonts";
import { LayerStack } from "../layers";
import { minWindowHeight, minWindowTop, screenHeight, screenWidth } from "./geometry";

/** How long "Silent mode" (or its end) shows. */
export const SILENT_NOTICE_MS = 1500;

const ICON_SIZE = 48;
const ICON_TEXT_GAP = 14;
const TEXT_GRAY = 220;
/** 0 is transparent: 1 is the black that hides what is under it (see Plane). */
const BLACK = 1;
/** The black behind the notice goes out in bands: a full screen is over the size of one shell surface (encodeShellScene). */
const BAND_HEIGHT = 160;

const bandKeys: number[] = [];

/** The whole screen black, over everything under it. */
function blackScreenPlanes(): Plane[] {
  const width = screenWidth(), height = screenHeight();
  const planes: Plane[] = [];
  for (let y = 0; y < height; y += BAND_HEIGHT) {
    const image = new GrayImage(width, Math.min(BAND_HEIGHT, height - y), BLACK);
    planes.push({ image, x: 0, y, shellKey: (bandKeys[planes.length] ??= LayerStack.allocateShellKey()) });
  }
  return planes;
}

/** The whole screen black, but for the icon and a few words in the middle of the window band. */
export function silentNoticePlanes(silent: boolean): Plane[] {
  const width = screenWidth();
  const planes = blackScreenPlanes();
  const icon = renderIcon(silent ? "moon" : "sun", ICON_SIZE);
  const font = getDefaultMediumFont();
  const text = silent ? "Silent mode" : "Silent mode off";
  const top = Math.round(minWindowTop() + (minWindowHeight() - ICON_SIZE - ICON_TEXT_GAP - font.lineHeight) / 2);
  // Drawn into every band it touches; what falls outside one is clipped.
  for (const { image, y } of planes) {
    if (icon && top - y < image.height && top + icon.height > y) {
      image.drawImage(icon, Math.round((width - icon.width) / 2), top - y);
    }
    const textY = top + ICON_SIZE + ICON_TEXT_GAP - y;
    if (textY < image.height && textY + font.lineHeight > 0) {
      image.drawText(font, Math.round((width - font.measureText(text)) / 2), textY, text, TEXT_GRAY);
    }
  }
  return planes;
}
