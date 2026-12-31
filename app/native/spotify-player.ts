import type { GrayImage } from "../graphics/image";
import {
  DEFAULT_MEDIA_STATE,
  interpolateMediaState,
  type MediaControllerBridge,
  type MediaControllerState,
  type MediaCustomAction,
  type MediaQueueItem,
} from "./media-types";
import {
  SpotifyApiError,
  type SpotifyClient,
  type SpotifyDevice,
  type SpotifyItem,
  type SpotifyPlayback,
  type SpotifyPlayRequest,
  type SpotifyRepeat,
} from "./spotify-web-api";

export const SPOTIFY_APP_NAME = "Spotify";
/** Spotify's iOS bundle id: the player's packageName in the media state on iOS. */
export const SPOTIFY_IOS_BUNDLE_ID = "com.spotify.client";
/** Spotify's Android package: its media session's owner, which the Web API player reports too. */
export const SPOTIFY_ANDROID_PACKAGE = "com.spotify.music";

/**
 * Poll intervals while something listens. The Web API has no push channel, so
 * a track change shows up within one interval (sooner at a track's end, which
 * is polled for directly); requests count against the client ID's quota.
 */
const POLL_PLAYING_MS = 5_000;
const POLL_PAUSED_MS = 10_000;
const POLL_IDLE_MS = 20_000;
const POLL_ERROR_MS = 30_000;
/** Re-read soon after a command: Spotify takes a moment to report its effect. */
const SETTLE_POLL_MS = 600;
const SETTLE_POLLS = 2;
/**
 * How long a command's expected effect outranks what Spotify reports: it goes
 * on reporting the old state for a moment, which would flick the screen back.
 */
const EXPECTED_MS = 2_000;
const NOTICE_MS = 8_000;
/** Re-read the queue this often while the Music app shows it, besides on every track change. */
const QUEUE_MAX_AGE_MS = 30_000;
/** At most this often, even on track changes (and after a failed read). */
const QUEUE_MIN_INTERVAL_MS = 5_000;
/** Spotify's answer for a device that went away. */
const HTTP_NOT_FOUND = 404;
/** Album art: the smallest of Spotify's sizes (640/300/64) at least this wide. */
const ART_MIN_WIDTH = 128;

const ARTIST_URI_PREFIX = "spotify:artist:";

const REPEAT_NEXT: Record<SpotifyRepeat, SpotifyRepeat> = { off: "context", context: "track", track: "off" };
const REPEAT_LABEL: Record<SpotifyRepeat, string> = { off: "Repeat: off", context: "Repeat: all", track: "Repeat: one" };

/** What the latest commands should lead to (see EXPECTED_MS). */
type ExpectedPlayback = Partial<Pick<SpotifyPlayback, "playing" | "shuffle" | "repeat">> & {
  /** The items skipped past, any of which Spotify may still report. */
  skippedUris?: string[];
  /** The item sought in: its shown position stands. */
  soughtUri?: string;
};

export type SpotifyPlayerDeps = {
  client: SpotifyClient;
  /** The state's packageName: Spotify's app id on this platform. */
  packageName: string;
  isSignedIn(): boolean;
  /** Fetch an album-art image's encoded bytes; null on failure. */
  download(url: string): Promise<Uint8Array | null>;
  /** Encoded image bytes to the shared photo tone, fitted within maxSize; null when undecodable. */
  decodeArt(bytes: Uint8Array, maxSize: number): GrayImage | null;
  /** The phone's output volume, for playback on this phone (Spotify won't set a phone's volume). */
  systemVolume: { get(): number; set(percent: number): void };
  now?: () => number;
};

/** What to show as playing between picking something and Spotify reporting it. */
export type SpotifyStarting = { title: string; subtitle: string };

/** Something to play, and what to call it meanwhile. */
export type SpotifyPick = SpotifyStarting & { request: SpotifyPlayRequest; shuffle?: boolean };

/**
 * Spotify Connect playback (on this phone or any of the user's devices)
 * through the Web API: state from polling GET /me/player while something
 * listens, commands as API calls whose failures (no device, no Premium)
 * become a short notice in the state.
 */
export class SpotifyPlayer implements MediaControllerBridge {
  readonly accessPrompt = "Sign in to Spotify to show and control it.";
  readonly accessLabel = "Spotify sign-in needed";
  readonly accessAction = "open the menu";
  /** Jumping skips forward through the queue, so the chosen track ends up first. */
  readonly skipRebuildsQueue = true;
  /** When Spotify was last seen playing (epoch ms); 0 = not this run. */
  lastPlayingAtMs = 0;

