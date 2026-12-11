import { homeAssistantTokenSetting, homeAssistantUrlSetting } from "../../ui/dashboard-settings";
import { fetchTextWithUserAgent } from "../../util/http";
import {
  errorFromStatus,
  HA_API_PATH,
  HA_SNAPSHOT_TEMPLATE,
  parseConversationReply,
  parseSnapshot,
  type HaDevice,
  type HaError,
  type HaReply,
  type HaTapAction,
} from "./ha-model";

/** Shorter than the assistant's 10 s tool timeout, so a slow server reports as unreachable. */
const REQUEST_TIMEOUT_MS = 8000;
/** Home Assistant's own assistant can take a while to think; the tool allows longer for it. */
const CONVERSATION_TIMEOUT_MS = 15000;

/** Flat, because the app builds without strictNullChecks: read `value` when `error` is null. */
export type HaResult<T> = { value: T | null; error: HaError | null };

export type HaSnapshot = {
  devices: HaDevice[];
  /** Why the last refresh failed, or null. */
  error: HaError | null;
  /** Whether a refresh has finished since the app started. */
  loaded: boolean;
  /** Changes whenever the snapshot does. */
  version: number;
};

/** Reads and controls Home Assistant over its REST API, and keeps the last device list for the screens and tools. */
class HomeAssistant {
  private devices: HaDevice[] = [];
  private error: HaError | null = null;
  private loaded = false;
  private version = 0;
  private inFlight: Promise<void> | null = null;
  private refreshAgain = false;
  private readonly listeners = new Set<() => void>();

  /** Identifies the URL and token in use, so a caller can tell when they changed. */
  configKey(): string {
    return `${homeAssistantUrlSetting.get()}\n${homeAssistantTokenSetting.get()}`;
  }

  snapshot(): HaSnapshot {
    return { devices: this.devices, error: this.error, loaded: this.loaded, version: this.version };
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Fetch the device list. A call while one is running makes it run once more, so it never returns older data. */
  refresh(): Promise<void> {
    if (this.inFlight) {
      this.refreshAgain = true;
      return this.inFlight;
    }
    this.inFlight = (async () => {
      do {
        this.refreshAgain = false;
        await this.load();
      } while (this.refreshAgain);
    })().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  /** Run the service a tap means. Returns why it failed, or null. */
  async runService(action: HaTapAction, entityId: string): Promise<HaError | null> {
    const result = await this.post(`/services/${action.domain}/${action.service}`, { entity_id: entityId }, REQUEST_TIMEOUT_MS);
    return result.error;
  }

  /** Send one sentence to Home Assistant's assistant. */
  async converse(text: string): Promise<HaResult<HaReply>> {
    const result = await this.post("/conversation/process", { text }, CONVERSATION_TIMEOUT_MS);
    if (result.error) return { value: null, error: result.error };
    const reply = parseConversationReply(result.value!);
    return reply ? { value: reply, error: null } : { value: null, error: "bad-reply" };
  }

  private async load(): Promise<void> {
    const result = await this.post("/template", { template: HA_SNAPSHOT_TEMPLATE }, REQUEST_TIMEOUT_MS);
    let error = result.error;
    let devices = this.devices;
    if (!error) {
      const parsed = parseSnapshot(result.value!);
      if (parsed) devices = parsed;
      else error = "bad-reply";
    }
    // A flaky network keeps the last list on screen; a missing or rejected login must not.
    if (error === "not-configured" || error === "unauthorized") devices = [];
    this.devices = devices;
    this.error = error;
    this.loaded = true;
    this.version++;
    for (const listener of [...this.listeners]) listener();
  }

  private async post(path: string, body: object, timeoutMs: number): Promise<HaResult<string>> {
    const baseUrl = homeAssistantUrlSetting.get();
    const token = homeAssistantTokenSetting.get();
    if (!baseUrl || !token) return { value: null, error: "not-configured" };
    try {
      const response = await fetchTextWithUserAgent(`${baseUrl}${HA_API_PATH}${path}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        timeoutMs,
      });
      const error = errorFromStatus(response.status);
      if (error) return { value: null, error };
      return { value: await response.text(), error: null };
    } catch {
      return { value: null, error: "unreachable" };
    }
  }
}

export const homeAssistant = new HomeAssistant();
