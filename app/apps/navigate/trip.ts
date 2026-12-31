/** What the app needs from a trip under way, on the road or by public transport. */
import type { TrackedLocation, TrackingActivity } from "../../native/location-types";
import type { NavigateError } from "./navigate-error";
import type { Place, Point, RoadMode, Route, TravelMode, Turn } from "./route-types";
import type { RideLeg, RideTimes, TransitTrip, Vehicle } from "./transit";

/** What the guidance screen shows; the times are timestamps. */
export type Guidance =
  | {
      kind: "turn"; mode: RoadMode; turn: Turn; exit: number | null; meters: number;
      /** The street or place to look for, else what to do. */
      label: string;
      /** The turn right after, when it follows too closely to wait. */
      following: Turn | null;
      remainingMeters: number; remainingSec: number;
      /** The bus or train this walk leads to. */
      ride: RideLeg | null;
      /** "No GPS" and the like, or "". */
      note: string;
    }
  | { kind: "wait"; ride: RideLeg; arriveMs: number }
  | { kind: "ride"; ride: RideLeg; stopsLeft: number; getOff: "later" | "next" | "now"; byClock: boolean; arriveMs: number }
  | { kind: "message"; title: string; hint: string }
  | { kind: "arrived" };

/** A row of the list of what is still to come. */
export type StepRow =
  | { kind: "turn"; turn: Turn; label: string; meters: number }
  | { kind: "walk"; label: string; meters: number; seconds: number }
  | { kind: "ride"; vehicle: Vehicle; ride: RideLeg };

/** The line to draw on the map, and the part of it already behind. */
export type TripLine = {
  coordinates: readonly Point[];
  alongMeters: number;
  /** Where the turns are, or the stops. */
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
  findRoutes: (from: Point, to: Point, mode: RoadMode) => Promise<Route[]>;
  roadSeconds: (from: Point, to: Point, mode: RoadMode) => Promise<number>;
  planTransit: (from: Point, to: Point) => Promise<TransitTrip[]>;
  fetchRide: (ride: RideLeg) => Promise<RideTimes | null>;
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

  constructor(public intervalMs: number, private readonly now: () => number) {}

  /** Whoever waited has a new reason to ask. */
  reset(): void {
    this.notBeforeMs = 0;
  }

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
