/**
 * Navigate app worker: voice/tool-set destination, Mapbox routing, and
 * turn-by-turn guidance with a live map pane.
 *
 * The BLE frame budget shapes the layout (see notes/navigate-app-design.md):
 * the map bitmap (left pane) refreshes on a slow staleness policy, while the
 * guidance text (right pane) updates per GPS fix and ships as small deltas.
 */
import "@nativescript/core/globals";
import { finishWorkerShutdown } from "../../ui/shell/worker-lifecycle";
import { GrayImage } from "../../graphics/image";
import { flattenPlanesWithDraws, planesFingerprint, type Plane } from "../../graphics/plane";
import { prepareFrameDraws } from "../../graphics/glyph-wire";
import { getFont } from "../../graphics/bdffont";
import { getDefaultSmallFont } from "../../graphics/ui-fonts";
import * as frameTimings from "../../native/frame-timings";
import { getActiveDisplay } from "../../native/active-display";
import {
  drawRightValueMenuItem,
  drawSubmenuIndicator,
  drawToggleMenuItem,
  submenuItem,
  type MenuItem,
} from "../../ui/menu";
import { Menu, type MenuDrawArgs } from "../../ui/menu-core";
import { LIST_ROW_TEXT_INSET, listRowHeight } from "../../ui/metrics";
import { WindowMenu, WindowMenuLayer } from "../../ui/window-menu";
import type { LayerContext } from "../../ui/layers";
import { truncateText, wrapText } from "../../graphics/textwrap";
import { onSettingsStoreChanged } from "../../native/settings-store";
import { formatClockTime } from "../../ui/clock-format";
import { openUrlOnPhone } from "../../native/open-url";
import {
  navigateDestinationAddressDraftSetting,
  navigateDestinationNameDraftSetting,
  navigateRememberRecentSetting,
  navigateDisplayLayoutSetting,
  mapboxApiKeySetting,
  distanceUnitSetting,
  DISTANCE_UNIT_SETTING_KEY,
  TIME_FORMAT_SETTING_KEY,
  enumSettingMenuItem,
  type ConfigSettingString,
} from "../../ui/dashboard-settings";
import {
  addCustomDestination,
  clearRecentDestinations,
  findSavedDestinationByName,
  HOME_DESTINATION_ID,
  loadRecentDestinations,
  loadSavedDestinations,
  removeCustomDestination,
  rememberRecentDestination,
  removeRecentDestination,
  setDestinationAddress,
  updateCustomDestination,
  WORK_DESTINATION_ID,
  type RecentDestination,
  type SavedDestination,
} from "./destinations";
import type { WorkerAppMessage, WorkerAppReply } from "../../ui/shell/worker-window";
import { sameViewport, type Viewport } from "../../ui/viewport";
import type { ToolSpec, ToolResult } from "../../assistant/tool-registry";
import {
  GESTURE_CLICK,
  GESTURE_DOUBLE_CLICK,
  GESTURE_SCROLL,
  GESTURE_SHORT_THEN_LONG_PRESS,
  type InputEvent,
} from "../../ui/gestures";
import {
  addCompassListener,
  COMPASS_CHANGED,
  handleNavigationSensorEvent,
  LocationTracker,
  magneticDeclinationDegrees,
  setCompassEnabled,
  type CompassEvent,
  type TrackedLocation,
} from "./navigation-sensors";
import {
  fetchRoute,
  fetchStaticMapGray,
  geocodeForward,
  isMapboxConfigured,
  MAPBOX_TOKEN_SETTING_KEY,
  type GeocodeCandidate,
  type Route,
  type RouteProfile,
  type StaticMapCamera,
} from "../../native/mapbox";
import { calibrateHeading, normalizeHeading } from "../compass/calibration";
import { bearingDegrees, haversineMeters, RouteFollower, type RouteProgress } from "./route-follower";
import { drawManeuverGlyph } from "./maneuver-icons";

declare const global: any;

/**
 * Side of the square map pane beside the guidance panel, in a window with
 * the rows for it; a shorter window (every one on a RayNeo iO) gets a pane
 * as tall as itself (mapPaneSize).
 */
const MAP_SIZE = 260;
/** The guidance panel's region, right of the map pane, and how far in its content starts. */
const PANEL_GAP = 10;
const PANEL_INSET = 8;
/** Clear space between the footer hint line and what ends above it (the idle list, the map-mode map). */
const FOOTER_GAP = 8;
/** Map refetch policy knobs (design doc: never per-fix, only when stale). */
const BEARING_BUCKET_DEG = 15;
const MOVE_REFRESH_FRACTION = 0.15;
const IDLE_REFRESH_MS = 5_000;
const IDLE_REFRESH_MIN_MOVE_M = 10;
const MAP_RETRY_BACKOFF_MS = 5_000;
const REROUTE_MIN_INTERVAL_MS = 20_000;
/**
 * How long the tracker stays on waiting for a first fix. A GPS receiver
 * starting cold has to listen without interruption until it has the
 * satellites' orbits, which takes the better part of a minute under open sky;
 * giving up sooner and retrying starts that over, and never gets there.
 */
const FIRST_FIX_TIMEOUT_MS = 120_000;
/** Still without a fix after this long, the status line says what the wait is for. */
const SLOW_FIX_HINT_MS = 10_000;
/**
 * How long start_route waits for a first fix before answering that the phone
 * is still locating. The rest of the tool's timeoutMs is for the geocoding and
 * routing calls that follow a fix.
 */
const TOOL_FIX_WAIT_MS = 10_000;
/**
 * Guidance ignores fixes vaguer than this. One made without GPS, from cell
 * towers, can sit several hundred meters off the road: following it would
 * call the wearer off-route and reroute from the wrong place.
 */
const GUIDANCE_MAX_ACCURACY_M = 100;
/** What a start rejects with when it was overtaken by another, or by closing. */
const CANCELLED_MESSAGE = "Navigation cancelled.";
const LOCATION_INTERVAL_MS = 1_000;
/**
 * A fix older than this is not where the user is now. The tracker seeds each
 * start with the platform's cached fix, and after a previous trip that can be
 * the old destination: routing from it, or feeding it to the follower, ends a
 * fresh navigation with "Arrived" before a live fix ever comes in.
 */
const FIX_MAX_AGE_MS = 60_000;
/** Above this speed a GPS bearing is trustworthy for heading-up. */
const BEARING_MIN_SPEED_MPS = 2.5;
/** The head-direction chevron only redraws once the wearer has turned this far. */
const HEADING_STEP_DEG = 4;
/** Our claim on the shared glasses magnetometer (see setCompassEnabled). */
const COMPASS_OWNER = "navigate";

const largeFont = getFont("terminus32");
const mediumFont = getFont("terminus24");
const smallFont = getDefaultSmallFont();

type NavPhase = "idle" | "acquiring" | "routing" | "navigating" | "map" | "arrived";
type MapMode = "follow" | "overview";

type NavWindow = {
  windowId: string;
  surfaceId: string;
  title: string;
  viewportWidth: number;
  viewportHeight: number;
  /**
   * The viewport as the shell last sent it: besides the size above, what each
   * edge touches and the padding suggested there. The maps fill their panes
   * whatever the edges touch; text, the idle list and the footer hints keep
   * the padding.
   */
  viewport: Viewport;
  foreground: boolean;
  focused: boolean;
  menu: WindowMenu | null;
  lastSubmittedFingerprint: string;
};

const NAVIGATE_TOOLS: ToolSpec[] = [
  {
    name: "start_route",
    description:
      "Start turn-by-turn navigation to a destination. Give the destination as free text (a place name, business, or address); it is resolved near the user's current location. The name of one of the user's saved destinations (e.g. 'home', 'work') is used directly. Returns the resolved destination, distance, and estimated time. If the wrong place was picked, call again with a more specific query.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Destination to search for, e.g. 'Golden Gate Park' or '410 Townsend St'." },
        profile: {
          type: "string",
          enum: ["driving", "walking", "cycling"],
          description: "Travel mode (default driving).",
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
    availability: "open",
    // Under the 15 s host backstop; a first fix (TOOL_FIX_WAIT_MS) + two API calls can be slow.
    timeoutMs: 14_000,
  },
  {
    name: "stop_route",
    description: "Stop the current navigation session.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    availability: "open",
  },
  {
    name: "route_status",
    description:
      "Get the current navigation status: next maneuver, distance to it, remaining distance/time, and ETA.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    availability: "open",
  },
];

// Singleton window; navigation state outlives foreground/background flips.
let window: NavWindow | null = null;
let screenOn = true;