  private readonly now: () => number;
  private readonly listeners = new Set<(state: MediaControllerState) => void>();
  private playback: SpotifyPlayback | null = null;
  private fetchedAtMs = 0;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private polling: Promise<void> | null = null;
  private pollAgain = false;
  private settlePolls = 0;
  private expected: ExpectedPlayback = {};
  private expectedUntilMs = 0;
  /** Bumped by each command; what was asked for before it is out of date. */
  private commandSerial = 0;
  /** Counts what Spotify reported that was shown. */
  private reports = 0;
  private lastSignature = "";
  private notice = "";
  private noticeUntilMs = 0;
  private noticeTimer: ReturnType<typeof setTimeout> | null = null;
  private upcoming: SpotifyItem[] = [];
  /** The item the queue was read with; "" = never read. */
  private queueCurrentUri = "";
  /** When the queue was last read, or a read failed. */
  private queueFetchedAtMs = 0;
  private queueLoading = false;
  private art: { url: string; bytes: Uint8Array | null; decoded: Map<number, GrayImage | null> } | null = null;
  private artVersion = 0;
  private liked: { uri: string; value: boolean | null } | null = null;
  private volumeTarget: number | null = null;
  private volumeSending = false;
  private deviceMissing = false;

  constructor(private readonly deps: SpotifyPlayerDeps) {
    this.now = deps.now ?? Date.now;
  }

