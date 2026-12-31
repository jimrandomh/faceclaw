/**
 * The calculator's front: the sum and its answer, large, over the earlier
 * sums and a keypad.
 *
 * Nothing is lit until the wearer reaches for the keypad, and until then a
 * tap speaks. Four-way input moves from key to key, starting at the 5 in the
 * middle; a watch crown runs through the keys in reading order; the glasses'
 * arms and the ring, which only go up and down, pick a row first and then
 * the key in it, as in the launcher. A double tap goes back the same way.
 */
import { getFont } from "../../graphics/bdffont";
import { renderSvgIcon } from "../../graphics/icons";
import { GrayImage, type UiFont } from "../../graphics/image";
import { ensurePreinstalledFonts, installedFontPath } from "../../graphics/installed-fonts";
import { truncateLeft, truncateText, wrapText } from "../../graphics/textwrap";
import { TtfFont } from "../../graphics/ttf-font";
import { getDefaultMediumFont, getDefaultSmallFont, getUiFontSelection } from "../../graphics/ui-fonts";
import { type InputEvent, isWatchInput } from "../../ui/gestures";
import { type Layer, type LayerContext } from "../../ui/layers";
import { scrollToKeepSelectionVisible } from "../../ui/menu";
import { centeredTextY, lineStep } from "../../ui/metrics";
import { shell } from "../../ui/shell/shell";
import { paddedRect, type Viewport } from "../../ui/viewport";
import { clamp } from "../../util/numeric-util";
import {
  BACKSPACE,
  BRACKETS,
  type CalculatorAnswer,
  type CalculatorKey,
  type CalculatorModel,
  CLEAR,
  type EarlierSum,
  EQUALS,
} from "./calculator-model";
import { isWorthAnswering } from "./calculator-commands";
import { type CalculatorMicrophone, MICROPHONE_ON } from "./microphone";
import { DIVIDE, isDigit, MINUS, PERCENT, PLUS, TIMES } from "./sum";

const KEYS: readonly (readonly CalculatorKey[])[] = [
  ["7", "8", "9", DIVIDE, BACKSPACE],
  ["4", "5", "6", TIMES, PERCENT],
  ["1", "2", "3", MINUS, BRACKETS],
  [CLEAR, "0", ".", PLUS, EQUALS],
];
const ROWS = KEYS.length;
const COLUMNS = KEYS[0]!.length;
/** The 5: no digit is more than two moves away. */
const START = { row: 1, column: 1 };

/** The sum and answer's share of the height, and the keypad's of the width. */
const DISPLAY_SHARE = 0.36;
const KEYPAD_SHARE = 0.58;
/** The line of the sum's share of the display. */
const SUM_LINE_SHARE = 0.24;
/** Between the earlier sums and the keypad. */
const HISTORY_GAP = 16;
/** Beside an earlier sum in its highlight, and between it and its answer on one line. */
const HISTORY_INSET = 10;
/** An earlier sum cut shorter than this isn't worth its place. */
const MIN_SUM_LENGTH = 6;
/** Around the lit key, so that neighbours never touch. */
const KEY_INSET = 2;
const KEY_RADIUS = 10;
/** The keypad's text, as a share of a row's height. */
const KEY_TEXT_SHARE = 0.6;

/** Text sizes, largest first; the first that fits is used. */
const TEXT_SIZES = [104, 88, 76, 64, 56, 48, 42, 36, 32, 28, 24, 20, 17, 14];
/** Words are easier to take in than digits, and smaller. */
const MAX_WORDS_SIZE = 32;
const MAX_WORD_LINES = 2;
/** A power of ten's exponent against the digits. */
const EXPONENT_SCALE = 0.55;

const ANSWER_VALUE = 255;
const LIVE_ANSWER_VALUE = 205;
const EMPTY_VALUE = 110;
const SUM_VALUE = 160;
const HISTORY_SUM_VALUE = 120;
const LIT_HISTORY_SUM_VALUE = 180;
const HISTORY_ANSWER_VALUE = 190;
const HINT_VALUE = 140;
const DIGIT_VALUE = 225;
const SIGN_VALUE = 165;
const LIT_VALUE = 255;
/** Brighter than a menu's highlight, as the eyes are on the answer more than on the key. */
const LIT_FILL = 40;
const LIT_STROKE = 110;

