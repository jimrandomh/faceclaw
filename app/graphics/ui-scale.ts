/**
 * How much larger than usual the UI draws its text and icons: a step up in
 * the Immersive display mode, else none. None on a RayNeo iO, whose few rows
 * are why its text and icons start out smaller; the mode isn't offered there.
 *
 * Read straight from the settings store (the key dashboard-settings.ts's
 * displayLayoutSetting writes), so this stays a leaf that UI primitives can
 * import without pulling in the settings module, and every isolate agrees.
 */
import { getStringSetting } from "../native/settings-store";
import { isRayNeoIoConfigured } from "./screen-size";

/** Settings key of the global display mode. */
export const DISPLAY_LAYOUT_KEY = "display.layout";
/** The display mode that scales the UI up; one of dashboard-settings.ts's DISPLAY_LAYOUT_VALUES. */
const SCALED_LAYOUT = "immersive";
const IMMERSIVE_UI_SCALE = 1.3;

export function uiScale(): number {
  return getStringSetting(DISPLAY_LAYOUT_KEY, "") === SCALED_LAYOUT && !isRayNeoIoConfigured() ? IMMERSIVE_UI_SCALE : 1;
}

/** A size in pixels at the UI's scale. */
export function scaledUi(size: number): number {
  return Math.round(size * uiScale());
}
