import { type GrayImage } from "../../../graphics/image";
import { installedEvenCardApp, type EvenCardId } from "../../evenhub/widget/cards";
import { WidgetPainter } from "../../evenhub/widget/widget-render";
import { widgetRuntime, type WidgetRuntime } from "../../evenhub/widget/widget-runtime";
import { type GlanceWidget, type GlanceWidgetDefinition } from "../widget";

/**
 * An installed EvenHub app's dashboard card: the Card view of its widget,
 * painted at the size it is laid out for. It goes in a slot of that size
 * (layout.ts EVEN_CARD_LAYOUT) and takes nothing from the board's padding
 * or font, since the app's author placed every container by pixel.
 */
class EvenCardWidget implements GlanceWidget {
  private live: { runtime: WidgetRuntime; painter: WidgetPainter; stop: () => void } | null = null;

  constructor(private readonly packageId: string) {}

  start(requestRender: () => void): void {
    this.stop();
    const runtime = widgetRuntime(this.packageId);
    if (!runtime) return;
    const release = runtime.retain();
    const unsubscribe = runtime.subscribe(requestRender);
    this.live = { runtime, painter: new WidgetPainter(runtime.widget), stop: () => { release(); unsubscribe(); } };
  }

  stop(): void {
    this.live?.stop();
    this.live = null;
  }

  paint(image: GrayImage): void {
    if (!this.live) return;
    this.live.painter.paint("card", this.live.runtime.values).composeInto(image, 0, 0);
  }
}

/** The widget a card slot's choice names; null when that app is gone or has no card. */
export function evenCardWidgetDefinition(id: string): GlanceWidgetDefinition | null {
  const app = installedEvenCardApp(id);
  if (!app) return null;
  return {
    id: id as EvenCardId,
    label: app.name,
    settingsNote: `${app.name} keeps its card's settings in its phone UI.`,
    // Started, it keeps the app's widget code running.
    onlyWhileShowing: true,
    create: () => new EvenCardWidget(app.packageId),
  };
}
