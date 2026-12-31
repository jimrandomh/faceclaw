import { errorMessage, type SpotifyPick, type SpotifyStarting } from "../../native/spotify-player";
import type { SpotifyService } from "../../native/spotify-service";
import { SpotifyStarter } from "../../native/spotify-starter";
import type { SpotifyDevice } from "../../native/spotify-web-api";
import type { LayerContext } from "../../ui/layers";
import { SpotifyListLayer, type SpotifyRow } from "./list-layer";
import { type StartableDevice, startableDevices } from "./startable-devices";

const DEVICE_TYPE_LABELS: Record<string, string> = {
  smartphone: "Phone",
  castvideo: "TV",
  castaudio: "Speaker",
  avr: "Speaker",
};

export type PlayOnHost = {
  /** Playback of a pick is starting; `done` settles with whether it worked. */
  onStarting(starting: SpotifyStarting, done: Promise<boolean>): void;
  requestRender(): void;
};

/**
 * Starts music, on the device in use or one of choice: those with Spotify
 * open, and those Faceclaw can open it on. A pick with nowhere to play asks
 * where, and is kept until it has.
 */
export class PlayOn {
  readonly starter: SpotifyStarter;
  /** Only the latest pick may still ask where to play. */
  private serial = 0;

  constructor(
    private readonly service: SpotifyService,
    private readonly host: PlayOnHost,
  ) {
    this.starter = new SpotifyStarter(service.client, service.player, () => host.requestRender());
  }

  /** Forget what was about to start. */
  cancel(): void {
    this.serial++;
    this.starter.cancel();
  }

  /** The play button: pause, or go on with what is paused or played last; while a device is starting, choose another. */
  playPause(ctx: LayerContext): void {
    const starting = this.starter.status();
    if (starting) this.openDevices(ctx, starting.pick);
    else if (this.service.player.snapshot().playbackState === "playing") void this.service.player.playPause();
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
    const { client, opener, player } = this.service;
    const startable = startableDevices(opener);
    let listed: SpotifyDevice[] | null = null;
    let error = "";
    const rows = (devices: SpotifyDevice[]): SpotifyRow[] => [
      ...devices.map((device): SpotifyRow => ({
        key: device.id,
        title: device.name,
        subtitle: DEVICE_TYPE_LABELS[device.type.toLowerCase()] ?? device.type,
        icon: "speaker",
        active: device.active,
        onSelect: (rowCtx) => this.play(rowCtx, pick, device),
      })),
      ...startable.filter((each) => !devices.some((device) => each.isDevice(device))).map((each): SpotifyRow => ({
        key: each.key,
        title: each.title,
        subtitle: each.hint,
        icon: each.icon,
        onSelect: (rowCtx) => this.startOn(rowCtx, each, pick),
      })),
    ];
    ctx.stack.push(new SpotifyListLayer({
      title: pick ? `Play "${pick.title}" on` : "Play on",
      empty: "No devices.",
      rows: () => listed && rows(listed),
      error: () => error,
      load: (changed) => {
        error = "";
        void client.devices().then((devices) => {
          listed = devices.filter((device) => device.id && !device.restricted);
        }, (reason) => { error = errorMessage(reason); }).then(changed);
      },
    }, () => player.snapshot().notice ?? ""));
  }

  private startOn(ctx: LayerContext, target: StartableDevice, pick: SpotifyPick | null): void {
    ctx.stack.clearToBase();
    this.cancel();
    void this.starter.start(target, pick);
  }
}
