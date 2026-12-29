import { getDefaultSmallFont } from "../../graphics/ui-fonts";
import { type GrayImage } from "../../graphics/image";
import { truncateText } from "../../graphics/textwrap";
import { type InputEvent } from "../../ui/gestures";
import { type Layer, type LayerContext, type PaintBelow } from "../../ui/layers";
import {
  drawRightValueMenuItem,
  drawSubmenuIndicator,
  drawToggleMenuItem,
  MenuLayer,
  openModalMenu,
  type MenuItem,
} from "../../ui/menu";
import { LIST_ROW_TEXT_INSET } from "../../ui/metrics";
import { onAnySettingChanged } from "../../ui/dashboard-settings";
import { openHomeSettings } from "./ha-settings";
import {
  createInProcessWindow,
  YieldAtRootLayer,
  type InProcessAppOptions,
  type InProcessWindow,
} from "../../ui/shell/in-process-window";
import { shell } from "../../ui/shell/shell";
import { homeAssistant } from "./ha-client";
import {
  countOn,
  errorText,
  groupDevices,
  isOn,
  rowKind,
  stateLabel,
  tapAction,
  type HaDevice,
  type HaError,
  type HaGroups,
  type HaTapAction,
} from "./ha-model";

export const HOME_WINDOW_ID = "home-assistant";
export const HOME_SURFACE_ID = "window:home-assistant";

const ROOT_TITLE = "Home";
const SCENES_TITLE = "Scenes";
const OTHER_TITLE = "Other";

/** How often the lists refresh while the window is in front and the display is on. */
const POLL_INTERVAL_MS = 10_000;
/** A second refresh after an action, for devices that report their new state late. */
const REFRESH_AFTER_ACTION_MS = 1_500;

const PAGE_LAYOUT = { page: true } as const;
/** The confirm menu opens on Cancel. */
const CONFIRM_CANCEL_INDEX = 1;
/** The widest a device's name may be in the confirm menu's title. */
const CONFIRM_TITLE_MAX_PX = 240;

/** Row text brightness, as the other menus use it. */
const TEXT_VALUE = 200;
const TEXT_SELECTED_VALUE = 255;
const TEXT_DIM_VALUE = 110;
/** Room a row keeps free for its switch, its submenu triangle, and a gap before its value. */
const TOGGLE_RESERVE_PX = 48;
const ARROW_RESERVE_PX = 20;
const VALUE_GAP_PX = 12;
const LABEL_GAP_PX = 8;
const MIN_LABEL_WIDTH_PX = 40;

type Rows = { items: MenuItem[]; keys: string[] };

/**
 * One page of the Home app: the rooms (when `pick` is null) or one group's
 * devices. It rebuilds its rows whenever the shared snapshot changes, keeping
 * the highlight on the same row.
 */
class HomeListLayer implements Layer {
  private menu: MenuLayer | null = null;
  private keys: string[] = [];
  private builtVersion = -1;

  constructor(
    private readonly title: string,
    private readonly pick: ((groups: HaGroups) => HaDevice[]) | null,
  ) {}

  private current(): MenuLayer {
    const { version } = homeAssistant.snapshot();
    if (!this.menu || version !== this.builtVersion) {
      const { items, keys } = this.pick ? this.deviceRows(this.pick) : this.roomRows();
      const selectedKey = this.menu?.selectedIndex != null ? this.keys[this.menu.selectedIndex] : undefined;
      const index = keys.indexOf(selectedKey);
      this.keys = keys;
      this.builtVersion = version;
      if (!this.menu) this.menu = new MenuLayer(this.title, items, PAGE_LAYOUT);
      else this.menu.setItems(items, index >= 0 ? index : undefined);
    }
    return this.menu;
  }

