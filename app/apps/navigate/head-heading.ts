/** Where the wearer looks, from the glasses' compass. */
import { calibrateHeading, normalizeHeading } from "../compass/calibration";
import { turnDegrees } from "./geo";
import { addCompassListener, COMPASS_CHANGED, magneticDeclinationDegrees, setCompassEnabled, type CompassEvent, type TrackedLocation } from "./navigation-sensors";

/** Our claim on the shared glasses magnetometer (see setCompassEnabled). */
const COMPASS_OWNER = "navigate";
/** Smaller turns of the head aren't worth a repaint. */
const HEADING_STEP_DEG = 4;

export class HeadHeading {
  private unsubscribe: (() => void) | null = null;
  /** Degrees clockwise from true north, or null before the compass has spoken. */
  degrees: number | null = null;

  constructor(private readonly position: () => TrackedLocation | null, private readonly changed: () => void) {}

  /** Hold the magnetometer only while its reading is on screen. */
  setEnabled(on: boolean): void {
    if (on === (this.unsubscribe !== null)) return;
    if (on) {
      this.unsubscribe = addCompassListener((event) => this.receive(event));
      setCompassEnabled(true, COMPASS_OWNER);
      return;
    }
    setCompassEnabled(false, COMPASS_OWNER);
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.degrees = null;
  }

  private receive(event: CompassEvent): void {
    if (event.command !== COMPASS_CHANGED || event.headingDegrees < 0) return;
    const at = this.position();
    const declination = at ? magneticDeclinationDegrees(at.latitude, at.longitude) : null;
    // Maps are drawn to true north: without it, better no heading than a wrong one.
    if (declination === null) return;
    const heading = normalizeHeading(calibrateHeading(event.headingDegrees) + declination);
    if (this.degrees !== null && Math.abs(turnDegrees(this.degrees, heading)) < HEADING_STEP_DEG) return;
    this.degrees = heading;
    this.changed();
  }
}
