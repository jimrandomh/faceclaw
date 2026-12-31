import type { Terminal as XtermTerminal } from "@xterm/headless";

// xterm-headless expects a few browser globals (navigator for platform
// sniffing, window for timer/scheduling lookups) that the NativeScript
// runtime doesn't define. Provide minimal stand-ins before the library is
// evaluated (hence require, not a hoisted import).
const runtimeGlobal = globalThis as any;
if (typeof runtimeGlobal.navigator === "undefined") {
  runtimeGlobal.navigator = {
    userAgent: "NativeScript",
    platform: "Android",
    language: "en",
    languages: ["en"],
  };
}
if (typeof runtimeGlobal.window === "undefined") {
  runtimeGlobal.window = runtimeGlobal;
}
if (typeof runtimeGlobal.self === "undefined") {
  runtimeGlobal.self = runtimeGlobal;
}
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { Terminal } = require("@xterm/headless") as typeof import("@xterm/headless");

const SGR_MOUSE = 1006;
const SHOW_CURSOR = 25;
const WHEEL_UP = 64;
const WHEEL_DOWN = 65;
const LEGACY_MOUSE_OFFSET = 32;
// sendInput is UTF-8. Keep legacy mouse coordinates in the single-byte range.
const LEGACY_MAX_COORDINATE = 0x7f - LEGACY_MOUSE_OFFSET;

/**
 * Headless terminal emulator for g2mirror streams: feed it the raw
 * VT100/xterm bytes from snapshot/output messages and read back the visible
 * text grid. Formatting (color/bold/inverse) is deliberately dropped for
 * now — we only mirror the text.
 */
export class TerminalEmulator {
  private readonly term: XtermTerminal;
  private sgrMouse = false;
  private showsCursor = true;
  private alternate = false;
  private pendingWrites = 0;

  constructor(
    readonly cols: number,
    readonly rows: number,
  ) {
    this.term = new Terminal({
      cols,
      rows,
      // Retain witnessed lines that scroll off the top; the archive covers
      // everything before this. Matches the wrapper's default history cap.
      scrollback: 10000,
      allowProposedApi: true,
    });
    // xterm exposes tracking in modes, but not the report encoding or whether
    // the cursor shows. Observe DECSET/DECRST in its parser so split and
    // combined sequences work too.
    for (const final of ["h", "l"]) {
      this.term.parser.registerCsiHandler({ prefix: "?", final }, (params) => {
        if (params.includes(SGR_MOUSE)) this.sgrMouse = final === "h";
        if (params.includes(SHOW_CURSOR)) this.showsCursor = final === "h";
        return false; // let xterm apply the modes
      });
    }
    this.term.parser.registerEscHandler({ final: "c" }, () => {
      this.sgrMouse = false;
      this.showsCursor = true;
      return false;
    });
    // A soft reset (DECSTR) shows the cursor again.
    this.term.parser.registerCsiHandler({ intermediates: "!", final: "p" }, () => {
      this.showsCursor = true;
      return false;
    });
  }

  /**
   * Apply terminal bytes. onProcessed fires once the emulator has actually
   * parsed them (xterm buffers writes internally), so schedule repaints there.
   */
  write(data: Uint8Array, onProcessed: (bufferChanged: boolean) => void): void {
    this.pendingWrites++;
    this.term.write(data, () => {
      this.pendingWrites--;
      const previous = this.alternate;
      this.alternate = this.term.buffer.active.type === "alternate";
      onProcessed(previous !== this.alternate);
    });
  }

  /** Read modes and splice history in wire order, even during a burst of output. */
  afterWrites(run: () => void): void {
    if (this.pendingWrites) this.term.write(new Uint8Array(0), run);
    else run();
  }

  dispose(): void {
    this.term.dispose();
  }

  /** Bytes for a scroll gesture owned by the app, or null to page local history. */
  scrollInput(direction: -1 | 1): string | null {
    // g2mirror can flatten an alternate screen into a normal-screen diff.
    // Tracking, independent of the active buffer, is what requests wheel input.
    const tracking = this.term.modes.mouseTrackingMode;
    if (tracking !== "none" && tracking !== "x10") {
      const button = direction < 0 ? WHEEL_UP : WHEEL_DOWN;
      // Glasses gestures have no pointer. Aim at the middle of the content.
      const x = Math.ceil(this.cols / 2);
      const y = Math.ceil(this.rows / 2);
      if (this.sgrMouse) return `\x1b[<${button};${x};${y}M`;
      const byte = (n: number) => String.fromCharCode(LEGACY_MOUSE_OFFSET + Math.min(n, LEGACY_MAX_COORDINATE));
      return `\x1b[M${byte(button)}${byte(x)}${byte(y)}`;
    }
    // The alternate buffer itself has no scrollback. Give pagers a page key.
    if (this.alternate) return direction < 0 ? "\x1b[5~" : "\x1b[6~";
    return null;
  }

  /** Keep witnessed normal scrollback accessible above either live screen. */
  bufferLength(): number {
    return this.term.buffer.normal.length;
  }

  /** Text of buffer line `index` (0 = oldest retained), trailing space trimmed. */
  lineAt(index: number): string {
    const { normal, active } = this.term.buffer;
    const line = index < normal.baseY ? normal.getLine(index) : active.getLine(index - normal.baseY + active.baseY);
    return line ? line.translateToString(true) : "";
  }

  /** Cursor row as an absolute buffer index (baseY + cursorY). */
  cursorRow(): number {
    return this.term.buffer.normal.baseY + this.term.buffer.active.cursorY;
  }

  cursorCol(): number {
    return this.term.buffer.active.cursorX;
  }

  /** DECTCEM: whether the program shows the cursor. */
  cursorVisible(): boolean {
    return this.showsCursor;
  }

  /** DECCKM: the session asked for application cursor keys (ESC O A rather than ESC [ A). */
  applicationCursorKeys(): boolean {
    return this.term.modes.applicationCursorKeysMode;
  }
}
