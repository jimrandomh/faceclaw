import type { G2MirrorHistoryReply } from "./terminal-client";
import type { TerminalEmulator } from "./terminal-emulator";

const HISTORY_PAGE = 200;
// g2mirror clamps "before" to its current next index. This asks for the
// newest page without re-viewing (which would resize/reset the remote app).
const LATEST = Number.MAX_SAFE_INTEGER;

/**
 * The archive ends at 'next'. For raw streams (tmux), xterm's entire buffer
 * follows it. g2mirror sends screen diffs: a redraw can replace many lines
 * without a single linefeed, so splice only the live grid onto its archive.
 */
export class TerminalScrollback {
  private next = 0;
  private oldest = 0;
  private screenDiffs = false;
  private tailDirty = false;
  // Indexed by absolute line so a new tail after a burst of output needn't
  // be contiguous with an older page the user is still reading.
  private readonly archive = new Map<number, string>();
  private inFlight: number | null = null;
  // Desired absolute line, even if not loaded yet. Null follows the live grid.
  private top: number | null = null;
  private pendingMove = 0;
  private frozenScreen: string[] | null = null;

  constructor(
    private readonly emulator: TerminalEmulator,
    private readonly rows: number,
    private readonly request: (before: number, limit: number) => void,
  ) {}

  reset(next: number, oldest: number, source: "archive" | "local" = "local"): void {
    this.follow();
    this.archive.clear();
    this.inFlight = null;
    this.next = next;
    this.oldest = oldest;
    this.screenDiffs = source === "archive";
    this.tailDirty = false;
    this.fetchMissing();
  }

  output(): void {
    if (this.screenDiffs) this.tailDirty = true;
  }

  following(): boolean {
    return this.top === null && !this.pendingMove;
  }

  follow(): void {
    this.top = null;
    this.pendingMove = 0;
    this.frozenScreen = null;
  }

  private bufferStart(): number {
    return this.screenDiffs ? this.next - (this.emulator.bufferLength() - this.emulator.rows) : this.next;
  }

  private bottom(): number {
    const length = this.screenDiffs ? this.emulator.rows : this.emulator.bufferLength();
    return Math.max(this.oldest, this.next + length - this.rows);
  }

  page(direction: -1 | 1): void {
    const move = direction * Math.max(1, this.rows - 1);
    if (this.following() && direction > 0) return;
    // Only refresh on demand. Keep gestures (including reversals) while a
    // previous page or the new tail is in flight.
    const reachesScreen = this.top === null || this.top + move + this.rows > this.next;
    if (this.pendingMove || (this.tailDirty && reachesScreen)) {
      this.pendingMove += move;
      if (this.pendingMove) this.fetchMissing();
      return;
    }
    this.move(move);
    this.fetchMissing();
  }

  private move(delta: number): void {
    const bottom = this.bottom();
    const target = Math.max(this.oldest, (this.top ?? bottom) + delta);
    if (target >= bottom) {
      this.follow();
      return;
    }
    this.top = target;
    // Hold the overlap with the live grid still as further diffs arrive.
    if (this.screenDiffs && !this.frozenScreen) {
      const base = this.emulator.bufferLength() - this.emulator.rows;
      this.frozenScreen = Array.from({ length: this.emulator.rows }, (_, i) => this.emulator.lineAt(base + i));
    }
  }

  private fetchMissing(): void {
    if (this.inFlight !== null) return;
    if (this.pendingMove) {
      this.inFlight = LATEST;
    } else {
      // Fetch the visible lines and prefetch a screen above them. Short,
      // byte-limited replies may take several requests to fill a screen.
      const top = this.top ?? this.bottom();
      const first = Math.max(this.oldest, top - this.rows);
      for (let i = Math.min(this.next, top + this.rows) - 1; i >= first; i--) {
        if (!this.archive.has(i)) {
          this.inFlight = i + 1;
          break;
        }
      }
    }
    if (this.inFlight !== null) this.request(this.inFlight, HISTORY_PAGE);
  }

  history(reply: G2MirrorHistoryReply): void {
    const before = this.inFlight;
    this.inFlight = null;
    if (before === null || reply.failed) {
      this.pendingMove = 0;
      return;
    }
    if (before === LATEST) this.next = reply.next;
    // The server can have evicted even the snapshot's last archived line.
    // It cannot evict lines we still hold in the local emulator.
    const oldest = Math.min(this.next, reply.oldest);
    if (oldest > this.oldest) {
      this.oldest = oldest;
      for (const i of this.archive.keys()) if (i < this.oldest) this.archive.delete(i);
      if (this.top !== null && this.top < oldest) this.move(0);
    }
    const end = before === LATEST ? this.next : before;
    if (end > this.oldest && (!reply.lines.length || reply.start + reply.lines.length !== end)) {
      // Don't spin on a capture that didn't cover the requested line.
      this.pendingMove = 0;
      return;
    }
    reply.lines.forEach((line, i) => this.archive.set(reply.start + i, line));
    if (before === LATEST) {
      this.tailDirty = false;
      this.frozenScreen = null;
      const move = this.pendingMove;
      this.pendingMove = 0;
      if (move || this.top !== null) this.move(move);
    }
    this.fetchMissing();
  }

  /** Keep showing the loaded portion until a requested page arrives. */
  viewport() {
    const bottom = this.bottom();
    const wanted = Math.min(this.top ?? bottom, bottom);
    let top = wanted;
    if (top < this.next && !this.archive.has(top)) {
      top = Math.min(bottom, this.next);
      for (const i of this.archive.keys()) {
        if (i >= wanted && i < top) top = i;
      }
    }
    const bufferStart = this.bufferStart();
    return {
      top, bottom, oldest: this.oldest,
      cursor: bufferStart + this.emulator.cursorRow() - top,
      line: (row: number) => {
        const index = top + row;
        if (index < this.next) return this.archive.get(index) ?? "";
        return this.frozenScreen?.[index - this.next] ?? this.emulator.lineAt(index - bufferStart);
      },
    };
  }
}
