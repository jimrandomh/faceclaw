import { GrayImage, grayToNibble } from "../../graphics/image";
import { onAnySettingChanged } from "../../ui/dashboard-settings";
import { glanceLayout, glanceShowLinesSetting, glanceSlotSettings } from "./glanceboard-settings";
import { dividerFadeList } from "./divider-list";
import { dividerLines, resolveGlanceRegions, type GlanceLayout, type GlanceRegion } from "./layout";
import { type GlanceWidget } from "./widget";
import { findGlanceWidget, glanceWidgetSpans } from "./widgets";

/** Brightness of the hairlines between regions: the dimmest shade that survives 4bpp quantization. */
const DIVIDER_VALUE = 20;

type LiveRegion = { region: GlanceRegion; key: string; widget: GlanceWidget | null; onlyWhileShowing: boolean };

/** Identity of a region for diffing: which widget, in which slots. */
function regionKey(region: GlanceRegion): string {
  return `${region.choice}@${region.slots.join(",")}`;
}

/**
 * A board: the layout's slots filled with the widgets the settings choose,
 * painted as one image. A widget chosen for two vertically adjacent slots
 * (when it supports that) gets one double-height region with no divider
 * between the slots. Widgets are created and started when the board starts
 * and stopped when it stops (those that run only while showing, when it goes
 * on standby too); a settings change meanwhile restarts only the regions that
 * changed.
 */
export class GlanceBoard {
  private regions: LiveRegion[] = [];
  private started = false;
  private standby = false;
  private unsubscribeSettings: (() => void) | null = null;
  private currentLayout: GlanceLayout;

  constructor(
    private readonly requestRender: () => void,
    private readonly fixedLayout?: GlanceLayout,
  ) {
    this.currentLayout = fixedLayout ?? glanceLayout();
  }

  get layout(): GlanceLayout {
    return this.currentLayout;
  }

  get width(): number {
    return this.layout.width;
  }

  get height(): number {
    return this.layout.height;
  }

  start(standby = false): void {
    if (this.started) return;
    this.started = true;
    this.standby = standby;
    this.applySlotSettings();
    this.unsubscribeSettings = onAnySettingChanged(() => this.applySlotSettings());
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.unsubscribeSettings?.();
    this.unsubscribeSettings = null;
    for (const live of this.regions) live.widget?.stop();
    this.regions = [];
  }

  setStandby(standby: boolean): void {
    if (!this.started || standby === this.standby) return;
    this.standby = standby;
    for (const live of this.regions) {
      if (!live.onlyWhileShowing) continue;
      if (standby) live.widget?.stop();
      else live.widget?.start(this.requestRender);
    }
  }

  private currentRegions(): GlanceRegion[] {
    const choices = glanceSlotSettings(this.layout).map((setting) => setting.get());
    return resolveGlanceRegions(this.layout, choices, glanceWidgetSpans);
  }

  /** Rebuild the live regions from the settings, keeping widgets whose region is unchanged. */
  private applySlotSettings(): void {
    if (!this.started) return;
    const layout = this.fixedLayout ?? glanceLayout();
    const layoutChanged = layout !== this.currentLayout;
    this.currentLayout = layout;
    const previous = new Map(this.regions.map((live) => [live.key, live]));
    const next: LiveRegion[] = [];
    let changed = layoutChanged;
    for (const region of this.currentRegions()) {
      const key = regionKey(region);
      const kept = previous.get(key);
      if (kept) {
        previous.delete(key);
        // Its slots may be elsewhere, or another size, in a new layout.
        kept.region = region;
        next.push(kept);
        continue;
      }
      const definition = findGlanceWidget(region.choice);
      const widget = definition?.create() ?? null;
      const onlyWhileShowing = definition?.onlyWhileShowing ?? false;
      if (!(this.standby && onlyWhileShowing)) widget?.start(this.requestRender);
      next.push({ region, key, widget, onlyWhileShowing });
      changed = true;
    }
    for (const removed of previous.values()) {
      removed.widget?.stop();
      changed = true;
    }
    this.regions = next;
    if (changed) this.requestRender();
  }

  /** Paint the whole board (layout-sized). Widgets each get a fresh canvas of their region's size. */
  paint(): GrayImage {
    const image = new GrayImage(this.layout.width, this.layout.height, 0);
    for (const live of this.regions) {
      if (!live.widget) continue;
      const { rect } = live.region;
      const canvas = new GrayImage(rect.width, rect.height, 0);
      try {
        live.widget.paint(canvas, { padding: this.layout.padding });
      } catch (error) {
        console.warn(`glanceboard widget ${live.region.choice} paint failed`, error);
      }
      canvas.composeInto(image, rect.x, rect.y);
    }
    if (glanceShowLinesSetting.get()) {
      drawDividers(image, this.layout, this.regions.map((live) => live.region));
    }
    return image;
  }
}

/**
 * The hairlines between regions. They are drawn into the board's pixels, and
 * again by a display list that follows the screen's fade: as the board fades
 * in, each line grows out from the middle of the board to its full length,
 * and as it fades out they shrink back. The phone's mirror, which doesn't
 * fade, shows the lines whole.
 */
function drawDividers(image: GrayImage, layout: GlanceLayout, regions: readonly GlanceRegion[]): void {
  const lines = dividerLines(layout, regions);
  if (!lines.length) return;
  for (const line of lines) {
    image.drawLine(line.x0, line.y0, line.x1, line.y1, DIVIDER_VALUE);
  }
  image.drawDisplayList(dividerFadeList(lines, grayToNibble(DIVIDER_VALUE)), 0, 0, layout.width, layout.height);
}
