import { getStringSetting, setStringSetting } from "../../native/settings-store";

/** Where the speaker was in a script: the next word, of how many. */
export type Place = { position: number; words: number };

type StoredPlace = Place & { key: string };

/** Names files of this phone; settings/SettingsTransfer.kt (native/kotlin/shared) leaves the key out of transfers. */
const PLACES_KEY = "teleprompter.places";
const MAX_PLACES = 60;
/** A script whose length changed by more than this was rewritten, so its old place means nothing. */
const SAME_SCRIPT_CHANGE = 0.1;

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0;

/** Most recently saved first. */
function loadPlaces(): StoredPlace[] {
  try {
    const parsed: unknown = JSON.parse(getStringSetting(PLACES_KEY, "[]"));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((place) => typeof place?.key === "string" && isCount(place.position) && isCount(place.words));
  } catch {
    return [];
  }
}

export function placeOf(key: string): Place | null {
  return loadPlaces().find((place) => place.key === key) ?? null;
}

/** Where to go on in a script that has `words` words now; 0 when it was finished, never begun, or rewritten since. */
export function resumePosition(key: string, words: number): number {
  const place = placeOf(key);
  if (!place || Math.abs(place.words - words) > words * SAME_SCRIPT_CHANGE) return 0;
  return place.position < Math.min(place.words, words) ? place.position : 0;
}

export function savePlace(key: string, place: Place): void {
  const others = loadPlaces().filter((other) => other.key !== key);
  setStringSetting(PLACES_KEY, JSON.stringify([{ key, ...place }, ...others].slice(0, MAX_PLACES)));
}