let phase: NavPhase = "idle";
let statusMessage = "";
let destinationName = "";
let destinationPlace = "";
let destination: { longitude: number; latitude: number } | null = null;
let profile: RouteProfile = "driving";
let follower: RouteFollower | null = null;
let progress: RouteProgress | null = null;
let lastFix: TrackedLocation | null = null;
let lastBearingDeg = 0;
let lastRerouteAtMs = 0;
let rerouteInFlight = false;
/** Bumped on every new route/mode so stale map fetches can be discarded. */
let routeGeneration = 0;
/** Invalidates GPS/geocoding/routing work when the route is replaced or closed. */
let navigationGeneration = 0;

/**
 * Where to go: free text to geocode (optionally shown under a saved
 * destination's label), or an already-resolved place (a recent destination).
 */
type NavTarget =
  | { kind: "query"; query: string; label?: string }
  | { kind: "place"; name: string; place: string; longitude: number; latitude: number };

/**
 * An entry on the idle page's list: the map, a destination, or (while no
 * Mapbox token is set) one of the setup actions offered in its place.
 */
type IdleEntry =
  | { kind: "saved"; destination: SavedDestination }
  | { kind: "recent"; destination: RecentDestination }
  | { kind: "action"; label: string; detail: string; run: () => void };

/** The idle page's list; created on first use (idleList) so module load stays free of paint dependencies. */
let idleMenu: Menu<IdleEntry> | null = null;

/**
 * In-progress destination edit: the phone text editor is open on `setting`
 * (a staging draft); click confirms with the typed value, double-click
 * cancels. `onDone` may start another edit (name, then address).
 */
type DestinationEdit = {
  setting: ConfigSettingString;
  title: string;
  onDone: (value: string) => void;
  /** Runs on double-click (cancel); edits of a live setting restore it here. */
  onCancel?: () => void;
};
let editing: DestinationEdit | null = null;

let mapMode: MapMode = "follow";
let zoomOffset = 0;
let mapImage: GrayImage | null = null;
let mapFetchedKey = "";
let mapInFlight = false;
let mapLastFetchAtMs = 0;
let mapLastFetchCenter: [number, number] | null = null;
let mapNextRetryAtMs = 0;
let mapLastError = "";
/** Bearing the current map image was rendered with (its "up"), for follow mode. */
let mapFetchedBearingDeg = 0;

// Glasses compass: the same firmware feed and wearer calibration as the
// Compass app, so the position chevron shows where the wearer is looking
// relative to the map rather than always pointing up the direction of travel.
let compassActive = false;
let unsubscribeCompass: (() => void) | null = null;
/** Wearer's true heading (degrees clockwise from north) as last drawn, or null before compass data arrives. */
let headHeadingDeg: number | null = null;

let tickTimer: ReturnType<typeof setInterval> | null = null;
/** A caller of waitForFix; settling one also clears its timers. */
type FixWaiter = { resolve: (fix: TrackedLocation) => void; reject: (error: Error) => void };
let firstFixWaiters: FixWaiter[] = [];

const tracker = new LocationTracker({
  onLocation: (fix) => handleFix(fix),
  onError: (message) => {
    statusMessage = message;
    if (phase === "acquiring") stopNavigation(message);
    render();
  },
});

function post(message: WorkerAppReply): void {
  global.postMessage(message);
}

// Destinations edited on the phone (the text editor) repaint the idle list /
// the edit screen live.
onSettingsStoreChanged((key) => {
  // The token key repaints too: the phone editor writes it live during
  // Edit token, and the idle page changes shape once one is set. So do the
  // distance unit and time format (Settings > Customization), for the
  // guidance panel.
  if (
    key.startsWith("navigate.") ||
    key === MAPBOX_TOKEN_SETTING_KEY ||
    key === DISTANCE_UNIT_SETTING_KEY ||
    key === TIME_FORMAT_SETTING_KEY
  ) render();
});

// The host queues messages until this arrives: posts to a worker whose bundle
// is still evaluating can be silently dropped (see WorkerAppHost). Top-level
// evaluation is synchronous, so the handler below is installed before any
// queued message can be delivered.
post({ type: "worker-ready" });

global.onmessage = (event: { data: WorkerAppMessage }) => {
  const message = event.data;
  switch (message.type) {
    case "check-idle":
      post({ type: "worker-idle" });
      break;
    case "shutdown":
      finishWorkerShutdown();
      break;
    case "navigation-sensors":
      handleNavigationSensorEvent(message.event);
      break;
    case "open-window":
      window = {
        windowId: message.windowId,
        surfaceId: message.surfaceId,
        title: message.title,
        viewportWidth: message.viewport.width,
        viewportHeight: message.viewport.height,
        viewport: message.viewport,
        foreground: false,
        focused: false,
        menu: null,
        lastSubmittedFingerprint: "",
      };
      post({ type: "set-tools", windowId: message.windowId, tools: NAVIGATE_TOOLS });
      break;
    case "resize-window": {
      if (!window || window.windowId !== message.windowId) break;
      // The layout follows the padding as well as the size, so a change to
      // what the edges touch alone is laid out and painted again too.
      if (sameViewport(window.viewport, message.viewport)) break;
      const mapSize = mapDimensions();
      window.viewportWidth = message.viewport.width;
      window.viewportHeight = message.viewport.height;
      window.viewport = message.viewport;
      window.menu?.resize(message.viewport);
      window.lastSubmittedFingerprint = "";
      // The map is fetched at the size it is shown at: only a change to that
      // needs a new one.
      const resized = mapDimensions();
      if (resized.width !== mapSize.width || resized.height !== mapSize.height) {
        resetMapState();
        maybeRefreshMap();
      }
      render();
      break;
    }
    case "close-window":
      if (editing) {
        // Window closed mid-edit: shut the phone editor down.
        editing = null;
        post({ type: "end-text-setting-edit" });
      }
      stopNavigation("");
      window = null;
      reconcileCompass();
      break;
    case "input":
      if (!window || window.windowId !== message.windowId) {
        frameTimings.finishFrame(message.frameId, "discarded: unknown navigate window");
        break;
      }
      window.focused = message.focused;
      // Marks the main-thread -> worker hop, which is otherwise an
      // unexplained gap inside the shell's handle-input span.
      frameTimings.logFrame(message.frameId, `input received in ${message.windowId} worker`);
      handleInput(window, message.event as InputEvent, message.frameId);
      break;
    case "key":
      // Only windows opened with acceptsKeys are sent keys.
      break;
    case "text-input":
      if (editing) {
        // Voice input as an alternative to the phone keyboard.
        editing.setting.set(message.text.trim());
        render();
      } else if (message.text.trim()) {
        // Voice input / typed text sets a destination directly.
        void startNavigation(message.text.trim(), profile).catch(() => {});
      }
      break;
    case "render":
      if (!window) break;
      window.focused = message.focused;
      render();
      break;
    case "foreground":
      if (!window) break;
      window.foreground = message.foreground;
      window.focused = message.focused;
      reconcileCompass();
      if (window.foreground) {
        maybeRefreshMap();
        render();
      }
      break;
    case "screen":
      screenOn = message.on;
      reconcileCompass();
      if (screenOn && window?.foreground) {
        maybeRefreshMap();
        render();
      }
      break;
    case "tool-call": {
      const callId = message.callId;
      Promise.resolve(handleNavigateTool(message.name, message.args))
        .then((result) => post({ type: "tool-result", callId, result }))
        .catch((error) =>
          post({
            type: "tool-result",
            callId,
            result: { ok: false, error: String((error as Error)?.message ?? error) },
          }),
        );
      break;
    }
    case "input-focus":
      break;
  }
};

// ---------------------------------------------------------------------------
// Navigation state machine

/**
 * Navigate to free text: a saved destination's name ("home") routes to its
 * address under that label; anything else is geocoded as typed.
 */
function startNavigation(query: string, requestedProfile: RouteProfile): Promise<string> {
  const saved = findSavedDestinationByName(query);
  return startNavigationTo(
    saved ? { kind: "query", query: saved.address, label: saved.name } : { kind: "query", query },
    requestedProfile,
  );
}

async function startMap(): Promise<void> {
  if (!isMapboxConfigured()) return;
  stopNavigation("");
  const generation = navigationGeneration;
  phase = "acquiring";
  mapMode = "follow";
  zoomOffset = 0;
  statusMessage = "Locating you for the map...";
  render();
  try {
    ensureTracking();
    await waitForFix();
    if (generation !== navigationGeneration) return;
    phase = "map";
    statusMessage = "";
    ensureTickTimer();
    maybeRefreshMap();
    render();
  } catch (error) {
    if (generation !== navigationGeneration) return;
    stopNavigation(String((error as Error)?.message ?? error));
    render();
  }
}

