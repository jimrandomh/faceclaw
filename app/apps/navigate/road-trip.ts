import type { TrackedLocation, TrackingActivity } from "../../native/location-types";
import { TURN_LABELS } from "./instruction";
import { toNavigateError } from "./navigate-error";
import { isUsable, RouteFollower, type RouteProgress } from "./route-follower";
import type { Place, RoadMode, Route, Turn } from "./route-types";
import { fixPoint, pointOf, Retry, type Guidance, type StepRow, type Trip, type TripLine, type TripServices } from "./trip";
import { followsClosely, turnStage, type TurnStage } from "./turn-alert";
import type { RideLeg } from "./transit";

/** GPS ticks every second: silent this long is a tunnel, or worse. */
const COAST_AFTER_MS = 4_000;
const NO_GPS_AFTER_MS = 15_000;
/** At least this long between two new routes, so a wearer finding their own way isn't fought over every corner. */
const REROUTE_INTERVAL_MS = 12_000;
/** How often a drive's arrival time is asked again for the traffic there is now. */
const TRAFFIC_INTERVAL_MS = 4 * 60_000;
const MAX_STEPS = 40;

/** A trip on foot, by bike or by car; also each walk of a trip by public transport. */
export class RoadTrip implements Trip {
  private follower: RouteFollower;
  private progress: RouteProgress | null = null;
  private lastFix: TrackedLocation | null = null;
  private stopped = false;
  /** The turn and how near it was when the wearer was last told. */
  private told = "";
  private stage: TurnStage = "far";
  private readonly reroute: Retry;
  private readonly traffic: Retry;
  private readonly startedAtMs: number;
  arrived = false;
  /** The ride this walk leads to, to keep its time in sight. */
  ride: RideLeg | null = null;

  constructor(readonly destination: Place, readonly mode: RoadMode, route: Route, private readonly services: TripServices) {
    this.follower = new RouteFollower(route, mode);
    this.reroute = new Retry(REROUTE_INTERVAL_MS, services.now);
    this.traffic = new Retry(TRAFFIC_INTERVAL_MS, services.now);
    this.startedAtMs = services.now();
  }

  get activity(): TrackingActivity {
    return this.mode;
  }

  /** Seconds and meters left, or the whole route before the first fix. */
  get remaining(): { sec: number; meters: number } {
    const { route } = this.follower;
    return { sec: this.progress?.remainingSec ?? route.durationSec, meters: this.progress?.remainingMeters ?? route.distanceMeters };
  }

  onFix(fix: TrackedLocation): void {
    if (this.arrived || this.stopped) return;
    this.lastFix = fix;
    const progress = this.follower.update(fix);
    if (!progress) return;
    this.progress = progress;
    if (progress.arrived) {
      this.arrived = true;
      this.services.alert();
    } else if (!progress.offRoute) this.tellTurn(progress);
    // From a Wi-Fi or cell position the new route could start streets away.
    else if (isUsable(fix)) void this.findNewRoute(fix);
    this.services.changed();
  }

  tick(): void {
    if (this.arrived || this.stopped) return;
    if (this.silentMs() > COAST_AFTER_MS) {
      const coasted = this.follower.coast(this.services.now());
      if (coasted) {
        this.progress = coasted;
        this.tellTurn(coasted);
      }
    }
    // The first estimate is as fresh as the route; ask again only once it has aged.
    if (this.mode === "drive" && this.lastFix && !this.progress?.offRoute
      && this.services.now() - this.startedAtMs >= TRAFFIC_INTERVAL_MS) void this.refreshTraffic(this.lastFix);
  }

  guidance(): Guidance {
    if (this.arrived) return { kind: "arrived" };
    const { progress } = this;
    if (progress?.offRoute) {
      return { kind: "message", title: "Off route", hint: this.reroute.error ? this.reroute.error.title : "Finding a new way" };
    }
    const index = progress?.nextIndex ?? 0;
    const maneuver = this.follower.maneuver(index)!;
    const after = this.follower.maneuver(index + 1);
    const speed = progress?.speedMps ?? 0;
    const isClose = after !== null && followsClosely(this.mode, after.atMeters - maneuver.atMeters, speed);
    const { sec, meters } = this.remaining;
    return {
      kind: "turn", mode: this.mode, turn: maneuver.turn, exit: maneuver.exit,
      meters: progress?.metersToNext ?? maneuver.atMeters,
      label: this.label(maneuver.turn, maneuver.street),
      following: isClose ? after.turn : null,
      remainingMeters: meters, remainingSec: sec, ride: this.ride,
      note: this.silentMs() > NO_GPS_AFTER_MS ? "No GPS" : "",
    };
  }

  steps(): StepRow[] {
    const from = this.progress?.nextIndex ?? 0;
    let at = this.progress?.alongMeters ?? 0;
    return this.follower.route.maneuvers.slice(from, from + MAX_STEPS).map((maneuver): StepRow => {
      const meters = Math.max(0, maneuver.atMeters - at);
      at = maneuver.atMeters;
      return { kind: "turn", turn: maneuver.turn, label: this.label(maneuver.turn, maneuver.street), meters };
    });
  }

  line(): TripLine {
    const { route } = this.follower;
    return {
      coordinates: route.coordinates,
      alongMeters: this.progress?.alongMeters ?? 0,
      marks: this.follower.turnPoints,
      position: this.progress?.position ?? (this.lastFix ? fixPoint(this.lastFix) : route.coordinates[0]!),
    };
  }

  needsAttention(): boolean {
    return !this.arrived && this.stage !== "far" && !this.progress?.offRoute && !this.follower.isParked(this.services.now());
  }

  stop(): void {
    this.stopped = true;
  }

  private label(turn: Turn, street: string): string {
    return turn === "arrive" ? this.destination.name : street || TURN_LABELS[turn];
  }

  private silentMs(): number {
    return this.services.now() - Math.max(this.follower.lastFixAtMs, this.startedAtMs);
  }

  private tellTurn(progress: RouteProgress): void {
    this.stage = turnStage(this.mode, progress.metersToNext, progress.speedMps);
    const telling = `${progress.nextIndex}:${this.stage}`;
    if (this.stage === "far" || telling === this.told) return;
    this.told = telling;
    this.services.alert();
  }

  private findNewRoute(fix: TrackedLocation): Promise<void> {
    return this.reroute.run(async () => {
      const [route] = await this.services.findRoutes(fixPoint(fix), pointOf(this.destination), this.mode);
      if (this.stopped || !route) return;
      const hasLeft = this.follower.isJoined;
      this.follower = new RouteFollower(route, this.mode);
      this.told = "";
      this.stage = "far";
      this.progress = this.follower.update(this.lastFix ?? fix);
      // News only to someone who was following the last one.
      if (hasLeft) this.services.alert();
      this.services.changed();
    }, toNavigateError);
  }

  private refreshTraffic(fix: TrackedLocation): Promise<void> {
    const { follower } = this;
    return this.traffic.run(async () => {
      follower.setRemainingSeconds(await this.services.roadSeconds(fixPoint(fix), pointOf(this.destination), this.mode));
    }, toNavigateError);
  }
}
