import { GrayImage } from "../graphics/image";
import { singlePlane, type Plane } from "../graphics/plane";
import { clamp } from "../util/numeric-util";
import { directionalFallback, GESTURE_DOUBLE_CLICK, GESTURE_LONG_PRESS, gestureHints, type InputEvent } from "./gestures";
import { type Layer, type LayerActions, type LayerContext, LayerStack, noopLayerActions, type PaintBelow } from "./layers";
import { CONTEXT_MENU_DIM, maxCachedImageHeight, MENU_BORDER_VALUE, MenuLayer, type MenuFooter, type MenuItem, type MenuLayout } from "./menu";
import type { WorkerAppReply } from "./shell/worker-window";
import {
  initialSystemMenuIndex,
  SYSTEM_MENU_TITLE,
  systemMenuEntries,
  type SystemMenuAction,
  type SystemMenuEntry,
} from "./system-menu";
import type { Viewport, ViewportSize } from "./viewport";

/**
 * The context menu, opened by tap-then-hold: one box of two columns, the
 * window's own entries on the left and the System entries every window
 * shares (Close window, Focus app switcher, Voice input, ...) on the right.
 * The window draws both, as a layer of its own stack; picking a System
 * entry hands its action to the shell (system-menu.ts). A window with no
 * entries of its own shows the System column alone.
 *
 * Should a window not answer the gesture (a hung app), the shell draws the
 * System entries itself, so such a window can always be closed (shell.ts).
 */

/** Stereo depth of a menu floating over a window's content. */
const WINDOW_MENU_DEPTH = 4;
/** Clear space between a floating menu's box and the window's (or the band's) top and bottom. */
const WINDOW_MENU_MARGIN = 8;
/** A context-menu column's width, where the window has room for it. */
const WINDOW_MENU_COLUMN_WIDTH = 272;
/** The smallest box drawn, even when the entries don't fill it. */
const WINDOW_MENU_MIN_HEIGHT = 150;
/** The rule between the context menu's two columns. */
const COLUMN_DIVIDER_VALUE = 40;
/** How far the rule stops short of the box's top and bottom. */
const COLUMN_DIVIDER_INSET = 8;
/** Keep inactive rows readable without competing with the active column. */
const INACTIVE_ROW_BRIGHTNESS = 0.5;
const COLUMN_HINTS = gestureHints([[GESTURE_LONG_PRESS, "switch column"], [GESTURE_DOUBLE_CLICK, "close"]]);
const SHORT_COLUMN_HINTS = gestureHints([[GESTURE_LONG_PRESS, "switch"], [GESTURE_DOUBLE_CLICK, "close"]]);
const columnFooter: MenuFooter = (font, width) =>
  font.measureText(COLUMN_HINTS) <= width ? COLUMN_HINTS : SHORT_COLUMN_HINTS;

/**
 * A menu floating over a window's content: centered, at the top of the band
 * (so it opens at the same place on screen whatever the window's height).
 */
export const WINDOW_MENU_LAYOUT: MenuLayout = {
  x: "center",
  y: WINDOW_MENU_MARGIN,
  inBand: true,
  width: WINDOW_MENU_COLUMN_WIDTH,
  minHeight: WINDOW_MENU_MIN_HEIGHT,
  dimUnderneath: CONTEXT_MENU_DIM,
  depth: WINDOW_MENU_DEPTH,
};

/** A layer that is the context menu or one of the menus opened from it. */
export function isWindowMenuLayer(layer: Layer): boolean {
  return layer instanceof ContextMenuLayer || layer instanceof WindowMenuLayer;
}

/**
 * A menu a context-menu entry opens (Settings, a picker, ...), and a window's
 * other floating menus (a per-row action menu).
 */
export class WindowMenuLayer extends MenuLayer {
  constructor(title: string | null, items: MenuItem[]) {
    super(title, items, WINDOW_MENU_LAYOUT);
  }

  /**
   * A window submenu (Settings, Spotify, ...) opens in place of the menu it
   * came from, which it would mostly cover anyway: the window content shows
   * beneath it, dimmed once, rather than the parent menu dimming it a second
   * time and costing a plane of its own.
   */
  replacesLayerBelow(below: Layer): boolean {
    return isWindowMenuLayer(below);
  }
}

