import { GrayImage } from "../../graphics/image";
import { lineLeft } from "../../graphics/textwrap";
import { getDefaultSmallFont } from "../../graphics/ui-fonts";
import { lineStep } from "../../ui/metrics";
import { MicLevelMeter, paintListeningHeader, RECORDING_FAILED_NOTICE } from "../../ui/listening-header";
import { writeTextToDownloads } from "../../native/file-access";
import type { Transcription } from "../../native/cloud-stt-provider";
import { detectLanguage } from "../../native/phone-languages";
import { voiceControlBridge } from "../../native/voice-control";
import { listeningStatus } from "../../speech/engine";
import { languageByScript } from "../../speech/languages";
import { Layer, type LayerContext, type TranscriptionChoice } from "../../ui/layers";
import { type InputEvent } from "../../ui/gestures";
import { type LlmStreamHandle } from "../../assistant/llm-protocol";
import { TranscriptScroll, transcriptLayout, wrapTranscribeText } from "../transcribe/transcript-model";
import { directionLabel, spokenRoutes, translateShowOriginalSetting, type Direction } from "./translate-settings";
import { TranslationModel, type Route, type TranslationJob, type TranslationLine } from "./translation-model";
import { translatorFailed, translatorsFor, type Translator } from "./translators";

const NO_TRANSLATOR_NOTICE = "Nothing here can translate this.";

/** "" when nothing transcribes. */
const transcriptionId = (transcription: Transcription | null): string =>
  transcription ? `${transcription.provider}:${transcription.language}` : "";

export type TranslateControls = {
  /** Translate the other way around, or both ways; where there is no other way, check the setup again. */
  nextDirection: () => void;
  /** The phone may know a language it didn't, or no longer know one. */
  translatorsChanged: () => void;
};

/**
 * Live translation view. Continuous mic capture is owned by the app wrapper
 * (createTranslateAppWindow); this layer feeds speech to a translator
 * (translators.ts) one block at a time (provisionally while a block is still
 * being spoken), shows the translation as it streams in, and saves the session
 * to Downloads from the app menu. In a conversation, what is said in either
 * language is put into the other. A tap changes direction.
 */
export class TranslateLayer implements Layer {
  private status = "Starting microphone...";
  private listening = false;
  private detail = "";
  private saveNotice = "";
  private translationError = "";
  // Why the app can't run (nothing transcribes or translates the languages);
  // shown in place of the transcript.
  private problem: string | null = null;
  private direction: Direction = "to-me";
  // The languages spoken in that direction, each with what it is translated into.
  private routes: readonly Route[] = [];
  // While the capture changes with the direction, what still comes from the
  // one before: its routes, and what it transcribes with.
  private leaving: { routes: readonly Route[]; transcription: string } | null = null;
  // What the capture was asked to listen for (TranscriptionChoice.language).
  private language = "";
  private readonly model = new TranslationModel((text, language) => this.route(text, language));
  private readonly scroll = new TranscriptScroll();
  private readonly meter = new MicLevelMeter();
  // The request in flight (the model tracks which job it is).
  private activeHandle: LlmStreamHandle | null = null;
  private requestRender: () => void = () => {};
  private removed = false;
  private unsubscribeTranscript: (() => void) | null = null;
  private unsubscribeStatus: (() => void) | null = null;

  /** `stamp` names the saved transcript. */
  constructor(private readonly stamp: string, private readonly controls: TranslateControls) {}

  /** Which way something said goes: by the language it was heard as, else by its letters, else by what the phone makes of it. */
  private route(text: string, language?: string): Route {
    const [toMe, toThem] = this.leaving?.routes ?? this.routes;
    if (!toThem) return toMe!;
    const languages = [toMe!.from, toThem.from];
    const spoken = language ?? languageByScript(text, languages) ?? detectLanguage(text, languages);
    return [toMe!, toThem].find(({ from }) => from === spoken) ?? { from: "", to: toMe!.to, back: toThem.to };
  }

  private readonly onTranslatorsChanged = () => {
    if (this.removed) return;
    this.controls.translatorsChanged();
    this.pump();
  };

  /** `isVisible` says whether the window is on screen (the level meter repaints only then). */
  start(requestRender: () => void, isVisible: () => boolean): void {
    this.requestRender = requestRender;
    this.meter.start(requestRender, isVisible);
    this.unsubscribeTranscript = voiceControlBridge.onTranscript((event) => {
      this.checkLeaving();
      if (this.model.accept(event, this.leaving !== null)) this.cancelRequest();
      this.pump();
      requestRender();
    });
    this.unsubscribeStatus = voiceControlBridge.onStatus((state) => {
      this.status = state.status;
      this.listening = state.listening;
      this.detail = state.detail;
      this.saveNotice = "";
      requestRender();
    });
  }

  /** Translate in a direction from here on, listening with `engine`, or show why that can't be done. */
  setDirection(direction: Direction, engine: TranscriptionChoice | null, problem: string | null): void {
    const running = this.checkLeaving();
    // The capture is about to be replaced: what is being said ends here, in
    // the direction it was said in. Its last words may still come.
    if (this.routes.length && (!engine || transcriptionId(engine) !== running)) {
      this.leaving ??= { routes: this.routes, transcription: running };
      if (this.model.endBlock()) this.cancelRequest();
    }
    this.direction = direction;
    this.routes = spokenRoutes(direction);
    this.language = engine?.language ?? "";
    this.problem = problem;
    this.translationError = "";
    this.pump();
    this.requestRender();
  }

