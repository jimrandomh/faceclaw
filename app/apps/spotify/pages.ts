import type { SpotifyLibraryRow } from "../../native/spotify-library";
import type { SpotifyService } from "../../native/spotify-service";
import { errorMessage, SPOTIFY_APP_NAME } from "../../native/spotify-player";
import type { SpotifyItem, SpotifyPlayRequest } from "../../native/spotify-web-api";
import { type LayerContext } from "../../ui/layers";
import type { MenuItem } from "../../ui/menu";
import { SpotifyListLayer, type SpotifyListSource, type SpotifyRow } from "./list-layer";
import type { PlayOn } from "./play-on";

/** A listing this old is shown at once but read again. */
const LISTING_FRESH_MS = 60_000;

/**
 * Pages open over one another at most. "Go to artist", then an album, then its
 * artist again could go on for ever; beyond this the oldest closes, so the
 * way back stays short.
 */
const MAX_PAGES = 4;

type Listing = { rows: SpotifyLibraryRow[] | null; readAtMs: number; error: string; loading: Promise<void> | null };

/**
 * The Spotify app's lists: the library and everything opened from it, and the
 * queue. Listings are kept, so a page opened before comes up
 * at once and is brought up to date behind it.
 */
export class SpotifyPages {
  private readonly listings = new Map<string, Listing>();
  /** The pages open now, oldest first. */
  private readonly opened: SpotifyListLayer[] = [];

  constructor(
    private readonly service: SpotifyService,
    private readonly playOn: PlayOn,
    private readonly now: () => number = Date.now,
  ) {}

  /** Read what the library is most often opened for, ahead of time. */
  warm(): void {
    void this.read("playlists");
    void this.read("recent");
  }

  /** Another account: nothing kept is theirs. */
  forget(): void {
    this.listings.clear();
  }

  openLibrary(ctx: LayerContext): void {
    this.open(ctx, "root", "Your library");
  }

  openQueue(ctx: LayerContext): void {
    const player = this.service.player;
    this.push(ctx, {
      title: "Queue",
      empty: "Nothing is queued.",
      rows: () => {
        const queue = player.getQueue();
        if (player.queuePending) return null;
        return queue.map((queued) => ({
          key: `${queued.id}:${queued.title}`,
          title: queued.title,
          subtitle: queued.subtitle,
          active: queued.active,
          item: player.queueItem(queued.id) ?? undefined,
          onSelect: (rowCtx) => {
            rowCtx.stack.clearToBase();
            void player.skipToQueueItem(queued.id);
          },
        }));
      },
      error: () => "",
      load: (changed) => void player.refresh().then(changed),
    });
  }

  /** The rows of a song's or episode's menu; `playing` leaves out queueing what is on now. */
  itemMenu(item: SpotifyItem, playing: boolean): MenuItem[] {
    const { client, player } = this.service;
    const rows: MenuItem[] = [];
    if (!playing) {
      rows.push(menuRow("Play next", () => void player.addToQueue(item.uri).then((ok) => {
        if (ok) player.showNotice("Plays next");
      })));
      if (item.type === "track") {
        rows.push(menuRow("Add to Liked Songs", (ctx) => void this.run(ctx, () => client.saveToLibrary([item.uri]), "Added to Liked Songs", "liked")));
      }
    }
    rows.push(menuRow("Add to playlist", (ctx) => this.openAddToPlaylist(ctx, item)));
    for (const artist of item.artistRefs) {
      rows.push(menuRow(`Go to ${artist.name}`, (ctx) => this.open(ctx, `artist:${artist.id}`, artist.name)));
    }
    if (item.albumId) rows.push(menuRow("Go to album", (ctx) => this.open(ctx, `album:${item.albumId}`, item.album)));
    if (item.showId) rows.push(menuRow("Go to podcast", (ctx) => this.open(ctx, `show:${item.showId}`, item.album)));
    return rows;
  }

  /** Rows for songs that play on through one another (search results), starting at the one picked. */
  songRows(items: SpotifyItem[]): SpotifyRow[] {
    const uris = items.map((item) => item.uri);
    return items.map((item) => ({
      key: item.uri,
      title: item.name,
      subtitle: item.artists,
      active: this.isPlaying(item),
      item,
      onSelect: (ctx) => this.play(ctx, { uris, offsetUri: item.uri }, item.name, item.artists),
    }));
  }

  /** A listing's rows, each opening its own page or, when it has none, playing. */
  libraryRow(row: SpotifyLibraryRow): SpotifyRow {
    return {
      key: row.mediaId,
      title: row.title,
      subtitle: row.subtitle,
      opens: row.browsable,
      active: row.item ? this.isPlaying(row.item) : false,
      item: row.item,
      onSelect: (ctx) => {
        if (row.browsable) this.open(ctx, row.mediaId, row.title);
        else this.playRow(ctx, row.mediaId, row.title, row.subtitle);
      },
    };
  }

  /** A row that plays something whole, by its URI. */
  playableRow(uri: string, title: string, subtitle: string): SpotifyRow {
    return {
      key: uri,
      title,
      subtitle,
      onSelect: (ctx) => this.play(ctx, { contextUri: uri }, title, subtitle),
    };
  }

