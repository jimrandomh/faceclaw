/** Names to pick from for a folder, as most ways into the launcher can't type. */
import { FOLDER_NAME_MAX_LENGTH } from "./launcher-folders";

/** Each kind with the built-in apps it suits; also the order the names are offered in. */
const KINDS: ReadonlyArray<readonly [name: string, appIds: readonly string[]]> = [
  ["Daily", ["calendar", "weather", "timer", "notifications", "glanceboard"]],
  ["Work", ["files", "terminal", "t3code", "roam", "teleprompter"]],
  ["Games", ["blocks", "minesweeper", "freecell", "pinball", "flappy"]],
  ["Media", ["music"]],
  ["Tools", ["calculator", "compass", "microphones", "developer", "settings", "onboarding"]],
  ["Travel", ["navigate"]],
  ["Voice", ["transcribe", "translate"]],
  ["Health", ["health", "nightscout"]],
  ["Extras", ["evenhub"]],
];

/** Few enough to be read at a glance, with the way to say another one below them. */
const MAX_SUGGESTIONS = 6;

/** Names to offer for a folder with these apps, the ones that suit them first, without the names in use. */
export function suggestedFolderNames(appIds: readonly string[], inUse: readonly string[]): string[] {
  const taken = new Set(inUse.map((name) => name.toLowerCase()));
  const suits = (ids: readonly string[]) => appIds.filter((appId) => ids.includes(appId)).length;
  return KINDS.map(([name, ids]) => ({ name, suits: suits(ids) }))
    .filter(({ name }) => !taken.has(name.toLowerCase()))
    .sort((a, b) => b.suits - a.suits)
    .slice(0, MAX_SUGGESTIONS)
    .map(({ name }) => name);
}

/** What speech or a keyboard gave, as a name; empty when nothing is left of it. */
export function cleanFolderName(text: string): string {
  const words = text.replace(/\s+/g, " ").replace(/^[\s.,!?;:"]+|[\s.,!?;:"\u061f\u060c\u061b]+$/g, "");
  const letters = Array.from(words);
  if (letters.length) letters[0] = letters[0]!.toUpperCase();
  return letters.slice(0, FOLDER_NAME_MAX_LENGTH).join("").trim();
}
