import { fromAppleLanguage, toAppleLanguage } from "./apple-languages";
import { CLOUD_STT_SAMPLE_RATE, type CloudSttClient, type CloudSttOptions } from "./cloud-stt";
import { joinLanguages, splitLanguages } from "../speech/languages";
import { hasWords } from "../util/unicode-class";
import { HeardLanguagePicker } from "./heard-language";
import { ReconnectingSttClient } from "./reconnecting-stt";
import { TRANSCRIPT_PAUSE_MS } from "./speech-pause";

declare const FaceclawSpeechAnalyzer: any;

/**
 * How long finish() waits for the last results: the model only has to settle
 * the few seconds of audio it hadn't finalized yet.
 */
export const SPEECH_ANALYZER_FINAL_TIMEOUT_MS = 10000;

/**
 * A pause is detected TRANSCRIPT_PAUSE_MS after the last loud audio. A final
 * whose last word ends within this much before that (the model's word ends
 * against the detector's level threshold) leaves nothing before the pause
 * unfinalized, so its paragraph is complete.
 */
const PARAGRAPH_TAIL_S = TRANSCRIPT_PAUSE_MS / 1000 + 0.25;

/**
 * DictationTranscriber sends the mark that closes a sentence as a final of its
 * own right after the words, and once more in front of the next ones. How long
 * a paragraph that is complete but for its mark waits for it.
 */
