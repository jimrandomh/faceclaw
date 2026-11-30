/**
 * Prepares a RayNeo iO OTA package on the phone, just before flashing: downloads RayNeo's stock archive (the one the
 * patch set was built against), checks it, applies Faceclaw's patches, and writes the files the glasses will ask for
 * to app storage. Faceclaw ships none of RayNeo's firmware. It does not touch the glasses.
 */
import { knownFolders } from "@nativescript/core";

import { downloadBinary } from "../native/binary-http";
import { firmwareSha256, writeFirmwareFile } from "../native/firmware-files";
import { RAYNEO_FIRMWARE } from "./firmware/cfw-patches";
import { buildRayNeoPackage, RayNeoFirmwareError, type RayNeoTarget } from "./firmware-package";

export type RayNeoBuildProgress = "downloading" | "verifying" | "patching" | "writing";

export type BuiltRayNeoPackage = {
  target: RayNeoTarget;
  /** Holds OtaFileInfo.json and the files it lists, as RayNeoIoFlashFlow reads them. */
  directory: string;
  bytes: number;
  otaSize: number;
  otaVersion: string;
};

const PACKAGE_FOLDER = "rayneo-io-ota";
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;

function sha256(bytes: Uint8Array): string {
  return firmwareSha256(tightBuffer(bytes));
}

function tightBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? (bytes.buffer as ArrayBuffer) : bytes.slice().buffer;
}

async function downloadStockArchive(): Promise<Uint8Array> {
  let response: { status: number; bytes: Uint8Array };
  try {
    response = await downloadBinary(RAYNEO_FIRMWARE.stockArchive.url, DOWNLOAD_TIMEOUT_MS);
  } catch (error) {
    throw new RayNeoFirmwareError(`Could not download RayNeo's firmware: ${(error as Error)?.message ?? error}`);
  }
  if (response.status < 200 || response.status >= 300) {
    throw new RayNeoFirmwareError(`The download of RayNeo's firmware failed (HTTP ${response.status}).`);
  }
  return response.bytes;
}

/** Download, check, patch (for "cfw") and write the package; replaces any earlier one. */
export async function buildRayNeoFirmware(
  target: RayNeoTarget,
  onProgress?: (progress: RayNeoBuildProgress) => void,
): Promise<BuiltRayNeoPackage> {
  const report = (progress: RayNeoBuildProgress) => {
    try {
      onProgress?.(progress);
    } catch {
      // progress reporting must never break the build
    }
  };
  report("downloading");
  const archive = await downloadStockArchive();

  report("verifying");
  const pkg = buildRayNeoPackage(RAYNEO_FIRMWARE, target, archive, sha256, () => report("patching"));

  report("writing");
  removeRayNeoPackage();
  const folder = knownFolders.documents().getFolder(PACKAGE_FOLDER);
  let bytes = 0;
  for (const file of pkg.files) {
    writeFirmwareFile(`${folder.path}/${file.name}`, tightBuffer(file.bytes));
    bytes += file.bytes.length;
  }
  return { target, directory: folder.path, bytes, otaSize: pkg.otaSize, otaVersion: pkg.otaVersion };
}

/** The package is only needed during a flash; it holds about 18 MB. */
export function removeRayNeoPackage(): void {
  try {
    const documents = knownFolders.documents();
    if (documents.contains(PACKAGE_FOLDER)) documents.getFolder(PACKAGE_FOLDER).removeSync();
  } catch {
    // best effort
  }
}
