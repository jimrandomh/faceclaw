/**
 * Takes the wearer through a bus or train trip: walk to the stop, wait, ride,
 * get off, change. By GPS where there is any, and by the clock underground.
 */
import type { TrackedLocation } from "../../native/location-types";
import { cumulativeMeters, haversineMeters, snapToLine } from "./geo";
import type { Point } from "./route-types";
import type { RideLeg, RideTimes, TransitLeg, TransitTrip } from "./transit";

/** A vaguer fix than this can't tell a stop from the next one. */
const USABLE_ACCURACY_M = 60;
/** A fix older than this says nothing about now (a tunnel, the metro). */
const FIX_FRESH_MS = 20_000;
/** This close to the stop is at it; station entrances are a way off the platform. */
const AT_STOP_M = 45;
/** This far along the line, near it, and past departure: aboard. */
const ABOARD_M = 120;
const ON_LINE_M = 120;
const VEHICLE_MPS = 4;
/** It may leave this much before its time. */
const EARLY_MS = 60_000;
/** Underground nobody can see it leave: count it as left this long after its time. */
const ASSUME_ABOARD_MS = 30_000;
/** Still standing at the stop this long after it left: missed. */
const MISSED_MS = 120_000;
/** By the timetable alone, it may just be late. */
const MISSED_UNSURE_MS = 10 * 60_000;
/** A stop is behind the vehicle this far before its sign, as it slows down for it. */
const STOP_PASSED_M = 30;
/** Get up for the stop when it is this near, or this soon by the clock. */
const GET_OFF_NOW_M = 250;
const GET_OFF_NOW_MS = 40_000;
/** Off the vehicle: by the clock, or slower than one near the stop. */
const ASSUME_OFF_MS = 25_000;
const OFF_NEAR_M = 90;
const WALKING_MPS = 2.2;
/** Seen this far past the stop, still on the move: the wearer stayed on. */
const RODE_PAST_M = 400;

export type TransitStage = "walk" | "wait" | "ride" | "arrived";
export type TransitStatus = {
  stage: TransitStage;
  legIndex: number;
  /** Stops still to go, the last being where to get off. */
  stopsLeft: number;
  getOff: "later" | "next" | "now";
  /** On a ride GPS doesn't see: the stops go by the clock alone. */
  byClock: boolean;
  /** The ride can't be caught any more, or was ridden past its stop: plan again from here. */
  missed: boolean;
};

export class TransitGuide {
  private index = 0;
  private aboard = false;
  private fix: TrackedLocation | null = null;
  /** Along the current ride, from GPS. */
  private rideMeters: number | null = null;
  private stopsPassed = 0;
  private rodePast = false;
  private cumulative = new Map<RideLeg, number[]>();

  constructor(readonly trip: TransitTrip) {}

  get leg(): TransitLeg | null {
    return this.trip.legs[this.index] ?? null;
  }
  get legIndex(): number {
    return this.index;
  }

  /** The ride being waited for, walked to or ridden; null once only walking is left. */
  get ride(): RideLeg | null {
    for (let i = this.index; i < this.trip.legs.length; i++) {
      const leg = this.trip.legs[i]!;
      if (leg.kind === "ride") return leg;
    }
    return null;
  }

  /** When the wearer gets there, by the latest times. */
  arriveMs(): number {
    const { legs } = this.trip;
    let lastRide = legs.length - 1;
    while (lastRide >= 0 && legs[lastRide]!.kind !== "ride") lastRide--;
    let at = lastRide >= 0 ? (legs[lastRide] as RideLeg).arriveMs : this.trip.arriveMs;
    for (const leg of legs.slice(lastRide + 1)) if (leg.kind === "walk") at += leg.seconds * 1000;
    return at;
  }

  /** The wearer says this step is done. */
  skip(): void {
    const { leg } = this;
    if (leg?.kind === "ride" && !this.aboard) this.board();
    else this.advance();
  }

  /** The walk of this step ended, as whoever follows it on the street says. */
  finishWalk(): void {
    if (this.leg?.kind === "walk") this.advance();
  }

  /** Move a ride to when it really runs. */
  applyTimes(ride: RideLeg, { departMs, arriveMs, live }: RideTimes): void {
    ride.live = live;
    ride.departMs = departMs;
    ride.stops.forEach((stop, index) => { stop.arriveMs = arriveMs[index]!; });
    ride.arriveMs = ride.stops[ride.stops.length - 1]!.arriveMs;
  }

