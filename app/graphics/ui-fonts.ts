/**
 * The user-selectable UI fonts: resolves the font settings (chosen in the
 * Settings app's font picker) to concrete BdfFont/TtfFont instances for the
 * three UI size roles, plus the terminal's separate monospace font.
 *
 * Selections are stored as one JSON value per setting so a font/size change
 * is atomic. Resolution is cached per isolate and invalidated by the settings
 * broadcast, matching the old getDefaultSmallFont pattern (these getters are
 * called per menu row per paint).
 */
import { getFont, getTerminusFont, TERMINUS_SIZES, type BdfFont } from "./bdffont";
import type { UiFont } from "./image";
import { TtfFont } from "./ttf-font";
import { ensurePreinstalledFonts, getInstalledFont, installedFontPath } from "./installed-fonts";
import { getStringSetting, onSettingsStoreChanged, setStringSetting } from "../native/settings-store";
import { GLASSES_TYPE_KEY, isRayNeoIoConfigured } from "./screen-size";
import { DISPLAY_LAYOUT_KEY, scaledUi, uiScale } from "./ui-scale";

export type BitmapFace = "terminus" | "terminusv";

export type UiFontSelection =
  | { kind: "bitmap"; face: BitmapFace }
  | { kind: "ttf"; file: string; size: number };

export const UI_FONT_SELECTION_KEY = "display.uiFont2";
export const TERMINAL_FONT_SELECTION_KEY = "terminal.font";
/** Pre-picker setting ("terminus" | "terminusv"), read as a migration default. */
const LEGACY_UI_FONT_KEY = "display.uiFont";

/** Line-height floors for the medium/large UI font roles (bitmap: 16/24px faces). */
const MEDIUM_MIN_LINE_HEIGHT = 20;
const LARGE_MIN_LINE_HEIGHT = 26;
/** How far size can grow hunting a line-height floor before giving up. */
const MAX_SIZE_GROWTH = 48;

/**
 * Guaranteed line-height range of getDefaultSmallFont, which UI layouts may
 * rely on (getDefaultMediumFont's range follows: 16..29). The font picker
 * hides sizes outside it, and resolution falls back to the bitmap face if
 * a stored selection somehow lands outside (e.g. the font file changed). At
 * a larger UI scale (ui-scale.ts) the range's top grows with it, to 27 (and
 * the medium font's to 31).
 */
export const SMALL_FONT_MIN_LINE_HEIGHT = 8;
export const SMALL_FONT_MAX_LINE_HEIGHT = 21;

/** Whether a small-font selection at this path+size satisfies the UI bound. */
export function uiFontSizeAllowed(path: string, size: number): boolean {
  ensurePreinstalledFonts(); // the default selection may precede any picker use
  const font = TtfFont.load(path, size);
  return (
    font !== null &&
    font.lineHeight >= SMALL_FONT_MIN_LINE_HEIGHT &&
    font.lineHeight <= SMALL_FONT_MAX_LINE_HEIGHT
  );
}

export function parseFontSelection(raw: string): UiFontSelection | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    const sel = parsed as Record<string, unknown>;
    if (sel.kind === "bitmap" && (sel.face === "terminus" || sel.face === "terminusv")) {
      return { kind: "bitmap", face: sel.face };
    }
    if (
      sel.kind === "ttf" &&
      typeof sel.file === "string" && sel.file.length > 0 &&
      typeof sel.size === "number" && Number.isFinite(sel.size) && sel.size >= 6 && sel.size <= 64
    ) {
      return { kind: "ttf", file: sel.file, size: Math.round(sel.size) };
    }
  } catch {
    // fall through
  }
  return null;
}

/** The default UI font's size, and the RayNeo iO's, whose 540x220 screen fits fewer rows. */
const DEFAULT_UI_FONT_SIZE = 16;
const RAYNEO_IO_DEFAULT_UI_FONT_SIZE = 12;

/**
 * The default UI font's size on the paired glasses, which onboarding
 * recommends. App icons shrink in the same proportion on a RayNeo iO
 * (ui/icon-grid.ts, ui/shell/chrome-layer.ts).
 */
export function defaultUiFontSize(): number {
  return isRayNeoIoConfigured() ? RAYNEO_IO_DEFAULT_UI_FONT_SIZE : DEFAULT_UI_FONT_SIZE;
}

/** Default UI font when the user has never picked one: Roboto Light at the default size. */
function defaultUiFont(): UiFontSelection {
  return { kind: "ttf", file: "Roboto-Light.ttf", size: defaultUiFontSize() };
}