async function startNavigationTo(target: NavTarget, requestedProfile: RouteProfile): Promise<string> {
  const query = target.kind === "query" ? target.query : target.name;
  if (!isMapboxConfigured()) {
    statusMessage = "Navigation needs a Mapbox token. This is free (up to a usage limit); open Mapbox in a browser on your phone or pick Edit token below.";
    phase = "idle";
    render();
    throw new Error(statusMessage);
  }
  const generation = ++navigationGeneration;
  const checkCurrent = () => { if (generation !== navigationGeneration) throw new Error(CANCELLED_MESSAGE); };
  const hadActiveRoute = phase === "navigating" && follower !== null;
  const hadActiveMap = phase === "map";
  const previous = {
    destination,
    destinationName,
    destinationPlace,
    profile,
  };
  try {
    profile = requestedProfile;
    phase = "acquiring";
    statusMessage = `Locating you for "${query}"...`;
    render();
    ensureTracking();
    const fix = await waitForFix();
    checkCurrent();

    phase = "routing";
    let picked: GeocodeCandidate;
    let candidates: GeocodeCandidate[] = [];
    if (target.kind === "place") {
      picked = {
        name: target.name,
        placeFormatted: target.place,
        longitude: target.longitude,
        latitude: target.latitude,
        distanceMeters: null,
      };
    } else {
      statusMessage = `Finding ${query}...`;
      render();
      candidates = await geocodeForward(query, fix, 5);
      checkCurrent();
      if (!candidates.length) {
        throw new Error(`No places found matching "${query}".`);
      }
      picked = candidates[0]!;
    }
    destination = { longitude: picked.longitude, latitude: picked.latitude };
    destinationName = target.kind === "query" && target.label ? target.label : picked.name;
    destinationPlace = picked.placeFormatted;

    statusMessage = `Routing to ${destinationName}...`;
    render();
    const route = await fetchRoute(fix, destination, profile);
    checkCurrent();
    adoptRoute(route);
    // Saved destinations already have a row of their own on the idle page;
    // everything else (voice, assistant, a re-picked recent) goes on the
    // recent list, most recent first.
    if (!(target.kind === "query" && target.label)) {
      rememberRecentDestination({
        name: picked.name,
        place: picked.placeFormatted,
        longitude: picked.longitude,
        latitude: picked.latitude,
      });
    }
    if (window) post({ type: "focus-window", windowId: window.windowId });
    return startSummary(picked, candidates, route);
  } catch (error) {
    if (generation !== navigationGeneration) throw error;
    const message = String((error as Error)?.message ?? error);
    statusMessage = message;
    // A failed new destination shouldn't close the existing map or guidance.
    // Restore the destination too: geocoding may have overwritten it.
    if (hadActiveRoute || hadActiveMap) {
      phase = hadActiveRoute ? "navigating" : "map";
      destination = previous.destination;
      destinationName = previous.destinationName;
      destinationPlace = previous.destinationPlace;
      profile = previous.profile;
    } else {
      phase = "idle";
    }
    stopTrackingIfIdle();
    render();
    throw error;
  }
}

function adoptRoute(route: Route): void {
  follower = new RouteFollower(route);
  progress = null;
  phase = "navigating";
  mapMode = "follow";
  zoomOffset = 0;
  statusMessage = "";
  resetMapState();
  ensureTracking();
  ensureTickTimer();
  if (lastFix) handleFix(lastFix);
  maybeRefreshMap();
  render();
}

function stopNavigation(finalStatus: string): void {
  ++navigationGeneration;
  phase = "idle";
  statusMessage = finalStatus;
  follower = null;
  progress = null;
  destination = null;
  destinationName = "";
  destinationPlace = "";
  resetMapState();
  stopTrackingIfIdle();
  ensureTickTimer();
}

function isFreshFix(fix: TrackedLocation): boolean {
  return Date.now() - fix.timestampMs < FIX_MAX_AGE_MS;
}

function handleFix(fix: TrackedLocation): void {
  if (!lastFix || fix.timestampMs >= lastFix.timestampMs) lastFix = fix;
  // A stale fix (a cached seed from a previous outing) may position the map
  // until something better arrives, but it must not stand in for the user's
  // current location: it neither starts a route nor advances guidance.
  if (!isFreshFix(fix)) return;
  if (fix.bearingDeg !== null && (fix.speedMps ?? 0) >= BEARING_MIN_SPEED_MPS) {
    lastBearingDeg = fix.bearingDeg;
  }
  for (const waiter of firstFixWaiters.splice(0)) waiter.resolve(fix);

  if (phase === "map") {
    statusMessage = "";
    maybeRefreshMap();
    render();
    return;
  }
  if (phase !== "navigating" || !follower) return;
  if (fix.accuracyMeters !== null && fix.accuracyMeters > GUIDANCE_MAX_ACCURACY_M) return;
  progress = follower.update(fix.longitude, fix.latitude);

  if (progress.arrived) {
    phase = "arrived";
    statusMessage = "";
    stopTrackingIfIdle();
    ensureTickTimer();
    render();
    return;
  }
  if (progress.offRoute) {
    void maybeReroute(fix);
  }
  maybeRefreshMap();
  render();
}

async function maybeReroute(fix: TrackedLocation): Promise<void> {
  if (rerouteInFlight || !destination) return;
  if (Date.now() - lastRerouteAtMs < REROUTE_MIN_INTERVAL_MS) return;
  const generation = navigationGeneration;
  rerouteInFlight = true;
  lastRerouteAtMs = Date.now();
  statusMessage = "Rerouting...";
  render();
  try {
    const route = await fetchRoute(fix, destination, profile);
    if (generation === navigationGeneration && phase === "navigating") adoptRoute(route);
  } catch (error) {
    if (generation !== navigationGeneration) return;
    statusMessage = `Reroute failed: ${String((error as Error)?.message ?? error)}`;
    render();
  } finally {
    rerouteInFlight = false;
  }
}

function ensureTracking(): void {
  if (!tracker.isRunning()) tracker.start(LOCATION_INTERVAL_MS);
}

function stopTrackingIfIdle(): void {
  if (phase === "idle" || phase === "arrived") {
    tracker.stop();
    for (const waiter of firstFixWaiters.splice(0)) waiter.reject(new Error(CANCELLED_MESSAGE));
  }
}

/**
 * The phone's current position: the last fix if it is still fresh, otherwise
 * the next one. The tracker must already be running (ensureTracking), and
 * stays on for the whole wait.
 */
function waitForFix(): Promise<TrackedLocation> {
  if (lastFix && isFreshFix(lastFix)) {
    return Promise.resolve(lastFix);
  }
  return new Promise<TrackedLocation>((resolve, reject) => {
    const generation = navigationGeneration;
    const hintTimer = setTimeout(() => {
      if (generation !== navigationGeneration || phase !== "acquiring") return;
      statusMessage = "Still locating you. GPS can take a minute, and needs a view of the sky.";
      render();
    }, SLOW_FIX_HINT_MS);
    const timeoutTimer = setTimeout(() => {
      waiter.reject(new Error("Couldn't find your location. Try again somewhere with a view of the sky."));
    }, FIRST_FIX_TIMEOUT_MS);
    const settle = () => {
      clearTimeout(hintTimer);
      clearTimeout(timeoutTimer);
      firstFixWaiters = firstFixWaiters.filter((entry) => entry !== waiter);
    };
    const waiter: FixWaiter = {
      resolve: (fix) => {
        settle();
        resolve(fix);
      },
      reject: (error) => {
        settle();
        reject(error);
      },
    };
    firstFixWaiters.push(waiter);
  });
}

// ---------------------------------------------------------------------------
// Head heading (glasses compass)

/** Hold the magnetometer only while its reading is actually on screen. */
function reconcileCompass(): void {
  const wanted =
    window !== null && window.foreground && screenOn && (phase === "navigating" || phase === "map") && mapMode === "follow";
  if (wanted === compassActive) return;
  compassActive = wanted;
  if (wanted) {
    unsubscribeCompass = addCompassListener(handleCompassEvent);
    setCompassEnabled(true, COMPASS_OWNER);
  } else {
    setCompassEnabled(false, COMPASS_OWNER);
    unsubscribeCompass?.();
    unsubscribeCompass = null;
    headHeadingDeg = null;
  }
}

function handleCompassEvent(event: CompassEvent): void {
  if (!compassActive || event.command !== COMPASS_CHANGED || event.headingDegrees < 0) return;
  // Wearer-fit offset from the Compass app's calibration, then declination
  // from our own GPS fix: the map is always true-north referenced.
  const magnetic = calibrateHeading(event.headingDegrees);
  const correction = currentDeclination();
  if (correction === null) return; // Keep the travel-direction arrow until true north is known.
  const heading = normalizeHeading(magnetic + correction);
  if (headHeadingDeg !== null && angularDistance(heading, headHeadingDeg) < HEADING_STEP_DEG) return;
  headHeadingDeg = heading;
  render();
}

