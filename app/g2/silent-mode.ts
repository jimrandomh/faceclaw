import { onAnySettingChanged, silentModeSetting } from "../ui/dashboard-settings";
import { shell } from "../ui/shell/shell";

/**
 * The glasses take a few seconds to settle into their silent mode and ignore
 * being told to leave it until then (g2protocol SILENT_ENTRY_MS), so ask until
 * they report it off.
 */
const RELEASE_RETRY_MS = 1000;
const RELEASE_TRIES = 15;

/**
 * Silent mode belongs to the phone app (Shell.setSilentMode); the glasses only
 * report the gesture for it. Holding both sides puts them in a silent mode of
 * their own, in which they refuse our page and all input, so nothing could say
 * there that it is on. Each time they report entering it, silent mode flips
 * here and they are told to leave theirs.
 */
export class SilentModeLink {
  /** What the glasses last reported of their own silent mode; null before a session's first report. */
  private glassesSilent: boolean | null = null;
  private releaseTimer: ReturnType<typeof setTimeout> | null = null;
  private triesLeft = 0;

  constructor(private readonly host: {
    /** Tell the glasses to leave their own silent mode; does nothing without a session. */
    release: () => void;
    log: (line: string) => void;
  }) {
    shell.setSilentMode(silentModeSetting.get(), false);
    // The switches in the glasses' Settings and in the phone app just write the setting.
    onAnySettingChanged(() => this.apply());
  }

  report(silent: boolean): void {
    if (silent === this.glassesSilent) return;
    const before = this.glassesSilent;
    this.glassesSilent = silent;
    this.host.log(`glasses report silent mode ${silent ? "on" : "off"}`);
    if (silent) {
      // Already on as the session starts: that is how the wearer left them, not a gesture now.
      this.set(before === null || !shell.isSilentMode());
      this.startRelease();
      return;
    }
    const asked = this.releaseTimer !== null;
    this.stopRelease();
    // They never listened, and the wearer held both sides again to leave it.
    if (before && !asked) this.set(false);
  }

  /** The session ended: the next one reports afresh. */
  reset(): void {
    this.glassesSilent = null;
    this.stopRelease();
  }

  private set(silent: boolean): void {
    silentModeSetting.set(silent);
    this.apply();
  }

  private apply(): void {
    const silent = silentModeSetting.get();
    if (silent === shell.isSilentMode()) return;
    this.host.log(`silent mode ${silent ? "on" : "off"}`);
    shell.setSilentMode(silent);
    if (!silent && this.glassesSilent && this.releaseTimer === null) this.startRelease();
  }

  private startRelease(): void {
    this.stopRelease();
    this.triesLeft = RELEASE_TRIES;
    const ask = () => {
      this.releaseTimer = null;
      if (this.triesLeft-- <= 0) {
        // Then that is what the wearer has, whatever was asked for here.
        this.host.log("the glasses stay in their own silent mode");
        this.set(true);
        return;
      }
      this.host.release();
      this.releaseTimer = setTimeout(ask, RELEASE_RETRY_MS);
    };
    ask();
  }

  private stopRelease(): void {
    if (this.releaseTimer !== null) clearTimeout(this.releaseTimer);
    this.releaseTimer = null;
  }
}
