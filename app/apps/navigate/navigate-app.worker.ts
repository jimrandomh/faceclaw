/**
 * Navigate app worker: finding a place, choosing how to get there, and
 * guidance on the way. Screens are painted by screens.ts and route-map.ts;
 * following the route is up to road-trip.ts and transit-journey.ts.
 */
import "@nativescript/core/globals";
import type { ToolResult } from "../../assistant/tool-registry";
import { GrayImage } from "../../graphics/image";
import { prepareFrameDraws } from "../../graphics/glyph-wire";
import { flattenPlanesWithDraws, planesFingerprint } from "../../graphics/plane";
import { truncateText } from "../../graphics/textwrap";
import { getDefaultSmallFont } from "../../graphics/ui-fonts";
import { getActiveDisplay } from "../../native/active-display";
import * as frameTimings from "../../native/frame-timings";
import type { LocationErrorCode } from "../../native/location-types";
import { MAPBOX_TOKEN_SETTING_KEY } from "../../native/mapbox";
import { openUrlOnPhone } from "../../native/open-url";
import { onSettingsStoreChanged } from "../../native/settings-store";
import {
  DISTANCE_UNIT_SETTING_KEY, enumSettingMenuItem, navigateDisplayLayoutSetting, navigateRememberRecentSetting, TIME_FORMAT_SETTING_KEY,
} from "../../ui/dashboard-settings";
import type { InputEvent } from "../../ui/gestures";
import { drawToggleMenuItem, submenuItem, type MenuItem } from "../../ui/menu";
import type { Menu } from "../../ui/menu-core";
import { finishWorkerShutdown } from "../../ui/shell/worker-lifecycle";
import type { WorkerAppMessage, WorkerAppReply } from "../../ui/shell/worker-window";
import { sameViewport, type Viewport } from "../../ui/viewport";
import { WindowMenu, WindowMenuLayer } from "../../ui/window-menu";
import { errorForLog } from "../../util/error-for-log";
import { DestinationEditor } from "./destination-editor";
import {
  clearRecentDestinations, findSavedDestinationByName, HOME_DESTINATION_ID, loadRecentDestinations, loadSavedDestinations,
  rememberRecentDestination, removeRecentDestination, WORK_DESTINATION_ID, type RecentDestination, type SavedDestination,
} from "./destinations";
import { formatDistance, formatDuration, formatTime } from "./format";
import { HeadHeading } from "./head-heading";
import { TURN_LABELS } from "./instruction";
import { drawTurn } from "./maneuver-icons";
import { findRoutes, mapsProblem, roadSeconds, searchPlaces, transitSeconds } from "./maps-service";
import { lastMode, rankModes, rememberMode } from "./mode-choice";
import { NavigateError, toNavigateError } from "./navigate-error";
import { NAVIGATE_TOOLS } from "./navigate-tools-spec";
import { handleNavigationSensorEvent, LocationTracker, type TrackedLocation } from "./navigation-sensors";
import { CATEGORIES, tidyResults, type Category } from "./place-search";
import { drawWearer, followBearing, paintFollowMap, paintWholeMap, ZOOM_LIMIT } from "./route-map";
import { TRAVEL_MODES, type Place, type Point, type RoadMode, type Route, type TravelMode } from "./route-types";
import { RoadTrip } from "./road-trip";
import { BRIGHT, createList, paintGuidance, paintListPage, paintMapCaption, paintMessage, clockLabel, sourceLabel, type ListPage, type Row } from "./screens";
import { StreetMap } from "./street-map";
import { fetchRide, planTransit, type RideLeg, type TransitTrip } from "./transit";
import { TransitJourney } from "./transit-journey";
import { drawTravelIcon, MODE_ICONS, VEHICLE_ICONS } from "./travel-icons";
import { fixPoint, pointOf, type Guidance, type StepRow, type Trip, type TripServices } from "./trip";

declare const global: any;

const LOCATION_INTERVAL_MS = 1_000;
const TICK_MS = 1_000;
/**
 * How long the tracker stays on waiting for a first fix. A GPS receiver
 * starting cold has to listen without interruption until it has the
 * satellites' orbits, which takes the better part of a minute under open sky;
 * giving up sooner and retrying starts that over, and never gets there.
 */
const FIRST_FIX_TIMEOUT_MS = 120_000;
/** Still without a fix after this long, the page says what the wait is for. */
const SLOW_FIX_HINT_MS = 10_000;
/**
 * How long start_route waits for a first fix before answering that the phone
 * is still locating. The rest of the tool's timeoutMs is for the searching and
 * routing that follow a fix.
 */
const TOOL_FIX_WAIT_MS = 10_000;
/** As long as it takes to get the phone out and open the app. */
const OPEN_PHONE_TIMEOUT_MS = 120_000;
/** A fix older than this is not where the wearer is now: iOS and Android both start with the last one they had. */
const FIX_MAX_AGE_MS = 60_000;
/** An arrival is old news after this. */
const ARRIVAL_SHOWN_MS = 5 * 60_000;
const TRAY_ICON_SIZE = 18;
/** Where a user gets a Mapbox token (Android only). */
const MAPBOX_TOKENS_URL = "https://account.mapbox.com/access-tokens/";
/** The transit service asks for its sources to be named beside its results. */
const TRANSIT_CREDIT = "transitous.org/sources, OpenStreetMap";

const MODE_LABELS: Record<TravelMode, string> = { walk: "Walk", transit: "Transit", drive: "Drive", bike: "Bike" };
/** Names the assistant's tools use for the modes. */
const TOOL_PROFILES: Record<string, TravelMode> = { driving: "drive", walking: "walk", cycling: "bike", transit: "transit" };

