import { Frame, Observable, Utils } from "@nativescript/core";

import { isValidMacAddress, loadDeviceAddresses } from "../g2/device-addresses";
import { REQUIRED_FACECLAW_FIRMWARE_VERSION } from "../g2/firmware-compat";
import { downloadAndExtractEvenHubFonts, hasExtractedEvenHubFonts } from "../g2/firmware-builder";
import { resumeAutoReconnect, suppressAutoReconnect } from "../g2/reconnect-policy";
import { ensureBlePermissions } from "../native/ble-permissions";
import { RayNeoFlasher } from "../native/rayneo-flasher";
import { buildRayNeoFirmware, removeRayNeoPackage, type BuiltRayNeoPackage, type RayNeoBuildProgress } from "../rayneo/firmware-builder";
import { RAYNEO_FIRMWARE } from "../rayneo/firmware/cfw-patches";
import { RAYNEO_FLASH_INSTRUCTIONS, rayneoFirmwareState, rayneoStockVersion, type RayNeoFirmwareReport } from "../rayneo/flash-plan";
import { formatErrorMessage } from "../util/format-error";
import { finishOnboardingNavigation } from "./onboarding-navigation";
import { setOnboardingCompleted, setPreviewOnlyMode } from "./onboarding-state";

declare const android: any;

type Phase = "intro" | "preparing" | "flashing" | "flashed" | "error";

/** Includes the wait for pairing mode, which the wearer may need to find. */
const CONNECT_MS = 90_000;

/**
 * The install page on a RayNeo iO, in place of OnboardingFlashViewModel. Faceclaw ships none of RayNeo's firmware: each
 * run downloads RayNeo's stock OTA, checks it, applies Faceclaw's patches (or none, to put RayNeo's firmware back), and
 * hands the result to RayNeoIoFlashFlow, which runs the glasses' own OTA protocol over the one Bluetooth link. Nothing
 * changes on the glasses until every file has arrived and they ask to install. There is nothing on the lens to confirm
 * with, so the confirmation is on the phone: the page before, or this one's intro.
 */
export class RayNeoFlashViewModel extends Observable {
  private phase: Phase = "intro";
  private readonly install: boolean;
  private readonly fromOnboarding: boolean;
  private pkg: BuiltRayNeoPackage | null = null;
  private flasher: RayNeoFlasher | null = null;
  private generation = 0;
  private disposed = false;
  private screenKeptOn = false;

  headline: string;
  status: string;
  log = "";
  busy = false;
  progress = 0;

  constructor(options?: { mode?: "install" | "uninstall"; fromOnboarding?: boolean; autoStart?: boolean }) {
    super();
    this.install = options?.mode !== "uninstall";
    this.fromOnboarding = options?.fromOnboarding ?? true;
    // The flash needs the glasses to itself: the main page must not dial them until it is over.
    suppressAutoReconnect();
    this.headline = this.install ? "Install Faceclaw's Firmware" : "Back to RayNeo's Firmware";
    this.status = this.install
      ? "Faceclaw will download RayNeo's firmware, add its own changes, check the result, and install it on your glasses.\n\n" +
        RAYNEO_FLASH_INSTRUCTIONS
      : `This puts RayNeo's firmware ${RAYNEO_FIRMWARE.stockVersion} back on your glasses, removing Faceclaw's. If they came ` +
        "with a newer version, RayNeo's app can update them again.\n\n" + RAYNEO_FLASH_INSTRUCTIONS;
    if (options?.autoStart) void this.run();
  }

  // --- what the page binds --------------------------------------------------

  get logVisibility(): "visible" | "collapse" {
    return this.log ? "visible" : "collapse";
  }

  get busyVisibility(): "visible" | "collapse" {
    return this.busy ? "visible" : "collapse";
  }

  get progressVisibility(): "visible" | "collapse" {
    return this.phase === "flashing" ? "visible" : "collapse";
  }

  get primaryLabel(): string {
    switch (this.phase) {
      case "intro":
        return this.install ? "Install" : "Reinstall";
      case "flashed":
        return "Finish";
      case "error":
        return "Retry";
      default:
        return "";
    }
  }

  get primaryVisibility(): "visible" | "collapse" {
    return this.primaryLabel ? "visible" : "collapse";
  }