  /** Forget the capture before once another transcribes (none does while it drains). Returns what does. */
  private checkLeaving(): string {
    const running = transcriptionId(voiceControlBridge.transcription);
    if (running && running !== this.leaving?.transcription) this.leaving = null;
    return running;
  }

  /** The request in flight translates text the transcript has replaced. */
  private cancelRequest(): void {
    this.activeHandle?.cancel();
    this.activeHandle = null;
  }

  /** Say something in the header until the capture's next status. */
  setNotice(notice: string): void {
    this.saveNotice = notice;
    this.requestRender();
  }

  paint(ctx: LayerContext): GrayImage {
    const font = getDefaultSmallFont();
    const viewport = ctx.stack.getBaseSize();
    const image = new GrayImage(viewport.width, viewport.height, 0);
    const measure = (line: string) => font.measureText(line);

    const status = this.problem
      ? directionLabel(this.direction)
      : voiceControlBridge.recordingFailed ? RECORDING_FAILED_NOTICE
      : this.translationError || listeningStatus(this.status, directionLabel(this.direction), this.language, voiceControlBridge.transcription);
    const meter = this.listening && !this.problem ? this.meter : null;
    const bodyTop = paintListeningHeader(
      image, font, "Translate", this.saveNotice || status, meter, viewport.padding, voiceControlBridge.recording,
    );
    const step = lineStep(font) + 2;
    const layout = transcriptLayout(viewport, bodyTop, font.lineHeight, step);
    const maxWidth = layout.textWidth;

    let lines: TranslationLine[];
    if (this.problem) {
      lines = wrapTranscribeText(measure, this.problem, maxWidth).map((text) => ({ text, gray: 230 }));
    } else {
      lines = this.model.lines(measure, maxWidth, translateShowOriginalSetting.get());
      if (!lines.length) {
        const placeholder = this.listening ? "Listening..." : this.detail;
        lines = wrapTranscribeText(measure, placeholder, maxWidth).map((text) => ({ text, gray: 230 }));
      }
    }

    const firstLine = this.scroll.layout(lines.length, layout.pageLines);
    for (let index = firstLine; index < Math.min(lines.length, firstLine + layout.drawnLines); index++) {
      const y = bodyTop + (index - firstLine) * step;
      const { text, gray } = lines[index]!;
      image.drawText(font, lineLeft(font, text, layout.textX, maxWidth), y, text, gray);
    }

    if (lines.length > layout.pageLines) {
      const track = layout.scrollbar;
      const thumbHeight = Math.max(8, Math.round(track.height * layout.pageLines / lines.length));
      const thumbY = track.y + Math.round((track.height - thumbHeight) * firstLine / (lines.length - layout.pageLines));
      image.fillRect(track.x, track.y, track.width, track.height, 45);
      image.fillRect(track.x, thumbY, track.width, thumbHeight, 140);
    }
    return image;
  }

  handleInput(event: InputEvent, ctx: LayerContext): void {
    if (event.type === "scroll-up" || event.type === "scroll-down") {
      this.scroll.scroll(event.type === "scroll-up" ? -3 : 3);
      ctx.actions.requestRender();
      return;
    }
    if (event.type === "click") {
      this.controls.nextDirection();
      return;
    }
    if (event.type === "double-click") {
      ctx.stack.pop();
    }
  }

  onRemoved(): void {
    this.removed = true;
    this.meter.stop();
    this.activeHandle?.cancel();
    this.activeHandle = null;
    this.unsubscribeTranscript?.();
    this.unsubscribeTranscript = null;
    this.unsubscribeStatus?.();
    this.unsubscribeStatus = null;
  }

  saveTranscript(): void {
    const text = this.model.savedText().trim();
    if (!text) {
      this.saveNotice = "Nothing to save yet.";
      return;
    }
    const filename = `translation-${this.stamp}.txt`;
    const path = writeTextToDownloads(filename, `${text}\n`);
    this.saveNotice = path ? `Saved ${filename}` : "Save failed (check file access).";
  }

  /**
   * Start the next translation request (a final block, else the live block's
   * provisional one), unless one is in flight.
   */
  private pump(): void {
    if (this.removed) return;
    const translators = (route: Route) => translatorsFor(route, this.onTranslatorsChanged);
    // Speech still going on only goes to what can be asked freely.
    const job = this.model.nextJob(({ final, route }) => final || Boolean(translators(route)[0]?.live));
    if (job) this.translate(job, translators(job.segment.route));
  }

  /** Ask the first translator, and the ones after it when it fails. */
  private translate(job: TranslationJob, [translator, ...others]: Translator[]): void {
    if (!translator) {
      this.settle(job, () => {
        this.model.fail(job);
        this.translationError ||= NO_TRANSLATOR_NOTICE;
      });
      return;
    }
    let settled = false;
    const handle = translator.translate({
      speech: job.source,
      context: job.context,
      onProgress: (textSoFar) => {
        if (this.model.progress(job, textSoFar)) this.requestRender();
      },
      onDone: (translation) => {
        settled = true;
        this.settle(job, () => {
          this.model.complete(job, translation);
          this.translationError = "";
        });
      },
      onError: (message, declined) => {
        settled = true;
        if (!this.model.isActive(job)) return;
        if (!declined) translatorFailed(translator);
        this.translationError = `Translation failed: ${message}`;
        this.translate(job, others);
      },
    });
    // One that fails synchronously has already handed over.
    if (!settled && this.model.isActive(job)) this.activeHandle = handle;
  }

  private settle(job: TranslationJob, apply: () => void): void {
    if (!this.model.isActive(job)) return;
    this.activeHandle = null;
    apply();
    this.pump();
    this.requestRender();
  }
}
