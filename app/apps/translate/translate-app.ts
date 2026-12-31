import { TranslateLayer } from "./translate";
import {
  ANY_LANGUAGE,
  cannotListen,
  currentDirection,
  directionEngine,
  directionLabel,
  directions,
  nextDirection,
  spokenRoutes,
  translateDirectionSetting,
  translateEngine,
  translateLanguageSetting,
  translateProviderSetting,
  translateShowOriginalSetting,
  translateToSetting,
  type Direction,
} from "./translate-settings";
import { cannotTranslate, translatorsFor } from "./translators";
import { downloadPhoneTranslation, phoneTranslationStatus } from "../../native/phone-languages";
import { onSettingsSettled } from "../../speech/engine";
import { languageMenuItem } from "../../speech/language-menu";
import { READABLE_LANGUAGE_CODES, SPOKEN_LANGUAGE_CODES } from "../../speech/languages";
import type { MenuItem } from "../../ui/menu";
import { micTrayIcon } from "../transcribe/transcribe-app";
import { transcriptTimestamp } from "../transcribe/transcribe";
import { voiceControlBridge } from "../../native/voice-control";
import { type ContinuousCaptureOptions } from "../../ui/layers";
import { openSettingsSubMenu } from "../../ui/dashboard/settings-panel";
import { enumSettingMenuItem, saveRecordingSetting, toggleSettingMenuItem } from "../../ui/dashboard-settings";
import {
  createInProcessWindow,
  YieldAtRootLayer,
  type InProcessAppOptions,
  type InProcessWindow,
} from "../../ui/shell/in-process-window";
import { shell } from "../../ui/shell/shell";

export const TRANSLATE_WINDOW_ID = "translate";
export const TRANSLATE_SURFACE_ID = "window:translate";

const TRAY_ICON_ID = "translate";

export type TranslateAppOptions = InProcessAppOptions & {
  /** Begin (or retarget) continuous mic capture, kept on while the window is open. */
  startContinuousVoiceCapture: (options: ContinuousCaptureOptions) => void;
  stopContinuousVoiceCapture: () => void;
};

/**
 * The Translate app: live speech in one language, or any, put into another, or
 * a conversation between two put into both, in its own window. Like Transcribe
 * it holds continuous mic capture while open, with whatever transcribes the
 * languages (speech/engine.ts), which a shared capture switches to.
 */
