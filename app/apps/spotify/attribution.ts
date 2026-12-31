import type { GrayImage } from "../../graphics/image";
import { drawIcon } from "./tinted-icon";

/**
 * Spotify's mark beside what comes from Spotify, as its branding guidelines
 * ask (https://developer.spotify.com/documentation/design): at least 21px,
 * all white on dark, with half its height kept clear around it, and nothing
 * drawn over it.
 */
export const SPOTIFY_MARK_SIZE = 24;
export const SPOTIFY_MARK_CLEARANCE = SPOTIFY_MARK_SIZE / 2;
const MARK_VALUE = 255;

export function drawSpotifyMark(image: GrayImage, x: number, y: number, size = SPOTIFY_MARK_SIZE): void {
  drawIcon(image, "spotify", size, x, y, MARK_VALUE);
}
