import { File, knownFolders, path } from "@nativescript/core";
import { AppleHealthSource } from "../health/apple-health-source";
import type { HealthSource } from "../health/health-source";

declare const FaceclawHealth: any;

/** In the caches folder: private to the app, and never in a backup. */
const COPY_FILE = "apple-health.json";

function copyPath(): string {
  return path.join(knownFolders.temp().path, COPY_FILE);
}

let source: HealthSource | null = null;

/** Apple Health, which has what the watch records (main thread only). */
export function appleHealth(): HealthSource {
  if (source) return source;
  const health = FaceclawHealth.shared();
  source = new AppleHealthSource({
    onChange: (listener) => { health.changeHandler = listener; },
    accessState: (done) => health.accessState((state: string) => done(String(state))),
    requestAccess: (done) => health.requestAccess((error: string) => done(String(error ?? ""))),
    cancelRequest: () => health.cancelRequest(),
    setWatching: (watching) => health.setWatching(watching),
    read: (days, done) => health.readDaysCompletion(days, (json: string, error: string) => done(String(json ?? ""), String(error ?? ""))),
    loadCopy: () => {
      try {
        return File.exists(copyPath()) ? File.fromPath(copyPath()).readTextSync() : null;
      } catch (error) {
        console.warn(`health copy: ${error}`);
        return null;
      }
    },
    saveCopy: (json) => {
      const warn = (error: unknown) => console.warn(`health copy: ${error}`);
      try {
        File.fromPath(copyPath()).writeTextSync(json, warn);
      } catch (error) {
        warn(error);
      }
    },
  });
  return source;
}
