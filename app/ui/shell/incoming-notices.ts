import { GrayImage } from "../../graphics/image";
import type { Plane } from "../../graphics/plane";
import { ALL_NOTIFICATIONS, onAndroidNotificationsChanged, readActiveNotifications, type AndroidNotification } from "../../native/notification-icons";
import { newNotificationDisplaySetting, newNotificationDisplayTimeoutMs, notificationStyleSetting } from "../dashboard-settings";
import type { InputEvent } from "../gestures";
import { LayerStack } from "../layers";
import { groupIdOf } from "../notification-groups";
import { CallLayer } from "./call-layer";
import { screenHeight, screenWidth, SHELL_OPAQUE_BLACK } from "./geometry";
import { bannerReadMs, drawBanner } from "./notification-banner";
import { NotificationModalQueue } from "./notification-modal-queue";
import { NotificationPopupTimeout } from "./notification-popup-timeout";

/** What is under a banner has to have been left alone this long for a tap to be the banner's. */
const BANNER_SETTLE_MS = 1000;
/** Chats that wait for their turn behind a banner; of more, the earliest only go into the list. */
const MAX_WAITING = 3;
const BANNER_MARGIN = 8;
const BANNER_MAX_WIDTH = 600;
/** ANCS CategoryID of a ringing call (app/g2/ancs-client.ts). */
const ANCS_INCOMING_CALL = "1";
/** Android's Notification.CATEGORY_CALL: ringing, or in progress. */
const ANDROID_CALL = "call";
/** A black screen goes out in bands: a whole one is over the size of a shell surface (encodeShellScene). */
const BLACK_BAND_HEIGHT = 160;

type Rect = { x: number; y: number; width: number; height: number };

export type IncomingNoticesHost = {
  push: (layer: CallLayer) => void;
  remove: (layer: CallLayer) => void;
  /** The foreground window's content area, which a banner goes at the top of. */
  windowArea: () => Rect;
  /** The window band, which a call goes in the middle of. */
  band: () => Rect;
  /** Whether the list of notifications is in front, where a new one shows anyway. */
  isListOpen: () => boolean;
  /** Whether a menu, a popup or a dialog is open, which then gets all input. */
  hasOverlay: () => boolean;
  /** Open the notification's own popup. */
  open: (notificationKey: string, wokeScreen: boolean) => void;
  isScreenOn: () => boolean;
  sleep: () => void;
  requestRender: () => void;
};

/** A chat with new messages; `keys` newest first. */
type Banner = { groupId: string; keys: string[] };
type Call = { layer: CallLayer; key: string };

/**
 * What new phone notifications put on the display other than the popup: a
 * card for a ringing call and, with the Banner style, a banner over whatever
 * is there. A banner takes neither focus nor input meant for what is under
 * it: only once that has been left alone for a moment do a tap (opens it) and
 * a double tap or left (hides it) go to the banner, and scrolling never does.
 * If they woke the display, nothing but them is on it, and it goes dark after.
 */
export class IncomingNotices {
  private readonly calls: NotificationModalQueue<Call>;
  private call: Call | null = null;
  private banner: Banner | null = null;
  private waiting: Banner[] = [];
  private timeout: NotificationPopupTimeout | null = null;
  /** When the banner showed up, or input last went past it. */
  private busyAtMs = 0;
  /** The display was dark, and shows only this. */
  private alone = false;
  private unsubscribe: (() => void) | null = null;
  private readonly bannerKey = LayerStack.allocateShellKey();
  private readonly blackKeys: number[] = [];

  constructor(private readonly host: IncomingNoticesHost) {
    this.calls = new NotificationModalQueue({
      open: (key) => this.showCall(key),
      isAvailable: (key) => find(key) !== undefined,
      sleep: () => { if (!this.banner && !this.waiting.length) this.host.sleep(); },
    });
  }

  /** Show a notification that just arrived. False if it is one for the popup. */
  post(key: string, wokeScreen: boolean): boolean {
    const notification = find(key);
    if (!notification) return false;
    if (notification.category === ANCS_INCOMING_CALL) {
      this.alone ||= wokeScreen;
      this.calls.post(key, this.alone);
      this.watch();
      return true;
    }
    if (notificationStyleSetting.get() !== "banner" || notification.category === ANDROID_CALL) return false;
    if (this.host.isListOpen()) return true;
    const groupId = groupIdOf(notification);
    const known = [this.banner, ...this.waiting].find((banner) => banner?.groupId === groupId);
    if (known) {
      known.keys = [key, ...known.keys.filter((other) => other !== key)];
      if (known === this.banner) this.restartTimeout();
      return true;
    }
    this.alone ||= wokeScreen;
    this.waiting.push({ groupId, keys: [key] });
    if (this.waiting.length > MAX_WAITING) this.waiting.shift();
    this.showNext();
    return true;
  }

  /** Whether one is up that will go away by itself, so the screen timeout waits for it. */
  keepsScreenOn(): boolean {
    return this.call !== null || (this.banner !== null && this.timeout !== null && this.timeout.isRunning());
  }