export function createTranslateAppWindow(options: TranslateAppOptions): InProcessWindow {
  // One timestamp per session names both the audio recording and a saved transcript.
  const stamp = transcriptTimestamp();
  // Whether the mic tray icon is up (capture was asked for).
  let trayIconShown = false;
  const syncTrayIcon = () => shell.setTrayIcon(TRAY_ICON_ID, trayIconShown ? micTrayIcon(voiceControlBridge.recording) : null);
  // What the capture was last set up for, so that only a change touches it.
  let applied = "";
  let closed = false;

  /** Why a direction doesn't work, or null. */
  const problemWith = (direction: Direction): string | null => {
    const routes = spokenRoutes(direction);
    if (routes[0]!.from === routes[0]!.to) return `${directionLabel(direction)} is the same language twice.\n\nChoose another one in the app menu.`;
    if (!directionEngine(direction)) return cannotListen(direction);
    const missing = routes.find((route) => !translatorsFor(route, setUp).length);
    return missing ? cannotTranslate(missing, setUp) : null;
  };

  // At launch, on a tap, and when a setting or what the phone knows changes: a
  // running capture moves over to the provider and languages now called for, or
  // ends when nothing can transcribe or translate them any more.
  const setUp = () => {
    // What the phone knows can come in late.
    if (closed) return;
    const direction = currentDirection();
    const problem = problemWith(direction);
    const engine = problem ? null : directionEngine(direction);
    const wanted = JSON.stringify([directionLabel(direction), problem, engine]);
    if (wanted === applied) return;
    applied = wanted;
    const next = nextDirection();
    layer.setDirection(direction, engine,
      problem && `${problem}\n\nTap ${next === direction ? "to check again" : `for ${directionLabel(next)}`}.`);
    trayIconShown = engine !== null;
    if (engine) options.startContinuousVoiceCapture({ recordAs: `translate-${stamp}`, transcription: engine });
    else options.stopContinuousVoiceCapture();
    syncTrayIcon();
  };
  const layer = new TranslateLayer(stamp, {
    nextDirection: () => {
      const next = nextDirection();
      if (next !== currentDirection()) translateDirectionSetting.set(next);
      setUp();
    },
    translatorsChanged: setUp,
  });

  /** The row to download both languages, where the phone could translate between them once it has them. */
  const downloadItem = (): MenuItem[] => {
    const they = translateLanguageSetting.get(), me = translateToSetting.get();
    if (they === ANY_LANGUAGE || they === me || phoneTranslationStatus(they, me, setUp) !== "supported") return [];
    return [{
      label: `Download ${directionLabel("both")}`,
      onSelect: (ctx) => {
        ctx.stack.pop();
        layer.setNotice("Confirm the download on the phone");
        downloadPhoneTranslation(they, me, (problem) => {
          layer.setNotice(problem && `Not downloaded: ${problem}`);
          setUp();
        });
      },
    }];
  };
  const app = createInProcessWindow({
    appId: "translate",
    windowId: TRANSLATE_WINDOW_ID,
    title: "Translate",
    iconLetter: "Tl",
    icon: "languages",
    closeable: true,
    actions: options.actions,
    baseLayer: new YieldAtRootLayer(layer),
    menuItems: () => [
      languageMenuItem<typeof ANY_LANGUAGE>({
        label: translateLanguageSetting.label,
        languages: SPOKEN_LANGUAGE_CODES,
        current: () => translateLanguageSetting.get(),
        other: { value: ANY_LANGUAGE, label: translateLanguageSetting.displayValue(ANY_LANGUAGE) },
        understood: (language) => translateEngine([language]) !== null,
        onPick: (language) => {
          translateLanguageSetting.set(language);
          setUp();
        },
      }),
      languageMenuItem({
        label: translateToSetting.label,
        languages: READABLE_LANGUAGE_CODES,
        current: () => translateToSetting.get(),
        understood: () => true,
        onPick: (language) => {
          translateToSetting.set(language);
          setUp();
        },
      }),
      ...(directions().length < 2 ? [] : [enumSettingMenuItem(translateDirectionSetting, { onChange: setUp })]),
      ...downloadItem(),
      {
        label: "Save",
        onSelect: (ctx) => {
          ctx.stack.pop();
          layer.saveTranscript();
        },
      },
      // The controller starts and stops the recording as the setting changes.
      toggleSettingMenuItem(saveRecordingSetting),
      {
        label: "Translate settings",
        onSelect: (ctx) => {
          ctx.stack.pop();
          openSettingsSubMenu(ctx, "Translate settings", [
            enumSettingMenuItem(translateProviderSetting, { onChange: setUp }),
            toggleSettingMenuItem(translateShowOriginalSetting),
          ]);
        },
      },
    ],
    submitFrame: options.submitFrame,
    setSurfaceVisible: options.setSurfaceVisible,
    removeSurface: options.removeSurface,
    onClosed: () => {
      closed = true;
      layer.onRemoved();
      unsubscribeRecording();
      unsubscribeSettings();
      options.stopContinuousVoiceCapture();
      shell.setTrayIcon(TRAY_ICON_ID, null);
      options.onClosed();
    },
  });
  // Wire async state changes to this window's renderer, rather than the
  // controller action from which the window-specific actions were derived.
  layer.start(app.requestRender, () => shell.isWindowVisible(TRANSLATE_WINDOW_ID));
  const unsubscribeRecording = voiceControlBridge.onRecordingChange(() => {
    syncTrayIcon();
    app.requestRender();
  });
  const unsubscribeSettings = onSettingsSettled(setUp);
  setUp();
  return app;
}
