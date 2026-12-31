/**
 * GrayImage's passes over whole images. iOS interprets JavaScript, so there
 * FaceclawPixels (App_Resources/iOS/src) runs them; what is written here is
 * the reference it must match byte for byte (tests/ios-pixels-native.cjs).
 */
declare const FaceclawPixels: any;
declare const interop: any;

const native = typeof FaceclawPixels === "undefined" ? null : FaceclawPixels;
/** Anything smaller isn't worth a call into native code. */
const MIN_NATIVE_PIXELS = 256;
const BYTES_PER_WORD = 4;
/** The 32-bit FNV-1a parameters; FaceclawPixels.m has the same. */
const FNV_OFFSET = 2166136261;
export const FNV_PRIME = 16777619;

const pointer = (array: { buffer: ArrayBufferLike }) => interop.handleof(array.buffer);
/** Native code is handed whole buffers, so a view into the middle of one stays here. */
const nativeFor = (bytes: Uint8Array) => bytes.length >= MIN_NATIVE_PIXELS && bytes.byteOffset === 0 ? native : null;

/**
 * FNV-1a over bytes. Four bytes at a time where alignment allows: this runs on
 * every frame's fingerprint, over the whole screen, on the thread that is
 * about to hand the frame to the transport.
 */
export function bytesHash32(bytes: Uint8Array): number {
  const ops = nativeFor(bytes);
  if (ops) return ops.hashLength(pointer(bytes), bytes.length) >>> 0;
  let hash = FNV_OFFSET;
  let i = 0;
  if (bytes.byteOffset % BYTES_PER_WORD === 0) {
    const words = new Uint32Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.length / BYTES_PER_WORD));
    for (let w = 0; w < words.length; w++) {
      hash = Math.imul(hash ^ words[w]!, FNV_PRIME);
    }
    i = words.length * BYTES_PER_WORD;
  }
  for (; i < bytes.length; i++) {
    hash = Math.imul(hash ^ bytes[i]!, FNV_PRIME);
  }
  return hash >>> 0;
}

/** The bytes as 32-bit words (less any odd ones at the end), or null when they aren't aligned. */
function wordsOf(bytes: Uint8Array): Int32Array | null {
  return bytes.byteOffset % BYTES_PER_WORD === 0
    ? new Int32Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.length / BYTES_PER_WORD)) : null;
}

/** Index of the first non-zero byte in [start, end), or end. */
function firstNonZero(bytes: Uint8Array, start: number, end: number): number {
  let i = start;
  const words = end - start > BYTES_PER_WORD ? wordsOf(bytes) : null;
  if (words) {
    while (i % BYTES_PER_WORD !== 0) { if (bytes[i] !== 0) return i; i++; }
    let w = i / BYTES_PER_WORD;
    const limit = Math.floor(end / BYTES_PER_WORD);
    while (w + 4 <= limit && (words[w]! | words[w + 1]! | words[w + 2]! | words[w + 3]!) === 0) w += 4;
    while (w < limit && words[w] === 0) w++;
    i = w * BYTES_PER_WORD;
  }
  while (i < end && bytes[i] === 0) i++;
  return i;
}

/** Index of the last non-zero byte in [start, end), or start - 1. */
function lastNonZero(bytes: Uint8Array, start: number, end: number): number {
  let i = end;
  const words = end - start > BYTES_PER_WORD ? wordsOf(bytes) : null;
  if (words) {
    while (i % BYTES_PER_WORD !== 0) { if (bytes[i - 1] !== 0) return i - 1; i--; }
    let w = i / BYTES_PER_WORD;
    const limit = Math.ceil(start / BYTES_PER_WORD);
    while (w - 4 >= limit && (words[w - 1]! | words[w - 2]! | words[w - 3]! | words[w - 4]!) === 0) w -= 4;
    while (w > limit && words[w - 1] === 0) w--;
    i = w * BYTES_PER_WORD;
  }
  while (i > start && bytes[i - 1] === 0) i--;
  return i - 1;
}

