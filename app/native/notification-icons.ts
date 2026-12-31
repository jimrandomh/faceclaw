import { GrayImage } from "../graphics/image";
import { logCurrent, spanCurrent } from "./frame-timings";
import { toUint8Array } from "../util/array-util";
import { rememberNotificationSources } from "./notification-sources";
import { PHOTO_TONE, grayImageFromPacket } from "./image-files";
import { notificationIconSize } from "./notification-icon-size";

declare const com: any;
declare const java: any;

/** Ask the native listener for every active source, including those below the list's display limit. */
export const ALL_NOTIFICATIONS = 0x7fffffff;
// Backstop TTL only: the icon caches are invalidated eagerly whenever a
// notification is posted or removed (see invalidateIconCaches callers), so
// the tray is kept fresh by invalidation, not by expiry. A short TTL just
// forced a blocking main-thread re-fetch (~40-100ms of Java icon
// rasterization) every few seconds — usually producing a no-change frame that
// was then discarded. A long backstop keeps that off the render hot path.
const ICON_CACHE_MS = 60_000;

let cachedIcons: GrayImage[] = [];
let cachedKeys: string[] = [];
let cachedAtMs = 0;
/** The size the cached icons were fetched at (notificationIconSize follows the paired glasses). */
let cachedIconSize = 0;
const keyedIconCache = new Map<string, { icon: GrayImage | null; atMs: number }>();
const KEYED_ICON_CACHE_MAX = 128;
let notificationListenerProxy: any = null;
const notificationPostedListeners = new Set<(notificationKey: string) => void>();
const notificationRemovedListeners = new Set<(notificationKey: string) => void>();
let listenerStateObserver: any = null;
const listenerStateListeners = new Set<() => void>();

function invalidateIconCaches(): void {
  cachedAtMs = 0;
  keyedIconCache.clear();
}

/**
 * The size to fetch and serve icons at now. Icons cached at another size
 * (other glasses were paired since) are dropped, even as stale stand-ins:
 * callers lay out by this size.
 */
function currentIconSize(): number {
  const size = notificationIconSize();
  if (size !== cachedIconSize) {
    cachedIconSize = size;
    cachedIcons = [];
    cachedKeys = [];
    invalidateIconCaches();
  }
  return size;
}

import type { AndroidNotification, AndroidNotificationAction } from "./notification-types";
export type { AndroidNotification, AndroidNotificationAction } from "./notification-types";

export type NotificationIconsResult = {
  icons: GrayImage[];
  /**
   * The notification each icon stands for, by key, in step with icons: the
   * member of its group (which gets one icon) the icon was taken from.
   */
  keys: string[];
  /** True when the icons came from an expired (or empty) cache under allowStale. */
  stale: boolean;
};

/**
 * With allowStale, this always returns immediately: expired cached icons (or
 * none at all, right after startup or a cache invalidation) come back with
 * stale=true, and the caller is expected to repaint with allowStale=false
 * once the current frame is done. Only an allowStale=false call actually
 * fetches from the notification listener service, which can be slow depending
 * on what is in the tray.
 */