/** Declination at the last fix; it only varies over tens of kilometres, so cache per coarse position. */
function currentDeclination(): number | null {
  return lastFix ? magneticDeclinationDegrees(lastFix.latitude, lastFix.longitude) : null;
}

function angularDistance(a: number, b: number): number {
  const delta = Math.abs(normalizeHeading(a) - normalizeHeading(b));
  return Math.min(delta, 360 - delta);
}

function ensureTickTimer(): void {
  const shouldRun = phase === "navigating" || phase === "map";
  if (shouldRun && tickTimer === null) {
    tickTimer = setInterval(() => {
      maybeRefreshMap();
      render(); // ETA/minute updates; fingerprint dedup keeps the wire quiet.
    }, 2_000);
  } else if (!shouldRun && tickTimer !== null) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
}

// ---------------------------------------------------------------------------
// Map pane

function resetMapState(): void {
  routeGeneration++;
  mapImage = null;
  mapFetchedKey = "";
  mapInFlight = false;
  mapLastFetchAtMs = 0;
  mapLastFetchCenter = null;
  mapNextRetryAtMs = 0;
  mapLastError = "";
}

function currentPosition(): [number, number] | null {
  if (progress) return progress.snapped;
  if (lastFix) return [lastFix.longitude, lastFix.latitude];
  return null;
}

function currentBearing(): number {
  if (lastFix && lastFix.bearingDeg !== null && (lastFix.speedMps ?? 0) >= BEARING_MIN_SPEED_MPS) {
    return lastFix.bearingDeg;
  }
  if (lastBearingDeg) return lastBearingDeg;
  // Fall back to the direction the route heads from here.
  if (follower && progress) {
    const slice = follower.routeSliceAround(progress.alongMeters, 0, 120);
    if (slice.length >= 2) return bearingDegrees(slice[0]!, slice[slice.length - 1]!);
  }
  return 0;
}

function currentZoom(): number {
  let zoom: number;
  if (phase === "map" || profile === "walking") {
    zoom = 16.5;
  } else if (progress && progress.metersToNextManeuver < 250) {
    zoom = 16.5;
  } else if (progress && progress.metersToNextManeuver < 1000) {
    zoom = 15.5;
  } else {
    zoom = 14.5;
  }
  return Math.max(11, Math.min(18, zoom + zoomOffset));
}

function metersPerPixel(zoom: number, latitude: number): number {
  return (156543.03392 * Math.cos((latitude * Math.PI) / 180)) / Math.pow(2, zoom);
}

function desiredMapView(): { camera: StaticMapCamera; key: string; path: Array<[number, number]> } | null {
  if (mapMode === "overview" && follower) {
    return {
      camera: { kind: "auto" },
      key: `auto|${routeGeneration}`,
      path: simplifyPath(follower.route.coordinates, 100),
    };
  }
  const position = currentPosition();
  if (!position) return null;
  const zoom = currentZoom();
  const bearing = phase === "map" ? 0 : Math.round(currentBearing() / BEARING_BUCKET_DEG) * BEARING_BUCKET_DEG;
  const path =
    follower && progress
      ? simplifyPath(follower.routeSliceAround(progress.alongMeters, 250, 3000), 80)
      : [];
  return {
    camera: { kind: "center", longitude: position[0], latitude: position[1], zoom, bearingDeg: bearing },
    key: `c|${zoom.toFixed(2)}|${bearing}|${routeGeneration}`,
    path,
  };
}

/**
 * Refetch the map only when meaningfully stale: camera key changed (zoom /
 * bearing bucket / mode / route), moved a good fraction of the viewport, or
 * a few seconds passed while moving. Single-flight with failure backoff.
 */
function maybeRefreshMap(): void {
  if (phase !== "navigating" && phase !== "map") return;
  if (!window || !window.foreground || !screenOn) return;
  if (mapInFlight || Date.now() < mapNextRetryAtMs) return;
  if (!isMapboxConfigured()) return;
  const view = desiredMapView();
  if (!view) return;

  let stale = mapImage === null || view.key !== mapFetchedKey;
  if (!stale && view.camera.kind === "center" && mapLastFetchCenter) {
    const moved = haversineMeters(mapLastFetchCenter, [view.camera.longitude, view.camera.latitude]);
    const size = mapDimensions();
    const viewportMeters = Math.min(size.width, size.height) * metersPerPixel(view.camera.zoom, view.camera.latitude);
    if (moved > viewportMeters * MOVE_REFRESH_FRACTION) stale = true;
    else if (Date.now() - mapLastFetchAtMs > IDLE_REFRESH_MS && moved > IDLE_REFRESH_MIN_MOVE_M) stale = true;
  }
  if (!stale) return;

  mapInFlight = true;
  const generation = routeGeneration;
  fetchStaticMapGray({
    camera: view.camera,
    ...mapDimensions(),
    routePath: view.path.length >= 2 ? view.path : undefined,
  })
    .then((image) => {
      if (generation !== routeGeneration) return; // Route/mode changed mid-fetch.
      mapInFlight = false;
      levelMap(image);
      mapImage = image;
      mapFetchedKey = view.key;
      mapFetchedBearingDeg = view.camera.kind === "center" ? view.camera.bearingDeg : 0;
      mapLastFetchAtMs = Date.now();
      mapLastFetchCenter = view.camera.kind === "center" ? [view.camera.longitude, view.camera.latitude] : null;
      mapLastError = "";
      render();
    })
    .catch((error) => {
      if (generation !== routeGeneration) return;
      mapInFlight = false;
      mapNextRetryAtMs = Date.now() + MAP_RETRY_BACKOFF_MS;
      mapLastError = String((error as Error)?.message ?? error);
      render();
    });
}

/** Side of the square map pane beside the guidance panel: MAP_SIZE, or the window's height where that is less. */
function mapPaneSize(): number {
  return window ? Math.max(1, Math.min(MAP_SIZE, window.viewportHeight)) : MAP_SIZE;
}

/**
 * The map's size: the pane beside the guidance panel, or in map mode the
 * whole window down to the footer hint.
 */
function mapDimensions(): { width: number; height: number } {
  if (phase === "map" && window) {
    return { width: window.viewportWidth, height: Math.max(1, footerY(window.viewport) - FOOTER_GAP) };
  }
  const size = mapPaneSize();
  return { width: size, height: size };
}

/** Keep every Nth point (ends always included) to bound the overlay URL size. */
function simplifyPath(path: Array<[number, number]>, maxPoints: number): Array<[number, number]> {
  if (path.length <= maxPoints) return path;
  const step = (path.length - 1) / (maxPoints - 1);
  const out: Array<[number, number]> = [];
  for (let i = 0; i < maxPoints; i++) {
    out.push(path[Math.round(i * step)]!);
  }
  return out;
}

/**
 * Level the render for the lens. The dominant tone is the land fill: black
 * when the style override took, dark gray otherwise. Either way it becomes
 * the black point, and everything above it is stretched so roads survive
 * 4bpp quantization.
 */
function levelMap(image: GrayImage): void {
  const histogram = new Uint32Array(256);
  for (let i = 0; i < image.pixels.length; i++) histogram[image.pixels[i]!]++;
  let black = 0;
  for (let value = 1; value < 256; value++) {
    if (histogram[value]! > histogram[black]!) black = value;
  }
  // A bright dominant tone isn't a floor (a large plaza, a fetch that came
  // back mostly label); flattening it would eat the roads.
  if (black > 64) black = 0;
  for (let i = 0; i < image.pixels.length; i++) {
    const value = image.pixels[i]!;
    image.pixels[i] = value <= black ? 0 : Math.min(255, Math.round((value - black) * 1.7));
  }
}

// ---------------------------------------------------------------------------
// Tools

async function handleNavigateTool(name: string, args: any): Promise<ToolResult> {
  switch (name) {
    case "start_route": {
      const query = String(args?.query ?? "").trim();
      if (!query) return { ok: false, error: "start_route requires a destination query" };
      const requested = String(args?.profile ?? "driving");
      const routeProfile: RouteProfile =
        requested === "walking" || requested === "cycling" ? requested : "driving";
      return startRouteForTool(query, routeProfile);
    }
    case "stop_route":
      if (phase === "idle") return { ok: true, content: "Navigation was not active." };
      stopNavigation("Navigation stopped.");
      render();
      return { ok: true, content: "Navigation stopped." };
    case "route_status":
      return { ok: true, content: describeRouteStatus() };
    default:
      return { ok: false, error: `Unknown navigate tool: ${name}` };
  }
}

