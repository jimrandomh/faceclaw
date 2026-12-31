/** Asks Apple Maps from the app's worker: the main thread holds MapKit, and answers by id. */
import type { MapsQuery } from "./navigation-sensors-messages";
import { NavigateError } from "./navigate-error";

declare const global: any;

/** Apple's servers normally answer in well under a second. */
const MAPS_TIMEOUT_MS = 12_000;

const waiting = new Map<number, (json: string) => void>();
let nextId = 0;

export function askMaps(query: MapsQuery): Promise<string> {
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      waiting.delete(id);
      reject(new NavigateError("offline"));
    }, MAPS_TIMEOUT_MS);
    waiting.set(id, (json) => {
      clearTimeout(timer);
      resolve(json);
    });
    global.postMessage({ type: "navigation-sensors", request: { action: "maps", id, query } });
  });
}

export function receiveMapsAnswer(id: number, json: string): void {
  const answer = waiting.get(id);
  waiting.delete(id);
  answer?.(json);
}
