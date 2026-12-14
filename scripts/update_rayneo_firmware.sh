#!/usr/bin/env bash
#
# Build and verify the sibling faceclaw-rayneo-cfw custom firmware for the
# RayNeo iO, then update Faceclaw's embedded copy of its patch set
# (app/rayneo/firmware/cfw-patches.ts).
#
# Usage:
#   scripts/update_rayneo_firmware.sh [--skip-build]
#
#   --skip-build   use the existing build/ and cache/ instead of running
#                  build_cfw.sh first
#
# Faceclaw ships no RayNeo firmware. On the phone it downloads the stock OTA
# archive this patch set targets, checks its SHA-256, and patches it just
# before flashing (app/rayneo/firmware-builder.ts). So the embedded set holds
# only bytes that are not in RayNeo's image:
#
#   - the patches' `old` bytes (a check against the stock image) are dropped;
#     the whole stock image is checked by its SHA-256 instead
#   - any run of 12 or more bytes of the patch data that also occurs in the
#     stock image (tables, strings and i18n keys the CFW reproduces), and the
#     8-byte build-info footer the CFW relocates, become "copy from the
#     downloaded image" ops
#
# The result is checked here to rebuild the pinned image byte for byte, and the
# app checks the image it builds against the same SHA-256.
#
# Set RAYNEO_CFW_DIR to use a checkout somewhere other than
# ~/repositories/experiments/faceclaw-rayneo-cfw.

set -euo pipefail

SKIP_BUILD=0
for arg in "$@"; do
  case "$arg" in
    --skip-build) SKIP_BUILD=1 ;;
    -h|--help) sed -n '6,10p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
FACECLAW_DIR="$(cd -- "$SCRIPT_DIR/.." && pwd)"
CFW_DIR="${RAYNEO_CFW_DIR:-"$HOME/repositories/experiments/faceclaw-rayneo-cfw"}"
OUTPUT_TS="$FACECLAW_DIR/app/rayneo/firmware/cfw-patches.ts"

if [ ! -x "$CFW_DIR/build_cfw.sh" ]; then
  echo "error: faceclaw-rayneo-cfw build script not found or not executable: $CFW_DIR/build_cfw.sh" >&2
  exit 1
fi
if ! command -v python3 >/dev/null 2>&1; then
  echo "error: python3 is required" >&2
  exit 1
fi

if [ "$SKIP_BUILD" -eq 0 ]; then
  echo "Building and verifying the RayNeo iO custom firmware in $CFW_DIR..."
  (
    cd "$CFW_DIR"
    ./build_cfw.sh --skip-venv
  )
fi

SOURCE="$(git -C "$CFW_DIR" rev-parse --short=12 HEAD 2>/dev/null || echo unknown)"
if [ -n "$(git -C "$CFW_DIR" status --porcelain -- patches build_cfw.sh 2>/dev/null)" ]; then
  SOURCE="$SOURCE+uncommitted"
fi

python3 - "$CFW_DIR" "$OUTPUT_TS" "$SOURCE" <<'PY'
import hashlib
import json
import os
import re
import sys
import tempfile
import zipfile
from pathlib import Path

cfw_dir = Path(sys.argv[1])
output_path = Path(sys.argv[2])
source = sys.argv[3]

AP_NAME = "nuttx_ap.bin"
MANIFEST_NAME = "OtaFileInfo.json"
# Shortest run of patch data that is taken from the stock image instead of
# shipped. The seed window must also look like data, not padding.
MIN_RUN = 12
MIN_DISTINCT = 5


def die(message):
    raise SystemExit(f"error: {message}")


def sha256(data):
    return hashlib.sha256(data).hexdigest()


build_script = (cfw_dir / "build_cfw.sh").read_text(encoding="utf-8")


def pinned(name):
    match = re.search(rf'^{name}="([^"]+)"', build_script, re.M)
    if not match:
        die(f"build_cfw.sh has no {name}")
    return match.group(1)


