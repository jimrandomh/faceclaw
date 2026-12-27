import { type IconName } from "../../graphics/icons";
import { GrayImage, type UiFont } from "../../graphics/image";
import { truncateText, wrapText } from "../../graphics/textwrap";
import { getDefaultMediumFont, getDefaultSmallFont } from "../../graphics/ui-fonts";
import { SPOTIFY_APP_NAME, type SpotifyStarting } from "../../native/spotify-player";
import type { SpotifyService } from "../../native/spotify-service";
import type { SpotifyStartStatus } from "../../native/spotify-starter";
import type { MediaControllerState } from "../../native/media-types";
import { spotifyClientIdSetting } from "../../ui/dashboard-settings";
import { isValidSpotifyClientId } from "../../native/spotify-auth";
import { GESTURE_CLICK, type InputEvent } from "../../ui/gestures";
import { type Layer, type LayerContext } from "../../ui/layers";
import { drawSelectionHighlight } from "../../ui/menu";
import { lineStep } from "../../ui/metrics";
import { clamp } from "../../util/numeric-util";
import { formatMediaTime } from "../music/media-time";
import { drawSpotifyMark, SPOTIFY_MARK_CLEARANCE, SPOTIFY_MARK_SIZE } from "./attribution";
import { drawIcon } from "./tinted-icon";

/** The cover takes the height the controls leave, up to this. */
const ART_MAX_SIZE = 144;
/** Spotify asks for covers with rounded corners and nothing else done to them. */
const ART_RADIUS = 4;
const ART_PLACEHOLDER_ICON_SIZE = 64;
const ART_PLACEHOLDER_VALUE = 90;
const META_GAP = 16;
const LINE_GAP = 4;
const TITLE_MAX_LINES = 2;
const TITLE_VALUE = 255;
const ARTIST_VALUE = 190;
const DETAIL_VALUE = 120;
const NOTICE_VALUE = 210;
/** Lines kept for why a device didn't start. */
const DEVICE_START_DETAIL_LINES = 3;
const PROGRESS_HEIGHT = 5;
const PROGRESS_TRACK_VALUE = 45;
const PROGRESS_FILL_VALUE = 200;
const PROGRESS_TIME_GAP = 4;
const TIME_VALUE = 140;
const ROW_GAP = 8;
const CONTROL_ICON_SIZE = 26;
const CONTROL_HEIGHT = 40;
const CONTROL_WIDTH = 64;
const CONTROL_RADIUS = 8;
const CONTROL_VALUE = 190;
const CONTROL_SELECTED_VALUE = 255;
const CONTROL_DISABLED_VALUE = 60;
const SETUP_ICON_SIZE = 56;
const SETUP_GAP = 12;
const SETUP_HINT_VALUE = 150;
/** The setup page's text keeps to this share of the window. */
const SETUP_TEXT_SHARE = 0.8;

export type ControlId = "previous" | "play" | "next" | "more";

type Control = { id: ControlId; icon: IconName; enabled: boolean };

export type NowPlayingHost = {
  playPause(ctx: LayerContext): void;
  /** Open the page with everything else. */
  openMore(ctx: LayerContext): void;
  /** Open the sign-in menu, to enter a client ID. */
  openSetup(ctx: LayerContext): void;
  /** How starting a device goes, or null. */
  deviceStart(): SpotifyStartStatus | null;
  /** Back, from the app's front page. */
  leave(): void;
};

/**
 * The Spotify app's front page: what is playing, and one row of controls with
 * play in hand. Up, down and right step along the row; left always goes back.
 * Everything but the controls used all the time is a page behind the last one.
 * Signed out, it is a one-click sign-in.
 */
export class NowPlayingLayer implements Layer {
  readonly acceptsDirectional = true;
  private selected: ControlId = "play";
  private art: { version: number; size: number; image: GrayImage | null } | null = null;
  /** A pick Spotify has yet to report, and the item it replaces. */
  private starting: (SpotifyStarting & { insteadOf: string }) | null = null;

  constructor(
    private readonly service: SpotifyService,
    private readonly host: NowPlayingHost,
  ) {}