  private roomRows(): Rows {
    const snapshot = homeAssistant.snapshot();
    if (!snapshot.loaded) return statusRows("Loading...");
    if (snapshot.error === "not-configured") {
      return rows([{ label: "Set up Home Assistant", onSelect: (ctx) => openHomeSettings(ctx) }], ["setup"]);
    }
    const groups = groupDevices(snapshot.devices);
    const result: Rows = { items: [], keys: [] };
    const add = (title: string, on: number, pick: (groups: HaGroups) => HaDevice[]) => {
      result.items.push(groupRow(title, on, pick));
      result.keys.push(`group:${title}`);
    };
    for (const room of groups.rooms) {
      add(room.name, countOn(room.devices), (all) => all.rooms.find((candidate) => candidate.name === room.name)?.devices ?? []);
    }
    if (groups.scenes.length > 0) add(SCENES_TITLE, 0, (all) => all.scenes);
    if (groups.other.length > 0) add(OTHER_TITLE, countOn(groups.other), (all) => all.other);
    if (result.items.length === 0 && !snapshot.error) return statusRows("No devices");
    return withErrorRow(result, snapshot.error);
  }

  private deviceRows(pick: (groups: HaGroups) => HaDevice[]): Rows {
    const snapshot = homeAssistant.snapshot();
    const devices = pick(groupDevices(snapshot.devices));
    const key = homeAssistant.configKey();
    if (devices.length === 0 && !snapshot.error) return statusRows("No devices");
    return withErrorRow({ items: devices.map((device) => deviceRow(device, key)), keys: devices.map((device) => device.id) }, snapshot.error);
  }

  paint(ctx: LayerContext, paintBelow: PaintBelow): GrayImage {
    return this.current().paint(ctx, paintBelow);
  }

  async handleInput(event: InputEvent, ctx: LayerContext): Promise<void> {
    await this.current().handleInput(event, ctx);
  }
}

function rows(items: MenuItem[], keys: string[]): Rows {
  return { items, keys };
}

/** One dimmed row of text with nothing to do. */
function statusRows(text: string): Rows {
  return rows([{ label: text, disabled: true, onSelect: () => {} }], ["status"]);
}

/** Add the last failure as a final row; tapping it opens the settings, where the cause usually is. */
function withErrorRow(result: Rows, error: HaError | null): Rows {
  if (!error) return result;
  return rows(
    [...result.items, { label: errorText(error), onSelect: (ctx) => openHomeSettings(ctx) }],
    [...result.keys, "error"],
  );
}

/** A row that opens a room's (or the scenes') page, with how many of its devices are on. */
function groupRow(title: string, on: number, pick: (groups: HaGroups) => HaDevice[]): MenuItem {
  return {
    label: title,
    onSelect: (ctx) => ctx.stack.push(new HomeListLayer(title, pick)),
    render: ({ image, x, y, width, height, selected, text }) => {
      const font = getDefaultSmallFont();
      const value = selected ? TEXT_SELECTED_VALUE : TEXT_VALUE;
      const count = on > 0 ? `${on} on` : "";
      const countWidth = count ? font.measureText(count) + LABEL_GAP_PX : 0;
      const name = truncateText(font, text, Math.max(MIN_LABEL_WIDTH_PX, width - ARROW_RESERVE_PX - countWidth));
      image.drawText(font, x, y + LIST_ROW_TEXT_INSET, name, value);
      if (count) image.drawText(font, x + font.measureText(name) + LABEL_GAP_PX, y + LIST_ROW_TEXT_INSET, count, TEXT_DIM_VALUE);
      drawSubmenuIndicator(image, font, x, y, width, height, value);
    },
  };
}

function deviceRow(device: HaDevice, key: number): MenuItem {
  const action = tapAction(device);
  const item: MenuItem = {
    label: device.name,
    disabled: action === null,
    onSelect: (ctx) => activate(ctx, device, action, key),
  };
  const kind = rowKind(device);
  if (kind === "toggle") {
    item.render = ({ image, x, y, width, selected }) => {
      const font = getDefaultSmallFont();
      drawToggleMenuItem(image, font, x, y, width, truncateText(font, device.name, width - TOGGLE_RESERVE_PX),
        isOn(device), selected, `home:${device.id}`);
    };
  } else if (kind === "value") {
    item.render = ({ image, x, y, width }) => {
      const font = getDefaultSmallFont();
      const value = stateLabel(device);
      drawRightValueMenuItem(image, font, x, y, width,
        truncateText(font, device.name, width - font.measureText(value) - VALUE_GAP_PX), value);
    };
  }
  return item;
}

