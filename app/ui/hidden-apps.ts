/**
 * Apps the user has hidden from the launcher grid and from the app switcher.
 * Hiding only removes icons: a hidden app still opens by voice, from the
 * watch and from the Glanceboard, and an open one keeps running. Stored as
 * one JSON list of app ids in the settings store, so it persists and its
 * changes broadcast to every isolate.
 */
import { getStringSetting, setStringSetting } from "../native/settings-store";

const STORAGE_KEY = "launcher.hiddenApps";

/** The hidden app ids. Malformed stored JSON reads as "none hidden". */
export function getHiddenApps(): Set<string> {
  try {
    const parsed = JSON.parse(getStringSetting(STORAGE_KEY, "[]"));
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((appId): appId is string => typeof appId === "string" && appId !== ""));
  } catch {
    return new Set();
  }
}

export function isAppHidden(appId: string | undefined): boolean {
  return appId !== undefined && getHiddenApps().has(appId);
}

export function setAppHidden(appId: string, hidden: boolean): void {
  const apps = getHiddenApps();
  if (hidden) apps.add(appId);
  else apps.delete(appId);
  setStringSetting(STORAGE_KEY, JSON.stringify([...apps].sort()));
}

/** Raw stored value, for cheap change detection by the launcher window. */
export function getHiddenAppsFingerprint(): string {
  return getStringSetting(STORAGE_KEY, "");
}
