import { menuHighlightList } from "./menu-highlight-list";
import {
  TOGGLE_KNOB_INSET, TOGGLE_KNOB_RADIUS, TOGGLE_KNOB_SIZE, TOGGLE_SWITCH_HEIGHT, TOGGLE_SWITCH_WIDTH, TOGGLE_TRACK_RADIUS,
  toggleSwitchList, toggleSwitchLook, type ToggleSwitchAnimation,
} from "./toggle-switch-list";
import { encodeDisplayList, dimDisplayList, paintDisplayList, type DisplayList } from "./display-list";
import type { MenuHighlightAnimation } from "../ui/menu-highlight-motion";
import { Glyph } from "./bdffont";
import { blendPixels, bytesHash32, DrawBatch, FNV_PRIME, IMAGE_INK, inkBounds } from "./pixel-ops";
import { wrapText } from "./textwrap";

// For callers that lay a switch out (ui/menu.ts) without importing more than this module.
export { TOGGLE_SWITCH_HEIGHT, TOGGLE_SWITCH_WIDTH, type ToggleSwitchAnimation } from "./toggle-switch-list";

// This file is also built by tests/tsconfig.json, which has no DOM or Node types.
declare const console: { warn(message: string): void };

export const G2_LENS_WIDTH = 640;
export const G2_LENS_HEIGHT = 480;
/** RayNeo iO screen (per eye) with the Faceclaw firmware: 540x220. */
export const RAYNEO_IO_WIDTH = 540;
export const RAYNEO_IO_HEIGHT = 220;
const DEFAULT_CORNER_RADIUS = 8;

/**
 * Maps ASCII-art characters to gray levels 0-255. Space and "." are 0 unless
 * the palette overrides them; any other character must have an entry.
 */
export type AsciiArtPalette = Readonly<Record<string, number>>;

export function imageFromAsciiArt(lines: readonly string[], palette: AsciiArtPalette): GrayImage {
  const width = Math.max(0, ...lines.map((line) => line.length));
  const image = new GrayImage(width, lines.length, 0);
  for (let y = 0; y < lines.length; y++) {
    const line = lines[y]!;
    for (let x = 0; x < line.length; x++) {
      const pixel = line[x]!;
      const value = palette[pixel] ?? (pixel === " " || pixel === "." ? 0 : undefined);
      if (value === undefined) {
        throw new Error(`imageFromAsciiArt: no palette entry for ${JSON.stringify(pixel)}`);
      }
      image.pixels[y * width + x] = clampByte(value);
    }
  }
  return image;
}

/**
 * The font behind a deferred glyph draw: what rasterizeGlyph and the wire
 * encoder (glyph-wire.ts) need from it. BdfFont satisfies this directly;
 * TtfFont (ttf-font.ts) implements it for antialiased glyphs. Structural so
 * image.ts needs no imports beyond BdfFont's Glyph shape.
 */
export interface GlyphFont {
  /** Process-local identity for content fingerprints (see BdfFont). */
  readonly fingerprintId: number;
  /** Stable cross-context identity for the on-glasses glyph atlas, or null. */
  readonly atlasKey: string | null;
  readonly ascent: number;
  readonly lineHeight: number;
  /** Absent when the font can't look up a character, only draw glyphs it is handed. */
  getGlyph?(codePoint: number): Glyph | undefined;
}

/**
 * A general text-drawing font: what GrayImage.drawText and the shared list
 * UI helpers need. BdfFont (bitmap) and TtfFont (antialiased) both implement
 * it. The font owns text layout (drawText) because layout rules differ by
 * kind — BDF advances are integers, TTF advances are fractional and kerned.
 */
export interface UiFont extends GlyphFont {
  readonly descent: number;
  measureText(text: string): number;
  getGlyph(codePoint: number): Glyph | undefined;
  hasGlyph(codePoint: number): boolean;
  drawText(image: GrayImage, x: number, y: number, text: string, value: number): void;
}

/**
 * One deferred glyph draw. Text drawn through drawGlyph/drawText/
 * drawTextWrapped is retained here rather than baked into the pixel buffer,
 * so the compositor can ship glyphs as on-glasses cached draws instead of
 * pixels. (x, y) and value are the drawGlyph arguments (y is the top of
 * the line; the baseline is y + font.ascent).
 */
export type PlacedGlyph = {
  kind: "glyph";
  font: GlyphFont;
  glyph: Glyph;
  x: number;
  y: number;
  value: number;
};

/**
 * One deferred image draw (drawImage): a color-key blit of `source` at
 * (x, y), retained so icons can ship as on-glasses cached-image draws.
 * `source` is flat (no deferred draws of its own) and treated as immutable
 * from the moment it is placed.
 */
