import { wrapText } from "../graphics/textwrap";
import { getDefaultSmallFont } from "../graphics/ui-fonts";
import { MENU_ROW_INSET, MENU_ROW_TEXT_INSET, type MenuItem } from "./menu";
import { LIST_ROW_TEXT_INSET } from "./metrics";
import { WINDOW_MENU_LAYOUT } from "./window-menu";

/** Dimmer than the choices below it, bright enough to read. */
const TEXT_ROW_VALUE = 140;
const SELECTED_TEXT_ROW_VALUE = 255;

/**
 * Rows of text to read before choosing (a command to approve, an address),
 * wrapped to a floating menu's width. The highlight goes through them, so that
 * long text can be scrolled to its end and a tap right after the menu opens
 * lands on text, which ignores it, and not on the first choice.
 */
export function menuTextRows(text: string): MenuItem[] {
  const width = WINDOW_MENU_LAYOUT.width - 2 * (MENU_ROW_INSET + MENU_ROW_TEXT_INSET);
  return wrapText(getDefaultSmallFont(), text, width, { breakLongWords: true }).map((label) => ({
    label,
    disabled: true,
    onSelect: () => {},
    render: ({ image, x, y, selected }) => {
      image.drawText(getDefaultSmallFont(), x, y + LIST_ROW_TEXT_INSET, label, selected ? SELECTED_TEXT_ROW_VALUE : TEXT_ROW_VALUE);
    },
  }));
}
