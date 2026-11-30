import { isRayNeoIoConfigured } from "../graphics/screen-size";
import { NOTIFICATION_ICON_SIZE, RAYNEO_IO_NOTIFICATION_ICON_SIZE } from "./notification-types";

/**
 * Side of a notification's (square) source icon on the paired glasses,
 * wherever one is drawn: the status bar, notification cards and views, the
 * Glanceboard. Icons are fetched at this size, so read it at every fetch and
 * paint rather than keeping it.
 */
export function notificationIconSize(): number {
  return isRayNeoIoConfigured() ? RAYNEO_IO_NOTIFICATION_ICON_SIZE : NOTIFICATION_ICON_SIZE;
}
