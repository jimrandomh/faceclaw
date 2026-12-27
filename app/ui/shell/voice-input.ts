import { type GrayImage } from "../../graphics/image";
import { voiceControlBridge, type VoiceTranscriptEvent } from "../../native/voice-control";
import { refineDictation, type AnthropicStreamHandle } from "../../native/anthropic";
import { anthropicApiKeySetting } from "../dashboard-settings";
import { GESTURE_CLICK, GESTURE_DOUBLE_CLICK, gestureHints, type InputEvent } from "../gestures";
import { Layer, type LayerActions, type LayerContext } from "../layers";
import { type Menu } from "../menu-core";
import { createInputDialogMenu, paintInputDialog, type InputDialogRow } from "./input-dialog";
// After native recognition finishes, a cloud final can still trail in.
const FOLLOWUP_FINALIZE_TIMEOUT_MS = 1200;
/** How long the dialog says why there is nothing to send before it closes by itself. */
const NOTICE_MS = 2000;
/** A click this soon after the microphone comes on, with no words heard, is a stray one. */
const STRAY_CLICK_MS = 1500;
const NOTHING_HEARD_NOTICE = "Nothing heard.";
/** The capture hint while the press that started this utterance is still held. */
const HELD_PRESS_HINT = "Release when done";

/**
 * "capturing" records the first utterance. From the send / Continue / Discard
 * menu, "continuing" records a follow-up (click-to-finish or hold to talk).
 * "refining" streams the merged text, then returns to "menu". "notice" says why
 * a capture to be sent by itself had nothing to send, then closes.
 */
type VoicePhase = "capturing" | "menu" | "continuing" | "refining" | "notice";

/** A menu row; dim rows still take clicks, and onSelect decides what they do. */
type VoiceMenuRow = InputDialogRow & { onSelect: () => void };

/**
 * A destination the captured text can be sent to. The shell supplies these per
 * entry point: "Send to Assistant" (hand off to the voice assistant) and/or
 * "Type Into App" (deliver to the foreground window's text input).
 */
export type VoiceSendTarget = {
  id: string;
  label: string;
  onSend: (text: string) => void;
};

export type VoiceInputLayerOptions = {
  actions: LayerActions;
  /** Post-removal cleanup (also fires when the screen turns off). */
  onClosed: () => void;
  /** Pop this layer off the shell stack. */
  dismiss: () => void;
  /** Ordered send destinations shown as the first menu rows. */
  sendTargets: VoiceSendTarget[];
  /** Which send target is highlighted by default (entry-point dependent). */
  defaultTargetIndex?: number;
  /** A single click ends the utterance (opened from a menu, no held button). */
  finishOnClick?: boolean;
  /** Wakeword flow: mic starts immediately and ends on detected silence. */
  handsFree?: boolean;
  /**
   * Opened by a press that is still held (a wake gesture listening until
   * release): letting go ends the utterance. A click does too, in case the
   * release never arrives.
   */
  heldPress?: boolean;
  /**
   * Whether a long-press release ends the utterance (default true). False
   * for a dialog a held press opened without listening until its release.
   */
  releaseEndsCapture?: boolean;
  /** Skip the menu: on capture end, send straight to the default target. */
  autoSend?: boolean;
};

/**
 * Push-to-talk voice dialog, drawn on top of whatever is already on screen.
 * The mic runs while the button is held (long-press); releasing it stops the
 * mic and shows a Send / Continue / Discard menu. Send delivers the transcript
 * to the foreground window (e.g. the terminal). Discard or double-click closes
 * the dialog. Selecting Continue or holding anywhere in the menu records more
 * content or a spoken edit ("change X to Y"). An LLM merges it into the
 * message before the menu reappears.
 *
 * When opened from a menu instead of a held button (finishOnClick), there is
 * no release event to end the capture, so a single click stops the mic.
 *
 * When opened by the "Hey Even" wakeword (handsFree), there is likewise no
 * button involved: the mic starts immediately and stops when the speaker does,
 * via endpoint detection on the decoded PCM. A click still ends it early.
 *
 * A wake gesture set to voice input (Settings > Gestures) opens it in
 * whichever of those ways its Listen until setting names: a press still held
 * (heldPress), endpoint detection, or a click.
 */