  /** Name a pick as playing until Spotify reports it, or until it turns out not to start. */
  showStarting(starting: SpotifyStarting, done: Promise<boolean>, changed: () => void): void {
    const shown = { ...starting, insteadOf: this.currentUri() };
    this.starting = shown;
    this.selected = "play";
    void done.then((ok) => {
      if (ok || this.starting !== shown) return;
      this.starting = null;
      changed();
    });
  }

  /** Spotify reported its state. */
  playerChanged(): void {
    if (this.starting && this.currentUri() !== this.starting.insteadOf) this.starting = null;
  }

  /** Spotify had long enough to report the pick (the same song picked again never shows as a change). */
  startingSettled(): void {
    this.starting = null;
  }

  paint(ctx: LayerContext): GrayImage {
    const { width, height, padding } = ctx.stack.getBaseSize();
    const image = new GrayImage(width, height, 0);
    if (!this.service.account()) {
      this.paintSetup(image, padding.top, height - padding.bottom, width);
      return image;
    }
    const left = padding.left;
    const right = width - padding.right;
    const bottom = height - padding.bottom;
    const controlsY = bottom - CONTROL_HEIGHT;
    const artSize = Math.min(ART_MAX_SIZE, controlsY - ROW_GAP - padding.top);
    const media = this.service.player.snapshot();
    const top = padding.top + ((controlsY - ROW_GAP - padding.top - artSize) >> 1);
    this.paintArt(image, media, left, top, artSize);
    this.paintMeta(image, media, left + artSize + META_GAP, top, right, top + artSize);

    this.paintControls(image, this.controls(media), { x: left, y: controlsY, width: right - left }, ctx.stack.isFocused());
    return image;
  }

  handleInput(event: InputEvent, ctx: LayerContext): void {
    if (event.type === "swipe-left") {
      this.host.leave();
      return;
    }
    if (!this.service.account()) {
      if (event.type === "click" || event.type === "swipe-right") this.setup(ctx);
      return;
    }
    const controls = this.controls(this.service.player.snapshot());
    switch (event.type) {
      case "scroll-up":
      case "swipe-up":
        this.step(controls, -1);
        return;
      case "scroll-down":
      case "swipe-down":
      case "swipe-right":
        this.step(controls, 1);
        return;
      case "click":
        if (controls.find((control) => control.id === this.selected)?.enabled) this.activate(ctx);
        return;
      default:
        return;
    }
  }

  /** Commands are not awaited: the player shows their effect at once, and the repaint waits for this handler. */
  private activate(ctx: LayerContext): void {
    switch (this.selected) {
      case "previous":
        void this.service.player.skipPrevious();
        return;
      case "play":
        this.host.playPause(ctx);
        return;
      case "next":
        void this.service.player.skipNext();
        return;
      case "more":
        this.host.openMore(ctx);
    }
  }

  private setup(ctx: LayerContext): void {
    if (this.service.signInStatus().phase === "waiting") this.service.cancelSignIn();
    else if (isValidSpotifyClientId(spotifyClientIdSetting.get())) void this.service.signIn();
    else this.host.openSetup(ctx);
  }

  private controls(media: MediaControllerState): Control[] {
    return [
      { id: "previous", icon: "skip-back", enabled: media.available && media.canSkipPrevious },
      // With nothing playing, this puts the last music on again.
      { id: "play", icon: media.playbackState === "playing" ? "pause" : "play", enabled: !media.available || media.canPlayPause },
      { id: "next", icon: "skip-forward", enabled: media.available && media.canSkipNext },
      { id: "more", icon: "ellipsis", enabled: true },
    ];
  }

  /** Move the selection along the enabled controls, round either end. */
  private step(controls: Control[], delta: -1 | 1): void {
    let index = controls.findIndex((control) => control.id === this.selected);
    for (let tries = 0; tries < controls.length; tries++) {
      index = (index + delta + controls.length) % controls.length;
      if (controls[index]!.enabled) {
        this.selected = controls[index]!.id;
        return;
      }
    }
  }

