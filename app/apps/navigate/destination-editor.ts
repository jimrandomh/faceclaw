/** The app menu's saved places, and typing one in on the phone (or saying it). */
import {
  mapboxApiKeySetting, navigateDestinationAddressDraftSetting, navigateDestinationNameDraftSetting, type ConfigSettingString,
} from "../../ui/dashboard-settings";
import type { LayerContext } from "../../ui/layers";
import type { MenuItem } from "../../ui/menu";
import { WindowMenuLayer } from "../../ui/window-menu";
import {
  addCustomDestination, HOME_DESTINATION_ID, loadSavedDestinations, removeCustomDestination, setDestinationAddress,
  updateCustomDestination, WORK_DESTINATION_ID, type SavedDestination,
} from "./destinations";

type Edit = {
  setting: ConfigSettingString;
  title: string;
  onDone: (value: string) => void;
  /** Edits of a live setting restore it here. */
  onCancel?: () => void;
};

export type EditorHost = {
  openPhoneEditor(settingId: string): void;
  closePhoneEditor(): void;
  navigateTo(destination: SavedDestination): void;
  changed(): void;
};

export class DestinationEditor {
  private edit: Edit | null = null;

  constructor(private readonly host: EditorHost) {}

  get isOpen(): boolean {
    return this.edit !== null;
  }
  get title(): string {
    return this.edit?.title ?? "";
  }
  get value(): string {
    return this.edit?.setting.get() ?? "";
  }

  /** Said instead of typed. */
  setValue(text: string): void {
    this.edit?.setting.set(text);
  }

  finish(isConfirmed: boolean): void {
    const current = this.edit;
    this.edit = null;
    this.host.closePhoneEditor();
    if (current && isConfirmed) current.onDone(current.setting.get().trim());
    else current?.onCancel?.();
    // onDone may have started the next step.
    if (this.isOpen) return;
    navigateDestinationNameDraftSetting.set("");
    navigateDestinationAddressDraftSetting.set("");
    this.host.changed();
  }

  editAddress(id: string, name: string, current: string): void {
    navigateDestinationAddressDraftSetting.set(current);
    this.begin({
      setting: navigateDestinationAddressDraftSetting, title: `${name} address`,
      onDone: (address) => { if (address) setDestinationAddress(id, address); },
    });
  }

  /** The editor writes the real token as it is typed, so cancelling puts the old one back. */
  editMapboxToken(): void {
    const previous = mapboxApiKeySetting.get();
    this.begin({
      setting: mapboxApiKeySetting, title: mapboxApiKeySetting.glassesEditTitle,
      onDone: () => {}, onCancel: () => mapboxApiKeySetting.set(previous),
    });
  }

  menuItems(): MenuItem[] {
    const saved = loadSavedDestinations();
    const addressOf = (id: string): string => saved.find((place) => place.id === id)?.address ?? "";
    return [
      this.item("Home", () => this.editAddress(HOME_DESTINATION_ID, "Home", addressOf(HOME_DESTINATION_ID))),
      this.item("Work", () => this.editAddress(WORK_DESTINATION_ID, "Work", addressOf(WORK_DESTINATION_ID))),
      ...saved.filter((place) => !place.builtin).map((place): MenuItem => ({
        label: place.name,
        onSelect: (ctx) => { ctx.stack.push(new WindowMenuLayer(place.name, this.placeItems(place))); },
      })),
      this.item("Add place", () => this.add()),
    ];
  }

  private placeItems(place: SavedDestination): MenuItem[] {
    return [
      { ...this.item("Go there", () => this.host.navigateTo(place)), disabled: !place.address },
      this.item("Address", () => this.editAddress(place.id, place.name, place.address)),
      this.item("Rename", () => {
        navigateDestinationNameDraftSetting.set(place.name);
        this.begin({
          setting: navigateDestinationNameDraftSetting, title: "Name",
          onDone: (name) => { if (name) updateCustomDestination(place.id, { name }); },
        });
      }),
      this.item("Remove", () => {
        removeCustomDestination(place.id);
        this.host.changed();
      }),
    ];
  }

  /** A name, then its address; an empty answer to either stops. */
  private add(): void {
    navigateDestinationNameDraftSetting.set("");
    this.begin({
      setting: navigateDestinationNameDraftSetting, title: "Name",
      onDone: (name) => {
        if (!name) return;
        navigateDestinationAddressDraftSetting.set("");
        this.begin({
          setting: navigateDestinationAddressDraftSetting, title: `${name} address`,
          onDone: (address) => { if (address) addCustomDestination(name, address); },
        });
      },
    });
  }

  /** A menu entry that closes the menus and takes over the window. */
  private item(label: string, action: () => void): MenuItem {
    return {
      label,
      onSelect: (ctx: LayerContext) => {
        ctx.stack.clearToBase();
        action();
      },
    };
  }

  private begin(edit: Edit): void {
    this.edit = edit;
    this.host.openPhoneEditor(edit.setting.id);
    this.host.changed();
  }
}