type ContextMenuColumn = "app" | "system";

/** Where the context menu's box and columns lie in a window's viewport. */
export type ContextMenuGeometry = { x: number; y: number; width: number; height: number; columnWidth: number };

/**
 * The context menu's box in `viewport`, for `columns` columns whose tallest
 * needs `naturalHeight` to show every row. The columns share the box's
 * width equally, each as wide as a floating menu where the window has room.
 * The box grows with its rows up to what the window and one cached image
 * hold (the box, at stereo depth, is one), after which the columns scroll.
 * It sits at the top of the band, or as near to that as keeps it in the
 * window.
 */
export function contextMenuGeometry(viewport: Viewport, columns: number, naturalHeight: number): ContextMenuGeometry {
  const columnWidth = Math.max(1, Math.min(WINDOW_MENU_COLUMN_WIDTH, Math.floor((viewport.width - 2 * WINDOW_MENU_MARGIN) / columns)));
  const width = columnWidth * columns;
  const maxHeight = Math.max(1, Math.min(viewport.height - 2 * WINDOW_MENU_MARGIN, maxCachedImageHeight(width)));
  const height = clamp(naturalHeight, Math.min(WINDOW_MENU_MIN_HEIGHT, maxHeight), maxHeight);
  const lowest = Math.max(WINDOW_MENU_MARGIN, viewport.height - WINDOW_MENU_MARGIN - height);
  return {
    x: ((viewport.width - width) / 2) | 0,
    y: clamp((viewport.bandTop ?? 0) + WINDOW_MENU_MARGIN, WINDOW_MENU_MARGIN, lowest),
    width,
    height,
    columnWidth,
  };
}

/**
 * Only the active column has a selection. Picking the first row, holding
 * (long-press or tap-then-hold) or swiping across on the watch carries it to
 * the same row in the other column. Scrolling reads the columns as one list,
 * top to bottom and left to right. A double-tap closes the menu.
 */
export class ContextMenuLayer implements Layer {
  readonly depth = WINDOW_MENU_DEPTH;
  readonly dimUnderneath = CONTEXT_MENU_DIM;
  /** Watch swipes are spatial here: left and right are the columns. */
  readonly acceptsDirectional = true;
  /** The window's own entries; null when it has none. */
  private readonly app: MenuLayer | null;
  private readonly system: MenuLayer;
  private focus: ContextMenuColumn;

  /**
   * `onSystemAction` is called with the System entry picked, after the menu
   * has closed.
   */
  constructor(
    title: string,
    appItems: MenuItem[],
    entries: readonly SystemMenuEntry[],
    onSystemAction: (action: SystemMenuAction) => void,
  ) {
    // Scrolling off the bottom of a column goes on at the top of the other,
    // and off the top at the other's bottom; a lone column wraps as any menu.
    const exits = appItems.length ? {
      top: () => this.switchColumn("last"),
      bottom: () => this.switchColumn("first"),
    } : undefined;
    const switchItem = (label: string): MenuItem => ({ label, onSelect: () => this.switchColumn() });
    this.app = appItems.length
      ? new MenuLayer(title, [switchItem(`${SYSTEM_MENU_TITLE} -->`), ...appItems], undefined, false, exits)
      : null;
    const systemItems: MenuItem[] = entries.map((entry) => ({
      label: entry.label,
      onSelect: (ctx) => {
        ctx.stack.pop();
        onSystemAction(entry.action);
      },
    }));
    if (this.app) systemItems.unshift(switchItem(`<-- ${title}`));
    this.system = new MenuLayer(
      SYSTEM_MENU_TITLE,
      systemItems,
      this.app ? { ...WINDOW_MENU_LAYOUT, footer: columnFooter } : undefined,
      false,
      exits,
    ).selectItem(this.app ? null : initialSystemMenuIndex(entries));
    this.focus = this.app ? "app" : "system";
  }

  /** Which column has input. */
  get focusedColumn(): ContextMenuColumn {
    return this.focus;
  }

