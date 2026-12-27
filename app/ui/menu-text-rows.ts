import { clampLines, wrapText } from "../graphics/textwrap";
import { getDefaultSmallFont } from "../graphics/ui-fonts";
import { MENU_ROW_INSET, MENU_ROW_TEXT_INSET, type MenuItem } from "./menu";
import { WINDOW_MENU_LAYOUT } from "./window-menu";

const MAX_ROWS = 4;

/**
 * Rows of text to read before choosing (a command to approve, an address),
 * wrapped to a floating menu's width. The highlight skips them.
 */
export function menuTextRows(text: string): MenuItem[] {
  const font = getDefaultSmallFont();
  const width = WINDOW_MENU_LAYOUT.width - 2 * (MENU_ROW_INSET + MENU_ROW_TEXT_INSET);
  const lines = clampLines(font, wrapText(font, text, width, { breakLongWords: true }), MAX_ROWS, width);
  return lines.map((label) => ({ label, heading: true, onSelect: () => {} }));
}