const CLOSING_MARK_WAIT_MS = 250;
const LEADING_MARKS = /^(?:[.?!,;:…؟،؛۔]+(?=\s|$)|[。？！、，；：]+)\s*/;
const ENDS_WITH_MARK = /[.?!…؟۔。？！]["'”’»)]*$/;

type AnalyzerEvent = {
  kind: string;
  message?: string;
  locale?: string;
  text?: string;
  final?: boolean;
  start?: number | null;
  end?: number | null;
  firstWordEnd?: number | null;
  speechEnd?: number | null;
  language?: string;
  confidence?: number | null;
};

/** Whether Apple's SpeechAnalyzer (iOS 26+, supported hardware) can run continuous capture. */
export function speechAnalyzerSupported(): boolean {
  try {
    return typeof FaceclawSpeechAnalyzer !== "undefined" && Boolean(FaceclawSpeechAnalyzer.isSupported());
  } catch {
    return false;
  }
}

/** Ask the phone which languages it can transcribe by itself, by Apple's codes (apple-languages.ts). */
export function loadSpeechAnalyzerLanguages(done: (languages: string[]) => void): void {
  FaceclawSpeechAnalyzer.loadLanguagesWithCompletion(() => {
    const list = FaceclawSpeechAnalyzer.languages;
    done(Array.from({ length: Number(list.count) }, (_, index) => String(list.objectAtIndex(index))));
  });
}

/**
 * On-device long-form transcription for continuous capture, wrapped like a
 * cloud provider: it buffers audio until the model is ready (downloading it on
 * first use) and gets pause commits.
 */
export function createSpeechAnalyzerClient(
  options: Omit<CloudSttOptions, "apiKey">,
  continuous: () => boolean,
): ReconnectingSttClient {
  return new ReconnectingSttClient(
    (clientOptions) => new SpeechAnalyzerSttClient(clientOptions),
    { ...options, apiKey: "", language: (options.language ?? "").trim() },
    continuous,
    SPEECH_ANALYZER_FINAL_TIMEOUT_MS,
  );
}

/**
 * Transcribes PCM with FaceclawSpeechAnalyzer (FaceclawSpeechAnalyzer.swift).
 * The model finalizes text in its own pieces, a few seconds behind, and can't
 * be made to settle at a pause; this gathers its pieces into paragraphs ended
 * by pauses, like the cloud providers' segments. A paragraph is shown as
 * provisional text and sent as one final (paragraphBreakAfter) once a final
 * reaches its pause, and the last one as a plain final when the audio ends.
 *
 * Only finals place breaks, by when their last word ends (the model's
 * word-end times are accurate; first words' starts reach back into the
 * silence before them, and volatile results only carry the range of all audio
 * not finalized yet).
 */
export class SpeechAnalyzerSttClient implements CloudSttClient {
  private native: any = null;
  private samples = 0;
  private finishing = false;
  // Audio times (s) of pauses whose paragraph hasn't ended yet.
  private pauses: number[] = [];
  // Finalized text since the last paragraph break, when its last word ends,
  // and the model's provisional rest.
  private paragraph: string[] = [];
  private paragraphEnd: number | null = null;
  private volatile = "";
  private readonly languages: readonly string[];
  // Several languages listened for at once: phrases come settled, one language each.
  private readonly picker: HeardLanguagePicker | null;
  private undecided = false;
  private closingMarkWait: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly options: CloudSttOptions) {
    this.languages = splitLanguages(options.language).map(toAppleLanguage);
    this.picker = this.languages.length < 2 ? null : new HeardLanguagePicker(this.languages, (text, language) => {
      this.setUndecided(false);
      if (text) this.options.onTranscript({ text, language: fromAppleLanguage(language), isFinal: true, paragraphBreakAfter: true });
    });
  }

  start(): void {
    if (this.native) return;
    const native = FaceclawSpeechAnalyzer.new();
    native.eventHandler = (json: string) => {
      if (this.native === native) this.receive(JSON.parse(json));
    };
    this.native = native;
    native.startWithLanguage(joinLanguages(this.languages));
  }

  acceptPcm(pcm: Uint8Array): void {
    if (!this.native || this.finishing || !pcm.length) return;
    this.samples += pcm.length >> 1;
    const copy = pcm.slice();
    this.native.acceptPcm(NSData.dataWithBytesLength(interop.handleof(copy.buffer), copy.byteLength));
  }

  /** A pause: it ends the paragraph once the words before it are final. */
  commitSegment(): void {
    if (!this.native || this.finishing || this.picker) return;
    this.pauses.push(this.samples / CLOUD_STT_SAMPLE_RATE);
    if (this.endCompleteParagraph() && this.volatile) this.options.onTranscript({ text: this.liveText(), isFinal: false });
  }

  finish(): void {
    if (!this.native || this.finishing) return;
    this.finishing = true;
    this.native.finish();
  }

  stop(): void {
    const native = this.native;
    this.native = null;
    this.picker?.stop();
    this.stopWaitingForMark();
    native?.cancel();
  }

  private receive(event: AnalyzerEvent): void {
    switch (event.kind) {
      case "status":
        this.options.onStatus(event.message ?? "");
        break;
      case "ready":
        this.options.onStatus("Listening (on-device)...");
        this.options.onReady?.();
        break;
      case "transcript":
        if (this.picker) this.heard(this.picker, event);
        else this.transcript(event);
        break;
      case "finished": {
        this.picker?.settle();
        this.setUndecided(false);
        const text = this.liveText();
        this.paragraph = [];
        this.volatile = "";
        this.stop();
        this.options.onTranscript({ text, isFinal: true });
        break;
      }
      case "error":
        this.stop();
        this.options.onError(event.message ?? "On-device transcription failed.");
        break;
    }
  }

  /** Something said in one of several languages: which one, only the finals tell. */
  private heard(picker: HeardLanguagePicker, event: AnalyzerEvent): void {
    const text = event.text ?? "";
    if (event.final) {
      const end = event.end ?? 0;
      picker.accept({
        // The mark that closed the sentence before comes again in front.
        text: hasWords(text) ? text.trim().replace(LEADING_MARKS, "") : text,
        firstWordEnd: event.firstWordEnd ?? 0, speechEnd: event.speechEnd ?? end, end,
        language: event.language ?? "", confidence: event.confidence ?? 0,
      });
    } else if (hasWords(text)) this.setUndecided(true);
  }

  /** Show that words are being heard whose language isn't settled. */
  private setUndecided(undecided: boolean): void {
    if (undecided === this.undecided) return;
    this.undecided = undecided;
    this.options.onTranscript({ text: undecided ? "…" : "", isFinal: false });
  }

  private transcript(event: AnalyzerEvent): void {
    let text = (event.text ?? "").trim();
    const mark = LEADING_MARKS.exec(text)?.[0] ?? "";
    if (mark) {
      text = text.slice(mark.length);
      this.closeSentence(mark.trim());
      if (!text) return;
    }
    // Something else came instead of the mark.
    if (this.closingMarkWait !== null) this.endCompleteParagraph();
    let ended = false;
    if (!event.final) {
      this.volatile = text;
    } else {
      this.volatile = "";
      if (text) {
        const end = event.speechEnd ?? event.end ?? null;
        // Words ending after a pause come after it. (One whose words run
        // across it, if the model didn't split there, breaks a little early.)
        if (end !== null && this.pauses.some((pause) => end > pause)) {
          this.pauses = this.pauses.filter((pause) => pause >= end);
          this.endParagraph();
        }
        this.paragraph.push(text);
        this.paragraphEnd = end;
        if (ENDS_WITH_MARK.test(text)) ended = this.endCompleteParagraph();
        else if (this.paragraphComplete()) this.waitForMark();
      }
    }
    // The paragraph's final already cleared the provisional text.
    if (!ended || this.volatile) this.options.onTranscript({ text: this.liveText(), isFinal: false });
  }

  /** The words before the mark have theirs already when it is the one repeated. */
  private closeSentence(mark: string): void {
    const last = this.paragraph.length - 1;
    if (last < 0 || ENDS_WITH_MARK.test(this.paragraph[last]!)) return;
    this.paragraph[last] += mark;
    if (!this.endCompleteParagraph()) this.options.onTranscript({ text: this.liveText(), isFinal: false });
  }

  private waitForMark(): void {
    this.stopWaitingForMark();
    this.closingMarkWait = setTimeout(() => this.endCompleteParagraph(), CLOSING_MARK_WAIT_MS);
  }

  private stopWaitingForMark(): void {
    if (this.closingMarkWait !== null) clearTimeout(this.closingMarkWait);
    this.closingMarkWait = null;
  }

  private readonly reached = (pause: number): boolean => this.paragraphEnd !== null && this.paragraphEnd >= pause - PARAGRAPH_TAIL_S;

  /** Whether the paragraph's last word ends just before a pause. */
  private paragraphComplete(): boolean {
    return this.paragraph.length > 0 && this.pauses.some(this.reached);
  }

  private endCompleteParagraph(): boolean {
    if (!this.paragraphComplete()) return false;
    this.pauses = this.pauses.filter((pause) => !this.reached(pause));
    this.endParagraph();
    return true;
  }

  private endParagraph(): void {
    this.stopWaitingForMark();
    const text = this.paragraph.join(" ");
    this.paragraph = [];
    this.paragraphEnd = null;
    if (text) this.options.onTranscript({ text, isFinal: true, paragraphBreakAfter: true });
  }

  private liveText(): string {
    return [...this.paragraph, this.volatile].filter(Boolean).join(" ");
  }
}
