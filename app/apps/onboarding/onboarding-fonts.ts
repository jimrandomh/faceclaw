/**
 * The onboarding's own fonts: bundled Roboto at fixed sizes, deliberately
 * not the user's UI font, so the pages are readable before (and while) the
 * text size is being chosen. Bitmap Terminus stands in where TTF rendering
 * is unavailable.
 */
import { getFont, getTerminusFont } from "../../graphics/bdffont";
import type { UiFont } from "../../graphics/image";
import { ensurePreinstalledFonts, installedFontPath } from "../../graphics/installed-fonts";
import { isRayNeoIoConfigured } from "../../graphics/screen-size";
import { TtfFont } from "../../graphics/ttf-font";

export type OnboardingFontRole = "hero" | "title" | "body" | "detail";

const FACE = "Roboto-Regular.ttf";

/**
 * Each role's size, and its size on a RayNeo iO: three quarters of it, as
 * the iO's default UI font is of the G2's (graphics/ui-fonts.ts
 * defaultUiFontSize), which `detail` matches on both. At the G2's sizes a
 * page's heading alone takes a third of the iO's 220 rows.
 */
const ROLE_FONTS: Record<OnboardingFontRole, { size: number; rayNeoIoSize: number; fallback: () => UiFont }> = {
  /** The welcome page's "Faceclaw". */
  hero: { size: 44, rayNeoIoSize: 33, fallback: () => getFont("terminus32") },
  /** Page titles. */
  title: { size: 26, rayNeoIoSize: 20, fallback: () => getFont("terminus24") },
  /** Prompts and choices. */
  body: { size: 20, rayNeoIoSize: 15, fallback: () => getTerminusFont(20, false) ?? getFont("terminus16") },
  /** Explanations under titles and beside choices. */
  detail: { size: 16, rayNeoIoSize: 12, fallback: () => getFont("terminus16") },
};

let fontsEnsured = false;

export function onboardingFont(role: OnboardingFontRole): UiFont {
  if (!fontsEnsured) {
    fontsEnsured = true;
    try {
      ensurePreinstalledFonts(); // onboarding may be the first thing to draw TTF text
    } catch (error) {
      console.warn(`onboarding font preinstall failed: ${error}`);
    }
  }
  const spec = ROLE_FONTS[role];
  return TtfFont.load(installedFontPath(FACE), isRayNeoIoConfigured() ? spec.rayNeoIoSize : spec.size) ?? spec.fallback();
}