  private column(): MenuLayer {
    return this.focus === "app" && this.app ? this.app : this.system;
  }

  /** MenuLayer clamps a carried index to the last selectable row of a shorter column. */
  private switchColumn(row: "same" | "first" | "last" = "same"): void {
    if (!this.app) return;
    const from = this.column();
    const index = from.selectedIndex ?? 0;
    from.selectItem(null);
    this.focus = this.focus === "app" ? "system" : "app";
    const to = this.column();
    if (row === "first") to.selectFirst();
    else if (row === "last") to.selectLast();
    else to.selectItem(index);
  }

  paint(ctx: LayerContext, paintBelow: PaintBelow): GrayImage {
    const image = paintBelow();
    const columns = this.app ? [this.app, this.system] : [this.system];
    const naturalHeight = Math.max(...columns.map((column) => column.naturalHeight()));
    const { x, y, width, height, columnWidth } = contextMenuGeometry(ctx.stack.getBaseSize(), columns.length, naturalHeight);
    // Fill 1, not 0: 0 is transparent between planes.
    image.fillRoundedRect(x, y, width, height, 1);
    image.drawRoundedRect(x, y, width, height, MENU_BORDER_VALUE);
    const focused = ctx.stack.isFocused();
    columns.forEach((column, index) => {
      const left = x + index * columnWidth;
      if (index > 0) {
        image.drawLine(left, y + COLUMN_DIVIDER_INSET, left, y + height - 1 - COLUMN_DIVIDER_INSET, COLUMN_DIVIDER_VALUE);
      }
      const active = column === this.column();
      column.paintColumn(ctx, image, { x: left, y, width: columnWidth, height },
        focused && active, active ? 1 : INACTIVE_ROW_BRIGHTNESS);
    });
    return image;
  }

  async handleInput(event: InputEvent, ctx: LayerContext): Promise<void> {
    switch (event.type) {
      case "double-click":
        ctx.stack.pop();
        return;
      case "long-press":
      case "short-then-long-press":
        this.switchColumn();
        return;
      case "swipe-right":
        if (this.app && this.focus === "app") {
          this.switchColumn();
          return;
        }
        break;
      case "swipe-left":
        if (this.app && this.focus === "system") {
          this.switchColumn();
          return;
        }
        break;
      default:
        break;
    }
    // A swipe with no column to move to means what it does in any menu:
    // right selects, left goes back.
    const delivered = directionalFallback(event);
    if (delivered.type === "double-click") {
      ctx.stack.pop();
      return;
    }
    await this.column().handleInput(delivered, ctx);
  }
}

export type WindowMenuOptions = {
  windowId: string;
  post: (reply: WorkerAppReply) => void;
  /** Menu title: the window's title, read at open time. */
  title: () => string;
  /**
   * The app's own context-menu entries, built at open time so they reflect
   * current state. Empty means the window has none right now: the context
   * menu then shows the System column alone.
   */
  items: () => MenuItem[];
  /** Whether the shell can close the window (the System column's Close window). Default: true, as every worker window is. */
  closeable?: boolean;
  /**
   * True while the app gives long-press a meaning of its own (a game move).
   * The shell then forwards long-presses to the window instead of doing
   * what Settings > Gestures gives them. Default: never.
   */
  claimsLongPress?: () => boolean;
  /** Paint the window content the menu draws over (a fresh, mutable image). */
  paintBase: () => GrayImage;
  /** The window's viewport, as its open-window and resize-window messages gave it. */
  size: ViewportSize | Viewport;
  isFocused: () => boolean;
};

/**
 * Menu host for worker apps, which paint pixels directly rather than through
 * a persistent LayerStack. Wraps a short-lived stack so MenuLayer (and the
 * ctx.stack.pop() convention in item callbacks) works unchanged.
 *
 * Usage: answer tap-then-hold with open(); route input to handleInput while
 * isOpen(), as it arrives (the menu gives watch swipes their meaning
 * itself); paint every frame through paint(), which returns the window
 * content with the menu drawn over it. The host keeps the shell told
 * whether a menu is open and whether the window claims long-press.
 *
 * Text-setting rows (textSettingMenuItem) work here too: the phone editor
 * opens through the shell, and the app repaints the edit page as the setting
 * changes. Call close() when the window closes so an open edit is ended.
 */
