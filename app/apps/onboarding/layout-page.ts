import type { GrayImage, UiFont } from "../../graphics/image";
import { appSwitcherPositionSetting, glassesTypeSetting, type AppSwitcherPosition } from "../../ui/dashboard-settings";
import type { InputEvent } from "../../ui/gestures";
import { Menu, MENU_HIGHLIGHT_FILL, MENU_HIGHLIGHT_STROKE, type MenuDrawArgs } from "../../ui/menu-core";
import { LIST_ROW_TEXT_INSET, listRowHeight } from "../../ui/metrics";
import { screenWidth } from "../../ui/shell/geometry";
import type { Edges } from "../../ui/viewport";
import { AREA_OUTLINE, Diagram, diagramBandHeight, drawLayout, layoutAreaHeight } from "./layout-diagram";
import { onboardingFont } from "./onboarding-fonts";
import { centredX, drawPageHeading, PAGE_TEXT_INSET, type OnboardingNav, type OnboardingPage, type PagePlace } from "./onboarding-page";

const CONTENT_GAP = 10;
/** Diagram width as a fraction of the display's: the most a grid's diagram is drawn at. */
const DIAGRAM_SCALE = 0.4;
/**
 * The least a grid's diagrams may be drawn at. Where four of them only fit
 * smaller (a RayNeo iO's 220 rows leave each a few pixels), the page lists
 * the layouts instead, beside one diagram of the selected one.
 */
const MIN_GRID_DIAGRAM_SCALE = DIAGRAM_SCALE / 2;
/** The most the one diagram beside a list is drawn at: the display's own size. */
const LIST_DIAGRAM_SCALE = 1;
/** Padding inside a cell's selection box, round the diagram and its caption. */
const CELL_PADDING = 8;
const CAPTION_GAP = 4;
const COLUMN_GAP = 16;
const ROW_GAP = 6;
const EXPLANATIONS: Record<PagePlace, string> = {
  onboarding: "Swipe to choose where the app switcher goes, then tap to continue.",
  settings: "Swipe to choose where the app switcher goes, then tap to save.",
};
const DEPTH_SUBTITLE = "Customizable Depth";
/** Grid order, in rows of two: the layouts with depth on top. */
const LAYOUT_ORDER: readonly AppSwitcherPosition[] = ["bottom", "popup", "left", "right"];
/**
 * Selected on the first visit, and marked: Bottom on the G2, whose 480 rows
 * leave room for the row; a side strip on the RayNeo iO, whose 220 can't.
 */
export function recommendedLayout(): AppSwitcherPosition {
  return glassesTypeSetting.get() === "rayneo-io" ? "left" : "bottom";
}

/** Whether a layout leaves the side margins the display's stereo depth shifts into (geometry.ts uiDepth). */
export function layoutHasDepth(position: AppSwitcherPosition): boolean {
  return position === "bottom" || position === "popup";
}

/**
 * The app switcher position, as a 2×2 grid of captioned diagrams of each
 * layout, Bottom and Popup on top, the recommended one selected at first;
 * swipes move through them in reading order, a tap saves the selected one.
 * The page is immersive, so the diagrams get 40% of the display's width
 * each. The grid is centred in the window, its cells' selection boxes
 * keeping inside the padding of the window's edges. On a screen too short
 * for two rows of legible diagrams, the layouts are a list in the same
 * order, with the selected one's diagram beside it. Choosing a layout
 * reflows open windows (the dashboard controller watches the setting).
 */
export class LayoutPage implements OnboardingPage {
  readonly immersive = true;
  /**
   * The layouts and which is selected (kept across visits, so going back
   * returns to the last choice); painted as the list on a short screen.
   */
  private readonly menu = new Menu<AppSwitcherPosition>({
    items: LAYOUT_ORDER,
    selectedIndex: LAYOUT_ORDER.indexOf(recommendedLayout()),
    wrap: false,
    rowGap: 2,
    highlight: { radius: 8 },
    getHeight: () => listRowHeight(onboardingFont("body")),
    draw: (args) => this.drawRow(args),
  });

  constructor(private readonly place: PagePlace = "onboarding") {}

  selectCurrent(): void {
    this.menu.select(LAYOUT_ORDER.indexOf(appSwitcherPositionSetting.get()));
  }

  private get selected(): number {
    return this.menu.selectedIndex ?? 0;
  }

