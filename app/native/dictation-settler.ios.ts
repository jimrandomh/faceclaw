import type { CloudSttOptions } from './cloud-stt'
import { ReconnectingSttClient } from './reconnecting-stt'
import { SpeechAnalyzerSttClient } from './speech-analyzer-stt.ios'

declare const FaceclawSpeechModel: any

/** How long a finished dictation waits for the settled text before it goes on with the recognizer's. */
const SETTLE_TIMEOUT_MS = 2000

/** Fails instead of downloading the model: a dictation is over before a download is. */
class InstalledModelClient extends SpeechAnalyzerSttClient {
  private stopped = false

  constructor(private readonly dictation: CloudSttOptions) { super(dictation) }

  start(): void {
    FaceclawSpeechModel.isInstalledWithCompletion((installed: boolean) => {
      if (this.stopped) return
      if (installed) super.start()
      else this.dictation.onError('The on-device speech model is not installed.')
    })
  }

  stop(): void { this.stopped = true; super.stop() }
}

/**
 * Transcribes a short dictation a second time with SpeechAnalyzer, in the
 * phone's language as FaceclawSpeech does, for text with fewer mistakes than
 * the recognizer's. Audio is kept until the model is ready.
 */
export function createDictationSettler(options: Omit<CloudSttOptions, 'apiKey' | 'language'>): ReconnectingSttClient {
  return new ReconnectingSttClient((clientOptions) => new InstalledModelClient(clientOptions),
    { ...options, apiKey: '', language: '' }, () => false, SETTLE_TIMEOUT_MS)
}