export type PlacedImage = {
  /**
   * Replayed by the glasses rather than baked into the pixels: a display list, or
   * (mode) a depth image whose pixels are `source` (see presentation-wire.ts).
   * `dimUnderneath` (a 0..1 brightness factor, default none) dims everything
   * drawn before it first: how a floating menu dims the window under it.
   */
  presentation?: { displayList?: DisplayList; mode?: "image" | "masked-image"; depth: number; dimUnderneath?: number; occlusions?: readonly { x: number; y: number; width: number; height: number }[] };
  kind: "image";
  source: GrayImage;
  x: number;
  y: number;
};

/** One member of a firmware-font text run: codepoint at run.x + dx; ink =
 * whether it has visible pixels (spaces are inkless connectors kept for the
 * firmware's own advance/kerning continuity). */
export type PlacedFwTextGlyph = {
  cp: number;
  dx: number;
  ink: boolean;
};

/**
 * The provider behind firmware-font text runs (implemented by EvenHubFont).
 * Structural interface so image.ts needs no import: the font both bakes runs
 * phone-side (with firmware-exact pixel math) and serves per-glyph raster
 * data for the Java-side eligibility checks.
 */
export interface FwTextFont {
  /** Stable tag for fingerprints/registration (one builtin font today). */
  readonly atlasTag: number;
  bakeFwTextRun(target: GrayImage, run: PlacedFwText, dx: number, dy: number): void;
  /** Wire-registration raster for a run member, or null when unavailable. */
  fwGlyphWireData(cp: number): {
    ofsX: number;
    /** First ink row relative to the run's line-top y. */
    inkTop: number;
    boxW: number;
    boxH: number;
    /** 4bpp rows, stride ceil(boxW/2), high nibble = left pixel. */
    nibbles: Uint8Array;
  } | null;
}

/**
 * One deferred firmware-font text run (CFW mode 15): a maximal stretch of
 * text that EvenHubFont laid out with consecutive pretext advances, drawn by
 * the glasses' builtin 20px font chain. Members' dx are relative to x so
 * translation only touches x/y. Runs must only be built over glyphs whose
 * on-glasses rendering the phone predicts exactly (the font enforces this).
 */
export type PlacedFwText = {
  kind: "fwtext";
  font: FwTextFont;
  /** Pen x of the first member; the wire draw starts exactly here. */
  x: number;
  /** Line top y (the mode-15 y argument). */
  y: number;
  value: number;
  glyphs: readonly PlacedFwTextGlyph[];
};

/**
 * A retained draw, always rendered on top of the raster pixels regardless of
 * draw order (deferred draws keep their order among themselves). An overlay
 * that must cover deferred draws below it needs its own plane (see plane.ts)
 * or must suppress the covered draws.
 */
export type DeferredDraw = PlacedGlyph | PlacedImage | PlacedFwText;

export class GrayImage {
  readonly width: number;
  readonly height: number;
  readonly pixels: Uint8Array;
  private readonly drawList: DeferredDraw[] = [];
  /** See sourceContentHash32; null until this image is hashed as a draw source. */
  private memoizedSourceHash: number | null = null;

  constructor(width: number, height: number, fill = 0) {
    // A fractional width would put most rows' `y * width + x` between pixels,
    // silently losing them. TTF text measures fractionally, so this is easy to
    // hit; the stack is there because the size alone doesn't identify the caller.
    if (!Number.isInteger(width) || !Number.isInteger(height)) {
      console.warn(`GrayImage: rounding up non-integer size ${width}x${height}\n${new Error().stack}`);
    }
    this.width = Math.ceil(width);
    this.height = Math.ceil(height);
    this.pixels = new Uint8Array(this.width * this.height);
    if (fill !== 0) {
      this.clear(fill);
    }
  }

  get draws(): readonly DeferredDraw[] {
    return this.drawList;
  }

  hasDeferredDraws(): boolean {
    return this.drawList.length > 0;
  }

  clone(): GrayImage {
    const clone = new GrayImage(this.width, this.height, 0);
    clone.pixels.set(this.pixels);
    clone.drawList.push(...this.drawList);
    return clone;
  }

  clear(value = 0): void {
    this.pixels.fill(clampByte(value));
    this.drawList.length = 0;
  }

  setPixel(x: number, y: number, value: number): void {
    this.setPixelUnchecked(x, y, clampByte(value));
  }

