import { Utils } from "@nativescript/core";

import { getStringSetting, setStringSetting } from "../../native/settings-store";

declare const com: any;
declare const java: any;

/**
 * Download management for the Microphones app's on-device models, mirroring
 * the Moonshine flow in app/native/asr-model.ts (FaceclawModelDownloader,
 * resume + pinned sha256 per file):
 *
 * - Speaker embedding (WeSpeaker CAM++ English, 512-dim): voice-prints for
 *   caption attribution, wearer recognition, and re-diarization.
 * - Pyannote segmentation 3.0: offline re-diarization of saved recordings.
 *
 * The caption ASR model itself is the shared Moonshine download managed by
 * asr-model.ts; this module only adds the speaker models.
 */

export type MicModelId = "speaker-embedding" | "diarization-segmentation";

type MicModelFile = {
  /** Local file name under the model directory. */
  name: string;
  /** Source file name in the mirror repo (may differ from the local name). */
  remoteName: string;
  sha256: string;
  sizeBytes: number;
};

type MicModel = {
  id: MicModelId;
  label: string;
  baseUrl: string;
  files: MicModelFile[];
  totalBytes: number;
};

// Hugging Face mirrors of the sherpa-onnx release assets (served per-file,
// sha256 pinned from the repos' LFS pointers). The URLs name a commit, not
// `main`: the speaker model was re-exported twice in Nov-Dec 2026 (its score
// used to depend on clip length, sherpa-onnx #4201 and #4405), and a moving URL
// then fails the pinned hash.
const SPEAKER_MODELS_COMMIT = "7829dca2f727a909e19d85983779c16db91a8f98";
const SEGMENTATION_MODEL_COMMIT = "9403a6902bb58e3d5ae8c7e77c3422de279db2e0";
// Settings key prefix recording the sha256 of each installed model file.
const INSTALLED_KEY_PREFIX = "microphones.model-installed.";
export const MIC_MODELS: MicModel[] = [
  {
    id: "speaker-embedding",
    label: "Speaker voices (WeSpeaker English)",
    baseUrl: "https://huggingface.co/csukuangfj/speaker-embedding-models/resolve/" + SPEAKER_MODELS_COMMIT + "/",
    files: [
      {
        name: "speaker-embedding.onnx",
        remoteName: "wespeaker_en_voxceleb_CAM%2B%2B.onnx",
        sha256: "00eddc01af58afef93d870df1138e41711619b4b7c1c505b48106ee003daa833",
        sizeBytes: 29281675,
      },
    ],
    totalBytes: 29281675,
  },
  {
    id: "diarization-segmentation",
    label: "Speaker turns (pyannote segmentation)",
    baseUrl: "https://huggingface.co/csukuangfj/sherpa-onnx-pyannote-segmentation-3-0/resolve/" + SEGMENTATION_MODEL_COMMIT + "/",
    files: [
      {
        name: "segmentation.onnx",
        remoteName: "model.onnx",
        sha256: "220ad67ca923bef2fa91f2390c786097bf305bceb5e261d4af67b38e938e1079",
        sizeBytes: 5992913,
      },
    ],
    totalBytes: 5992913,
  },
];

export type MicModelState = {
  status: "absent" | "downloading" | "ready";
  bytesDownloaded: number;
  totalBytes: number;
};

const downloaders = new Map<MicModelId, any>();
// Each download's listener is referenced only from Java while it runs; hold
// it here so it isn't GC'd before its callbacks.
const downloadListeners = new Map<MicModelId, any>();
const progress = new Map<MicModelId, number>();
const stateListeners = new Set<(id: MicModelId, state: MicModelState) => void>();

function model(id: MicModelId): MicModel {
  const found = MIC_MODELS.find((entry) => entry.id === id);
  if (!found) throw new Error(`unknown mic model ${id}`);
  return found;
}

function modelDirPath(id: MicModelId): string {
  const context = Utils.android.getApplicationContext();
  return `${context.getFilesDir().getAbsolutePath()}/faceclaw-mic-models/${id}`;
}

function filePath(id: MicModelId, file: MicModelFile): string {
  return `${modelDirPath(id)}/${file.name}`;
}

function isFilePresent(id: MicModelId, file: MicModelFile): boolean {
  try {
    const javaFile = new java.io.File(filePath(id, file));
    return javaFile.exists() && javaFile.length() > 0;
  } catch {
    return false;
  }
}

function installedKey(id: MicModelId, file: MicModelFile): string {
  return `${INSTALLED_KEY_PREFIX}${id}.${file.name}`;
}

/** Whether the file on disk is the pinned one: it was recorded as downloaded with this sha256. */
export function isRecordedAsPinned(recordedSha: string, file: { sha256: string }): boolean {
  return recordedSha === file.sha256;
}

function isFileCurrent(id: MicModelId, file: MicModelFile): boolean {
  return isFilePresent(id, file) && isRecordedAsPinned(getStringSetting(installedKey(id, file), ""), file);
}

