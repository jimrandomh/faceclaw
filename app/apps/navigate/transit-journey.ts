import type { TrackedLocation, TrackingActivity } from "../../native/location-types";
import { cumulativeMeters, snapToLine } from "./geo";
import { toNavigateError } from "./navigate-error";
import { RoadTrip } from "./road-trip";
import type { Place, Point, Route } from "./route-types";
import type { RideLeg, TransitTrip, WalkLeg } from "./transit";
import { TransitGuide, type TransitStatus } from "./transit-guide";
import { fixPoint, pointOf, Retry, type Guidance, type StepRow, type Trip, type TripLine, type TripServices } from "./trip";

/** How often a ride's real times are asked for, from how long before it leaves until how long after it should be there. */
const TIMES_INTERVAL_MS = 60_000;
const TIMES_WATCH_MS = 30 * 60_000;
const TIMES_OVERDUE_MS = 10 * 60_000;
/**
 * A new trip is planned at most this often, half as often after every one, and
 * no more after this many without boarding: nobody may be looking any more,
 * and the service is run by volunteers.
 */
const REPLAN_INTERVAL_MS = 60_000;
const REPLANS_MAX = 6;
/** An older fix isn't where the wearer is now: a metro ride may lie in between. */
const POSITION_MAX_AGE_MS = 60_000;
/** The display stays on from this long before the ride leaves, for this long when it is late, and before it arrives. */
const LEAVING_SOON_MS = 60_000;
const LEAVING_LATE_MS = 120_000;
const GETTING_OFF_SOON_MS = 90_000;

/** A trip by bus and train: the walks go turn by turn, the rides stop by stop. */
export class TransitJourney implements Trip {
  readonly mode = "transit";
  private guide: TransitGuide;
  private status: TransitStatus;
  private walk: { leg: WalkLeg; trip: RoadTrip } | null = null;
  private lastFix: TrackedLocation | null = null;
  private stopped = false;
  private told = "";
  private cancelled: RideLeg | null = null;
  /** Trips planned anew since the wearer last boarded, or asked for one. */
  private replans = 0;
  private readonly times: Retry;
  private readonly replan: Retry;

  constructor(readonly destination: Place, trip: TransitTrip, private readonly services: TripServices) {
    this.times = new Retry(TIMES_INTERVAL_MS, services.now);
    this.replan = new Retry(REPLAN_INTERVAL_MS, services.now);
    this.guide = new TransitGuide(trip);
    this.status = this.guide.update(null, services.now());
    this.startWalk();
  }

  get arrived(): boolean {
    return this.status.stage === "arrived";
  }

  get activity(): TrackingActivity {
    return this.status.stage === "ride" ? "ride" : "walk";
  }

  onFix(fix: TrackedLocation): void {
    if (this.arrived || this.stopped) return;
    this.lastFix = fix;
    this.walk?.trip.onFix(fix);
    this.advance(fix);
  }

  tick(): void {
    if (this.arrived || this.stopped) return;
    this.walk?.trip.tick();
    this.advance(null);
    void this.refreshTimes();
  }

  /** The wearer is on the bus, off it, or at the stop, whatever GPS thinks. */
  skipStep(): void {
    this.guide.skip();
    this.advance(null);
  }

  /** Looking for another trip was given up until the wearer asks. */
  get hasGivenUp(): boolean {
    return this.isLost && this.replans >= REPLANS_MAX;
  }

  lookAgain(): void {
    this.startOver();
    this.advance(null);
  }

  guidance(): Guidance {
    const { leg } = this.guide;
    const arriveMs = this.guide.arriveMs();
    if (!leg) return { kind: "arrived" };
    if (this.isLost) {
      const title = this.cancelled ? `${this.cancelled.line} is cancelled` : "Missed it";
      return { kind: "message", title, hint: this.hasGivenUp ? "Click to look again" : this.replan.error ? this.replan.error.title : "Finding the next one" };
    }
    if (leg.kind === "walk") return this.walk!.trip.guidance();
    const { stage, stopsLeft, getOff, byClock } = this.status;
    return stage === "ride" ? { kind: "ride", ride: leg, stopsLeft, getOff, byClock, arriveMs } : { kind: "wait", ride: leg, arriveMs };
  }

  steps(): StepRow[] {
    return this.guide.trip.legs.slice(this.guide.legIndex).map((leg): StepRow => leg.kind === "ride"
      ? { kind: "ride", vehicle: leg.vehicle, ride: leg }
      : { kind: "walk", label: leg.toName || this.destination.name, meters: leg.meters, seconds: leg.seconds });
  }

  line(): TripLine {
    const { leg } = this.guide;
    if (leg?.kind !== "ride") return this.walk?.trip.line() ?? { coordinates: [], alongMeters: 0, marks: [], position: null };
    const position = this.lastFix ? fixPoint(this.lastFix) : leg.from;
    const snap = snapToLine(leg.coordinates, cumulativeMeters(leg.coordinates), position);
    return { coordinates: leg.coordinates, alongMeters: snap?.alongMeters ?? 0, marks: leg.stops.map((stop) => stop.point), position };
  }

