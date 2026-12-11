import { Utils } from "@nativescript/core";
import { fetchTextWithUserAgent } from "../util/http";
import { navidromePasswordSetting, navidromeUrlSetting, navidromeUserSetting } from "../ui/dashboard-settings";
import { NavidromeLibrary } from "./navidrome-library";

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
    } catch (error) {
      // The request URL carries the login token, so only the failure's kind is logged.
      console.warn(`navidrome request failed: ${error instanceof Error ? error.name : "error"}`);
      return null;
    }
  },
  openStream: (url) => {
    Utils.openUrl(url);
  },
});