stock_url = pinned("STOCK_URL")
stock_zip_path = cfw_dir / pinned("STOCK_ZIP")
stock_zip_sha = pinned("STOCK_ZIP_SHA256")
cfw_zip_path = cfw_dir / pinned("CFW_ZIP")
stock_out_zip_path = cfw_dir / pinned("STOCK_OUT_ZIP")
cfw_ap_path = cfw_dir / pinned("CFW_AP")

spec = json.loads((cfw_dir / "patches" / "cfw_patches.json").read_text(encoding="utf-8"))
pins = json.loads((cfw_dir / "build" / "pins.json").read_text(encoding="utf-8"))

stock_zip = stock_zip_path.read_bytes()
if sha256(stock_zip) != stock_zip_sha:
    die(f"{stock_zip_path} does not match STOCK_ZIP_SHA256")
with zipfile.ZipFile(stock_zip_path) as z:
    base = z.read(AP_NAME)
if sha256(base) != spec["base_sha256"]:
    die("the stock AP does not match the patch set's base_sha256")
cfw_ap = cfw_ap_path.read_bytes()
if sha256(cfw_ap) != spec["output_sha256"] or sha256(cfw_ap) != pins["ap_sha256"]:
    die("build/nuttx_ap.cfw.bin, cfw_patches.json and pins.json disagree; rebuild")
if hashlib.md5(cfw_ap).hexdigest() != pins["ap_md5"]:
    die("pins.json ap_md5 is not the patched AP's MD5")

# ---- the patch data: what the committed ops write, in order ------------------
writes = []  # (offset, bytes, desc)
length = len(base)
for i, op in enumerate(spec["patches"]):
    new = bytes.fromhex(op["new"])
    old = bytes.fromhex(op.get("old", ""))
    offset = op["offset"]
    if old:
        if len(old) != len(new):
            die(f"patch #{i} changes the image's length in place")
        if base[offset:offset + len(old)] != old:
            die(f"patch #{i}: the stock image does not hold its old bytes")
    else:
        if offset != length:
            die(f"patch #{i}: append at {offset:#x} is not at the end ({length:#x})")
        length += len(new)
    writes.append((offset, new, op.get("desc", "")))
if length != len(cfw_ap):
    die("the patch set does not produce an image of the pinned length")

# ---- runs of patch data that also occur in the stock image -------------------
# Index the (small) patch data's windows, scan the stock image once for them,
# then grow each hit into the longest run that matches there.
windows = {}
for w_index, (_, data, _) in enumerate(writes):
    for at in range(0, len(data) - MIN_RUN + 1):
        window = data[at:at + MIN_RUN]
        if len(set(window)) >= MIN_DISTINCT:
            windows.setdefault(window, []).append((w_index, at))
found = {}  # window -> first stock offset
for at in range(0, len(base) - MIN_RUN + 1):
    window = base[at:at + MIN_RUN]
    if window in windows and window not in found:
        found[window] = at

runs = [[] for _ in writes]  # per write: sorted (start, end, stock_offset)
for window, stock_at in found.items():
    for w_index, at in windows[window]:
        data = writes[w_index][1]
        start, end, s = at, at + MIN_RUN, stock_at
        while start > 0 and s > 0 and data[start - 1] == base[s - 1]:
            start -= 1
            s -= 1
        while end < len(data) and s + (end - start) < len(base) and data[end] == base[s + (end - start)]:
            end += 1
        runs[w_index].append((start, end, s))

# The stock image ends in an 8-byte build-info footer, which the CFW moves past
# its module: too short for the search above, so it is named here.
FOOTER = 8
for w_index, (_, data, _) in enumerate(writes):
    if len(data) >= FOOTER and data[-FOOTER:] == base[-FOOTER:]:
        runs[w_index].append((len(data) - FOOTER, len(data), len(base) - FOOTER))


