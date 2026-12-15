import { File, knownFolders } from "@nativescript/core";

import { getStringSetting, setStringSetting } from "./settings-store";
import { SPEAKER_MODEL } from "./speaker-model-def";
import { type SpeakerModelState } from "./speaker-model";

declare const FaceclawKitIosModelFetch: any;

/**
 * The speaker voice model's download on the iPhone: the shared resumable downloader (IosModelFetch),
 * polled for progress, into the app's Documents folder. Same functions as speaker-model.ts.
 */

const MODEL_FOLDER = "faceclaw-speaker-model";
// The sha256 of the file that was downloaded and verified; a file without it is not trusted.
const INSTALLED_KEY = "speaker.model-installed";
const POLL_MS = 500;

type Fetch = { bytes: number; done: boolean; error: string; start(): void; cancel(): void };

let fetch: Fetch | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
let failure = "";
const listeners = new Set<(state: SpeakerModelState) => void>();

function modelFile(): string {
  return `${knownFolders.documents().path}/${MODEL_FOLDER}/${SPEAKER_MODEL.fileName}`;
}

export function speakerModelReady(): boolean {
  if (getStringSetting(INSTALLED_KEY, "") !== SPEAKER_MODEL.sha256) return false;
  return File.exists(modelFile());
}

export function speakerModelPath(): string | null {
  return speakerModelReady() ? modelFile() : null;
}

export function speakerModelId(): string {
  return SPEAKER_MODEL.sha256;
}

/** Why the last download failed ("" when it did not). */
export function speakerModelFailure(): string {
  return failure;
}

export function speakerModelState(): SpeakerModelState {
  if (fetch) return { status: "downloading", bytesDownloaded: Number(fetch.bytes), totalBytes: SPEAKER_MODEL.sizeBytes };
  return { status: speakerModelReady() ? "ready" : "absent", bytesDownloaded: 0, totalBytes: SPEAKER_MODEL.sizeBytes };
}

function notify(): void {
  const state = speakerModelState();
  listeners.forEach((listener) => listener(state));
}

function stopPolling(): void {
  if (timer !== null) clearInterval(timer);
  timer = null;
  fetch = null;
}

export function startSpeakerModelDownload(): void {
  if (fetch || speakerModelReady()) return;
  failure = "";
  const created: Fetch = FaceclawKitIosModelFetch.alloc().initWithUrlDestPathExpectedSha256ExpectedBytes(
    SPEAKER_MODEL.url,
    modelFile(),
    SPEAKER_MODEL.sha256,
    SPEAKER_MODEL.sizeBytes,
  );
  fetch = created;
  created.start();
  timer = setInterval(() => {
    if (fetch !== created) return;
    if (created.done) {
      setStringSetting(INSTALLED_KEY, SPEAKER_MODEL.sha256);
      stopPolling();
    } else if (created.error) {
      failure = String(created.error);
      console.error(`Speaker model download failed: ${failure}`);
      stopPolling();
    }
    notify();
  }, POLL_MS);
  notify();
}

export function cancelSpeakerModelDownload(): void {
  if (!fetch) return;
  fetch.cancel();
  stopPolling();
  notify();
}

export function deleteSpeakerModel(): void {
  cancelSpeakerModelDownload();
  setStringSetting(INSTALLED_KEY, "");
  try {
    if (File.exists(modelFile())) File.fromPath(modelFile()).removeSync();
  } catch (error) {
    console.error(`Speaker model delete failed: ${String(error)}`);
  }
  notify();
}

export function onSpeakerModelStateChanged(listener: (state: SpeakerModelState) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
