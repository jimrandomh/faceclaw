import {
  cancelMicModelDownload,
  deleteMicModel,
  isMicModelReady,
  micModelPath,
  micModelState,
  onMicModelStateChanged,
  startMicModelDownload,
  type MicModelState,
} from "../apps/microphones/mic-models";
import { SPEAKER_MODEL } from "./speaker-model-def";

/**
 * The speaker voice model's download, as Android keeps it (the Microphones app's model store). The iPhone
 * has its own file, speaker-model.ios.ts, with the same functions.
 */

export type SpeakerModelState = MicModelState;

export function speakerModelReady(): boolean {
  return isMicModelReady("speaker-embedding");
}

/** The model file, or null until it is downloaded. */
export function speakerModelPath(): string | null {
  return micModelPath("speaker-embedding");
}

/** The model's id: voice-prints belong to the model that made them. */
export function speakerModelId(): string {
  return SPEAKER_MODEL.sha256;
}

export function speakerModelState(): SpeakerModelState {
  return micModelState("speaker-embedding");
}

export function startSpeakerModelDownload(): void {
  startMicModelDownload("speaker-embedding");
}

export function cancelSpeakerModelDownload(): void {
  cancelMicModelDownload("speaker-embedding");
}

export function deleteSpeakerModel(): void {
  deleteMicModel("speaker-embedding");
}

export function onSpeakerModelStateChanged(listener: (state: SpeakerModelState) => void): () => void {
  return onMicModelStateChanged((id, state) => {
    if (id === "speaker-embedding") listener(state);
  });
}