def merge(candidates):
    """Non-overlapping runs, longest first; a run that overlaps chosen ones keeps the parts outside them."""
    chosen = []
    for start, end, s in sorted(set(candidates), key=lambda r: (-(r[1] - r[0]), r[0])):
        pieces = [(start, end)]
        for a, b, _ in chosen:
            pieces = [part for lo, hi in pieces for part in ((lo, min(hi, a)), (max(lo, b), hi)) if part[1] > part[0]]
        chosen.extend((lo, hi, s + lo - start) for lo, hi in pieces if hi - lo >= min(MIN_RUN, end - start))
    return sorted(chosen)


ops = []
copied = []
for (offset, data, desc), candidates in zip(writes, runs):
    at = 0
    first = True
    for start, end, s in merge(candidates):
        if start > at:
            op = {"offset": offset + at, "data": data[at:start].hex()}
            if first and desc:
                op["desc"] = desc
            ops.append(op)
            first = False
        ops.append({"offset": offset + start, "copyFrom": s, "length": end - start,
                    "desc": (desc + ": " if first and desc else "") + "from the stock image"})
        copied.append((offset + start, end - start, s))
        first = False
        at = end
    if at < len(data):
        op = {"offset": offset + at, "data": data[at:].hex()}
        if first and desc:
            op["desc"] = desc
        ops.append(op)


def apply(base_image, ops, size):
    out = bytearray(size)
    out[:min(len(base_image), size)] = base_image[:size]
    for op in ops:
        if "data" in op:
            piece = bytes.fromhex(op["data"])
        else:
            piece = base_image[op["copyFrom"]:op["copyFrom"] + op["length"]]
        out[op["offset"]:op["offset"] + len(piece)] = piece
    return bytes(out)


if sha256(apply(base, ops, len(cfw_ap))) != spec["output_sha256"]:
    die("the converted ops do not rebuild the pinned image")
for op in ops:
    if "data" not in op:
        continue
    data = bytes.fromhex(op["data"])
    for at in range(0, len(data) - MIN_RUN + 1):
        window = data[at:at + MIN_RUN]
        if len(set(window)) >= MIN_DISTINCT and window in found:
            die(f"op at {op['offset']:#x} still ships stock bytes")

# ---- the OTA manifests the glasses get ---------------------------------------
def manifest_of(path):
    with zipfile.ZipFile(path) as z:
        return z.read(MANIFEST_NAME)


cfw_manifest = manifest_of(cfw_zip_path)
stock_manifest = manifest_of(stock_out_zip_path)
with zipfile.ZipFile(stock_zip_path) as z:
    rows = json.loads(z.read(MANIFEST_NAME))
