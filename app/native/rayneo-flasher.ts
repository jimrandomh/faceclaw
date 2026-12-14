import { Utils } from "@nativescript/core";

import { parseRayNeoReport, type RayNeoFirmwareReport } from "../rayneo/flash-plan";

declare const com: any;

export type RayNeoFlashMode = "flash" | "probe";

export type RayNeoFlasherOptions = {
  address: string;
  mode: RayNeoFlashMode;
  /** A package from buildRayNeoFirmware; unused when probing. */
  packageDir?: string;
  /** What the glasses are told the package is ("1.0.4.12"). */
  otaVersion?: string;
  /** What the glasses' free-space check is told. */
  otaSize?: number;
  /** How long to keep trying to reach the glasses, including while they refuse this phone. */
  connectWindowMs: number;
};

/** TS wrapper around FaceclawRayNeoFlasher: an install on a RayNeo iO, or a question about what it runs. */
export class RayNeoFlasher {
  private readonly flasher: any;
  private readonly listenerProxy: any;
  private logListener: ((line: string) => void) | null = null;
  private progressListener: ((bytesSent: number, bytesTotal: number) => void) | null = null;
  private stateListener: ((state: string, detail: string) => void) | null = null;
  private completion: ((success: boolean, detail: string) => void) | null = null;

  constructor(options: RayNeoFlasherOptions) {
    const context = Utils.android.getApplicationContext();
    if (!context) throw new Error("Android application context unavailable");
    this.flasher = new com.faceclaw.app.FaceclawRayNeoFlasher(
      context, options.address, options.packageDir ?? "", options.mode, options.otaVersion ?? "",
      options.otaSize ?? 0, options.connectWindowMs,
    );
    this.listenerProxy = new com.faceclaw.app.FaceclawFirmwareFlasherListener({
      onLog: (line: string) => this.logListener?.(String(line)),
      onProgress: (_lens: string, _component: number, _components: number, _block: number, _blocks: number, sent: number, total: number) =>
        this.progressListener?.(Number(sent), Number(total)),
      onState: (state: string, detail: string) => this.stateListener?.(String(state), String(detail ?? "")),
      onComplete: (success: boolean, detail: string) => this.completion?.(Boolean(success), String(detail ?? "")),
    });
    this.flasher.setListener(this.listenerProxy);
  }

  onLog(listener: (line: string) => void): void {
    this.logListener = listener;
  }

  onProgress(listener: (bytesSent: number, bytesTotal: number) => void): void {
    this.progressListener = listener;
  }

  onState(listener: (state: string, detail: string) => void): void {
    this.stateListener = listener;
  }

  run(): Promise<RayNeoFirmwareReport> {
    return new Promise((resolve, reject) => {
      this.completion = (success, detail) => {
        this.completion = null;
        if (!success) {
          reject(new Error(detail || "The install failed."));
          return;
        }
        try {
          resolve(parseRayNeoReport(detail));
        } catch {
          reject(new Error("The glasses' answer couldn't be read."));
        }
      };
      this.flasher.start();
    });
  }

  cancel(): void {
    this.flasher.cancel();
  }

  close(): void {
    this.flasher.close();
  }
}