  private setPixelUnchecked(x: number, y: number, value: number): void {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) return;
    this.pixels[y * this.width + x] = value;
  }

  getPixel(x: number, y: number): number {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) return 0;
    return this.pixels[y * this.width + x] ?? 0;
  }

  fillRect(x: number, y: number, width: number, height: number, value: number): void {
    const left = Math.max(0, x | 0);
    const top = Math.max(0, y | 0);
    const right = Math.min(this.width, (x + width) | 0);
    const bottom = Math.min(this.height, (y + height) | 0);
    const fill = clampByte(value);
    for (let row = top; row < bottom; row++) this.fillSpan(row, left, right, fill);
  }

  /** Set pixels [left, right) of a row; both must lie within it. */
  private fillSpan(row: number, left: number, right: number, value: number): void {
    const offset = row * this.width;
    if (right > left) this.pixels.fill(value, offset + left, offset + right);
  }

  drawRect(x: number, y: number, width: number, height: number, value: number): void {
    this.drawLine(x, y, x + width - 1, y, value);
    this.drawLine(x, y, x, y + height - 1, value);
    this.drawLine(x + width - 1, y, x + width - 1, y + height - 1, value);
    this.drawLine(x, y + height - 1, x + width - 1, y + height - 1, value);
  }

  drawLine(x0: number, y0: number, x1: number, y1: number, value: number): void {
    let ax = Math.round(x0);
    let ay = Math.round(y0);
    const bx = Math.round(x1);
    const by = Math.round(y1);
    const stroke = clampByte(value);
    const dx = Math.abs(bx - ax);
    const sx = ax < bx ? 1 : -1;
    const dy = -Math.abs(by - ay);
    const sy = ay < by ? 1 : -1;
    let err = dx + dy;

    while (true) {
      this.setPixelUnchecked(ax, ay, stroke);
      if (ax === bx && ay === by) break;
      const e2 = 2 * err;
      if (e2 >= dy) {
        err += dy;
        ax += sx;
      }
      if (e2 <= dx) {
        err += dx;
        ay += sy;
      }
    }
  }

  drawText(font: UiFont, x: number, y: number, text: string, value: number): void {
    font.drawText(this, x, y, text, value);
  }

  drawTextWrapped({font, x, y, width, text, value }: {
    font: UiFont;
    x: number;
    y: number;
    width: number;
    text: string;
    value: number;
  }): void {
    const lines = wrapText(font, text, width);
    for (let i = 0; i < lines.length; i++) {
      font.drawText(this, x, y + i * font.lineHeight, lines[i]!, value);
    }
  }

  bitBlt(
    source: GrayImage,
    dx: number,
    dy: number,
    opts: {
      sx?: number;
      sy?: number;
      width?: number;
      height?: number;
      /** Skip source pixels with value 0 (color-key transparency). */
      transparentZero?: boolean;
    } = {},
  ): void {
    const srcX = Math.max(0, (opts.sx ?? 0) | 0);
    const srcY = Math.max(0, (opts.sy ?? 0) | 0);
    const copyWidth = Math.max(0, (opts.width ?? (source.width - srcX)) | 0);
    const copyHeight = Math.max(0, (opts.height ?? (source.height - srcY)) | 0);
    const destX = dx | 0;
    const destY = dy | 0;
    this.blitPixels(source, srcX, srcY, copyWidth, copyHeight, destX, destY, !!opts.transparentZero);

    // Carry the source's deferred draws along, translated into destination
    // space. Membership in the copied rect is judged by the draw's anchor
    // (fine for the whole-image blits this is used for; a sub-rect blit can
    // clip a draw's overhang imperfectly).
    if (source.drawList.length) {
      const offsetX = destX - srcX;
      const offsetY = destY - srcY;
      for (const placed of source.drawList) {
        if (
          placed.x >= srcX && placed.x < srcX + copyWidth &&
          placed.y >= srcY && placed.y < srcY + copyHeight
        ) {
          this.drawList.push({ ...placed, x: placed.x + offsetX, y: placed.y + offsetY });
        }
      }
    }
  }

  /** bitBlt's raster copy alone: the source's deferred draws are the caller's to carry. */
  private blitPixels(source: GrayImage, srcX: number, srcY: number, copyWidth: number, copyHeight: number,
      destX: number, destY: number, transparentZero: boolean): void {
    // Clip once, then copy row spans: flattening a frame blits every plane,
    // and per-pixel bounds checks made that a sizeable share of a paint.
    const colStart = Math.max(0, -destX);
    const colEnd = Math.min(copyWidth, source.width - srcX, this.width - destX);
    const rowStart = Math.max(0, -destY);
    const rowEnd = Math.min(copyHeight, source.height - srcY, this.height - destY);
    const span = colEnd - colStart;
    const src = source.pixels;
    const dst = this.pixels;
    // A blit within one image copies pixel by pixel, forwards, as it always has.
    const bulk = !transparentZero && source !== this;
    // No columns in range means no rows to copy.
    const rowLimit = span > 0 ? rowEnd : rowStart;
    if (transparentZero && source !== this && rowLimit > rowStart) {
      blendPixels(src, (srcY + rowStart) * source.width + srcX + colStart, source.width,
        dst, (destY + rowStart) * this.width + destX + colStart, this.width, span, rowLimit - rowStart);
      return;
    }
    for (let row = rowStart; row < rowLimit; row++) {
      const from = (srcY + row) * source.width + srcX + colStart;
      const to = (destY + row) * this.width + destX + colStart;
      if (bulk) {
        dst.set(src.subarray(from, from + span), to);
        continue;
      }
      for (let i = 0; i < span; i++) {
        const value = src[from + i]!;
        if (transparentZero && value === 0) continue;
        dst[to + i] = value;
      }
    }
  }

  fillRoundedRect(
    x: number,
    y: number,
    width: number,
    height: number,
    value: number,
    radius = DEFAULT_CORNER_RADIUS,
  ): void {
    const left = x | 0;
    const top = y | 0;
    const rectWidth = width | 0;
    const rectHeight = height | 0;
    const bottom = top + rectHeight;
    const fill = clampByte(value);
    for (let row = top; row < bottom; row++) {
      if (row < 0 || row >= this.height) continue;
      const span = roundedRectRowSpan(row, left, top, rectWidth, rectHeight, radius);
      if (!span) continue;
      this.fillSpan(row, Math.max(0, span.left), Math.min(this.width, span.right), fill);
    }
  }

  drawRoundedRect(
    x: number,
    y: number,
    width: number,
    height: number,
    value: number,
    radius = DEFAULT_CORNER_RADIUS,
  ): void {
    const left = x | 0;
    const top = y | 0;
    const rectWidth = width | 0;
    const rectHeight = height | 0;
    const bottom = top + rectHeight;
    const stroke = clampByte(value);
    const innerLeft = left + 1;
    const innerTop = top + 1;
    const innerWidth = rectWidth - 2;
    const innerHeight = rectHeight - 2;

    for (let row = top; row < bottom; row++) {
      if (row < 0 || row >= this.height) continue;
      const outer = roundedRectRowSpan(row, left, top, rectWidth, rectHeight, radius);
      if (!outer) continue;
      const inner =
        innerWidth > 0 && innerHeight > 0
          ? roundedRectRowSpan(row, innerLeft, innerTop, innerWidth, innerHeight, Math.max(0, radius - 1))
          : undefined;
      const offset = row * this.width;
      const outerLeft = Math.max(0, outer.left);
      const outerRight = Math.min(this.width, outer.right);
      if (!inner) {
        for (let col = outerLeft; col < outerRight; col++) {
          this.pixels[offset + col] = stroke;
        }
        continue;
      }

      const innerLeftClamped = Math.max(outerLeft, Math.min(outerRight, inner.left));
      const innerRightClamped = Math.max(outerLeft, Math.min(outerRight, inner.right));
      for (let col = outerLeft; col < innerLeftClamped; col++) {
        this.pixels[offset + col] = stroke;
      }
      for (let col = innerRightClamped; col < outerRight; col++) {
        this.pixels[offset + col] = stroke;
      }
    }
  }

  /** 32-bit content hash over pixels and deferred draws (fingerprint's core). */
  contentHash32(): number {
    let hash = this.pixelsHash32();
    for (const placed of this.drawList) {
      if (placed.kind === "glyph") {
        hash = mixInt(hash, placed.font.fingerprintId);
        hash = mixInt(hash, placed.glyph.encoding);
        hash = mixInt(hash, placed.value);
      } else if (placed.kind === "image") {
        hash = mixInt(hash, 0x1c0e5);
        hash = mixInt(hash, placed.source.width);
        hash = mixInt(hash, placed.source.height);
        hash = mixInt(hash, placed.source.sourceContentHash32());
        if (placed.presentation) { const p = placed.presentation; for (const value of [p.depth, p.mode === "image" ? 1 : p.mode === "masked-image" ? 2 : 0, Math.round((p.dimUnderneath ?? 1) * 256)]) hash = mixInt(hash, value);
          if (p.displayList) hash = mixInt(hash, bytesHash32(encodeDisplayList({ displayList: p.displayList, x: 0, y: 0, width: placed.source.width, height: placed.source.height, depth: p.depth }, p.displayList.timeline?.startedAt ?? 0)));
        }
      } else {
        hash = mixInt(hash, 0xf17e);
        hash = mixInt(hash, placed.font.atlasTag);
        hash = mixInt(hash, placed.value);
        for (const member of placed.glyphs) {
          hash = mixInt(hash, member.cp);
          hash = mixInt(hash, member.dx);
        }
      }
      hash = mixInt(hash, placed.x);
      hash = mixInt(hash, placed.y);
    }
    return hash >>> 0;
  }

  /** The smallest rectangle holding every non-zero raster pixel (not the deferred draws), or null when there are none. */
  rasterBounds(): { x: number; y: number; width: number; height: number } | null {
    return inkBounds(this.pixels, this.width, this.height);
  }

  /** Hash of the raster pixels; see bytesHash32. */
  private pixelsHash32(): number {
    return bytesHash32(this.pixels);
  }

  /**
   * contentHash32 for an image being used as another image's deferred-draw
   * source, memoized. drawImage/drawFwText document their source as immutable
   * from the call onwards (glyph-wire's ImageAtlas id cache already depends on
   * that), so the hash of a long-lived icon asset can be computed once instead
   * of on every frame that draws it.
   */
  sourceContentHash32(): number {
    if (this.memoizedSourceHash === null) {
      this.memoizedSourceHash = this.contentHash32();
    }
    return this.memoizedSourceHash;
  }

  fingerprint(): string {
    return `fnv:${this.contentHash32().toString(16)}`;
  }

  /**
   * Snapshot of the full image as a single 8-bit-per-pixel grayscale buffer,
   * row-major and top-to-bottom, with any deferred draws baked in. The Java
   * side turns this into whatever wire format the firmware currently expects
   * (today: a 4bpp BMP), so all framing concerns stay on one side of the
   * bridge.
   */
  to8bppBuffer(): Uint8Array {
    if (!this.drawList.length) {
      // slice() is a memcpy; Uint8Array.from walks the buffer element by element.
      return this.pixels.slice();
    }
    // withDrawsBaked's buffer is a private temporary, safe to hand out.
    return this.withDrawsBaked().pixels;
  }

  /**
   * Record a glyph draw. Deferred: the glyph joins the image's draw list
   * (rendered above all raster pixels) instead of being baked into the
   * buffer.
   */
  drawGlyph(font: GlyphFont, glyph: Glyph, x: number, y: number, value: number): void {
    this.drawList.push({ kind: "glyph", font, glyph, x, y, value: clampByte(value) });
  }

  /**
   * Record a color-key image blit (source value 0 = transparent), deferred
   * like glyph draws so icons keep their identity to the wire encoder. The
   * source is snapshot-flattened (its own deferred draws baked) and must not
   * be mutated afterwards — pass long-lived rendered assets (icons), not
   * scratch buffers. For a clipped or mutable blit, use bitBlt instead.
   */
  drawImage(source: GrayImage, x: number, y: number): void {
    if (source.width <= 0 || source.height <= 0) return;
    this.drawList.push({ kind: "image", source: source.withDrawsBaked(), x, y });
  }

  /**
   * Record a firmware-font text run (see PlacedFwText). Called by
   * EvenHubFont, which owns run construction; the members array must be
   * immutable from here on.
   */
  drawFwText(
    font: FwTextFont,
    x: number,
    y: number,
    value: number,
    glyphs: readonly PlacedFwTextGlyph[],
  ): void {
    if (glyphs.length === 0) return;
    this.drawList.push({ kind: "fwtext", font, x, y, value: clampByte(value), glyphs });
  }

  /**
   * A menu's selection box over the already-drawn row at (x, y), retained for
   * glasses-side composition so moving the selection (and its slide from the
   * previous row) changes only the root list, not the pixels or any resource.
   */
  drawMenuHighlight(x: number, y: number, width: number, height: number, background: number, border: number, radius = 8, animation?: MenuHighlightAnimation): void {
    this.drawDisplayList(menuHighlightList(width, height, background, border, radius, animation), x, y, width, height);
  }

  /**
   * A toggle switch with its top-left corner at (x, y), TOGGLE_SWITCH_WIDTH by
   * TOGGLE_SWITCH_HEIGHT, on or off; `selected` says its row is the selected
   * one. With an animation, the glasses play the flip to that state over the
   * painted switch (see toggleSwitchList).
   */
  drawToggleSwitch(x: number, y: number, on: boolean, selected: boolean, animation?: ToggleSwitchAnimation): void {
    const left = x | 0, top = y | 0;
    const look = toggleSwitchLook(on, selected);
    this.fillRoundedRect(left, top, TOGGLE_SWITCH_WIDTH, TOGGLE_SWITCH_HEIGHT, look.fill, TOGGLE_TRACK_RADIUS);
    this.drawRoundedRect(left, top, TOGGLE_SWITCH_WIDTH, TOGGLE_SWITCH_HEIGHT, look.outline, TOGGLE_TRACK_RADIUS);
    this.fillRoundedRect(left + look.knobX, top + TOGGLE_KNOB_INSET, TOGGLE_KNOB_SIZE, TOGGLE_KNOB_SIZE, look.knob, TOGGLE_KNOB_RADIUS);
    if (animation) {
      this.drawDisplayList(toggleSwitchList(on, selected, animation), left, top, TOGGLE_SWITCH_WIDTH, TOGGLE_SWITCH_HEIGHT);
    }
  }

  /**
   * Paint this image's glyph and image draws onto a gray8 buffer at (dx, dy),
   * inside `clip`, the way the glasses replay them from a display list (see
   * DrawOp.DRAWS): glyphs firmware-exact, images skipping pixels whose 4-bit
   * level is 0. Raster pixels and other draw kinds are not painted.
   */
  paintReplayDraws(pixels: Uint8Array, width: number, height: number, dx: number, dy: number,
      clip: { x: number; y: number; width: number; height: number }): void {
    const left = Math.max(0, clip.x), top = Math.max(0, clip.y);
    const right = Math.min(width, clip.x + clip.width), bottom = Math.min(height, clip.y + clip.height);
    const sink: PixelSink = {
      setPixel: (x, y, value) => {
        if (x >= left && y >= top && x < right && y < bottom) pixels[y * width + x] = clampByte(value);
      },
    };
    for (const placed of this.drawList) {
      if (placed.kind === "glyph") {
        rasterizeGlyph(sink, placed.font, placed.glyph, placed.x + dx, placed.y + dy, placed.value);
      } else if (placed.kind === "image" && !placed.presentation) {
        const source = placed.source;
        for (let y = 0; y < source.height; y++) for (let x = 0; x < source.width; x++) {
          const level = grayToNibble(source.pixels[y * source.width + x]!);
          if (level) sink.setPixel(placed.x + dx + x, placed.y + dy + y, level * 16);
        }
      }
    }
  }

  /** Submit a retained list alongside this frame; coordinates are relative to x/y. */
  drawDisplayList(displayList: DisplayList, x: number, y: number, width: number, height: number, depth = 0): void {
    this.drawList.push({ kind: "image", source: new GrayImage(width, height), x, y,
      presentation: { depth, displayList } });
  }

  /** Replay an image at stereo depth. Masked images preserve intentional gray8 black (1). */
  drawDepthImage(source: GrayImage, x: number, y: number, depth: number, masked = false): void {
    this.drawList.push({ kind: "image", source: source.withDrawsBaked(), x, y,
      presentation: { mode: masked ? "masked-image" : "image", depth } });
  }

  copyPresentationsInto(target: GrayImage, dx: number, dy: number): void {
    for (const placed of this.drawList) if (placed.kind === "image" && placed.presentation) {
      target.drawList.push({ ...placed, x: placed.x + dx, y: placed.y + dy });
    }
  }

  /**
   * Bake this image's deferred draws into its own pixels and clear the list.
   * Used where later raster must be able to cover earlier draws within the
   * same image (e.g. the EvenHub compositor's image-over-text z-order).
   */
  bakeDeferredDrawsInPlace(): void {
    if (!this.drawList.length) return;
    const draws = this.drawList.splice(0, this.drawList.length);
    for (const placed of draws) {
      if (placed.kind === "glyph") {
        rasterizeGlyph(this, placed.font, placed.glyph, placed.x, placed.y, placed.value);
      } else if (placed.kind === "image") {
        if (placed.presentation) { const one = new GrayImage(this.width, this.height); one.drawList.push(placed); one.bakeDrawsInto(this, 0, 0); }
        else this.bitBlt(placed.source, placed.x, placed.y, { transparentZero: true });
      } else {
        placed.font.bakeFwTextRun(this, placed, 0, 0);
      }
    }
  }

  /**
   * bakeDeferredDrawsInPlace, but only for the draws whose ink may fall inside
   * `rect`; the rest stay deferred. For covering part of the image with later
   * raster (the EvenHub compositor painting an image container over text)
   * without giving up the deferred wire path for everything else.
   */
  bakeDeferredDrawsWithin(rect: { x: number; y: number; width: number; height: number }): void {
    if (!this.drawList.length) return;
    const covered = (b: { x: number; y: number; width: number; height: number } | null) =>
      !b || (b.x < rect.x + rect.width && rect.x < b.x + b.width && b.y < rect.y + rect.height && rect.y < b.y + b.height);
    const bake: DeferredDraw[] = [];
    const keep: DeferredDraw[] = [];
    for (const placed of this.drawList) (covered(placedDrawBounds(placed)) ? bake : keep).push(placed);
    if (!bake.length) return;
    this.drawList.splice(0, this.drawList.length, ...bake);
    this.bakeDeferredDrawsInPlace();
    this.drawList.push(...keep);
  }

  /**
   * A copy of this image with its brightness scaled by `factor` (0..1):
   * raster and glyph / firmware-text draws alike, keeping the draws deferred
   * so they stay on the cached-glyph wire path. Transparent (0) pixels stay
   * transparent and anything visible stays at least 1 (black), so the
   * color-key convention survives. Image draws (icons) are baked into the
   * raster first: their sources are immutable, content-addressed cache
   * entries, and a dimmed variant of each would only pollute that cache.
   */
  dimmed(factor: number): GrayImage {
    const scale = Math.max(0, Math.min(1, factor));
    const copy = new GrayImage(this.width, this.height, 0);
    copy.pixels.set(this.pixels);
    for (const placed of this.drawList) {
      if (placed.kind === "image" && !placed.presentation) {
        copy.bitBlt(placed.source, placed.x, placed.y, { transparentZero: true });
      }
    }
    const pixels = copy.pixels;
    for (let i = 0; i < pixels.length; i++) {
      const value = pixels[i]!;
      if (value !== 0) pixels[i] = dimValue(value, scale);
    }
    for (const placed of this.drawList) {
      if (placed.kind === "image" && placed.presentation) {
        const p = placed.presentation;
        copy.drawList.push({ ...placed, source: placed.source.dimmed(factor), presentation: { ...p, displayList: p.displayList && dimDisplayList(p.displayList, factor) } });
      } else if (placed.kind !== "image") {
        copy.drawList.push({ ...placed, value: dimValue(placed.value, scale) });
      }
    }
    return copy;
  }

  /**
   * This image with its deferred draws rasterized into the pixel buffer.
   * Returns this image unchanged when there are none, otherwise a baked copy
   * with an empty draw list.
   */
  withDrawsBaked(presentations = true): GrayImage {
    if (!this.drawList.length) return this;
    const baked = new GrayImage(this.width, this.height, 0);
    baked.pixels.set(this.pixels);
    this.bakeDrawsInto(baked, 0, 0, presentations);
    return baked;
  }

  /**
   * Place this image into target at (dx, dy): raster via bitBlt, deferred
   * draws carried over as deferred draws (translated), so firmware-text runs
   * and cached glyphs stay on their cheap wire paths instead of being baked
   * to raster. The composed-in draws render above target's earlier raster,
   * matching the usual draw-above-own-raster rule. Unlike bitBlt, every draw
   * is carried, including ones anchored outside this image.
   */
  composeInto(target: GrayImage, dx: number, dy: number): void {
    target.blitPixels(this, 0, 0, this.width, this.height, dx | 0, dy | 0, false);
    for (const placed of this.drawList) {
      target.drawList.push({ ...placed, x: placed.x + dx, y: placed.y + dy });
    }
  }

  /** Rasterize this image's deferred draws into target, translated by (dx, dy). */
  bakeDrawsInto(target: GrayImage, dx: number, dy: number, presentations = true): void {
    const batch = new DrawBatch(target.pixels, target.width, target.height, glyphShades);
    for (const placed of this.drawList) {
      if (placed.kind === "glyph") {
        const { font, glyph, value } = placed, x = placed.x + dx, y = placed.y + dy;
        if (glyph.coverage && batch.add(glyph.coverage, glyph.bbxWidth, glyph.bbxHeight, x + glyph.bbxX, glyphTop(font, glyph, y), value)) continue;
        batch.flush();
        rasterizeGlyph(target, font, glyph, x, y, value);
        continue;
      }
      if (placed.kind === "image" && !placed.presentation) {
        const { source } = placed;
        if (batch.add(source.pixels, source.width, source.height, placed.x + dx, placed.y + dy, IMAGE_INK)) continue;
      }
      batch.flush();
      if (placed.kind === "image") {
        if (placed.presentation) {
          if (!presentations) continue;
          if (placed.presentation.displayList) {
            paintDisplayList(target.pixels, target.pixels.slice(), target.width, target.height,
              { displayList: placed.presentation.displayList, x: placed.x + dx, y: placed.y + dy, width: placed.source.width, height: placed.source.height, depth: placed.presentation.depth });
            continue;
          }
        }
        target.bitBlt(placed.source, placed.x + dx, placed.y + dy, { transparentZero: true });
      } else {
        placed.font.bakeFwTextRun(target, placed, dx, dy);
      }
    }
    batch.flush();
  }
}