type NavWindow = {
  windowId: string;
  surfaceId: string;
  title: string;
  /** As the shell last sent it: its size, what its edges touch and the padding suggested there. */
  viewport: Viewport;
  foreground: boolean;
  focused: boolean;
  menu: WindowMenu | null;
  lastSubmittedFingerprint: string;
};

/** A page with rows to pick from. */
type ListView = {
  kind: "list"; list: Menu<Row>; rows: () => Row[]; head: () => ListPage;
  /** The wearer moved the selection: rows may no longer change places under it. */
  touched: boolean;
  /** Part of planning a trip, during which GPS stays ready. */
  isPlanning: boolean;
  forget?: () => RecentDestination | null;
};
type PageView =
  | ListView
  | { kind: "busy"; title: string; hint: string }
  | { kind: "error"; error: NavigateError; retry: () => void }
  | { kind: "guidance" }
  | { kind: "map"; isWhole: boolean; zoom: number }
  | { kind: "around"; zoom: number };

// One window; a trip outlives its being in front.
let window: NavWindow | null = null;
let screenOn = true;
/** What back goes through; the first page is the home page, or the guidance while a trip is on. */
let pages: PageView[] = [];
let trip: Trip | null = null;
let arrivedAtMs = 0;
let lastFix: TrackedLocation | null = null;
/** Why there is no position, while there is something in the way. */
let locationProblem: NavigateError | null = null;
let isTracking = false;
let ticker: ReturnType<typeof setInterval> | null = null;
let keepsScreenOn = false;
let trayKey = "";
/** Tells the latest call to start a route from one overtaken meanwhile. */
let startSerial = 0;
/** The call to start a route that is still looking things up, or 0. */
let pendingStart = 0;
type FixWaiter = {
  resolve: (fix: TrackedLocation) => void; reject: (error: NavigateError) => void;
  timer: ReturnType<typeof setTimeout>;
  /** Clears its timers. */
  settled: () => void;
};
let fixWaiters: FixWaiter[] = [];

const tracker = new LocationTracker({
  onLocation: (fix) => receiveFix(fix),
  onError: (_message: string, code?: LocationErrorCode) => {
    // A tracker that failed still counts as started, and would not start again.
    tracker.stop();
    isTracking = false;
    locationProblem = new NavigateError(code === "denied" ? "denied" : "no-gps");
    for (const waiter of takeFixWaiters()) waiter.reject(locationProblem);
    changed();
  },
  onWaitingForPhone: () => {
    locationProblem = new NavigateError("open-phone");
    // Give the wearer time to open it: the fix comes by itself then.
    for (const waiter of fixWaiters) {
      clearTimeout(waiter.timer);
      waiter.timer = setTimeout(() => dropFixWaiter(waiter, new NavigateError("open-phone")), OPEN_PHONE_TIMEOUT_MS);
    }
    changed();
  },
});
const heading = new HeadHeading(() => lastFix, () => render());
const streetMap = new StreetMap(() => render());
const editor = new DestinationEditor({
  openPhoneEditor: (settingId) => post({ type: "start-text-setting-edit", settingId }),
  closePhoneEditor: () => post({ type: "end-text-setting-edit" }),
  navigateTo: (destination) => chooseSaved(destination),
  changed: () => changed(),
});

const services: TripServices = {
  now: () => Date.now(),
  findRoutes, roadSeconds, planTransit, fetchRide,
  changed: () => changed(),
  alert: () => {
    // Whoever is looking at something else keeps it; the tray icon shows the turn there.
    if (screenOn || !window) return;
    if (topPage()?.kind !== "map") pages = [{ kind: "guidance" }];
    post({ type: "wake-window", windowId: window.windowId });
  },
};

function post(message: WorkerAppReply): void {
  global.postMessage(message);
}

onSettingsStoreChanged((key) => {
  const isOurs = key.startsWith("navigate.") || key === MAPBOX_TOKEN_SETTING_KEY
    || key === DISTANCE_UNIT_SETTING_KEY || key === TIME_FORMAT_SETTING_KEY;
  if (isOurs) render();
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
        windowId: message.windowId, surfaceId: message.surfaceId, title: message.title, viewport: message.viewport,
        foreground: false, focused: false, menu: null, lastSubmittedFingerprint: "",
      };
      pages = [homePage()];
      post({ type: "set-tools", windowId: message.windowId, tools: NAVIGATE_TOOLS });
      break;
    case "resize-window":
      if (window?.windowId !== message.windowId || sameViewport(window.viewport, message.viewport)) break;
      window.viewport = message.viewport;
      window.menu?.resize(message.viewport);
      window.lastSubmittedFingerprint = "";
      render();
      break;
    case "close-window":
      if (editor.isOpen) editor.finish(false);
      endTrip();
      pages = [];
      window = null;
      cancelStart();
      changed();
      break;
    case "input":
      if (window?.windowId !== message.windowId) {
        frameTimings.finishFrame(message.frameId, "discarded: unknown navigate window");
        break;
      }
      window.focused = message.focused;
      frameTimings.logFrame(message.frameId, `input received in ${message.windowId} worker`);
      handleInput(window, message.event as InputEvent, message.frameId);
      break;
    case "text-input": {
      const text = message.text.trim();
      if (editor.isOpen) {
        editor.setValue(text);
        render();
      } else if (text) search(text);
      break;
    }
    case "render":
      if (!window) break;
      window.focused = message.focused;
      render();
      break;
    case "foreground":
      if (!window) break;
      window.foreground = message.foreground;
      window.focused = message.focused;
      if (message.foreground && trip?.arrived && Date.now() - arrivedAtMs > ARRIVAL_SHOWN_MS) endTrip();
      changed();
      break;
    case "screen":
      screenOn = message.on;
      changed();
      break;
    case "tool-call": {
      const { callId } = message;
      void handleTool(message.name, message.args)
        .catch((error): ToolResult => ({ ok: false, error: toNavigateError(error).message }))
        .then((result) => post({ type: "tool-result", callId, result }));
      break;
    }
    // Only windows opened with acceptsKeys are sent keys.
    case "key":
    case "input-focus":
      break;
  }
};