  get secondaryLabel(): string {
    return "Back";
  }

  get secondaryVisibility(): "visible" | "collapse" {
    // No way out mid-install, or after one.
    return this.phase === "preparing" || this.phase === "flashing" || this.phase === "flashed" ? "collapse" : "visible";
  }

  onPrimaryTap(): void {
    if (this.phase === "intro" || this.phase === "error") void this.run();
    else if (this.phase === "flashed") this.finish();
  }

  onSecondaryTap(): void {
    if (this.phase === "intro" || this.phase === "error") this.leave();
  }

  // --- the install ----------------------------------------------------------

  private async run(): Promise<void> {
    const generation = ++this.generation;
    const live = () => !this.disposed && generation === this.generation;
    this.setPhase("preparing");
    this.setBusy(true);
    this.setText("Preparing Firmware", "Getting the firmware ready...");
    this.keepScreenOn(true);
    try {
      await ensureBlePermissions();
      if (!live()) return;
      const address = loadDeviceAddresses().right;
      if (!isValidMacAddress(address)) throw new Error("No glasses are paired. Go back and pair your RayNeo iO first.");
      if (!this.pkg) {
        this.pkg = await buildRayNeoFirmware(this.install ? "cfw" : "stock", (progress) => {
          if (live()) this.setStatus(describeBuild(progress));
        });
        if (!live()) return;
        this.appendLog(`firmware package prepared and verified (${this.pkg.bytes.toLocaleString()} bytes)`);
      }
      if (this.install) await this.prepareFonts(live);
      if (!live()) return;

      this.setPhase("flashing");
      this.setProgress(0);
      this.setText("Installing Firmware", "Connecting to your glasses...");
      const report = await this.flash(address, live);
      if (!live()) return;
      this.finished(report);
    } catch (error) {
      if (live()) this.failed(formatErrorMessage(error));
    } finally {
      if (live()) this.keepScreenOn(false);
    }
  }

  private async flash(address: string, live: () => boolean): Promise<RayNeoFirmwareReport> {
    const pkg = this.pkg!;
    const flasher = new RayNeoFlasher({
      address,
      mode: "flash",
      packageDir: pkg.directory,
      otaVersion: pkg.otaVersion,
      otaSize: pkg.otaSize,
      connectWindowMs: CONNECT_MS,
    });
    this.flasher = flasher;
    flasher.onLog((line) => this.appendLog(line));
    flasher.onState((state, detail) => {
      if (!live()) return;
      const status = describeState(state, detail);
      if (status) this.setStatus(status);
    });
    flasher.onProgress((sent, total) => {
      if (live() && total > 0) this.setProgress((95 * sent) / total);
    });
    try {
      return await flasher.run();
    } finally {
      if (this.flasher === flasher) this.flasher = null;
      flasher.close();
    }
  }

  /** As on a G1: the EvenHub fonts come from a G2's firmware and are a phone-side matter, so a failure is no reason to stop. */
  private async prepareFonts(live: () => boolean): Promise<void> {
    if (hasExtractedEvenHubFonts()) return;
    if (live()) this.setStatus("Preparing fonts...");
    try {
      await downloadAndExtractEvenHubFonts();
    } catch (error) {
      this.appendLog(`fonts not prepared: ${formatErrorMessage(error)}`);
    }
  }

  private finished(report: RayNeoFirmwareReport): void {
    const version = rayneoStockVersion(report.osVersion) || RAYNEO_FIRMWARE.stockVersion;
    let status: string;
    if (!this.install) {
      status = `Your glasses run RayNeo's firmware ${version} again. Faceclaw can't use them until its firmware is installed again.`;
    } else {
      const state = rayneoFirmwareState(report, REQUIRED_FACECLAW_FIRMWARE_VERSION, RAYNEO_FIRMWARE.cfwRevision);
      if (state === "older-faceclaw" || state === "other-custom" || state === "update-available") {
        // Installed and confirmed, but not what this app ships: a mismatched patch set, not a bad transfer.
        throw new Error(`The update installed, but the glasses report ${report.ident?.name ?? "other firmware"} ` +
          `(Faceclaw revision ${report.ident?.faceclawRevision ?? "none"}), not build ${RAYNEO_FIRMWARE.cfwRevision} at the revision ` +
          `${REQUIRED_FACECLAW_FIRMWARE_VERSION} this version of Faceclaw needs.`);
      }
      status = state === "current"
        ? `Your glasses run Faceclaw's firmware (revision ${report.ident!.faceclawRevision}, based on RayNeo's ${version}).`
        // The launcher can take a while to settle after the restart; the session checks again when it connects.
        : "The update installed and your glasses restarted. Faceclaw will check its firmware when it connects.";
    }
    removeRayNeoPackage();
    this.pkg = null;
    // The glasses are ready for the main page to connect to.
    resumeAutoReconnect();
    this.setBusy(false);
    this.setProgress(100);
    this.setPhase("flashed");
    this.setText("All Done", status);
  }