/** The sha256 of the speaker voice model this build expects; saved voiceprints belong to it. */
export function speakerModelVersion(): string {
  return model("speaker-embedding").files[0]!.sha256;
}

/**
 * Remove model files that were not downloaded as the pinned version: the
 * earlier builds' speaker model scored the same voice differently depending on
 * the clip's length, so it must be fetched again. Returns the ids removed.
 */
export function retireStaleMicModels(): MicModelId[] {
  if (!global.isAndroid) return [];
  const retired: MicModelId[] = [];
  for (const entry of MIC_MODELS) {
    if (downloaders.has(entry.id)) continue;
    const stale = entry.files.some((file) => isFilePresent(entry.id, file) && !isFileCurrent(entry.id, file));
    if (!stale) continue;
    deleteMicModel(entry.id);
    retired.push(entry.id);
  }
  return retired;
}

export function isMicModelReady(id: MicModelId): boolean {
  if (!global.isAndroid) return false;
  return model(id).files.every((file) => isFileCurrent(id, file));
}

/** Absolute path of a ready model's primary file, or null when absent. */
export function micModelPath(id: MicModelId): string | null {
  if (!isMicModelReady(id)) return null;
  return filePath(id, model(id).files[0]!);
}

export function micModelState(id: MicModelId): MicModelState {
  if (downloaders.has(id)) {
    return {
      status: "downloading",
      bytesDownloaded: progress.get(id) ?? 0,
      totalBytes: model(id).totalBytes,
    };
  }
  return {
    status: isMicModelReady(id) ? "ready" : "absent",
    bytesDownloaded: 0,
    totalBytes: model(id).totalBytes,
  };
}

export function onMicModelStateChanged(
  listener: (id: MicModelId, state: MicModelState) => void,
): () => void {
  stateListeners.add(listener);
  return () => stateListeners.delete(listener);
}

function notifyStateChanged(id: MicModelId): void {
  const state = micModelState(id);
  stateListeners.forEach((listener) => listener(id, state));
}

export function startMicModelDownload(id: MicModelId): void {
  if (!global.isAndroid || downloaders.has(id) || isMicModelReady(id)) return;
  progress.delete(id);
  downloadNextFile(id);
  notifyStateChanged(id);
}

function downloadNextFile(id: MicModelId): void {
  const definition = model(id);
  const nextFile = definition.files.find((file) => !isFileCurrent(id, file));
  if (!nextFile) {
    downloaders.delete(id);
    downloadListeners.delete(id);
    notifyStateChanged(id);
    return;
  }
  const completedBytes = definition.files
    .filter((file) => isFileCurrent(id, file))
    .reduce((sum, file) => sum + file.sizeBytes, 0);
  const listener = new com.faceclaw.app.FaceclawModelDownloaderListener({
    onProgress: (bytes: number, _total: number) => {
      progress.set(id, completedBytes + Number(bytes));
      notifyStateChanged(id);
    },
    onDone: () => {
      // The downloader only renames the file into place once its sha256 matched.
      setStringSetting(installedKey(id, nextFile), nextFile.sha256);
      downloadNextFile(id);
    },
    onError: (message: string) => {
      console.error(`Mic model download failed (${id}/${nextFile.name}): ${message}`);
      downloaders.delete(id);
      downloadListeners.delete(id);
      notifyStateChanged(id);
    },
  });
  downloadListeners.set(id, listener);
  try {
    const downloader = new com.faceclaw.app.FaceclawModelDownloader(
      `${definition.baseUrl}${nextFile.remoteName}`,
      filePath(id, nextFile),
      nextFile.sha256,
      nextFile.sizeBytes,
      listener,
    );
    downloaders.set(id, downloader);
    downloader.start();
  } catch (error) {
    // Without this, a dead entry would pin the model at "downloading".
    console.error(`Mic model download failed to start (${id}/${nextFile.name}): ${String(error)}`);
    downloaders.delete(id);
    downloadListeners.delete(id);
    notifyStateChanged(id);
  }
}

export function cancelMicModelDownload(id: MicModelId): void {
  const downloader = downloaders.get(id);
  if (!downloader) return;
  downloader.cancel();
  downloaders.delete(id);
  downloadListeners.delete(id);
  notifyStateChanged(id);
}

export function deleteMicModel(id: MicModelId): void {
  if (!global.isAndroid) return;
  cancelMicModelDownload(id);
  try {
    for (const file of model(id).files) {
      new java.io.File(filePath(id, file)).delete();
      new java.io.File(`${filePath(id, file)}.part`).delete();
      setStringSetting(installedKey(id, file), "");
    }
    new java.io.File(modelDirPath(id)).delete();
  } catch (error) {
    console.error(`Mic model delete failed: ${String(error)}`);
  }
  notifyStateChanged(id);
}
