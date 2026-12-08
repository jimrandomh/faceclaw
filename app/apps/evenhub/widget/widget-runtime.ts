/**
 * The live side of an installed app's widget: what its containers hold now,
 * and the data requests that keep that current.
 *
 * A widget asks for data only while something holds it (`retain`): a board
 * that is showing its card, its Expanded window, or the keeper below for a
 * card that is on the Glanceboard. While held it asks once per the
 * manifest's interval, measured from the end of the last request, so
 * requests never overlap. A failed request leaves the last data showing.
 * The last answer is kept in a file beside the package, so a card has
 * something to show the moment Faceclaw starts.
 *
 * Settings come from the app's local storage, which its WebView writes; a
 * write is followed by a fresh request.
 */
import { getGlassesPresence, onGlassesPresenceChanged } from "../../../g2/glasses-presence";
import { readTextFile, writeBinaryFile } from "../../../native/file-access";
import { onAnySettingChanged } from "../../../ui/dashboard-settings";
import { fetchTextWithUserAgent } from "../../../util/http";
import { glanceChoicesInUse } from "../../glanceboard/configuration";
import { utf8Encode } from "../ehpk";
import {
  getInstalledEvenHubApp,
  installedEvenHubWidgetDataPath,
  readInstalledEvenHubWidgetFiles,
  type InstalledEvenHubApp,
} from "../installed-apps";
import { onEvenHubStorageChanged, readEvenHubStorage } from "../local-storage";
import { evenCardPackageId } from "./cards";
import { bindWidget, buildWidgetRequest, mapWidgetResponse, resolveWidgetConfig, truncateUtf8, type WidgetConfig } from "./widget-bindings";
import { parseEvenHubWidget, type EvenHubWidget } from "./widget-manifest";

/** A data request's limits: how long it may take, and how large its answer may be. */
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 256 * 1024;

/** How long after the app's last settings write the widget asks again: apps save several keys in a row. */
const SETTINGS_SETTLE_MS = 1000;

const MS_PER_SECOND = 1000;

/** The file a widget's last answer is kept in. */
type StoredData = {
  /** The request that got it; data for other settings is not shown. */
  request: string;
  fetchedAt: number;
  /** The answer's mapped fields. */
  data: Record<string, unknown>;
};

export class WidgetRuntime {
  private bound: Record<string, string>;
  /** When data was last asked for (or, at startup, when the stored data was fetched); 0 for never. */
  private lastAttemptAt = 0;
  private fetching = false;
  private holders = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private settleTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private stored = "";
  private readonly listeners = new Set<() => void>();

  constructor(private readonly app: InstalledEvenHubApp, readonly widget: EvenHubWidget) {
    const config = this.config();
    const saved = this.readStored();
    if (saved && saved.request === this.requestKey(config)) {
      this.lastAttemptAt = saved.fetchedAt;
      this.bound = bindWidget(widget, saved.data, config.values);
    } else {
      this.bound = this.defaultValues(config);
    }
  }

  /** What each bound container holds, by name (widget-bindings.ts bindWidget). */
  get values(): Readonly<Record<string, string>> {
    return this.bound;
  }