  /** Show the page in a list layer. */
  push(ctx: LayerContext, source: SpotifyListSource): void {
    const page = new SpotifyListLayer(source, () => this.service.player.snapshot().notice ?? "",
      () => this.opened.splice(this.opened.indexOf(page), 1));
    if (this.opened.length === MAX_PAGES) ctx.stack.remove(this.opened[0]!);
    this.opened.push(page);
    ctx.stack.push(page);
  }

  /** Open a page of the library tree (see SpotifyLibrary). */
  private open(ctx: LayerContext, mediaId: string, title: string): void {
    this.push(ctx, {
      title,
      empty: "Nothing here yet.",
      rows: () => {
        const rows = this.listings.get(mediaId)?.rows;
        return rows ? this.pageRows(mediaId, title, rows) : null;
      },
      error: () => this.listings.get(mediaId)?.error ?? "",
      load: (changed) => void this.read(mediaId).then(changed),
    });
  }

  private pageRows(mediaId: string, title: string, rows: SpotifyLibraryRow[]): SpotifyRow[] {
    const listed = rows.map((row) => this.libraryRow(row));
    const whole = rows.length ? this.service.library.playRequest(mediaId) : null;
    if (!whole) return listed;
    const tracks = rows.filter((row) => row.item);
    const start: SpotifyRow[] = [{
      key: "play", title: "Play", icon: "play",
      onSelect: (ctx) => this.play(ctx, whole, title, ""),
    }];
    if (tracks.length > 1 && !mediaId.startsWith("show:")) {
      start.push({
        key: "shuffle", title: "Shuffle", icon: "shuffle",
        onSelect: (ctx) => {
          // Spotify starts a shuffled list at its first song unless told another.
          const first = tracks[Math.floor(Math.random() * tracks.length)]!;
          this.play(ctx, { ...whole, offsetUri: first.item!.uri }, first.title, first.subtitle, true);
        },
      });
    }
    return [...start, ...listed];
  }

  private openAddToPlaylist(ctx: LayerContext, item: SpotifyItem): void {
    this.push(ctx, {
      title: `Add "${item.name}" to`,
      empty: "You have no playlists of your own.",
      // Only playlists the user can change list their songs.
      rows: () => this.listings.get("playlists")?.rows?.filter((row) => row.browsable).map((row) => ({
        key: row.mediaId,
        title: row.title,
        onSelect: (rowCtx) => {
          rowCtx.stack.pop();
          const id = row.mediaId.slice(row.mediaId.indexOf(":") + 1);
          void this.run(rowCtx, () => this.service.client.addToPlaylist(id, [item.uri]), `Added to ${row.title}`, row.mediaId);
        },
      })) ?? null,
      error: () => this.listings.get("playlists")?.error ?? "",
      load: (changed) => void this.read("playlists").then(changed),
    });
  }

  private playRow(ctx: LayerContext, mediaId: string, title: string, subtitle: string): void {
    const request = this.service.library.playRequest(mediaId);
    if (request) this.play(ctx, request, title, subtitle);
  }

  /** Play a pick and go back to the player, which names it right away. */
  private play(ctx: LayerContext, request: SpotifyPlayRequest, title: string, subtitle: string, shuffle = false): void {
    this.playOn.play(ctx, { request, title, subtitle: subtitle || SPOTIFY_APP_NAME, shuffle });
  }

  private isPlaying(item: SpotifyItem): boolean {
    return this.service.player.currentItem()?.uri === item.uri;
  }

  /** Change something on Spotify, say so (or why not), and read the listing it changed again. */
  private async run(ctx: LayerContext, change: () => Promise<void>, done: string, changedListing: string): Promise<void> {
    const player = this.service.player;
    try {
      await change();
      player.showNotice(done);
      const rows = this.listings.get(changedListing)?.rows;
      if (!rows) return;
      // The page may be open, so its rows stay up meanwhile. A read already under way may miss the change.
      this.listings.set(changedListing, { rows, readAtMs: 0, error: "", loading: null });
      await this.read(changedListing);
      ctx.actions.requestRender();
    } catch (error) {
      player.showNotice(errorMessage(error));
    }
  }

  private read(mediaId: string): Promise<void> {
    let listing = this.listings.get(mediaId);
    if (!listing) this.listings.set(mediaId, listing = { rows: null, readAtMs: 0, error: "", loading: null });
    const current = listing;
    if (current.rows && this.now() - current.readAtMs < LISTING_FRESH_MS) return Promise.resolve();
    current.error = "";
    current.loading ??= this.service.library.list(mediaId).then((rows) => {
      current.rows = rows;
      current.readAtMs = this.now();
    }, (error) => {
      // A stale listing beats an error page.
      if (!current.rows) current.error = errorMessage(error);
    }).finally(() => {
      current.loading = null;
    });
    return current.loading;
  }
}

/** A menu row that closes the menu and acts. */
export function menuRow(label: string, act: (ctx: LayerContext) => void): MenuItem {
  return {
    label,
    onSelect: (ctx) => {
      ctx.stack.pop();
      act(ctx);
    },
  };
}
