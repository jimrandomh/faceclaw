import type { MenuBox } from "../../ui/menu-core";
import type { Viewport } from "../../ui/viewport";

const PANEL_INSET_X = 12;
const PANEL_INSET_Y = 14;
const BORDER = 1;
const TITLE_Y = BORDER + 8;
const TITLE_GAP = 6;
const GRID_PAD_X = 6;
const GRID_PAD_BOTTOM = 6;

export type LauncherFolderLayout = {
  panel: { x: number; y: number; width: number; height: number };
  box: MenuBox;
  titleY: number;
};

export function layoutLauncherFolder(
  { width, height, padding }: Viewport,
  { rows, rowHeight, lineHeight }: { rows: number; rowHeight: number; lineHeight: number },
): LauncherFolderLayout {
  const panelWidth = Math.max(1, width - padding.left - padding.right - 2 * PANEL_INSET_X);
  const gridTop = TITLE_Y + lineHeight + TITLE_GAP;
  const wantedHeight = gridTop + rows * rowHeight + GRID_PAD_BOTTOM + BORDER;
  const panelHeight = Math.max(1, Math.min(wantedHeight, height - 2 * PANEL_INSET_Y));
  const panel = {
    x: padding.left + PANEL_INSET_X,
    y: Math.max(0, ((height - panelHeight) / 2) | 0),
    width: panelWidth,
    height: panelHeight,
  };
  // A clipped row reaches the bottom border. The last full row has padding.
  const box: MenuBox = {
    x: panel.x + BORDER + GRID_PAD_X,
    y: panel.y + gridTop,
    width: Math.max(1, panelWidth - 2 * (BORDER + GRID_PAD_X)),
    height: Math.max(1, panelHeight - gridTop - BORDER),
    padBottom: GRID_PAD_BOTTOM,
  };
  return { panel, box, titleY: TITLE_Y };
}