export function getUiFontSelection(): UiFontSelection {
  const parsed = parseFontSelection(getStringSetting(UI_FONT_SELECTION_KEY, ""));
  if (parsed) return parsed;
  // A pre-picker-era explicit bitmap choice is honored; fresh states get the
  // bundled default.
  const legacy = getStringSetting(LEGACY_UI_FONT_KEY, "");
  if (legacy === "terminus" || legacy === "terminusv") {
    return { kind: "bitmap", face: legacy };
  }
  return defaultUiFont();
}

export function setUiFontSelection(selection: UiFontSelection): void {
  setStringSetting(UI_FONT_SELECTION_KEY, JSON.stringify(selection));
}

export function getTerminalFontSelection(): UiFontSelection {
  return parseFontSelection(getStringSetting(TERMINAL_FONT_SELECTION_KEY, "")) ?? { kind: "bitmap", face: "terminus" };
}

export function setTerminalFontSelection(selection: UiFontSelection): void {
  setStringSetting(TERMINAL_FONT_SELECTION_KEY, JSON.stringify(selection));
}

/** Human label for a selection, e.g. "Inter Light 16" or "Terminus". */
export function fontSelectionLabel(selection: UiFontSelection): string {
  if (selection.kind === "bitmap") {
    return selection.face === "terminusv" ? "TerminusV" : "Terminus";
  }
  const installed = getInstalledFont(selection.file);
  const face = installed ? `${installed.family}${installed.style ? ` ${installed.style}` : ""}` : selection.file;
  return `${face} ${selection.size}`;
}

// --- Resolution, cached per isolate ---

type UiFontRole = "small" | "medium" | "large";

/** Keys whose change re-resolves the UI fonts (the glasses type picks the default size, the display mode the UI's scale). */
const UI_FONT_KEYS: readonly string[] = [UI_FONT_SELECTION_KEY, LEGACY_UI_FONT_KEY, GLASSES_TYPE_KEY, DISPLAY_LAYOUT_KEY];

/**
 * The three role fonts for one selection source, resolved lazily and cached
 * until a change to any of `keys` (the settings the selection reads).
 */
class RoleFonts {
  private readonly resolved = new Map<UiFontRole, UiFont>();

  constructor(
    readonly keys: readonly string[],
    private readonly selection: () => UiFontSelection,
  ) {}

  get(role: UiFontRole): UiFont {
    installInvalidation();
    const cached = this.resolved.get(role);
    if (cached) return cached;
    const font = resolveRole(this.selection(), role);
    this.resolved.set(role, font);
    return font;
  }

  clear(): void {
    this.resolved.clear();
  }
}

const roleFontSets: RoleFonts[] = [];
const uiRoleFonts = new RoleFonts(UI_FONT_KEYS, getUiFontSelection);
roleFontSets.push(uiRoleFonts);
let invalidationInstalled = false;

function installInvalidation(): void {
  if (invalidationInstalled) return;
  invalidationInstalled = true;
  onSettingsStoreChanged((key) => {
    for (const fonts of roleFontSets) {
      if (fonts.keys.includes(key)) fonts.clear();
    }
    if (key === TERMINAL_FONT_SELECTION_KEY || key === DISPLAY_LAYOUT_KEY) cachedTerminalConfig = null;
  });
}

/** A TTF size at the UI's scale, or the largest under it whose lines stay within the small font's scaled range. */
export function scaledTtfSize(path: string, size: number): number {
  const maxLineHeight = Math.floor(SMALL_FONT_MAX_LINE_HEIGHT * uiScale());
  let scaled = scaledUi(size);
  while (scaled > size && (TtfFont.load(path, scaled)?.lineHeight ?? Infinity) > maxLineHeight) scaled--;
  return scaled;
}

/** The smallest bundled Terminus at least `size` tall at the UI's scale. */
function scaledTerminus(size: 12 | 16 | 24): BdfFont {
  const scaled = uiScale() > 1 ? TERMINUS_SIZES.find((candidate) => candidate >= size * uiScale()) : undefined;
  return (scaled ? getTerminusFont(scaled, false) : null) ?? getFont(`terminus${size}`);
}

/**
 * The selection's TTF at the UI's scale, grown until lineHeight reaches
 * minLineHeight at that scale (never shrunk below the picked size), or null
 * when the file can't load.
 */
