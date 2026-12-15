import { menuAnimationDurationMs, nextAnimationToken } from "./menu-animation-pref";

export { nextAnimationToken };

/** At Normal menu animation speed; menuAnimationDurationMs scales it to the setting. */
export const MENU_HIGHLIGHT_DURATION_MS = 120;
export type MenuHighlightAnimation = { dx: number; dy: number; dw: number; startedAt: number; token: number; durationMs: number };

/** Eligibility is decided by menu navigation, before the display-list bridge. */
export class MenuHighlightMotion {
  private previous?: { index: number; scroll: number; x: number; y: number; width: number; height: number };
  private navigation?: { from: number; resize: boolean };
  private animation?: MenuHighlightAnimation;

  /** Only a deliberate resize (row band to cell or back) can animate a change in width. */
  navigate(from: number, wrapped: boolean, { resize = false } = {}): void {
    this.navigation = wrapped ? undefined : { from, resize };
  }

  /** `scrolling`: the scroll change since the last paint is itself animated, so the highlight may slide across it. */
  paint(index: number, scroll: number, x: number, y: number, width: number, height: number, now: number, scrolling = false): MenuHighlightAnimation | undefined {
    const previous = this.previous;
    if (!previous || previous.index !== index || previous.scroll !== scroll ||
        previous.x !== x || previous.y !== y || previous.width !== width || previous.height !== height) {
      let fromX = previous?.x ?? x, fromY = previous?.y ?? y, fromWidth = previous?.width ?? width;
      if (previous && this.animation) {
        const t = Math.max(0, Math.min(1, (now - this.animation.startedAt) / this.animation.durationMs));
        const remaining = 1 - t * t * (3 - 2 * t);
        if (this.animation.dw) {
          // The grid interpolates the edges separately, truncating each to
          // a pixel. Resume both edges where the interrupted resize left them.
          const left = Math.floor(this.animation.dx * remaining);
          const right = Math.floor((this.animation.dx + this.animation.dw) * remaining);
          fromX += left;
          fromWidth += right - left;
        } else {
          fromX += this.animation.dx * remaining;
        }
        fromY += this.animation.dy * remaining;
      }
      const durationMs = menuAnimationDurationMs(MENU_HIGHLIGHT_DURATION_MS);
      const eligible = durationMs > 0 && previous && previous.index !== index && this.navigation?.from === previous.index &&
        (previous.scroll === scroll || scrolling) && (previous.width === width || this.navigation.resize) && previous.height === height;
      this.animation = eligible ? { dx: Math.round(fromX - x), dy: Math.round(fromY - y), dw: fromWidth - width,
        startedAt: now, token: nextAnimationToken(), durationMs } : undefined;
      this.navigation = undefined;
      this.previous = { index, scroll, x, y, width, height };
    }
    return this.animation && now - this.animation.startedAt < this.animation.durationMs ? this.animation : undefined;
  }

  /** Cancel an animation in flight, e.g. when it cannot be drawn; the next change snaps from where it rests. */
  cancel(): void {
    this.animation = undefined;
  }
}
