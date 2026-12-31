import { GrayImage, type UiFont } from "../../graphics/image";
import { truncateText } from "../../graphics/textwrap";
import { getDefaultLargeFont, getDefaultMediumFont, getDefaultSmallFont } from "../../graphics/ui-fonts";
import { voiceControlBridge, type VoiceControlState } from "../../native/voice-control";
import { type InputEvent } from "../../ui/gestures";
import { type Layer, type LayerContext } from "../../ui/layers";
import { type MenuItem } from "../../ui/menu";
import { lineStep } from "../../ui/metrics";
import { clamp } from "../../util/numeric-util";
import { readingTimeLabel, SpeakingPace } from "./reading-time";
import { layOutScript, type ScriptLayout } from "./script-layout";
import { ScriptTracker, type TokenizedScript } from "./script-tracker";
import { readingModeSetting, scrollSpeed, setScrollSpeed, textSizeSetting } from "./teleprompter-settings";

/** Beside the script, which has the whole panel to itself: the lenses blur toward its sides. */
const SIDE_MARGIN = 20;
const TOP_MARGIN = 8;
const FOOTER_GAP = 6;
/** The line being said stands this far down the page. */
const ANCHOR_FRACTION = 1 / 3;
const UNDERLINE_HEIGHT = 2;

const PAST_VALUE = 90;
const UPCOMING_VALUE = 190;
const CURRENT_VALUE = 255;
const FOOTER_VALUE = 110;

const SPEED_STEP = 10;
const MINUTE_MS = 60_000;
/** The place is saved this often as the script goes by, in case the app is killed. */
const SAVE_EVERY_WORDS = 25;
/** Not hearing anything for this long after listening was asked for, scrolling is offered instead. */
const VOICE_PATIENCE_MS = 15_000;
/** Following the voice, the end may be a mistake, so it goes on listening for this long. */
const END_LISTEN_MS = 60_000;

export type ReaderHooks = {
  requestRender: () => void;
  /** Hold continuous mic capture while the script follows the voice. */
  startCapture: () => void;
  stopCapture: () => void;
  savePlace: (position: number, words: number) => void;
  onClosed: () => void;
};

/**
 * A script being read out: past words dim, the next one underlined, moving
 * along with the speaker's voice (see ScriptTracker) or by itself at a steady
 * speed. A tap pauses and goes on. Up and down go back and forward a line,
 * which is also how to put a lost place right; while it scrolls by itself
 * they change its speed.
 */
export class TeleprompterReaderLayer implements Layer {
  private readonly tracker: ScriptTracker;
  private readonly pace = new SpeakingPace();
  private layout: ScriptLayout = { lines: [], wordLines: [] };
  private layoutKey = "";
  private mode = readingModeSetting.get();
  private running = false;
  private savedPosition: number;
  private voice: VoiceControlState | null = null;
  /** There has been no microphone or recognizer for a while: a tap scrolls instead. */
  private voiceLost = false;
  private patience: ReturnType<typeof setTimeout> | null = null;
  private endTimer: ReturnType<typeof setTimeout> | null = null;
  private lineTimer: ReturnType<typeof setTimeout> | null = null;
  /** When the word at the tracker's position came up, while the script scrolls by itself. */
  private wordSinceMs = 0;
  private unsubscribe: (() => void)[] = [];

  constructor(private readonly script: TokenizedScript, position: number, private readonly hooks: ReaderHooks) {
    this.tracker = new ScriptTracker(this.script.words);
    this.tracker.anchor(position);
    this.savedPosition = this.tracker.position;
  }

  /** It moves along, or would if it heard something. */
  get isRunning(): boolean {
    return this.running && !this.voiceLost;
  }

  /** Begin. Called once the layer is on its stack. */
  start(): void {
    let subscribing = true;
    this.unsubscribe = [
      voiceControlBridge.onStatus((state) => {
        this.onVoiceStatus(state);
        if (!subscribing && this.mode === "voice" && this.running) this.hooks.requestRender();
      }),
      voiceControlBridge.onTranscript(({ text, isFinal }) => this.onTranscript(text, isFinal)),
    ];
    subscribing = false;
    this.resume();
  }

  onRemoved(): void {
    this.pause();
    for (const unsubscribe of this.unsubscribe) unsubscribe();
    this.hooks.onClosed();
  }

  pause(): void {
    if (this.running) this.halt();
    this.savePlace();
  }

  menuItems(): MenuItem[] {
    const item = (label: string, act: () => void): MenuItem => ({
      label,
      onSelect: (ctx) => {
        ctx.stack.pop();
        act();
      },
    });
    const other = textSizeSetting.next();
    return [
      this.mode === "voice" ? item("Scroll by itself", () => this.setMode("scroll")) : item("Follow my voice", () => this.setMode("voice")),
      item("Restart", () => this.restart()),
      item(other === "large" ? "Larger text" : "Smaller text", () => void textSizeSetting.set(other)),
    ];
  }

