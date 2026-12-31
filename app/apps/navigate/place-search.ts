import type { Place } from "./route-types";

/** Beyond this a place isn't nearby, unless there is nothing nearer. */
const NEAR_METERS = 150_000;
const MAX_RESULTS = 8;
/** Two results this close with one name are the same place. */
const SAME_PLACE_METERS = 60;

export type Category = { label: string; query: string };
/** What people look for on foot or on the road, by the words Apple Maps finds the most with. */
export const CATEGORIES: readonly Category[] = [
  { label: "Coffee", query: "coffee" },
  { label: "Food", query: "restaurant" },
  { label: "Groceries", query: "grocery store" },
  { label: "Pharmacy", query: "pharmacy" },
  { label: "Gas", query: "gas station" },
  { label: "Parking", query: "parking" },
  { label: "Transit", query: "transit station" },
  { label: "ATM", query: "atm" },
];

/**
 * What was found, without doubles. A name or an address can be meant however
 * far away it is, so the service's order stands; `nearestFirst` is for looking around.
 */
export function tidyResults(found: readonly Place[], nearestFirst = false): Place[] {
  const merged: Place[] = [];
  for (const place of found) {
    if (merged.some((other) => other.name === place.name && samePlace(other, place))) continue;
    merged.push(place);
  }
  if (!nearestFirst) return merged.slice(0, MAX_RESULTS);
  const distance = (place: Place): number => place.distanceMeters ?? Infinity;
  merged.sort((a, b) => distance(a) - distance(b));
  const near = merged.filter((place) => distance(place) <= NEAR_METERS);
  return (near.length ? near : merged).slice(0, MAX_RESULTS);
}

function samePlace(a: Place, b: Place): boolean {
  return Math.abs((a.distanceMeters ?? 0) - (b.distanceMeters ?? 0)) < SAME_PLACE_METERS;
}
