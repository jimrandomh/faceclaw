import { type ScriptToken, type TokenizedScript } from "./script-tracker";

/** What laying out needs of a font. */
export type MeasureText = (text: string) => number;

/** A word where it stands in its line; `token` indexes the script's tokens. */
export type PlacedWord = { token: number; x: number; width: number; text: string };

export type ScriptLine = {
  words: PlacedWord[];
  /** The first word to say in this line or after it (the script's word count when there is none). */
  firstWord: number;
};

export type ScriptLayout = {
  lines: ScriptLine[];
  /** The line of each word to say. */
  wordLines: number[];
};

/** Cut a word wider than a line into pieces that fit. */
function pieces(text: string, maxWidth: number, measure: MeasureText): string[] {
  if (measure(text) <= maxWidth) return [text];
  const result: string[] = [];
  let piece = "";
  for (const character of text) {
    if (piece && measure(piece + character) > maxWidth) {
      result.push(piece);
      piece = "";
    }
    piece += character;
  }
  return [...result, piece];
}

/** Lay a script out in lines at most `maxWidth` wide; blank lines between paragraphs stay. */
export function layOutScript(script: TokenizedScript, maxWidth: number, measure: MeasureText): ScriptLayout {
  const lines: ScriptLine[] = [];
  const wordLines: number[] = [];
  const space = measure(" ");
  let nextWord = 0;
  let paragraph = 0;
  for (let start = 0; start < script.tokens.length;) {
    let end = start;
    while (end < script.tokens.length && script.tokens[end]!.paragraph === script.tokens[start]!.paragraph) end++;
    const tokens = script.tokens.slice(start, end);
    // Any number of blank lines shows as one.
    if (lines.length > 0 && tokens[0]!.paragraph > paragraph + 1) lines.push({ words: [], firstWord: nextWord });
    paragraph = tokens[0]!.paragraph;
    nextWord = layOutParagraph(tokens, start, nextWord);
    start = end;
  }
  return { lines, wordLines };

  function layOutParagraph(tokens: ScriptToken[], firstToken: number, firstWord: number): number {
    let words: PlacedWord[] = [];
    let width = 0;
    let lineFirstWord = firstWord;
    let word = firstWord;
    const endLine = () => {
      lines.push({ words, firstWord: lineFirstWord });
      words = [];
      width = 0;
      lineFirstWord = word;
    };
    tokens.forEach((token, index) => {
      pieces(token.text, maxWidth, measure).forEach((piece, part) => {
        const pieceWidth = measure(piece);
        const gap = token.joined || part > 0 ? 0 : space;
        if (words.length > 0 && width + gap + pieceWidth > maxWidth) endLine();
        const x = words.length > 0 ? width + gap : 0;
        words.push({ token: firstToken + index, x, width: pieceWidth, text: piece });
        width = x + pieceWidth;
        if (part === 0 && token.wordIndex >= 0) {
          wordLines[token.wordIndex] = lines.length;
          word = token.wordIndex + 1;
        }
      });
    });
    endLine();
    return word;
  }
}
