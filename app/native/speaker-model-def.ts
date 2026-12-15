/**
 * The speaker voice model both phones use for voice-prints: WeSpeaker CAM++ English (512 numbers per
 * voice), fetched from a named commit of the sherpa-onnx model mirror. It must be the commit, not
 * `main`: the file was re-exported in Nov-Dec 2026 (its score used to depend on the clip's length,
 * sherpa-onnx #4201 and #4405), and the sha256 below is of the fixed file. Voice-prints made by
 * any other file do not compare with its, so the sha256 doubles as the model's id.
 */
export const SPEAKER_MODEL = {
  label: "Speaker voices (WeSpeaker English)",
  url: "https://huggingface.co/csukuangfj/speaker-embedding-models/resolve/7829dca2f727a909e19d85983779c16db91a8f98/wespeaker_en_voxceleb_CAM%2B%2B.onnx",
  fileName: "speaker-embedding.onnx",
  sha256: "00eddc01af58afef93d870df1138e41711619b4b7c1c505b48106ee003daa833",
  sizeBytes: 29281675,
} as const;

/** The model's size as the settings rows show it. */
export const SPEAKER_MODEL_MB = Math.round(SPEAKER_MODEL.sizeBytes / 1e6);
