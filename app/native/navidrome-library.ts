import type { MediaBrowseItem, MediaBrowserApp, MediaBrowserBridge } from "./media-types";
import {
  isNavidromeConfigured,
  listRequest,
  NAVIDROME_APP,
  NAVIDROME_PACKAGE,
  NAVIDROME_ROOT_ROWS,
  navidromeErrorText,
  parseListing,
  parseSubsonicReply,
  randomSalt,
  songId,
  subsonicUrl,
  type NavidromeConfig,
  type NavidromeError,
} from "./navidrome-model";

const ROOT_ID = "root";

export type NavidromeDeps = {
  config(): NavidromeConfig;
  /** One request's status and body, or null when the server can't be reached. */
  fetchText(url: string): Promise<{ status: number; body: string } | null>;
  /** Hand a stream URL to the phone's default player. */
  openStream(url: string): boolean | Promise<boolean>;
  salt?: () => string;
};

/**
 * A Navidrome server's library (Subsonic API) as a browse tree:
 *
 *   root -> recently added | recently played | artists | albums
 *   artist:<id> -> albums;  album:<id> -> songs;  song:<id> -> plays
 *
 * Playing a song opens its stream in the phone's default player, which only
 * works while Android lets Faceclaw start an app (the screen on).
 */
export class NavidromeLibrary implements MediaBrowserBridge {
  private connected = false;
  /** Bumped on every connect/disconnect; answers to older requests are dropped. */
  private generation = 0;

  constructor(private readonly deps: NavidromeDeps) {}

  listBrowsableApps(): MediaBrowserApp[] {
    return isNavidromeConfigured(this.deps.config()) ? [NAVIDROME_APP] : [];
  }

  async connect(app: MediaBrowserApp): Promise<string> {
    this.disconnect();
    if (app.packageName !== NAVIDROME_PACKAGE) throw new Error("Not a Navidrome library");
    if (!isNavidromeConfigured(this.deps.config())) throw new Error(navidromeErrorText("not-configured"));
    const generation = this.generation;
    const reply = await this.call("ping", {});
    if (generation !== this.generation) throw new Error("Disconnected");
    if (reply.error) throw new Error(navidromeErrorText(reply.error));
    this.connected = true;
    return ROOT_ID;
  }

  async browse(parentId: string): Promise<MediaBrowseItem[]> {
    if (!this.connected) throw new Error("Not connected");
    if (parentId === ROOT_ID) return [...NAVIDROME_ROOT_ROWS];
    const request = listRequest(parentId);
    if (!request) return [];
    const generation = this.generation;
    const reply = await this.call(request.endpoint, request.params);
    if (generation !== this.generation) throw new Error("Disconnected");
    if (reply.error) throw new Error(navidromeErrorText(reply.error));
    return parseListing(parentId, reply.value);
  }

  async playFromMediaId(mediaId: string): Promise<boolean> {
    const id = this.connected ? songId(mediaId) : null;
    if (!id) return false;
    try {
      const salt = (this.deps.salt ?? randomSalt)();
      return await this.deps.openStream(subsonicUrl(this.deps.config(), "stream", salt, { id }));
    } catch {
      // Never propagate a platform error containing the signed stream URL.
      return false;
    }
  }

  disconnect(): void {
    this.connected = false;
    this.generation++;
  }

  private async call(
    endpoint: string,
    params: Record<string, string | number>,
  ): Promise<{ value: Record<string, unknown>; error: null } | { value: null; error: NavidromeError }> {
    const salt = (this.deps.salt ?? randomSalt)();
    const response = await this.deps.fetchText(subsonicUrl(this.deps.config(), endpoint, salt, params));
    if (!response) return { value: null, error: "unreachable" };
    if (response.status < 200 || response.status >= 300) {
      return { value: null, error: response.status === 401 || response.status === 403 ? "unauthorized" : "server" };
    }
    return parseSubsonicReply(response.body);
  }
}