// ---------------------------------------------------------------------------
// Pages

function topPage(): PageView | undefined {
  return pages[pages.length - 1];
}

function push(page: PageView): void {
  pages.push(page);
  changed();
}

function listPage(rows: () => Row[], head: () => ListPage, options: Partial<Pick<ListView, "isPlanning" | "forget">> = {}): ListView {
  return { kind: "list", list: createList(), rows, head, touched: false, isPlanning: false, ...options };
}

/** Take in the page's rows as they are now, staying on the row the wearer chose. */
function syncList(page: ListView): Menu<Row> {
  const chosen = page.touched ? page.list.selectedItem?.id : undefined;
  const rows = page.rows();
  const index = chosen === undefined ? -1 : rows.findIndex((row) => row.id === chosen);
  if (index >= 0) page.list.setItems(rows, index);
  else page.list.setItems(rows);
  return page.list;
}

/** Show that something is being looked up, then what came of it, unless the wearer went back meanwhile. */
function load(title: string, work: (busy: { hint: string }) => Promise<PageView | null>): void {
  const busy: PageView = { kind: "busy", title, hint: "" };
  push(busy);
  const replace = (page: PageView | null): void => {
    const index = pages.indexOf(busy);
    if (index < 0) return;
    pages.splice(index, 1, ...(page ? [page] : []));
    changed();
  };
  work(busy).then(replace, (error) => {
    const problem = toNavigateError(error);
    if (problem.code === "failed") console.error(`navigate lookup failed: ${errorForLog(error)}`);
    const retry = (): void => {
      pages = pages.filter((page) => page !== failure);
      load(title, work);
    };
    const failure: PageView = { kind: "error", error: problem, retry };
    replace(problem.code === "cancelled" ? null : failure);
  });
}

function goBack(): boolean {
  if (pages.length <= 1) return false;
  // Leaving the page that waits for a route calls the route off.
  if (pages.pop()?.kind === "busy") cancelStart();
  changed();
  return true;
}

function homePage(): ListView {
  const recentById = new Map<string, RecentDestination>();
  const rows = (): Row[] => {
    const out: Row[] = [];
    if (trip) out.push({ id: "return", icon: "compass", title: "Back to route", run: showTrip });
    const problem = mapsProblem();
    if (problem) return [...out, ...tokenRows()];
    out.push({ id: "search", icon: "mic", title: "Where to?", run: askDestination });
    const saved = loadSavedDestinations();
    for (const [id, name, icon] of [[HOME_DESTINATION_ID, "Home", "house"], [WORK_DESTINATION_ID, "Work", "briefcase"]] as const) {
      const place = saved.find((destination) => destination.id === id);
      out.push(place
        ? { id, icon, title: name, detail: place.address, run: () => chooseSaved(place) }
        : { id, icon, title: name, detail: "Add address", run: () => editor.editAddress(id, name, "") });
    }
    for (const place of saved) {
      if (!place.builtin && place.address) out.push({ id: place.id, icon: "heart", title: place.name, detail: place.address, run: () => chooseSaved(place) });
    }
    recentById.clear();
    for (const recent of loadRecentDestinations()) {
      const id = `recent:${recent.longitude},${recent.latitude}`;
      recentById.set(id, recent);
      out.push({ id, icon: "recent", title: recent.name, detail: recent.place, run: () => chooseMode({ ...recent, address: recent.place, distanceMeters: null }) });
    }
    out.push({ id: "nearby", icon: "search", title: "Nearby", run: () => push(nearbyPage()) });
    if (streetMap.isAvailable) out.push({ id: "around", icon: "map", title: "Map", run: () => push({ kind: "around", zoom: 0 }) });
    return out;
  };
  const page = listPage(rows, () => ({ title: "" }), { forget: () => recentById.get(page.list.selectedItem?.id ?? "") ?? null });
  return page;
}

function tokenRows(): Row[] {
  return [
    { id: "token-site", icon: "map", title: "Get a free Mapbox token", detail: "Opens mapbox.com on the phone", run: () => { openUrlOnPhone(MAPBOX_TOKENS_URL); } },
    { id: "token", icon: "wrench", title: "Enter the token", run: () => editor.editMapboxToken() },
  ];
}

function nearbyPage(): ListView {
  return listPage(() => CATEGORIES.map((category) => ({ id: category.query, title: category.label, run: () => findNearby(category) })), () => ({ title: "Nearby" }));
}

function resultsPage(title: string, places: Place[]): ListView {
  return listPage(() => places.map((place, index) => ({
    id: String(index), icon: "map-pin", title: place.name, detail: place.address,
    value: place.distanceMeters === null ? "" : formatDistance(place.distanceMeters),
    run: () => chooseMode(place),
  })), () => ({ title }), { isPlanning: true });
}

// ---------------------------------------------------------------------------
// From a destination to a trip

function askDestination(): void {
  if (window) post({ type: "start-voice-input", windowId: window.windowId });
}

