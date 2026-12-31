import { getDefaultLargeFont, getDefaultMediumFont, getDefaultSmallFont } from "../../graphics/ui-fonts";
import { GrayImage, type UiFont } from "../../graphics/image";
import { truncateText, wrapText } from "../../graphics/textwrap";
import { notificationIconSize } from "../../native/notification-icon-size";
import { readNotificationIconByKey, type AndroidNotification } from "../../native/notification-icons";
import { renderPassAllowsStaleData } from "../../util/render-freshness";
import { notificationTitle, primaryNotificationBody } from "../notifications";
import { SHELL_OPAQUE_BLACK } from "./geometry";

const BODY_LINES = 3;
/** Of BODY_LINES, those the newest message may take when there is an earlier one to show above it. */
const NEWEST_LINES_OF_SEVERAL = 2;
const PADDING_X = 14;
const PADDING_Y = 10;
const ICON_GAP = 12;
const SOURCE_GAP = 12;
/** The app's name takes at most this much of the title's row; how many are new comes on top. */
const SOURCE_WIDTH_SHARE = 0.35;
const RADIUS = 12;
const BORDER = 110;
const TITLE_GRAY = 255;
const NEWEST_GRAY = 225;
const EARLIER_GRAY = 140;
const SOURCE_GRAY = 140;

/** Reading time: noticing it, and then a character at a time (about 200 words a minute), up to a limit. */
const NOTICE_MS = 2500;
const READ_MS_PER_CHAR = 55;
const MAX_READ_MS = 12_000;
/** About what BODY_LINES hold; the rest isn't there to be read. */
const SHOWN_CHARS = 160;

/** How long a banner with these messages (newest first) takes to read. */
export function bannerReadMs(notifications: readonly AndroidNotification[]): number {
  const shown = notifications.slice(0, BODY_LINES)
    .reduce((chars, notification) => chars + primaryNotificationBody(notification).length, notifications[0] ? notificationTitle(notifications[0]).length : 0);
  return Math.min(MAX_READ_MS, NOTICE_MS + READ_MS_PER_CHAR * Math.min(shown, SHOWN_CHARS));
}

/** A new message, or the last few of one chat (newest first): who it is from, large, and its first lines. */
export function drawBanner(notifications: readonly AndroidNotification[], width: number): GrayImage {
  const newest = notifications[0]!;
  const large = getDefaultLargeFont(), medium = getDefaultMediumFont(), small = getDefaultSmallFont();
  const iconSize = notificationIconSize();
  const textX = PADDING_X + iconSize + ICON_GAP, textWidth = width - textX - PADDING_X;
  const lines = bodyLines(notifications, textWidth);
  const headHeight = Math.max(large.lineHeight, iconSize);
  const image = new GrayImage(width, 2 * PADDING_Y + headHeight + lines.length * medium.lineHeight, 0);
  image.fillRoundedRect(0, 0, width, image.height, SHELL_OPAQUE_BLACK, RADIUS);
  image.drawRoundedRect(0, 0, width, image.height, BORDER, RADIUS);

  const { icon } = readNotificationIconByKey(newest.key, renderPassAllowsStaleData());
  if (icon) image.bitBlt(icon, PADDING_X, PADDING_Y + ((headHeight - icon.height) >> 1), { transparentZero: true });
  const title = notificationTitle(newest);
  const app = newest.appName === title ? "" : newest.appName;
  const count = notifications.length > 1 ? `${notifications.length} new` : "";
  // A long app name is cut, never the count after it.
  const source = [app && truncateText(small, app, textWidth * SOURCE_WIDTH_SHARE), count].filter(Boolean).join("  ");
  const sourceWidth = Math.ceil(small.measureText(source));
  const titleY = PADDING_Y + ((headHeight - large.lineHeight) >> 1);
  image.drawText(large, textX, titleY, truncateText(large, title, textWidth - (source ? sourceWidth + SOURCE_GAP : 0)), TITLE_GRAY);
  image.drawText(small, width - PADDING_X - sourceWidth, PADDING_Y + ((headHeight - small.lineHeight) >> 1), source, SOURCE_GRAY);
  lines.forEach(({ text, value }, index) => image.drawText(medium, textX, PADDING_Y + headHeight + index * medium.lineHeight, text, value));
  return image;
}

/** The first `max` of these lines, the last ending in "..." if there are more. */
export function firstLines(font: UiFont, lines: readonly string[], max: number, width: number): string[] {
  return lines.slice(0, max).map((line, index) => index === max - 1 && lines.length > max ? truncateText(font, `${line}...`, width) : line);
}

/** The newest message, with what fits of the ones before it above, as in the chat itself. */
function bodyLines(notifications: readonly AndroidNotification[], width: number): { text: string; value: number }[] {
  const font = getDefaultMediumFont();
  const [body, ...earlier] = notifications.map((notification) => primaryNotificationBody(notification).replace(/\s+/g, " ").trim());
  const before = earlier.filter(Boolean);
  const newest = body ? firstLines(font, wrapText(font, body, width), before.length ? NEWEST_LINES_OF_SEVERAL : BODY_LINES, width) : [];
  return [
    ...before.slice(0, BODY_LINES - newest.length).reverse().map((text) => ({ text: truncateText(font, text, width), value: EARLIER_GRAY })),
    ...newest.map((text) => ({ text, value: NEWEST_GRAY })),
  ];
}