export function readActiveNotificationIcons(maxIcons: number, allowStale: boolean): NotificationIconsResult {
  if (!global.isAndroid || maxIcons <= 0) return { icons: [], keys: [], stale: false };

  const iconSize = currentIconSize();
  const now = Date.now();
  if (cachedAtMs > 0 && now - cachedAtMs < ICON_CACHE_MS) {
    logCurrent("notification icons served from cache");
    return cachedIconsResult(maxIcons, false);
  }
  if (allowStale) {
    logCurrent("notification icons served stale");
    return cachedIconsResult(maxIcons, true);
  }

  // Every icon, whatever this caller wants: the cache serves callers asking
  // for different counts (the switcher row needs them all to lay itself out).
  const keyList = new java.util.ArrayList();
  const bytes = spanCurrent("fetch-notification-icons", () =>
    toUint8Array(
      com.faceclaw.app.FaceclawMediaNotificationListenerService.getActiveNotificationIconGrays(
        iconSize,
        ALL_NOTIFICATIONS,
        keyList,
      ),
    ),
  );
  const iconByteLength = iconSize * iconSize;
  const iconCount = Math.floor(bytes.length / iconByteLength);
  const icons: GrayImage[] = [];
  for (let index = 0; index < iconCount; index++) {
    const icon = new GrayImage(iconSize, iconSize, 0);
    icon.pixels.set(bytes.subarray(index * iconByteLength, (index + 1) * iconByteLength));
    icons.push(icon);
  }
  const keys: string[] = [];
  for (let index = 0; index < iconCount; index++) {
    keys.push(index < keyList.size() ? String(keyList.get(index)) : "");
  }

  cachedIcons = icons;
  cachedKeys = keys;
  cachedAtMs = now;
  return cachedIconsResult(maxIcons, false);
}

/** Copies of the first maxIcons cached icons, with their keys. */
function cachedIconsResult(maxIcons: number, stale: boolean): NotificationIconsResult {
  return { icons: cachedIcons.slice(0, maxIcons).map(icon => icon.clone()), keys: cachedKeys.slice(0, maxIcons), stale };
}

export type NotificationIconResult = {
  icon: GrayImage | null;
  /** True when the icon came from an expired (or empty) cache under allowStale. */
  stale: boolean;
};

/**
 * Icon for one notification, identified by its key, with the same allow-stale
 * contract as readActiveNotificationIcons: an allowStale call never blocks on
 * the notification listener service, and stale=true asks the caller to repaint
 * with allowStale=false once the current frame is done. A null icon with
 * stale=false is definitive (notification gone or icon unavailable) and is
 * cached too, so failing icons do not refetch every paint.
 */
export function readNotificationIconByKey(key: string, allowStale: boolean): NotificationIconResult {
  if (!global.isAndroid || !key) return { icon: null, stale: false };

  const iconSize = currentIconSize();
  const now = Date.now();
  const cached = keyedIconCache.get(key);
  if (cached && now - cached.atMs < ICON_CACHE_MS) {
    return { icon: cached.icon?.clone() ?? null, stale: false };
  }
  if (allowStale) {
    return { icon: cached?.icon?.clone() ?? null, stale: true };
  }

  const bytes = spanCurrent("fetch-notification-icon", () =>
    toUint8Array(
      com.faceclaw.app.FaceclawMediaNotificationListenerService.getNotificationIconGrayForKey(
        key,
        iconSize,
      ),
    ),
  );
  let icon: GrayImage | null = null;
  if (bytes.length >= iconSize * iconSize) {
    icon = new GrayImage(iconSize, iconSize, 0);
    icon.pixels.set(bytes.subarray(0, iconSize * iconSize));
  }
  keyedIconCache.delete(key);
  keyedIconCache.set(key, { icon, atMs: now });
  while (keyedIconCache.size > KEYED_ICON_CACHE_MAX) {
    const oldestKey = keyedIconCache.keys().next().value;
    if (oldestKey === undefined) break;
    keyedIconCache.delete(oldestKey);
  }
  return { icon: icon?.clone() ?? null, stale: false };
}

export type NotificationImageResult = {
  /** Shared with the cache: blit it, don't draw on it. */
  image: GrayImage | null;
  /** True when allowStale served an earlier fetch (or nothing) in place of a fetch for these arguments. */
  stale: boolean;
};

/**
 * Images belonging to one notification (its picture, large icon or custom
 * layout), fetched to fit a box, under the allow-stale contract of
 * readNotificationIconByKey. Cached per post of the notification: an ongoing
 * notification updated in place (Dexcom redraws its graph and reading every
 * few minutes) fires no posted event, but its postTime moves. ICON_CACHE_MS
 * is the backstop here too. Under allowStale an earlier fetch stands in, if
 * it fits.
 */
