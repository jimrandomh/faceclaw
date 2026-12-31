import { type IconName } from "../../graphics/icons";
import { GrayImage } from "../../graphics/image";
import { truncateText, wrapText } from "../../graphics/textwrap";
import { getDefaultSmallFont } from "../../graphics/ui-fonts";
import type { SpotifyItem } from "../../native/spotify-web-api";
import { GESTURE_CLICK, type InputEvent } from "../../ui/gestures";
import { type Layer, type LayerContext } from "../../ui/layers";
import { drawSubmenuIndicator } from "../../ui/menu";
import { Menu, type MenuDrawArgs } from "../../ui/menu-core";
import { centeredTextY, lineStep, listRowHeight } from "../../ui/metrics";
import { drawSpotifyMark, SPOTIFY_MARK_CLEARANCE, SPOTIFY_MARK_SIZE } from "./attribution";
import { drawIcon } from "./tinted-icon";

const TITLE_VALUE = 230;
const NOTICE_VALUE = 200;
const MESSAGE_VALUE = 180;
const HINT_VALUE = 110;
const ROW_VALUE = { title: 210, subtitle: 120 };
const SELECTED_ROW_VALUE = { title: 255, subtitle: 170 };
/** Horizontal inset of row text from its selection box; the title lines up with it. */
const ROW_INSET = 8;
const ROW_ICON_SIZE = 16;
const ROW_ICON_GAP = 8;
const SUBTITLE_GAP = 12;
/** Less room than this after a row's title and the subtitle is left off. */
const SUBTITLE_MIN_WIDTH = 48;
/** A title gives way to its subtitle down to this share of the row. */
const TITLE_MIN_SHARE = 0.6;
/** Kept clear at a row's right end for the submenu triangle or the state icon. */
const ROW_END_WIDTH = 24;
const HEADER_GAP = 6;
const MESSAGE_GAP = 8;
/** Width of the bar Menu.drawScrollbar draws, and the room kept for it right of the rows. */
const SCROLLBAR_WIDTH = 3;
const SCROLLBAR_GUTTER = 6;

export type SpotifyRow = {
  /** Keeps the selection on the same row when the list reloads. */
  key: string;
  title: string;
  subtitle?: string;
  icon?: IconName;
  /** Opens another list (a double-click comes back) rather than doing something. */
  opens?: boolean;
  /** Marks the row that is on now: the song playing, the device in use. */
  active?: boolean;
  /** The song or episode the row stands for, for its menu. */
  item?: SpotifyItem;
  onSelect: (ctx: LayerContext) => void;
};

export type SpotifyListSource = {
  readonly title: string;
  /** Shown when there are no rows. */
  readonly empty: string;
  /** The rows now; null while the first ones load. */
  rows(): SpotifyRow[] | null;
  /** Why there are no rows, or "". */
  error(): string;
  /** Bring the rows up to date, calling `changed` when they are. */
  load(changed: () => void): void;
};

/** A scrolling page of the Spotify app: scroll to a row, click it, double-click to go back. */
export class SpotifyListLayer implements Layer {
  private readonly menu: Menu<SpotifyRow>;
  private loadStarted = false;

  constructor(
    private readonly source: SpotifyListSource,
    /** A short-lived message ("Added to queue"), shown beside the title. */
    private readonly notice: () => string,
    readonly onRemoved?: () => void,
  ) {
    this.menu = new Menu<SpotifyRow>({
      wrap: false,
      rowGap: 1,
      highlight: { radius: 6 },
      getHeight: () => listRowHeight(getDefaultSmallFont()),
      draw: (args) => this.drawRow(args),
    });
  }

  get selectedRow(): SpotifyRow | null {
    return this.menu.selectedItem;
  }

