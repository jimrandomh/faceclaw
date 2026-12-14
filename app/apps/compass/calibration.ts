/**
 * Wearer calibration for the glasses compass.
 *
 * The magnetometer lives in the right arm, which curls around the wearer's
 * head, so its zero depends on head shape and how the glasses sit — no
 * firmware-side calibration can account for that. We store one persisted
 * offset in degrees, added to every raw heading before it is shown.
 *
 * The "calibrated" flag is separate from a nonzero offset: an offset of 0 can
 * be a perfectly good calibration result, and we only want to nag first-time
 * users.
 *
 * A RayNeo iO sits on the head differently from a G2, so it has an offset and
 * a flag of its own; the G2's keep the original keys.
 */
import { isRayNeoIoConfigured } from "../../graphics/screen-size";
import { COMPASS_FLAG_SAMPLE_MATCHED, type CompassDiagnostics } from "../../native/compass-types";
import { getBooleanSetting, getStringSetting, setBooleanSetting, setStringSetting } from "../../native/settings-store";

const OFFSET_KEY = "compass.calibrationOffsetDegrees";
const CALIBRATED_KEY = "compass.calibrated";
const RAYNEO_IO_KEY_SUFFIX = ".rayneo-io";

/** The paired glasses' own copy of a calibration setting. */
function glassesKey(key: string): string {
  return isRayNeoIoConfigured() ? key + RAYNEO_IO_KEY_SUFFIX : key;
}

/**
 * The lowest magneticAccuracy at which a RayNeo iO's heading can be trusted:
 * its firmware takes the magnetometer's offset to be the middle of the range
 * each axis has read, and counts up as the axes sweep (faceclaw-rayneo-cfw
 * patches/compass.c, CP_SPAN_MIN/CP_SPAN_GOOD).
 */
const RAYNEO_IO_TURNED_ACCURACY = 2;

/**
 * Whether the glasses find their magnetometer's offset from the wearer turning
 * around, and keep it until they restart or the phone has them forget it
 * (native/compass.ts resetCompassCalibration). A RayNeo iO does; a G2
 * calibrates itself.
 */
export function sensorCalibratesByTurning(): boolean {
  return isRayNeoIoConfigured();
}

/**
 * Whether the glasses' own sensor calibration is waiting for the wearer to
 * turn around: after the glasses restart or a reset, until the wearer has
 * turned through a circle, the heading can be far off. (Firmware before
 * FaceclawCFW-IO/17 starts over every time the compass is switched on.)
 */
export function needsCalibrationTurn(diagnostics: CompassDiagnostics | null): boolean {
  if (!sensorCalibratesByTurning() || !diagnostics || !(diagnostics.flags & COMPASS_FLAG_SAMPLE_MATCHED)) return false;
  return diagnostics.magneticAccuracy < RAYNEO_IO_TURNED_ACCURACY;
}

/** Wrap any angle into [0, 360). */
export function normalizeHeading(value: number): number {
  return ((value % 360) + 360) % 360;
}

/** Persisted calibration offset, wrapped into (-180, 180]. */
export function getCompassOffset(): number {
  const parsed = parseInt(getStringSetting(glassesKey(OFFSET_KEY), "0"), 10);
  return Number.isFinite(parsed) ? signedDegrees(parsed) : 0;
}

export function setCompassOffset(degrees: number): number {
  const normalized = signedDegrees(Math.round(degrees));
  setStringSetting(glassesKey(OFFSET_KEY), String(normalized));
  return normalized;
}

export function isCompassCalibrated(): boolean {
  return getBooleanSetting(glassesKey(CALIBRATED_KEY), false);
}

/** Called once the wearer has been through the calibration screen. */
export function markCompassCalibrated(): void {
  if (!isCompassCalibrated()) setBooleanSetting(glassesKey(CALIBRATED_KEY), true);
}

/** Raw magnetometer heading corrected by the persisted offset. */
export function calibrateHeading(rawDegrees: number): number {
  return normalizeHeading(rawDegrees + getCompassOffset());
}

/** Format a signed offset for display, e.g. "+4°", "0°", "-12°". */
export function formatOffset(degrees: number): string {
  return `${degrees > 0 ? "+" : ""}${degrees}°`;
}

/** Wrap into (-180, 180] so the offset reads as a small correction either way. */
function signedDegrees(value: number): number {
  const wrapped = normalizeHeading(value);
  return wrapped > 180 ? wrapped - 360 : wrapped;
}
