/**
 * Recognizes a program waiting for one of several choices (the questions of
 * coding agents such as Claude Code), so that scrolling and clicking can answer
 * it. Taking anything else for a question is dangerous: many shells use the
 * same pointer as their prompt, where Up and Enter run a past command. So the
 * screen has to end in one whole block, and in doubt it is not a question:
 *
 *    Do you want to proceed?
 *    ❯ 1. Yes                      the pointer's last line on the screen
 *      2. No, and say what to do   another choice, its text in the same column
 *         instead                  (text that wraps goes further in)
 *
 *    Esc to cancel · Tab to amend  the keys, last on the screen
 */

/** A line with a pointer: what is before it, the space after it, and the choice. */
const POINTER_LINE = /^(\s*)[❯›](?:(\s+)(\S.*))?\s*$/;
/** The keys such a list names under itself. "esc to interrupt" only means the program is busy. */
const KEY_HINT = /\b(?:enter|return) to (?:confirm|select|submit|continue)\b|\besc to (?:cancel|exit|go back)\b/i;
const NUMBERED = /^(\d+)[.)]\s/;
/** The sides of a box drawn round the question, and lines that are only its top, bottom or a divider. */
const BOX_SIDES = /^(\s*)[│┃]|[│┃]\s*$/g;
const BOX_LINE = /^[\s─━╌╭╮╰╯┌┐└┘├┤]*$/;
/** The line or box top drawn over a question. What a question quotes stands further in, so it can't pass for one. */
const TOP_LINE = /^[─━╭┌][─━]+[─━╮┐]$/;
/** Lines between the last choice and the keys, at most. */
const MAX_HINT_GAP = 3;

const indentOf = (line: string): number => line.search(/\S/);
const numberOf = (choice: string): number | null => {
  const number = NUMBERED.exec(choice.trimStart())?.[1];
  return number ? Number(number) : null;
};

export type ChoicePrompt = {
  /** The highlighted choice, counted from 1. */
  choice: number;
  /** Whether the program numbers it, and so takes its digit for an answer. */
  isNumbered: boolean;
  /** The row of the screen it starts on. */
  row: number;
  /**
   * The question and its choices, the same whichever is highlighted: without the
   * keys, which can depend on that, and what moves above them (a spinner, a clock).
   */
  text: string;
};

/**
 * What the screen, given as its lines, asks if it waits for one of several
 * choices; otherwise null. Programs hide the cursor while they show such a
 * list; a shell, or a command that merely prints one, leaves it visible.
 */
export function choicePrompt(screen: readonly string[], isCursorVisible: boolean): ChoicePrompt | null {
  if (isCursorVisible) return null;
  const lines = screen.map((line) => {
    const inside = line.replace(BOX_SIDES, "$1 ").trimEnd();
    return BOX_LINE.test(inside) ? "" : inside;
  });
  const hint = lines.findLastIndex((line) => line !== "");
  const pointer = lines.findLastIndex((line) => POINTER_LINE.test(line));
  if (pointer < 0 || hint <= pointer || !KEY_HINT.test(lines[hint]!)) return null;
  const [, before, gap, choice] = POINTER_LINE.exec(lines[pointer]!)!;
  if (!choice) return null;

  // Only choices, their wrapped text and blank lines may stand between the two.
  const column = before!.length + 1 + gap!.length;
  const isChoice = (line: string) => indentOf(line) === column;
  const below = lines.slice(pointer + 1, hint);
  if (below.some((line) => line !== "" && (indentOf(line) < column || KEY_HINT.test(line)))) return null;
  const lastRow = lines.findLastIndex((line, row) => row < hint && line !== "");
  if (hint - lastRow - 1 > MAX_HINT_GAP) return null;

  const prompt = (highlighted: number, isNumbered: boolean, firstRow: number): ChoicePrompt =>
    ({ choice: highlighted, isNumbered, row: pointer, text: questionText(screen.slice(0, hint), firstRow) });
  /** Where a numbered list starts, or the top of the screen if that is out of view. */
  const firstNumbered = () => Math.max(0, lines.slice(0, pointer + 1).findLastIndex((line) => numberOf(line.replace(/[❯›]/, " ")) === 1));

  const number = numberOf(choice);
  if (number !== null) {
    const isNumbered = (line: string) => isChoice(line) && numberOf(line) !== null;
    const next = below.find(isNumbered);
    const previous = lines.slice(0, pointer).findLast(isNumbered);
    const isListed = (next && numberOf(next) === number + 1) || (previous && numberOf(previous) === number - 1);
    return isListed ? prompt(number, true, firstNumbered()) : null;
  }
  // Without numbers it could be a command and what it printed. Shell prompts
  // start at the left edge; such a list has to stand further in.
  if (!before) return null;
  let top = pointer;
  while (top > 0 && indentOf(lines[top - 1]!) >= column) top--;
  const above = lines.slice(top, pointer).filter(isChoice).length;
  // The row that submits several answers stands under the numbered ones, in the column of their texts.
  const numbered = /^\s*(\d+)[.)]\s+/.exec(lines[top - 1] ?? "");
  if (numbered?.[0].length === column) return prompt(Number(numbered[1]) + 1, false, firstNumbered());
  return above > 0 || below.some(isChoice) ? prompt(above + 1, false, top) : null;
}

/** The question whose first choice is on `firstRow`: from the line over it, or without one all there is. */
function questionText(screen: readonly string[], firstRow: number): string {
  const top = screen.findLastIndex((line, row) =>
    row < firstRow && TOP_LINE.test(line) && screen.slice(row + 1, firstRow).some((above) => !BOX_LINE.test(above)));
  return screen.slice(top + 1).join("\n").replace(/[❯›]/g, " ");
}