  update(fix: TrackedLocation | null, nowMs: number): TransitStatus {
    if (fix && (fix.accuracyMeters ?? 0) <= USABLE_ACCURACY_M) this.fix = fix;
    const seen = this.fix && nowMs - this.fix.timestampMs <= FIX_FRESH_MS ? this.fix : null;
    let { leg } = this;
    if (leg?.kind === "walk" && seen && this.isAt(seen, leg.to) && this.trip.legs[this.index + 1]?.kind === "ride") {
      this.advance();
      ({ leg } = this);
    }
    let missed = false;
    if (leg?.kind === "ride") {
      if (!this.aboard) missed = this.waitAt(leg, seen, nowMs);
      if (this.aboard) this.follow(leg, seen, nowMs);
      ({ leg } = this);
    } else if (leg?.kind === "walk") {
      const { ride } = this;
      missed = ride !== null && nowMs > ride.departMs + ASSUME_ABOARD_MS;
    }
    return this.status(nowMs, missed || this.rodePast);
  }

  private waitAt(ride: RideLeg, seen: TrackedLocation | null, nowMs: number): boolean {
    const mayHaveLeft = nowMs >= ride.departMs - EARLY_MS;
    if (!seen) {
      if (nowMs >= ride.departMs + ASSUME_ABOARD_MS) this.board();
      return false;
    }
    const snap = this.snap(ride, seen);
    if (mayHaveLeft && snap && snap.crossTrackMeters <= ON_LINE_M && snap.alongMeters >= ABOARD_M
      && ((seen.speedMps ?? 0) >= VEHICLE_MPS || snap.alongMeters >= 2 * ABOARD_M)) {
      this.board();
      return false;
    }
    return nowMs >= ride.departMs + (ride.live ? MISSED_MS : MISSED_UNSURE_MS);
  }

  private follow(ride: RideLeg, seen: TrackedLocation | null, nowMs: number): void {
    const last = ride.stops.length - 1;
    const snap = seen ? this.snap(ride, seen) : null;
    if (seen && snap && snap.crossTrackMeters <= ON_LINE_M) {
      // Never backwards: lines that double back would otherwise lose stops already behind.
      this.rideMeters = Math.max(this.rideMeters ?? 0, snap.alongMeters);
      while (this.stopsPassed < last && ride.stopMeters[this.stopsPassed]! - STOP_PASSED_M < this.rideMeters) this.stopsPassed++;
      const toStop = haversineMeters([seen.longitude, seen.latitude], ride.stops[last]!.point);
      if (this.stopsPassed === last && toStop <= OFF_NEAR_M && (seen.speedMps ?? 0) <= WALKING_MPS) this.advance();
      return;
    }
    if (seen && this.stopsPassed === last && this.rideMeters !== null) {
      const toStop = haversineMeters([seen.longitude, seen.latitude], ride.stops[last]!.point);
      if (toStop >= RODE_PAST_M && (seen.speedMps ?? 0) >= VEHICLE_MPS && nowMs > ride.arriveMs) {
        this.rodePast = true;
        return;
      }
      if ((seen.speedMps ?? 0) <= WALKING_MPS && toStop < RODE_PAST_M) this.advance();
      return;
    }
    if (seen) return;
    while (this.stopsPassed < last && ride.stops[this.stopsPassed]!.arriveMs <= nowMs) this.stopsPassed++;
    if (nowMs >= ride.arriveMs + ASSUME_OFF_MS) this.advance();
  }

  private status(nowMs: number, missed: boolean): TransitStatus {
    const { leg } = this;
    if (!leg) return { stage: "arrived", legIndex: this.index, stopsLeft: 0, getOff: "later", byClock: false, missed: false };
    if (leg.kind === "walk") return { stage: "walk", legIndex: this.index, stopsLeft: 0, getOff: "later", byClock: false, missed };
    const stopsLeft = leg.stops.length - this.stopsPassed;
    if (!this.aboard) return { stage: "wait", legIndex: this.index, stopsLeft, getOff: "later", byClock: false, missed };
    const end = leg.stopMeters[leg.stopMeters.length - 1]!;
    const isSeen = this.fix !== null && nowMs - this.fix.timestampMs <= FIX_FRESH_MS && this.rideMeters !== null;
    const isNear = isSeen ? end - this.rideMeters! <= GET_OFF_NOW_M : leg.arriveMs - nowMs <= GET_OFF_NOW_MS;
    const getOff = stopsLeft > 1 ? "later" : isNear ? "now" : "next";
    return { stage: "ride", legIndex: this.index, stopsLeft, getOff, byClock: !isSeen, missed };
  }

  private board(): void {
    this.aboard = true;
    this.stopsPassed = 0;
    this.rideMeters = null;
  }

  private advance(): void {
    this.index = Math.min(this.index + 1, this.trip.legs.length);
    this.aboard = false;
    this.stopsPassed = 0;
    this.rideMeters = null;
  }

  private isAt(fix: TrackedLocation, point: Point): boolean {
    return haversineMeters([fix.longitude, fix.latitude], point) <= AT_STOP_M;
  }

  private snap(ride: RideLeg, fix: TrackedLocation) {
    let cumulative = this.cumulative.get(ride);
    if (!cumulative) this.cumulative.set(ride, (cumulative = cumulativeMeters(ride.coordinates)));
    return snapToLine(ride.coordinates, cumulative, [fix.longitude, fix.latitude], this.rideMeters ?? 0);
  }
}
