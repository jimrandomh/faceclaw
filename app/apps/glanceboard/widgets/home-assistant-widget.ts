import { type GrayImage } from "../../../graphics/image";
import { truncateText } from "../../../graphics/textwrap";
import { lineStep } from "../../../ui/metrics";
import { errorText, summarizeHome } from "../../home-assistant/ha-model";
import { homeAssistant, type HaSnapshot } from "../../home-assistant/ha-client";
import { glanceFont } from "../glance-font";
import { type GlanceCard, type GlanceWidget } from "../widget";

const TITLE = "Home";
const REFRESH_INTERVAL_MS = 30_000;
/** Rows between the big count and the room list. */
const COUNT_GAP = 2;
/** A row fits while its glyph line clears this margin above the bottom edge. */
const BOTTOM_MARGIN = 2;

/**
 * How many lights, switches and fans are on in Home Assistant, with the
 * rooms that have something on under it. Fetches the device list itself,
 * and only while the board is showing. Its URL and token are the Home app's.
 */
export class HomeAssistantWidget implements GlanceWidget {
  private state: HaSnapshot = homeAssistant.snapshot();
  private unsubscribe: (() => void) | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  start(requestRender: () => void): void {
    this.stop();
    this.unsubscribe = homeAssistant.onChange(() => {
      this.state = homeAssistant.snapshot();
      requestRender();
    });
    const refresh = (): void => void homeAssistant.refresh();
    refresh();
    this.timer = setInterval(refresh, REFRESH_INTERVAL_MS);
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  paint(image: GrayImage, card: GlanceCard): void {
    const pad = card.padding;
    const small = glanceFont.small();
    const large = glanceFont.large();
    const step = lineStep(small);
    const width = image.width - 2 * pad;
    image.drawText(small, pad, pad, TITLE, 150);

    const { devices, error, loaded } = this.state;
    if (error && devices.length === 0) {
      image.drawText(small, pad, pad + step + 4, truncateText(small, errorText(error), width), 140);
      return;
    }
    if (!loaded) {
      image.drawText(small, pad, pad + step + 4, "Loading...", 140);
      return;
    }
    const glance = summarizeHome(devices);
    const countY = pad + step;
    const count = `${glance.on}`;
    image.drawText(large, pad, countY, count, 230);
    image.drawText(small, pad + large.measureText(count) + pad, countY + large.lineHeight - small.lineHeight, "on", 140);
    let y = countY + large.lineHeight + COUNT_GAP;
    for (const room of glance.rooms) {
      if (y + small.lineHeight > image.height - BOTTOM_MARGIN) break;
      image.drawText(small, pad, y, truncateText(small, `${room.name} ${room.on}`, width), 160);
      y += step;
    }
  }
}
