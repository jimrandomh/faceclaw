/** What the app needs from a trip under way. */
import type { TrackedLocation, TrackingActivity } from "../../native/location-types";
import type { NavigateError } from "./navigate-error";
import type { Place, Point, Route, TravelMode, Turn } from "./route-types";

/** What the guidance screen shows; the times are timestamps. */
export type Guidance =
  | {
      kind: "turn"; mode: TravelMode; turn: Turn; exit: number | null; meters: number;
      /** The street or place to look for, else what to do. */
      label: string;
      /** The turn right after, when it follows too closely to wait. */
      following: Turn | null;
      remainingMeters: number; remainingSec: number;
      /** "No GPS" and the like, or "". */
      note: string;
    }
  | { kind: "message"; title: string; hint: string }
  | { kind: "arrived" };

/** A row of the list of what is still to come. */
export type StepRow = { turn: Turn; label: string; meters: number };

/** The line to draw on the map, and the part of it already behind. */
export type TripLine = {
  coordinates: readonly Point[];
  alongMeters: number;
  /** Where the turns are. */
  marks: readonly Point[];
  position: Point | null;
};

export interface Trip {
  readonly mode: TravelMode;
  readonly destination: Place;
  readonly arrived: boolean;
  /** What the wearer is doing now, which sets how hard GPS works. */
  readonly activity: TrackingActivity;
  onFix(fix: TrackedLocation): void;
  /** Called every second or so: time passes without GPS too. */
  tick(): void;
  guidance(): Guidance;
  steps(): StepRow[];
  line(): TripLine;
  /** Something is about to need doing: the display should stay on. */
  needsAttention(): boolean;
  /** Late answers from the network change nothing any more. */
  stop(): void;
}

/** What a trip asks of the world outside; a test stands in for it. */
export type TripServices = {
  now: () => number;
  findRoutes: (from: Point, to: Point, mode: TravelMode) => Promise<Route[]>;
  roadSeconds: (from: Point, to: Point, mode: TravelMode) => Promise<number>;
  /** The screen shows something new. */
  changed: () => void;
  /** Worth lighting up a dark display for. */
  alert: () => void;
};

export const pointOf = (place: Pick<Place, "longitude" | "latitude">): Point => [place.longitude, place.latitude];
export const fixPoint = (fix: TrackedLocation): Point => [fix.longitude, fix.latitude];

/** Asks again after a failure, but not in a hurry. */
export class Retry {
  private busy = false;
  private notBeforeMs = 0;
  error: NavigateError | null = null;

  constructor(private readonly intervalMs: number, private readonly now: () => number) {}

  async run(work: () => Promise<void>, toError: (error: unknown) => NavigateError): Promise<void> {
    if (this.busy || this.now() < this.notBeforeMs) return;
    this.busy = true;
    this.notBeforeMs = this.now() + this.intervalMs;
    try {
      await work();
      this.error = null;
    } catch (error) {
      this.error = toError(error);
    } finally {
      this.busy = false;
    }
  }
}