  private paintControls(image: GrayImage, controls: Control[], box: { x: number; y: number; width: number }, focused: boolean): void {
    const cell = box.width / controls.length;
    const height = CONTROL_HEIGHT;
    const width = Math.min(Math.floor(cell), CONTROL_WIDTH);
    const iconSize = CONTROL_ICON_SIZE;
    controls.forEach((control, index) => {
      const center = Math.round(box.x + (index + 0.5) * cell);
      const selected = control.id === this.selected;
      if (selected) drawSelectionHighlight(image, center - (width >> 1), box.y, width, height, focused, CONTROL_RADIUS);
      const value = !control.enabled ? CONTROL_DISABLED_VALUE : selected ? CONTROL_SELECTED_VALUE : CONTROL_VALUE;
      drawIcon(image, control.icon, iconSize, center - (iconSize >> 1), box.y + ((height - iconSize) >> 1), value);
    });
  }

  private paintArt(image: GrayImage, media: MediaControllerState, x: number, y: number, size: number): void {
    if (size <= 0) return;
    if (this.art?.version !== media.artVersion || this.art.size !== size) {
      const cover = this.service.player.getAlbumArt(size);
      this.art = { version: media.artVersion, size, image: cover && withRoundedCorners(cover, ART_RADIUS) };
    }
    const art = this.starting || this.host.deviceStart() ? null : this.art.image;
    if (art) {
      image.bitBlt(art, x + Math.max(0, (size - art.width) >> 1), y + Math.max(0, (size - art.height) >> 1));
      return;
    }
    const iconSize = Math.min(ART_PLACEHOLDER_ICON_SIZE, size);
    image.drawRoundedRect(x, y, size, size, ART_PLACEHOLDER_VALUE, ART_RADIUS);
    drawIcon(image, "music", iconSize, x + ((size - iconSize) >> 1), y + ((size - iconSize) >> 1), ART_PLACEHOLDER_VALUE);
  }

  /** Title, artist and where it plays, from the top; the progress bar at the bottom, level with the cover's edge. */
  private paintMeta(image: GrayImage, media: MediaControllerState, x: number, top: number, right: number, bottom: number): void {
    const small = getDefaultSmallFont();
    const medium = getDefaultMediumFont();
    const width = right - x;
    const barY = bottom - PROGRESS_HEIGHT;
    const timeY = barY - PROGRESS_TIME_GAP - small.ascent;
    drawSpotifyMark(image, right - SPOTIFY_MARK_SIZE, top);
    const titleWidth = width - SPOTIFY_MARK_SIZE - SPOTIFY_MARK_CLEARANCE;
    const deviceStart = this.host.deviceStart();
    if (deviceStart) {
      this.paintDeviceStart(image, deviceStart, { x, top, width: titleWidth, bottom });
      return;
    }
    const starting = this.starting;
    const title = starting?.title || media.title || (media.available ? SPOTIFY_APP_NAME : "Nothing playing");
    const artist = starting?.subtitle ?? (media.available ? media.artist : "Play goes on with your last music.");
    // Two small lines always fit under the title: the artist, and the notice or device.
    const titleRoom = timeY - top - 2 * lineStep(small) - LINE_GAP;
    const titleLines = clamp(Math.floor(titleRoom / lineStep(medium)), 1, TITLE_MAX_LINES);
    let y = top;
    for (const line of fitLines(medium, title, titleWidth, titleLines)) {
      image.drawText(medium, x, y, line, TITLE_VALUE);
      y += lineStep(medium);
    }
    y += LINE_GAP;
    if (artist) image.drawText(small, x, y, truncateText(small, artist, width), ARTIST_VALUE);
    y += lineStep(small);
    // A notice needs reading in full; it may take the progress bar's place.
    if (media.notice) {
      for (const line of fitLines(small, media.notice, width, Math.max(1, Math.floor((bottom - y) / lineStep(small))))) {
        image.drawText(small, x, y, line, NOTICE_VALUE);
        y += lineStep(small);
      }
      return;
    }
    const detail = starting ? "Starting..." : media.appName !== SPOTIFY_APP_NAME ? media.appName : media.album;
    if (detail && y + small.lineHeight <= timeY) image.drawText(small, x, y, truncateText(small, detail, width), DETAIL_VALUE);
    if (starting || media.durationMs <= 0 || media.positionMs < 0) return;
    const duration = formatMediaTime(media.durationMs);
    image.drawText(small, x, timeY, formatMediaTime(media.positionMs), TIME_VALUE);
    image.drawText(small, right - small.measureText(duration), timeY, duration, TIME_VALUE);
    drawProgressBar(image, x, barY, width, media.positionMs / media.durationMs);
  }

