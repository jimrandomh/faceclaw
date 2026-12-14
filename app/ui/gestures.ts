import type { RingInput } from "../g2/ring-input";

/**
 * Where an input came from. The ring and the glasses' arms are the stock
 * sources; "watch" is the watch remote (Wear OS or Apple Watch), which
 * components may treat with a richer scheme (see isWatchInput). The Neural
 * Band sends discrete navigation actions through the Android host.
 */
export type InputSource = "ring" | "left-arm" | "right-arm" | "watch" | "neural-band";

/** Fields shared by every input event, whatever its type. */
export type BaseInputEvent = {
  /**
   * When the event was received from the device (or synthesized), as a
   * Date.now() epoch-ms value. This remains separate from the original
   * ring clock so app timers can continue comparing against Date.now().
   */
  timestampMs: number;
  /** Present for unfiltered ring reports forwarded by Faceclaw/19. */
  ringInput?: RingInput;
};

/** The per-type part of InputEvent; makeInputEvent adds the BaseInputEvent fields. */
export type InputEventPayload =
  /**
   * Raw touch-down at the start of a touch gesture, before it is known
   * whether it becomes a tap, scroll, double tap or hold; a later interpreted
   * gesture may follow. Sent by the ring and by the watch's touchpad (and the
   * phone's stand-ins for both). Sources without a touch-down (the glasses'
   * arms, the watch crown or finger-pinch taps) never send one.
   */
  | { type: "ring-press"; source: "ring" | "watch" }
  | { type: "click"; source: InputSource }
  /** Air-pointer selection in window-local pixels, never a focus click. */
  | { type: "pointer-click"; source: "neural-band"; x: number; y: number }
  | { type: "double-click"; source: InputSource }
  | { type: "back"; source: "neural-band" }
  | { type: "screen-toggle"; source: "neural-band" }
  | { type: "middle-double" | "middle-triple"; source: "neural-band" }
  | { type: "index-hold-start" | "index-hold-end" | "index-hold-cancel"; source: "neural-band" }
  | { type: "middle-hold-start" | "middle-hold-end" | "middle-hold-cancel"; source: "neural-band" }
  /** Ring scroll (or a watch crown turn, then tagged source "watch"). */
  | { type: "scroll-up"; source?: InputSource }
  | { type: "scroll-down"; source?: InputSource }
  | { type: "long-press"; source: InputSource }
  | { type: "long-press-release"; source: InputSource }
  | { type: "long-press-cancel"; source: "neural-band" }
  /**
   * G2 2.2.9 tap-then-hold gesture: the context-menu gesture. A long-press
   * is free for an app to claim, and otherwise does what Settings > Gestures
   * says.
   */
  | { type: "short-then-long-press"; source: InputSource }
  /**
   * Not a gesture: a shell -> foreground-window notification that the shell
   * drew the System menu over the window itself, having had no answer to the
   * context-menu gesture. A window whose own context menu does come up
   * closes it in response, so the two never stack. Everything else ignores
   * it.
   */
  | { type: "system-menu-opened" }
  /**
   * Spatial input from the watch or horizontal Neural Band swipes. Components with
   * a spatial meaning for them opt in with Layer.acceptsDirectional /
   * ShellWindow.acceptsDirectional and must then handle all four; for the
   * rest, directionalFallback turns Neural Band swipes into scroll and
   * preserves the watch's scroll, select and back equivalents.
   */
  | { type: "swipe-up"; source: "watch" }
  | { type: "swipe-down"; source: "watch" }
  | { type: "swipe-left"; source: "watch" | "neural-band" }
  | { type: "swipe-right"; source: "watch" | "neural-band" }
  /**
   * The stock display lifecycle woke while no EvenHub page was running. This
   * is wake-only, unlike a normal double-click (which turns an on screen off).
   * `doubleTap` is set when a physical double tap woke it, which the Double-tap
   * wake gesture's setting then applies to; otherwise (a head tilt, a key on
   * a paired keyboard) it is a plain wake of the regular UI.
   */
  | { type: "display-wake"; doubleTap?: boolean }
  /**
   * The on-glasses "Hey Even" wakeword fired. Delivered on sid 0x07 by the
   * stock firmware regardless of CFW; the CFW additionally suppresses the stock
   * Even AI app so this is ours to handle. Its configured action may be applied
   * while the screen is off, unlike ordinary input events.
   */
  | { type: "wakeword" }
  | { type: "unknown"; kind: string; eventSource: number; eventType: number };

