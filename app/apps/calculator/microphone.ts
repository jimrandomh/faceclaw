// The calculator's share of the microphone: one utterance per tap or, when
// Settings say so, everything said while the calculator is in front. The
// window owns it, and whichever of its views is on top gets the words.

import { voiceControlBridge, type VoiceTranscriptEvent } from "../../native/voice-control";
import { type LayerActions } from "../../ui/layers";
import { voiceActivity } from "../../ui/shell/voice-activity";
import { type CalculatorListening, isDictationCancellation } from "./calculator-commands";

// The calculator's id for shared continuous capture, and its claim on the mic
// while a dictation is armed.
const CONTINUOUS_CLIENT = "calculator";
const DICTATION_HOLDER = "calculator-dictation";

/** Shown the whole time everything said is heard. */
export const MICROPHONE_ON = "mic on";

/** What a view does with a finalized utterance. */
export type UtteranceHandler = (text: string, isDictated: boolean) => void;

export class CalculatorMicrophone {
  /** The view on top. */
  onHeard: UtteranceHandler = () => {};
  onChanged: () => void = () => {};

  /** True while one finalized utterance is armed for capture. */
  private dictating = false;
  private foreground = true;
  private continuousActive = false;
  private readonly unsubscribeTranscript: () => void;

  constructor(
    private readonly actions: LayerActions,
    private readonly listening: () => CalculatorListening,
  ) {
    this.unsubscribeTranscript = voiceControlBridge.onTranscript((event) => this.onTranscript(event));
  }

  get isDictating(): boolean {
    return this.dictating;
  }

  /** Whether everything said now reaches the calculator. */
  get isListening(): boolean {
    return this.continuousActive && this.foreground;
  }

  close(): void {
    this.stop();
    this.unsubscribeTranscript();
  }

  /** Foreground/background transitions, forwarded by the window factory. */
  setForeground(foreground: boolean): void {
    if (this.foreground === foreground) return;
    this.foreground = foreground;
    if (!foreground) {
      this.stop();
    } else {
      this.refresh();
    }
  }

  /** Follow the listening setting. */
  refresh(): void {
    if (!this.foreground) return;
    if (this.listening() === "continuous") {
      if (!this.continuousActive) {
        this.continuousActive = true;
        void this.actions.startContinuousVoiceCapture(CONTINUOUS_CLIENT);
      }
    } else {
      this.stopContinuous();
    }
  }

  private stop(): void {
    this.cancelDictation();
    this.stopContinuous();
  }

  private stopContinuous(): void {
    if (!this.continuousActive) return;
    this.continuousActive = false;
    void this.actions.stopContinuousVoiceCapture(CONTINUOUS_CLIENT);
  }

  /**
   * Arm exactly one finalized utterance. One, not a listening window: the
   * indicator on the lens is what makes this honest, and a calculator that
   * quietly held the microphone open would be indistinguishable from one
   * that did not.
   */
  beginDictation(): void {
    if (this.dictating) return;
    this.setDictating(true);
    void this.actions.startVoiceCapture(true);
  }

  cancelDictation(): void {
    if (!this.dictating) return;
    void this.actions.stopVoiceCapture();
    this.setDictating(false);
  }

  /**
   * Arm or disarm dictation, holding the mic claim for it as the voice dialog
   * does: the Microphones app and EvenHub mic apps stand down meanwhile (in
   * 4-mic mode their stream would otherwise reach the recognizer).
   */
  private setDictating(dictating: boolean): void {
    this.dictating = dictating;
    voiceActivity.setActive(dictating, DICTATION_HOLDER);
    this.onChanged();
  }

  private onTranscript(event: VoiceTranscriptEvent): void {
    if (!event.isFinal) return;
    const text = event.text.trim();
    if (!text) return;
    const isDictated = this.dictating;
    if (!isDictated && !this.isListening) return;
    this.cancelDictation();
    if (isDictated && isDictationCancellation(text)) return;
    this.onHeard(text, isDictated);
  }
}