  private failed(message: string): void {
    this.setBusy(false);
    this.setPhase("error");
    this.setText("Something Went Wrong", message);
  }

  private finish(): void {
    if (this.install) {
      setPreviewOnlyMode(false);
      setOnboardingCompleted(true);
    }
    this.teardown();
    finishOnboardingNavigation();
  }

  private leave(): void {
    this.teardown();
    const frame = Frame.topmost();
    if (this.fromOnboarding && frame?.canGoBack()) {
      frame.goBack();
      return;
    }
    if (!this.fromOnboarding) {
      finishOnboardingNavigation();
      return;
    }
    frame?.navigate({ moduleName: "phone-ui/onboarding-page", clearHistory: true });
  }

  dispose(): void {
    this.disposed = true;
    this.teardown();
  }

  private teardown(): void {
    ++this.generation;
    this.flasher?.close();
    this.flasher = null;
    this.keepScreenOn(false);
    if (this.pkg) {
      removeRayNeoPackage();
      this.pkg = null;
    }
  }

  /** The transfer takes over ten minutes; the screen going off mustn't be what stops it. */
  private keepScreenOn(on: boolean): void {
    if (!global.isAndroid || on === this.screenKeptOn) return;
    try {
      const window = Utils.android.getCurrentActivity()?.getWindow();
      if (!window) return;
      const flag = android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON;
      if (on) window.addFlags(flag);
      else window.clearFlags(flag);
      this.screenKeptOn = on;
    } catch {
      // best effort
    }
  }

  // --- page state -----------------------------------------------------------

  private setText(headline: string, status: string): void {
    this.set("headline", headline);
    this.set("status", status);
  }

  private setStatus(status: string): void {
    this.set("status", status);
  }

  private setBusy(busy: boolean): void {
    this.set("busy", busy);
    this.notifyPropertyChange("busyVisibility", this.busyVisibility);
  }

  private setProgress(percent: number): void {
    this.set("progress", Math.max(0, Math.min(100, Math.round(percent))));
  }

  private setPhase(phase: Phase): void {
    this.phase = phase;
    for (const property of ["primaryLabel", "primaryVisibility", "secondaryVisibility", "progressVisibility"] as const) {
      this.notifyPropertyChange(property, this[property]);
    }
  }

  private appendLog(line: string): void {
    const stamp = new Date().toISOString().slice(11, 19);
    this.set("log", this.log ? `${this.log}\n[${stamp}] ${line}` : `[${stamp}] ${line}`);
    this.notifyPropertyChange("logVisibility", this.logVisibility);
  }
}

function describeBuild(progress: RayNeoBuildProgress): string {
  switch (progress) {
    case "downloading":
      return `Downloading RayNeo's firmware ${RAYNEO_FIRMWARE.stockVersion} (${Math.round(RAYNEO_FIRMWARE.stockArchive.size / 1e6)} MB)...`;
    case "verifying":
      return "Verifying the download...";
    case "patching":
      return "Adding Faceclaw's changes...";
    default:
      return "Saving the firmware...";
  }
}

function describeState(state: string, detail: string): string {
  switch (state) {
    case "connecting":
      return "Connecting to your glasses...";
    case "pairing":
      return detail;
    case "checking":
      return "Checking your glasses' battery and space...";
    case "flashing":
      return "Sending the firmware. Nothing changes on your glasses until all of it has arrived; keep them next to the phone.";
    case "rebooting":
      return "Your glasses are installing the firmware and restarting. This takes a minute or two; leave them on.";
    case "verifying":
      return "Checking the installed firmware...";
    default:
      return "";
  }
}
