import { errorMessage, type SpotifyPick, type SpotifyPlayer } from "./spotify-player";
import { SpotifyApiError, type SpotifyClient, type SpotifyDevice } from "./spotify-web-api";

/** How often to look whether the device has shown up. */
const LOOK_MS = 2_000;
/** Spotify opens, signs in and announces itself well within this. */
const APPEAR_MAX_MS = 45_000;
/** The same while it is up to the wearer, or at first when Spotify asks for fewer requests; then twice as long each time. */
const SLOW_LOOK_MS = 5_000;
const WEARER_MAX_MS = 3 * 60_000;
/** A device that just showed up may turn down the first request. */
const PLAY_TRIES = 3;
/**
 * A device known by its name is waited for until this long before giving up.
 * Then the only one of its kind to have shown up is taken for it: Spotify may
 * have another name for it.
 */
const UNNAMED_BEFORE_END_MS = 10_000;
/** How long why it didn't start stays up, in the place of what is playing. */
const FAILURE_SHOWN_MS = 30_000;

const HTTP_UNAUTHORIZED = 401;
const HTTP_TOO_MANY_REQUESTS = 429;

/** The kinds of device Faceclaw can open Spotify on, by Spotify's names for them. */
export type SpotifyDeviceType = "Computer" | "Smartphone";

/** Spotify's docs and its answers differ in how they capitalize a device's type. */
export function isDeviceType(device: SpotifyDevice, type: SpotifyDeviceType): boolean {
  return device.type.toLowerCase() === type.toLowerCase();
}

/** A device Spotify isn't running on, which Faceclaw can open it on. */
export type SpotifyStartable = {
  key: string;
  /** As it reads in a sentence. */
  name: string;
  type: SpotifyDeviceType;
  /** Whether a device Spotify lists is this one. */
  isDevice(device: SpotifyDevice): boolean;
  /**
   * Open Spotify there; rejects with why it can't. Calls `waiting` with what
   * the wearer has to do first, if anything.
   */
  open(waiting: (message: string) => void): Promise<void>;
  /** Stop opening it. */
  cancel(): void;
  /** Spotify came up there, as this device, which isDevice knows. */
  onStarted?(device: SpotifyDevice): void;
};

export type SpotifyStartStatus = { title: string; detail: string; failed: boolean; pick: SpotifyPick | null };

type Run = { target: SpotifyStartable; pick: SpotifyPick | null; ended: boolean; look: (() => void) | null };

/**
 * Starts music on a device Spotify isn't running on. The Web API only knows
 * devices whose Spotify is running, so this opens it there first, looks until
 * Spotify lists the device, then plays. One device at a time; the latest wins.
 */
