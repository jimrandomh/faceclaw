/** Reads which characters a TTF/OTF file has a glyph for: the renderers draw any character, from a system font when the file lacks it. */

const TTC_TAG = 0x74746366; // "ttcf": a collection, whose first font counts.
const CMAP_TAG = 0x636d6170;
const TABLE_RECORD_BYTES = 16;
const ENCODING_RECORD_BYTES = 8;
/** Subtable formats that map Unicode: segments of the BMP, and groups of any code point. */
const SEGMENT_FORMAT = 4;
const GROUP_FORMAT = 12;
const GROUP_BYTES = 12;

/** Whether the font file maps each of the code points to a glyph. */
export function fontFileCovers(file: Uint8Array, codePoints: readonly number[]): boolean {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  try {
    const cmap = findCmap(view);
    if (cmap < 0) return false;
    const subtables = Array.from({ length: view.getUint16(cmap + 2) }, (_, index) =>
      cmap + view.getUint32(cmap + 4 + index * ENCODING_RECORD_BYTES + 4));
    return codePoints.every((codePoint) => subtables.some((subtable) => maps(view, subtable, codePoint)));
  } catch {
    return false; // Ends early: not a font file.
  }
}

function findCmap(view: DataView): number {
  const font = view.getUint32(0) === TTC_TAG ? view.getUint32(12) : 0;
  const tables = view.getUint16(font + 4);
  for (let i = 0; i < tables; i++) {
    const record = font + 12 + i * TABLE_RECORD_BYTES;
    if (view.getUint32(record) === CMAP_TAG) return view.getUint32(record + 8);
  }
  return -1;
}

function maps(view: DataView, subtable: number, codePoint: number): boolean {
  const format = view.getUint16(subtable);
  if (format === GROUP_FORMAT) {
    const groups = view.getUint32(subtable + 12);
    for (let i = 0; i < groups; i++) {
      const group = subtable + 16 + i * GROUP_BYTES;
      if (codePoint <= view.getUint32(group + 4)) return codePoint >= view.getUint32(group);
    }
    return false;
  }
  if (format !== SEGMENT_FORMAT) return false;
  // Arrays of 16-bit values, one per segment: ends, (padding), starts, deltas, range offsets.
  const arrayBytes = view.getUint16(subtable + 6);
  const ends = subtable + 14;
  const starts = ends + arrayBytes + 2;
  for (let at = 0; at < arrayBytes; at += 2) {
    if (codePoint > view.getUint16(ends + at)) continue;
    const start = view.getUint16(starts + at);
    if (codePoint < start) return false;
    const delta = view.getUint16(starts + arrayBytes + at);
    const rangeOffsetAt = starts + 2 * arrayBytes + at;
    const rangeOffset = view.getUint16(rangeOffsetAt);
    const glyph = rangeOffset ? view.getUint16(rangeOffsetAt + rangeOffset + 2 * (codePoint - start)) : codePoint;
    return glyph !== 0 && ((glyph + delta) & 0xffff) !== 0;
  }
  return false;
}