  handleInput(event: InputEvent, ctx: LayerContext): void {
    switch (event.type) {
      case "scroll-up":
      case "scroll-down": {
        const down = event.type === "scroll-down";
        if (this.mode === "scroll" && this.running) this.changeSpeed(down ? SPEED_STEP : -SPEED_STEP);
        else this.moveLines(down ? 1 : -1);
        return;
      }
      case "click":
        if (this.finished) this.restart();
        else if (this.running && this.voiceLost) this.scrollInstead();
        else if (this.running) this.pause();
        else this.resume();
        return;
      case "double-click":
        ctx.stack.pop();
        return;
      default:
        return;
    }
  }

  paint(ctx: LayerContext): GrayImage {
    const { width, height, padding } = ctx.stack.getBaseSize();
    const image = new GrayImage(width, height, 0);
    const font = textSizeSetting.get() === "large" ? getDefaultLargeFont() : getDefaultMediumFont();
    const footerFont = getDefaultSmallFont();
    const margin = SIDE_MARGIN;
    const x = padding.left + margin;
    const textWidth = Math.max(1, width - padding.left - padding.right - 2 * margin);
    const footerY = height - padding.bottom - footerFont.lineHeight - UNDERLINE_HEIGHT;
    const textTop = padding.top + TOP_MARGIN;
    const step = lineStep(font);
    const rows = Math.max(1, Math.floor((footerY - FOOTER_GAP - textTop) / step));
    this.layOut(font, textWidth);

    const { lines } = this.layout;
    const current = this.currentLine();
    const top = clamp(current - Math.floor(rows * ANCHOR_FRACTION), 0, Math.max(0, lines.length - 1));
    const nextToken = this.finished ? this.script.tokens.length : this.script.wordTokens[this.tracker.position]!;
    for (let index = top; index < Math.min(lines.length, top + rows); index++) {
      const y = textTop + (index - top) * step;
      for (const word of lines[index]!.words) {
        const isNext = word.token === nextToken;
        const value = this.mode === "voice"
          ? (isNext ? CURRENT_VALUE : word.token < nextToken ? PAST_VALUE : UPCOMING_VALUE)
          : (this.finished || index < current ? PAST_VALUE : index === current ? CURRENT_VALUE : UPCOMING_VALUE);
        image.drawText(font, x + word.x, y, word.text, value);
        if (isNext && this.mode === "voice") image.fillRect(x + word.x, y + font.lineHeight - 1, word.width, UNDERLINE_HEIGHT, CURRENT_VALUE);
      }
    }
    this.paintFooter(image, footerFont, x, footerY, textWidth);
    return image;
  }

  /** What it is doing at the left, the time left at the right. */
  private paintFooter(image: GrayImage, font: UiFont, x: number, y: number, width: number): void {
    const left = this.script.words.length - this.tracker.position;
    const time = left > 0 ? readingTimeLabel(left, this.wordsPerMinute()) : "";
    const timeWidth = font.measureText(time);
    image.drawText(font, x + width - timeWidth, y, time, FOOTER_VALUE);
    const offer = this.running && this.voiceLost && !this.finished ? " Tap to scroll" : "";
    const label = truncateText(font, this.stateLabel(), width - timeWidth - SIDE_MARGIN - font.measureText(offer));
    image.drawText(font, x, y, label + offer, FOOTER_VALUE);
  }

  private stateLabel(): string {
    if (this.script.words.length === 0) return "Nothing to read";
    if (this.finished) return this.running ? "End, still listening" : "End";
    if (!this.running) return "Paused";
    if (this.mode === "scroll") return `${scrollSpeed()} words/min`;
    return this.voice?.listening ? "Listening" : this.voice?.status || "Listening";
  }

  private get finished(): boolean {
    return this.tracker.position >= this.script.words.length;
  }

  private wordsPerMinute(): number {
    return this.mode === "voice" ? this.pace.wordsPerMinute(scrollSpeed()) : scrollSpeed();
  }

  private layOut(font: UiFont, width: number): void {
    const key = `${font.fingerprintId}:${width}`;
    if (this.layoutKey === key) return;
    this.layoutKey = key;
    // A long script says most of its words many times.
    const widths = new Map<string, number>();
    this.layout = layOutScript(this.script, width, (text) => {
      let measured = widths.get(text);
      if (measured === undefined) widths.set(text, measured = font.measureText(text));
      return measured;
    });
    // The line that is being timed may end elsewhere now.
    if (this.running && this.mode === "scroll") this.scheduleLine();
  }

  /** The line of the next word; the last one once every word was said. */
  private currentLine(): number {
    const { lines, wordLines } = this.layout;
    return wordLines[this.tracker.position] ?? Math.max(0, lines.length - 1);
  }

  private resume(): void {
    if (this.finished || this.running) return;
    this.running = true;
    this.voiceLost = false;
    if (this.mode === "voice") {
      this.waitForVoice();
      this.hooks.startCapture();
    } else {
      this.wordSinceMs = Date.now();
      this.scheduleLine();
    }
  }