function search(query: string): void {
  const saved = findSavedDestinationByName(query);
  if (saved) return chooseSaved(saved);
  load(query, async (busy) => {
    const places = await findPlaces(query, false, busy);
    return places.length === 1 ? modesPage(places[0]!, lastFixPoint()) : resultsPage(query, places);
  });
}

function findNearby(category: Category): void {
  load(category.label, async (busy) => resultsPage(category.label, await findPlaces(category.query, true, busy)));
}

function chooseSaved(destination: SavedDestination): void {
  load(destination.name, async (busy) => modesPage(await resolveSaved(destination, busy), lastFixPoint()));
}

function chooseMode(place: Place): void {
  load(place.name, async (busy) => {
    await currentFix(busy);
    return modesPage(place, lastFixPoint());
  });
}

async function findPlaces(query: string, isNearestFirst: boolean, busy?: { hint: string }): Promise<Place[]> {
  const problem = mapsProblem();
  if (problem) throw problem;
  const near = fixPoint(await currentFix(busy));
  const places = tidyResults(await searchPlaces(query, near), isNearestFirst);
  if (!places.length) throw new NavigateError("not-found");
  return places;
}

async function resolveSaved(destination: SavedDestination, busy?: { hint: string }): Promise<Place> {
  const [place] = await findPlaces(destination.address, false, busy);
  return { ...place!, name: destination.name, address: destination.address };
}

/** What each way there takes, filled in as the answers come. */
type Plan = {
  place: Place; from: Point;
  routes: Partial<Record<RoadMode, Route[]>>;
  seconds: Partial<Record<TravelMode, number>>;
  failed: Partial<Record<TravelMode, NavigateError>>;
};

function modesPage(place: Place, from: Point): ListView {
  const plan: Plan = { place, from, routes: {}, seconds: {}, failed: {} };
  const settled = (): void => {
    const errors = TRAVEL_MODES.map((mode) => plan.failed[mode]);
    if (errors.every((error) => error?.code === "offline")) {
      const index = pages.indexOf(page);
      if (index >= 0) pages[index] = { kind: "error", error: errors[0]!, retry: () => { pages[index] = modesPage(place, from); changed(); } };
    }
    changed();
  };
  for (const mode of ["walk", "bike", "drive"] as const) {
    void findRoutes(from, pointOf(place), mode).then((routes) => {
      plan.routes[mode] = routes;
      plan.seconds[mode] = routes[0]!.durationSec;
    }, (error) => { plan.failed[mode] = toNavigateError(error); }).then(settled);
  }
  void transitSeconds(from, pointOf(place)).then((seconds) => { plan.seconds.transit = seconds; },
    (error) => { plan.failed.transit = toNavigateError(error); }).then(settled);
  const habit = lastMode();
  let order = rankModes({}, habit);
  const page: ListView = listPage(() => {
    if (!page.touched) order = rankModes(plan.seconds, habit);
    return order.map((mode) => modeRow(plan, mode));
  }, () => ({ title: place.name, detail: place.address }), { isPlanning: true });
  return page;
}

function modeRow(plan: Plan, mode: TravelMode): Row {
  const seconds = plan.seconds[mode];
  const error = plan.failed[mode];
  const base = { id: mode, icon: MODE_ICONS[mode], title: MODE_LABELS[mode] };
  if (mode === "transit") {
    // Apple not knowing a time says nothing about whether there is a bus.
    return { ...base, ...(seconds === undefined ? { value: error ? "" : "..." } : timeColumns(seconds)), run: () => showTransit(plan) };
  }
  const routes = plan.routes[mode];
  if (!routes || seconds === undefined) return { ...base, dim: true, value: error?.title ?? "..." };
  return { ...base, ...timeColumns(seconds), detail: formatDistance(routes[0]!.distanceMeters), run: () => showRoutes(plan, mode, routes) };
}

function timeColumns(seconds: number): Pick<Row, "value" | "valueDetail"> {
  return { value: formatDuration(seconds), valueDetail: formatTime(Date.now() + seconds * 1000) };
}

function showRoutes(plan: Plan, mode: RoadMode, routes: Route[]): void {
  const start = (route: Route): void => startTrip(plan.place, new RoadTrip(plan.place, mode, route, services));
  if (routes.length === 1) return start(routes[0]!);
  const fastest = routes.reduce((best, route) => (route.durationSec < best.durationSec ? route : best));
  const page = listPage(() => routes.map((route, index) => ({
    id: String(index), title: formatDuration(route.durationSec), detail: route.name,
    value: formatDistance(route.distanceMeters), valueDetail: route.tolls ? "Tolls" : route === fastest ? "Fastest" : "",
    run: () => start(route),
  })), () => ({
    title: plan.place.name,
    preview: (area) => {
      const { coordinates } = routes[page.list.selectedIndex ?? 0]!;
      if (canvas) paintWholeMap(canvas, area, { coordinates, alongMeters: 0, marks: [], position: plan.from });
    },
  }), { isPlanning: true });
  push(page);
}

function showTransit(plan: Plan): void {
  load(plan.place.name, async (busy) => {
    const trips = await planTransit(fixPoint(await currentFix(busy)), pointOf(plan.place));
    const fewest = Math.min(...trips.map((option) => option.changes));
    return listPage(() => trips.map((option, index) => ({
      id: String(index), icon: VEHICLE_ICONS[ridesOf(option)[0]!.vehicle],
      title: `${formatTime(option.departMs)} - ${formatTime(option.arriveMs)}`,
      detail: ridesOf(option).map((ride) => ride.line).join(" + "),
      value: formatDuration((option.arriveMs - option.departMs) / 1000),
      valueDetail: index > 0 && option.changes === fewest && trips[0]!.changes > fewest ? "Fewest changes" : tripSourceLabel(option),
      run: () => startTrip(plan.place, new TransitJourney(plan.place, option, services)),
    })), () => ({ title: plan.place.name, footer: TRANSIT_CREDIT }), { isPlanning: true });
  });
}

