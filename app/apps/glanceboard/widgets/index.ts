import { type GlanceWidgetDefinition, type GlanceWidgetId } from "../widget";
import { CalendarWidget } from "./calendar-widget";
import { CompassWidget } from "./compass-widget";
import { evenCardWidgetDefinition } from "./even-card-widget";
import { MusicWidget, musicSettingsMenuItems } from "./music-widget";
import { NightscoutWidget } from "./nightscout-widget";
import { SystemCardWidget, systemCardSettingsMenuItems } from "./system-card";
import { T3CodeWidget } from "./t3code-widget";
import { TerminalWidget } from "./terminal-widget";
import { HealthWidget } from "./health-widget";
import { HomeAssistantWidget } from "./home-assistant-widget";

/** The Glanceboard's own widgets. An installed EvenHub app's card is a widget too, found by findGlanceWidget. */
export const GLANCE_WIDGETS: readonly GlanceWidgetDefinition[] = [
  { id: "system-card", label: "System card", settingsMenuItems: systemCardSettingsMenuItems, create: () => new SystemCardWidget() },
  { id: "calendar", label: "Calendar", tall: true, create: () => new CalendarWidget() },
  { id: "terminal", label: "Terminal", tall: true, create: () => new TerminalWidget() },
  { id: "t3code", label: "T3 Code", tall: true, create: () => new T3CodeWidget() },
  { id: "nightscout", label: "Nightscout", create: () => new NightscoutWidget() },
  { id: "compass", label: "Compass", create: () => new CompassWidget() },
  { id: "music", label: "Music", settingsMenuItems: musicSettingsMenuItems, create: () => new MusicWidget() },
  { id: "health", label: "Health", create: () => new HealthWidget() },
  { id: "home-assistant", label: "Home", create: () => new HomeAssistantWidget() },
];

export function findGlanceWidget(id: GlanceWidgetId | (string & {})): GlanceWidgetDefinition | null {
  return GLANCE_WIDGETS.find((widget) => widget.id === id) ?? evenCardWidgetDefinition(id);
}

/** Whether a slot choice may span two vertically adjacent slots (see GlanceWidgetDefinition.tall). */
export function glanceWidgetSpans(choice: string): boolean {
  return Boolean(findGlanceWidget(choice)?.tall);
}
