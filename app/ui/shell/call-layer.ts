import { getTerminusFont } from "../../graphics/bdffont";
import type { GrayImage, UiFont } from "../../graphics/image";
import { installedFontPath } from "../../graphics/installed-fonts";
import { truncateText, wrapText } from "../../graphics/textwrap";
import { TtfFont } from "../../graphics/ttf-font";
import { getDefaultLargeFont, getDefaultMediumFont, getUiFontSelection } from "../../graphics/ui-fonts";
import { invokeNotificationAction, readNotificationIconByKey, type AndroidNotification } from "../../native/notification-icons";
import { renderPassAllowsStaleData } from "../../util/render-freshness";
import type { InputEvent } from "../gestures";
import type { Layer, LayerContext, PaintBelow } from "../layers";
import { centeredTextY } from "../metrics";
import { SHELL_OPAQUE_BLACK } from "./geometry";
import { firstLines } from "./notification-banner";

/** Input this soon was on its way to whatever the call came up over, so it chooses nothing. */
const SETTLE_MS = 1000;
/** A call that is answered or declined stops ringing, which closes the card. If it still rings after this long, it says so. */
const RESULT_MS = 5000;
const NAME_LINES = 2;
/** The caller's name is the largest text there is: in the UI's font at this size, or in Terminus at its largest. */
const NAME_FONT_SIZE = 38;
const NAME_TERMINUS_SIZE = 32;
const MARGIN = 20;
/** Keeps the card's surface within the glasses' 64 KiB. */
const MAX_WIDTH = 500;
const PADDING = 16;
const LINE_GAP = 8;
const ICON_GAP = 10;
const RADIUS = 14;
const BORDER = 150;
const NAME_GRAY = 255;
const LABEL_GRAY = 190;
const NOTE_GRAY = 160;
/** How bright what is under a call stays. */
const DIM_BELOW = 0.3;

const BUTTON_GAP = 10;
const BUTTON_PADDING_X = 14;
const BUTTON_PADDING_Y = 7;
const BUTTON_RADIUS = 9;
const BUTTON_STROKE = 60;
const BUTTON_TEXT = 185;
const CHOSEN_FILL = 40;
const CHOSEN_GRAY = 255;
/** The triangle beside a button's label, which says which way to scroll for it: half as high as it is wide. */
const MARK_WIDTH = 12;
const MARK_GAP = 8;

/** ANCS ActionIDs, as in notification.actions: what answers a call, and what declines it. */
const ANSWER = 0;
const DECLINE = 1;
type Answer = typeof ANSWER | typeof DECLINE;
type Choice = { action: Answer; label: string; way: "up" | "down" };

/** Names of the iPhone's own calling apps, for a call that arrives before the iPhone has said them. */
const CALL_APP_NAMES: Readonly<Record<string, string>> = {
  "com.apple.mobilephone": "Phone",
  "com.apple.facetime": "FaceTime",
};

/**
 * A ringing call. Nothing is chosen at first, so a stray tap does nothing: a
 * scroll or swipe chooses Decline or Answer, and only then a tap does it.
 * Going back hides the card and lets the iPhone ring on.
 */