class NotificationImageCache {
  private readonly entries = new Map<string, {
    postTime: number; maxWidth: number; maxHeight: number; image: GrayImage | null; atMs: number;
  }>();

  constructor(private readonly maxEntries: number, private readonly span: string) {}

  read(
    notification: AndroidNotification,
    maxWidth: number,
    maxHeight: number,
    allowStale: boolean,
    fetch: (width: number, height: number) => GrayImage | null,
  ): NotificationImageResult {
    const width = Math.round(maxWidth);
    const height = Math.round(maxHeight);
    if (!global.isAndroid || width <= 0 || height <= 0) return { image: null, stale: false };

    const now = Date.now();
    const cached = this.entries.get(notification.key);
    if (
      cached && cached.postTime === notification.postTime && cached.maxWidth === width
      && cached.maxHeight === height && now - cached.atMs < ICON_CACHE_MS
    ) {
      return { image: cached.image, stale: false };
    }
    if (allowStale) {
      const fits = cached?.image && cached.image.width <= width && cached.image.height <= height;
      return { image: fits ? cached!.image : null, stale: true };
    }

    const image = spanCurrent(this.span, () => fetch(width, height));
    this.entries.delete(notification.key);
    this.entries.set(notification.key, { postTime: notification.postTime, maxWidth: width, maxHeight: height, image, atMs: now });
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }
    return { image, stale: false };
  }
}

/** Pictures and custom layouts are the size of a detail view, not icons: keep just the recently viewed few. */
const pictureCache = new NotificationImageCache(8, "fetch-notification-picture");
const customViewCache = new NotificationImageCache(8, "fetch-notification-custom-view");
/** Large icons show on every list card drawn, so keep a screenful and then some. */
const largeIconCache = new NotificationImageCache(32, "fetch-notification-large-icon");
/** Avatars and logos: photographic tone, but undithered, which at icon size reads as noise. */
const LARGE_ICON_TONE = { gamma: PHOTO_TONE.gamma, dither: false };

/**
 * The picture attached to a notification (hasPicture), scaled to fit
 * maxWidth x maxHeight with the photo tone and inverted if it is drawn on a
 * light background (GrayPacket.hasLightBackground); see NotificationImageCache.
 */
export function readNotificationPicture(
  notification: AndroidNotification,
  maxWidth: number,
  maxHeight: number,
  allowStale: boolean,
): NotificationImageResult {
  if (!notification.hasPicture) return { image: null, stale: false };
  return pictureCache.read(notification, maxWidth, maxHeight, allowStale, (width, height) =>
    grayImageFromPacket(
      com.faceclaw.app.FaceclawMediaNotificationListenerService.getNotificationPictureGray(
        notification.key,
        width,
        height,
        PHOTO_TONE.gamma,
        PHOTO_TONE.dither,
        // A chart or screenshot made for a light theme would be a glaring
        // lit panel on the glasses: show it light-on-dark.
        true,
      ),
    ));
}

/**
 * A notification's large icon (hasLargeIcon: a sender's avatar, a site's
 * logo), scaled to fit size x size, a light background inverted as for
 * pictures; see NotificationImageCache.
 */
export function readNotificationLargeIcon(
  notification: AndroidNotification,
  size: number,
  allowStale: boolean,
): NotificationImageResult {
  if (!notification.hasLargeIcon) return { image: null, stale: false };
  return largeIconCache.read(notification, size, size, allowStale, (width) =>
    grayImageFromPacket(
      com.faceclaw.app.FaceclawMediaNotificationListenerService.getNotificationLargeIconGray(
        notification.key,
        width,
        LARGE_ICON_TONE.gamma,
        LARGE_ICON_TONE.dither,
      ),
    ));
}