/**
 * The 4bpp level an 8-bit gray value packs to (BmpUtil's GRAY_TO_NIBBLE).
 * Shared by every phone-side bake that must match the firmware's draw-time
 * LUT math bit-for-bit (AA glyphs here, EvenHubFont's mode-15 bakes).
 */
export function grayToNibble(value: number): number {
  return value <= 0 ? 0 : Math.min(15, (value + 8) >> 4);
}

/** The brightest 4bpp display level. */
const MAX_NIBBLE = 15;

/** Gray8 value per display level: grayToNibble(level * GRAY_PER_NIBBLE) === level. */
const GRAY_PER_NIBBLE = 16;

/**
 * The darkest opaque gray8 value: it packs to level 0 (black), but unlike 0
 * it is not the color key that bitBlt's transparentZero and masked images skip.
 */
const COLOR_KEY_BLACK = 1;

/**
 * The 4bpp level for an antialiased coverage byte (0..255 = 0..100% of the
 * pixel inked). The lenses' levels are roughly linear in emitted light, so the
 * level is simply proportional to coverage. grayToNibble would treat 240 as
 * full and put every partial level about 6% high.
 */
export function coverageToNibble(coverage: number): number {
  return coverage <= 0 ? 0 : Math.min(MAX_NIBBLE, Math.round((coverage * MAX_NIBBLE) / 255));
}

