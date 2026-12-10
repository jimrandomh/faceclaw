import type { GrayImage, UiFont } from "../../graphics/image";
import { truncateText } from "../../graphics/textwrap";

export const FOLDER_BORDER_VALUE = 72;

const TITLE_INSET_X = 12;
const TITLE_VALUE = 220;

export function drawFolderFrame(image: GrayImage, panel: { x: number; y: number; width: number; height: number }): void {
  const { x, y, width, height } = panel;
  // The panel covers the top grid. Gray 0 is transparent on this plane.
  image.fillRect(x, y, width, height, 1);
  image.drawRect(x, y, width, height, FOLDER_BORDER_VALUE);
}

export function drawFolderTitle(image: GrayImage, font: UiFont, name: string, x: number, y: number, width: number): void {
  image.drawText(font, x + TITLE_INSET_X, y, truncateText(font, name, width - 2 * TITLE_INSET_X), TITLE_VALUE);
}
