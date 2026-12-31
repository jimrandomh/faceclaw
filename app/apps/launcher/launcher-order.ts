/**
 * The user's own arrangement of the launcher grid: one list over apps and
 * folders, at the top level and inside folders alike, stored as a JSON array
 * of keys in the settings store. Unset (or malformed) means alphabetical, and
 * so does the place of anything the list doesn't know yet, after what it does.
 */
import { getStringSetting, setStringSetting } from "../../native/settings-store";

export const ORDER_STORAGE_KEY = "launcher.order";
const FOLDER_KEY_PREFIX = "folder:";

/** An app is listed by its id, a folder by its name behind a prefix no app id has. */
export function folderKey(name: string): string {
  return `${FOLDER_KEY_PREFIX}${name}`;
}

export function getOrder(): string[] {
  const raw = getStringSetting(ORDER_STORAGE_KEY, "");
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((key): key is string => typeof key === "string") : [];
  } catch {
    return [];
  }
}

function setOrder(keys: string[]): void {
  setStringSetting(ORDER_STORAGE_KEY, keys.length ? JSON.stringify(keys) : "");
}

export function clearOrder(): void {
  setOrder([]);
}

export type Orderable = { key: string; label: string };

/** Entries as arranged: those with a place of their own first, then the rest by name. */
export function inOrder<T extends Orderable>(entries: readonly T[]): T[] {
  const place = new Map(getOrder().map((key, index) => [key, index]));
  const placeOf = (entry: T) => place.get(entry.key) ?? Number.MAX_SAFE_INTEGER;
  return entries.slice().sort((a, b) => placeOf(a) - placeOf(b) || a.label.localeCompare(b.label));
}

/**
 * Remember a new arrangement of some entries (one level of the grid) among
 * `all`, which keep the places they have between them.
 */
export function arrange(keys: readonly string[], all: readonly Orderable[]): void {
  const stored = getOrder();
  const known = new Set(stored);
  const base = [...stored, ...inOrder(all).map((entry) => entry.key).filter((key) => !known.has(key))];
  const moving = new Set(keys);
  const next = keys.filter((key) => base.includes(key));
  setOrder(base.map((key) => (moving.has(key) ? next.shift()! : key)));
}

/** Give `key` the place right before `before`, if that has one; a no-op while the grid is alphabetical. */
export function placeBefore(key: string, before: string): void {
  const keys = getOrder().filter((other) => other !== key);
  const index = keys.indexOf(before);
  if (index < 0) return;
  keys.splice(index, 0, key);
  setOrder(keys);
}

/** A folder keeps its place under its new name. */
export function renameInOrder(from: string, to: string): void {
  const keys = getOrder();
  if (!keys.includes(from)) return;
  setOrder(keys.includes(to) ? keys.filter((key) => key !== from) : keys.map((key) => (key === from ? to : key)));
}
