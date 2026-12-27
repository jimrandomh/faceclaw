import { type GrayImage } from "../../graphics/image";
import { getDefaultMediumFont, getDefaultSmallFont } from "../../graphics/ui-fonts";
import type { MediaControllerBridge } from "../../native/media-types";
import { GESTURE_CLICK, GESTURE_SCROLL_DOWN, GESTURE_SCROLL_UP, type InputEvent } from "../../ui/gestures";
import { type Layer, type LayerContext, type PaintBelow } from "../../ui/layers";
import { clamp } from "../../util/numeric-util";

/** Centered volume control overlay; scroll gestures adjust a player's 0..100 volume by two. */
export class VolumeModalLayer implements Layer {
  private volume: number;

  constructor(private readonly player: Pick<MediaControllerBridge, "getMediaVolumePercent" | "setMediaVolumePercent">) {
    this.volume = clamp(player.getMediaVolumePercent(), 0, 100);
  }

  paint(ctx: LayerContext, paintBelow: PaintBelow): GrayImage {
    const image = paintBelow();
    const small = getDefaultSmallFont();
    const medium = getDefaultMediumFont();
    const { width, height } = ctx.stack.getBaseSize();
    const boxWidth = 340;
    const boxHeight = 150;
    const x = ((width - boxWidth) / 2) | 0;
    const y = ((height - boxHeight) / 2) | 0;

    image.fillRoundedRect(x, y, boxWidth, boxHeight, 1, 8);
    image.drawRoundedRect(x, y, boxWidth, boxHeight, 95, 8);
    image.drawText(small, x + 18, y + 14, "Media volume", 180);

    const value = `${this.volume} / 100`;
    const valueX = x + (((boxWidth - medium.measureText(value)) / 2) | 0);
    image.drawText(medium, valueX, y + 45, value, 245);

    const barX = x + 28;
    const barY = y + 83;
    const barWidth = boxWidth - 56;
    image.drawRect(barX, barY, barWidth, 9, 65);
    image.fillRect(barX + 1, barY + 1, Math.round((barWidth - 2) * this.volume / 100), 7, 175);

    const hint = `${GESTURE_SCROLL_UP} +2   ${GESTURE_SCROLL_DOWN} -2   ${GESTURE_CLICK} done`;
    const hintX = x + (((boxWidth - small.measureText(hint)) / 2) | 0);
    image.drawText(small, hintX, y + 116, hint, 120);
    return image;
  }

  handleInput(event: InputEvent, ctx: LayerContext): void {
    if (event.type === "scroll-up") {
      this.adjust(2);
    } else if (event.type === "scroll-down") {
      this.adjust(-2);
    } else if (event.type === "click" || event.type === "double-click") {
      ctx.stack.pop();
    }
  }

  private adjust(delta: number): void {
    this.volume = clamp(this.volume + delta, 0, 100);
    this.player.setMediaVolumePercent(this.volume);
  }
}
