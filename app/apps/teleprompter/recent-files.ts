import { getStringSetting, setStringSetting } from "../../native/settings-store";

/** A script opened from the phone's own files. */
export type RecentFile = {
  path: string;
  name: string;
  openedMs: number;
  /** The next word to read, as kept here before script-places.ts; not written any more. */
  position: number;
};

/** Paths in this phone's storage; settings/SettingsTransfer.kt (native/kotlin/shared) leaves the key out of transfers. */
const RECENTS_KEY = "teleprompter.recents";
const MAX_RECENTS = 12;

/** Last opened first. */
export function getRecentFiles(): RecentFile[] {
  try {
    const parsed: unknown = JSON.parse(getStringSetting(RECENTS_KEY, "[]"));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((file) => typeof file?.path === "string").map((file) => ({
      path: file.path,
      name: typeof file.name === "string" && file.name ? file.name : file.path.slice(file.path.lastIndexOf("/") + 1),
      openedMs: typeof file.openedMs === "number" ? file.openedMs : 0,
      position: typeof file.position === "number" && file.position >= 0 ? file.position : 0,
    }));
  } catch {
    return [];
  }
}

function saveRecentFiles(files: RecentFile[]): void {
  setStringSetting(RECENTS_KEY, JSON.stringify(files.slice(0, MAX_RECENTS)));
}

/** Put a file at the top of the list. */
export function addRecentFile(path: string, name: string): void {
  const files = getRecentFiles();
  const position = files.find((file) => file.path === path)?.position ?? 0;
  saveRecentFiles([{ path, name, openedMs: Date.now(), position }, ...files.filter((file) => file.path !== path)]);
}

export function removeRecentFile(path: string): void {
  saveRecentFiles(getRecentFiles().filter((file) => file.path !== path));
}

export function clearRecentFiles(): void {
  saveRecentFiles([]);
}
