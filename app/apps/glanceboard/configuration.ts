import { isRayNeoIoConfigured } from "../../graphics/screen-size";
import { getBooleanSetting, getStringSetting } from "../../native/settings-store";
import { glanceLayoutFor } from "./layout";

/**
 * The choices stored for the current layout's slots (configuration only,
 * enabled or not). None of the default slots needs a worker or background
 * work, so an absent key reads as empty and cannot retain any.
 */
function configuredGlanceChoices(): string[] {
  const layout = glanceLayoutFor(getStringSetting("glanceboard.layout", "2x2"), isRayNeoIoConfigured());
  return layout.slots.map((slot) => getStringSetting(slot.storageKey, "none"));
}

/** Whether the current layout has `widgetId` in any slot (configuration only, enabled or not). */
function isGlanceWidgetConfigured(widgetId: string): boolean {
  return configuredGlanceChoices().includes(widgetId);
}

/** What the board can show: the choices in its slots while the Glanceboard is enabled, none otherwise. */
export function glanceChoicesInUse(): string[] {
  return getBooleanSetting("glanceboard.enabled", false) ? configuredGlanceChoices() : [];
}

/** Configuration-only query usable by workers without loading widget/UI modules. */
export function isTerminalWidgetConfigured(): boolean {
  return isGlanceWidgetConfigured("terminal");
}

/** Whether the system card can show: it is in a slot and the Glanceboard is enabled. */
export function isSystemCardWidgetInUse(): boolean {
  return getBooleanSetting("glanceboard.enabled", false) && isGlanceWidgetConfigured("system-card");
}

/**
 * Whether the T3 Code widget can show: it is in a slot and the Glanceboard is
 * enabled (the T3 worker holds its server connections open only then).
 */
export function isT3CodeWidgetInUse(): boolean {
  return getBooleanSetting("glanceboard.enabled", false) && isGlanceWidgetConfigured("t3code");
}
