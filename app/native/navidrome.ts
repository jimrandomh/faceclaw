import { Utils } from "@nativescript/core";
import { fetchTextWithUserAgent } from "../util/http";
import { navidromePasswordSetting, navidromeUrlSetting, navidromeUserSetting } from "../ui/dashboard-settings";
import { NavidromeLibrary } from "./navidrome-library";
import { openUrlOnPhone } from "./open-url";

const REQUEST_TIMEOUT_MS = 10_000;

/** The configured Navidrome server's library, shared by the Android and iOS browse bridges. */
export const navidromeLibrary = new NavidromeLibrary({
  config: () => ({
    url: navidromeUrlSetting.get(),
    user: navidromeUserSetting.get(),
    password: navidromePasswordSetting.get(),
  }),
  fetchText: async (url) => {
    try {
      const response = await fetchTextWithUserAgent(url, { timeoutMs: REQUEST_TIMEOUT_MS });
      return { status: response.status, body: await response.text() };
    } catch {
      // A platform error may include the full authenticated URL.
      return null;
    }
  },
  // NativeScript's Android openUrl logs the entire URL on launch failure.
  // On iOS wait for the completion handler to confirm the launch.
  openStream: (url) => global.isAndroid ? openUrlOnPhone(url, "player") : Utils.openUrlAsync(url),
});