/** A trip is only as live as each of its rides. */
const tripSourceLabel = (option: TransitTrip): string => sourceLabel(ridesOf(option).find((ride) => !ride.live) ?? ridesOf(option)[0]!);
const ridesOf = (option: TransitTrip): RideLeg[] => option.legs.filter((leg): leg is RideLeg => leg.kind === "ride");

// ---------------------------------------------------------------------------
// The trip

function startTrip(place: Place, next: Trip): void {
  startSerial++;
  trip?.stop();
  trip = next;
  arrivedAtMs = 0;
  rememberMode(next.mode);
  // Saved places have their own rows on the home page.
  if (!findSavedDestinationByName(place.name)) {
    rememberRecentDestination({ name: place.name, place: place.address, longitude: place.longitude, latitude: place.latitude });
  }
  if (lastFix && isFresh(lastFix)) next.onFix(lastFix);
  showTrip();
}

function showTrip(): void {
  pages = [{ kind: "guidance" }];
  changed();
}

function endTrip(): void {
  startSerial++;
  trip?.stop();
  trip = null;
  pages = [homePage()];
  changed();
}

/** What can be done with the trip; ending it takes picking it here. */
function tripPage(): ListView {
  return listPage(() => {
    const rows: Row[] = [
      { id: "map", icon: "map", title: "Map", run: () => push({ kind: "map", isWhole: false, zoom: 0 }) },
      { id: "steps", icon: "list", title: "Steps", run: () => push(stepsPage()) },
    ];
    if (trip instanceof TransitJourney) {
      const journey = trip;
      const { kind } = journey.guidance();
      if (journey.hasGivenUp) rows.unshift({ id: "again", icon: "search", title: "Look again", run: () => { journey.lookAgain(); showTrip(); } });
      const title = kind === "wait" ? "I'm on board" : kind === "ride" ? "I got off" : kind === "turn" ? "I'm there" : null;
      if (title) rows.push({ id: "skip", icon: "check", title, run: () => { journey.skipStep(); showTrip(); } });
    }
    rows.push(
      { id: "new", icon: "search", title: "New destination", run: () => push(homePage()) },
      { id: "end", icon: "stop", title: "End route", run: endTrip },
    );
    return rows;
  }, () => ({ title: trip?.destination.name ?? "" }));
}

function stepsPage(): ListView {
  return listPage(() => (trip?.steps() ?? []).map(stepRow), () => ({ title: "" }));
}

function stepRow(step: StepRow, index: number): Row {
  const id = String(index);
  if (step.kind === "turn") return { id, turn: step.turn, title: step.label, value: formatDistance(step.meters) };
  if (step.kind === "walk") return { id, icon: "walk", title: step.label, detail: formatDistance(step.meters), value: formatDuration(step.seconds) };
  const { ride } = step;
  return {
    id, icon: VEHICLE_ICONS[step.vehicle], title: `${ride.line}  ${ride.headsign}`,
    detail: `${ride.fromName} - ${ride.stops[ride.stops.length - 1]!.name}`, value: formatTime(ride.departMs), valueDetail: sourceLabel(ride),
  };
}

// ---------------------------------------------------------------------------
// Where the wearer is

const isFresh = (fix: TrackedLocation): boolean => Date.now() - fix.timestampMs < FIX_MAX_AGE_MS;
const lastFixPoint = (): Point => fixPoint(lastFix!);

function receiveFix(fix: TrackedLocation): void {
  if (!lastFix || fix.timestampMs >= lastFix.timestampMs) lastFix = fix;
  if (!isFresh(fix)) return;
  locationProblem = null;
  for (const waiter of takeFixWaiters()) waiter.resolve(fix);
  trip?.onFix(fix);
  changed();
}

function currentFix(busy?: { hint: string }): Promise<TrackedLocation> {
  if (lastFix && isFresh(lastFix)) return Promise.resolve(lastFix);
  return new Promise((resolve, reject) => {
    const waiter: FixWaiter = { resolve, reject, settled() {}, timer: setTimeout(() => dropFixWaiter(waiter, new NavigateError("no-gps")), FIRST_FIX_TIMEOUT_MS) };
    fixWaiters.push(waiter);
    if (busy) busy.hint = "Finding where you are";
    changed();
    const slowTimer = setTimeout(() => {
      if (busy) busy.hint = "Still finding where you are. GPS can take a minute, and needs a view of the sky.";
      changed();
    }, SLOW_FIX_HINT_MS);
    waiter.settled = () => {
      clearTimeout(waiter.timer);
      clearTimeout(slowTimer);
    };
  }).then((fix) => {
    if (busy) busy.hint = "";
    return fix as TrackedLocation;
  });
}

function dropFixWaiter(waiter: FixWaiter, error: NavigateError): void {
  fixWaiters = fixWaiters.filter((other) => other !== waiter);
  waiter.settled();
  waiter.reject(error);
  changed();
}

function takeFixWaiters(): FixWaiter[] {
  const waiters = fixWaiters;
  fixWaiters = [];
  for (const waiter of waiters) waiter.settled();
  return waiters;
}

// ---------------------------------------------------------------------------
// What follows from the state: sensors, the display, the tray icon

