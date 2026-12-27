import type {
  G2MirrorHistoryReply,
  G2MirrorPhase,
  G2MirrorSession,
  G2MirrorState,
  SnapshotListener,
  TerminalDataListener,
} from "../../native/terminal-session-types";

export type ClaudeOptions = {
  /** Folder on the host to start in: absolute, or under the home folder; "" for the home folder. */
  folder: string;
  /** Run without Claude Code's permission prompts. */
  skipPermissions: boolean;
};

/**
 * What the Terminal worker needs from a session backend. G2MirrorClient (a
 * g2mirror server, directly or tunnelled over SSH) and TmuxClient (tmux
 * control mode over SSH) both provide it. The model is g2mirror's: a client
 * starts "connecting", reaches "connected" (it can list and launch sessions,
 * and reports bells/activity/titles for them), and can then attach to one
 * session, view it (snapshot + live output), page its scrollback, and type
 * into it.
 */
export interface TerminalClient {
  state(): G2MirrorState;
  onStateChange(listener: (state: G2MirrorState) => void): () => void;
  /** Raw VT100/xterm bytes to feed the emulator. Snapshot implies reset-first. */
  onTerminalData(listener: TerminalDataListener): () => void;
  onSessionAttached(listener: (command: string) => void): () => void;
  onSessionDetached(listener: (reason: string) => void): () => void;
  onBell(listener: (socket: string, lastBellAtMs: number) => void): () => void;
  onActivity(listener: (socket: string, lastOutputAtMs: number) => void): () => void;
  onTitle(listener: (socket: string, title: string) => void): () => void;
  /** Fired after a snapshot's terminal data, with its scrollback splice point. */
  onSnapshot(listener: SnapshotListener): () => void;
  onHistoryLines(listener: (reply: G2MirrorHistoryReply) => void): () => void;
  setViewport(cols: number, rows: number): void;
  start(): void;
  stop(): void;
  listSessions(): void;
  launchSession(preset: string): Promise<string>;
  /** Start a session running Claude Code. Only tmux hosts can: a g2mirror server runs just its own presets. */
  launchClaude?(options: ClaudeOptions): Promise<string>;
  /** End what runs in a session. Only tmux hosts can: g2mirror's protocol has no message for it. */
  endSession?(socket: string): Promise<void>;
  connectSession(socket: string): void;
  disconnectSession(): void;
  view(): void;
  unview(): void;
  requestHistory(before: number, limit?: number): void;
  sendInput(text: string): void;
  submitInput(text: string): void;
}

export type { G2MirrorHistoryReply, G2MirrorPhase, G2MirrorSession, G2MirrorState, SnapshotListener, TerminalDataListener };
