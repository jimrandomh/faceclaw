import { GrayImage } from "../../graphics/image";
import { truncateText } from "../../graphics/textwrap";
import { getDefaultMediumFont, getDefaultSmallFont } from "../../graphics/ui-fonts";
import { errorMessage } from "../../native/spotify-player";
import type { SpotifyService } from "../../native/spotify-service";
import { ConfigSettingString } from "../../ui/dashboard-settings";
import { GESTURE_CLICK, GESTURE_DOUBLE_CLICK, gestureHints, type InputEvent } from "../../ui/gestures";
import { type Layer, type LayerActions, type LayerContext } from "../../ui/layers";
import { lineStep } from "../../ui/metrics";
import { SpotifyListLayer, type SpotifyListSource, type SpotifyRow } from "./list-layer";
import type { SpotifyPages } from "./pages";
import { drawIcon } from "./tinted-icon";

const RESULTS_PER_KIND = 5;
const ICON_SIZE = 48;
const GAP = 12;
const STATUS_VALUE = 150;
const QUERY_VALUE = 255;
const HINT_VALUE = 110;

/** What was last typed, so a mistyped search can be corrected. */
export const spotifySearchSetting = new ConfigSettingString({
  id: "spotify-search-query",
  label: "Search",
  storageKey: "music.spotify.searchQuery",
  defaultValue: "",
  editorTitle: "Search Spotify",
  glassesEditTitle: "Search Spotify",
  normalize: (value) => (value ?? "").replace(/\s+/g, " ").trim(),
});

/**
 * Search Spotify by typing on the phone, whose editor comes up with the page.
 * What it finds becomes a list with a way to search again at its end.
 *
 * Typed only: Spotify's developer policy rules out controlling it by voice.
 */
export class SpotifySearchLayer implements Layer {
  /** "idle" once the phone's editor was dismissed, or could not open (on iOS, with Faceclaw not in front). */
  private phase: "idle" | "typing" | "searching" | "results" = "idle";
  private query = "";
  private list: SpotifyListLayer | null = null;
  /** Only the latest search's answer counts. */
  private searchSerial = 0;

  constructor(
    private readonly service: SpotifyService,
    private readonly pages: SpotifyPages,
    private readonly actions: LayerActions,
    /** Take this page away: nothing was searched for. */
    private readonly close: () => void,
  ) {}

  /** Open the editor on the phone, for a new search. */
  type(): void {
    const serial = ++this.searchSerial;
    this.phase = "typing";
    void this.actions.startTextSettingsEdit([spotifySearchSetting], spotifySearchSetting.editorTitle, () => {
      if (serial !== this.searchSerial) return;
      const query = spotifySearchSetting.get();
      if (query) void this.search(query);
      else this.stopTyping();
    }, undefined, () => {
      if (serial === this.searchSerial) this.stopTyping();
    });
    this.actions.requestRender();
  }

  onRemoved(): void {
    this.stop();
  }

  get selectedRow(): SpotifyRow | null {
    return this.phase === "results" ? this.list?.selectedRow ?? null : null;
  }

  paint(ctx: LayerContext): GrayImage {
    if (this.phase === "results" && this.list) return this.list.paint(ctx);
    const small = getDefaultSmallFont();
    const medium = getDefaultMediumFont();
    const { width, height, padding } = ctx.stack.getBaseSize();
    const image = new GrayImage(width, height, 0);
    const textWidth = width - padding.left - padding.right;
    const searching = this.phase === "searching";
    const query = searching ? truncateText(medium, this.query, textWidth) : "";
    const hintY = height - padding.bottom - small.lineHeight;
    const contentHeight = ICON_SIZE + GAP + lineStep(small) + (query ? lineStep(medium) : 0);
    let y = padding.top + Math.max(0, Math.round((hintY - padding.top - contentHeight) / 2));
    const center = (contentWidth: number) => Math.round((width - contentWidth) / 2);
    drawIcon(image, "search", ICON_SIZE, center(ICON_SIZE), y, QUERY_VALUE);
    y += ICON_SIZE + GAP;
    const status = truncateText(small, searching ? "Searching..." : "Type on your phone, with Faceclaw open there.", textWidth);
    image.drawText(small, center(small.measureText(status)), y, status, STATUS_VALUE);
    if (query) image.drawText(medium, center(medium.measureText(query)), y + lineStep(small), query, QUERY_VALUE);
    const hint = gestureHints([...(this.phase === "idle" ? [[GESTURE_CLICK, "type"] as [string, string]] : []), [GESTURE_DOUBLE_CLICK, "back"]]);
    image.drawText(small, center(small.measureText(hint)), hintY, hint, HINT_VALUE);
    return image;
  }

  async handleInput(event: InputEvent, ctx: LayerContext): Promise<void> {
    if (this.phase === "results" && this.list) await this.list.handleInput(event, ctx);
    else if (event.type === "double-click") this.back();
    else if (event.type === "click" && this.phase === "idle") this.type();
  }

  private stopTyping(): void {
    this.phase = "idle";
    this.actions.requestRender();
  }

  /** Changing one's mind about searching again keeps the results. */
  private back(): void {
    this.stop();
    if (this.list) this.phase = "results";
    else this.close();
    this.actions.requestRender();
  }

  /** Drop the search under way, typed or sent. */
  private stop(): void {
    this.searchSerial++;
    if (this.phase === "typing") void this.actions.endTextSettingEdit();
  }

  private async search(query: string): Promise<void> {
    const serial = ++this.searchSerial;
    this.query = query;
    this.phase = "searching";
    this.actions.requestRender();
    let rows: SpotifyRow[] = [];
    let error = "";
    try {
      rows = await this.find(query);
    } catch (reason) {
      error = errorMessage(reason);
    }
    if (serial !== this.searchSerial) return;
    // A new list, so the selection starts at the best match.
    this.list = new SpotifyListLayer(this.source(rows, error), () => this.service.player.snapshot().notice ?? "");
    this.phase = "results";
    this.actions.requestRender();
  }

  private async find(query: string): Promise<SpotifyRow[]> {
    const found = await this.service.client.search(query, ["track", "artist", "album", "playlist"], RESULTS_PER_KIND);
    const page = (mediaId: string, title: string, subtitle: string) =>
      this.pages.libraryRow({ mediaId, title, subtitle, browsable: true, playable: true });
    return [
      ...this.pages.songRows(found.tracks),
      ...found.artists.map((artist) => page(`artist:${artist.id}`, artist.name, "Artist")),
      ...found.albums.map((album) => page(`album:${album.id}`, album.name, `Album, ${album.artists}`)),
      // Spotify lists a playlist's songs only to its owner; any can be played whole.
      ...found.playlists.map((playlist) => this.pages.playableRow(playlist.uri, playlist.name, "Playlist")),
    ];
  }

  private source(results: SpotifyRow[], error: string): SpotifyListSource {
    const title = error || (results.length ? this.query : `Nothing found for "${this.query}"`);
    const rows: SpotifyRow[] = [
      ...results,
      { key: "again", title: "Search again", icon: "search", onSelect: () => this.type() },
    ];
    return { title, empty: "", rows: () => rows, error: () => "", load: () => {} };
  }
}
