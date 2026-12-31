import type { AndroidNotification } from "../native/notification-types";

/**
 * Which notifications belong together. Categories are ANCS CategoryIDs as
 * text on iPhone (app/g2/ancs-client.ts) and Notification.CATEGORY_* on
 * Android.
 */

/** Categories whose title names a person or a chat: calls, voicemail, social, email, business; Android's calls and messages. */
const CHAT_CATEGORIES: ReadonlySet<string> = new Set(["1", "2", "3", "4", "6", "9",
  "call", "missed_call", "msg", "email", "social"]);

/** Chat apps whose title names the chat, whatever category they come in (bundle IDs, lower case). */
const CHAT_APPS: ReadonlySet<string> = new Set([
  "com.apple.mobilesms", "net.whatsapp.whatsapp", "ph.telegra.telegraph", "com.facebook.messenger",
  "com.burbn.instagram", "com.hammerandchisel.discord", "com.tinyspeck.chatlyio", "org.whispersystems.signal",
]);

/** Whether its title names who or what chat it is from; otherwise its app stands for all of its notifications. */
function isFromChat(notification: AndroidNotification): boolean {
  return Boolean(notification.title) && (!notification.category
    || CHAT_CATEGORIES.has(notification.category) || CHAT_APPS.has(notification.packageName.toLowerCase()));
}

/** Notifications with the same ID are shown as one: a chat's, or an app's. */
export function groupIdOf(notification: AndroidNotification): string {
  return isFromChat(notification) ? `${notification.packageName}\n${notification.title}` : notification.packageName;
}
