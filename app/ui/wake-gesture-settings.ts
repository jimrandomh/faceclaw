/**
 * Settings > Gestures > Wake: what a double-tap, a press and hold, and a
 * short-then-long press do while the display is off, and how voice input
 * started by one of them stops listening. The rules are in
 * app/g2/wake-gestures.ts; the shell (ui/shell/shell.ts) and the glance host
 * (g2/glance-host.ts) act on what is read here. What a long press does while
 * the display is on is in long-press-settings.ts.
 */
import { GLANCEBOARD_ENABLED_KEY, isGlanceboardEnabled } from "../apps/glanceboard/configuration";
import {
  defaultListenUntil,
  LISTEN_UNTIL_VALUES,
  listenUntilChoices,
  listenUntilFor,
  otherRegularUi,
  repairWakeGestures,
  WAKE_DESTINATIONS,
  WAKE_GESTURES,
  wakeGesturesStartVoice,
  type ListenUntil,
  type RegularUiDestination,
  type WakeDestination,
  type WakeGesture,
  type WakeGestureMap,
} from "../g2/wake-gestures";
import { getBooleanSetting } from "../native/settings-store";
import { ConfigSettingEnum } from "./dashboard-settings";

/** The Settings section's label, which is also how other apps deep-link to it. */
export const GESTURES_SETTINGS_SECTION = "Gestures";

/** The heading the wake gestures' rows are grouped under in that section, and what a link to them is called. */
export const WAKE_GESTURES_GROUP = "Wake";
export const WAKE_GESTURES_LINK_LABEL = "Wake gestures";

/**
 * Settings this section took over from, read for its defaults until a
 * gesture is first set: Display > Wake into last app, and the Glanceboard's
 * Show on long press.
 */
const LEGACY_WAKE_TO_LAST_APP_KEY = "display.wakeToLastApp";
const LEGACY_GLANCE_ON_LONG_PRESS_KEY = "glanceboard.showOnLongPress";

/** Where a double-tap led before it had a setting of its own. */
function legacyDoubleTapDestination(): RegularUiDestination {
  return getBooleanSetting(LEGACY_WAKE_TO_LAST_APP_KEY, false) ? "last-app" : "switcher";
}

/**
 * Where a hold led before it had a setting of its own: the Glanceboard,
 * which shows nothing while it is turned off (as a hold then did nothing).
 * With the Glanceboard on but Show on long press off, the hold has to lead
 * somewhere else: the regular UI a double-tap does not open.
 */
function legacyHoldDestination(): WakeDestination {
  const boardWithoutHold =
    getBooleanSetting(GLANCEBOARD_ENABLED_KEY, false) && !getBooleanSetting(LEGACY_GLANCE_ON_LONG_PRESS_KEY, true);
  return boardWithoutHold ? otherRegularUi(legacyDoubleTapDestination()) : "glanceboard";
}

const WAKE_DESTINATION_LABELS: Record<WakeDestination, string> = {
  switcher: "App switcher",
  "last-app": "Last app",
  glanceboard: "Glanceboard",
  voice: "Voice input",
};

/** The Glanceboard only shows while it is turned on in its own app; turned off, a gesture set to it does nothing. */
const GLANCEBOARD_OFF_LABEL = "Glanceboard (off)";

function wakeDestinationLabel(destination: WakeDestination): string {
  return destination === "glanceboard" && !isGlanceboardEnabled() ? GLANCEBOARD_OFF_LABEL : WAKE_DESTINATION_LABELS[destination];
}

/** Ends each gesture's description: why choosing for one can move another (the description band holds three lines). */
const RULE_NOTE = " One gesture must open the app switcher or the last app.";

/**
 * One gesture's destination. Reads and writes go through the rule that some
 * gesture brings up the regular UI (repairWakeGestures): a stored set that
 * breaks it reads as the repaired one, and a choice that would break it also
 * moves another gesture.
 */