/**
 * start_route's answer. Locating the phone can outlast the tool's time budget
 * (see FIRST_FIX_TIMEOUT_MS) and carries on regardless, so past
 * TOOL_FIX_WAIT_MS the answer says that, rather than the call timing out as
 * though navigation had failed.
 */
async function startRouteForTool(query: string, routeProfile: RouteProfile): Promise<ToolResult> {
  const starting = startNavigation(query, routeProfile);
  const generation = navigationGeneration;
  let waitTimer: ReturnType<typeof setTimeout> | null = null;
  const waitedLongEnough = new Promise<null>((resolve) => {
    waitTimer = setTimeout(() => resolve(null), TOOL_FIX_WAIT_MS);
  });
  try {
    const summary = await Promise.race([starting, waitedLongEnough]);
    if (summary !== null) return { ok: true, content: summary };
    if (generation === navigationGeneration && phase === "acquiring") {
      starting.catch(() => {});
      return {
        ok: true,
        content:
          `The phone is still finding its location, which can take a minute. ` +
          `Navigation to "${query}" will start on the glasses by itself once it has a fix.`,
      };
    }
    return { ok: true, content: await starting };
  } catch (error) {
    return { ok: false, error: String((error as Error)?.message ?? error) };
  } finally {
    if (waitTimer !== null) clearTimeout(waitTimer);
  }
}

function startSummary(picked: GeocodeCandidate, candidates: GeocodeCandidate[], route: Route): string {
  const parts = [
    `Navigating to ${picked.name}${picked.placeFormatted ? ` (${picked.placeFormatted})` : ""}: ` +
      `${formatDistance(route.distanceMeters)}, about ${formatDurationLong(route.durationSec)}, ` +
      `arriving ${formatClock(Date.now() + route.durationSec * 1000)}.`,
  ];
  const alternates = candidates.slice(1, 3);
  if (alternates.length) {
    parts.push(
      `Other matches: ${alternates
        .map((c) => `${c.name}${c.placeFormatted ? ` (${c.placeFormatted})` : ""}`)
        .join("; ")}. Call start_route with a more specific query to pick one of these instead.`,
    );
  }
  return parts.join(" ");
}

function describeRouteStatus(): string {
  if (phase === "map") return "Showing the map around your current location. No destination set.";
  if (phase === "arrived") return `Arrived at ${destinationName}.`;
  if (phase !== "navigating" || !follower) return "Navigation is not active.";
  if (!progress) return `Navigating to ${destinationName}; waiting for a GPS fix.`;
  const step = follower.route.steps[progress.nextStepIndex]!;
  return (
    `Next: ${step.instruction || step.maneuverType} in ${formatDistance(progress.metersToNextManeuver)}. ` +
    `${formatDistance(progress.remainingMeters)} and ${formatDurationLong(progress.remainingSec)} remaining; ` +
    `ETA ${formatClock(Date.now() + progress.remainingSec * 1000)}.`
  );
}

// ---------------------------------------------------------------------------
// Input

/**
 * The window's context menu: Stop navigation while a route is up, then the
 * display and saved-destination settings (Home, Work, custom named places), and the
 * recent-destinations preference.
 */
function windowMenuItems(): MenuItem[] {
  const items: MenuItem[] = [];
  if (phase !== "idle") {
    items.push({
      label: phase === "map" ? "Close map" : "Stop navigation",
      onSelect: (ctx) => {
        ctx.stack.pop();
        stopNavigation(phase === "map" ? "" : "Navigation stopped.");
        render();
      },
    });
  }
  items.push(enumSettingMenuItem(navigateDisplayLayoutSetting));
  items.push(submenuItem("Saved destinations", (ctx) => {
    ctx.stack.push(new WindowMenuLayer("Saved destinations", savedDestinationMenuItems()));
  }));
  items.push({
    label: navigateRememberRecentSetting.label,
    onSelect: () => {
      const enabled = navigateRememberRecentSetting.toggle();
      if (!enabled) clearRecentDestinations();
      syncIdleList();
    },
    render: ({ image, x, y, width, selected }) => {
      drawToggleMenuItem(
        image,
        smallFont,
        x,
        y,
        width,
        navigateRememberRecentSetting.label,
        navigateRememberRecentSetting.get(),
        selected,
        `setting:${navigateRememberRecentSetting.id}`,
      );
    },
  });
  const selectedEntry = phase === "idle" ? syncIdleList().selectedItem : null;
  if (selectedEntry?.kind === "recent") {
    const recent = selectedEntry.destination;
    items.push({
      label: `Forget ${truncateText(smallFont, recent.name, 160)}`,
      onSelect: (ctx) => {
        ctx.stack.pop();
        removeRecentDestination(recent);
        syncIdleList();
      },
    });
  }
  if (loadRecentDestinations().length) {
    items.push({
      label: "Clear recent destinations",
      onSelect: (ctx) => {
        ctx.stack.pop();
        clearRecentDestinations();
        syncIdleList();
      },
    });
  }
  return items;
}

/** Home, Work, each custom destination (its own action submenu), and Add. */
function savedDestinationMenuItems(): MenuItem[] {
  const items: MenuItem[] = [];
  const saved = loadSavedDestinations();
  const home = saved.find((d) => d.id === HOME_DESTINATION_ID);
  const work = saved.find((d) => d.id === WORK_DESTINATION_ID);
  items.push(addressMenuItem("Home", HOME_DESTINATION_ID, home?.address ?? ""));
  items.push(addressMenuItem("Work", WORK_DESTINATION_ID, work?.address ?? ""));
  for (const dest of saved) {
    if (dest.builtin) continue;
    items.push({
      label: dest.name,
      onSelect: (ctx) => {
        ctx.stack.push(new WindowMenuLayer(dest.name, customDestinationMenuItems(dest)));
      },
      render: ({ image, x, y, width, height }) => {
        drawAddressRow(image, x, y, width, dest.name, dest.address, true);
        drawSubmenuIndicator(image, smallFont, x - 10, y, width + 20, height, 150);
      },
    });
  }
  items.push({
    label: "Add destination...",
    onSelect: (ctx) => {
      closeMenusAnd(ctx, () => beginAddDestination());
    },
  });
  return items;
}

/** A Home/Work row: shows the address, opens the address editor. */
function addressMenuItem(label: string, id: string, address: string): MenuItem {
  return {
    label,
    onSelect: (ctx) => {
      closeMenusAnd(ctx, () => beginAddressEdit(id, label, address));
    },
    render: ({ image, x, y, width }) => {
      drawAddressRow(image, x, y, width, label, address, false);
    },
  };
}

function customDestinationMenuItems(dest: SavedDestination): MenuItem[] {
  return [
    {
      label: "Navigate there",
      disabled: !dest.address,
      onSelect: (ctx) => {
        closeMenusAnd(ctx, () => {
          void startNavigationTo({ kind: "query", query: dest.address, label: dest.name }, profile).catch(
            () => {},
          );
        });
      },
    },
    {
      label: "Set address",
      onSelect: (ctx) => {
        closeMenusAnd(ctx, () => beginAddressEdit(dest.id, dest.name, dest.address));
      },
    },
    {
      label: "Rename",
      onSelect: (ctx) => {
        closeMenusAnd(ctx, () => {
          navigateDestinationNameDraftSetting.set(dest.name);
          beginEdit(navigateDestinationNameDraftSetting, `Rename ${dest.name}`, (name) => {
            if (name) updateCustomDestination(dest.id, { name });
          });
        });
      },
    },
    {
      label: "Remove",
      onSelect: (ctx) => {
        closeMenusAnd(ctx, () => {
          removeCustomDestination(dest.id);
          syncIdleList();
        });
      },
    },
  ];
}

function drawAddressRow(
  image: GrayImage,
  x: number,
  y: number,
  width: number,
  label: string,
  address: string,
  hasSubmenu: boolean,
): void {
  const valueWidth = Math.max(40, width - smallFont.measureText(label) - (hasSubmenu ? 28 : 12));
  const value = truncateText(smallFont, address || "(not set)", valueWidth);
  drawRightValueMenuItem(image, smallFont, x, y, width - (hasSubmenu ? 16 : 0), label, value);
}

/** Close the whole menu stack, then run an action that takes over the window. */
function closeMenusAnd(ctx: LayerContext, action: () => void): void {
  ctx.stack.clearToBase();
  action();
}

// ---------------------------------------------------------------------------
// Destination editing (phone text editor + voice input)

/**
 * Open the phone text editor on a staging setting. The editor writes the
 * draft live (repainted via the settings listener); click here confirms.
 */