const HINT = "Tap and say a sum";
const LISTENING = "listening…";

/** Lucide's "delete". */
const BACKSPACE_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke-linecap="round" stroke-linejoin="round"><path d="M10 5a2 2 0 0 0-1.344.519l-6.328 5.74a1 1 0 0 0 0 1.481l6.328 5.741A2 2 0 0 0 10 19h10a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2z"/><path d="m12 9 6 6"/><path d="m18 9-6 6"/></svg>';
/** Without the icon. */
const BACKSPACE_TEXT = "«";

/** What is lit: nothing, a row to pick a key from, a key, or an earlier sum. */
type Lit = "nothing" | "row" | "key" | "history";

type Rect = { x: number; y: number; width: number; height: number };
type Layout = { display: Rect; history: Rect; keypad: Rect };

function layoutFor(viewport: Viewport): Layout {
  const { x, y, width, height } = paddedRect(viewport);
  const displayHeight = Math.round(height * DISPLAY_SHARE);
  const keypadWidth = Math.round(width * KEYPAD_SHARE);
  const below = { y: y + displayHeight, height: height - displayHeight };
  return {
    display: { x, y, width, height: displayHeight },
    history: { x, width: width - keypadWidth - HISTORY_GAP, ...below },
    keypad: { x: x + width - keypadWidth, width: keypadWidth, ...below },
  };
}

function keyRect({ keypad }: Layout, row: number, column: number): Rect {
  const width = keypad.width / COLUMNS, height = keypad.height / ROWS;
  const left = Math.round(keypad.x + column * width), top = Math.round(keypad.y + row * height);
  return { x: left, y: top, width: Math.round(keypad.x + (column + 1) * width) - left, height: Math.round(keypad.y + (row + 1) * height) - top };
}

/** What input goes to next; only outlined while the app hasn't got the input. */
function drawLit(image: GrayImage, { x, y, width, height }: Rect, isFocused: boolean): void {
  const box = [x + KEY_INSET, y + KEY_INSET, width - 2 * KEY_INSET, height - 2 * KEY_INSET] as const;
  if (isFocused) image.fillRoundedRect(...box, LIT_FILL, KEY_RADIUS);
  image.drawRoundedRect(...box, LIT_STROKE, KEY_RADIUS);
}

/** The UI's own typeface at any size. */
function fontOfSize(size: number): UiFont {
  const selection = getUiFontSelection();
  if (selection.kind === "ttf") {
    ensurePreinstalledFonts();
    const font = TtfFont.load(installedFontPath(selection.file), size);
    if (font) return font;
  }
  return size >= 32 ? getFont("terminus32") : size >= 24 ? getFont("terminus24") : getDefaultMediumFont();
}

function largestFont(height: number, fits: (font: UiFont) => boolean = () => true, maxSize = Infinity): UiFont | null {
  for (const size of TEXT_SIZES) {
    if (size > maxSize) continue;
    const font = fontOfSize(size);
    if (font.lineHeight <= height && fits(font)) return font;
  }
  return null;
}

export class KeypadLayer implements Layer {
  readonly acceptsDirectional = true;
  private lit: Lit = "nothing";
  private row = START.row;
  private column = START.column;
  private historyIndex = 0;
  private historyTop = 0;
  /** What was lit before the earlier sums were. */
  private litBeforeHistory: Lit = "nothing";

  /** `ask` is given what is said or typed. */
  constructor(
    private readonly model: CalculatorModel,
    private readonly microphone: CalculatorMicrophone,
    private readonly ask: (text: string) => void,
  ) {}

  /** Come back to: ready to speak, unless a sum was left half entered. */
  onFocus(): void {
    if (!this.model.isEntering) this.unlight();
  }

  showHistory(): void {
    if (!this.model.earlierSums.length) return;
    if (this.lit !== "history") this.litBeforeHistory = this.lit;
    this.lit = "history";
    this.historyIndex = 0;
  }

  receiveTextInput(text: string): void {
    this.unlight();
    this.ask(text);
  }

  /** Speech while the microphone stays on may not be meant for the calculator. */
  hear(text: string, isDictated: boolean): void {
    if (isDictated || isWorthAnswering(text)) this.receiveTextInput(text);
  }

