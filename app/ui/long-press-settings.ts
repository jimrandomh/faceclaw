/**
 * Settings > Gestures: what a press and hold does while the display is on.
 * Tap-then-hold always opens the context menu (window-menu.ts); a long
 * press is free to start voice input, or to open the context menu too. The
 * choice only applies while the app in front has not taken the long press
 * for something of its own (ShellWindow.claimsLongPress); the shell
 * (ui/shell/shell.ts) acts on what is read here.
 */
import { LISTEN_UNTIL_VALUES, type ListenUntil } from "../g2/wake-gestures";
import { ConfigSettingEnum } from "./dashboard-settings";
import { LISTEN_UNTIL_LABELS } from "./wake-gesture-settings";

/** What a long press can do, in picker order; the first is the default. */
export const LONG_PRESS_ACTIONS = ["voice-input", "context-menu"] as const;
export type LongPressAction = (typeof LONG_PRESS_ACTIONS)[number];

const LONG_PRESS_ACTION_LABELS: Record<LongPressAction, string> = {
  "voice-input": "Voice input",
  "context-menu": "Context menu",
};

export const longPressActionSetting = new ConfigSettingEnum<LongPressAction>({
  id: "long-press-action",
  label: "Long press",
  storageKey: "gestures.longPress",
  defaultValue: LONG_PRESS_ACTIONS[0],
  values: LONG_PRESS_ACTIONS,
  formatValue: (value) => LONG_PRESS_ACTION_LABELS[value],
  // Three lines at most show (the Settings panel's description band).
  description: "What a long press does while the display is on, unless the app in front uses it. Tap-then-hold always opens the context menu.",
});

/**
 * When voice input started by a long press stops listening. Separate from
 * the wake gestures' Listen until (wake-gesture-settings.ts): the press is
 * always still held when this one starts, so every choice applies.
 */
export const longPressListenUntilSetting = new ConfigSettingEnum<ListenUntil>({
  id: "long-press-listen-until",
  label: "Listen until",
  storageKey: "gestures.longPressListenUntil",
  defaultValue: LISTEN_UNTIL_VALUES[0],
  values: LISTEN_UNTIL_VALUES,
  formatValue: (value) => LISTEN_UNTIL_LABELS[value],
  description: "When voice input from a long press stops listening: when you let go, when you stop speaking, or when you tap.",
});
