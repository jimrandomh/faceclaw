import { errorMessage } from "../../native/spotify-player";
import type { SpotifyService } from "../../native/spotify-service";
import type { SpotifyDevice, SpotifyPlayRequest } from "../../native/spotify-web-api";
import type { LayerContext } from "../../ui/layers";
import { SpotifyListLayer } from "./list-layer";

const DEVICE_TYPE_LABELS: Record<string, string> = {
  smartphone: "Phone",
  castvideo: "TV",
  castaudio: "Speaker",
  avr: "Speaker",
};

/** What to show as playing between picking something and Spotify reporting it. */
export type SpotifyStarting = { title: string; subtitle: string };

/** Something to play, and what to call it meanwhile. */
export type SpotifyPick = SpotifyStarting & { request: SpotifyPlayRequest; shuffle?: boolean };

export type PlayOnHost = {
  /** Playback of a pick is starting; `done` settles with whether it worked. */
  onStarting(starting: SpotifyStarting, done: Promise<boolean>): void;
  requestRender(): void;
};

/**
 * Starts music, on the device in use or one of choice. A pick with nowhere to
 * play asks where, and is kept until it has.
 */
export class PlayOn {
  /** Only the latest pick may still ask where to play. */
  private serial = 0;

  constructor(
    private readonly service: SpotifyService,
    private readonly host: PlayOnHost,
  ) {}

  /** Forget what was about to start. */
  cancel(): void {
    this.serial++;
  }

  /** The play button: pause, or go on with what is paused or played last. */
  playPause(ctx: LayerContext): void {
    if (this.service.player.snapshot().playbackState === "playing") void this.service.player.playPause();
    else this.play(ctx, null);
  }

  /** Play a pick, or with none go on, and go back to the player, which names it right away. */
  play(ctx: LayerContext, pick: SpotifyPick | null, device: SpotifyDevice | null = null): void {
    ctx.stack.clearToBase();
    this.cancel();
    const player = this.service.player;
    const request = pick?.request ?? {};
    const done = pick?.shuffle ? player.startShuffled(request, device) : player.startPlayback(request, device);
    if (pick) this.host.onStarting(pick, done);
    else if (!player.currentItem()) this.host.onStarting({ title: "Your last music", subtitle: "" }, done);
    const serial = this.serial;
    void done.then((ok) => {
      if (ok || !player.needsDevice || serial !== this.serial || !ctx.stack.isAtBase()) return;
      // The page of devices says as much; that the one chosen has gone it doesn't.
      if (!device) player.showNotice("");
      this.openDevices(ctx, pick);
      this.host.requestRender();
    });
  }

  /** Choose where to play a pick, or with none what is on. */
  openDevices(ctx: LayerContext, pick: SpotifyPick | null): void {
    const { client, player } = this.service;
    let devices: SpotifyDevice[] | null = null;
    let error = "";
    ctx.stack.push(new SpotifyListLayer({
      title: pick ? `Play "${pick.title}" on` : "Play on",
      empty: "No device has Spotify open. Open Spotify on your phone, computer or speaker.",
      rows: () => devices && devices.map((device) => ({
        key: device.id,
        title: device.name,
        subtitle: DEVICE_TYPE_LABELS[device.type.toLowerCase()] ?? device.type,
        icon: "speaker",
        active: device.active,
        onSelect: (rowCtx) => this.play(rowCtx, pick, device),
      })),
      error: () => error,
      load: (changed) => {
        error = "";
        void client.devices().then((listed) => {
          devices = listed.filter((device) => device.id && !device.restricted);
        }, (reason) => { error = errorMessage(reason); }).then(changed);
      },
    }, () => player.snapshot().notice ?? ""));
  }
}
