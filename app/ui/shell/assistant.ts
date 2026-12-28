import { type GrayImage } from "../../graphics/image";
import { GESTURE_DOUBLE_CLICK, type InputEvent } from "../gestures";
import { Layer, type LayerActions, type LayerContext } from "../layers";
import { createInputDialogMenu, paintInputDialog, type InputDialogRow } from "./input-dialog";

const DONE_ROW = 0;
const FOLLOW_UP_ROW = 1;
/** Lines of the reply one swipe moves. */
const SCROLL_LINES = 3;
const MENU_ROWS: readonly InputDialogRow[] = [
  { label: "Done", dim: false },
  { label: "Follow-up", dim: false },
];

/** thinking: turn running; done/error: finished, showing the Done/Follow-up menu. */
type AssistantPhase = "thinking" | "done" | "error";

export type AssistantLayerCallbacks = {
  /** Record another utterance and continue this conversation. */
  onFollowUp: () => void;
  /** Abort the in-flight turn (double-click while thinking). */
  onCancel: () => void;
  /** The user closed the overlay (Done). */
  onClose: () => void;
  /** The layer left the stack by any path (Done, or the screen sleeping). */
  onRemoved?: () => void;
};

/**
 * The assistant overlay: streamed reply text with a status line for tool
 * activity, and a Done / Follow-up menu once the turn ends. A reply longer
 * than the box shows its end; swipes go through it and on into the menu, as
 * if both were one column. Double-click cancels an in-flight turn. The shell
 * owns the AssistantSession and drives this layer's state through the on*
 * methods as the turn streams.
 */
export class AssistantLayer implements Layer {
  private phase: AssistantPhase = "thinking";
  private replyText = "";
  private status = "Thinking...";
  private readonly menu = createInputDialogMenu(MENU_ROWS);
  /** First reply line on screen, or null to keep its end in view. */
  private firstLine: number | null = null;
  /** The last paint's first line with the end in view; 0 when the whole reply fits. */
  private lastFirstLine = 0;

  constructor(
    private readonly actions: LayerActions,
    private readonly callbacks: AssistantLayerCallbacks,
  ) {}

  /** Shell: a new turn (initial utterance or follow-up) is starting. */
  startTurn(): void {
    this.phase = "thinking";
    this.replyText = "";
    this.status = "Thinking...";
    this.firstLine = null;
    this.lastFirstLine = 0;
    this.menu.select(0);
    this.actions.requestRender();
  }

  onTextDelta(_delta: string, textSoFar: string): void {
    this.replyText = textSoFar;
    if (this.phase === "thinking") this.status = "Thinking...";
    this.actions.requestRender();
  }

  onToolActivity(label: string): void {
    if (this.phase === "thinking") this.status = `→ ${label}`;
    this.actions.requestRender();
  }

  onTurnDone(): void {
    this.phase = "done";
    this.status = this.replyText.trim() ? "" : "(no reply)";
    this.menu.select(0);
    this.actions.requestRender();
  }

  onError(message: string): void {
    this.phase = "error";
    this.status = message;
    this.menu.select(0);
    this.actions.requestRender();
  }

  paint(_ctx: LayerContext, paintBelow: () => GrayImage): GrayImage {
    const image = paintBelow();
    const inMenu = this.phase !== "thinking";
    this.lastFirstLine = paintInputDialog(image, {
      title: this.phase === "thinking" ? "Assistant ●" : "Assistant",
      status: this.status,
      statusValue: this.phase === "error" ? 200 : 130,
      text: this.replyText,
      menu: inMenu ? this.menu : null,
      hint: inMenu ? undefined : `${GESTURE_DOUBLE_CLICK} cancel`,
      firstLine: this.firstLine,
    });
    return image;
  }

  /** Move through a long reply; false when the swipe is for the menu below it. */
  private scrollReply(type: "scroll-up" | "scroll-down"): boolean {
    if (!this.lastFirstLine || this.menu.selectedIndex !== DONE_ROW) return false;
    if (type === "scroll-up") {
      this.firstLine = Math.max(0, (this.firstLine ?? this.lastFirstLine) - SCROLL_LINES);
      return true;
    }
    if (this.firstLine === null) return false;
    const next = this.firstLine + SCROLL_LINES;
    this.firstLine = next >= this.lastFirstLine ? null : next;
    return true;
  }

  handleInput(event: InputEvent, _ctx: LayerContext): void {
    if ((event.type === "scroll-up" || event.type === "scroll-down") && this.scrollReply(event.type)) {
      this.actions.requestRender();
      return;
    }
    if (this.phase === "thinking") {
      if (event.type === "double-click") {
        this.callbacks.onCancel();
        this.phase = "done";
        this.status = "Cancelled";
        this.menu.select(0);
        this.actions.requestRender();
      }
      return;
    }
    // done / error: the Done / Follow-up menu.
    switch (event.type) {
      case "scroll-up":
      case "scroll-down":
        void this.menu.handleInput(event);
        this.actions.requestRender();
        return;
      case "click":
        if (this.menu.selectedIndex === FOLLOW_UP_ROW) {
          this.callbacks.onFollowUp();
        } else {
          this.callbacks.onClose();
        }
        return;
      case "double-click":
        this.callbacks.onClose();
        return;
      default:
        return;
    }
  }

  onRemoved(): void {
    this.callbacks.onRemoved?.();
  }
}
