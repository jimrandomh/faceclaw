import { appFilesDirPath, deletePathRecursively, readBinaryFile, writeBinaryFile } from "../../native/file-access";
import { decodeBase64 } from "../../util/base64";
import { utf8Decode } from "../evenhub/ehpk";
import { type ListedScript } from "./script-feed";
import { tokenizeScript } from "./script-tracker";

/** A script in the folder of one of the user's computers, as last seen there. */
export type AgentScript = ListedScript & { computer: string; words: number };

/**
 * The phone's copy of the scripts from computers, so they are there without the
 * computers. An index, and one file per text named after its checksum. The
 * texts stay in the base64 they arrived in until they are read.
 */
const directory = () => `${appFilesDirPath()}/teleprompter`;
const indexPath = () => `${directory()}/index.json`;
const textPath = (sum: string) => `${directory()}/${sum}.txt.b64`;

// Files are written as bytes; these are ASCII only (JSON is escaped to it), which keeps that simple in every runtime.
const CHUNK = 8192;

function writeAscii(path: string, text: string): boolean {
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
  return writeBinaryFile(path, bytes);
}

function readAscii(path: string): string | null {
  const bytes = readBinaryFile(path);
  if (!bytes) return null;
  let text = "";
  for (let i = 0; i < bytes.length; i += CHUNK) text += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  return text;
}

const asciiJson = (value: unknown) =>
  JSON.stringify(value).replace(/[\u007f-\uffff]/g, (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`);

/** Everything but line breaks and tabs that isn't text, and marks that would turn the text's direction around. */
const UNREADABLE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ufeff]/g;

export function plainText(text: string): string {
  return text.replace(UNREADABLE, "");
}

function isAgentScript(value: any): value is AgentScript {
  return typeof value?.computer === "string" && typeof value.title === "string" && /^\d+-\d+$/.test(value.sum)
    && typeof value.modifiedMs === "number" && typeof value.words === "number";
}

export class AgentScripts {
  private scripts: AgentScript[];

  constructor() {
    try {
      const parsed: unknown = JSON.parse(readAscii(indexPath()) ?? "[]");
      this.scripts = Array.isArray(parsed) ? parsed.filter(isAgentScript) : [];
    } catch {
      this.scripts = [];
    }
  }

  /** Newest first; the same script on several computers once. */
  list(): AgentScript[] {
    const seen = new Set<string>();
    return [...this.scripts].sort((a, b) => b.modifiedMs - a.modifiedMs).filter(({ title, sum }) => {
      const key = `${sum} ${title}`;
      return !seen.has(key) && !!seen.add(key);
    });
  }

  hasText(sum: string): boolean {
    return this.scripts.some((script) => script.sum === sum);
  }

  /** The script's text; null when its file is gone or isn't text. */
  read(sum: string): string | null {
    try {
      const encoded = readAscii(textPath(sum));
      return encoded === null ? null : plainText(utf8Decode(decodeBase64(encoded)));
    } catch {
      return null;
    }
  }

  /** What a computer has now, with the texts that weren't here yet (base64, by checksum). True when the list changed. */
  update(computer: string, listed: readonly ListedScript[], texts: ReadonlyMap<string, string>): boolean {
    // Counted here and not by the computer: Chinese and Japanese have no spaces between words.
    const stored = new Map(this.scripts.map((script) => [script.sum, script.words]));
    for (const { sum } of listed) {
      const text = texts.get(sum);
      if (text !== undefined && !stored.has(sum) && writeAscii(textPath(sum), text)) stored.set(sum, tokenizeScript(this.read(sum) ?? "").words.length);
    }
    const scripts = listed.filter(({ sum }) => stored.has(sum)).map((script) => ({ ...script, computer, words: stored.get(script.sum)! }));
    return this.replace([...this.scripts.filter((script) => script.computer !== computer), ...scripts]);
  }

  /** Forget the scripts of computers that aren't set up any more. */
  keepOnly(computers: readonly string[]): boolean {
    return this.replace(this.scripts.filter((script) => computers.includes(script.computer)));
  }

  private replace(scripts: AgentScript[]): boolean {
    const index = asciiJson(scripts);
    if (index === asciiJson(this.scripts)) return false;
    const before = this.scripts;
    this.scripts = scripts;
    // The index first: a text without an entry is only wasted space, an entry without its text can't be opened.
    writeAscii(indexPath(), index);
    for (const sum of new Set(before.map((script) => script.sum))) {
      if (!this.hasText(sum)) deletePathRecursively(textPath(sum));
    }
    return true;
  }
}
