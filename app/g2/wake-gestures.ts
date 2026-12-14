/**
 * What the gestures made while the display is off do (Settings > Wake
 * gestures), as pure rules so they can be tested without the settings store
 * or the shell. Each of three gestures goes to one of four destinations; at
 * least one of them has to bring up the regular UI (the app switcher or the
 * last app), since nothing else leads back to an app, the Settings app
 * included. wake-gesture-settings.ts stores the choices and the shell and
 * the glance host act on them.
 *
 * No NativeScript imports: this module is compiled and run under plain node
 * by tests/wake-gestures.test.cjs.
 */

/** The gestures with a setting, in the order the settings list them. */
export const WAKE_GESTURES = ["double-tap", "hold", "short-then-long"] as const;
export type WakeGesture = (typeof WAKE_GESTURES)[number];

/** Where a wake gesture can lead, in picker order. */
export const WAKE_DESTINATIONS = ["switcher", "last-app", "glanceboard", "voice"] as const;
export type WakeDestination = (typeof WAKE_DESTINATIONS)[number];

export type WakeGestureMap = Record<WakeGesture, WakeDestination>;

/** A destination that brings up the regular UI. */
export type RegularUiDestination = "switcher" | "last-app";

/** What a gesture is given when the rule below has to pick for it and nothing better is known. */
const FALLBACK_REGULAR_UI: RegularUiDestination = "switcher";

/**
 * Which gesture gives way when the rule below has to move one and more than
 * one would do: the least used first.
 */
const GIVES_WAY_ORDER: readonly WakeGesture[] = ["short-then-long", "hold", "double-tap"];

/** Whether the destination brings up the regular UI, from where every app can be reached. */
export function opensRegularUi(destination: WakeDestination): destination is RegularUiDestination {
  return destination === "switcher" || destination === "last-app";
}

/** The other regular-UI destination. */
export function otherRegularUi(destination: RegularUiDestination): RegularUiDestination {
  return destination === "switcher" ? "last-app" : "switcher";
}

/** Whether some gesture brings up the regular UI. */
export function wakeGesturesValid(map: WakeGestureMap): boolean {
  return WAKE_GESTURES.some((gesture) => opensRegularUi(map[gesture]));
}

/**
 * `map` with the rule restored: unchanged while some gesture brings up the
 * regular UI. Otherwise all three go to the Glanceboard or voice input, so
 * at least two go to the same place, and one of those is moved instead:
 * the one that repeats `changed` (the gesture just set), if there is exactly
 * one; else the first in GIVES_WAY_ORDER that repeats another. It gets
 * `previous`, what `changed` did until now (so the two swap), or the app
 * switcher when that is not known or would not restore the rule.
 */
export function repairWakeGestures(
  map: WakeGestureMap,
  changed: WakeGesture | null = null,
  previous: WakeDestination = FALLBACK_REGULAR_UI,
): WakeGestureMap {
  if (wakeGesturesValid(map)) return map;
  const others = GIVES_WAY_ORDER.filter((gesture) => gesture !== changed);
  const repeatsChanged = changed ? others.filter((gesture) => map[gesture] === map[changed]) : [];
  const repeatsAnother = (gesture: WakeGesture) =>
    WAKE_GESTURES.some((other) => other !== gesture && map[other] === map[gesture]);
  const moved = repeatsChanged.length === 1 ? repeatsChanged[0]! : others.find(repeatsAnother) ?? others[0]!;
  return { ...map, [moved]: opensRegularUi(previous) ? previous : FALLBACK_REGULAR_UI };
}

/**
 * Where a wake that is no gesture of the user's own lands (a head tilt, a
 * key on a paired keyboard): where the first gesture that brings up the
 * regular UI does.
 */
export function regularUiDestination(map: WakeGestureMap): RegularUiDestination {
  for (const gesture of WAKE_GESTURES) {
    const destination = map[gesture];
    if (opensRegularUi(destination)) return destination;
  }
  return FALLBACK_REGULAR_UI;
}

/** The wake gesture a shell input event type is, or null for any other input. */
export function wakeGestureForInput(type: string): WakeGesture | null {
  switch (type) {
    case "double-click":
      return "double-tap";
    case "long-press":
      return "hold";
    case "short-then-long-press":
      return "short-then-long";
    default:
      return null;
  }
}

/**
 * Whether the press is still down when the gesture is recognised, so that
 * letting go is an event of its own (which can end what the gesture began).
 */
export function wakeGestureIsHeld(gesture: WakeGesture): boolean {
  return gesture !== "double-tap";
}

/**
 * When voice input started by a wake gesture stops listening: when the press
 * is let go, when the speaker stops, or at a tap. In order of preference:
 * the first that applies is the default.
 */
export const LISTEN_UNTIL_VALUES = ["release", "silence", "tap"] as const;
export type ListenUntil = (typeof LISTEN_UNTIL_VALUES)[number];

/** Whether a gesture that is still held when recognised starts voice input. */
function heldGestureStartsVoice(map: WakeGestureMap): boolean {
  return WAKE_GESTURES.some((gesture) => wakeGestureIsHeld(gesture) && map[gesture] === "voice");
}

/** Whether any gesture starts voice input (the Listen until setting then shows). */
export function wakeGesturesStartVoice(map: WakeGestureMap): boolean {
  return WAKE_GESTURES.some((gesture) => map[gesture] === "voice");
}

/** The Listen until choices: letting go only where a held gesture starts voice input. */
export function listenUntilChoices(map: WakeGestureMap): readonly ListenUntil[] {
  return heldGestureStartsVoice(map) ? LISTEN_UNTIL_VALUES : LISTEN_UNTIL_VALUES.filter((value) => value !== "release");
}

/** What Listen until reads as until it is set, or while its stored choice does not apply. */
export function defaultListenUntil(map: WakeGestureMap): ListenUntil {
  return listenUntilChoices(map)[0]!;
}

/**
 * How voice input started by `gesture` ends under the Listen until setting.
 * A double-tap has no press to let go, so "release" (which a held gesture
 * may still be using) reads as the next choice for it.
 */
export function listenUntilFor(gesture: WakeGesture, setting: ListenUntil): ListenUntil {
  if (setting !== "release" || wakeGestureIsHeld(gesture)) return setting;
  return LISTEN_UNTIL_VALUES.find((value) => value !== "release")!;
}