  /** The shell's planes with the banner over them; only what woke the display, on black, if something did. */
  over(planes: Plane[]): Plane[] {
    const shown = this.alone ? [...this.blackScreen(), ...(this.call ? planes.slice(-1) : [])] : planes;
    const messages = this.call ? [] : this.bannerMessages();
    if (!messages.length) return shown;
    const area = this.host.windowArea();
    const width = Math.min(area.width - 2 * BANNER_MARGIN, BANNER_MAX_WIDTH);
    return [...shown, { image: drawBanner(messages, width), x: area.x + Math.round((area.width - width) / 2), y: area.y + BANNER_MARGIN, shellKey: this.bannerKey }];
  }

  /** Whether the banner took this input. */
  takeInput(event: InputEvent): boolean {
    if (!this.banner || this.call || this.host.hasOverlay() || event.type === "long-press-release") return false;
    const opens = event.type === "click";
    const hides = event.type === "double-click" || event.type === "swipe-left";
    if ((opens || hides) && Date.now() - this.busyAtMs >= BANNER_SETTLE_MS) {
      if (opens) this.openBanner(this.banner);
      else this.endBanner(true);
      return true;
    }
    this.busyAtMs = Date.now();
    if (!this.alone) return false;
    // From dark there is nothing under it to use: a tap was early, anything else asks for the display.
    if (!opens) this.alone = false;
    return true;
  }

  /** The display is going dark. */
  clear(): void {
    this.waiting = [];
    this.banner = null;
    this.timeout?.stop();
    this.alone = false;
    this.watch();
  }

  private showCall(key: string): Call {
    const call: Call = {
      key,
      layer: new CallLayer({
        call: () => find(key),
        area: this.host.band,
        close: () => this.endCall(call),
        changed: this.host.requestRender,
        removed: () => {
          this.calls.removed(call, this.host.isScreenOn());
          this.callEnded(call);
        },
      }),
    };
    this.call = call;
    this.timeout?.stop();
    this.host.push(call.layer);
    return call;
  }

  private endCall(call: Call): void {
    // The queue first: it shows the next call, or puts the screen back to sleep.
    this.calls.closed(call);
    this.host.remove(call.layer);
    this.host.requestRender();
  }

  private callEnded(call: Call): void {
    if (this.call !== call) return;
    this.call = null;
    if (this.banner) this.restartTimeout();
    else {
      if (!this.waiting.length) this.alone = false;
      this.showNext();
    }
    this.watch();
  }

  private showNext(): void {
    while (!this.banner && !this.call && this.waiting.length) {
      const next = this.waiting.shift()!;
      if (!next.keys.some(find)) continue;
      this.banner = next;
      this.busyAtMs = Date.now();
      this.restartTimeout();
    }
    this.watch();
  }

  private bannerMessages(): AndroidNotification[] {
    return this.banner?.keys.map(find).filter((notification) => notification !== undefined) ?? [];
  }

  private restartTimeout(): void {
    this.timeout?.stop();
    if (this.call || !this.banner) return;
    // The setting is the least a banner stays; one with more to read stays longer.
    const least = newNotificationDisplayTimeoutMs(newNotificationDisplaySetting.get());
    this.timeout = new NotificationPopupTimeout(least === null ? null : Math.max(least, bannerReadMs(this.bannerMessages())),
      () => this.endBanner(false));
    this.timeout.restart();
  }

  private openBanner(banner: Banner): void {
    const { alone } = this;
    this.clear();
    this.host.open(banner.keys.find(find) ?? banner.keys[0]!, alone);
  }

  /** Hidden by hand, the ones waiting behind it don't follow either: they are all in the list. */
  private endBanner(byHand: boolean): void {
    this.banner = null;
    this.timeout?.stop();
    if (byHand) this.waiting = [];
    this.showNext();
    if (!this.banner && this.alone) this.host.sleep();
    this.host.requestRender();
  }

  /** Follow the phone's notifications while any of them is up, so that one that goes away there goes here. */
  private watch(): void {
    if (this.call || this.banner) this.unsubscribe ??= onAndroidNotificationsChanged(() => this.notificationsChanged());
    else {
      this.unsubscribe?.();
      this.unsubscribe = null;
    }
  }

  private notificationsChanged(): void {
    if (this.call && !find(this.call.key)) this.endCall(this.call);
    if (this.banner && !this.bannerMessages().length) this.endBanner(false);
    this.host.requestRender();
  }

  private blackScreen(): Plane[] {
    const width = screenWidth(), height = screenHeight();
    const planes: Plane[] = [];
    for (let y = 0; y < height; y += BLACK_BAND_HEIGHT) {
      const image = new GrayImage(width, Math.min(BLACK_BAND_HEIGHT, height - y), SHELL_OPAQUE_BLACK);
      planes.push({ image, x: 0, y, shellKey: (this.blackKeys[planes.length] ??= LayerStack.allocateShellKey()) });
    }
    return planes;
  }
}

function find(key: string): AndroidNotification | undefined {
  return readActiveNotifications(ALL_NOTIFICATIONS).find((notification) => notification.key === key);
}
