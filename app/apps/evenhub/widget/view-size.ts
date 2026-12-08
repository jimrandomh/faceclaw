/**
 * The two views an EvenHub Dashboard widget lays out for, in pixels: the Card
 * Even's Dashboard shows beside its own 224-column strip, and the Expanded
 * view that takes the whole 576x288 screen. `evenhub pack` rejects a
 * container that leaves its view.
 *
 * On their own here, free of imports, so the Glanceboard's layouts can size a
 * slot for a Card without loading the widget code.
 */
export type WidgetViewName = "card" | "expanded";

export const WIDGET_VIEW_SIZES: Record<WidgetViewName, { width: number; height: number }> = {
  card: { width: 352, height: 288 },
  expanded: { width: 576, height: 288 },
};
