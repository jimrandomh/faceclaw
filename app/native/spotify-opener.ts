import { Application } from "@nativescript/core";

/**
 * Opens the Spotify app on this phone. Both platforms let only the app in front
 * open another, so with Faceclaw in the background this waits for it to be
 * brought up.
 */
export class SpotifyOpener {
  private stopWaiting: (() => void) | null = null;

  constructor(
    private readonly isInFront: () => boolean,
    /** Resolves to whether Spotify came up. */
    private readonly launch: () => Promise<boolean>,
  ) {}

  /** Resolves to whether Spotify came up. Calls `waiting` if Faceclaw has to be brought up first. */
  async open(waiting: () => void): Promise<boolean> {
    this.cancel();
    if (!this.isInFront()) {
      const shown = this.shown();
      waiting();
      if (!(await shown)) return false;
    }
    return this.launch();
  }

  /** Stop waiting. */
  cancel(): void {
    this.stopWaiting?.();
  }

  /** Resolves to true when Faceclaw comes to the front, to false when cancelled first. */
  private shown(): Promise<boolean> {
    return new Promise((resolve) => {
      const finish = (isShown: boolean) => {
        Application.off(Application.resumeEvent, resumed);
        this.stopWaiting = null;
        resolve(isShown);
      };
      const resumed = () => finish(true);
      this.stopWaiting = () => finish(false);
      Application.on(Application.resumeEvent, resumed);
    });
  }
}