export class VoiceInputLayer implements Layer {
  private phase: VoicePhase = "capturing";
  private status = "Starting microphone...";
  /** Mirrors the bridge: only true while audio is actually being transcribed. */
  private listening = false;
  private listeningSinceMs: number | null = null;
  /** The problem that ended the capture, if one did. */
  private failure = "";
  private noticeTimer: ReturnType<typeof setTimeout> | null = null;
  /** Bridge guidance shown in place of the empty transcript (e.g. "check your phone"). */
  private detail = "";
  // The active utterance. displayText() is what the dialog shows and what
  // Send delivers; the refine flow also writes the merged result here.
  private finalizedText = "";
  private liveText = "";
  // Snapshot of the message when Continue starts, so a failed or cancelled
  // continuation can fall back to it.
  private baseText = "";
  /** A hold in the menu ends on release regardless of how the dialog opened. */
  private continuationHeld = false;
  /** Whether the mic is running (capture bookkeeping, not UI state). */
  private capturing = false;
  /** Continuation stopped; waiting for the trailing final transcript. */
  private followupFinalizeTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingFollowup = false;
  private stoppingCapture = false;
  private stopGeneration = 0;
  private acceptingTranscript = true;
  private refineHandle: AnthropicStreamHandle | null = null;
  /** The send / Continue / Discard menu; its rows are rebuilt on every paint and input. */
  private readonly menu: Menu<VoiceMenuRow>;
  /** Auto-send (wakeword skip-confirmation) is waiting to fire. */
  private pendingAutoSend = false;
  private autoSendTimer: ReturnType<typeof setTimeout> | null = null;
  private unsubscribeTranscript: (() => void) | null = null;
  private unsubscribeStatus: (() => void) | null = null;
  private unsubscribeSpeechEnd: (() => void) | null = null;

  private readonly actions: LayerActions;
  private readonly onClosed: () => void;
  private readonly dismiss: () => void;
  private readonly sendTargets: VoiceSendTarget[];
  private readonly defaultTargetIndex: number;
  private readonly finishOnClick: boolean;
  private readonly handsFree: boolean;
  private readonly heldPress: boolean;
  private readonly releaseEndsCapture: boolean;
  private readonly autoSend: boolean;

  constructor(options: VoiceInputLayerOptions) {
    this.actions = options.actions;
    this.onClosed = options.onClosed;
    this.dismiss = options.dismiss;
    this.sendTargets = options.sendTargets;
    this.finishOnClick = options.finishOnClick ?? false;
    this.handsFree = options.handsFree ?? false;
    this.heldPress = options.heldPress ?? false;
    this.releaseEndsCapture = options.releaseEndsCapture ?? true;
    this.autoSend = options.autoSend ?? false;
    const defaultIndex = options.defaultTargetIndex ?? 0;
    this.defaultTargetIndex = Math.min(Math.max(0, defaultIndex), Math.max(0, this.sendTargets.length - 1));
    this.menu = createInputDialogMenu(this.menuRows(), this.defaultTargetIndex);
  }

  startCapture(): void {
    if (this.capturing) return;
    this.unsubscribeTranscript = voiceControlBridge.onTranscript((event) => this.onTranscript(event));
    this.unsubscribeStatus = voiceControlBridge.onStatus((state) => {
      // The refine stage owns the status line ("Refining...", error text).
      if (this.phase === "refining" || this.phase === "notice") return;
      this.status = state.status;
      this.listening = state.listening;
      if (state.listening) this.listeningSinceMs ??= Date.now();
      this.detail = state.detail;
      this.actions.requestRender();
    });
    if (this.handsFree || global.isIOS) {
      // Endpointing or the recognizer ending its session can finish capture.
      // endCapture() is idempotent, including after a manual button release.
      this.unsubscribeSpeechEnd = voiceControlBridge.onSpeechEnd(() => {
        if (this.phase === "capturing") {
          this.endCapture();
        }
      });
    }
    this.capturing = true;
    void this.actions.startVoiceCapture(this.handsFree);
    this.actions.requestRender();
  }

  /**
   * Whether a single click ends the utterance. True when there is no held
   * button to release: opened from the overlay menu (finishOnClick), or
   * hands-free from the wakeword — where it also lets the user cut the
   * silence-detection wait short. And under a held press, whose release may
   * get lost on the way.
   */
  private get clickEndsCapture(): boolean {
    return this.finishOnClick || this.handsFree || this.heldPress;
  }