function changed(): void {
  if (trip?.arrived && !arrivedAtMs) arrivedAtMs = Date.now();
  reconcileTracking();
  reconcileTicker();
  const top = topPage();
  heading.setEnabled(window !== null && window.foreground && screenOn && (top?.kind === "around" || (top?.kind === "map" && !top.isWhole)));
  reconcileScreen();
  reconcileTray();
  render();
}

function reconcileTracking(): void {
  const isUnderWay = trip !== null && !trip.arrived;
  const isVisible = window !== null && window.foreground && screenOn;
  const isWanted = isUnderWay || fixWaiters.length > 0
    || (isVisible && pages.some((page) => page.kind === "around" || (page.kind === "list" && page.isPlanning)));
  const activity = isUnderWay ? trip!.activity : "walk";
  if (!isWanted) {
    if (isTracking) tracker.stop();
    isTracking = false;
    locationProblem = null;
  } else if (isTracking) tracker.setActivity(activity);
  else if (!(isUnderWay && locationProblem)) {
    // A trip whose location was refused waits for the wearer to ask again.
    isTracking = true;
    tracker.start(LOCATION_INTERVAL_MS, activity);
  }
}

function reconcileTicker(): void {
  const isWanted = trip !== null && !trip.arrived;
  if (isWanted && !ticker) {
    ticker = setInterval(() => {
      trip?.tick();
      render();
    }, TICK_MS);
  } else if (!isWanted && ticker) {
    clearInterval(ticker);
    ticker = null;
  }
}

/**
 * Whether the display must not time out: with something to do right ahead in
 * any mode, and with a map in front on foot or by bike. By car the map goes
 * dark like everything else, until the next turn lights it up again.
 */
function reconcileScreen(): void {
  const top = topPage();
  const isMapInHand = top?.kind === "around" || (top?.kind === "map" && trip !== null && !trip.arrived && trip.activity !== "drive" && trip.activity !== "ride");
  const wanted = window !== null && (isMapInHand || (trip?.needsAttention() ?? false));
  if (wanted === keepsScreenOn) return;
  keepsScreenOn = wanted;
  if (window) post({ type: "set-keeps-screen-on", windowId: window.windowId, on: wanted });
}

/** The next thing to do stays in sight in every app. */
function reconcileTray(): void {
  const guidance = trip && !trip.arrived ? trip.guidance() : null;
  const key = !guidance ? "" : guidance.kind === "turn" ? guidance.turn : "ride" in guidance && guidance.ride ? guidance.ride.vehicle : "message";
  if (key === trayKey) return;
  trayKey = key;
  if (!guidance) return post({ type: "set-tray-icon", icon: null });
  const icon = new GrayImage(TRAY_ICON_SIZE, TRAY_ICON_SIZE, 0);
  if (guidance.kind === "turn") drawTurn(icon, 0, 0, TRAY_ICON_SIZE, guidance.turn, BRIGHT);
  else drawTravelIcon(icon, "ride" in guidance && guidance.ride ? VEHICLE_ICONS[guidance.ride.vehicle] : "compass", 0, 0, TRAY_ICON_SIZE, BRIGHT);
  const { width, height, pixels } = icon.withDrawsBaked();
  post({ type: "set-tray-icon", icon: { width, height, pixels: Array.from(pixels) } });
}

// ---------------------------------------------------------------------------
// The assistant's tools

async function handleTool(name: string, args: any): Promise<ToolResult> {
  switch (name) {
    case "start_route": {
      const query = String(args?.query ?? "").trim();
      if (!query) return { ok: false, error: "start_route requires a destination query" };
      const mode = TOOL_PROFILES[String(args?.profile ?? "")] ?? lastMode() ?? "drive";
      return { ok: true, content: await startForTool(query, mode) };
    }
    case "stop_route":
      if (!trip && !pendingStart && !fixWaiters.length) return { ok: true, content: "Navigation was not active." };
      cancelStart();
      if (trip) endTrip();
      else changed();
      return { ok: true, content: "Navigation stopped." };
    case "route_status":
      return { ok: true, content: describeTrip() };
    default:
      return { ok: false, error: `Unknown navigate tool: ${name}` };
  }
}

/**
 * start_route's answer. Locating the phone can outlast the tool's time budget
 * (see FIRST_FIX_TIMEOUT_MS), so past TOOL_FIX_WAIT_MS the answer says that
 * and the glasses show the wait, rather than the call timing out as though
 * navigation had failed.
 */
async function startForTool(query: string, mode: TravelMode): Promise<string> {
  let starting: Promise<string> | null = startByName(query, mode);
  const serial = startSerial;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const waitedLongEnough = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), TOOL_FIX_WAIT_MS); });
  try {
    const summary = await Promise.race([starting, waitedLongEnough]);
    if (summary !== null) return summary;
    if (serial !== startSerial || !fixWaiters.length) return await starting;
  } finally {
    if (timer) clearTimeout(timer);
  }
  load(query, async (busy) => {
    busy.hint = "Still finding where you are. GPS can take a minute, and needs a view of the sky.";
    // Trying again after a failure starts over.
    const attempt = starting ?? startByName(query, mode);
    starting = null;
    await attempt;
    return null;
  });
  return `The phone is still finding its location, which can take a minute. Navigation to "${query}" will start on the glasses by itself once it has a fix.`;
}

/** Give up on a route still being looked for, and on the position it waits for. */
function cancelStart(): void {
  startSerial++;
  pendingStart = 0;
  for (const waiter of takeFixWaiters()) waiter.reject(new NavigateError("cancelled"));
}