  onStateChange(listener: (state: MediaControllerState) => void): () => void {
    this.listeners.add(listener);
    listener(this.snapshot());
    if (this.listeners.size === 1) this.schedulePoll(0);
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size && !this.settlePolls) this.clearPollTimer();
    };
  }

  snapshot(): MediaControllerState {
    const notice = this.currentNotice();
    if (!this.deps.isSignedIn()) {
      return { ...DEFAULT_MEDIA_STATE, status: "Not signed in to Spotify.", notice };
    }
    const playback = this.playback;
    if (!playback) {
      return {
        ...DEFAULT_MEDIA_STATE,
        accessEnabled: true,
        packageName: this.deps.packageName,
        appName: SPOTIFY_APP_NAME,
        status: "Nothing is playing on Spotify.",
        notice,
      };
    }
    const item = playback.item;
    const restricted = playback.device?.restricted === true;
    const allowed = (action: string) => !restricted && !playback.disallows.includes(action);
    const state: MediaControllerState = {
      available: true,
      accessEnabled: true,
      packageName: this.deps.packageName,
      appName: spotifyAppName(playback.device),
      playbackState: playback.playing ? "playing" : "paused",
      title: item?.name ?? (playback.playingType === "ad" ? "Advertisement" : ""),
      artist: item?.artists ?? "",
      album: item?.album ?? "",
      positionMs: item ? playback.progressMs : -1,
      durationMs: item?.durationMs ?? -1,
      playbackSpeed: playback.playing ? 1 : 0,
      status: "",
      canPlayPause: allowed(playback.playing ? "pausing" : "resuming"),
      canSkipNext: allowed("skipping_next"),
      canSkipPrevious: allowed("skipping_prev"),
      artVersion: this.artVersion,
      customActions: restricted ? [] : this.customActions(playback),
      notice,
    };
    return interpolateMediaState(state, this.fetchedAtMs, this.now());
  }

  async start(): Promise<void> {}

  async stop(): Promise<void> {}

  async playPause(): Promise<void> {
    const playback = this.playback;
    if (!playback?.playing) {
      await this.startPlayback({});
      return;
    }
    await this.command(() => this.deps.client.pause(), () => {
      playback.progressMs = Math.max(0, this.snapshot().positionMs);
      setPlaying(playback, false);
      this.fetchedAtMs = this.now();
      this.expect({ playing: false });
    });
  }

  async skipNext(): Promise<void> {
    await this.command(() => this.deps.client.next(), () => {
      // Only a queue known to follow this item says what comes next.
      if (this.queueFetchedAtMs && this.queueCurrentUri === this.playback?.item?.uri) this.showUpcoming(1);
    });
  }

  async skipPrevious(): Promise<void> {
    // Going back may lead to an item just skipped.
    await this.command(() => this.deps.client.previous(), () => this.expect({ skippedUris: [] }));
  }

  /** Jump within the current item. */
  async seekTo(positionMs: number): Promise<void> {
    const playback = this.playback;
    if (!playback?.item) return;
    const progressMs = Math.max(0, Math.min(Math.round(positionMs), Math.max(0, playback.item.durationMs - 1)));
    await this.command(() => this.deps.client.seek(progressMs), () => {
      playback.progressMs = progressMs;
      this.fetchedAtMs = this.now();
      this.expect({ soughtUri: playback.item?.uri });
    });
  }

  /** Queue a track or episode right after the current one. Resolves to whether it worked. */
  async addToQueue(uri: string): Promise<boolean> {
    const ok = await this.command(() => this.deps.client.addToQueue(uri));
    this.queueFetchedAtMs = 0;
    this.emit(true);
    return ok;
  }

  /** The item playing or paused now, with its album and artist pages. */
  currentItem(): SpotifyItem | null {
    return this.playback?.item ?? null;
  }

  /** The device it plays or would go on on. */
  currentDevice(): SpotifyDevice | null {
    return this.playback?.device ?? null;
  }

  /** The player's modes for controls that draw them; null while nothing is playing. */
  modes(): { shuffle: boolean; repeat: SpotifyRepeat; liked: boolean | null; canShuffle: boolean; canRepeat: boolean } | null {
    const playback = this.playback;
    if (!playback) return null;
    const offered = playback.device?.restricted ? [] : this.customActions(playback).map((custom) => custom.action);
    return {
      shuffle: playback.shuffle,
      repeat: playback.repeat,
      liked: this.liked?.uri === playback.item?.uri ? this.liked?.value ?? null : null,
      canShuffle: offered.includes("shuffle"),
      canRepeat: offered.includes("repeat"),
    };
  }

  /** Signed in; whether anything is playing is in the state. */
  hasAccess(): boolean {
    return this.deps.isSignedIn();
  }

  /** Sign-in happens from the Music app menu, which shows its progress. */
  async requestAccess(): Promise<boolean> {
    return this.hasAccess();
  }

  /**
   * Queue ids are positions in getQueue (0 = the current item). The Web API
   * has no jump, so this skips forward that many times.
   */
  async skipToQueueItem(id: number): Promise<void> {
    const steps = Math.round(id);
    if (steps <= 0 || steps > this.upcoming.length) return;
    await this.command(async () => {
      for (let step = 0; step < steps; step++) await this.deps.client.next();
    }, () => this.showUpcoming(steps));
  }

  getMediaVolumePercent(): number {
    const device = this.playback?.device ?? null;
    if (!usesDeviceVolume(device)) return this.deps.systemVolume.get();
    return this.volumeTarget ?? device!.volumePercent;
  }

  setMediaVolumePercent(volumePercent: number): void {
    const device = this.playback?.device ?? null;
    const volume = Math.max(0, Math.min(100, Math.round(volumePercent)));
    if (!usesDeviceVolume(device)) {
      this.deps.systemVolume.set(volume);
      return;
    }
    // Scrolling sends a value per step: keep one request in flight and send the latest after it.
    device!.volumePercent = volume;
    this.volumeTarget = volume;
    if (!this.volumeSending) void this.sendVolume(device!.id);
  }

  getAlbumArt(maxSize: number): GrayImage | null {
    const art = this.art;
    if (!art?.bytes) return null;
    const size = Math.round(maxSize);
    if (!art.decoded.has(size)) art.decoded.set(size, this.deps.decodeArt(art.bytes, size));
    return art.decoded.get(size) ?? null;
  }

  /**
   * The current item, then what Spotify will play next. Read on demand (the
   * Music app asks while it paints), so nothing else pays for the request; a
   * stale list stays up, minus the items already played, until the new one
   * arrives.
   */
  getQueue(): MediaQueueItem[] {
    const current = this.playback?.item;
    if (!current) return [];
    const age = this.now() - this.queueFetchedAtMs;
    if (!this.queueLoading && (age > QUEUE_MAX_AGE_MS || (this.queueCurrentUri !== current.uri && age > QUEUE_MIN_INTERVAL_MS))) {
      void this.loadQueue();
    }
    if (!this.queueCurrentUri) return [];
    if (this.queueCurrentUri !== current.uri) {
      const index = this.upcoming.findIndex((item) => item.uri === current.uri);
      if (index >= 0) {
        this.upcoming = this.upcoming.slice(index + 1);
        this.queueCurrentUri = current.uri;
      }
    }
    return [current, ...this.upcoming].map((item, index) => ({
      id: index,
      title: item.name,
      subtitle: item.artists,
      active: index === 0,
    }));
  }

  /** The queue's first read is still under way, so an empty getQueue means nothing yet. */
  get queuePending(): boolean {
    return this.queueLoading && !this.queueCurrentUri;
  }

  async sendCustomAction(action: string): Promise<void> {
    const playback = this.playback;
    if (!playback) return;
    const client = this.deps.client;
    if (action === "shuffle") {
      const shuffle = !playback.shuffle;
      await this.command(() => client.setShuffle(shuffle), () => {
        playback.shuffle = shuffle;
        this.expect({ shuffle });
      });
      // Shuffling reorders what comes next.
      this.queueFetchedAtMs = 0;
      this.emit(true);
    } else if (action === "repeat") {
      const repeat = REPEAT_NEXT[playback.repeat];
      await this.command(() => client.setRepeat(repeat), () => {
        playback.repeat = repeat;
        this.expect({ repeat });
      });
    } else if (action === "like") {
      const liked = this.liked;
      if (!liked || liked.value === null) return;
      const value = !liked.value;
      await this.command(() => (value ? client.saveToLibrary([liked.uri]) : client.removeFromLibrary([liked.uri])), () => {
        if (this.liked === liked) liked.value = value;
      });
    }
  }

  async refresh(): Promise<void> {
    await this.poll();
  }

  /** The song or episode behind a getQueue row. */
  queueItem(id: number): SpotifyItem | null {
    return (id === 0 ? this.playback?.item : this.upcoming[id - 1]) ?? null;
  }

  /** startPlayback with shuffle on. Shuffle comes second: it needs a device that is already playing. */
  async startShuffled(request: SpotifyPlayRequest, device: SpotifyDevice | null = null): Promise<boolean> {
    const ok = await this.startPlayback(request, device);
    if (ok) {
      await this.command(() => this.deps.client.setShuffle(true), () => {
        if (this.playback) this.playback.shuffle = true;
        this.expect({ shuffle: true });
      });
    }
    return ok;
  }

  /** The last startPlayback failed for want of a device to play on. */
  get needsDevice(): boolean {
    return this.deviceMissing;
  }

  /**
   * Play something (a browsed item, a search result) or, with an empty
   * request, resume. Without a device named, plays on the active one, else on
   * one the account has open (preferring a phone). Resolves to whether it
   * worked; a failure is left as the state's notice.
   */
  async startPlayback(request: SpotifyPlayRequest, device: SpotifyDevice | null = null): Promise<boolean> {
    const client = this.deps.client;
    const playback = this.playback;
    this.deviceMissing = false;
    const ok = await this.command(async () => {
      if (device) {
        try {
          if (isEmptyRequest(request) && playback) await client.transfer(device.id, true);
          else await this.playOn(request, device.id);
        } catch (error) {
          if (!(error instanceof SpotifyApiError) || error.status !== HTTP_NOT_FOUND) throw error;
          this.deviceMissing = true;
          throw new SpotifyApiError(`${device.name} is no longer there.`, error.status, error.reason);
        }
        return;
      }
      try {
        await client.play(request);
      } catch (error) {
        if (!(error instanceof SpotifyApiError) || error.reason !== "NO_ACTIVE_DEVICE") throw error;
        const open = pickDevice(await client.devices());
        this.deviceMissing = !open;
        if (!open) throw error;
        await this.playOn(request, open.id);
      }
    }, () => {
      this.lastPlayingAtMs = this.now();
      if (device && playback) playback.device = { ...device, active: true };
      if (request.contextUri || request.uris) {
        // Something new: earlier commands' effects end here.
        this.expected = {};
      } else if (playback && this.playback === playback) {
        setPlaying(playback, true);
        this.fetchedAtMs = this.now();
        this.expect({ playing: true });
      }
    });
    return ok;
  }

  /** Play on a device that is open but idle; with nothing to resume, what played last. */
  private async playOn(request: SpotifyPlayRequest, deviceId: string): Promise<void> {
    await this.deps.client.play(isEmptyRequest(request) && !this.playback ? await this.lastPlayed() : request, deviceId);
  }

  private async lastPlayed(): Promise<SpotifyPlayRequest> {
    try {
      const [last] = await this.deps.client.recentlyPlayed();
      return last ? songRequest(last.item.uri, last.contextUri) : {};
    } catch (error) {
      // The device may still remember for itself.
      console.warn(`[spotify] history read failed: ${error}`);
      return {};
    }
  }

  /** The account changed (signed in, out, or as someone else): forget the old account's state. */
  accountChanged(): void {
    this.playback = null;
    this.expected = {};
    this.commandSerial++;
    this.upcoming = [];
    this.queueCurrentUri = "";
    this.queueFetchedAtMs = 0;
    this.art = null;
    this.artVersion++;
    this.liked = null;
    this.lastPlayingAtMs = 0;
    this.emit(true);
    if (this.listeners.size) this.schedulePoll(0);
  }

  /** Show a message about a failed command in the state's notice for a few seconds. */
  showNotice(message: string): void {
    this.notice = message;
    this.noticeUntilMs = this.now() + NOTICE_MS;
    if (this.noticeTimer !== null) clearTimeout(this.noticeTimer);
    this.noticeTimer = setTimeout(() => {
      this.noticeTimer = null;
      this.emit(true);
    }, NOTICE_MS + 50);
    this.emit(true);
  }

  private currentNotice(): string {
    return this.notice && this.now() < this.noticeUntilMs ? this.notice : "";
  }

  private customActions(playback: SpotifyPlayback): MediaCustomAction[] {
    if (!playback.item) return [];
    const actions: MediaCustomAction[] = [];
    if (!playback.disallows.includes("toggling_shuffle")) {
      actions.push({ action: "shuffle", name: playback.shuffle ? "Shuffle: on" : "Shuffle: off" });
    }
    if (!playback.disallows.includes("toggling_repeat_context") || !playback.disallows.includes("toggling_repeat_track")) {
      actions.push({ action: "repeat", name: REPEAT_LABEL[playback.repeat] });
    }
    const liked = this.liked;
    if (playback.item.type === "track" && liked?.uri === playback.item.uri && liked.value !== null) {
      actions.push({ action: "like", name: liked.value ? "Unlike song" : "Like song" });
    }
    return actions;
  }

  /**
   * Run a command: show its expected effect at once, so the glasses answer the
   * gesture and not the network, then re-read to confirm. A failure puts back
   * what was shown before, unless a later command or report has changed it since.
   */
  private async command(run: () => Promise<void>, apply?: () => void): Promise<boolean> {
    const serial = ++this.commandSerial;
    const reports = this.reports;
    const before = apply ? this.shown() : null;
    apply?.();
    if (apply) this.emit(true);
    let ok = false;
    let rereadMs = SETTLE_POLL_MS;
    try {
      await run();
      ok = true;
      this.emit(true);
    } catch (error) {
      this.expected = {};
      // A report since then is newer than what was shown before, but was shown with the effect that didn't come.
      if (reports !== this.reports) rereadMs = 0;
      else if (before && serial === this.commandSerial) this.restore(before);
      this.showNotice(errorMessage(error));
    }
    this.settlePolls = SETTLE_POLLS;
    this.schedulePoll(rereadMs);
    return ok;
  }

  /** Everything a command's expected effect may change. */
  private shown() {
    return {
      playback: this.playback ? { ...this.playback } : null,
      fetchedAtMs: this.fetchedAtMs,
      upcoming: this.upcoming,
      queueCurrentUri: this.queueCurrentUri,
      lastPlayingAtMs: this.lastPlayingAtMs,
      liked: this.liked ? { ...this.liked } : null,
    };
  }

  private restore(before: ReturnType<SpotifyPlayer["shown"]>): void {
    const itemWas = this.playback?.item?.uri;
    this.playback = before.playback;
    this.fetchedAtMs = before.fetchedAtMs;
    this.upcoming = before.upcoming;
    this.queueCurrentUri = before.queueCurrentUri;
    this.lastPlayingAtMs = before.lastPlayingAtMs;
    if (before.playback?.item?.uri !== itemWas) this.itemChanged(before.playback?.item ?? null);
    else this.liked = before.liked;
  }

  private expect(effect: ExpectedPlayback): void {
    const current = this.now() < this.expectedUntilMs ? this.expected : {};
    this.expected = { ...current, ...effect };
    this.expectedUntilMs = this.now() + EXPECTED_MS;
  }

  /** Show the item `steps` ahead in the queue as the current one. */
  private showUpcoming(steps: number): void {
    const target = this.upcoming[steps - 1];
    if (!this.playback || !target) return;
    const passed = [this.playback.item, ...this.upcoming.slice(0, steps - 1)].map((item) => item?.uri ?? "");
    const earlier = this.now() < this.expectedUntilMs ? this.expected.skippedUris ?? [] : [];
    this.playback.item = target;
    this.playback.progressMs = 0;
    this.fetchedAtMs = this.now();
    this.upcoming = this.upcoming.slice(steps);
    this.queueCurrentUri = target.uri;
    this.expect({ skippedUris: [...earlier, ...passed].filter((uri) => uri !== target.uri) });
    this.itemChanged(target);
  }

  private async sendVolume(deviceId: string): Promise<void> {
    this.volumeSending = true;
    try {
      while (this.volumeTarget !== null) {
        const volume = this.volumeTarget;
        try {
          await this.deps.client.setVolume(volume, deviceId);
        } catch (error) {
          this.showNotice(errorMessage(error));
        }
        if (this.volumeTarget === volume) this.volumeTarget = null;
      }
    } finally {
      this.volumeSending = false;
    }
  }

  private poll(): Promise<void> {
    if (this.polling) {
      this.pollAgain = true;
      return this.polling;
    }
    this.polling = this.pollOnce().finally(() => {
      this.polling = null;
      if (this.pollAgain) {
        this.pollAgain = false;
        void this.poll();
      }
    });
    return this.polling;
  }

  private async pollOnce(): Promise<void> {
    this.clearPollTimer();
    if (!this.deps.isSignedIn()) {
      if (this.playback) {
        this.playback = null;
        this.emit(true);
      }
      return;
    }
    let delay: number;
    const serial = this.commandSerial;
    try {
      const playback = await this.deps.client.playback();
      // An answer from before a command says nothing about its effect; the command's own re-read follows.
      if (serial === this.commandSerial) this.applyPlayback(playback);
      delay = this.nextPollDelay(playback);
    } catch (error) {
      if (!(error instanceof SpotifyApiError) || error.reason !== "signed_out") {
        console.warn(`[spotify] playback read failed: ${error}`);
      }
      // Revoked access signs out (SpotifySession); the account listener resets the state.
      delay = POLL_ERROR_MS;
    }
    if (this.settlePolls > 0) {
      this.settlePolls--;
      delay = Math.min(delay, 1_500);
    }
    this.emit(false);
    this.schedulePoll(delay);
  }

  private applyPlayback(playback: SpotifyPlayback | null): void {
    const expected = this.now() < this.expectedUntilMs ? this.expected : {};
    // Still an item skipped past: keep showing the one skipped to.
    if (playback?.item && expected.skippedUris?.includes(playback.item.uri)) return;
    if (playback?.item && playback.item.uri === expected.soughtUri) {
      playback.progressMs = Math.max(0, this.snapshot().positionMs);
    }
    this.reports++;
    this.fetchedAtMs = this.now();
    if (playback) {
      if (expected.playing !== undefined && expected.playing !== playback.playing) setPlaying(playback, expected.playing);
      playback.shuffle = expected.shuffle ?? playback.shuffle;
      playback.repeat = expected.repeat ?? playback.repeat;
    }
    const previousUri = this.playback?.item?.uri ?? "";
    this.playback = playback;
    if (playback?.playing) this.lastPlayingAtMs = this.now();
    const item = playback?.item ?? null;
    if ((item?.uri ?? "") !== previousUri) this.itemChanged(item);
  }

  /** A new item: fetch its art and whether it is liked. */
  private itemChanged(item: SpotifyItem | null): void {
    const url = item ? pickArtUrl(item) : "";
    if (url !== (this.art?.url ?? "")) {
      this.artVersion++;
      this.art = url ? { url, bytes: null, decoded: new Map() } : null;
      if (url) void this.loadArt(url);
    }
    this.liked = item?.type === "track" ? { uri: item.uri, value: null } : null;
    if (item?.type === "track") void this.loadLiked(item.uri);
  }

  private async loadArt(url: string): Promise<void> {
    let bytes: Uint8Array | null = null;
    try {
      bytes = await this.deps.download(url);
    } catch (error) {
      console.warn(`[spotify] album art download failed: ${error}`);
    }
    if (!bytes?.length || this.art?.url !== url) return;
    this.art.bytes = bytes;
    this.artVersion++;
    this.emit(true);
  }

  private async loadLiked(uri: string): Promise<void> {
    try {
      const [value] = await this.deps.client.libraryContains([uri]);
      if (this.liked?.uri !== uri) return;
      this.liked.value = Boolean(value);
      this.emit(true);
    } catch (error) {
      console.warn(`[spotify] library check failed: ${error}`);
    }
  }

  private async loadQueue(): Promise<void> {
    this.queueLoading = true;
    try {
      const queue = await this.deps.client.queue();
      this.upcoming = queue.upcoming;
      this.queueCurrentUri = queue.current?.uri ?? "";
      this.queueFetchedAtMs = this.now();
    } catch (error) {
      console.warn(`[spotify] queue read failed: ${error}`);
      this.queueFetchedAtMs = this.now();
    } finally {
      this.queueLoading = false;
    }
    this.emit(true);
  }

  private nextPollDelay(playback: SpotifyPlayback | null): number {
    if (!playback) return POLL_IDLE_MS;
    if (!playback.playing) return POLL_PAUSED_MS;
    const durationMs = playback.item?.durationMs ?? -1;
    // Catch the change to the next track as it happens.
    const remaining = durationMs > 0 ? durationMs - playback.progressMs + 700 : POLL_PLAYING_MS;
    return Math.max(1_000, Math.min(POLL_PLAYING_MS, remaining));
  }

  private schedulePoll(delayMs: number): void {
    if (!this.listeners.size && !this.settlePolls) return;
    this.clearPollTimer();
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.poll();
    }, delayMs);
  }

  private clearPollTimer(): void {
    if (this.pollTimer !== null) clearTimeout(this.pollTimer);
    this.pollTimer = null;
  }

  /** Tell listeners; unforced, only when something they draw (other than the advancing position) changed. */
  private emit(force: boolean): void {
    if (!this.listeners.size) return;
    const state = this.snapshot();
    const signature = JSON.stringify({ ...state, positionMs: 0 });
    if (!force && signature === this.lastSignature) return;
    this.lastSignature = signature;
    for (const listener of this.listeners) listener(state);
  }
}