function beginEdit(
  setting: ConfigSettingString,
  title: string,
  onDone: (value: string) => void,
  onCancel?: () => void,
): void {
  editing = { setting, title, onDone, onCancel };
  post({ type: "start-text-setting-edit", settingId: setting.id });
  render();
}

function finishEdit(confirmed: boolean): void {
  const current = editing;
  editing = null;
  post({ type: "end-text-setting-edit" });
  if (current && confirmed) current.onDone(current.setting.get());
  else if (current) current.onCancel?.();
  // onDone may have started the next step; only fully leave when it didn't.
  if (!editing) {
    navigateDestinationNameDraftSetting.set("");
    navigateDestinationAddressDraftSetting.set("");
    syncIdleList();
    render();
  }
}

function beginAddressEdit(id: string, name: string, current: string): void {
  navigateDestinationAddressDraftSetting.set(current);
  beginEdit(navigateDestinationAddressDraftSetting, `${name} address`, (address) => {
    if (address) setDestinationAddress(id, address);
  });
}

/** Two-step add: a name, then its address. An empty answer cancels. */
function beginAddDestination(): void {
  navigateDestinationNameDraftSetting.set("");
  beginEdit(navigateDestinationNameDraftSetting, "New destination name", (name) => {
    if (!name) return;
    navigateDestinationAddressDraftSetting.set("");
    beginEdit(navigateDestinationAddressDraftSetting, `${name} address`, (address) => {
      if (address) addCustomDestination(name, address);
    });
  });
}

/**
 * Edit the Mapbox token in place: the phone editor writes the real setting
 * live, so cancelling puts back whatever was there before.
 */
function beginTokenEdit(): void {
  const previous = mapboxApiKeySetting.get();
  beginEdit(
    mapboxApiKeySetting,
    mapboxApiKeySetting.glassesEditTitle,
    () => {
      statusMessage = "";
    },
    () => mapboxApiKeySetting.set(previous),
  );
}

// ---------------------------------------------------------------------------
// Idle page destination list

/** Where a user gets a token: Mapbox's access-tokens page (sign-up/login first when needed). */
const MAPBOX_TOKENS_URL = "https://account.mapbox.com/access-tokens/";

/** Offered in place of the destination list until a Mapbox token is set. */
function tokenSetupEntries(): IdleEntry[] {
  return [
    {
      kind: "action",
      label: "Open mapbox.com",
      detail: "Get a free token in the phone browser",
      run: () => {
        statusMessage = openUrlOnPhone(MAPBOX_TOKENS_URL)
          ? "Opening mapbox.com on your phone. Copy your public token (pk...) and pick Edit token."
          : "Could not open a browser on the phone. Visit account.mapbox.com/access-tokens to get a token.";
      },
    },
    {
      kind: "action",
      label: "Edit token",
      detail: "Type or paste it in the phone app",
      run: () => beginTokenEdit(),
    },
  ];
}

function idleEntries(): IdleEntry[] {
  if (!isMapboxConfigured()) return tokenSetupEntries();
  const entries: IdleEntry[] = [{
    kind: "action",
    label: "Map around me",
    detail: "Follow my location",
    run: () => { void startMap(); },
  }];
  entries.push(...loadSavedDestinations()
    .filter((dest) => dest.address)
    .map((dest): IdleEntry => ({ kind: "saved", destination: dest })));
  for (const dest of loadRecentDestinations()) {
    entries.push({ kind: "recent", destination: dest });
  }
  return entries;
}

/** Pixels between consecutive idle rows' selection boxes. */
const IDLE_ROW_GAP = 2;
/** The idle list's scrollbar, and the gap its rows leave before it. */
const IDLE_SCROLLBAR_WIDTH = 3;
const IDLE_SCROLLBAR_GAP = 4;

function idleList(): Menu<IdleEntry> {
  idleMenu ??= new Menu<IdleEntry>({
    wrap: false,
    rowGap: IDLE_ROW_GAP,
    highlight: { radius: 6 },
    getHeight: () => listRowHeight(smallFont),
    draw: drawIdleRow,
  });
  return idleMenu;
}

/** Refresh the idle list from idleEntries(); the selection keeps its index, clamped into range. */
function syncIdleList(): Menu<IdleEntry> {
  const list = idleList();
  list.setItems(idleEntries());
  return list;
}

function navigateToIdleEntry(entry: IdleEntry): void {
  if (entry.kind === "action") {
    entry.run();
    return;
  }
  const target: NavTarget =
    entry.kind === "saved"
      ? { kind: "query", query: entry.destination.address, label: entry.destination.name }
      : {
          kind: "place",
          name: entry.destination.name,
          place: entry.destination.place,
          longitude: entry.destination.longitude,
          latitude: entry.destination.latitude,
        };
  void startNavigationTo(target, profile).catch(() => {});
}

function windowMenu(win: NavWindow): WindowMenu {
  if (!win.menu) {
    win.menu = new WindowMenu({
      windowId: win.windowId,
      post,
      title: () => win.title,
      items: () => windowMenuItems(),
      size: win.viewport,
      paintBase: () => paintContent(win),
      isFocused: () => win.focused,
    });
  }
  return win.menu;
}

function handleInput(win: NavWindow, event: InputEvent, frameId: number): void {
  if (win.menu?.isOpen()) {
    void win.menu
      .handleInput(event)
      .catch((error) => console.error(`navigate menu input failed: ${error}`))
      .then(() => renderAndSubmit(win, frameId));
    return;
  }
  if (editing) {
    if (event.type === "click") {
      finishEdit(true);
    } else if (event.type === "double-click") {
      finishEdit(false);
    } else {
      frameTimings.finishFrame(frameId, "discarded: navigate edit ignored input");
      return;
    }
    renderAndSubmit(win, frameId);
    return;
  }
  if (event.type === "short-then-long-press") {
    windowMenu(win).open();
    renderAndSubmit(win, frameId);
    return;
  }
  if (event.type === "double-click") {
    frameTimings.finishFrame(frameId, "discarded: navigate yielded focus");
    post({ type: "yield-focus", windowId: win.windowId });
    return;
  }
  if (event.type === "click") {
    if (phase === "navigating") {
      mapMode = mapMode === "follow" ? "overview" : "follow";
      resetMapState();
      maybeRefreshMap();
    } else if (phase === "arrived" || phase === "map") {
      stopNavigation("");
    } else if (phase === "idle") {
      const entry = syncIdleList().selectedItem;
      if (!entry) {
        frameTimings.finishFrame(frameId, "discarded: navigate ignored click");
        return;
      }
      navigateToIdleEntry(entry);
    } else {
      frameTimings.finishFrame(frameId, "discarded: navigate ignored click");
      return;
    }
    renderAndSubmit(win, frameId);
    return;
  }
  if (event.type === "scroll-up" || event.type === "scroll-down") {
    if ((phase === "navigating" || phase === "map") && mapMode === "follow") {
      zoomOffset = Math.max(-3, Math.min(2, zoomOffset + (event.type === "scroll-up" ? 0.5 : -0.5)));
      maybeRefreshMap();
      renderAndSubmit(win, frameId);
    } else if (phase === "idle" && idleEntries().length > 1) {
      syncIdleList().moveSelection(event.type === "scroll-down" ? 1 : -1);
      renderAndSubmit(win, frameId);
    } else {
      frameTimings.finishFrame(frameId, "discarded: navigate ignored scroll");
    }
    return;
  }
  frameTimings.finishFrame(frameId, "discarded: navigate ignored input");
}

// ---------------------------------------------------------------------------
// Painting

function paint(win: NavWindow): Plane[] {
  return windowMenu(win).paint();
}

/**
 * Page text (a title, hints, status messages) starts this far inside the
 * padding suggested for the window's sides, which is where the idle list's
 * selection boxes and the footer hints start.
 */
const TEXT_INSET = 4;
/** How far below a page's title (at the top padding) its text starts: the idle page's hint, the edit screen's message. */
const IDLE_HINT_DROP = 36;
const EDIT_MESSAGE_DROP = 48;

/** Where a page's text starts and how wide it may run. */
function pageText(viewport: Viewport): { x: number; width: number } {
  const { width, padding } = viewport;
  return { x: padding.left + TEXT_INSET, width: width - padding.left - padding.right - 2 * TEXT_INSET };
}

function paintContent(win: NavWindow): GrayImage {
  const image = new GrayImage(win.viewportWidth, win.viewportHeight, 0);
  if (editing) {
    paintEdit(image, win, editing);
  } else if (phase === "map") {
    paintMap(image, win);
  } else if (phase === "idle" || phase === "acquiring" || phase === "routing") {
    paintIdle(image, win);
  } else {
    paintNavigating(image, win);
  }
  return image;
}