async function startByName(query: string, mode: TravelMode): Promise<string> {
  const serial = ++startSerial;
  pendingStart = serial;
  try {
    return await findAndStart(query, mode, serial);
  } finally {
    if (pendingStart === serial) pendingStart = 0;
  }
}

async function findAndStart(query: string, mode: TravelMode, serial: number): Promise<string> {
  const checkCurrent = (): void => { if (serial !== startSerial) throw new NavigateError("cancelled"); };
  const saved = findSavedDestinationByName(query);
  const places = saved ? [await resolveSaved(saved)] : await findPlaces(query, false);
  checkCurrent();
  const [place, ...others] = places as [Place, ...Place[]];
  const from = fixPoint(await currentFix());
  if (mode === "transit") {
    const [option] = await planTransit(from, pointOf(place));
    checkCurrent();
    startTrip(place, new TransitJourney(place, option!, services));
  } else {
    const [route] = await findRoutes(from, pointOf(place), mode);
    checkCurrent();
    startTrip(place, new RoadTrip(place, mode, route!, services));
  }
  if (window) post({ type: "focus-window", windowId: window.windowId });
  const named = ({ name, address }: Place): string => (address ? `${name} (${address})` : name);
  const alternatives = others.slice(0, 2).map(named).join("; ");
  return `Navigating to ${named(place)}, ${MODE_LABELS[mode].toLowerCase()}. ${describeTrip()}`
    + (alternatives ? ` Other matches: ${alternatives}. Call start_route with a more specific query to pick one of these instead.` : "");
}

function describeTrip(): string {
  if (!trip) return "Navigation is not active.";
  if (trip.arrived) return `Arrived at ${trip.destination.name}.`;
  return describeGuidance(trip.guidance());
}

function describeGuidance(guidance: Guidance): string {
  switch (guidance.kind) {
    case "turn":
      return `Next: ${TURN_LABELS[guidance.turn]}${guidance.label === TURN_LABELS[guidance.turn] ? "" : `, ${guidance.label},`} in ${formatDistance(guidance.meters)}. `
        + `${formatDistance(guidance.remainingMeters)} and ${formatDuration(guidance.remainingSec)} left, until ${formatTime(Date.now() + guidance.remainingSec * 1000)}.`
        + (guidance.ride ? ` Then ${describeRide(guidance.ride)}.` : "");
    case "wait":
      return `Waiting for ${describeRide(guidance.ride)}. Arriving ${formatTime(guidance.arriveMs)}.`;
    case "ride":
      return `On ${guidance.ride.line}: ${guidance.stopsLeft} stops until ${guidance.ride.stops[guidance.ride.stops.length - 1]!.name}${guidance.byClock ? ` (no GPS, ${clockLabel(guidance.ride).toLowerCase()})` : ""}. Arriving ${formatTime(guidance.arriveMs)}.`;
    case "message":
      return `${guidance.title}. ${guidance.hint}.`;
    case "arrived":
      return "Arrived.";
  }
}

const describeRide = (ride: RideLeg): string =>
  `${ride.vehicle} ${ride.line} toward ${ride.headsign} from ${ride.fromName} at ${formatTime(ride.departMs)} (${sourceLabel(ride)})`;

// ---------------------------------------------------------------------------
// Input

function handleInput(win: NavWindow, event: InputEvent, frameId: number): void {
  if (win.menu?.isOpen()) {
    void win.menu.handleInput(event)
      .catch((error) => console.error(`navigate menu input failed: ${error}`))
      .then(() => renderAndSubmit(win, frameId));
    return;
  }
  if (editor.isOpen) {
    if (event.type === "click" || event.type === "double-click") editor.finish(event.type === "click");
  } else if (event.type === "short-then-long-press") {
    windowMenu(win).open();
  } else if (event.type === "double-click") {
    if (trip?.arrived) endTrip();
    else if (!goBack()) {
      frameTimings.finishFrame(frameId, "discarded: navigate yielded focus");
      post({ type: "yield-focus", windowId: win.windowId });
      return;
    }
  } else if (event.type === "click") click();
  else if (event.type === "scroll-up" || event.type === "scroll-down") scroll(event.type === "scroll-down" ? 1 : -1);
  renderAndSubmit(win, frameId);
}

function click(): void {
  const page = topPage();
  switch (page?.kind) {
    case "list":
      syncList(page).selectedItem?.run?.();
      break;
    case "error":
      page.retry();
      break;
    case "guidance":
      if (trip?.arrived) endTrip();
      else if (locationProblem && locationProblem.code !== "open-phone") {
        locationProblem = null;
        changed();
      } else push(tripPage());
      break;
    case "map":
      page.isWhole = !page.isWhole;
      changed();
      break;
    default:
      break;
  }
}

function scroll(direction: -1 | 1): void {
  const page = topPage();
  if (page?.kind === "list") {
    page.touched = true;
    syncList(page).moveSelection(direction);
  } else if (page?.kind === "guidance" && trip && !trip.arrived) {
    push(direction > 0 ? stepsPage() : { kind: "map", isWhole: false, zoom: 0 });
  } else if (page?.kind === "around" || (page?.kind === "map" && !page.isWhole)) {
    page.zoom = Math.max(-ZOOM_LIMIT, Math.min(ZOOM_LIMIT, page.zoom - direction));
  }
}

/** Room for a name in the menu's "Forget ..." entry. */
const FORGET_NAME_WIDTH = 160;

