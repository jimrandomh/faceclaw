import { navidromePasswordSetting, navidromeUrlSetting, navidromeUserSetting, textSettingMenuItem } from "../../ui/dashboard-settings";
import { openSettingsSubMenu } from "../../ui/dashboard/settings-panel";
import { submenuItem, type MenuItem } from "../../ui/menu";

/** The Music app menu's Navidrome row: the server's address and login. Once all three are set, Browse library lists it. */
export function navidromeMenuItem(): MenuItem {
  return submenuItem("Navidrome", (ctx) => {
    openSettingsSubMenu(ctx, "Navidrome", [
      textSettingMenuItem(navidromeUrlSetting),
      textSettingMenuItem(navidromeUserSetting),
      textSettingMenuItem(navidromePasswordSetting),
    ]);
  }, { description: "Browse your Navidrome music server's library from the Music app." });
}
