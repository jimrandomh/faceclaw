/**
 * Follows a route by GPS: where along it the wearer is, what comes next, and
 * whether they left it. Pure geometry; asking for a new route is the app's job.
 */
import type { TrackedLocation } from "../../native/location-types";
import { cumulativeMeters, haversineMeters, pointAlong, snapToLine, turnDegrees, type Snap } from "./geo";
import type { Maneuver, Point, TravelMode, Route } from "./route-types";

type FollowProfile = {
  /** This far from the line, for this long, is off the route. */
  offRouteMeters: number;
  offRouteMs: number;
  /** This close to the end is there. */
  arriveMeters: number;
  /** Going back this far along the line is the wrong way, not GPS noise. */
  reverseMeters: number;
  /** Slower than this, GPS can't tell which way the wearer is heading. */
  headingMinMps: number;
  /** A speed to go by until GPS reports one. */
  usualMps: number;
};
const PROFILES: Record<TravelMode, FollowProfile> = {
  walk: { offRouteMeters: 30, offRouteMs: 8_000, arriveMeters: 18, reverseMeters: 35, headingMinMps: 0.8, usualMps: 1.3 },
  bike: { offRouteMeters: 35, offRouteMs: 6_000, arriveMeters: 25, reverseMeters: 50, headingMinMps: 2, usualMps: 4.5 },
  drive: { offRouteMeters: 45, offRouteMs: 4_000, arriveMeters: 40, reverseMeters: 70, headingMinMps: 3, usualMps: 13 },
};

/** A fix vaguer than this says too little to move the guidance or to call anyone lost. */
const USABLE_ACCURACY_M = 80;
/** GPS reports the radius it is right about two times in three; twice that is nearly always. */
const ACCURACY_MARGIN = 1.5;
/** It takes at least this many fixes to be off the route, however long they are apart. */
const OFF_ROUTE_FIXES = 3;
/** Heading this far from the road's direction, a little away from it, is a wrong turn being taken. */
const WRONG_TURN_DEG = 60;
const WRONG_TURN_MIN_METERS = 15;
/** What moving against a road's direction costs in meters when choosing between two that lie side by side. */
const OPPOSITE_PENALTY_M = 40;
const HALF_TURN_DEG = 180;
/** The stretch around the last position where the next is looked for: this far back, and as far on as could be covered. */
const LOOK_BACK_M = 80;
const LOOK_AHEAD_M = 150;
const LOOK_AHEAD_SPEED_FACTOR = 2;
/** A turn counts as taken this far past it, and stays taken until this far before it (and GPS's own error more). */
const PASSED_METERS = 4;
const UNPASSED_METERS = 25;
/** Stopped this close to the end by car, the wearer has parked. */
const PARKED_METERS = 90;
const PARKED_MPS = 0.6;
const PARKED_MS = 8_000;
/** Without GPS (a tunnel) guidance goes on at the last speed for this long, if that was a real speed. */
const COAST_MAX_MS = 120_000;
const COAST_MIN_MPS = 3;

export type RouteProgress = {
  /** On the route when on it, else where GPS says. */
  position: Point;
  alongMeters: number;
  /** Index into route.maneuvers of the next one. */
  nextIndex: number;
  metersToNext: number;
  remainingMeters: number;
  remainingSec: number;
  speedMps: number;
  offRoute: boolean;
  arrived: boolean;
};

export class RouteFollower {
  private readonly cumulative: number[];
  private readonly total: number;
  private readonly profile: FollowProfile;
  private along = 0;
  private furthest = 0;
  private nextIndex = 0;
  private strayingSince: { atMs: number; fixes: number } | null = null;
  private stoppedSince: number | null = null;
  private speed: number;
  private lastFixMs = 0;
  /** Real over planned time, from a fresh estimate on the way (traffic). */
  private pace = 1;
  private last: RouteProgress | null = null;

  constructor(readonly route: Route, readonly mode: TravelMode) {
    this.profile = PROFILES[mode];
    this.cumulative = cumulativeMeters(route.coordinates);
    this.total = this.cumulative[this.cumulative.length - 1]!;
    this.speed = this.profile.usualMps;
  }

  get lastFixAtMs(): number {
    return this.lastFixMs;
  }

  /** The maneuver after the next one, or null. */
  maneuver(index: number): Maneuver | null {
    return this.route.maneuvers[index] ?? null;
  }

  /** Where each turn is, for a map. */
  get turnPoints(): Point[] {
    return this.route.maneuvers.map((maneuver) => pointAlong(this.route.coordinates, this.cumulative, maneuver.atMeters));
  }

  /** The remaining trip takes this long by a fresh estimate. */
  setRemainingSeconds(seconds: number): void {
    const planned = this.plannedSeconds(this.along);
    if (seconds > 0 && planned > 0) this.pace = seconds / planned;
  }