export class WindowMenu {
  private stack: LayerStack | null = null;
  private reported: { menuOpen: boolean; claimsLongPress: boolean } | null = null;
  /** A text-setting row opened the phone editor and nothing has closed it yet. */
  private textEditOpen = false;

  constructor(private readonly options: WindowMenuOptions) {}

  resize(size: ViewportSize | Viewport): void {
    this.options.size = size;
    this.stack?.setBaseSize(size);
  }

  isOpen(): boolean {
    return this.stack !== null;
  }

  /**
   * Open the context menu: the window's entries beside the System column.
   * With `items` it opens that list alone instead, for an app that reuses
   * this host for another of its menus (a per-row action menu, under
   * `title`), and `selectedIndex` starts a picker on its current value; an
   * empty list opens nothing.
   */
  open(items?: MenuItem[], title: string = this.options.title(), selectedIndex?: number): void {
    if (this.stack) return;
    if (items && !items.length) return;
    const base: Layer = {
      paint: () => this.options.paintBase(),
      handleInput: () => {},
    };
    const stack = new LayerStack(base, this.layerActions(), this.options.size, this.options.isFocused);
    if (items) {
      const layer = new WindowMenuLayer(title, items);
      if (selectedIndex !== undefined) layer.selectItem(selectedIndex);
      stack.push(layer);
    } else {
      const { windowId, post } = this.options;
      stack.push(new ContextMenuLayer(
        title,
        this.options.items(),
        systemMenuEntries({ closeable: this.options.closeable ?? true }),
        (action) => post({ type: "system-menu-action", windowId, action }),
      ));
    }
    this.stack = stack;
    // Right away, not at the next paint: this is how the shell learns the
    // window answered the gesture (see WorkerAppReply set-window-gestures).
    this.syncGestures();
  }

  /** Close the menu outright (the window is closing), ending any phone edit. */
  close(): void {
    this.stack?.clearToBase();
    this.stack = null;
    this.endTextEdit();
    this.syncGestures();
  }

  /**
   * No-ops apart from the phone text editor, which the shell owns: a worker
   * can only ask for it by setting id.
   */
  private layerActions(): LayerActions {
    return {
      ...noopLayerActions,
      startTextSettingEdit: (setting) => {
        this.textEditOpen = true;
        this.options.post({ type: "start-text-setting-edit", settingId: setting.id });
      },
      endTextSettingEdit: () => this.endTextEdit(),
    };
  }

  private endTextEdit(): void {
    if (!this.textEditOpen) return;
    this.textEditOpen = false;
    this.options.post({ type: "end-text-setting-edit" });
  }

  /**
   * Paint the window content with the menu over it. `content` paints the
   * closed-state content (default: paintBase alone), for windows whose
   * ordinary frame has more planes than the menu needs beneath it.
   */
  paint(content?: () => Plane[]): Plane[] {
    this.syncGestures();
    if (this.stack) return this.stack.paint();
    return content ? content() : singlePlane(this.options.paintBase());
  }

  /** Tell the shell when a menu opens or closes here, or the window's claim on long-press changes. */
  private syncGestures(): void {
    const menuOpen = this.isOpen();
    const claimsLongPress = this.options.claimsLongPress?.() ?? false;
    if (this.reported?.menuOpen === menuOpen && this.reported.claimsLongPress === claimsLongPress) return;
    this.reported = { menuOpen, claimsLongPress };
    this.options.post({
      type: "set-window-gestures",
      windowId: this.options.windowId,
      menuOpen,
      claimsLongPress,
    });
  }

  /** Route an input event to the menu; the menu closes by popping itself. */
  async handleInput(event: InputEvent): Promise<void> {
    const stack = this.stack;
    if (!stack) return;
    // The shell drew the System entries over this window itself (it took the
    // window not to be answering): close ours so the two never stack.
    if (event.type === "system-menu-opened") {
      this.close();
      return;
    }
    await stack.handleInput(event);
    if (stack.isAtBase()) {
      this.stack = null;
      this.syncGestures();
    }
  }
}
