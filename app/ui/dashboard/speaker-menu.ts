import { wearerCommandsOnlySetting } from "../../apps/microphones/mic-settings";
import { getDefaultSmallFont } from "../../graphics/ui-fonts";
import { SpeakerCheck, type SpeakerCheckState } from "../../native/speaker-check";
import { activeSpeakerCommunicator } from "../../native/speaker-tracking";
import { clearWearerPrint, loadWearerPrint, saveWearerPrint } from "../../native/speaker-profile";
import {
  cancelSpeakerModelDownload,
  deleteSpeakerModel,
  onSpeakerModelStateChanged,
  speakerModelId,
  speakerModelPath,
  speakerModelReady,
  speakerModelState,
  startSpeakerModelDownload,
} from "../../native/speaker-model";
import { SPEAKER_MODEL_MB } from "../../native/speaker-model-def";
import { voiceControlBridge } from "../../native/voice-control";
import { toggleSettingMenuItem } from "../dashboard-settings";
import type { LayerContext } from "../layers";
import { drawRightValueMenuItem, openModalMenu, type MenuItem } from "../menu";

/**
 * The Settings > Voice rows for speaker recognition: the voice model's download, enrolling the wearer's
 * voice, and a live check of who the phone hears. The work is in speaker-check.ts.
 */

let check: SpeakerCheck | null = null;
// The panel to repaint when the model's download or the check changes: the last one a row was used in.
let renderTarget: LayerContext | null = null;
let modelWatch: (() => void) | null = null;

function speakerCheck(): SpeakerCheck {
  if (!check) {
    check = new SpeakerCheck({
      bridge: voiceControlBridge,
      communicator: activeSpeakerCommunicator,
      modelReady: speakerModelReady,
      modelPath: speakerModelPath,
      modelId: speakerModelId,
      loadPrint: loadWearerPrint,
      savePrint: saveWearerPrint,
      setTimeout: (action, ms) => setTimeout(action, ms),
      clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    });
    check.onChange(() => renderTarget?.actions.requestRender());
  }
  return check;
}

function modelStatusText(): string {
  const state = speakerModelState();
  if (state.status === "ready") return "downloaded";
  if (state.status === "downloading") {
    const percent = state.totalBytes > 0 ? Math.floor((state.bytesDownloaded / state.totalBytes) * 100) : 0;
    return `${percent}% of ${SPEAKER_MODEL_MB}MB`;
  }
  return "not downloaded";
}

function watchModelDownload(ctx: LayerContext): void {
  renderTarget = ctx;
  modelWatch?.();
  modelWatch = onSpeakerModelStateChanged((state) => {
    ctx.actions.requestRender();
    if (state.status !== "downloading") {
      modelWatch?.();
      modelWatch = null;
    }
  });
}

function modelRow(): MenuItem {
  return {
    label: "Speaker voice model",
    description:
      `Tells voices apart (${SPEAKER_MODEL_MB} MB download, over Wi-Fi if you can). ` +
      "Runs on the phone: nothing you say leaves it. Needed to enrol your voice and to label who is speaking. " +
      "An interrupted download resumes where it left off.",
    onSelect: (ctx) => {
      renderTarget = ctx;
      const state = speakerModelState();
      const action: MenuItem =
        state.status === "downloading"
          ? { label: "Cancel download", onSelect: (inner) => { cancelSpeakerModelDownload(); inner.stack.pop(); } }
          : state.status === "ready"
            ? { label: "Delete model", onSelect: (inner) => { speakerCheck().stop(); deleteSpeakerModel(); clearWearerPrint(); inner.stack.pop(); } }
            : { label: `Download (${SPEAKER_MODEL_MB} MB)`, onSelect: (inner) => { startSpeakerModelDownload(); watchModelDownload(inner); inner.stack.pop(); } };
      openModalMenu(ctx, "Speaker voice model", [action], 0);
    },
    render: ({ image, x, y, width }) => {
      drawRightValueMenuItem(image, getDefaultSmallFont(), x, y, width, "Speaker voice model", modelStatusText());
    },
  };
}

function enrolValue(state: SpeakerCheckState): string {
  return state.mode === "listening" ? (state.saved ? "voice saved" : "not set") : state.line;
}

function enrolRow(): MenuItem {
  return {
    label: "Enroll my voice",
    description:
      "Talk normally for about ten seconds while this is on, in a quiet place with the glasses on. " +
      "Your voice is saved on the phone and used to tell you from other people. Select again to stop.",
    onSelect: (ctx) => {
      renderTarget = ctx;
      const current = speakerCheck();
      if (current.state.mode === "enrolling") current.stop();
      else current.enrol();
    },
    render: ({ image, x, y, width }) => {
      drawRightValueMenuItem(image, getDefaultSmallFont(), x, y, width, "Enroll my voice", enrolValue(speakerCheck().state));
    },
  };
}

function listenRow(): MenuItem {
  return {
    label: "Who is speaking",
    description:
      "Shows live whether the glasses hear you, someone else or nobody. Needs your enrolled voice. Stops by itself after two minutes.",
    onSelect: (ctx) => {
      renderTarget = ctx;
      const current = speakerCheck();
      if (current.state.mode === "listening") current.stop();
      else current.listen();
    },
    render: ({ image, x, y, width }) => {
      const state = speakerCheck().state;
      drawRightValueMenuItem(image, getDefaultSmallFont(), x, y, width, "Who is speaking", state.mode === "listening" ? state.line : "off");
    },
  };
}

/** The speaker rows, to sit with the other Voice settings. */
export function speakerVoiceMenuItems(): MenuItem[] {
  return [modelRow(), enrolRow(), listenRow(), toggleSettingMenuItem(wearerCommandsOnlySetting)];
}