  /** Take in a fix; null while GPS is too vague to say anything. */
  update(fix: TrackedLocation): RouteProgress | null {
    const accuracy = fix.accuracyMeters ?? 0;
    if (accuracy > USABLE_ACCURACY_M) return this.last;
    const position: Point = [fix.longitude, fix.latitude];
    const gapSec = this.lastFixMs ? Math.max(0, (fix.timestampMs - this.lastFixMs) / 1000) : 0;
    this.lastFixMs = fix.timestampMs;
    if (fix.speedMps !== null) this.speed = fix.speedMps;
    const heading = fix.bearingDeg !== null && this.speed >= this.profile.headingMinMps ? fix.bearingDeg : null;

    const snap = this.locate(position, heading, gapSec);
    const allowed = Math.max(this.profile.offRouteMeters, accuracy * ACCURACY_MARGIN);
    const wrongTurn = heading !== null && snap.crossTrackMeters > Math.max(WRONG_TURN_MIN_METERS, accuracy)
      && Math.abs(turnDegrees(snap.bearingDeg, heading)) > WRONG_TURN_DEG;
    const isOn = snap.crossTrackMeters <= allowed;
    if (isOn && !wrongTurn) {
      this.along = snap.alongMeters;
      this.furthest = Math.max(this.furthest, this.along);
    }
    const isBackwards = this.furthest - this.along > this.profile.reverseMeters + accuracy;
    if (isOn && !wrongTurn && !isBackwards) this.strayingSince = null;
    else if (!this.strayingSince) this.strayingSince = { atMs: fix.timestampMs, fixes: 1 };
    else this.strayingSince.fixes++;
    const straying = this.strayingSince;
    const offRoute = straying !== null && straying.fixes >= OFF_ROUTE_FIXES
      && fix.timestampMs - straying.atMs >= this.profile.offRouteMs;

    return this.report(isOn ? snap.point : position, accuracy, offRoute, this.hasArrived(position, accuracy, fix.timestampMs));
  }

  /**
   * GPS has been silent: by car, go on at the speed there was, so a turn right
   * after a tunnel isn't missed. Null when there is nothing to go by.
   */
  coast(nowMs: number): RouteProgress | null {
    const silentMs = nowMs - this.lastFixMs;
    if (!this.last || this.last.offRoute || this.mode !== "drive" || this.speed < COAST_MIN_MPS || silentMs > COAST_MAX_MS) return null;
    // Never past the next turn: whether it was taken only GPS can tell.
    const next = this.maneuver(this.last.nextIndex)?.atMeters ?? this.total;
    const along = Math.min(next, this.along + (this.speed * silentMs) / 1000);
    return this.describe(along, this.last.nextIndex, pointAlong(this.route.coordinates, this.cumulative, along), false, false);
  }

  private locate(position: Point, heading: number | null, gapSec: number): Snap {
    const penalty = (bearing: number): number =>
      heading === null ? 0 : (Math.abs(turnDegrees(bearing, heading)) / HALF_TURN_DEG) * OPPOSITE_PENALTY_M;
    const line = this.route.coordinates;
    const ahead = LOOK_AHEAD_M + this.speed * gapSec * LOOK_AHEAD_SPEED_FACTOR;
    const near = snapToLine(line, this.cumulative, position, this.along - LOOK_BACK_M, this.along + ahead, penalty);
    if (near && near.crossTrackMeters <= this.profile.offRouteMeters) return near;
    // Not where expected: perhaps a shortcut onto a later stretch, if clearly on it and going its way.
    const anywhere = snapToLine(line, this.cumulative, position, 0, Infinity, penalty);
    const isRejoining = anywhere !== null && anywhere.crossTrackMeters <= this.profile.offRouteMeters / 2
      && (heading === null || Math.abs(turnDegrees(anywhere.bearingDeg, heading)) < WRONG_TURN_DEG);
    return (isRejoining ? anywhere : near ?? anywhere)
      ?? { point: line[0]!, alongMeters: 0, crossTrackMeters: haversineMeters(position, line[0]!), bearingDeg: 0 };
  }

  private hasArrived(position: Point, accuracy: number, atMs: number): boolean {
    const remaining = this.total - this.along;
    const direct = haversineMeters(position, this.route.coordinates[this.route.coordinates.length - 1]!);
    const { arriveMeters } = this.profile;
    if (remaining <= arriveMeters && direct <= 2 * arriveMeters + accuracy) return true;
    if (this.mode !== "drive" || remaining > PARKED_METERS || this.speed > PARKED_MPS) {
      this.stoppedSince = null;
      return false;
    }
    this.stoppedSince ??= atMs;
    return atMs - this.stoppedSince >= PARKED_MS;
  }

  private report(position: Point, accuracy: number, offRoute: boolean, arrived: boolean): RouteProgress {
    const { maneuvers } = this.route;
    let next = maneuvers.findIndex((maneuver) => maneuver.atMeters > this.along - PASSED_METERS);
    if (next < 0) next = maneuvers.length - 1;
    // GPS wobbles around a turn: one that was taken comes back only once the wearer is well before it.
    const isStillTaken = next < this.nextIndex && maneuvers[next]!.atMeters - this.along < UNPASSED_METERS + accuracy;
    this.nextIndex = isStillTaken ? this.nextIndex : next;
    this.last = this.describe(this.along, this.nextIndex, position, offRoute, arrived);
    return this.last;
  }

  private describe(along: number, nextIndex: number, position: Point, offRoute: boolean, arrived: boolean): RouteProgress {
    return {
      position,
      alongMeters: along,
      nextIndex,
      metersToNext: Math.max(0, this.route.maneuvers[nextIndex]!.atMeters - along),
      remainingMeters: Math.max(0, this.total - along),
      remainingSec: this.plannedSeconds(along) * this.pace,
      speedMps: this.speed,
      offRoute,
      arrived,
    };
  }

  private plannedSeconds(along: number): number {
    return this.total > 0 ? this.route.durationSec * Math.max(0, 1 - along / this.total) : 0;
  }
}