  /** A long-press was released: it ends the utterance unless this dialog is not listening for it. */
  pressReleased(): void {
    if (this.phase === "continuing" ? this.continuationHeld : this.releaseEndsCapture) this.endCapture();
  }

  /** Button released (or click when clickEndsCapture): stop the mic. */
  endCapture(): void {
    if (!this.capturing) return;
    if (this.phase === "continuing") {
      this.endContinuationCapture();
      return;
    }
    this.capturing = false;
    this.phase = "menu";
    this.failure = this.inProgress ? "" : this.status;
    if (this.autoSend && this.sendTargets.length) {
      // Skip-confirmation (wakeword): send to the default target as soon as the
      // transcript finalizes, or after a short wait for the trailing final.
      this.pendingAutoSend = true;
      this.status = this.failure || "Sending...";
    } else if (this.inProgress) {
      // A progress status ("Starting microphone...", "Listening...") gives
      // way to the menu prompt; an error (ending in ".") stays visible.
      this.status = "Send, continue, or discard?";
    }
    this.stopCapture(() => {
      if (this.pendingAutoSend) {
        this.autoSendTimer = setTimeout(() => this.performAutoSend(), FOLLOWUP_FINALIZE_TIMEOUT_MS);
      }
    });
    this.actions.requestRender();
  }

  /** Native stop can outlast its synchronous join while Whisper is decoding. */
  private stopCapture(onStopped: () => void): void {
    const generation = ++this.stopGeneration;
    this.stoppingCapture = true;
    const afterStop = () => {
      if (generation !== this.stopGeneration) return;
      this.stoppingCapture = false;
      onStopped();
      this.actions.requestRender();
    };
    const stopped = this.actions.stopVoiceCapture();
    if (!stopped) {
      afterStop();
      return;
    }
    void stopped.then(afterStop, (error) => {
      if (generation !== this.stopGeneration) return;
      this.stoppingCapture = false;
      this.pendingAutoSend = false;
      this.acceptingTranscript = false;
      this.backToMenu(this.phase === "continuing" ? this.baseText : this.displayText(), String(error));
    });
  }

  /** Fire the queued skip-confirmation send (or fall back to the menu). */
  private performAutoSend(): void {
    if (this.autoSendTimer !== null) {
      clearTimeout(this.autoSendTimer);
      this.autoSendTimer = null;
    }
    if (!this.pendingAutoSend) return;
    this.pendingAutoSend = false;
    const text = this.displayText().trim();
    const target = this.sendTargets[this.defaultTargetIndex];
    if (text && target) {
      this.dismiss();
      target.onSend(text);
    } else {
      this.showNotice(this.failure || NOTHING_HEARD_NOTICE);
    }
  }

  private showNotice(notice: string): void {
    this.phase = "notice";
    this.status = notice;
    this.noticeTimer = setTimeout(() => this.dismiss(), NOTICE_MS);
    this.actions.requestRender();
  }

  /** Progress statuses ("Starting microphone...", "Listening...") end in "..."; problems don't. */
  private get inProgress(): boolean {
    return this.status.endsWith("...");
  }

  /** Whether a click comes too soon to mean "done": the microphone is only just on, and no words were heard. */
  private isStrayClick(): boolean {
    if (this.displayText() || !this.inProgress) return false;
    return this.listeningSinceMs === null || Date.now() - this.listeningSinceMs < STRAY_CLICK_MS;
  }

  private get continuationStatus(): "ready" | "busy" | "needs-key" {
    if (!anthropicApiKeySetting.get().trim()) return "needs-key";
    return this.stoppingCapture || this.pendingAutoSend ? "busy" : "ready";
  }

  /** The menu rows: one per send target, then Continue, then Discard. */
  private menuRows(): VoiceMenuRow[] {
    const text = this.displayText().trim();
    const hasText = text.length > 0 && !this.stoppingCapture;
    const continuation = this.continuationStatus;
    const rows: VoiceMenuRow[] = [];
    for (const target of this.sendTargets) {
      rows.push({
        label: target.label,
        dim: !hasText,
        onSelect: () => {
          if (this.stoppingCapture) return;
          this.dismiss();
          if (hasText) target.onSend(text);
        },
      });
    }
    rows.push({
      label: continuation === "needs-key" ? "Continue (Needs LLM API key)" : "Continue (or hold)",
      dim: continuation !== "ready",
      onSelect: () => this.startContinuation(false),
    });
    rows.push({ label: "Discard", dim: false, onSelect: () => this.dismiss() });
    return rows;
  }