/** The smallest rectangle holding every non-zero pixel, or null when there are none. */
export function inkBounds(pixels: Uint8Array, width: number, height: number): { x: number; y: number; width: number; height: number } | null {
  const ops = nativeFor(pixels);
  if (ops) {
    const rect = new Int32Array(4);
    ops.boundsWidthHeightInto(pointer(pixels), width, height, pointer(rect));
    return rect[2] ? { x: rect[0]!, y: rect[1]!, width: rect[2]!, height: rect[3]! } : null;
  }
  const first = firstNonZero(pixels, 0, pixels.length);
  if (first === pixels.length) return null;
  const top = Math.floor(first / width);
  const bottom = Math.floor(lastNonZero(pixels, first, pixels.length) / width);
  let left = width, right = -1;
  for (let y = top; y <= bottom; y++) {
    const row = y * width;
    // Only what could widen the rectangle needs looking at.
    left = firstNonZero(pixels, row, row + left) - row;
    right = Math.max(right, lastNonZero(pixels, row + right + 1, row + width) - row);
  }
  return { x: left, y: top, width: right - left + 1, height: bottom - top + 1 };
}

/** Copy the non-zero pixels of a rect that lies within both (different) images, given where it starts in each. */
export function blendPixels(source: Uint8Array, from: number, sourceWidth: number,
    target: Uint8Array, to: number, targetWidth: number, width: number, height: number): void {
  const ops = width * height >= MIN_NATIVE_PIXELS && nativeFor(target) && nativeFor(source);
  if (ops) {
    ops.blendFromStrideIntoAtStrideWidthHeight(pointer(source), from, sourceWidth, pointer(target), to, targetWidth, width, height);
    return;
  }
  for (let row = 0; row < height; row++) {
    for (let i = 0; i < width; i++) {
      const value = source[from + row * sourceWidth + i]!;
      if (value !== 0) target[to + row * targetWidth + i] = value;
    }
  }
}

/** DrawBatch's `ink` for an image: its non-zero pixels as they are. FaceclawPixels.m has the same. */
export const IMAGE_INK = -1;
/** Offset, width, height, left, top and ink: FaceclawPixels.m's FaceclawDrawRecord. */
const RECORD_FIELDS = 6;
const MAX_RECORDS = 256;
/** Room for a few hundred glyphs and icons; it starts over when full. */
const STORE_BYTES = 256 * 1024;
const MAX_STORED_BYTES = STORE_BYTES / 8;

let records: Int32Array | null = null;
let store: Uint8Array | null = null;
let storeUsed = 0;
let storedAt = new WeakMap<Uint8Array, number>();

/**
 * Small draws into one image, sent to native code together: a frame has
 * hundreds, and a call for each would cost about what its loop does. Glyph and
 * icon pixels never change, so they are copied to the store once.
 */
export class DrawBatch {
  private count = 0;

  /** `shades` holds the gray8 value of each ink (0..255) at each glyph coverage level (0..15). */
  constructor(private readonly pixels: Uint8Array, private readonly width: number, private readonly height: number,
    private readonly shades: () => Uint8Array) {}

  /** Queue a draw. False if the caller has to flush and paint it itself. */
  add(source: Uint8Array, width: number, height: number, left: number, top: number, ink: number): boolean {
    if (!native || source.length > MAX_STORED_BYTES || source.length < width * height
        || !Number.isInteger(left) || !Number.isInteger(top)) return false;
    records ??= new Int32Array(MAX_RECORDS * RECORD_FIELDS);
    store ??= new Uint8Array(STORE_BYTES);
    let offset = storedAt.get(source);
    if (offset === undefined) {
      if (storeUsed + source.length > STORE_BYTES) {
        this.flush();
        storedAt = new WeakMap();
        storeUsed = 0;
      }
      offset = storeUsed;
      store.set(source, offset);
      storedAt.set(source, offset);
      storeUsed += source.length;
    }
    if (this.count === MAX_RECORDS) this.flush();
    let at = this.count++ * RECORD_FIELDS;
    records[at++] = offset;
    records[at++] = width;
    records[at++] = height;
    records[at++] = left;
    records[at++] = top;
    records[at] = ink;
    return true;
  }

  flush(): void {
    if (!this.count) return;
    native.drawCountStoreShadesIntoWidthHeight(pointer(records!), this.count, pointer(store!), pointer(this.shades()),
      pointer(this.pixels), this.width, this.height);
    this.count = 0;
  }
}
