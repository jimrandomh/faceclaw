import { getDefaultSmallFont } from "../../graphics/ui-fonts";
import { truncateText } from "../../graphics/textwrap";
import { isAppHidden, setAppHidden } from "../../ui/hidden-apps";
import { drawToggleMenuItem, MenuLayer, type MenuItem } from "../../ui/menu";
import { WINDOW_MENU_LAYOUT } from "../../ui/window-menu";

/** Width a row's switch takes at its right edge, left clear of the app's name. */
const TOGGLE_WIDTH = 48;

/** One row per app, a switch each: on = hidden from the launcher and the app switcher. */
export function hiddenAppsMenu(apps: readonly { appId: string; label: string }[]): MenuLayer {
  const items: MenuItem[] = [...apps]
    .sort((a, b) => a.label.localeCompare(b.label))
    .map((app) => ({
      label: app.label,
      onSelect: () => setAppHidden(app.appId, !isAppHidden(app.appId)),
      render: ({ image, x, y, width, selected }) => {
        const font = getDefaultSmallFont();
        drawToggleMenuItem(image, font, x, y, width, truncateText(font, app.label, width - TOGGLE_WIDTH),
          isAppHidden(app.appId), selected, `hidden-app:${app.appId}`);
      },
    }));
  return new MenuLayer("Hidden apps", items, WINDOW_MENU_LAYOUT);
}
