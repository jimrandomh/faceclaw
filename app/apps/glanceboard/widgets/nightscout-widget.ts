import { GrayImage } from "../../../graphics/image";
import { truncateText } from "../../../graphics/textwrap";
import { nightscoutBridge, type NightscoutState } from "../../../native/nightscout-bridge";
import { isNightscoutSettingsConfigured, loadNightscoutThresholds } from "../../../ui/dashboard-settings";
import { lineStep } from "../../../ui/metrics";
import { formatAgeShortFromTimestamp } from "~/util/date-util";
import { evaluateNightscoutAlerts } from "../../nightscout/nightscout-alerts";
import {
  drawDirectionIndicator,
  drawNightscoutGraph,
  drawNightscoutValueStrikeThrough,
  formatDelta,
  isNightscoutPointStale,
} from "../../nightscout/nightscout";
import { glanceFont } from "../glance-font";
import { type GlanceCard, type GlanceWidget } from "../widget";

const TITLE = "Nightscout";
/** Width of the readout column left of the graph. */
const READOUT_WIDTH = 96;
/** Rows between the glucose value and the lines under it. */
const VALUE_GAP = 2;
/** Columns between the glucose value and its units. */
const UNITS_GAP = 4;
/** A row fits while its glyph line clears this margin above the bottom edge. */
const BOTTOM_MARGIN = 2;

/**
 * Current glucose (struck through once older than the app's staleness
 * limit) with delta, trend, age and IOB beside the Nightscout app's 2-hour
 * graph, plus any of cannula age, reservoir, pump battery and loop age that
 * breach the limits in Nightscout settings, inverted as the app shows them.
 * On a card too short for all of the readout, the card's name goes first,
 * then the readout's last lines. The bridge polls on its own for the whole
 * session, so the widget only subscribes; a minute tick keeps the age and
 * staleness moving during a stalled fetch.
 */
export class NightscoutWidget implements GlanceWidget {
  private state: NightscoutState = nightscoutBridge.snapshot();
  private unsubscribe: (() => void) | null = null;
  private tick: ReturnType<typeof setInterval> | null = null;

  start(requestRender: () => void): void {
    this.unsubscribe = nightscoutBridge.onStateChange((state) => {
      this.state = state;
      requestRender();
    });
    this.tick = setInterval(requestRender, 60_000);
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.tick !== null) clearInterval(this.tick);
    this.tick = null;
  }

  paint(image: GrayImage, card: GlanceCard): void {
    const pad = card.padding;
    const small = glanceFont.small();
    const large = glanceFont.large();
    const state = this.state;
    const nowMs = Date.now();
    const step = lineStep(small);
    const drawTitle = () => image.drawText(small, pad, pad, TITLE, 150);

    if (!isNightscoutSettingsConfigured() || state.configurationMissing) {
      drawTitle();
      image.drawText(small, pad, pad + step + 4, "Not configured", 140);
      image.drawText(small, pad, pad + 2 * step + 4, "Set the site URL in the Nightscout app", 100);
      return;
    }
    const latest = state.latest;
    if (!state.available || !latest) {
      drawTitle();
      image.drawText(small, pad, pad + step + 4, "No data", 140);
      image.drawText(small, pad, pad + 2 * step + 4, truncateText(small, state.status, image.width - 2 * pad), 100);
      return;
    }

    // Readout column: big value, units, then delta + trend, age and IOB, a
    // line each.
    const deltaText = `${formatDelta(state.delta)} `;
    const readoutLines: ((y: number) => void)[] = [
      (y) => {
        image.drawText(small, pad, y, deltaText, 180);
        drawDirectionIndicator(image, small, pad + small.measureText(deltaText), y, state.direction, 180);
      },
      (y) => image.drawText(small, pad, y, `${formatAgeShortFromTimestamp(latest.timestampMs, nowMs)} ago`, 130),
      (y) => image.drawText(small, pad, y, `IOB ${state.iob === null ? "--" : state.iob.toFixed(2)}`, 160),
    ];
    const readoutHeight = large.lineHeight + VALUE_GAP + (readoutLines.length - 1) * step + small.lineHeight;
    const titled = pad + step + readoutHeight <= image.height - BOTTOM_MARGIN;
    if (titled) drawTitle();

    const glucoseText = `${latest.sgv}`;
    const glucoseY = titled ? pad + step : pad;
    const glucoseWidth = large.measureText(glucoseText);
    image.drawText(large, pad, glucoseY, glucoseText, 230);
    if (isNightscoutPointStale(latest, nowMs)) {
      // Same rule as the app: older than NIGHTSCOUT_STALE_MS (15 min) gets a
      // line through the digits at mid-height.
      drawNightscoutValueStrikeThrough(image, pad, glucoseY + (large.lineHeight >> 1), glucoseWidth);
    }
    const unitsX = pad + glucoseWidth + UNITS_GAP;
    if (unitsX + small.measureText(state.units) <= pad + READOUT_WIDTH) {
      image.drawText(small, unitsX, glucoseY + large.lineHeight - small.lineHeight, state.units, 140);
    }
    let y = glucoseY + large.lineHeight + VALUE_GAP;
    for (const drawLine of readoutLines) {
      if (y + small.lineHeight > image.height - BOTTOM_MARGIN) break;
      drawLine(y);
      y += step;
    }

    const graphX = pad + READOUT_WIDTH + pad;
    drawNightscoutGraph(
      image,
      { x: graphX, y: pad, width: image.width - graphX - pad, height: image.height - 2 * pad },
      state,
      nowMs,
      small,
    );

    // Breached limits only, inverted like the app's warning fields. Continue
    // at the top of a second column over the graph when the readout is full.
    const alerts = evaluateNightscoutAlerts(state, loadNightscoutThresholds(), nowMs);
    const warnings: string[] = [];
    if (alerts.cannula) warnings.push(`CAGE ${formatAgeShortFromTimestamp(state.cageTimestampMs, nowMs)}`);
    if (alerts.cartridge) warnings.push(`Reservoir ${state.reservoirUnits === null ? "--" : Math.round(state.reservoirUnits)}U`);
    if (alerts.battery) warnings.push(`Battery ${state.batteryVoltage === null ? "--" : state.batteryVoltage.toFixed(2)}V`);
    if (alerts.loop) warnings.push(`Loop ${formatAgeShortFromTimestamp(state.loopTimestampMs, nowMs)}`);
    let warningX = pad;
    for (const warning of warnings) {
      if (warningX === pad && y + small.lineHeight > image.height - BOTTOM_MARGIN) {
        warningX = graphX;
        y = pad;
      }
      const text = truncateText(small, warning, READOUT_WIDTH - 4);
      const width = Math.ceil(small.measureText(text)) + 4;
      if (warningX === pad) {
        image.fillRect(warningX - 2, y - 1, width, small.lineHeight + 2, 230);
      } else {
        // Graph labels are deferred glyphs: a deferred opaque background
        // covers those as well as the graph's raster lines.
        image.drawImage(new GrayImage(width, small.lineHeight + 2, 230), warningX - 2, y - 1);
      }
      image.drawText(small, warningX, y, text, 1);
      y += step;
    }
  }
}