/**
 * A notification's own layout (hasCustomView) drawn as the phone's shade
 * draws it, at most a pixel per dp and trimmed to what it draws, so usually
 * smaller than maxWidth x maxHeight; dark-on-light layouts come out
 * light-on-dark. See NotificationCustomViews.renderGray and
 * NotificationImageCache.
 */
export function readNotificationCustomView(
  notification: AndroidNotification,
  maxWidth: number,
  maxHeight: number,
  allowStale: boolean,
): NotificationImageResult {
  if (!notification.hasCustomView) return { image: null, stale: false };
  return customViewCache.read(notification, maxWidth, maxHeight, allowStale, (width, height) =>
    grayImageFromPacket(
      // Flat UI tone: it is mostly text and icons.
      com.faceclaw.app.FaceclawMediaNotificationListenerService.getNotificationCustomViewGray(
        notification.key,
        width,
        height,
        1,
        false,
      ),
    ));
}

export function readActiveNotifications(maxNotifications = 50): AndroidNotification[] {
  if (!global.isAndroid || maxNotifications <= 0) return [];
  try {
    const json = spanCurrent("fetch-notifications-json", () =>
      String(
        com.faceclaw.app.FaceclawMediaNotificationListenerService.getActiveNotificationsJson(
          Math.max(0, Math.round(maxNotifications)),
        ),
      ),
    );
    const parsed = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    const notifications = parsed.map(normalizeNotification).filter((item): item is AndroidNotification => Boolean(item));
    rememberNotificationSources(notifications);
    return notifications;
  } catch {
    return [];
  }
}

export function invokeNotificationAction(notificationKey: string, actionIndex: number): boolean {
  if (!global.isAndroid || !notificationKey) return false;
  invalidateIconCaches();
  return Boolean(
    com.faceclaw.app.FaceclawMediaNotificationListenerService.invokeNotificationAction(
      notificationKey,
      Math.round(actionIndex),
    ),
  );
}

export function dismissNotification(notificationKey: string): boolean {
  if (!global.isAndroid || !notificationKey) return false;
  invalidateIconCaches();
  return Boolean(
    com.faceclaw.app.FaceclawMediaNotificationListenerService.dismissNotification(notificationKey),
  );
}

/** Android removes these from the phone itself, so they don't come back (the iOS module has to see to that). */
export function dismissNotifications(notificationKeys: readonly string[]): boolean {
  return notificationKeys.map(dismissNotification).some(Boolean);
}

/** Dismiss everything that can be; ongoing notifications stay, as on the phone. */
export function dismissAllNotifications(): boolean {
  return dismissNotifications(readActiveNotifications(ALL_NOTIFICATIONS).map((notification) => notification.key));
}

export function onAndroidNotificationPosted(listener: (notificationKey: string) => void): () => void {
  return addNotificationListener(notificationPostedListeners, listener);
}

/**
 * A listed notification went away: cancelled by its source (including one
 * withdrawn moments after it was posted), dismissed on the phone or from the
 * glasses, or updated into one the glasses don't list.
 */
export function onAndroidNotificationRemoved(listener: (notificationKey: string) => void): () => void {
  return addNotificationListener(notificationRemovedListeners, listener);
}

/**
 * Any change to the listed notifications (a post, a removal, or the listener
 * connecting or going missing), for views that just repaint.
 */
export function onAndroidNotificationsChanged(listener: () => void): () => void {
  const offPosted = onAndroidNotificationPosted(listener);
  const offRemoved = onAndroidNotificationRemoved(listener);
  const offState = onListenerStateChanged(listener);
  return () => {
    offPosted();
    offRemoved();
    offState();
  };
}

