import { decodeBase64 } from "../../util/base64";
import { utf8Decode } from "../evenhub/ehpk";

/**
 * How the scripts in a computer's folder (README.md, "Scripts from your
 * computers": keep the folder, extensions and size limit in sync) reach the
 * phone: a fixed shell script run over SSH, and the reading of what it prints. The computer lists its scripts when something changed; the phone
 * answers with the checksums of the texts it doesn't have; the computer sends
 * those. Nothing the phone or a file name says is ever run: names arrive as
 * base64, and the answer is only compared with checksums.
 *
 *   ALIVE                                          every POLL_S; nothing else while there is no folder
 *   LIST
 *   SCRIPT <checksum> <modified, s> <name, base64>
 *   END
 *   (the phone's answer: <checksum> <checksum> ...)
 *   TEXT <checksum> <text, base64>
 *   DONE
 */

const FOLDER = "$HOME/.faceclaw/teleprompter";
/** Newest first; more wouldn't be found in a list on the glasses. */
const MAX_SCRIPTS = 50;
/** Per script: 100,000 characters of at most 3 bytes, and room for a byte or two around them. */
export const MAX_SCRIPT_BYTES = 360_000;
/** All texts fetched at once; what doesn't fit is left out, oldest first. */
const MAX_FETCH_BYTES = 4_000_000;
const MAX_TITLE_LENGTH = 120;
const POLL_S = 5;

export type ListedScript = {
  title: string;
  /** The text's checksum and size, as cksum gives them. */
  sum: string;
  modifiedMs: number;
};

/**
 * The command. It runs under the user's login shell, which may be fish or csh,
 * so it is one line in one pair of single quotes, without single quotes or
 * backslashes of its own (as hostCommand in terminal/tmux-client.ts).
 */
export function feedCommand(): string {
  // Runs the function named by its argument for each script ($f, checksum $s), newest first. The "(" before a case pattern is for macOS's old bash.
  const each =
    "each() { n=0; ls -t 2>/dev/null | while IFS= read -r f; do " +
    'case "$f" in (.*) continue;; (*.[tT][xX][tT]|*.[mM][dD]) ;; (*) continue;; esac; ' +
    '[ -f "./$f" ] && [ ! -L "./$f" ] && [ -r "./$f" ] || continue; ' +
    's=$(cksum < "./$f" | tr -s " " "-"); s=${s%-}; ' +
    `[ "\${s#*-}" -le ${MAX_SCRIPT_BYTES} ] 2>/dev/null || continue; ` +
    `n=$((n+1)); [ $n -le ${MAX_SCRIPTS} ] || break; "$1"; done; }`;
  const oneLine = 'tr -d "[:space:]"';
  const list =
    'list() { echo "SCRIPT $s $(stat -c %Y "./$f" 2>/dev/null || stat -f %m "./$f" 2>/dev/null || echo 0) ' +
    `$(printf %s "$f" | base64 | ${oneLine})"; }`;
  const text = `text() { case " $w " in (*" $s "*) printf %s "TEXT $s "; base64 < "./$f" | ${oneLine}; echo;; esac; }`;
  const script = [
    each, list, text,
    "p=-",
    "while echo ALIVE; do " +
      // Inodes and sizes change with every write that replaces a file, so nothing is read until something changed.
      // A folder that isn't there may be on a disk that comes back, so it doesn't count as empty.
      `c=; cd "${FOLDER}" 2>/dev/null && c=$(ls -ltni 2>/dev/null); ` +
      'if [ -n "$c" ] && [ "$c" != "$p" ]; then echo LIST; each list; echo END; ' +
      "read -r w || exit 0; [ -z \"$w\" ] || each text; echo DONE; p=$c; fi; " +
      `cd /; sleep ${POLL_S}; done`,
  ].join("; ");
  return `exec /bin/sh -c '${script}'`;
}

function titleOf(encodedName: string): string {
  return utf8Decode(decodeBase64(encodedName))
    .replace(/\.(txt|md)$/i, "")
    .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069\ufffd]/g, " ")
    .trim()
    .slice(0, MAX_TITLE_LENGTH);
}

const sizeOf = (sum: string) => Number(sum.slice(sum.indexOf("-") + 1));

const SCRIPT_LINE = /^SCRIPT (\d{1,10}-\d{1,7}) (\d{1,12}) ([A-Za-z0-9+/=]{1,1400})$/;
const TEXT_LINE = /^TEXT (\d{1,10}-\d{1,7}) ([A-Za-z0-9+/=]*)$/;
const LONGEST_LINE = Math.ceil((MAX_SCRIPT_BYTES * 4) / 3) + 100;

export type FeedEvents = {
  hasText(sum: string): boolean;
  /** Answer the computer. */
  send(line: string): void;
  /** Everything the computer has, once all of it is here. */
  onScripts(scripts: ListedScript[], texts: Map<string, string>): void;
};

/** Reads one connection's lines. A list counts only once it arrived whole; anything unexpected in it is skipped. */
export class FeedReader {
  private scripts: ListedScript[] | null = null;
  private wanted = new Set<string>();
  private texts = new Map<string, string>();

  constructor(private readonly events: FeedEvents) {}

  line(line: string): void {
    if (line.length > LONGEST_LINE) return;
    if (line === "LIST") {
      this.scripts = [];
      this.wanted = new Set();
      this.texts = new Map();
    } else if (!this.scripts) {
      return;
    } else if (line === "END") {
      this.askForTexts(this.scripts);
    } else if (line === "DONE") {
      this.events.onScripts(this.scripts, this.texts);
      this.scripts = null;
    } else if (line.startsWith("SCRIPT ")) {
      this.addScript(this.scripts, line);
    } else {
      this.addText(line);
    }
  }

  private addScript(scripts: ListedScript[], line: string): void {
    const match = SCRIPT_LINE.exec(line);
    if (!match || scripts.length >= MAX_SCRIPTS || sizeOf(match[1]!) > MAX_SCRIPT_BYTES) return;
    let title = "";
    try {
      title = titleOf(match[3]!);
    } catch {
      // A name that isn't text.
    }
    if (title) scripts.push({ title, sum: match[1]!, modifiedMs: Number(match[2]) * 1000 });
  }

  private askForTexts(scripts: ListedScript[]): void {
    let bytes = 0;
    for (const { sum } of scripts) {
      if (this.events.hasText(sum) || this.wanted.has(sum)) continue;
      bytes += sizeOf(sum);
      if (bytes > MAX_FETCH_BYTES) break;
      this.wanted.add(sum);
    }
    this.events.send([...this.wanted].join(" "));
  }

  private addText(line: string): void {
    const match = TEXT_LINE.exec(line);
    if (!match || !this.wanted.has(match[1]!)) return;
    const [, sum, encoded] = match as unknown as [string, string, string];
    const size = (encoded.length / 4) * 3 - (/=*$/.exec(encoded)![0].length);
    // Cut off, or changed while it was read: the next list has it again.
    if (size === sizeOf(sum)) this.texts.set(sum, encoded);
  }
}
