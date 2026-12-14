/**
 * Building the RayNeo iO OTA package from RayNeo's stock archive and Faceclaw's patch set. No I/O, so tests can run it
 * on real or made-up archives; app/rayneo/firmware-builder.ts downloads the archive and writes the result.
 *
 * The package is what faceclaw-rayneo-cfw's build_cfw.sh + tools/ota_pack.py produce, unzipped: the stock archive's
 * files, with nuttx_ap.bin patched (for the custom firmware) and OtaFileInfo.json re-serialized with that file's row
 * rewritten. Every step is checked against a pin from that build, so a success is byte for byte what was built.
 */
import { readZipEntry } from "../g1/firmware-image";
import type { RayNeoFirmwareSet } from "./firmware/cfw-patches";

export class RayNeoFirmwareError extends Error {}

/** "cfw" installs Faceclaw's firmware; "stock" puts RayNeo's back. */
export type RayNeoTarget = "cfw" | "stock";

export type RayNeoPackageFile = { name: string; bytes: Uint8Array };

export type RayNeoPackage = {
  target: RayNeoTarget;
  /** OtaFileInfo.json, then the files it lists in its order. */
  files: RayNeoPackageFile[];
  /** What the glasses' free-space check is told. */
  otaSize: number;
  /** What the glasses are told the package is. */
  otaVersion: string;
};

type ManifestRow = { Name: string; Size: number; Md5: string };

/** Firmware file names are plain names; anything else could escape the package directory. */
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * The patched image: [base] with each op's data written at its offset, or a run of [base] copied there. The result has
 * the pinned size; its hash is checked by the caller.
 */
export function applyRayNeoPatches(base: Uint8Array, set: Pick<RayNeoFirmwareSet, "ops" | "output">): Uint8Array {
  const out = new Uint8Array(set.output.size);
  out.set(base.subarray(0, Math.min(base.length, out.length)));
  for (const [index, op] of set.ops.entries()) {
    const piece = "data" in op ? hexBytes(op.data) : base.subarray(op.copyFrom, op.copyFrom + op.length);
    if ("copyFrom" in op && piece.length !== op.length) {
      throw new RayNeoFirmwareError(`Patch #${index} copies past the end of the stock image.`);
    }
    if (op.offset < 0 || op.offset + piece.length > out.length) {
      throw new RayNeoFirmwareError(`Patch #${index} writes past the end of the image.`);
    }
    out.set(piece, op.offset);
  }
  return out;
}

/** How tools/ota_pack.py writes the manifest (Python's json.dumps(indent=2) plus a newline), which is what was flashed. */
export function serializeManifest(rows: unknown[]): string {
  return JSON.stringify(rows, null, 2) + "\n";
}

/**
 * The package for [target], from the downloaded stock [archive]. [sha256] gives a lowercase hex digest. Throws a
 * RayNeoFirmwareError naming what didn't match.
 */
export function buildRayNeoPackage(
  set: RayNeoFirmwareSet,
  target: RayNeoTarget,
  archive: Uint8Array,
  sha256: (bytes: Uint8Array) => string,
  onPatching?: () => void,
): RayNeoPackage {
  const archiveHash = sha256(archive);
  if (archiveHash !== set.stockArchive.sha256) {
    throw new RayNeoFirmwareError(
      `RayNeo's firmware download failed verification.\nexpected ${set.stockArchive.sha256}\ngot      ${archiveHash}`,
    );
  }
  const rows = parseManifest(entry(archive, set.manifestName));
  const files: RayNeoPackageFile[] = rows.map((row) => {
    const bytes = entry(archive, row.Name);
    if (bytes.length !== row.Size) {
      throw new RayNeoFirmwareError(`${row.Name} in RayNeo's download is ${bytes.length} bytes, not ${row.Size}.`);
    }
    return { name: row.Name, bytes };
  });

  const ap = files.find((file) => file.name === set.apName);
  if (!ap) throw new RayNeoFirmwareError(`RayNeo's download has no ${set.apName}.`);
  const apHash = sha256(ap.bytes);
  if (apHash !== set.base.sha256) {
    throw new RayNeoFirmwareError(`${set.apName} in RayNeo's download is not the one Faceclaw's firmware is built on.`);
  }

  if (target === "cfw") {
    onPatching?.();
    const patched = applyRayNeoPatches(ap.bytes, set);
    const patchedHash = sha256(patched);
    if (patchedHash !== set.output.sha256) {
      throw new RayNeoFirmwareError(
        `The patched firmware failed verification.\nexpected ${set.output.sha256}\ngot      ${patchedHash}`,
      );
    }
    ap.bytes = patched;
    const row = rows.find((candidate) => candidate.Name === set.apName)!;
    row.Size = set.output.size;
    row.Md5 = set.output.md5;
  }

  const manifest = asciiBytes(serializeManifest(rows));
  const pins = set[target];
  const manifestHash = sha256(manifest);
  if (manifestHash !== pins.manifestSha256) {
    throw new RayNeoFirmwareError(
      `The firmware manifest failed verification.\nexpected ${pins.manifestSha256}\ngot      ${manifestHash}`,
    );
  }
  return {
    target,
    files: [{ name: set.manifestName, bytes: manifest }, ...files],
    otaSize: pins.otaSize,
    otaVersion: set.stockVersion,
  };
}

function entry(archive: Uint8Array, name: string): Uint8Array {
  try {
    return readZipEntry(archive, name);
  } catch (error) {
    throw new RayNeoFirmwareError((error as Error)?.message ?? String(error));
  }
}

function parseManifest(bytes: Uint8Array): ManifestRow[] {
  let rows: unknown;
  try {
    rows = JSON.parse(asciiText(bytes));
  } catch {
    throw new RayNeoFirmwareError("RayNeo's download has an unreadable manifest.");
  }
  if (!Array.isArray(rows) || rows.length === 0) throw new RayNeoFirmwareError("RayNeo's download lists no files.");
  for (const row of rows as ManifestRow[]) {
    if (typeof row?.Name !== "string" || !FILE_NAME.test(row.Name) || typeof row.Size !== "number") {
      throw new RayNeoFirmwareError("RayNeo's download has a manifest row Faceclaw doesn't understand.");
    }
  }
  return rows as ManifestRow[];
}

function hexBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || /[^0-9a-f]/i.test(hex)) throw new RayNeoFirmwareError("The patch set bundled with this app is damaged.");
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function asciiText(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) {
    if (byte > 0x7f) throw new RayNeoFirmwareError("RayNeo's download has a manifest that isn't plain text.");
    text += String.fromCharCode(byte);
  }
  return text;
}

function asciiBytes(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code > 0x7f) throw new RayNeoFirmwareError("The firmware manifest isn't plain text.");
    out[i] = code;
  }
  return out;
}