  needsAttention(): boolean {
    const { leg } = this.guide;
    if (!leg || this.isLost) return false;
    if (leg.kind === "walk") return this.walk?.trip.needsAttention() ?? false;
    const now = this.services.now();
    if (this.status.stage === "wait") return leg.departMs - now <= LEAVING_SOON_MS && now - leg.departMs <= LEAVING_LATE_MS;
    return this.status.getOff === "now" || (this.status.getOff === "next" && leg.arriveMs - now <= GETTING_OFF_SOON_MS);
  }

  stop(): void {
    this.stopped = true;
    this.walk?.trip.stop();
  }

  private startOver(): void {
    if (this.replans > 0) this.replan.reset();
    this.replans = 0;
  }

  /** The trip can't go on as planned. */
  private get isLost(): boolean {
    return this.status.missed || this.cancelled !== null;
  }

  private advance(fix: TrackedLocation | null): void {
    if (this.walk?.trip.arrived) this.guide.finishWalk();
    this.status = this.guide.update(fix, this.services.now());
    // Without GPS boarding is only assumed, which a cancelled ride rules out.
    if (this.status.stage === "ride" && !this.status.missed && !(this.cancelled && this.status.byClock)) {
      this.cancelled = null;
      this.startOver();
    }
    this.startWalk();
    this.tell();
    if (this.isLost) void this.planAgain();
    this.services.changed();
  }

  /** Follow the walk that is up now along the street, if there is one. */
  private startWalk(): void {
    const { leg } = this.guide;
    if (this.walk?.leg === leg) return;
    this.walk?.trip.stop();
    this.walk = null;
    if (leg?.kind !== "walk") return;
    const to: Place = leg.toName
      ? { name: leg.toName, address: "", longitude: leg.to[0], latitude: leg.to[1], distanceMeters: null }
      : this.destination;
    const trip = this.walkTrip(leg, to, straightRoute(leg));
    this.walk = { leg, trip };
    // The plan only has the line of the walk; its turns come from whoever knows the streets.
    const from = this.position ?? leg.coordinates[0]!;
    this.services.findRoutes(from, pointOf(to), "walk").then(([route]) => {
      if (this.stopped || !route || this.walk?.leg !== leg) return;
      trip.stop();
      this.walk = { leg, trip: this.walkTrip(leg, to, route) };
      if (this.lastFix && this.position) this.walk.trip.onFix(this.lastFix);
      this.services.changed();
    }, () => {});
  }

  /** Where the wearer is, if that is known. */
  private get position(): Point | null {
    const isFresh = this.lastFix !== null && this.services.now() - this.lastFix.timestampMs <= POSITION_MAX_AGE_MS;
    return isFresh ? fixPoint(this.lastFix!) : null;
  }

  private walkTrip(leg: WalkLeg, to: Place, route: Route): RoadTrip {
    const trip = new RoadTrip(to, "walk", route, this.services);
    const next = this.guide.trip.legs[this.guide.trip.legs.indexOf(leg) + 1];
    trip.ride = next?.kind === "ride" ? next : null;
    return trip;
  }

  private tell(): void {
    const { stage, legIndex, getOff } = this.status;
    const { leg } = this.guide;
    const isLeavingSoon = stage === "wait" && leg?.kind === "ride" && leg.departMs - this.services.now() <= LEAVING_SOON_MS;
    const telling = `${legIndex}:${stage}:${getOff}:${isLeavingSoon}:${this.isLost}`;
    if (telling === this.told) return;
    const isFirst = this.told === "";
    this.told = telling;
    // Boarding needs no word; every other change is something to do.
    if (!isFirst && !(stage === "ride" && getOff === "later")) this.services.alert();
  }

  private async refreshTimes(): Promise<void> {
    const { ride } = this.guide;
    const now = this.services.now();
    if (!ride || this.isLost || ride.departMs - now > TIMES_WATCH_MS || now - ride.arriveMs > TIMES_OVERDUE_MS) return;
    await this.times.run(async () => {
      const times = await this.services.fetchRide(ride);
      if (this.stopped || !times || this.guide.ride !== ride) return;
      if (!times.cancelled) this.guide.applyTimes(ride, times);
      else if (this.status.stage !== "ride") this.cancelled = ride;
      this.advance(null);
    }, toNavigateError);
  }

  private async planAgain(): Promise<void> {
    if (this.replans >= REPLANS_MAX) return;
    this.replan.intervalMs = REPLAN_INTERVAL_MS * 2 ** this.replans;
    await this.replan.run(async () => {
      this.replans++;
      const from = this.position ?? this.currentStop();
      const [trip] = await this.services.planTransit(from, pointOf(this.destination));
      if (this.stopped || !trip) return;
      this.guide = new TransitGuide(trip);
      this.cancelled = null;
      this.status = this.guide.update(null, this.services.now());
      this.startWalk();
      this.tell();
      this.services.changed();
    }, toNavigateError);
  }

  private currentStop(): Point {
    const ride: RideLeg | null = this.guide.ride;
    return ride?.from ?? pointOf(this.destination);
  }
}

/** The plan's own line of a walk, with nothing to say until its end. */
function straightRoute(leg: WalkLeg): Route {
  const { coordinates } = leg;
  const total = cumulativeMeters(coordinates).pop()!;
  return {
    name: "", distanceMeters: total, durationSec: leg.seconds, coordinates, tolls: false,
    maneuvers: [{ atMeters: total, turn: "arrive", street: "", exit: null }],
  };
}
