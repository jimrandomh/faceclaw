import type { InputEvent } from "../gestures";

/** The firmware reports three quick taps as a double tap, then a tap this soon after it; one meant for what came up takes longer. */
const THIRD_TAP_MS = 900;
/** Double taps closer together than this are one run of taps. */
const DOUBLE_TAP_RUN_MS = 1500;
/** Two in a row may well be going back twice. */
const DOUBLE_TAPS_IN_A_RUN = 3;

/** Tells taps on the glasses' arms that keep coming, to be rid of the display, from the ones that go back. */
export class ArmTaps {
  private lastDoubleAtMs = Number.NEGATIVE_INFINITY;
  private doubles = 0;

  /** Whether this input makes it three taps at once, or double taps again and again. */
  keepComing(event: InputEvent): boolean {
    const sinceDoubleMs = event.timestampMs - this.lastDoubleAtMs;
    const fromArm = "source" in event && (event.source === "left-arm" || event.source === "right-arm");
    if (!fromArm || event.type !== "double-click") {
      this.forget();
      return fromArm && event.type === "click" && sinceDoubleMs <= THIRD_TAP_MS;
    }
    this.doubles = sinceDoubleMs <= DOUBLE_TAP_RUN_MS ? this.doubles + 1 : 1;
    this.lastDoubleAtMs = event.timestampMs;
    if (this.doubles < DOUBLE_TAPS_IN_A_RUN) return false;
    this.forget();
    return true;
  }

  private forget(): void {
    this.lastDoubleAtMs = Number.NEGATIVE_INFINITY;
    this.doubles = 0;
  }
}