  paint(ctx: LayerContext): GrayImage {
    if (!this.loadStarted) {
      this.loadStarted = true;
      this.source.load(() => ctx.actions.requestRender());
    }
    const font = getDefaultSmallFont();
    const { width, height, padding } = ctx.stack.getBaseSize();
    const image = new GrayImage(width, height, 0);
    const textX = padding.left + ROW_INSET;
    const textWidth = width - padding.left - padding.right - 2 * ROW_INSET;
    // Spotify's mark heads every page of what comes from it.
    drawSpotifyMark(image, textX, padding.top);
    const headerX = textX + SPOTIFY_MARK_SIZE + SPOTIFY_MARK_CLEARANCE;
    const headerWidth = textX + textWidth - headerX;
    const headerHeight = Math.max(SPOTIFY_MARK_SIZE, font.lineHeight);
    const headerY = centeredTextY(font, padding.top, headerHeight);
    const notice = truncateText(font, this.notice(), headerWidth);
    const noticeWidth = notice ? font.measureText(notice) : 0;
    const titleWidth = headerWidth - (noticeWidth ? noticeWidth + SUBTITLE_GAP : 0);
    if (titleWidth > SUBTITLE_MIN_WIDTH) {
      image.drawText(font, headerX, headerY, truncateText(font, this.source.title, titleWidth), TITLE_VALUE);
    }
    if (notice) image.drawText(font, textX + textWidth - noticeWidth, headerY, notice, NOTICE_VALUE);

    const listTop = padding.top + headerHeight + HEADER_GAP;
    const rows = this.syncRows();
    if (!rows?.length) {
      const error = this.source.error();
      const message = error || (rows ? this.source.empty : "Loading...");
      let y = listTop + MESSAGE_GAP;
      for (const line of wrapText(font, message, textWidth)) {
        image.drawText(font, textX, y, line, MESSAGE_VALUE);
        y += lineStep(font);
      }
      if (error || rows) image.drawText(font, textX, height - padding.bottom - font.lineHeight, `${GESTURE_CLICK} try again`, HINT_VALUE);
      return image;
    }
    if (listTop < height) {
      this.menu.paint(image, {
        x: padding.left,
        y: listTop,
        width: width - padding.left - padding.right - SCROLLBAR_GUTTER,
        height: height - listTop,
        padBottom: padding.bottom,
      }, ctx.stack.isFocused());
      const trackHeight = height - padding.bottom - listTop;
      if (trackHeight > 0) this.menu.drawScrollbar(image, width - padding.right - SCROLLBAR_WIDTH, listTop, trackHeight);
    }
    return image;
  }

  async handleInput(event: InputEvent, ctx: LayerContext): Promise<void> {
    if (event.type === "double-click") {
      ctx.stack.pop();
      return;
    }
    const rows = this.syncRows();
    if (rows?.length) {
      if (event.type === "click") this.menu.selectedItem?.onSelect(ctx);
      else await this.menu.handleInput(event);
    } else if (event.type === "click" && (rows || this.source.error())) {
      this.source.load(() => ctx.actions.requestRender());
    }
  }

  /** Give the menu the source's rows, keeping the selected row selected wherever it has moved to. */
  private syncRows(): SpotifyRow[] | null {
    const rows = this.source.rows();
    const { selectedItem: selected, selectedIndex: current } = this.menu;
    // A list may have the same song twice: the row it is on comes first.
    const stays = selected && current !== null && rows?.[current]?.key === selected.key;
    const index = stays ? current : selected && rows ? rows.findIndex((row) => row.key === selected.key) : -1;
    this.menu.setItems(rows ?? [], index >= 0 ? index : undefined);
    return rows;
  }

  private drawRow({ image, item: row, x, y, width, height, selected }: MenuDrawArgs<SpotifyRow>): void {
    const font = getDefaultSmallFont();
    const value = selected ? SELECTED_ROW_VALUE : ROW_VALUE;
    const textY = centeredTextY(font, y, height);
    const iconSize = ROW_ICON_SIZE;
    const iconY = y + Math.round((height - iconSize) / 2);
    let textX = x + ROW_INSET;
    if (row.icon) {
      drawIcon(image, row.icon, iconSize, textX, iconY, value.title);
      textX += iconSize + ROW_ICON_GAP;
    }
    const textWidth = x + width - ROW_END_WIDTH - textX;
    const subtitleWidth = row.subtitle ? font.measureText(row.subtitle) + SUBTITLE_GAP : 0;
    const titleWidth = Math.max(Math.round(textWidth * TITLE_MIN_SHARE), textWidth - subtitleWidth);
    const title = truncateText(font, row.title || "(untitled)", titleWidth);
    image.drawText(font, textX, textY, title, value.title);
    const subtitleX = textX + font.measureText(title) + SUBTITLE_GAP;
    const subtitleRoom = textX + textWidth - subtitleX;
    if (row.subtitle && subtitleRoom >= SUBTITLE_MIN_WIDTH) {
      image.drawText(font, subtitleX, textY, truncateText(font, row.subtitle, subtitleRoom), value.subtitle);
    }
    if (row.active) {
      drawIcon(image, "volume", iconSize, x + width - ROW_INSET - iconSize, iconY, value.title);
    } else if (row.opens) {
      drawSubmenuIndicator(image, font, x, y, width, height, value.subtitle);
    }
  }
}