class WakeGestureSetting extends ConfigSettingEnum<WakeDestination> {
  constructor(
    private readonly gesture: WakeGesture,
    options: { label: string; storageKey: string; description: string; legacyDestination: () => WakeDestination },
  ) {
    super({
      id: `wake-gesture-${gesture}`,
      label: options.label,
      storageKey: options.storageKey,
      defaultValue: "switcher",
      dynamicDefault: options.legacyDestination,
      values: WAKE_DESTINATIONS,
      formatValue: wakeDestinationLabel,
      description: options.description + RULE_NOTE,
    });
  }

  /** What is stored (or the default), before the rule. */
  stored(): WakeDestination {
    return super.get();
  }

  /** Store without the rule; for set(), which has applied it. */
  store(destination: WakeDestination): void {
    super.set(destination);
  }

  get(): WakeDestination {
    return wakeGestures()[this.gesture];
  }

  set(destination: WakeDestination): WakeDestination {
    const before = wakeGestures();
    const after = repairWakeGestures({ ...before, [this.gesture]: destination }, this.gesture, before[this.gesture]);
    for (const gesture of WAKE_GESTURES) {
      const setting = wakeGestureSettings[gesture];
      if (gesture === this.gesture || setting.stored() !== after[gesture]) setting.store(after[gesture]);
    }
    return after[this.gesture];
  }
}

export const wakeGestureSettings: Record<WakeGesture, WakeGestureSetting> = {
  "double-tap": new WakeGestureSetting("double-tap", {
    label: "Double-tap",
    storageKey: "wakeGestures.doubleTap",
    description: "What a double-tap does while the display is off.",
    legacyDestination: legacyDoubleTapDestination,
  }),
  hold: new WakeGestureSetting("hold", {
    label: "Press and hold",
    storageKey: "wakeGestures.hold",
    description: "What a press and hold does while the display is off.",
    legacyDestination: legacyHoldDestination,
  }),
  "short-then-long": new WakeGestureSetting("short-then-long", {
    label: "Short-then-long",
    storageKey: "wakeGestures.shortThenLong",
    description: "What a tap followed by a press and hold does while the display is off.",
    legacyDestination: legacyHoldDestination,
  }),
};

/** Every gesture's destination, with the rule applied. */
export function wakeGestures(): WakeGestureMap {
  return repairWakeGestures({
    "double-tap": wakeGestureSettings["double-tap"].stored(),
    hold: wakeGestureSettings.hold.stored(),
    "short-then-long": wakeGestureSettings["short-then-long"].stored(),
  });
}

/** What `gesture` does while the display is off. */
export function wakeGestureDestination(gesture: WakeGesture): WakeDestination {
  return wakeGestures()[gesture];
}

/** Whether some gesture starts voice input (the Listen until setting then shows). */
export function wakeGesturesStartVoiceInput(): boolean {
  return wakeGesturesStartVoice(wakeGestures());
}

/** The Listen until choices' labels (the long press's Listen until shows them too). */
export const LISTEN_UNTIL_LABELS: Record<ListenUntil, string> = {
  release: "Release",
  silence: "Silence",
  tap: "Tap",
};

/**
 * When voice input started by a wake gesture stops listening. Release is
 * only offered while a held gesture starts voice input; a stored Release
 * reads as the default while none does, and comes back when one does again.
 */
export const wakeListenUntilSetting = new ConfigSettingEnum<ListenUntil>({
  id: "wake-gesture-listen-until",
  label: "Listen until",
  storageKey: "wakeGestures.listenUntil",
  defaultValue: LISTEN_UNTIL_VALUES[0],
  dynamicDefault: () => defaultListenUntil(wakeGestures()),
  values: () => listenUntilChoices(wakeGestures()),
  formatValue: (value) => LISTEN_UNTIL_LABELS[value],
  description: "When voice input from a wake gesture stops listening: when you let go, when you stop speaking, or when you tap.",
});

/** How voice input started by `gesture` stops listening. */
export function wakeListenUntil(gesture: WakeGesture): ListenUntil {
  return listenUntilFor(gesture, wakeListenUntilSetting.get());
}