  paint(image: GrayImage, focused: boolean, padding: Edges<number>): void {
    const top = drawPageHeading(
      image,
      padding,
      "Layout",
      EXPLANATIONS[this.place],
    ) + CONTENT_GAP;
    const title = onboardingFont("body");
    const subtitle = onboardingFont("detail");
    const captionHeight = CAPTION_GAP + title.lineHeight + subtitle.lineHeight;
    const available = image.height - top - padding.bottom;
    const availableWidth = image.width - padding.left - padding.right;
    // The most a diagram can take for two rows and two columns of cells to
    // fit, in whole pixels, so rounding its size can't push the grid past
    // the window's padding.
    const maxDiagramHeight = Math.floor((available - ROW_GAP) / 2 - 2 * CELL_PADDING - captionHeight);
    const maxDiagramWidth = Math.floor((availableWidth - COLUMN_GAP) / 2 - 2 * CELL_PADDING);
    // Short of DIAGRAM_SCALE only where two rows of cells wouldn't fit.
    const scale = Math.max(0, Math.min(DIAGRAM_SCALE, maxDiagramHeight / layoutAreaHeight(), maxDiagramWidth / screenWidth()));
    if (scale < MIN_GRID_DIAGRAM_SCALE) {
      this.paintList(image, focused, padding, top);
      return;
    }
    const diagramWidth = Math.round(screenWidth() * scale);
    const diagramHeight = Math.round(layoutAreaHeight() * scale);
    const cellWidth = diagramWidth + 2 * CELL_PADDING;
    const cellHeight = diagramHeight + 2 * CELL_PADDING + captionHeight;
    const left = centredX(image, padding, 2 * cellWidth + COLUMN_GAP);
    const gridTop = top + Math.max(0, Math.round((available - 2 * cellHeight - ROW_GAP) / 2));
    LAYOUT_ORDER.forEach((position, index) => {
      const x = left + (index % 2) * (cellWidth + COLUMN_GAP);
      const y = gridTop + Math.floor(index / 2) * (cellHeight + ROW_GAP);
      const selected = index === this.selected;
      if (selected) {
        if (focused) image.fillRoundedRect(x, y, cellWidth, cellHeight, MENU_HIGHLIGHT_FILL, 8);
        image.drawRoundedRect(x, y, cellWidth, cellHeight, MENU_HIGHLIGHT_STROKE, 8);
      }
      drawLayoutDiagram(new Diagram(image, x + CELL_PADDING, y + CELL_PADDING, scale), position);
      const centre = (text: string, font: UiFont, textY: number, value: number) =>
        image.drawText(font, x + Math.round((cellWidth - font.measureText(text)) / 2), textY, text, value);
      const captionTop = y + CELL_PADDING + diagramHeight + CAPTION_GAP;
      centre(layoutCaption(position), title, captionTop, selected ? 255 : 190);
      if (layoutHasDepth(position)) {
        centre(DEPTH_SUBTITLE, subtitle, captionTop + title.lineHeight, selected ? 210 : 150);
      }
    });
  }

  /**
   * The short-screen arrangement: the layouts as a list down the left, and
   * the selected one's diagram in what is left of the window, as large as
   * fits there, with the depth note under it for a layout that has depth
   * (whose line is kept free under every diagram, so they are all one size).
   */
  private paintList(image: GrayImage, focused: boolean, padding: Edges<number>, top: number): void {
    const body = onboardingFont("body");
    const detail = onboardingFont("detail");
    // TTF widths are fractional; the menu's row images need whole pixels.
    const columnWidth = Math.ceil(2 * PAGE_TEXT_INSET + Math.max(...LAYOUT_ORDER.map((position) => body.measureText(layoutCaption(position)))));
    // The list scrolls, so it runs to the window's bottom edge, with that
    // edge's padding after its last row.
    this.menu.paint(image, { x: padding.left, y: top, width: columnWidth, height: Math.max(0, image.height - top), padBottom: padding.bottom }, focused);
    const position = LAYOUT_ORDER[this.selected]!;
    const left = padding.left + columnWidth + COLUMN_GAP;
    const availableWidth = image.width - padding.right - left;
    const availableHeight = image.height - padding.bottom - top - CAPTION_GAP - detail.lineHeight;
    const scale = Math.max(0, Math.min(LIST_DIAGRAM_SCALE, availableWidth / screenWidth(), availableHeight / layoutAreaHeight()));
    const diagramWidth = Math.floor(screenWidth() * scale);
    const diagramHeight = Math.floor(layoutAreaHeight() * scale);
    if (diagramWidth <= 0 || diagramHeight <= 0) return;
    const x = left + Math.floor((availableWidth - diagramWidth) / 2);
    drawLayoutDiagram(new Diagram(image, x, top, scale), position);
    if (layoutHasDepth(position)) {
      image.drawText(detail, x + Math.round((diagramWidth - detail.measureText(DEPTH_SUBTITLE)) / 2), top + diagramHeight + CAPTION_GAP, DEPTH_SUBTITLE, 170);
    }
  }

  private drawRow({ image, item: position, x, y, selected }: MenuDrawArgs<AppSwitcherPosition>): void {
    image.drawText(onboardingFont("body"), x + PAGE_TEXT_INSET, y + LIST_ROW_TEXT_INSET, layoutCaption(position), selected ? 255 : 190);
  }

  handleInput(event: InputEvent, nav: OnboardingNav): void {
    switch (event.type) {
      case "scroll-up":
      case "scroll-down":
        // Reading order in the grid is the list's order.
        void this.menu.handleInput(event);
        return;
      case "click":
        appSwitcherPositionSetting.set(LAYOUT_ORDER[this.selected]!);
        nav.next();
        return;
      default:
        return;
    }
  }
}

/** A layout's name, marked where it is the recommended one. */
function layoutCaption(position: AppSwitcherPosition): string {
  const name = appSwitcherPositionSetting.displayValue(position);
  return position === recommendedLayout() ? `${name} (Recommended)` : name;
}

/**
 * A layout's diagram: the min-height band, with the popup switcher open.
 * Only a bottom switcher row takes rows under the band; without one, the
 * band sits centred in their place, as the band and row share the screen's
 * slack (none on a screen as short as the RayNeo iO's: the band fills it).
 */
function drawLayoutDiagram(d: Diagram, position: AppSwitcherPosition): void {
  d.outline(0, 0, screenWidth(), layoutAreaHeight(), AREA_OUTLINE, 12);
  const height = diagramBandHeight(position);
  const top = position === "bottom" ? 0 : (layoutAreaHeight() - height) / 2;
  drawLayout(d, position, { top, height, fullWidth: false }, true);
}
