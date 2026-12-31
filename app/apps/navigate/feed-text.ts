/**
 * Names from maps and timetables are written by strangers, and end up on the
 * glasses and in what the assistant reads. This keeps each one a single short
 * line of plain text.
 */

/** Longer than any real name; screens shorten it further to what fits. */
export const FEED_TEXT_MAX = 120;

const CONTROLS = /[\x00-\x1f\x7f-\x9f]/g;
/**
 * Text that shows nothing, or turns the text around it: zero-width spaces,
 * bidi embeddings, overrides and isolates, and Unicode's invisible tags
 * (surrogate pairs). The joiners and direction marks that Persian and Arabic
 * are written with stay.
 */
const HIDDEN = /[\u200b\u2060\ufeff\u202a-\u202e\u2066-\u2069]|\udb40[\udc00-\udc7f]/g;

export function feedText(value: unknown): string {
  if (typeof value !== "string") return "";
  const line = value.replace(CONTROLS, " ").replace(HIDDEN, "").replace(/\s+/g, " ").trim();
  // By character, so an emoji is never cut in half.
  return line.length > FEED_TEXT_MAX ? Array.from(line).slice(0, FEED_TEXT_MAX).join("").trim() : line;
}