/** The gray8 value that packs (grayToNibble) to exactly the given display level. */
export function nibbleToGray(level: number): number {
  return level * GRAY_PER_NIBBLE;
}

/** Where rasterizeGlyph writes: an image, or a clipped buffer (paintReplayDraws). */
type PixelSink = { setPixel(x: number, y: number, value: number): void };

/** A deferred draw's ink rectangle, or null when it can't be bounded (treat as anywhere). */
function placedDrawBounds(placed: DeferredDraw): { x: number; y: number; width: number; height: number } | null {
  if (placed.kind === "glyph") {
    const { glyph } = placed;
    return {
      x: placed.x + glyph.bbxX,
      y: placed.y + placed.font.ascent - (glyph.bbxHeight + glyph.bbxY),
      width: glyph.bbxWidth,
      height: glyph.bbxHeight,
    };
  }
  if (placed.kind === "image") {
    return placed.presentation ? null : { x: placed.x, y: placed.y, width: placed.source.width, height: placed.source.height };
  }
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (const member of placed.glyphs) {
    if (!member.ink) continue;
    const wire = placed.font.fwGlyphWireData(member.cp);
    if (!wire) return null;
    const x = placed.x + member.dx + wire.ofsX;
    const y = placed.y + wire.inkTop;
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x + wire.boxW);
    bottom = Math.max(bottom, y + wire.boxH);
  }
  return right < left ? { x: placed.x, y: placed.y, width: 0, height: 0 } : { x: left, y: top, width: right - left, height: bottom - top };
}