  handleInput(event: InputEvent): void {
    // Any gesture ends the listening, and a tap or double tap does only that.
    if (this.microphone.isDictating && event.type !== "ring-press") {
      this.microphone.cancelDictation();
      if (event.type === "click" || event.type === "double-click") return;
    }
    switch (event.type) {
      case "double-click":
        this.goBack(event);
        return;
      case "click":
        this.select(event);
        return;
      case "scroll-up":
      case "scroll-down":
        this.scroll(event.type === "scroll-down" ? 1 : -1, isWatchInput(event));
        return;
      case "swipe-up":
      case "swipe-down":
        this.moveVertically(event.type === "swipe-down" ? 1 : -1);
        return;
      case "swipe-left":
      case "swipe-right":
        this.moveSideways(event.type === "swipe-right" ? 1 : -1);
        return;
      default:
        return;
    }
  }

  /** A touch on the phone's mirror: presses the key, or takes the earlier answer, that is there. */
  hitTest(x: number, y: number, ctx: LayerContext): boolean {
    const layout = layoutFor(ctx.stack.getBaseSize());
    for (let row = 0; row < ROWS; row++) {
      for (let column = 0; column < COLUMNS; column++) {
        const key = keyRect(layout, row, column);
        if (x < key.x || x >= key.x + key.width || y < key.y || y >= key.y + key.height) continue;
        this.model.press(KEYS[row]![column]!);
        return true;
      }
    }
    const { history } = layout;
    const line = Math.floor((y - history.y) / (history.height / ROWS));
    const entry = line >= 0 && x < history.x + history.width ? this.model.earlierSums[this.historyTop + line] : undefined;
    if (entry) this.model.reuse(entry);
    return true;
  }

  // -------------------------------------------------------------------------
  // Moving and pressing

  private unlight(): void {
    this.lit = "nothing";
    this.row = START.row;
    this.column = START.column;
  }

  private select(event: InputEvent): void {
    switch (this.lit) {
      case "nothing":
        this.microphone.beginDictation();
        return;
      case "row":
        this.lit = "key";
        return;
      case "key":
        this.model.press(KEYS[this.row]![this.column]!);
        // The next key may be in any row.
        if (!isWatchInput(event)) this.lit = "row";
        return;
      case "history": {
        const entry = this.model.earlierSums[this.historyIndex];
        if (entry) this.model.reuse(entry);
        this.leaveHistory();
      }
    }
  }

  private goBack(event: InputEvent): void {
    if (this.lit === "history") this.leaveHistory();
    else if (this.lit === "key" && !isWatchInput(event)) this.lit = "row";
    // With nothing lit a tap speaks again.
    else if (this.lit !== "nothing") this.unlight();
    else shell.yieldFocusToSidebar();
  }

  private leaveHistory(): void {
    this.lit = this.litBeforeHistory;
  }

  private moveInHistory(step: number): void {
    this.historyIndex = clamp(this.historyIndex + step, 0, this.model.earlierSums.length - 1);
  }

  private scroll(step: number, isCrown: boolean): void {
    if (this.lit === "history") {
      this.moveInHistory(step);
    } else if (isCrown) {
      const count = ROWS * COLUMNS;
      const index = (this.row * COLUMNS + this.column + step + count) % count;
      this.row = Math.floor(index / COLUMNS);
      this.column = index % COLUMNS;
      this.lit = "key";
    } else if (this.lit === "key") {
      this.column = (this.column + step + COLUMNS) % COLUMNS;
    } else {
      this.row = (this.row + step + ROWS) % ROWS;
      this.lit = "row";
    }
  }

  private moveVertically(step: number): void {
    if (this.lit === "history") {
      this.moveInHistory(step);
      return;
    }
    this.row = clamp(this.row + step, 0, ROWS - 1);
    this.lit = "key";
  }

  /** Left of the keypad are the earlier sums, and left of those the way out. */
  private moveSideways(step: number): void {
    if (this.lit === "history") {
      if (step > 0) this.leaveHistory();
      else shell.yieldFocusToSidebar();
      return;
    }
    if (this.column + step < 0) {
      if (this.model.earlierSums.length) this.showHistory();
      else shell.yieldFocusToSidebar();
      return;
    }
    this.column = Math.min(COLUMNS - 1, this.column + step);
    this.lit = "key";
  }

  // -------------------------------------------------------------------------
  // Paint

