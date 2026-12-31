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
/** A new trip is planned at most this often: the service is run by volunteers. */
const REPLAN_INTERVAL_MS = 60_000;
/** The display stays on from this long before the ride leaves or arrives. */
const LEAVING_SOON_MS = 60_000;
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

  guidance(): Guidance {
    const { leg } = this.guide;
    const arriveMs = this.guide.arriveMs();
    if (!leg) return { kind: "arrived" };
    if (this.status.missed) {
      return { kind: "message", title: "Missed it", hint: this.replan.error ? this.replan.error.title : "Finding the next one" };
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
    if (!leg || this.status.missed) return false;
    if (leg.kind === "walk") return this.walk?.trip.needsAttention() ?? false;
    const now = this.services.now();
    if (this.status.stage === "wait") return leg.departMs - now <= LEAVING_SOON_MS;
    return this.status.getOff === "now" || (this.status.getOff === "next" && leg.arriveMs - now <= GETTING_OFF_SOON_MS);
  }

  stop(): void {
    this.stopped = true;
    this.walk?.trip.stop();
  }

  private advance(fix: TrackedLocation | null): void {
    if (this.walk?.trip.arrived) this.guide.finishWalk();
    this.status = this.guide.update(fix, this.services.now());
    this.startWalk();
    this.tell();
    if (this.status.missed) void this.planAgain();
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
    const from = this.lastFix ? fixPoint(this.lastFix) : leg.coordinates[0]!;
    this.services.findRoutes(from, pointOf(to), "walk").then(([route]) => {
      if (this.stopped || !route || this.walk?.leg !== leg) return;
      trip.stop();
      this.walk = { leg, trip: this.walkTrip(leg, to, route) };
      if (this.lastFix) this.walk.trip.onFix(this.lastFix);
      this.services.changed();
    }, () => {});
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
    const telling = `${legIndex}:${stage}:${getOff}:${isLeavingSoon}`;
    if (telling === this.told) return;
    const isFirst = this.told === "";
    this.told = telling;
    // Boarding needs no word; every other change is something to do.
    if (!isFirst && !(stage === "ride" && getOff === "later")) this.services.alert();
  }

  private async refreshTimes(): Promise<void> {
    const { ride } = this.guide;
    const now = this.services.now();
    if (!ride || this.status.missed || ride.departMs - now > TIMES_WATCH_MS || now - ride.arriveMs > TIMES_OVERDUE_MS) return;
    await this.times.run(async () => {
      const times = await this.services.fetchRide(ride);
      if (this.stopped || !times || this.guide.ride !== ride) return;
      if (!times.cancelled) this.guide.applyTimes(ride, times);
      else if (this.status.stage !== "ride") await this.planAgain();
      this.services.changed();
    }, toNavigateError);
  }

  private planAgain(): Promise<void> {
    return this.replan.run(async () => {
      const from: Point = this.lastFix ? fixPoint(this.lastFix) : this.currentStop();
      const [trip] = await this.services.planTransit(from, pointOf(this.destination));
      if (this.stopped || !trip) return;
      this.guide = new TransitGuide(trip);
      this.status = this.guide.update(null, this.services.now());
      this.startWalk();
      this.services.alert();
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