/** The "type on the phone" screen for a destination name/address edit. */
function paintEdit(image: GrayImage, win: NavWindow, edit: DestinationEdit): void {
  const { padding } = win.viewport;
  const text = pageText(win.viewport);
  const step = smallFont.lineHeight + 2;
  image.drawText(mediumFont, text.x, padding.top, edit.title, 245);
  const messageY = padding.top + EDIT_MESSAGE_DROP;
  const lines = wrapText(smallFont, "Type the value in the phone app, or use voice input.", text.width);
  for (let index = 0; index < lines.length; index++) {
    image.drawText(smallFont, text.x, messageY + index * step, lines[index]!, 190);
  }
  const value = edit.setting.get();
  image.drawText(
    smallFont,
    text.x,
    messageY + (lines.length + 1) * step,
    truncateText(smallFont, value || "(empty)", text.width),
    value ? 225 : 130,
  );
  drawFooter(image, win.viewport, `${GESTURE_CLICK} done   ${GESTURE_DOUBLE_CLICK} cancel`);
}

function paintIdle(image: GrayImage, win: NavWindow): void {
  const { padding } = win.viewport;
  const text = pageText(win.viewport);
  image.drawText(mediumFont, text.x, padding.top, "Navigate", 245);
  const busy = phase !== "idle";
  const entries = busy ? [] : idleEntries();
  const configured = isMapboxConfigured();
  const hint = !configured
    ? "Navigation needs a Mapbox public token (free at mapbox.com). Get one, then enter it here or in Settings > API Keys."
    : entries.length
      ? "View the map or pick a destination below. Use Voice input (system menu, long-press) to say a destination."
      : "Ask the voice assistant to navigate somewhere, or pick Voice input from the system menu (long-press) to say a destination. Save Home, Work and other places from the app menu.";
  const hintLines = wrapText(smallFont, hint, text.width);
  const hintStep = smallFont.lineHeight + 2;
  const hintY = padding.top + IDLE_HINT_DROP;
  for (let index = 0; index < hintLines.length; index++) {
    image.drawText(smallFont, text.x, hintY + index * hintStep, hintLines[index]!, 170);
  }
  let y = hintY + hintLines.length * hintStep + 6;
  if (statusMessage) {
    const statusLines = wrapText(smallFont, statusMessage, text.width);
    for (let index = 0; index < statusLines.length; index++) {
      image.drawText(smallFont, text.x, y + index * hintStep, statusLines[index]!, busy ? 220 : 190);
    }
    y += statusLines.length * hintStep + 6;
  }
  if (entries.length) {
    paintIdleList(image, win, entries, y);
    drawFooter(
      image,
      win.viewport,
      `${GESTURE_SCROLL} select   ${GESTURE_CLICK} ${configured ? "go" : "choose"}   ${GESTURE_SHORT_THEN_LONG_PRESS} app menu   ${GESTURE_DOUBLE_CLICK} back`,
    );
  } else {
    drawFooter(image, win.viewport, `${GESTURE_SHORT_THEN_LONG_PRESS} app menu   ${GESTURE_DOUBLE_CLICK} back`);
  }
}

/**
 * Map action, saved destinations, then recent places, one selectable row
 * each. The list scrolls between the page's text above it and the footer
 * hint, both of which stay put, so it needs no padding of its own at its
 * top and bottom; its selection boxes span the window between the padding
 * suggested for the sides.
 */
function paintIdleList(image: GrayImage, win: NavWindow, entries: IdleEntry[], top: number): void {
  const { width, padding } = win.viewport;
  const rowHeight = listRowHeight(smallFont);
  const listBottom = footerY(win.viewport) - FOOTER_GAP;
  const visibleRows = Math.max(1, Math.floor((listBottom - top) / rowHeight));
  const listHeight = visibleRows * rowHeight - IDLE_ROW_GAP;
  // The scrollbar hugs the right padding; the rows give way to it only when there is one.
  const right = width - padding.right;
  const scrollbar = entries.length > visibleRows ? IDLE_SCROLLBAR_GAP + IDLE_SCROLLBAR_WIDTH : 0;
  const list = idleList();
  list.setItems(entries);
  list.paint(image, { x: padding.left, y: top, width: right - scrollbar - padding.left, height: listHeight }, win.focused);
  list.drawScrollbar(image, right - IDLE_SCROLLBAR_WIDTH, top, listHeight);
}

/** Two columns: the entry's name, then its detail (action hint, address or place). */
function drawIdleRow({ image, item: entry, x, y, width, selected }: MenuDrawArgs<IdleEntry>): void {
  const labelWidth = Math.floor(width * 0.4);
  const textX = x + 6;
  const textY = y + LIST_ROW_TEXT_INSET;
  let label: string;
  let detail: string;
  if (entry.kind === "action") {
    label = entry.label;
    detail = entry.detail;
  } else if (entry.kind === "saved") {
    label = entry.destination.name;
    detail = entry.destination.address;
  } else {
    label = entry.destination.name;
    detail = entry.destination.place ? `${entry.destination.place}  (recent)` : "(recent)";
  }
  image.drawText(smallFont, textX, textY, truncateText(smallFont, label, labelWidth), selected ? 245 : 210);
  const detailX = textX + labelWidth + 8;
  image.drawText(smallFont, detailX, textY, truncateText(smallFont, detail, x + width - 6 - detailX), selected ? 170 : 130);
}

// The guidance panel's head, measured from the maneuver glyph's top-left
// corner (the panel's content x, at the window's top padding).
const GLYPH_SIZE = 56;
/** Text beside the glyph: the distance to the maneuver, or "Arrived". */
const GLYPH_CAPTION_X = 68;
const DISTANCE_Y = 10;
const ARRIVED_Y = 12;
/** A roundabout's exit number, inside its glyph. */
const EXIT_NUMBER_X = 22;
const EXIT_NUMBER_Y = 32;
/** The instruction (or the destination's name) under the glyph. */
const INSTRUCTION_Y = 70;
/** Clear space under the panel's status line (above the footer hint) and under its ETA line (above the status). */
const PANEL_STATUS_GAP = 10;
const PANEL_ETA_GAP = 6;

function paintNavigating(image: GrayImage, win: NavWindow): void {
  // Map pane (left).
  const mapSize = mapPaneSize();
  if (mapImage) {
    image.bitBlt(mapImage, 0, 0);
    if (mapMode === "follow") {
      // Head heading relative to the map's up (its render bearing); no
      // compass reading yet means "up", i.e. the direction of travel.
      const angle = headHeadingDeg === null ? 0 : headHeadingDeg - mapFetchedBearingDeg;
      drawChevron(image, mapSize / 2, mapSize / 2, angle);
    }
  } else {
    image.drawRect(0, 0, mapSize, mapSize, 60);
    const text = mapLastError ? "Map unavailable" : "Loading map...";
    image.drawText(smallFont, 24, mapSize / 2 - 8, text, 120);
  }

  // Guidance panel (right) — its own region so text deltas never overlap the
  // map's. Its left side is placed from the map pane; its top, right and
  // bottom keep the padding suggested for the window's edges.
  const { padding } = win.viewport;
  const x = mapSize + PANEL_GAP + PANEL_INSET;
  const top = padding.top;
  const textWidth = win.viewportWidth - padding.right - x;
  if (phase === "arrived") {
    drawManeuverGlyph(image, x, top, GLYPH_SIZE, "arrive", "", 245);
    image.drawText(mediumFont, x + GLYPH_CAPTION_X, top + ARRIVED_Y, "Arrived", 245);
    image.drawTextWrapped({
      font: smallFont,
      x,
      y: top + INSTRUCTION_Y,
      width: textWidth,
      text: destinationName,
      value: 200,
    });
    drawFooter(image, win.viewport, `${GESTURE_CLICK} done   ${GESTURE_DOUBLE_CLICK} back`);
    return;
  }

  // The status and ETA lines stack above the footer hint.
  const statusY = footerY(win.viewport) - smallFont.lineHeight - PANEL_STATUS_GAP;
  const step = follower && progress ? follower.route.steps[progress.nextStepIndex] : null;
  if (step && progress) {
    drawManeuverGlyph(image, x, top, GLYPH_SIZE, step.maneuverType, step.maneuverModifier, 245);
    if (step.exit !== null && (step.maneuverType === "roundabout" || step.maneuverType === "rotary")) {
      image.drawText(smallFont, x + EXIT_NUMBER_X, top + EXIT_NUMBER_Y, String(step.exit), 245);
    }
    image.drawText(largeFont, x + GLYPH_CAPTION_X, top + DISTANCE_Y, formatDistanceShort(progress.metersToNextManeuver), 250);
    // The instruction's lines that fit above the ETA line: a short window has room for a couple.
    const etaY = statusY - smallFont.lineHeight - PANEL_ETA_GAP;
    const instructionY = top + INSTRUCTION_Y;
    const instructionLines = Math.max(1, Math.floor((etaY - instructionY) / mediumFont.lineHeight));
    wrapText(mediumFont, step.instruction || step.name || step.maneuverType, textWidth).slice(0, instructionLines).forEach((line, index) => {
      image.drawText(mediumFont, x, instructionY + index * mediumFont.lineHeight, line, 220);
    });
    const eta = `${formatDistance(progress.remainingMeters)} · ${formatDurationShort(progress.remainingSec)} · ${formatClock(
      Date.now() + progress.remainingSec * 1000,
    )}`;
    image.drawText(smallFont, x, etaY, eta, 170);
  } else {
    image.drawTextWrapped({
      font: mediumFont,
      x,
      y: top,
      width: textWidth,
      text: `Waiting for GPS...`,
      value: 200,
    });
  }
  if (statusMessage) {
    image.drawText(smallFont, x, statusY, truncateText(smallFont, statusMessage, textWidth), 200);
  }
  const modeHint = mapMode === "follow" ? "overview" : "follow";
  drawFooter(image, win.viewport, `${GESTURE_SCROLL} zoom   ${GESTURE_CLICK} ${modeHint}   ${GESTURE_DOUBLE_CLICK} back`, x);
}

