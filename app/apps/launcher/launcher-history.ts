/**
 * Undo for changes to the launcher's arrangement. It lives in memory: a way
 * back from a slip, not a record. The whole arrangement is
 * in two settings, so a step back is their values before the change.
 */
import { getStringSetting, setStringSetting } from "../../native/settings-store";
import { FOLDERS_STORAGE_KEY } from "./launcher-folders";
import { ORDER_STORAGE_KEY } from "./launcher-order";

const KEYS = [FOLDERS_STORAGE_KEY, ORDER_STORAGE_KEY] as const;
const MAX_STEPS = 20;

type State = readonly string[];
type Step = { before: State; after: State; group?: object };

const steps: Step[] = [];

function readState(): State {
  return KEYS.map((key) => getStringSetting(key, ""));
}

function isSame(a: State, b: State): boolean {
  return a.every((value, index) => value === b[index]);
}

/** Make a change that can be undone. Changes with the same `group` are undone together. */
export function change(make: () => void, group?: object): void {
  const before = readState();
  make();
  const after = readState();
  if (isSame(before, after)) return;
  const last = steps[steps.length - 1];
  if (group && last?.group === group && isSame(last.after, before)) {
    last.after = after;
    return;
  }
  steps.push({ before, after, group });
  if (steps.length > MAX_STEPS) steps.shift();
}

/** Not once something else (the assistant, a settings import) changed the grid since. */
export function canUndo(): boolean {
  const last = steps[steps.length - 1];
  return last !== undefined && isSame(last.after, readState());
}

export function undo(): void {
  if (!canUndo()) return;
  const { before } = steps.pop()!;
  KEYS.forEach((key, index) => {
    if (getStringSetting(key, "") !== before[index]) setStringSetting(key, before[index]!);
  });
}

/** The stored arrangement, for cheap change detection by the launcher window. */
export function getArrangementFingerprint(): string {
  return readState().join("\n");
}