  /** Stop moving, whichever way it does. */
  private halt(): void {
    if (this.mode === "scroll") this.passWords();
    this.running = false;
    if (this.lineTimer) clearTimeout(this.lineTimer);
    if (this.patience) clearTimeout(this.patience);
    if (this.endTimer) clearTimeout(this.endTimer);
    this.lineTimer = this.patience = this.endTimer = null;
    if (this.mode === "voice") this.hooks.stopCapture();
  }

  private restart(): void {
    if (this.running) this.halt();
    this.tracker.anchor(0);
    this.resume();
    this.hooks.requestRender();
  }

  private setMode(mode: typeof this.mode): void {
    readingModeSetting.set(mode);
    if (this.running) this.halt();
    this.mode = mode;
    this.resume();
    this.hooks.requestRender();
  }

  /** Go to the start of the line above or below the current one, past lines without a word to say. */
  private moveLines(delta: 1 | -1): void {
    if (this.script.words.length === 0) return;
    if (delta > 0) {
      const next = this.nextLineWord();
      if (next < this.script.words.length) this.tracker.anchor(next);
    } else {
      const { lines } = this.layout;
      let line = this.finished ? this.currentLine() : this.currentLine() - 1;
      while (line > 0 && lines[line]!.firstWord >= this.tracker.position) line--;
      this.tracker.anchor(line > 0 ? lines[line]!.firstWord : 0);
    }
    this.moved();
  }

  private savePlace(): void {
    if (this.tracker.position === this.savedPosition) return;
    this.savedPosition = this.tracker.position;
    this.hooks.savePlace(this.tracker.position, this.script.words.length);
  }

  /** The position changed. Its last few words are saved on pausing or leaving. */
  private moved(): void {
    if (this.endTimer) clearTimeout(this.endTimer);
    this.endTimer = null;
    if (this.finished && this.running && this.mode === "voice") {
      this.endTimer = setTimeout(() => {
        this.pause();
        this.hooks.requestRender();
      }, END_LISTEN_MS);
    } else if (this.finished) {
      this.pause();
    } else if (Math.abs(this.tracker.position - this.savedPosition) >= SAVE_EVERY_WORDS) {
      this.savePlace();
    }
    this.hooks.requestRender();
  }

  // Following the voice.

  private onTranscript(text: string, isFinal: boolean): void {
    if (!this.running || this.mode !== "voice") return;
    if (!this.tracker.feed(text, isFinal)) return;
    this.pace.at(this.tracker.position, Date.now());
    this.moved();
  }

  private onVoiceStatus(state: VoiceControlState): void {
    this.voice = state;
    if (this.running && this.mode === "voice") this.waitForVoice();
  }

  private waitForVoice(): void {
    if (this.voice?.listening) {
      if (this.patience) clearTimeout(this.patience);
      this.patience = null;
      this.voiceLost = false;
      return;
    }
    this.patience ??= setTimeout(() => {
      this.voiceLost = true;
      this.hooks.requestRender();
    }, VOICE_PATIENCE_MS);
  }

  /** For this reading only: the choice stays for when there is a voice to follow again. */
  private scrollInstead(): void {
    this.halt();
    this.mode = "scroll";
    this.resume();
    this.hooks.requestRender();
  }

  // Scrolling by itself.

  private changeSpeed(change: number): void {
    this.passWords();
    setScrollSpeed(scrollSpeed() + change);
    this.scheduleLine();
  }

  /** Bring the position up to now, within the current line: only the timer starts the next one. */
  private passWords(): void {
    const wordMs = MINUTE_MS / scrollSpeed();
    const passed = Math.floor((Date.now() - this.wordSinceMs) / wordMs);
    const lastWord = this.nextLineWord() - 1;
    if (passed <= 0 || this.tracker.position >= lastWord) return;
    this.tracker.anchor(Math.min(this.tracker.position + passed, lastWord));
    this.wordSinceMs += passed * wordMs;
  }

  /** The first word of the next line that has one; the script's end on the last. */
  private nextLineWord(): number {
    const { lines } = this.layout;
    for (let line = this.currentLine() + 1; line < lines.length; line++) {
      if (lines[line]!.firstWord > this.tracker.position) return lines[line]!.firstWord;
    }
    return this.script.words.length;
  }

  private scheduleLine(): void {
    if (this.lineTimer) clearTimeout(this.lineTimer);
    const next = this.nextLineWord();
    const dueMs = this.wordSinceMs + ((next - this.tracker.position) * MINUTE_MS) / scrollSpeed();
    this.lineTimer = setTimeout(() => {
      this.tracker.anchor(next);
      this.wordSinceMs = Date.now();
      this.moved();
      if (this.running) this.scheduleLine();
    }, Math.max(0, dueMs - Date.now()));
  }
}