/** Clear space under the text of the map-mode status banner. */
const STATUS_BANNER_GAP = 4;

function paintMap(image: GrayImage, win: NavWindow): void {
  const { padding } = win.viewport;
  const { width, height } = mapDimensions();
  if (mapImage) {
    image.bitBlt(mapImage, 0, 0);
    drawChevron(image, width / 2, height / 2, headHeadingDeg ?? 0);
  } else {
    const text = mapLastError ? "Map unavailable; retrying..." : "Loading map...";
    image.drawText(smallFont, pageText(win.viewport).x, height / 2 - 8, text, 170);
  }
  if (statusMessage) {
    // A banner across the map's top: the strip runs edge to edge, and its
    // text keeps the padding suggested for the edges it lies along.
    image.fillRect(0, 0, width, padding.top + smallFont.lineHeight + STATUS_BANNER_GAP, 0);
    image.drawText(smallFont, padding.left, padding.top,
      truncateText(smallFont, statusMessage, width - padding.left - padding.right), 200);
  }
  drawFooter(image, win.viewport, `${GESTURE_SCROLL} zoom   ${GESTURE_CLICK} destinations   ${GESTURE_DOUBLE_CLICK} back`);
}

/**
 * Position chevron, fixed at the map center and rotated `angleDeg` clockwise
 * from straight up (the map's render bearing) to the wearer's head heading.
 */
function drawChevron(image: GrayImage, cx: number, cy: number, angleDeg: number): void {
  const radians = (angleDeg * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const triangle = (points: Array<[number, number]>, value: number): void => {
    const [a, b, c] = points.map(([x, y]): [number, number] => [cx + x * cos - y * sin, cy + x * sin + y * cos]);
    fillTriangle(image, a![0], a![1], b![0], b![1], c![0], c![1], value);
  };
  // Black halo first so it reads over bright roads.
  triangle([[0, -11], [-9, 9], [9, 9]], 0);
  triangle([[0, -8], [-6, 6], [6, 6]], 255);
}

function fillTriangle(image: GrayImage, x0: number, y0: number, x1: number, y1: number, x2: number, y2: number, value: number): void {
  const minY = Math.max(0, Math.floor(Math.min(y0, y1, y2)));
  const maxY = Math.min(image.height - 1, Math.ceil(Math.max(y0, y1, y2)));
  for (let y = minY; y <= maxY; y++) {
    let minX = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    const edges: Array<[[number, number], [number, number]]> = [
      [[x0, y0], [x1, y1]],
      [[x1, y1], [x2, y2]],
      [[x2, y2], [x0, y0]],
    ];
    for (const [[ax, ay], [bx, by]] of edges) {
      if ((ay <= y && by >= y) || (by <= y && ay >= y)) {
        if (Math.abs(by - ay) < 0.0001) {
          minX = Math.min(minX, ax, bx);
          maxX = Math.max(maxX, ax, bx);
        } else {
          const t = (y - ay) / (by - ay);
          const x = ax + t * (bx - ax);
          minX = Math.min(minX, x);
          maxX = Math.max(maxX, x);
        }
      }
    }
    if (minX <= maxX) {
      image.fillRect(Math.round(minX), y, Math.round(maxX - minX) + 1, 1, value);
    }
  }
}

/** Top of the footer hint line, which rests on the padding suggested for the window's bottom edge. */
function footerY(viewport: Viewport): number {
  return viewport.height - viewport.padding.bottom - smallFont.lineHeight;
}

/** Draw the footer hint line from `x` (default: the left padding), cut short at the right padding. */
function drawFooter(image: GrayImage, viewport: Viewport, text: string, x = viewport.padding.left): void {
  const maxWidth = viewport.width - viewport.padding.right - x;
  image.drawText(smallFont, x, footerY(viewport), truncateText(smallFont, text, maxWidth), 115);
}

// ---------------------------------------------------------------------------
// Formatting (distances and clock times follow Settings > Customization)

function metricDistances(): boolean {
  return distanceUnitSetting.get() === "kilometers";
}

/** Under a kilometer: 10 m steps up to 100 m, then 50 m steps. */
function formatMeters(meters: number): string {
  const step = meters < 100 ? 10 : 50;
  return `${Math.max(0, Math.round(meters / step) * step)} m`;
}

function formatDistanceShort(meters: number): string {
  if (metricDistances()) {
    return meters < 950 ? formatMeters(meters) : `${(meters / 1000).toFixed(1)} km`;
  }
  const feet = meters * 3.28084;
  if (feet < 900) return `${Math.max(0, Math.round(feet / 50) * 50)} ft`;
  return `${(feet / 5280).toFixed(1)} mi`;
}

function formatDistance(meters: number): string {
  if (metricDistances()) {
    if (meters < 950) return formatMeters(meters);
    const km = meters / 1000;
    return km >= 10 ? `${Math.round(km)} km` : `${km.toFixed(1)} km`;
  }
  const feet = meters * 3.28084;
  if (feet < 1000) return `${Math.max(0, Math.round(feet / 50) * 50)} ft`;
  const miles = feet / 5280;
  return miles >= 10 ? `${Math.round(miles)} mi` : `${miles.toFixed(1)} mi`;
}

function formatDurationShort(seconds: number): string {
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${Math.max(1, minutes)} min`;
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}`;
}

function formatDurationLong(seconds: number): string {
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${Math.max(1, minutes)} minutes`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

/** "14:05" / "2:05 PM", as the top-bar clock shows it. */
function formatClock(timestampMs: number): string {
  return formatClockTime(new Date(timestampMs));
}

// ---------------------------------------------------------------------------
// Render plumbing

function render(): void {
  if (window) renderAndSubmit(window, 0);
}

function renderAndSubmit(win: NavWindow, inputFrameId: number): void {
  // Every state change funnels through here, so it doubles as the point where
  // the compass claim tracks foreground/phase/mode.
  reconcileCompass();
  if (!win.foreground && inputFrameId === 0) return;
  const frameId = inputFrameId > 0 ? inputFrameId : frameTimings.startFrame(`render:${win.windowId}`);
  try {
    const paintStartedAtMs = Date.now();
    const planes = frameTimings.span(frameId, "paint", () =>
      frameTimings.runWithFrame(frameId, () => paint(win)),
    );
    const paintMs = Date.now() - paintStartedAtMs;
    const fingerprint = planesFingerprint(planes);
    if (fingerprint === win.lastSubmittedFingerprint) {
      frameTimings.finishFrame(frameId, "discarded: navigate content unchanged");
      return;
    }
    const communicator = getActiveDisplay();
    if (!communicator) {
      frameTimings.finishFrame(frameId, "discarded: no active display");
      return;
    }
    const { image, draws } = frameTimings.span(frameId, "flatten", () => flattenPlanesWithDraws(planes));
    const buffer = frameTimings.span(frameId, "to8bpp", () => image.to8bppBuffer());
    communicator.submitSurfaceFrame(
      buffer.buffer,
      win.surfaceId,
      0,
      0,
      image.width,
      image.height,
      fingerprint,
      paintMs,
      frameId,
      frameTimings.span(frameId, "prepareFrameDraws", () => prepareFrameDraws(draws)),
    );
    win.lastSubmittedFingerprint = fingerprint;
  } catch (error) {
    frameTimings.finishFrame(frameId, "discarded: navigate render failed");
    console.error(`navigate worker render failed: ${error}`);
  }
}
