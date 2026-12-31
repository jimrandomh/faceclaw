import type { IconName } from "../../graphics/icons";
import type { SpotifyPlayer } from "../../native/spotify-player";
import type { SpotifyService } from "../../native/spotify-service";
import type { SpotifyRepeat } from "../../native/spotify-web-api";
import type { LayerContext } from "../../ui/layers";
import { SpotifyMenuLayer } from "../music/spotify-menu";
import { VolumeModalLayer } from "../music/volume-modal";
import { SpotifyListLayer, type SpotifyRow } from "./list-layer";

const REPEAT_LABELS: Record<SpotifyRepeat, string> = { off: "Off", context: "All", track: "One" };

type Open = (ctx: LayerContext) => void;
export type MorePageHost = Record<"search" | "library" | "queue" | "devices" | "song", Open>;

/**
 * Everything the front page's controls leave out, most used first. A row that
 * opens something takes this page's place, so going back from there leads
 * straight to the player; a row that switches something stays.
 */
export function openMorePage(ctx: LayerContext, service: SpotifyService, host: MorePageHost): void {
  const { player } = service;
  const opening = (title: string, icon: IconName, open: Open, extra: Partial<SpotifyRow> = {}): SpotifyRow => ({
    key: title, title, icon, opens: true, ...extra,
    onSelect: (rowCtx) => {
      rowCtx.stack.pop();
      open(rowCtx);
    },
  });
  const switching = (action: string, title: string, icon: IconName, subtitle: string, act = () => player.sendCustomAction(action)): SpotifyRow => ({
    key: action, title, icon, subtitle, onSelect: () => void act(),
  });

  const rows = (): SpotifyRow[] => {
    const modes = player.modes();
    const playing = player.currentItem();
    const volume = player.getMediaVolumePercent();
    return [
      opening("Search", "search", host.search),
      opening("Library", "library", host.library),
      opening("Play on", "speaker", host.devices, { subtitle: player.currentDevice()?.name }),
      ...(volume >= 0 ? [opening("Volume", "volume", (rowCtx) => rowCtx.stack.push(new VolumeModalLayer(player)), { subtitle: `${volume}%` })] : []),
      ...(modes && modes.liked !== null ? [modes.liked
        ? switching("like", "In Liked Songs", "circle-check", "", () => toggleLiked(player))
        : switching("like", "Add to Liked Songs", "circle-plus", "", () => toggleLiked(player))] : []),
      ...(playing ? [opening("Queue", "list-music", host.queue)] : []),
      ...(modes?.canShuffle ? [switching("shuffle", "Shuffle", "shuffle", modes.shuffle ? "On" : "Off")] : []),
      ...(modes?.canRepeat ? [switching("repeat", "Repeat", modes.repeat === "track" ? "repeat-1" : "repeat", REPEAT_LABELS[modes.repeat])] : []),
      ...(playing ? [opening("This song", "music", host.song, { subtitle: playing.name })] : []),
      opening("Account", "settings", (rowCtx) => rowCtx.stack.push(new SpotifyMenuLayer(service, true))),
    ];
  };
  ctx.stack.push(new SpotifyListLayer({ title: "More", empty: "", rows, error: () => "", load: () => {} },
    () => player.snapshot().notice ?? ""));
}

/** Add the song to Liked Songs or take it out, and say so once Spotify has. */
async function toggleLiked(player: SpotifyPlayer): Promise<void> {
  const adding = !player.modes()?.liked;
  await player.sendCustomAction("like");
  if (Boolean(player.modes()?.liked) === adding) player.showNotice(adding ? "Added to Liked Songs" : "Removed from Liked Songs");
}
