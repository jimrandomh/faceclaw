import type { AndroidNotification } from "./notification-types";

const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;
/** A second start value, so that two 32-bit hashes make one of 64. */
const SECOND_OFFSET = 0x9e3779b9;

function fnv1a(text: string, hash: number): string {
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), FNV_PRIME);
  return (hash >>> 0).toString(36);
}

/** Tells one notification from another by its app and its words, without keeping them. */
export function notificationHash({ packageName, title, text }: AndroidNotification): string {
  const said = `${packageName}\n${title}\n${text}`;
  return `${fnv1a(said, FNV_OFFSET)}.${fnv1a(said, SECOND_OFFSET)}`;
}
