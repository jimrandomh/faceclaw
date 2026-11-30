/** What the RayNeo iO flasher reports, and what Faceclaw makes of it. No I/O. */

/** IDENT flag: the firmware runs Faceclaw's display lists. */
const IDENT_FLAG_FACECLAW = 0x80;

/**
 * IDENT name of Faceclaw's own firmware, whose `revision` is then that firmware's own (REV_STRING and REV_MAJOR in
 * faceclaw-rayneo-cfw patches/cfw.h: keep in sync). Builds from before the name was chosen report Glassly's.
 */
const FACECLAW_CFW_NAME_PREFIX = "FaceclawCFW-IO/";

export type RayNeoIdent = { name: string; revision: number; flags: number; faceclawRevision: number };

/** RayNeoIoFlashFlow's report: what the glasses run. */
export type RayNeoFirmwareReport = {
  /** e.g. "Strix OS 1.0.4.12". */
  osVersion: string;
  otaState: string;
  confirmed: boolean;
  /** Percent, when it was read. */
  battery: number | null;
  /** The custom firmware's answer to QUERY; null on stock firmware. */
  ident: RayNeoIdent | null;
};

export function parseRayNeoReport(detail: string): RayNeoFirmwareReport {
  const raw = JSON.parse(detail) as Partial<RayNeoFirmwareReport> & { ident?: Partial<RayNeoIdent> | null };
  const ident = raw.ident && typeof raw.ident === "object"
    ? {
        name: String(raw.ident.name ?? ""),
        revision: Number(raw.ident.revision ?? 0),
        flags: Number(raw.ident.flags ?? 0),
        faceclawRevision: Number(raw.ident.faceclawRevision ?? -1),
      }
    : null;
  return {
    osVersion: String(raw.osVersion ?? ""),
    otaState: String(raw.otaState ?? ""),
    confirmed: raw.confirmed === true,
    battery: typeof raw.battery === "number" ? raw.battery : null,
    ident,
  };
}

/**
 * - current: Faceclaw's firmware at the revision this app needs, or newer, and no older than the build this app carries
 * - update-available: Faceclaw's firmware that this app can drive, but an earlier build than the one it carries
 * - older-faceclaw: Faceclaw's firmware, too old for this app
 * - other-custom: custom firmware without Faceclaw's display lists (such as Glassly's)
 * - stock: RayNeo's firmware
 */
export type RayNeoFirmwareState = "current" | "update-available" | "older-faceclaw" | "other-custom" | "stock";

/**
 * `carriedCfwRevision` is the firmware build this app would install (RAYNEO_FIRMWARE.cfwRevision); 0 leaves builds
 * uncompared. The session itself only requires `requiredRevision` (GlassesSessionIo), so an earlier build keeps working.
 */
export function rayneoFirmwareState(report: RayNeoFirmwareReport, requiredRevision: number, carriedCfwRevision = 0): RayNeoFirmwareState {
  const ident = report.ident;
  if (!ident) return "stock";
  if ((ident.flags & IDENT_FLAG_FACECLAW) === 0 || ident.faceclawRevision <= 0) return "other-custom";
  if (ident.faceclawRevision < requiredRevision) return "older-faceclaw";
  return rayneoCfwRevision(ident) < carriedCfwRevision ? "update-available" : "current";
}

/** The installed firmware's own revision, 0 for a build from before it had one. */
export function rayneoCfwRevision(ident: RayNeoIdent): number {
  return ident.name.startsWith(FACECLAW_CFW_NAME_PREFIX) ? ident.revision : 0;
}

/** "Strix OS 1.0.4.12" → "1.0.4.12". */
export function rayneoStockVersion(osVersion: string): string {
  return osVersion.replace(/^Strix OS\s*/i, "").trim();
}

export const RAYNEO_FLASH_INSTRUCTIONS =
  "Charge your glasses to at least 50% and take them out of the case: in a closed case on the charger they drop the " +
  "connection after a few minutes. Keep them next to the phone, and keep Faceclaw open with the screen on. The install " +
  "takes about 12 minutes.";

export const RAYNEO_PAIRING_HINT =
  "If your glasses aren't accepting this phone, put them in pairing mode: on the charger, hold the button about 5 " +
  "seconds until the light blinks blue.";