export type InputEvent = BaseInputEvent & InputEventPayload;

/** Stamp an event payload into a full InputEvent, timestamped now. */
export function makeInputEvent(payload: InputEventPayload): InputEvent {
  return { ...payload, timestampMs: Date.now() };
}

/** True for input from the watch remote (any type that carries a source). */
export function isWatchInput(event: InputEvent): boolean {
  return "source" in event && event.source === "watch";
}

/**
 * Pairs each gesture with the ring-press that began it, for components that
 * act on touch-down (a flap, a flip) and must not act a second time on the
 * gesture that follows. Feed it every input event. Input with no touch-down
 * of its own (the arms, the watch crown or finger-pinch taps, an older watch
 * app) never follows a press, so it still acts.
 */
export class PressTracker {
  private pressedSource: InputSource | null = null;

  /** True when `event` is the gesture a ring-press from the same source already announced. */
  followsPress(event: InputEvent): boolean {
    if (event.type === "pointer-click") return false;
    if (event.type === "ring-press") {
      this.pressedSource = event.source;
      return false;
    }
    const pressed = this.pressedSource;
    this.pressedSource = null;
    if (pressed === null) return false;
    // Stock ring scroll notifications usually omit their source.
    const scroll = event.type === "scroll-up" || event.type === "scroll-down";
    const source = ("source" in event ? event.source : undefined) ?? (scroll ? "ring" : null);
    return source === pressed;
  }
}

export type DirectionalInputEvent = Extract<
  InputEvent,
  { type: "swipe-up" | "swipe-down" | "swipe-left" | "swipe-right" }
>;

export function isDirectionalInput(event: InputEvent): event is DirectionalInputEvent {
  return (
    event.type === "swipe-up" ||
    event.type === "swipe-down" ||
    event.type === "swipe-left" ||
    event.type === "swipe-right"
  );
}

/**
 * On a linear target, Band swipes step the selection. Watch swipes preserve
 * their existing scroll, select and back equivalents.
 */
export function directionalFallback(event: InputEvent): InputEvent {
  const base = { timestampMs: event.timestampMs };
  switch (event.type) {
    case "swipe-up":
      return { ...base, type: "scroll-up" };
    case "swipe-down":
      return { ...base, type: "scroll-down" };
    case "swipe-right":
      if (event.source === "neural-band") return { ...base, type: "scroll-down", source: event.source };
      return { ...base, type: "click", source: "ring" };
    case "swipe-left":
      if (event.source === "neural-band") return { ...base, type: "scroll-up", source: event.source };
      return { ...base, type: "double-click", source: "ring" };
    default:
      return event;
  }
}

/**
 * Compact glyphs for the ring gestures, used in on-glasses hint text instead
 * of spelling the gesture out. All codepoints exist in terminus12/16.
 *
 *   click        ● (U+00B7 middle dot)
 *   double-click ●● (twice)
 *   scroll       ▲▼ (U+25B2 / U+25BC)
 *   long-press   — (em dash)
 *   tap-then-hold ●— (click then long-press)
 */
export const GESTURE_CLICK = "\u25cf";
export const GESTURE_DOUBLE_CLICK = GESTURE_CLICK+GESTURE_CLICK;
export const GESTURE_SCROLL_UP = "▲";
export const GESTURE_SCROLL_DOWN = "▼";
export const GESTURE_SCROLL = "▲▼";
export const GESTURE_LONG_PRESS = "—";
/** The 2.2.9 tap-then-hold gesture (short-then-long-press): a click glyph then a hold. */
export const GESTURE_SHORT_THEN_LONG_PRESS = GESTURE_CLICK + GESTURE_LONG_PRESS;

/**
 * Join "glyph action" hint pairs into a single line, e.g.
 *   gestureHints([[GESTURE_CLICK, "save"], [GESTURE_DOUBLE_CLICK, "back"]])
 *   => "● save   ●● back"
 */
export function gestureHints(pairs: Array<[string, string]>): string {
  return pairs.map(([glyph, action]) => `${glyph} ${action}`).join("   ");
}
