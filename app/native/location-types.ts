export type CurrentLocation = {
  latitude: number;
  longitude: number;
  accuracyMeters: number | null;
  timestampMs: number;
};

/** A reverse-geocoded place; parts the geocoder doesn't know are empty. */
export type Place = {
  /** City or town. */
  locality: string;
  /** State, province or similar. */
  region: string;
  country: string;
};

export type TrackedLocation = {
  latitude: number;
  longitude: number;
  /**
   * Meters, or null when the fix doesn't report accuracy. A fix made without
   * GPS (from Wi-Fi or cell towers) can be hundreds of meters out.
   */
  accuracyMeters: number | null;
  /** Degrees clockwise from true north, or null (common when stationary). */
  bearingDeg: number | null;
  /** Meters per second, or null. */
  speedMps: number | null;
  /** When the fix was taken, by the phone's clock (comparable with Date.now()). */
  timestampMs: number;
};

/**
 * What the wearer is doing, which sets how hard GPS works. Kept in step with
 * FaceclawLocation.m; Android ignores it.
 */
export type TrackingActivity = "walk" | "bike" | "drive" | "ride";

/**
 * Why a stream failed: the phone's Settings forbid it, or anything else. Kept
 * in step with FaceclawLocation.m and FaceclawLocationTracker.kt.
 */
export type LocationErrorCode = "denied" | "failed";

export type LocationTrackerCallbacks = {
  onLocation: (location: TrackedLocation) => void;
  onError: (message: string, code?: LocationErrorCode) => void;
  /** The stream only starts once the phone app is opened (iOS, with While Using permission, behind the lock screen). */
  onWaitingForPhone?: () => void;
};