/** Do what a tap on the device means; unlocking asks first. */
function activate(ctx: LayerContext, device: HaDevice, action: HaTapAction | null, key: number): void {
  if (!action) return;
  if (!action.confirm) {
    void runAction(device, action, key);
    return;
  }
  const title = truncateText(getDefaultSmallFont(), device.name, CONFIRM_TITLE_MAX_PX);
  openModalMenu(
    ctx,
    title,
    [
      {
        label: "Unlock",
        onSelect: (confirmCtx) => {
          confirmCtx.stack.pop();
          void runAction(device, action, key);
        },
      },
      { label: "Cancel", onSelect: (confirmCtx) => confirmCtx.stack.pop() },
    ],
    CONFIRM_CANCEL_INDEX,
  );
}

async function runAction(device: HaDevice, action: HaTapAction, key: number): Promise<void> {
  // A confirmation can outlive the server or account that supplied its row.
  if (key !== homeAssistant.configKey()) {
    shell.showAlert("Home Assistant changed. Select the device again.");
    return;
  }
  const error = await homeAssistant.runService(action, device.id);
  if (error) shell.showAlert(errorText(error));
  await homeAssistant.refresh();
  setTimeout(() => void homeAssistant.refresh(), REFRESH_AFTER_ACTION_MS);
}

/** App-specific entries for the window's context menu. */
function homeMenuItems(): MenuItem[] {
  return [
    {
      label: "Refresh",
      onSelect: async (ctx) => {
        ctx.stack.pop();
        await homeAssistant.refresh();
      },
    },
    {
      label: "Settings",
      onSelect: (ctx) => {
        // Pop the menu first so closing the settings modal lands back on the list.
        ctx.stack.pop();
        openHomeSettings(ctx);
      },
    },
  ];
}

/** The Home app: rooms, then their devices, refreshed while it is in front. */
export function createHomeAppWindow(options: InProcessAppOptions): InProcessWindow {
  let created: InProcessWindow | null = null;
  let poll: ReturnType<typeof setInterval> | null = null;
  let foreground = true;
  let screenOn = true;
  let configKey = homeAssistant.configKey();

  const syncPolling = () => {
    const active = foreground && screenOn;
    if (active && poll === null) {
      void homeAssistant.refresh();
      poll = setInterval(() => void homeAssistant.refresh(), POLL_INTERVAL_MS);
    } else if (!active && poll !== null) {
      clearInterval(poll);
      poll = null;
    }
  };

  const unsubscribers = [
    homeAssistant.onChange(() => created?.requestRender()),
    // Discard the previous account’s rows before the new request finishes.
    onAnySettingChanged(() => {
      const key = homeAssistant.configKey();
      if (key === configKey) return;
      configKey = key;
      created?.requestRender();
      void homeAssistant.refresh();
    }),
  ];

  created = createInProcessWindow({
    appId: "home-assistant",
    windowId: HOME_WINDOW_ID,
    title: ROOT_TITLE,
    iconLetter: "Ha",
    icon: "house",
    closeable: true,
    menuItems: homeMenuItems,
    actions: options.actions,
    baseLayer: new YieldAtRootLayer(new HomeListLayer(ROOT_TITLE, null)),
    submitFrame: options.submitFrame,
    setSurfaceVisible: options.setSurfaceVisible,
    removeSurface: options.removeSurface,
    reconfigureSurface: options.reconfigureSurface,
    onForegroundChanged: (isForeground) => {
      foreground = isForeground;
      syncPolling();
    },
    setScreenOn: (on) => {
      screenOn = on;
      syncPolling();
    },
    onClosed: () => {
      foreground = false;
      syncPolling();
      for (const unsubscribe of unsubscribers) unsubscribe();
      options.onClosed();
    },
  });
  syncPolling();
  return created;
}