function onListenerStateChanged(listener: () => void): () => void {
  listenerStateListeners.add(listener);
  if (global.isAndroid && !listenerStateObserver) {
    listenerStateObserver = new java.lang.Runnable({
      run: () => {
        invalidateIconCaches();
        const snapshot = Array.from(listenerStateListeners);
        setTimeout(() => {
          for (const each of snapshot) {
            each();
          }
        }, 0);
      },
    });
    com.faceclaw.app.FaceclawMediaNotificationListenerService.addListenerStateObserver(listenerStateObserver);
  }
  return () => {
    listenerStateListeners.delete(listener);
    if (listenerStateListeners.size === 0 && listenerStateObserver) {
      com.faceclaw.app.FaceclawMediaNotificationListenerService.removeListenerStateObserver(listenerStateObserver);
      listenerStateObserver = null;
    }
  };
}

function addNotificationListener(
  listeners: Set<(notificationKey: string) => void>,
  listener: (notificationKey: string) => void,
): () => void {
  listeners.add(listener);
  ensureNativeNotificationListener();
  return () => {
    listeners.delete(listener);
    if (notificationPostedListeners.size === 0 && notificationRemovedListeners.size === 0) {
      removeNativeNotificationListener();
    }
  };
}

function normalizeNotification(value: any): AndroidNotification | null {
  if (!value || typeof value !== "object") return null;
  const key = String(value.key ?? "");
  if (!key) return null;
  const actions = Array.isArray(value.actions)
    ? value.actions.map(normalizeAction).filter((item): item is AndroidNotificationAction => Boolean(item))
    : [];
  return {
    key,
    packageName: String(value.packageName ?? ""),
    appName: String(value.appName ?? value.packageName ?? ""),
    title: String(value.title ?? ""),
    text: String(value.text ?? ""),
    bigText: String(value.bigText ?? ""),
    subText: String(value.subText ?? ""),
    infoText: String(value.infoText ?? ""),
    summaryText: String(value.summaryText ?? ""),
    category: String(value.category ?? ""),
    lines: Array.isArray(value.lines) ? value.lines.map((line: unknown) => String(line)).filter(Boolean) : [],
    postTime: Number(value.postTime) || 0,
    when: Number(value.when) || 0,
    actions,
    foregroundService: Boolean(value.foregroundService),
    hasPicture: Boolean(value.hasPicture),
    hasLargeIcon: Boolean(value.hasLargeIcon),
    hasCustomView: Boolean(value.hasCustomView),
    customText: Array.isArray(value.customText) ? value.customText.map((text: unknown) => String(text)).filter(Boolean) : [],
  };
}

function ensureNativeNotificationListener(): void {
  if (!global.isAndroid || notificationListenerProxy) return;
  notificationListenerProxy = new com.faceclaw.app.FaceclawNotificationListener({
    onNotificationPosted: (notificationKey: string) => {
      dispatchNotificationEvent(notificationPostedListeners, notificationKey);
    },
    onNotificationRemoved: (notificationKey: string) => {
      dispatchNotificationEvent(notificationRemovedListeners, notificationKey);
    },
  });
  com.faceclaw.app.FaceclawMediaNotificationListenerService.addNotificationListener(
    notificationListenerProxy,
  );
}

function dispatchNotificationEvent(listeners: Set<(notificationKey: string) => void>, notificationKey: string): void {
  invalidateIconCaches();
  const key = String(notificationKey);
  const snapshot = Array.from(listeners);
  setTimeout(() => {
    for (const listener of snapshot) {
      listener(key);
    }
  }, 0);
}

function removeNativeNotificationListener(): void {
  if (!global.isAndroid || !notificationListenerProxy) return;
  com.faceclaw.app.FaceclawMediaNotificationListenerService.removeNotificationListener(
    notificationListenerProxy,
  );
  notificationListenerProxy = null;
}

function normalizeAction(value: any): AndroidNotificationAction | null {
  if (!value || typeof value !== "object") return null;
  const title = String(value.title ?? "");
  if (!title) return null;
  const index = Number(value.index);
  if (!Number.isFinite(index)) return null;
  return {
    index,
    title,
    enabled: Boolean(value.enabled),
  };
}