export class SpotifyStarter {
  private run: Run | null = null;
  private shown: SpotifyStartStatus | null = null;
  private failureTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly client: SpotifyClient,
    private readonly player: SpotifyPlayer,
    private readonly onChange: () => void,
  ) {}

  /** What to tell the wearer; null when nothing is starting or failed to. */
  status(): SpotifyStartStatus | null {
    return this.shown;
  }

  /** Start `pick` there, or with none what played last. */
  async start(target: SpotifyStartable, pick: SpotifyPick | null): Promise<void> {
    this.cancel();
    const run: Run = { target, pick, ended: false, look: null };
    this.run = run;
    this.show(run, `Starting Spotify on ${target.name}...`);
    try {
      const device = await this.bringUp(run);
      if (run.ended || !device) return;
      if (target.isDevice(device)) target.onStarted?.(device);
      await this.play(run, device);
      if (!run.ended) this.cancel();
    } catch (error) {
      if (run.ended) return;
      this.end(run);
      this.shown = { title: `Can't play on ${target.name}`, detail: errorMessage(error), failed: true, pick };
      this.failureTimer = setTimeout(() => this.cancel(), FAILURE_SHOWN_MS);
      this.onChange();
    }
  }

  /** Stop, and forget a failure. */
  cancel(): void {
    if (this.run) this.end(this.run);
    if (this.failureTimer !== null) clearTimeout(this.failureTimer);
    this.failureTimer = null;
    if (!this.shown) return;
    this.shown = null;
    this.onChange();
  }

  private end(run: Run): void {
    run.ended = true;
    run.target.cancel();
    run.look?.();
    if (this.run === run) this.run = null;
  }

  private show(run: Run, title: string, detail = run.pick?.title ?? ""): void {
    this.shown = { title, detail, failed: false, pick: run.pick };
    this.onChange();
  }

  /** Open Spotify there and resolve to the device it becomes; null once the run has ended. */
  private async bringUp(run: Run): Promise<SpotifyDevice | null> {
    const { target } = run;
    const listed = await this.client.devices();
    const running = usable(listed).find((device) => target.isDevice(device));
    if (running || run.ended) return running ?? null;

    const known = new Set(listed.map((device) => device.id));
    let everyMs = LOOK_MS;
    let deadline = Date.now() + APPEAR_MAX_MS;
    const opening: { done: boolean; failure: Error | null } = { done: false, failure: null };
    void target.open((message) => {
      if (run.ended) return;
      everyMs = SLOW_LOOK_MS;
      deadline = Date.now() + WEARER_MAX_MS;
      this.show(run, message);
    }).then(() => {
      if (run.ended) return;
      opening.done = true;
      everyMs = LOOK_MS;
      deadline = Date.now() + APPEAR_MAX_MS;
      this.show(run, `Connecting to ${target.name}...`);
    }, (reason) => {
      opening.failure = reason as Error;
      run.look?.();
    });

    let unanswered: Error | null = null;
    let waitMs = everyMs;
    let limitedMs = SLOW_LOOK_MS;
    for (;;) {
      await this.pause(run, waitMs);
      if (opening.failure) throw opening.failure;
      if (run.ended) return null;
      waitMs = everyMs;
      try {
        const devices = usable(await this.client.devices());
        unanswered = null;
        const device = devices.find((each) => target.isDevice(each))
          ?? (Date.now() >= deadline - UNNAMED_BEFORE_END_MS
            ? only(devices.filter((each) => isDeviceType(each, target.type) && !known.has(each.id)))
            : null);
        if (device) return device;
      } catch (error) {
        if (error instanceof SpotifyApiError && error.status === HTTP_UNAUTHORIZED) throw error;
        if (error instanceof SpotifyApiError && error.status === HTTP_TOO_MANY_REQUESTS) {
          waitMs = Math.max(LOOK_MS, Math.min(limitedMs, deadline - Date.now()));
          limitedMs *= 2;
        }
        unanswered = error as Error;
      }
      if (Date.now() < deadline) continue;
      if (unanswered) throw unanswered;
      throw new Error(opening.done ? "Spotify opened but didn't connect. Check that it is signed in there." : "Spotify wasn't opened.");
    }
  }

  private async play(run: Run, device: SpotifyDevice): Promise<void> {
    const { pick, target } = run;
    this.show(run, `Starting music on ${target.name}...`);
    for (let tries = 1; ; tries++) {
      const request = pick?.request ?? {};
      const ok = await (pick?.shuffle ? this.player.startShuffled(request, device) : this.player.startPlayback(request, device));
      if (ok || run.ended) return;
      if (tries === PLAY_TRIES || !this.player.needsDevice) {
        const reason = this.player.snapshot().notice;
        this.player.showNotice("");
        throw new Error(reason);
      }
      await this.pause(run, LOOK_MS);
      if (run.ended) return;
    }
  }

  /** Wait, or until there is something to look at sooner. */
  private pause(run: Run, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        run.look = null;
        resolve();
      };
      const timer = setTimeout(done, ms);
      run.look = done;
    });
  }
}

function only<T>(items: T[]): T | null {
  return items.length === 1 ? items[0]! : null;
}

function usable(devices: SpotifyDevice[]): SpotifyDevice[] {
  return devices.filter((device) => device.id && !device.restricted);
}