export class CallLayer implements Layer {
  readonly acceptsDirectional = true;
  readonly dimUnderneath = DIM_BELOW;
  private readonly shownAtMs = Date.now();
  private chosen: Answer | null = null;
  private result: "waiting" | "still-ringing" | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly host: {
    /** The call as it is now; undefined once it stopped ringing. */
    call: () => AndroidNotification | undefined;
    /** Where the card goes: the middle of this. */
    area: () => { x: number; y: number; width: number; height: number };
    close: () => void;
    /** What it says changed without input. */
    changed: () => void;
    /** The card left the display, however it went. */
    removed: () => void;
  }) {}

  paint(_ctx: LayerContext, paintBelow: PaintBelow): GrayImage {
    const image = paintBelow();
    const call = this.host.call();
    if (!call) return image;
    const medium = getDefaultMediumFont(), large = getDefaultLargeFont();
    const area = this.host.area();
    const width = Math.min(area.width - 2 * MARGIN, MAX_WIDTH), textWidth = width - 2 * PADDING;
    const x = area.x + Math.round((area.width - width) / 2);
    const caller = call.title || call.text || "Unknown caller";
    let font = nameFont(), name = wrapText(font, caller, textWidth);
    if (name.length > NAME_LINES) {
      font = large;
      name = firstLines(large, wrapText(large, caller, textWidth), NAME_LINES, textWidth);
    }
    const { icon } = readNotificationIconByKey(call.key, renderPassAllowsStaleData());
    const labelHeight = Math.max(icon?.height ?? 0, medium.lineHeight);
    const buttonHeight = medium.lineHeight + 2 * BUTTON_PADDING_Y;
    const height = Math.min(area.height, 2 * PADDING + labelHeight + name.length * font.lineHeight + medium.lineHeight + 4 * LINE_GAP + buttonHeight);
    let y = area.y + Math.round((area.height - height) / 2);
    const buttonY = y + height - PADDING - buttonHeight;
    image.fillRoundedRect(x, y, width, height, SHELL_OPAQUE_BLACK, RADIUS);
    image.drawRoundedRect(x, y, width, height, BORDER, RADIUS);
    const centered = (textFont: UiFont, text: string, value: number) =>
      image.drawText(textFont, x + Math.round((width - textFont.measureText(text)) / 2), y, text, value);

    y += PADDING;
    const label = "Incoming call";
    const iconSpace = icon ? icon.width + ICON_GAP : 0;
    const labelX = x + Math.round((width - iconSpace - medium.measureText(label)) / 2);
    if (icon) image.bitBlt(icon, labelX, y + ((labelHeight - icon.height) >> 1), { transparentZero: true });
    image.drawText(medium, labelX + iconSpace, y + ((labelHeight - medium.lineHeight) >> 1), label, LABEL_GRAY);
    y += labelHeight + LINE_GAP;
    for (const line of name) {
      centered(font, line, NAME_GRAY);
      y += font.lineHeight;
    }
    y += LINE_GAP;
    centered(medium, truncateText(medium, this.note(call), textWidth), NOTE_GRAY);
    if (this.result !== "waiting") this.drawButtons(image, medium, choicesOf(call), { x: x + PADDING, y: buttonY, width: textWidth, height: buttonHeight });
    return image;
  }

  handleInput(event: InputEvent): void {
    if (event.type === "double-click" || event.type === "swipe-left") {
      this.host.close();
      return;
    }
    const call = this.host.call();
    if (!call || Date.now() - this.shownAtMs < SETTLE_MS || this.result === "waiting") return;
    const choices = choicesOf(call);
    if (event.type === "scroll-up" || event.type === "swipe-up") this.chosen = choices[0]?.action ?? null;
    else if (event.type === "scroll-down" || event.type === "swipe-down" || event.type === "swipe-right") {
      this.chosen = choices[choices.length - 1]?.action ?? null;
    } else if (event.type === "click" && choices.some((choice) => choice.action === this.chosen)) this.act(call, this.chosen!);
  }

  onRemoved(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.host.removed();
  }

  private act(call: AndroidNotification, action: Answer): void {
    if (!invokeNotificationAction(call.key, action)) {
      this.result = "still-ringing";
      return;
    }
    this.result = "waiting";
    this.timer = setTimeout(() => {
      this.timer = null;
      this.result = "still-ringing";
      this.host.changed();
    }, RESULT_MS);
  }

  /** The line under the name: what is happening, or else the app that is calling. */
  private note(call: AndroidNotification): string {
    if (this.result === "waiting") return this.chosen === ANSWER ? "Answering. Talk on your iPhone." : "Declining...";
    if (this.result === "still-ringing") return "Still ringing. Use your iPhone.";
    if (this.chosen === ANSWER) return "You will talk on your iPhone";
    return CALL_APP_NAMES[call.packageName.toLowerCase()] ?? (call.appName || call.packageName);
  }

  private drawButtons(image: GrayImage, font: UiFont, choices: readonly Choice[], box: { x: number; y: number; width: number; height: number }): void {
    const width = Math.floor((box.width - BUTTON_GAP * (choices.length - 1)) / choices.length);
    choices.forEach(({ action, label, way }, index) => {
      const x = box.x + index * (width + BUTTON_GAP), isChosen = action === this.chosen;
      image.fillRoundedRect(x, box.y, width, box.height, isChosen ? CHOSEN_FILL : SHELL_OPAQUE_BLACK, BUTTON_RADIUS);
      image.drawRoundedRect(x, box.y, width, box.height, isChosen ? CHOSEN_GRAY : BUTTON_STROKE, BUTTON_RADIUS);
      const value = isChosen ? CHOSEN_GRAY : BUTTON_TEXT, markSpace = MARK_WIDTH + MARK_GAP;
      const text = truncateText(font, label, width - 2 * BUTTON_PADDING_X - markSpace);
      const left = x + Math.round((width - markSpace - font.measureText(text)) / 2);
      drawMark(image, way, left, box.y + box.height / 2, value);
      image.drawText(font, left + markSpace, centeredTextY(font, box.y, box.height), text, value);
    });
  }
}

/** A triangle that points up or down. */
function drawMark(image: GrayImage, way: "up" | "down", x: number, centerY: number, value: number): void {
  const rows = MARK_WIDTH / 2, top = Math.round(centerY - rows / 2);
  for (let row = 0; row < rows; row++) {
    const inset = way === "up" ? rows - 1 - row : row;
    image.fillRect(x + inset, top + row, MARK_WIDTH - 2 * inset, 1, value);
  }
}

function nameFont(): UiFont {
  const selection = getUiFontSelection();
  // The large font has to be loaded first: it installs the bundled fonts.
  const large = getDefaultLargeFont();
  return (selection.kind === "ttf" ? TtfFont.load(installedFontPath(selection.file), NAME_FONT_SIZE) : getTerminusFont(NAME_TERMINUS_SIZE, false)) ?? large;
}

/** Decline on the left and up, Answer on the right and down, as far as the iPhone offers them. */
function choicesOf(call: AndroidNotification): Choice[] {
  const offered = (action: Answer) => call.actions.find(({ index, enabled }) => index === action && enabled)?.title;
  const decline = offered(DECLINE), answer = offered(ANSWER);
  return [
    ...(decline ? [{ action: DECLINE, label: decline, way: "up" } as const] : []),
    ...(answer ? [{ action: ANSWER, label: answer, way: "down" } as const] : []),
  ];
}
