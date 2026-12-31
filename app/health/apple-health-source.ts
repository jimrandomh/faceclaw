import { appleHealthSnapshot, type AppleHealthRead } from "./apple-health";
import { HEALTH_DAYS, type HealthSnapshot } from "./health-snapshot";
import type { HealthPhase, HealthSource } from "./health-source";

/** FaceclawHealth (App_Resources/iOS/src/FaceclawHealth.h), and a place to keep the last read. */
export type AppleHealthBridge = {
  onChange(listener: () => void): void;
  accessState(done: (state: string) => void): void;
  /** Returns whether the question shows now; else it does once the app is opened on the phone. */
  requestAccess(done: (error: string) => void): boolean;
  cancelRequest(): void;
  setWatching(watching: boolean): void;
  read(days: number, done: (json: string, error: string) => void): void;
  loadCopy(): string | null;
  saveCopy(json: string): void;
};

/** While someone looks, read again this often; Health also tells of new readings in between. */
const REFRESH_MS = 60_000;
/** A walk brings new readings all the time: this far apart is often enough to read them. */
const MIN_READ_GAP_MS = 10_000;
/** With nobody looking, keep the copy no older than this whenever the phone is unlocked. */
const IDLE_READ_GAP_MS = 5 * 60_000;
/** A read that never answers (the app was suspended halfway) is given up. */
const READ_TIMEOUT_MS = 20_000;
/** FaceclawHealth.m's ERROR_LOCKED. */
const LOCKED = "locked";

/**
 * Apple Health through the phone. iOS closes Health a while after the phone
 * locks, which is how it mostly is while the glasses are worn, so the last
 * read is kept on the phone and shown with its age until it can be read again.
 */
export class AppleHealthSource implements HealthSource {
  private readonly listeners = new Set<() => void>();
  private read: AppleHealthRead | null = null;
  private access: "unknown" | "ask" | "asked" | "unsupported" = "unknown";
  private request: "asking" | "open-phone" | null = null;
  private isLocked = false;
  private failed = false;
  /** Tells a read's answer from one given up on. */
  private reading = 0;
  private readSerial = 0;
  private lastReadAtMs = Number.NEGATIVE_INFINITY;
  private pending: ReturnType<typeof setTimeout> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private shaped: { read: AppleHealthRead; day: number; snapshot: HealthSnapshot } | null = null;

  constructor(private readonly bridge: AppleHealthBridge) {
    this.read = parseRead(bridge.loadCopy());
    bridge.onChange(() => this.changed());
    this.checkAccess();
  }

  phase(): HealthPhase {
    if (this.request) return this.request;
    if (this.access === "unsupported" || this.access === "ask") return this.access;
    if (this.read) return "ready";
    if (this.isLocked) return "locked";
    return this.failed ? "error" : "loading";
  }

  locked(): boolean {
    return this.isLocked;
  }

  snapshot(nowMs: number): HealthSnapshot | null {
    const { read } = this;
    if (!read) return null;
    const day = new Date(nowMs).setHours(0, 0, 0, 0);
    if (this.shaped?.read !== read || this.shaped.day !== day) this.shaped = { read, day, snapshot: appleHealthSnapshot(read, nowMs) };
    return this.shaped.snapshot;
  }

  requestAccess(): void {
    if (this.request === "asking") return;
    const showing = this.bridge.requestAccess((error) => {
      if (error) console.warn(`health access: ${error}`);
      this.request = null;
      this.checkAccess();
      this.notify();
    });
    this.request = showing ? "asking" : "open-phone";
    this.notify();
  }

  watch(onChange: () => void): () => void {
    this.listeners.add(onChange);
    if (this.listeners.size === 1) {
      this.bridge.setWatching(true);
      this.timer = setInterval(() => this.checkAccess(), REFRESH_MS);
      this.checkAccess();
    }
    return () => {
      if (!this.listeners.delete(onChange) || this.listeners.size > 0) return;
      this.bridge.setWatching(false);
      if (this.timer !== null) clearInterval(this.timer);
      this.timer = null;
      // Nobody is waiting for the question any more; opening the app later shouldn't spring it.
      if (this.request === "open-phone") {
        this.bridge.cancelRequest();
        this.request = null;
      }
    };
  }

  private changed(): void {
    // Not known yet, or not asked: only the wearer's answer, given in the app, can change that.
    if (this.access === "asked") this.refresh();
    else this.checkAccess();
  }

  /** The wearer may be asked again after an update that reads something more. */
  private checkAccess(): void {
    this.bridge.accessState((state) => {
      if (state === LOCKED) {
        this.isLocked = true;
      } else {
        const access = state === "ask" || state === "asked" ? state : "unsupported";
        const before = this.access;
        this.access = access;
        if (access === "asked") this.refresh();
        if (access === before) return;
      }
      this.notify();
    });
  }

  private refresh(): void {
    if (this.reading || this.pending !== null) return;
    const gap = this.listeners.size > 0 ? MIN_READ_GAP_MS : IDLE_READ_GAP_MS;
    const wait = this.lastReadAtMs + gap - Date.now();
    if (wait <= 0) {
      this.startRead();
    } else if (this.listeners.size > 0) {
      this.pending = setTimeout(() => {
        this.pending = null;
        this.refresh();
      }, wait);
    }
  }

  private startRead(): void {
    const serial = ++this.readSerial;
    this.reading = serial;
    const timeout = setTimeout(() => { if (this.reading === serial) this.reading = 0; }, READ_TIMEOUT_MS);
    this.bridge.read(HEALTH_DAYS, (json, error) => {
      clearTimeout(timeout);
      if (this.reading !== serial) return;
      this.reading = 0;
      this.isLocked = error === LOCKED;
      const read = error ? null : parseRead(json);
      this.failed = !read && !this.isLocked;
      if (read) {
        this.read = read;
        this.bridge.saveCopy(json);
      } else if (this.failed) {
        console.warn(`health read: ${error || "unreadable"}`);
      }
      // A locked phone says nothing until it is unlocked; that alone must read at once.
      this.lastReadAtMs = read ? Date.now() : Number.NEGATIVE_INFINITY;
      this.notify();
    });
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener();
  }
}

function parseRead(json: string | null): AppleHealthRead | null {
  if (!json) return null;
  try {
    const read = JSON.parse(json) as AppleHealthRead | null;
    return Number.isFinite(read?.readAtMs) ? read : null;
  } catch {
    return null;
  }
}
