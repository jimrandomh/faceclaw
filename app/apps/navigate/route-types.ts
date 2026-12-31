/** What the Navigate app calls places, routes and turns, whichever service they came from. */

/** [longitude, latitude] */
export type Point = [number, number];

/** Ways to get somewhere that follow a road or path all the way. */
export type RoadMode = "walk" | "bike" | "drive";
export type TravelMode = RoadMode | "transit";
export const TRAVEL_MODES: readonly TravelMode[] = ["walk", "transit", "drive", "bike"];

export type Place = {
  name: string;
  /** Street and town, "" when unknown. */
  address: string;
  longitude: number;
  latitude: number;
  /** Straight-line meters from the wearer, or null. */
  distanceMeters: number | null;
};

export type Turn =
  | "straight" | "slight-left" | "left" | "sharp-left" | "slight-right" | "right" | "sharp-right"
  | "uturn" | "roundabout" | "stairs" | "arrive";

export type Maneuver = {
  /** How far along the route it happens. */
  atMeters: number;
  turn: Turn;
  /** What to look for: the street turned onto, or the exit and where it leads. "" when it has no name. */
  street: string;
  /** Roundabout exit, counted from where it is entered. */
  exit: number | null;
};

export type Route = {
  /** The road that tells this route from the others, e.g. "Pine St". */
  name: string;
  distanceMeters: number;
  durationSec: number;
  coordinates: Point[];
  /** In order; the last one is the arrival. */
  maneuvers: Maneuver[];
  tolls: boolean;
};