/**
 * The gray8 value an antialiased glyph pixel of coverage `nibble` (1..15)
 * bakes to, drawn in `value` whose level is `top4`. Firmware-exact: the CFW
 * draws cached glyphs through a LUT mapping source nibble n to n*top/15
 * (integer), skipping only n == 0. Writing 16*level makes the composite
 * quantize (grayToNibble) back to exactly that level, so the texture-cache
 * planner's pixel checks, and the screen after an on-glasses draw, match the
 * bake bit-for-bit. A faint pixel whose level rounds to 0 is still drawn, as
 * the firmware does, in black: the color-key black, since gray 0 would make it
 * a transparent hole (and split a masked image's opaque spans at each one).
 * Ink of value 0 stays 0.
 */
export function glyphShade(nibble: number, top4: number, value: number): number {
  const level = Math.floor((nibble * top4) / MAX_NIBBLE);
  return level ? level * GRAY_PER_NIBBLE : value === 0 ? 0 : COLOR_KEY_BLACK;
}

/** The first ink row of a glyph drawn with its line's top at y. */
function glyphTop(font: GlyphFont, glyph: Glyph, y: number): number {
  return y + font.ascent - (glyph.bbxHeight + glyph.bbxY);
}

let shadeTable: Uint8Array | null = null;
/** glyphShade for every ink and coverage, as DrawBatch takes it. */
function glyphShades(): Uint8Array {
  const levels = MAX_NIBBLE + 1;
  return shadeTable ??= Uint8Array.from({ length: 256 * levels }, (_, i) => {
    const value = Math.floor(i / levels);
    return glyphShade(i % levels, grayToNibble(value), value);
  });
}

