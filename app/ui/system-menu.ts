/**
 * The context menu's System column: the entries every window shares. A
 * window draws them beside its own entries (window-menu.ts ContextMenuLayer)
 * and hands the one picked back to the shell, which performs it
 * (shell.ts runSystemMenuAction); the shell also lists them in the menu it
 * draws itself for a window that does not answer the context-menu gesture.
 *
 * A leaf module, imported by app workers: it reads the one setting it needs
 * straight from the settings store instead of importing dashboard-settings.ts.
 */
import { getStringSetting } from "../native/settings-store";

/** The System column's title. */
export const SYSTEM_MENU_TITLE = "System";

export type SystemMenuAction = "close-window" | "focus-switcher" | "voice-input" | "brightness" | "debug";

export type SystemMenuEntry = { action: SystemMenuAction; label: string };

/**
 * Settings-store key and automatic value of Display > Brightness. Keep in
 * sync with brightnessSetting in dashboard-settings.ts.
 */
const BRIGHTNESS_SETTING_KEY = "display.brightness";
const BRIGHTNESS_AUTO = "auto";

const LABELS: Record<SystemMenuAction, string> = {
  "close-window": "Close window",
  "focus-switcher": "Focus app switcher",
  "voice-input": "Voice input",
  brightness: "Brightness",
  debug: "Debug",
};

/**
 * The entries for a window, in menu order. Close window only for a window
 * that can be closed; Voice input only where the host has a microphone
 * (default: it has); Brightness only while a fixed level is set, which is
 * what its picker changes.
 */
export function systemMenuEntries(window: { closeable: boolean; voiceInput?: boolean }): SystemMenuEntry[] {
  const actions: SystemMenuAction[] = [];
  if (window.closeable) actions.push("close-window");
  actions.push("focus-switcher");
  if (window.voiceInput !== false) actions.push("voice-input");
  if (getStringSetting(BRIGHTNESS_SETTING_KEY, BRIGHTNESS_AUTO) !== BRIGHTNESS_AUTO) actions.push("brightness");
  actions.push("debug");
  return actions.map((action) => ({ action, label: LABELS[action] }));
}

/**
 * The entry the System column opens on: Focus app switcher, so that a
 * reflexive tap never lands on Close window above it.
 */
export function initialSystemMenuIndex(entries: readonly SystemMenuEntry[]): number {
  return Math.max(0, entries.findIndex((entry) => entry.action === "focus-switcher"));
}
