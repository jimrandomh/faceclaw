import type { GrayImage } from "../../graphics/image";
import { getDefaultMediumFont, getDefaultSmallFont } from "../../graphics/ui-fonts";
import type { SpotifyPlayer } from "../../native/spotify-player";
import { GESTURE_CLICK, GESTURE_SCROLL, gestureHints, type InputEvent } from "../../ui/gestures";
import { type Layer, type LayerContext, type PaintBelow } from "../../ui/layers";
import { CONTEXT_MENU_DIM } from "../../ui/menu";
import { clamp } from "../../util/numeric-util";
import { formatMediaTime } from "../music/media-time";
import { drawProgressBar } from "./now-playing";

/** Spotify asks for 15 seconds, for podcasts. */
const STEP_MS = 15_000;
const BOX_WIDTH = 340;
const BOX_RADIUS = 8;
const BOX_VALUE = 1;
const BOX_BORDER_VALUE = 95;
const BOX_PAD = 18;
const ROW_GAP = 14;
const BAR_HEIGHT = 5;

/** Pick a place in the current song: scroll by a step, click to jump, double-click to leave it be. */
export class SeekModalLayer implements Layer {
  readonly dimUnderneath = CONTEXT_MENU_DIM;
  private positionMs: number;
  private readonly durationMs: number;

  constructor(private readonly player: SpotifyPlayer) {
    const media = player.snapshot();
    this.positionMs = Math.max(0, media.positionMs);
    this.durationMs = Math.max(0, media.durationMs);
  }

  paint(ctx: LayerContext, paintBelow: PaintBelow): GrayImage {
    const image = paintBelow();
    const small = getDefaultSmallFont();
    const medium = getDefaultMediumFont();
    const { width, height } = ctx.stack.getBaseSize();
    const boxWidth = Math.min(BOX_WIDTH, width);
    const boxHeight = 2 * BOX_PAD + medium.lineHeight + ROW_GAP + BAR_HEIGHT + ROW_GAP + small.lineHeight;
    const x = (width - boxWidth) >> 1;
    let y = (height - boxHeight) >> 1;
    image.fillRoundedRect(x, y, boxWidth, boxHeight, BOX_VALUE, BOX_RADIUS);
    image.drawRoundedRect(x, y, boxWidth, boxHeight, BOX_BORDER_VALUE, BOX_RADIUS);
    y += BOX_PAD;
    const time = `${formatMediaTime(this.positionMs)} / ${formatMediaTime(this.durationMs)}`;
    image.drawText(medium, x + ((boxWidth - medium.measureText(time)) >> 1), y, time, 245);
    y += medium.lineHeight + ROW_GAP;
    drawProgressBar(image, x + BOX_PAD, y, boxWidth - 2 * BOX_PAD, this.durationMs ? this.positionMs / this.durationMs : 0);
    y += BAR_HEIGHT + ROW_GAP;
    const hint = gestureHints([[GESTURE_SCROLL, "move"], [GESTURE_CLICK, "jump"]]);
    image.drawText(small, x + ((boxWidth - small.measureText(hint)) >> 1), y, hint, 120);
    return image;
  }

  handleInput(event: InputEvent, ctx: LayerContext): void {
    switch (event.type) {
      case "scroll-up":
        this.move(-STEP_MS);
        return;
      case "scroll-down":
        this.move(STEP_MS);
        return;
      case "click":
        ctx.stack.pop();
        void this.player.seekTo(this.positionMs);
        return;
      case "double-click":
        ctx.stack.pop();
        return;
      default:
        return;
    }
  }

  private move(byMs: number): void {
    this.positionMs = clamp(this.positionMs + byMs, 0, this.durationMs);
  }
}
