import type { RayNeoFirmwareReport } from '../rayneo/flash-plan'
import type { RayNeoFlasherOptions } from './rayneo-flasher'
export type { RayNeoFlashMode, RayNeoFlasherOptions } from './rayneo-flasher'

/**
 * Faceclaw drives a RayNeo iO only on Android so far (FaceclawCommunicatorBridge refuses an iO session on iOS), so
 * there is no iOS host for RayNeoIoFlashFlow yet. Same surface as the Android wrapper.
 */
export class RayNeoFlasher {
  constructor(readonly options: RayNeoFlasherOptions) {}
  onLog(_listener: (line: string) => void): void {}
  onProgress(_listener: (bytesSent: number, bytesTotal: number) => void): void {}
  onState(_listener: (state: string, detail: string) => void): void {}
  run(): Promise<RayNeoFirmwareReport> { return Promise.reject(new Error('Faceclaw supports the RayNeo iO only on Android so far.')) }
  cancel(): void {}
  close(): void {}
}