  paint(ctx: LayerContext): GrayImage {
    const viewport = ctx.stack.getBaseSize();
    const image = new GrayImage(viewport.width, viewport.height, 0);
    const layout = layoutFor(viewport);
    const isFocused = ctx.stack.isFocused();
    this.paintDisplay(image, layout.display);
    this.paintHistory(image, layout.history, isFocused);
    this.paintKeypad(image, layout, isFocused);
    return image;
  }

  private paintDisplay(image: GrayImage, display: Rect): void {
    const sumHeight = Math.max(Math.round(display.height * SUM_LINE_SHARE), getDefaultMediumFont().lineHeight);
    const sumFont = largestFont(sumHeight) ?? getDefaultSmallFont();
    const right = display.x + display.width;
    if (this.microphone.isDictating) {
      image.drawText(sumFont, right - sumFont.measureText(LISTENING), display.y, LISTENING, ANSWER_VALUE);
      return;
    }
    let sumWidth = display.width;
    if (this.microphone.isListening) {
      const font = getDefaultSmallFont();
      image.drawText(font, display.x, display.y, MICROPHONE_ON, HINT_VALUE);
      sumWidth -= font.measureText(MICROPHONE_ON) + HISTORY_GAP;
    }
    const sum = truncateLeft(sumFont, this.model.sumLine, sumWidth);
    if (sum) image.drawText(sumFont, right - sumFont.measureText(sum), display.y, sum, SUM_VALUE);

    const answer = this.model.answer;
    if (!answer) return;
    const box = { ...display, y: display.y + sumHeight, height: display.height - sumHeight };
    if (answer.kind === "words") this.paintWords(image, box, answer.text);
    else this.paintNumber(image, box, answer);
  }

  private paintNumber(image: GrayImage, box: Rect, { number, unit, isFinal }: Extract<CalculatorAnswer, { kind: "number" }>): void {
    const text = number.exponent === null ? number.digits + unit : `${number.digits} ${TIMES} 10`;
    const exponent = number.exponent === null ? "" : String(number.exponent).replace("-", MINUS);
    const exponentFont = (font: UiFont) => largestFont(font.lineHeight * EXPONENT_SCALE) ?? getDefaultSmallFont();
    const widthIn = (font: UiFont) => font.measureText(text) + (exponent ? exponentFont(font).measureText(exponent) : 0);
    const font = largestFont(box.height, (candidate) => widthIn(candidate) <= box.width) ?? getDefaultSmallFont();
    const value = isFinal ? ANSWER_VALUE : this.model.isEmpty ? EMPTY_VALUE : LIVE_ANSWER_VALUE;
    const x = box.x + box.width - widthIn(font), y = centeredTextY(font, box.y, box.height);
    image.drawText(font, x, y, text, value);
    if (exponent) image.drawText(exponentFont(font), x + font.measureText(text), y, exponent, value);
  }

  private paintWords(image: GrayImage, box: Rect, text: string): void {
    const oneLine = largestFont(box.height, (font) => font.measureText(text) <= box.width, MAX_WORDS_SIZE);
    const font = oneLine ?? getDefaultMediumFont();
    const wrapped = wrapText(font, text, box.width);
    const lines = wrapped.slice(0, MAX_WORD_LINES);
    if (wrapped.length > MAX_WORD_LINES) lines.push(truncateText(font, `${lines.pop()}...`, box.width));
    const step = lineStep(font);
    const top = box.y + Math.round((box.height - lines.length * step) / 2);
    lines.forEach((line, index) => {
      image.drawText(font, box.x + box.width - font.measureText(line), top + index * step, line, ANSWER_VALUE);
    });
  }

