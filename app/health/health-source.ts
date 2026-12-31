import type { HealthSnapshot } from "./health-snapshot";

/**
 * Where the Health app stands with its data:
 * - "loading": the first read is under way.
 * - "ready": there is a snapshot to show.
 * - "ask": the wearer hasn't been asked for access.
 * - "asking": the question is on the phone's screen.
 * - "open-phone": the question shows once the app is opened on the phone.
 * - "locked": nothing read yet, and nothing can be until the phone is unlocked.
 * - "unsupported": this phone, or this build of the app, has no health data.
 * - "error": reading failed and there is nothing older to show.
 */
export type HealthPhase = "loading" | "ready" | "ask" | "asking" | "open-phone" | "locked" | "unsupported" | "error";

export interface HealthSource {
  phase(): HealthPhase;
  /** The newest data, laid out for the day `nowMs` is in; null until there is any. */
  snapshot(nowMs: number): HealthSnapshot | null;
  /** The phone is locked, so the snapshot can't be brought up to date. */
  locked(): boolean;
  /** Put the question for access to the wearer, on the phone. */
  requestAccess(): void;
  /** Keep the data fresh and hear about changes, until the returned function is called. */
  watch(onChange: () => void): () => void;
}