  paint(_ctx: LayerContext, paintBelow: () => GrayImage): GrayImage {
    const image = paintBelow();
    const inMenu = this.phase === "menu";
    if (inMenu) this.menu.setItems(this.menuRows());
    paintInputDialog(image, {
      title: this.capturing && this.listening ? "Voice ●" : "Voice",
      status: this.phase === "notice" ? "" : this.stoppingCapture ? "Finishing transcription..." : this.status,
      text: this.displayText() || this.placeholderText(),
      menu: inMenu ? this.menu : null,
      hint: inMenu || this.phase === "notice" ? undefined : this.hintText(),
    });
    return image;
  }

  handleInput(event: InputEvent, _ctx: LayerContext): void {
    switch (this.phase) {
      case "capturing":
        if (event.type === "double-click") {
          this.dismiss();
        } else if (this.clickEndsCapture && event.type === "click" && !this.isStrayClick()) {
          this.endCapture();
        }
        return;
      case "continuing":
        if (event.type === "click") {
          this.endContinuationCapture();
        } else if (event.type === "double-click") {
          this.cancelContinuation("Continuation cancelled");
        }
        return;
      case "refining":
        if (event.type === "double-click") {
          this.cancelContinuation("Refinement cancelled");
        }
        return;
      case "menu":
        this.handleMenuInput(event);
        return;
      case "notice":
        if (event.type === "click" || event.type === "double-click") this.dismiss();
        return;
    }
  }

  private handleMenuInput(event: InputEvent): void {
    this.menu.setItems(this.menuRows());
    switch (event.type) {
      case "scroll-up":
      case "scroll-down":
        void this.menu.handleInput(event);
        this.actions.requestRender();
        return;
      case "click":
        this.menu.selectedItem?.onSelect();
        return;
      case "long-press":
        this.startContinuation(true);
        return;
      case "double-click":
        this.dismiss();
        return;
      default:
        return;
    }
  }

  /** Keep the message aside and record a follow-up. */
  private startContinuation(held: boolean): void {
    if (this.continuationStatus !== "ready") return;
    this.continuationHeld = held;
    this.acceptingTranscript = true;
    this.baseText = this.displayText().trim();
    this.finalizedText = "";
    this.liveText = "";
    this.phase = "continuing";
    this.status = "Listening...";
    this.capturing = true;
    void this.actions.startVoiceCapture();
    this.actions.requestRender();
  }

  /** Stop the mic, then refine once the follow-up transcript finalizes. */
  private endContinuationCapture(): void {
    if (!this.capturing) return;
    this.capturing = false;
    this.pendingFollowup = true;
    this.status = "Finishing transcription...";
    this.stopCapture(() => {
      if (this.pendingFollowup) {
        this.followupFinalizeTimer = setTimeout(() => this.beginRefine(), FOLLOWUP_FINALIZE_TIMEOUT_MS);
      }
    });
    this.actions.requestRender();
  }

  private beginRefine(): void {
    this.pendingFollowup = false;
    if (this.followupFinalizeTimer !== null) {
      clearTimeout(this.followupFinalizeTimer);
      this.followupFinalizeTimer = null;
    }
    if (this.phase !== "continuing") return;
    const followup = this.displayText().trim();
    if (!followup) {
      this.backToMenu(this.baseText, "No follow-up heard");
      return;
    }
    this.phase = "refining";
    this.finalizedText = "";
    this.liveText = "";
    this.status = "Refining...";
    this.actions.requestRender();
    this.refineHandle = refineDictation({
      apiKey: anthropicApiKeySetting.get(),
      original: this.baseText,
      followup,
      onTextDelta: (_delta, textSoFar) => {
        this.finalizedText = textSoFar;
        this.actions.requestRender();
      },
      onDone: (text) => {
        this.refineHandle = null;
        this.backToMenu(text, "Send, continue, or discard?");
      },
      onError: (message) => {
        this.refineHandle = null;
        this.backToMenu(this.baseText, message);
      },
    });
  }