/**
 * Pause or resume the shown playback. Which of the two Spotify allows goes with
 * it: it reports the one that would change nothing as disallowed.
 */
function setPlaying(playback: SpotifyPlayback, playing: boolean): void {
  playback.playing = playing;
  playback.disallows = [
    ...playback.disallows.filter((action) => action !== "pausing" && action !== "resuming"),
    playing ? "resuming" : "pausing",
  ];
}

function isEmptyRequest(request: SpotifyPlayRequest): boolean {
  return !request.contextUri && !request.uris?.length;
}

/** Plays a song within its playlist, album or show; an artist's songs can't be started at one of them. */
export function songRequest(uri: string, contextUri: string): SpotifyPlayRequest {
  if (!contextUri || contextUri.startsWith(ARTIST_URI_PREFIX)) return { uris: [uri] };
  return { contextUri, offsetUri: uri };
}

/** "Spotify", or "Spotify · <device>" when it plays elsewhere than a phone. */
export function spotifyAppName(device: SpotifyDevice | null): string {
  if (!device?.name || device.type === "Smartphone") return SPOTIFY_APP_NAME;
  return `${SPOTIFY_APP_NAME} · ${device.name}`;
}

/** Spotify sets a speaker's or computer's volume; a phone's (this one) goes through the system volume. */
function usesDeviceVolume(device: SpotifyDevice | null): boolean {
  return Boolean(device && device.type !== "Smartphone" && device.supportsVolume && device.volumePercent >= 0 && device.id);
}

/** A device to start playback on when none is active: an open one, a phone first. */
export function pickDevice(devices: SpotifyDevice[]): SpotifyDevice | null {
  const usable = devices.filter((device) => device.id && !device.restricted);
  return usable.find((device) => device.active)
    ?? usable.find((device) => device.type === "Smartphone")
    ?? usable[0]
    ?? null;
}

function pickArtUrl(item: SpotifyItem): string {
  const images = [...item.images].sort((a, b) => a.width - b.width);
  return (images.find((image) => image.width >= ART_MIN_WIDTH) ?? images[images.length - 1])?.url ?? "";
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
