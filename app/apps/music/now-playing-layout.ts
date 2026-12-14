/**
 * Layout of the now-playing page's header: the album art beside a column of
 * metadata lines over the progress bar, with the actions and the playlist
 * under it. Pure arithmetic, apart from the shell's window heights.
 */
import { MIN_WINDOW_HEIGHT, TOP_BAR_HEIGHT } from "../../ui/shell/geometry";

export type NowPlayingHeader = {
  /** Side of the (square) album art. */
  artSize: number;
  /** The progress bar, and the lists under the header, down from the art's top. */
  progressBarOffsetY: number;
  listOffsetY: number;
};

const FULL_HEADER: NowPlayingHeader = { artSize: 112, progressBarOffsetY: 116, listOffsetY: 128 };

/**
 * What the header gives up in a short window: a row of metadata (at a
 * RayNeo iO's default font), and as much of the art's height, so the two
 * still end together. The lists under them get the row.
 */
const COMPACT_HEADER_ROW = 16;
const COMPACT_HEADER: NowPlayingHeader = {
  artSize: FULL_HEADER.artSize - COMPACT_HEADER_ROW,
  progressBarOffsetY: FULL_HEADER.progressBarOffsetY - COMPACT_HEADER_ROW,
  listOffsetY: FULL_HEADER.listOffsetY - COMPACT_HEADER_ROW,
};

/**
 * The least window height that gets the full header: a G2 window's content
 * in its band. Every window on a RayNeo iO is shorter, where the full
 * header would leave the actions and playlist two rows.
 */
const FULL_HEADER_MIN_HEIGHT = MIN_WINDOW_HEIGHT - TOP_BAR_HEIGHT;

/** The header for a window `viewportHeight` rows tall. */
export function nowPlayingHeader(viewportHeight: number): NowPlayingHeader {
  return viewportHeight < FULL_HEADER_MIN_HEIGHT ? COMPACT_HEADER : FULL_HEADER;
}

/** Rows between the title and the metadata lines under it, beyond a line step. */
export const TITLE_GAP = 4;

/**
 * How many lines of metadata, a step apart from `firstLineTop`, fit above
 * the progress bar's time labels at `timeLabelsTop` (at least the title).
 */
export function metadataLineBudget(lineHeight: number, lineStep: number, firstLineTop: number, timeLabelsTop: number): number {
  return Math.max(1, Math.floor((timeLabelsTop - firstLineTop - TITLE_GAP - lineHeight) / lineStep) + 1);
}

export type MetadataLines = {
  /** Lines the title may wrap to. */
  titleLines: 1 | 2;
  /** Whether the album and the player's name have a line; the artist always follows the title. */
  album: boolean;
  player: boolean;
};

/**
 * Which lines a budget holds. The full layout is five (the title's two,
 * artist, album, player app); with fewer, the title is one truncated line
 * and the rest shift up, the last of them left out while it has no line.
 */
export function metadataLines(budget: number): MetadataLines {
  const titleLines = budget >= 5 ? 2 : 1;
  return { titleLines, album: budget >= titleLines + 2, player: budget >= titleLines + 3 };
}