/** Bake one glyph into an image's pixel buffer (y is the top of the line). */
function rasterizeGlyph(
  target: PixelSink,
  font: GlyphFont,
  glyph: Glyph,
  x: number,
  y: number,
  value: number,
): void {
  const top = glyphTop(font, glyph, y);
  const left = x + glyph.bbxX;
  if (glyph.coverage) {
    const top4 = grayToNibble(value);
    for (let row = 0; row < glyph.bbxHeight; row++) {
      const rowStart = row * glyph.bbxWidth;
      for (let col = 0; col < glyph.bbxWidth; col++) {
        const nibble = glyph.coverage[rowStart + col]!;
        if (nibble === 0) continue;
        target.setPixel(left + col, top + row, glyphShade(nibble, top4, value));
      }
    }
    return;
  }
  const rowBitWidth = ((glyph.bbxWidth + 7) >> 3) << 3;
  for (let row = 0; row < glyph.bbxHeight; row++) {
    const bits = glyph.bitmapRows[row] ?? 0;
    for (let col = 0; col < glyph.bbxWidth; col++) {
      const shift = rowBitWidth - 1 - col;
      if (((bits >> shift) & 1) !== 0) {
        target.setPixel(left + col, top + row, value);
      }
    }
  }
}

/** Scale a visible (non-zero) brightness, never below 1 (the color-key black). */
function dimValue(value: number, scale: number): number {
  return Math.max(COLOR_KEY_BLACK, Math.round(value * scale));
}

function clampByte(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)));
}

/** Fold a 32-bit int into an FNV-style running hash. */
function mixInt(hash: number, value: number): number {
  hash ^= value | 0;
  return Math.imul(hash, FNV_PRIME);
}

function roundedRectRowSpan(
  row: number,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): { left: number; right: number } | undefined {
  if (width <= 0 || height <= 0 || row < y || row >= y + height) return undefined;
  const r = Math.max(0, Math.min(radius | 0, (width / 2) | 0, (height / 2) | 0));
  if (r === 0) return { left: x, right: x + width };

  const cy = row + 0.5;
  const topCornerBottom = y + r;
  const bottomCornerTop = y + height - r;
  if (cy >= topCornerBottom && cy < bottomCornerTop) {
    return { left: x, right: x + width };
  }

  const cornerY = cy < topCornerBottom ? topCornerBottom : bottomCornerTop;
  const dy = cy - cornerY;
  const dxSquared = r * r - dy * dy;
  if (dxSquared < 0) return undefined;

  const inset = (r - Math.sqrt(dxSquared) + 0.5) | 0;
  return { left: x + inset, right: x + width - inset };
}