  private paintHistory(image: GrayImage, box: Rect, isFocused: boolean): void {
    const font = getDefaultSmallFont();
    const entries = this.model.earlierSums;
    if (!entries.length) {
      if (!this.model.isEmpty || this.lit !== "nothing") return;
      const lines = wrapText(font, HINT, box.width);
      const top = box.y + Math.round((box.height - lines.length * lineStep(font)) / 2);
      lines.forEach((line, index) => image.drawText(font, box.x, top + index * lineStep(font), line, HINT_VALUE));
      return;
    }
    const isLit = this.lit === "history";
    this.historyIndex = isLit ? clamp(this.historyIndex, 0, entries.length - 1) : 0;
    this.historyTop = isLit ? scrollToKeepSelectionVisible(this.historyTop, this.historyIndex, ROWS, entries.length) : 0;
    // One beside each row of keys.
    entries.slice(this.historyTop, this.historyTop + ROWS).forEach((entry, line) => {
      const top = Math.round(box.y + (line * box.height) / ROWS);
      const row = { x: box.x, y: top, width: box.width, height: Math.round(box.y + ((line + 1) * box.height) / ROWS) - top };
      const isSelected = isLit && this.historyTop + line === this.historyIndex;
      if (isSelected) drawLit(image, row, isFocused);
      this.paintEarlierSum(image, entry, row, isSelected);
    });
  }

  /** The sum over its answer where a row has room for both, else beside it. */
  private paintEarlierSum(image: GrayImage, entry: EarlierSum, row: Rect, isSelected: boolean): void {
    const small = getDefaultSmallFont(), medium = getDefaultMediumFont();
    const answerValue = isSelected ? LIT_VALUE : HISTORY_ANSWER_VALUE;
    const sumValue = isSelected ? LIT_HISTORY_SUM_VALUE : HISTORY_SUM_VALUE;
    const x = row.x + HISTORY_INSET, width = row.width - 2 * HISTORY_INSET, right = x + width;
    const isTwoLines = row.height >= lineStep(small) + medium.lineHeight + 2 * KEY_INSET;
    if (isTwoLines) {
      const top = row.y + Math.round((row.height - lineStep(small) - medium.lineHeight) / 2);
      // Half a number would be a wrong one.
      const fits = (font: UiFont) => font.measureText(entry.answer) <= width;
      const answerFont = fits(medium) ? medium : largestFont(medium.lineHeight, fits) ?? small;
      const sum = truncateText(small, entry.sum, width);
      image.drawText(small, right - small.measureText(sum), top, sum, sumValue);
      image.drawText(answerFont, right - answerFont.measureText(entry.answer), top + lineStep(small), entry.answer, answerValue);
      return;
    }
    const y = centeredTextY(small, row.y, row.height);
    const answer = truncateText(small, entry.answer, width);
    const room = width - small.measureText(answer) - HISTORY_INSET;
    const sum = truncateText(small, entry.sum, room);
    image.drawText(small, right - small.measureText(answer), y, answer, answerValue);
    const isTelling = sum === entry.sum || sum.length >= MIN_SUM_LENGTH;
    if (isTelling && small.measureText(sum) <= room) image.drawText(small, x, y, sum, sumValue);
  }

  private paintKeypad(image: GrayImage, layout: Layout, isFocused: boolean): void {
    if (this.lit === "row") {
      const first = keyRect(layout, this.row, 0);
      drawLit(image, { ...first, width: layout.keypad.width }, isFocused);
    }
    const textSize = Math.round((layout.keypad.height / ROWS) * KEY_TEXT_SHARE);
    KEYS.forEach((keys, row) => keys.forEach((key, column) => {
      const cell = keyRect(layout, row, column);
      const isLit = this.lit === "key" && row === this.row && column === this.column;
      if (isLit) drawLit(image, cell, isFocused);
      this.paintKey(image, key, cell, isLit, textSize);
    }));
  }

  private paintKey(image: GrayImage, key: CalculatorKey, cell: Rect, isLit: boolean, size: number): void {
    if (key === BACKSPACE) {
      const icon = renderSvgIcon("calculator-backspace", BACKSPACE_SVG, size);
      if (icon) {
        const value = isLit ? LIT_VALUE : SIGN_VALUE;
        image.drawImage(icon.dimmed(value / LIT_VALUE), cell.x + Math.round((cell.width - size) / 2), cell.y + Math.round((cell.height - size) / 2));
        return;
      }
    }
    const font = largestFont(cell.height, undefined, size) ?? getDefaultSmallFont();
    const text = key === BACKSPACE ? BACKSPACE_TEXT : key;
    const x = cell.x + Math.round((cell.width - font.measureText(text)) / 2);
    image.drawText(font, x, centeredTextY(font, cell.y, cell.height), text, isLit ? LIT_VALUE : isDigit(key) || key === "." ? DIGIT_VALUE : SIGN_VALUE);
  }
}