function windowMenuItems(): MenuItem[] {
  const items: MenuItem[] = [];
  const closeAnd = (label: string, action: () => void): MenuItem => ({
    label,
    onSelect: (ctx) => {
      ctx.stack.clearToBase();
      action();
      changed();
    },
  });
  if (trip) items.push(closeAnd("End route", endTrip));
  items.push(submenuItem("Saved places", (ctx) => ctx.stack.push(new WindowMenuLayer("Saved places", editor.menuItems()))));
  items.push(enumSettingMenuItem(navigateDisplayLayoutSetting));
  items.push({
    label: navigateRememberRecentSetting.label,
    onSelect: () => { if (!navigateRememberRecentSetting.toggle()) clearRecentDestinations(); },
    render: ({ image, x, y, width, selected }) => drawToggleMenuItem(
      image, getDefaultSmallFont(), x, y, width, navigateRememberRecentSetting.label, navigateRememberRecentSetting.get(), selected,
      `setting:${navigateRememberRecentSetting.id}`),
  });
  const page = topPage();
  const recent = page?.kind === "list" ? page.forget?.() : null;
  if (recent) items.push(closeAnd(`Forget ${truncateText(getDefaultSmallFont(), recent.name, FORGET_NAME_WIDTH)}`, () => removeRecentDestination(recent)));
  if (loadRecentDestinations().length) items.push(closeAnd("Clear recent places", clearRecentDestinations));
  return items;
}

function windowMenu(win: NavWindow): WindowMenu {
  win.menu ??= new WindowMenu({
    windowId: win.windowId,
    post,
    title: () => win.title,
    items: () => windowMenuItems(),
    size: win.viewport,
    paintBase: () => paintContent(win),
    isFocused: () => win.focused,
  });
  return win.menu;
}

// ---------------------------------------------------------------------------
// Painting

/** The image being painted, for a list page's preview. */
let canvas: GrayImage | null = null;

function paintContent(win: NavWindow): GrayImage {
  const image = new GrayImage(win.viewport.width, win.viewport.height, 0);
  canvas = image;
  paintPage(image, win);
  canvas = null;
  return image;
}

function paintPage(image: GrayImage, win: NavWindow): void {
  const { viewport } = win;
  if (editor.isOpen) return paintMessage(image, viewport, editor.title, editor.value || "Type it on the phone, then click");
  const page = topPage();
  switch (page?.kind) {
    case "list":
      return paintListPage(image, viewport, page.head(), syncList(page), win.focused);
    case "busy":
      return locationProblem?.code === "open-phone"
        ? paintMessage(image, viewport, locationProblem.title, locationProblem.hint)
        : paintMessage(image, viewport, page.title, page.hint || "Searching");
    case "error":
      return paintMessage(image, viewport, page.error.title, page.error.hint);
    case "around":
      return paintAround(image, viewport, page.zoom);
    case "map":
      return paintTripMap(image, viewport, page.isWhole, page.zoom);
    case "guidance":
      if (!trip) return;
      if (locationProblem && !trip.arrived) return paintMessage(image, viewport, locationProblem.title, locationProblem.hint);
      return paintGuidance(image, viewport, trip.guidance(), trip.destination.name, Date.now());
    default:
  }
}

function paintAround(image: GrayImage, viewport: Viewport, zoom: number): void {
  if (!lastFix) return paintMessage(image, viewport, (locationProblem ?? new NavigateError("no-gps")).title, "");
  const { width, height } = viewport;
  const picture = streetMap.show({ center: fixPoint(lastFix), bearingDeg: 0, mode: "walk", zoom, width, height, path: [] });
  if (!picture) return paintMessage(image, viewport, "Loading map", "");
  image.bitBlt(picture, 0, 0);
  drawWearer(image, [width / 2, height / 2], heading.degrees ?? 0);
}

function paintTripMap(image: GrayImage, viewport: Viewport, isWhole: boolean, zoom: number): void {
  if (!trip) return;
  const line = trip.line();
  const { width, height } = viewport;
  const area = { x: 0, y: 0, width, height };
  if (isWhole) return paintWholeMap(image, area, line);
  const mode = trip.activity === "ride" ? "transit" : trip.activity;
  const center = line.position ?? line.coordinates[0];
  const picture = center && streetMap.isAvailable
    ? streetMap.show({ center, bearingDeg: followBearing(line), mode, zoom, width, height, path: line.coordinates })
    : null;
  if (picture) {
    image.bitBlt(picture, 0, 0);
    drawWearer(image, [width / 2, height / 2], heading.degrees === null ? 0 : heading.degrees - streetMap.bearingDeg);
  } else paintFollowMap(image, area, line, mode, zoom, heading.degrees);
  paintMapCaption(image, viewport, trip.guidance());
}

function render(): void {
  if (window?.foreground && screenOn) renderAndSubmit(window, 0);
}

function renderAndSubmit(win: NavWindow, inputFrameId: number): void {
  if (!win.foreground && inputFrameId === 0) return;
  const frameId = inputFrameId > 0 ? inputFrameId : frameTimings.startFrame(`render:${win.windowId}`);
  try {
    const paintStartedAtMs = Date.now();
    const planes = frameTimings.span(frameId, "paint", () => frameTimings.runWithFrame(frameId, () => windowMenu(win).paint()));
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
      buffer.buffer, win.surfaceId, 0, 0, image.width, image.height, fingerprint, paintMs, frameId,
      frameTimings.span(frameId, "prepareFrameDraws", () => prepareFrameDraws(draws)),
    );
    win.lastSubmittedFingerprint = fingerprint;
  } catch (error) {
    frameTimings.finishFrame(frameId, "discarded: navigate render failed");
    console.error(`navigate worker render failed: ${error}`);
  }
}