  /** Abort a continuation (mic or LLM stage) and restore the prior message. */
  private cancelContinuation(status: string): void {
    this.acceptingTranscript = false;
    if (this.capturing) {
      this.capturing = false;
      this.stopCapture(() => {});
    }
    this.refineHandle?.cancel();
    this.refineHandle = null;
    this.backToMenu(this.baseText, status);
  }

  private backToMenu(text: string, status: string): void {
    this.pendingFollowup = false;
    if (this.followupFinalizeTimer !== null) {
      clearTimeout(this.followupFinalizeTimer);
      this.followupFinalizeTimer = null;
    }
    this.finalizedText = text;
    this.liveText = "";
    this.phase = "menu";
    this.menu.select(0);
    this.status = status;
    this.actions.requestRender();
  }

  onRemoved(): void {
    ++this.stopGeneration;
    this.acceptingTranscript = false;
    this.pendingFollowup = false;
    this.unsubscribeTranscript?.();
    this.unsubscribeTranscript = null;
    this.unsubscribeStatus?.();
    this.unsubscribeStatus = null;
    this.unsubscribeSpeechEnd?.();
    this.unsubscribeSpeechEnd = null;
    if (this.followupFinalizeTimer !== null) {
      clearTimeout(this.followupFinalizeTimer);
      this.followupFinalizeTimer = null;
    }
    if (this.autoSendTimer !== null) {
      clearTimeout(this.autoSendTimer);
      this.autoSendTimer = null;
    }
    if (this.noticeTimer !== null) {
      clearTimeout(this.noticeTimer);
      this.noticeTimer = null;
    }
    this.pendingAutoSend = false;
    this.refineHandle?.cancel();
    this.refineHandle = null;
    if (this.capturing) {
      this.capturing = false;
      void this.actions.stopVoiceCapture();
    }
    if (global.isIOS) voiceControlBridge.cancelPushToTalk();
    this.onClosed();
  }

  private displayText(): string {
    if (!this.finalizedText) return this.liveText;
    if (!this.liveText) return this.finalizedText;
    return `${this.finalizedText} ${this.liveText}`;
  }

  private placeholderText(): string {
    switch (this.phase) {
      case "capturing":
        // Only claim to listen when the mic is actually running; otherwise
        // the bridge's guidance (permission prompt on the phone, etc.), if any.
        return this.listening ? "Listening..." : this.detail;
      case "continuing":
        return "Say more, or describe an edit...";
      case "refining":
        return "Refining...";
      case "menu":
        return "(no speech detected)";
      case "notice":
        return this.status;
    }
  }

  private hintText(): string {
    switch (this.phase) {
      case "capturing":
        if (this.heldPress) return HELD_PRESS_HINT;
        return this.clickEndsCapture
          ? gestureHints([[GESTURE_CLICK, "done"], [GESTURE_DOUBLE_CLICK, "close"]])
          : `${GESTURE_DOUBLE_CLICK} close`;
      case "continuing":
        if (!this.capturing) return `${GESTURE_DOUBLE_CLICK} cancel`;
        if (this.continuationHeld) return HELD_PRESS_HINT;
        return gestureHints([[GESTURE_CLICK, "done"], [GESTURE_DOUBLE_CLICK, "cancel"]]);
      case "refining":
      default:
        return `${GESTURE_DOUBLE_CLICK} cancel`;
    }
  }

  private onTranscript(event: VoiceTranscriptEvent): void {
    // The refine stream owns the text buffers once it starts; a transcript
    // that trails in after that point is stale.
    if (!this.acceptingTranscript || this.phase === "refining") return;
    if (event.isFinal) {
      const finalText = event.text.trim() || this.liveText.trim();
      if (finalText) {
        this.finalizedText = this.finalizedText ? `${this.finalizedText} ${finalText}` : finalText;
      }
      this.liveText = "";
      if (this.phase === "continuing" && this.pendingFollowup) {
        // The follow-up finalized; no need to keep waiting.
        this.beginRefine();
        return;
      }
      if (this.pendingAutoSend) {
        // The utterance finalized; skip-confirmation can fire without waiting
        // out the fallback timer.
        this.performAutoSend();
        return;
      }
    } else {
      this.liveText = event.text.trim();
    }
    this.actions.requestRender();
  }
}