  /** Called whenever `values` changes. Returns an unsubscribe. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Keep the data current until the returned release is called. */
  retain(): () => void {
    this.holders++;
    if (this.holders === 1) this.schedule();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.holders--;
      if (this.holders === 0) this.cancelTimer();
    };
  }

  /** Ask for data now rather than when the interval is up. */
  refresh(): void {
    this.cancelTimer();
    void this.fetch();
  }

  /** The app saved a setting: once its writes settle, show what the new settings give and ask again. */
  settingsChanged(): void {
    if (this.settleTimer) clearTimeout(this.settleTimer);
    this.settleTimer = setTimeout(() => {
      this.settleTimer = null;
      if (this.disposed) return;
      this.lastAttemptAt = 0;
      if (this.holders > 0) this.refresh();
    }, SETTINGS_SETTLE_MS);
  }

  dispose(): void {
    this.disposed = true;
    this.cancelTimer();
    if (this.settleTimer) clearTimeout(this.settleTimer);
    this.listeners.clear();
  }

  private config(): WidgetConfig {
    return resolveWidgetConfig(this.widget, (key) => readEvenHubStorage(this.app.packageId, key));
  }

  /** What identifies a request's answer: the request itself, or null while a required setting is missing. */
  private requestKey(config: WidgetConfig): string | null {
    if (config.missing.length) return null;
    const request = buildWidgetRequest(this.widget, config.values);
    return `${request.method} ${request.url} ${request.body ?? ""}`;
  }

  private defaultValues(config: WidgetConfig): Record<string, string> {
    return bindWidget(this.widget, mapWidgetResponse(this.widget, this.widget.defaultResponse), config.values);
  }

  private show(bound: Record<string, string>): void {
    if (JSON.stringify(bound) === JSON.stringify(this.bound)) return;
    this.bound = bound;
    for (const listener of Array.from(this.listeners)) listener();
  }

  private cancelTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Ask when the interval since the last request is up: at once, if it already is. */
  private schedule(): void {
    this.cancelTimer();
    if (this.disposed || this.holders === 0) return;
    const due = this.lastAttemptAt + this.widget.request.intervalSeconds * MS_PER_SECOND;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.fetch();
    }, Math.max(0, due - Date.now()));
  }

  private async fetch(): Promise<void> {
    if (this.fetching || this.disposed) return;
    this.fetching = true;
    try {
      const config = this.config();
      if (config.missing.length) {
        // No request without the required settings: back to the default data.
        this.show(this.defaultValues(config));
        return;
      }
      const request = buildWidgetRequest(this.widget, config.values);
      const response = await fetchTextWithUserAgent(request.url, {
        method: request.method,
        headers: {
          Accept: "application/json",
          "X-EvenHub-Plugin-Version": this.app.version,
          ...(request.body === null ? {} : { "Content-Type": "application/json; charset=utf-8" }),
        },
        body: request.body ?? undefined,
        timeoutMs: REQUEST_TIMEOUT_MS,
        // A POST's redirect is not followed.
        dontFollowRedirects: request.method === "POST",
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const text = await response.text();
      if (truncateUtf8(text, MAX_RESPONSE_BYTES).length !== text.length) throw new Error(`response over ${MAX_RESPONSE_BYTES} bytes`);
      const data = mapWidgetResponse(this.widget, JSON.parse(text));
      if (this.disposed) return;
      this.show(bindWidget(this.widget, data, config.values));
      this.writeStored({ request: this.requestKey(config)!, fetchedAt: Date.now(), data });
    } catch (error) {
      console.warn(`evenhub: ${this.app.packageId}: widget data request failed: ${error instanceof Error ? error.message : error}`);
    } finally {
      this.fetching = false;
      this.lastAttemptAt = Date.now();
      this.schedule();
    }
  }

  private readStored(): StoredData | null {
    const text = readTextFile(installedEvenHubWidgetDataPath(this.app.packageId));
    if (!text) return null;
    try {
      const saved = JSON.parse(text) as StoredData;
      if (typeof saved?.request !== "string" || typeof saved.fetchedAt !== "number" || !saved.data || typeof saved.data !== "object") return null;
      this.stored = JSON.stringify({ request: saved.request, data: saved.data });
      return saved;
    } catch {
      return null;
    }
  }

  /** Written only when the answer differs from the one on disk: most refreshes bring the same data. */
  private writeStored(saved: StoredData): void {
    const content = JSON.stringify({ request: saved.request, data: saved.data });
    if (content === this.stored) return;
    if (writeBinaryFile(installedEvenHubWidgetDataPath(this.app.packageId), utf8Encode(JSON.stringify(saved)))) this.stored = content;
  }
}

/** The runtime of each package asked for, with the install it was built from. */
const runtimes = new Map<string, { installedAt: string; runtime: WidgetRuntime | null }>();

/**
 * The runtime of an installed package's widget; null when the package is
 * gone or has no widget. A reinstall or an update gets a new one, and the
 * old one stops.
 */
export function widgetRuntime(packageId: string): WidgetRuntime | null {
  const app = getInstalledEvenHubApp(packageId);
  const known = runtimes.get(packageId);
  if (known && known.installedAt === app?.installedAt) return known.runtime;
  known?.runtime?.dispose();
  runtimes.delete(packageId);
  if (!app?.widget) return null;
  let runtime: WidgetRuntime | null = null;
  try {
    const files = readInstalledEvenHubWidgetFiles(packageId);
    if (files) runtime = new WidgetRuntime(app, parseEvenHubWidget(files.manifest, files.layout));
  } catch (error) {
    console.warn(`evenhub: ${packageId}: widget unusable: ${error instanceof Error ? error.message : error}`);
  }
  runtimes.set(packageId, { installedAt: app.installedAt, runtime });
  return runtime;
}

onEvenHubStorageChanged((packageId) => runtimes.get(packageId)?.runtime?.settingsChanged());

/**
 * Keep the card on the Glanceboard current between showings, so a glance
 * shows data no older than the widget's interval rather than whatever the
 * last glance fetched. Only while the glasses are connected: nothing can
 * show the board otherwise. Call once, at startup.
 */
export function keepGlanceboardCardsCurrent(): void {
  const held = new Map<WidgetRuntime, () => void>();
  const update = () => {
    const wanted = new Set<WidgetRuntime>();
    if (getGlassesPresence().connected) {
      for (const choice of glanceChoicesInUse()) {
        const packageId = evenCardPackageId(choice);
        const runtime = packageId ? widgetRuntime(packageId) : null;
        if (runtime) wanted.add(runtime);
      }
    }
    for (const [runtime, release] of held) {
      if (wanted.has(runtime)) continue;
      release();
      held.delete(runtime);
    }
    for (const runtime of wanted) if (!held.has(runtime)) held.set(runtime, runtime.retain());
  };
  onAnySettingChanged(update);
  onGlassesPresenceChanged(update);
  update();
}