function resolveTtf(selection: UiFontSelection, minLineHeight = 0): TtfFont | null {
  if (selection.kind !== "ttf") return null;
  // The default selection can be resolved before the picker (whose listing
  // preinstalls bundled faces) has ever been opened, so make sure the
  // bundled files exist first. Cheap after the first call per isolate.
  ensurePreinstalledFonts();
  const path = installedFontPath(selection.file);
  const first = scaledTtfSize(path, selection.size);
  for (let size = first; size <= first + MAX_SIZE_GROWTH; size++) {
    const font = TtfFont.load(path, size);
    if (!font) return null;
    if (font.lineHeight >= scaledUi(minLineHeight)) return font;
  }
  return null;
}

function resolveRole(selection: UiFontSelection, role: UiFontRole): UiFont {
  // Enforce the guaranteed small-font range even against a stale or
  // hand-edited selection: an out-of-range selection falls back to bitmap for
  // every role (medium/large derive from small, so their documented ranges
  // follow and the roles never mix faces).
  if (selection.kind === "ttf" && uiFontSizeAllowed(installedFontPath(selection.file), selection.size)) {
    const font =
      role === "small"
        ? resolveTtf(selection)
        : resolveTtf(selection, role === "medium" ? MEDIUM_MIN_LINE_HEIGHT : LARGE_MIN_LINE_HEIGHT);
    if (font) return font;
  }
  return bitmapForRole(selection.kind === "bitmap" ? selection.face : "terminus", role);
}

// Only the small (12px) bitmap font has a TerminusV alternative (it ships no
// larger sizes, so scaled up it is Terminus too); bitmap medium/large stay
// Terminus, as before the picker.
function bitmapForRole(face: BitmapFace, role: UiFontRole): BdfFont {
  if (role === "medium") return scaledTerminus(16);
  if (role === "large") return scaledTerminus(24);
  return face === "terminusv" && uiScale() === 1 ? getFont("terminusv12") : scaledTerminus(12);
}

export function getDefaultSmallFont(): UiFont {
  return uiRoleFonts.get("small");
}
export function getDefaultMediumFont(): UiFont {
  return uiRoleFonts.get("medium");
}
export function getDefaultLargeFont(): UiFont {
  return uiRoleFonts.get("large");
}

/**
 * A per-app UI font that defaults to the Display UI font: a selection stored
 * as JSON under `storageKey`, or nothing to inherit. Its small/medium/large
 * fonts derive from the selection exactly as the UI font's roles do, with
 * the same line-height guarantees, so layouts written against
 * getDefault*Font work unchanged.
 */
export class UiFontOverride {
  private readonly fonts: RoleFonts;

  constructor(readonly storageKey: string) {
    this.fonts = new RoleFonts([storageKey, ...UI_FONT_KEYS], () => this.getSelection() ?? getUiFontSelection());
    roleFontSets.push(this.fonts);
  }

  /** The app's own selection, or null when it inherits the UI font. */
  getSelection(): UiFontSelection | null {
    return parseFontSelection(getStringSetting(this.storageKey, ""));
  }

  setSelection(selection: UiFontSelection | null): void {
    setStringSetting(this.storageKey, selection ? JSON.stringify(selection) : "");
  }

  small(): UiFont {
    return this.fonts.get("small");
  }
  medium(): UiFont {
    return this.fonts.get("medium");
  }
  large(): UiFont {
    return this.fonts.get("large");
  }
}

// --- Terminal font ---

export type TerminalFontConfig = {
  font: UiFont;
  /** Integer cell pitch; TTF glyphs are drawn per-cell at col*cellWidth. */
  cellWidth: number;
  cellHeight: number;
};

const TERMINUS_12_CELL_WIDTH = 6;

let cachedTerminalConfig: TerminalFontConfig | null = null;

/**
 * The terminal's font and cell geometry. Note grid dimensions are baked into
 * each session's handshake, so callers capture this per window at open time;
 * a settings change applies to windows opened afterwards.
 */
export function getTerminalFontConfig(): TerminalFontConfig {
  installInvalidation();
  if (cachedTerminalConfig) return cachedTerminalConfig;
  const selection = getTerminalFontSelection();
  let config: TerminalFontConfig | null = null;
  if (selection.kind === "ttf") {
    const font = resolveTtf(selection);
    // Cell pitch from a digit's advance (all advances are equal in the
    // monospace faces the picker offers), rounded to an integer grid.
    const advance = font?.getGlyph(48)?.advance ?? 0;
    if (font && advance > 0) {
      config = { font, cellWidth: Math.max(1, Math.round(advance)), cellHeight: font.lineHeight };
    }
  }
  if (!config) {
    const font = scaledTerminus(12);
    config = { font, cellWidth: scaledUi(TERMINUS_12_CELL_WIDTH), cellHeight: font.lineHeight };
  }
  cachedTerminalConfig = config;
  return config;
}