  private paintDeviceStart(image: GrayImage, start: SpotifyStartStatus, box: { x: number; top: number; width: number; bottom: number }): void {
    const { x, top, width, bottom } = box;
    const small = getDefaultSmallFont();
    const medium = getDefaultMediumFont();
    const detailTop = bottom - DEVICE_START_DETAIL_LINES * lineStep(small);
    let y = top;
    for (const line of fitLines(medium, start.title, width, Math.max(1, Math.floor((detailTop - top) / lineStep(medium))))) {
      image.drawText(medium, x, y, line, TITLE_VALUE);
      y += lineStep(medium);
    }
    y += LINE_GAP;
    for (const line of fitLines(small, start.detail, width, DEVICE_START_DETAIL_LINES)) {
      image.drawText(small, x, y, line, start.failed ? NOTICE_VALUE : ARTIST_VALUE);
      y += lineStep(small);
    }
  }

  private paintSetup(image: GrayImage, top: number, bottom: number, width: number): void {
    const small = getDefaultSmallFont();
    const medium = getDefaultMediumFont();
    const status = this.service.signInStatus();
    const ready = isValidSpotifyClientId(spotifyClientIdSetting.get());
    const [message, action] = status.phase === "waiting" ? ["Finish signing in on your phone.", "cancel"]
      : !ready ? ["Spotify needs a client ID to connect.", "set up"]
        : [status.error || "Play and control your music from here.", "sign in"];
    const lines = wrapText(small, message!, Math.round(width * SETUP_TEXT_SHARE));
    const contentHeight = SETUP_ICON_SIZE + SETUP_GAP + lineStep(medium) + lines.length * lineStep(small) + SETUP_GAP + small.lineHeight;
    let y = top + Math.max(0, Math.round((bottom - top - contentHeight) / 2));
    const centered = (font: UiFont, text: string, value: number) => image.drawText(font, Math.round((width - font.measureText(text)) / 2), y, text, value);
    drawIcon(image, "spotify", SETUP_ICON_SIZE, Math.round((width - SETUP_ICON_SIZE) / 2), y, TITLE_VALUE);
    y += SETUP_ICON_SIZE + SETUP_GAP;
    centered(medium, SPOTIFY_APP_NAME, TITLE_VALUE);
    y += lineStep(medium);
    for (const line of lines) {
      centered(small, line, ARTIST_VALUE);
      y += lineStep(small);
    }
    y += SETUP_GAP;
    centered(small, `${GESTURE_CLICK} ${action}`, SETUP_HINT_VALUE);
  }

  private currentUri(): string {
    return this.service.player.currentItem()?.uri ?? "";
  }
}

export function drawProgressBar(image: GrayImage, x: number, y: number, width: number, share: number): void {
  const radius = PROGRESS_HEIGHT >> 1;
  image.fillRoundedRect(x, y, width, PROGRESS_HEIGHT, PROGRESS_TRACK_VALUE, radius);
  const filled = Math.round(width * clamp(share, 0, 1));
  if (filled > 0) image.fillRoundedRect(x, y, Math.max(PROGRESS_HEIGHT, filled), PROGRESS_HEIGHT, PROGRESS_FILL_VALUE, radius);
}

/** A copy of the cover with its corners cut to `radius`. */
function withRoundedCorners(art: GrayImage, radius: number): GrayImage {
  const { width, height } = art;
  const rounded = new GrayImage(width, height, 0);
  rounded.bitBlt(art, 0, 0);
  for (let row = 0; row < radius; row++) {
    // How far the circle's edge is from the side, at the middle of this row.
    const inset = Math.round(radius - Math.sqrt(radius ** 2 - (radius - row - 0.5) ** 2));
    for (const y of [row, height - 1 - row]) {
      rounded.fillRect(0, y, inset, 1, 0);
      rounded.fillRect(width - inset, y, inset, 1, 0);
    }
  }
  return rounded;
}

/** Wrap to at most `maxLines`, ending the last one in an ellipsis if there is more. */
function fitLines(font: UiFont, text: string, width: number, maxLines: number): string[] {
  const lines = wrapText(font, text, width);
  if (lines.length <= maxLines) return lines;
  return [...lines.slice(0, maxLines - 1), truncateText(font, lines.slice(maxLines - 1).join(" "), width)];
}
