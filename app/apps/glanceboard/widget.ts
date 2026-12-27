import { type GrayImage } from "../../graphics/image";
import { type MenuItem } from "../../ui/menu";
import { type EvenCardId } from "../evenhub/widget/cards";

/** What a widget is told about the card it paints, besides its size (the canvas's). */
export type GlanceCard = {
  /**
   * Distance to keep between the card's edges and the content nearest them:
   * the layout's (layout.ts GlanceLayout.padding), so every card on a board
   * insets its content alike.
   */
  padding: number;
};

/**
 * A Glanceboard widget: a small self-contained view that paints into a slot
 * of the board. Widgets are sized by the layout (the first layout is four
 * 288x144 quadrants) and own their data subscriptions and any hardware they
 * need between start and stop. A board may be kept started while the screen is
 * off, so that it shows at once (see GlanceWidgetDefinition.onlyWhileShowing).
 *
 * Layouts are expected to be swapped out and iterated on; widgets are the
 * stable part, so keep them independent of any particular board geometry
 * beyond the slot size they are handed.
 */
export interface GlanceWidget {
  /**
   * The board started (or this widget was added to a started board):
   * subscribe to data, start timers, enable hardware. `requestRender` asks
   * the board to repaint when something changed.
   */
  start(requestRender: () => void): void;
  /** Undo start. Called once for every start; must be safe to call twice. */
  stop(): void;
  /**
   * Paint the widget into `image`, a fresh 0-filled canvas of the slot's
   * size. Slots differ in size between layouts (288x144 on the G2, 269x109
   * on a RayNeo iO, either at double height), so lay out from the canvas's
   * size and `card`, and leave out what doesn't fit. Deferred draws (text,
   * drawImage) are welcome and keep the cheap texture-cache wire path.
   */
  paint(image: GrayImage, card: GlanceCard): void;
}

export type GlanceWidgetId = "system-card" | "nightscout" | "compass" | "music" | "calendar" | "terminal" | "t3code" | "health";

export type GlanceWidgetDefinition = {
  /** One of the Glanceboard's own widgets, or an installed EvenHub app's card (widgets/even-card-widget.ts). */
  id: GlanceWidgetId | EvenCardId;
  /** Picker label in the Glanceboard app. */
  label: string;
  /**
   * The widget can fill two vertically adjacent slots as one double-height
   * region (chosen for both left or both right quadrants). Its paint then
   * gets the taller canvas; the divider between the slots is not drawn.
   */
  tall?: boolean;
  /**
   * The rows of this widget's submenu in the Glanceboard app's Settings. A
   * widget without settings still gets a row there (disabled) while it is
   * on the board.
   */
  settingsMenuItems?: () => MenuItem[];
  /** For a widget without settingsMenuItems: where its settings are, in place of saying it has none. */
  settingsNote?: string;
  /**
   * Start the widget each time the board shows and stop it when the board
   * hides, rather than keep it running on a board held ready while the screen
   * is off: it uses hardware or runs an app, or begins afresh with every
   * showing. It must paint without having been started.
   */
  onlyWhileShowing?: boolean;
  create: () => GlanceWidget;
};
