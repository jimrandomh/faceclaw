import { getSshSecret, openSshChannel } from "../../native/ssh";
import { type SshChannel, type SshFailure } from "../../native/ssh-common";
import { loadConnections, parseSshConnectionString, type TerminalConnection } from "../terminal/connections";
import { sshPasswordSecretId } from "../terminal/ssh-password";
import { type AgentScripts } from "./agent-scripts";
import { feedCommand, FeedReader } from "./script-feed";

/** Between tries at a computer that is off. */
const RETRY_MS = 30_000;

/** The Terminal app's SSH computers whose identity the user has confirmed there. */
export function scriptComputers(): TerminalConnection[] {
  return loadConnections().filter((connection) =>
    connection.enabled && connection.hostKeys.length > 0 && parseSshConnectionString(connection.url) !== null);
}

type Computer = { channel: SshChannel | null; retry: ReturnType<typeof setTimeout> | null; reached: boolean; failed: boolean };

/**
 * Keeps the phone's copy of the computers' scripts up to date while it runs: one
 * channel to each computer, over the SSH connections the Terminal app saved.
 * Each computer is on its own, so one that is off holds up nothing.
 */
export class ScriptSync {
  private readonly computers = new Map<string, Computer>();
  /**
   * What a computer was asked with when it refused, by connection. It isn't
   * asked that way again, however often the list comes back: hosts lock out
   * whoever keeps failing, and Terminal logs in there too.
   */
  private readonly refused = new Map<string, string>();
  private running = false;

  constructor(
    private readonly scripts: AgentScripts,
    /** The scripts, or `offline`, changed. */
    private readonly onChange: () => void,
    private readonly log: (message: string) => void,
  ) {}

  /** Every computer was tried, and none answered. */
  get offline(): boolean {
    return this.computers.size > 0 && [...this.computers.values()].every((computer) => computer.failed && !computer.reached);
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const connections = scriptComputers();
    if (this.scripts.keepOnly(loadConnections().map((connection) => connection.id))) this.onChange();
    for (const connection of connections) this.connect(connection, { channel: null, retry: null, reached: false, failed: false });
  }

  stop(): void {
    this.running = false;
    for (const { channel, retry } of this.computers.values()) {
      channel?.close();
      if (retry) clearTimeout(retry);
    }
    this.computers.clear();
  }

  private connect(connection: TerminalConnection, computer: Computer): void {
    this.computers.set(connection.id, computer);
    const { user, host, port } = parseSshConnectionString(connection.url)!;
    const ended = (reason: string, retry: boolean) => {
      if (this.computers.get(connection.id) !== computer) return;
      this.log(`teleprompter: ${connection.id}: ${reason}`);
      const wasOffline = this.offline;
      Object.assign(computer, { channel: null, reached: false, failed: true });
      if (retry) computer.retry = setTimeout(() => this.connect(connection, computer), RETRY_MS);
      if (this.offline !== wasOffline) this.onChange();
    };
    const reader = new FeedReader({
      hasText: (sum) => this.scripts.hasText(sum),
      send: (line) => computer.channel?.send(line),
      onScripts: (scripts, texts) => {
        if (this.scripts.update(connection.id, scripts, texts)) this.onChange();
      },
    });
    try {
      const endpoint = { user, host, port, hostKeys: connection.hostKeys, password: getSshSecret(sshPasswordSecretId(connection.id)), useKey: true };
      const login = JSON.stringify(endpoint);
      if (this.refused.get(connection.id) === login) {
        computer.failed = true;
        return;
      }
      computer.channel = openSshChannel(
        endpoint,
        { type: "exec", command: feedCommand() },
        {
          onOpen: () => {
            const wasOffline = this.offline;
            computer.reached = true;
            if (wasOffline) this.onChange();
          },
          onText: (line) => {
            if (this.computers.get(connection.id) === computer) reader.line(line);
          },
          onClosed: () => ended("closed", true),
          onFailure: (failure) => {
            const retry = canRetry(failure);
            if (!retry) this.refused.set(connection.id, login);
            ended(failure.kind, retry);
          },
        },
      );
    } catch (error) {
      ended(String(error), true);
    }
  }
}

/** Not where the user has to act in the Terminal app first. */
function canRetry(failure: SshFailure): boolean {
  return failure.kind !== "auth" && failure.kind !== "hostkey-unknown" && failure.kind !== "hostkey-mismatch";
}
