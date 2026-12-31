/** What can stand between the wearer and a route. FaceclawMaps.m answers with some of these codes; keep both in step. */
export type NavigateErrorCode =
  | "offline" | "no-route" | "not-found" | "busy" | "failed"
  | "no-gps" | "denied" | "open-phone" | "no-transit" | "needs-token" | "bad-token" | "cancelled";

/** A few words each: what is wrong, then what to do about it. */
const MESSAGES: Record<NavigateErrorCode, { title: string; hint: string }> = {
  offline: { title: "No connection", hint: "Click to try again" },
  "no-route": { title: "No route", hint: "Try another way there" },
  "not-found": { title: "Not found", hint: "Try another name" },
  busy: { title: "Maps is busy", hint: "Try again in a minute" },
  failed: { title: "Something went wrong", hint: "Click to try again" },
  "no-gps": { title: "No GPS yet", hint: "Go outside or near a window" },
  denied: { title: "Location is off", hint: "Allow precise location in the phone's Settings" },
  "open-phone": { title: "Open Faceclaw on your phone", hint: "Allow location Always to skip this" },
  "no-transit": { title: "No bus or train", hint: "Try later or another way there" },
  "needs-token": { title: "Mapbox token missing", hint: "Settings, API Keys" },
  "bad-token": { title: "Mapbox token not accepted", hint: "Settings, API Keys" },
  cancelled: { title: "", hint: "" },
};

export class NavigateError extends Error {
  constructor(readonly code: NavigateErrorCode) {
    super(MESSAGES[code].title || "Cancelled");
    this.name = "NavigateError";
  }
  get title(): string { return MESSAGES[this.code].title; }
  get hint(): string { return MESSAGES[this.code].hint; }
}

export function isNavigateErrorCode(value: unknown): value is NavigateErrorCode {
  return typeof value === "string" && value in MESSAGES;
}

/** Whatever was thrown, as something the glasses can say. */
export function toNavigateError(error: unknown): NavigateError {
  return error instanceof NavigateError ? error : new NavigateError("failed");
}