serialize = lambda rows: (json.dumps(rows, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
if serialize(rows) != stock_manifest:
    die("the stock repack's manifest is not the downloaded one re-serialized")
for row in rows:
    if row["Name"] == AP_NAME:
        row["Size"] = len(cfw_ap)
        row["Md5"] = pins["ap_md5"]
if serialize(rows) != cfw_manifest:
    die("the CFW manifest is not the stock one with the AP row rewritten")

match = re.search(rb"Faceclaw/(\d+)\x00", cfw_ap[len(base):])
if not match:
    die("the CFW module reports no Faceclaw/<revision>")
# The firmware's own revision (REV_MAJOR in faceclaw-rayneo-cfw patches/cfw.h), from its IDENT name.
own = re.search(rb"FaceclawCFW-IO/(\d+)\x00", cfw_ap[len(base):])
if not own:
    die("the CFW module reports no FaceclawCFW-IO/<revision>")
if pins.get("revision") != "FaceclawCFW-IO/" + own.group(1).decode():
    die("pins.json names a different revision than the built module; rebuild")
stock_version = re.search(r"^STOCK_OUT_ZIP=\"build/rayneo-io-stock-([0-9.]+)\.ota\.zip\"", build_script, re.M)
if not stock_version:
    die("cannot tell the stock version from STOCK_OUT_ZIP")

firmware = {
    "source": source,
    "stockVersion": stock_version.group(1),
    "faceclawRevision": int(match.group(1)),
    "cfwRevision": int(own.group(1)),
    "stockArchive": {"url": stock_url, "sha256": stock_zip_sha, "size": len(stock_zip)},
    "apName": AP_NAME,
    "manifestName": MANIFEST_NAME,
    "base": {"sha256": spec["base_sha256"], "size": len(base)},
    "output": {"sha256": spec["output_sha256"], "size": len(cfw_ap), "md5": pins["ap_md5"]},
    "cfw": {"manifestSha256": sha256(cfw_manifest), "otaSize": pins["cfw"]["size"]},
    "stock": {"manifestSha256": sha256(stock_manifest), "otaSize": pins["stock"]["size"]},
    "ops": ops,
}

generated = f"""// AUTO-GENERATED from faceclaw-rayneo-cfw by scripts/update_rayneo_firmware.sh — do not edit by hand.
// Turns RayNeo's stock iO {firmware['stockVersion']} OTA, downloaded on the phone, into Faceclaw's custom firmware.
// Holds no RayNeo bytes: each op writes Faceclaw's own data, or copies a run from the downloaded stock image.

export type RayNeoPatchOp =
  | {{ offset: number; data: string; desc?: string }}
  | {{ offset: number; copyFrom: number; length: number; desc?: string }};

export type RayNeoOtaTarget = {{
  /** SHA-256 of the OtaFileInfo.json the glasses get. */
  manifestSha256: string;
  /** What the glasses' free-space check is told: the size of this package as a deflated OTA zip. */
  otaSize: number;
}};

export type RayNeoFirmwareSet = {{
  /** faceclaw-rayneo-cfw commit the patch set came from. */
  source: string;
  stockVersion: string;
  /** The Faceclaw display-list revision the patched firmware reports in IDENT. */
  faceclawRevision: number;
  /**
   * The patched firmware's own revision, IDENT's `revision` under the name "FaceclawCFW-IO/<n>" (REV_MAJOR in
   * faceclaw-rayneo-cfw patches/cfw.h): up by one with every change to the image, so an installed build older than
   * this one can be told apart and replaced.
   */
  cfwRevision: number;
  stockArchive: {{ url: string; sha256: string; size: number }};
  apName: string;
  manifestName: string;
  base: {{ sha256: string; size: number }};
  output: {{ sha256: string; size: number; md5: string }};
  cfw: RayNeoOtaTarget;
  stock: RayNeoOtaTarget;
  ops: RayNeoPatchOp[];
}};

export const RAYNEO_FIRMWARE: RayNeoFirmwareSet = {json.dumps(firmware, indent=2, ensure_ascii=False)};
"""

try:
    current = output_path.read_text(encoding="utf-8")
except FileNotFoundError:
    current = None

literal = sum(len(op["data"]) // 2 for op in ops if "data" in op)
summary = (f"{len(ops)} ops: {literal} bytes of Faceclaw data, "
           f"{sum(n for _, n, _ in copied)} bytes in {len(copied)} runs copied from the stock image")
if current == generated:
    print(f"Embedded RayNeo iO patch set is already current ({summary}).")
    raise SystemExit

output_path.parent.mkdir(parents=True, exist_ok=True)
mode = output_path.stat().st_mode & 0o777 if output_path.exists() else 0o644
temporary_name = None
try:
    with tempfile.NamedTemporaryFile("w", encoding="utf-8", dir=output_path.parent,
                                     prefix=f".{output_path.name}.", delete=False) as temporary:
        temporary.write(generated)
        temporary_name = temporary.name
    os.chmod(temporary_name, mode)
    os.replace(temporary_name, output_path)
except OSError as error:
    if temporary_name is not None:
        try:
            os.unlink(temporary_name)
        except FileNotFoundError:
            pass
    raise SystemExit(f"error: cannot update the embedded patch set: {error}")

print(f"Updated {output_path} from {source} ({summary}).")
for offset, n, s in copied:
    print(f"  copied {n:4d} bytes to {offset:#x} from stock {s:#x}")
PY
