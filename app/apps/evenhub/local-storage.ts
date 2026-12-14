/**
 * The key-value store behind the SDK's setLocalStorage / getLocalStorage,
 * one namespace per package. An app's WebView writes it through its session;
 * its Dashboard widget's settings are read back from it (widget/), with no
 * WebView running.
 */
import { ApplicationSettings } from "@nativescript/core";

const listeners = new Set<(packageId: string) => void>();

function storageKey(packageId: string, key: string): string {
  // The package ID must end at the first ':' so that no other package can
  // reach this one's keys (manifest IDs are unvalidated: package "a" asking
  // for key "b:ls:c" must not read package "a:ls:b"'s "c"). IDs containing
  // ':' or '%' are encoded, so they can't collide with the plain IDs either.
  return `evenhub:${/[:%]/.test(packageId) ? encodeURIComponent(packageId) : packageId}:ls:${key}`;
}

/** What getLocalStorage answers: the saved value, or "" for a key never saved. */
export function getEvenHubStorage(packageId: string, key: string): string {
  return ApplicationSettings.getString(storageKey(packageId, key), "");
}

/** The saved value, or null for a key never saved. */
export function readEvenHubStorage(packageId: string, key: string): string | null {
  const name = storageKey(packageId, key);
  return ApplicationSettings.hasKey(name) ? ApplicationSettings.getString(name, "") : null;
}

export function setEvenHubStorage(packageId: string, key: string, value: string): void {
  ApplicationSettings.setString(storageKey(packageId, key), value);
  for (const listener of Array.from(listeners)) listener(packageId);
}

/** Called with the package's id after each of its writes. Returns an unsubscribe. */
export function onEvenHubStorageChanged(listener: (packageId: string) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
