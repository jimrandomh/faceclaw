import { getDefaultSmallFont } from "../graphics/ui-fonts";
import { rememberedBond, type KeyboardBridgeSnapshot } from "../g2/keyboard/bridge";
import {
  KEYBOARD_ADDRESS_TYPES, KEYBOARD_BOND_LIMIT,
  type KeyboardAdvert, type KeyboardBond, type KeyboardBonds,
} from "../g2/keyboard/protocol";
import { keyboardService } from "../g2/keyboard/service";
import { ConfigSettingString, textSettingMenuItem } from "./dashboard-settings";
import type { LayerContext } from "./layers";
import { drawRightValueMenuItem, MenuLayer, openModalMenu, TextPageLayer, type MenuItem } from "./menu";

/**
 * Settings > Keyboard: pairing a Bluetooth keyboard with the glasses (the
 * CFW keyboard bridge, app/g2/keyboard/). The keyboard pairs with the
 * glasses, not the phone, so all of it happens here, on the glasses: scan,
 * pick, and for a keyboard that wants one, the passkey to type on it.
 */

/** The code a keyboard with a display shows, typed on the phone. Scratch, not a preference. */
const pairingCodeSetting = new ConfigSettingString({
  id: "keyboardPairingCode",
  storageKey: "keyboard.pairingCode",
  label: "Code on keyboard",
  defaultValue: "",
  normalize: (value) => (value ?? "").replace(/\D/g, "").slice(0, 6),
});

const sixDigits = (value: number): string => {
  const text = String(value).padStart(6, "0");
  return `${text.slice(0, 3)} ${text.slice(3)}`;
};

function advertLabel(advert: KeyboardAdvert): string {
  const name = advert.name.trim() || advert.address;
  return name.length > 30 ? `${name.slice(0, 27)}...` : name;
}

/** One line saying where the keyboard stands, for the Settings row and the menu's first row. */
export function keyboardStatusText(snapshot: KeyboardBridgeSnapshot): string {
  const name = snapshot.activeName || snapshot.saved?.name || "keyboard";
  switch (snapshot.state) {
    case "unavailable":
      return snapshot.saved ? "Glasses not connected" : "Not set up";
    case "scanning":
      return "Scanning...";
    case "connecting":
      return `Connecting to ${name}...`;
    case "pairing":
      return `Pairing with ${name}...`;
    case "configuring":
      return `Setting up ${name}...`;
    case "connected":
      return `Connected: ${name}`;
    case "error":
      return snapshot.error || "Failed";
    default:
      if (snapshot.waiting) return `Waiting for ${name}`;
      return snapshot.saved ? `${name} (disconnected)` : "Not set up";
  }
}

/** The short form for the right edge of the Settings row. */
function keyboardStatusBrief(snapshot: KeyboardBridgeSnapshot): string {
  switch (snapshot.state) {
    case "connected":
      return "Connected";
    case "scanning":
      return "Scanning";
    case "connecting":
    case "pairing":
    case "configuring":
      return "Connecting";
    case "error":
      return "Failed";
    case "unavailable":
      return snapshot.saved ? "Offline" : "Off";
    default:
      return snapshot.waiting ? "Waiting" : snapshot.saved ? "Disconnected" : "Off";
  }
}

const info = (label: string): MenuItem => ({ label, disabled: true, onSelect: () => {} });

/** The glasses can still have old bonds after an address change or a phone-side reset. */
class KeyboardPairingsLayer extends MenuLayer {
  private unsubscribe: (() => void) | null = null;

  constructor(ctx: LayerContext) {
    super("Manage pairings", [info("Reading pairings...")], {
      x: "center", y: 8, width: Math.min(320, ctx.stack.getBaseSize().width - 40), depth: 4,
    });
  }

  open(ctx: LayerContext, forgetSaved = false): void {
    ctx.stack.push(this);
    // Never carry a selection or its confirmation across glasses sessions.
    this.unsubscribe = keyboardService.subscribe(() => {
      if (keyboardService.snapshot().state === "unavailable") ctx.stack.popThrough(this);
    });
    void this.load(ctx, forgetSaved);
  }

  onRemoved(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  private async load(ctx: LayerContext, forgetSaved: boolean, target?: KeyboardBond): Promise<void> {
    const bridge = keyboardService.bridge;
    this.setItems([info(target ? "Forgetting pairing..." : "Reading pairings...")]);
    try {
      const list = await (target ? bridge.forget(target) : bridge.listBonds());
      if (!this.unsubscribe) return;
      this.show(ctx, list, forgetSaved);
    } catch (e) {
      if (!this.unsubscribe) return;
      this.setItems([{ label: "Refresh pairings", onSelect: (inner) => { void this.load(inner, false); } }]);
      if (ctx.stack.topMatches((layer) => layer === this)) {
        ctx.stack.push(new TextPageLayer("Manage pairings", e instanceof Error ? e.message : String(e)));
      }
    }
    ctx.actions.requestRender();
  }

  private show(ctx: LayerContext, list: KeyboardBonds | null, forgetSaved: boolean): void {
    const { saved, state } = keyboardService.snapshot();
    const remembered = list && rememberedBond(list, saved, state === "connected");
    const rows: MenuItem[] = [];
    if (list) {
      rows.push(info(`${list.central} of ${KEYBOARD_BOND_LIMIT} slots used (incl. ring)`));
      if (!list.bonds.length) rows.push(info("No keyboard pairings."));
      for (const bond of list.bonds) {
        rows.push({
          label: `${bond === remembered ? "* " : ""}${bond.address} ${KEYBOARD_ADDRESS_TYPES[bond.addressType]}`,
          onSelect: (inner) => this.confirm(inner, bond, bond === remembered ? saved?.name : undefined),
        });
      }
      if (remembered) rows.push(info(`* ${saved?.name || "Remembered keyboard"}`));
    } else {
      rows.push(info("Update G2 firmware to 46"), info("to remove pairings."));
    }
    if (saved && !remembered) {
      rows.push({ label: "Forget on phone only", onSelect: (inner) => confirmLocalForget(inner, this) });
    }
    this.setItems(rows, Math.max(0, rows.findIndex((row) => !row.disabled)));
    if (forgetSaved && remembered && ctx.stack.topMatches((layer) => layer === this)) {
      this.confirm(ctx, remembered, saved?.name);
    }
  }

  private confirm(ctx: LayerContext, bond: KeyboardBond, name?: string): void {
    openModalMenu(ctx, "Forget pairing?", [
      ...(name ? [info(name)] : []),
      info(`${bond.address} ${KEYBOARD_ADDRESS_TYPES[bond.addressType]}`),
      { label: "Cancel", onSelect: (inner) => inner.stack.pop() },
      { label: "Forget on glasses", onSelect: (inner) => {
        inner.stack.pop();
        void this.load(inner, false, bond);
      } },
    ], name ? 2 : 1);
  }
}

function confirmLocalForget(ctx: LayerContext, parent?: MenuLayer): void {
  openModalMenu(ctx, "Forget on phone only?", [
    info("Glasses pairings stay saved."),
    { label: "Cancel", onSelect: (inner) => inner.stack.pop() },
    { label: "Forget on phone only", onSelect: (inner) => {
      inner.stack.pop();
      if (parent) inner.stack.popIfTop((layer) => layer === parent);
      void keyboardService.bridge.forgetLocal();
    } },
  ], 1);
}

class KeyboardSettingsLayer extends MenuLayer {
  private unsubscribe: (() => void) | null = null;
  private showOthers = false;
  /** What kind of rows are showing; a change moves the highlight to the first row that does something. */
  private shape = "";

  constructor(viewport: { width: number; height: number }) {
    super("Bluetooth keyboard", [], {
      x: "center",
      y: 8,
      width: Math.min(320, viewport.width - 40),
      minHeight: Math.min(160, viewport.height - 40),
      maxHeight: Math.min(240, viewport.height - 40),
      depth: 4,
    });
  }

  open(ctx: LayerContext): void {
    ctx.stack.push(this);
    this.updateRows();
    this.unsubscribe = keyboardService.subscribe(() => {
      this.updateRows();
      ctx.actions.requestRender();
    });
  }

  onRemoved(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  /** Run a bridge command; its failure shows up in the snapshot, which repaints the rows. */
  private run(action: () => Promise<unknown>): void {
    void action().catch(() => {});
  }

  private updateRows(): void {
    const snapshot = keyboardService.snapshot();
    const bridge = keyboardService.bridge;
    const rows: MenuItem[] = [info(keyboardStatusText(snapshot))];
    let shape: string = snapshot.state;
    const forgetRow: MenuItem = {
      label: "Forget this keyboard", disabled: snapshot.busy,
      onSelect: (ctx) => new KeyboardPairingsLayer(ctx).open(ctx, true),
    };

    const scanRow = (label: string): MenuItem => ({
      label,
      disabled: snapshot.busy,
      onSelect: () => {
        this.showOthers = false;
        this.run(() => bridge.scan());
      },
    });

    if (snapshot.state === "unavailable") {
      rows.push(info("Connect G2 glasses to pair one."));
      if (snapshot.saved) rows.push({ label: "Forget on phone only", onSelect: (ctx) => confirmLocalForget(ctx) });
    } else if (snapshot.pairing) {
      const pairing = snapshot.pairing;
      shape = `pairing:${pairing.kind}`;
      if (pairing.kind === "display") {
        rows.push(info(`Type ${sixDigits(pairing.pin)} on the keyboard,`), info("then press Enter."));
      } else if (pairing.kind === "compare") {
        rows.push(
          info(`Does the keyboard show ${sixDigits(pairing.value)}?`),
          { label: "Yes, pair", onSelect: () => this.run(() => bridge.answerCompare(true)) },
          { label: "No", onSelect: () => this.run(() => bridge.answerCompare(false)) },
        );
      } else {
        rows.push(
          info("Enter the code the keyboard shows."),
          textSettingMenuItem(pairingCodeSetting),
          {
            label: "Pair with this code",
            disabled: () => pairingCodeSetting.get().length !== 6,
            onSelect: () => {
              const code = pairingCodeSetting.get();
              pairingCodeSetting.set("");
              this.run(() => bridge.answerPasskey(parseInt(code, 10)));
            },
          },
        );
      }
      rows.push({ label: "Cancel pairing", onSelect: () => this.run(() => bridge.disconnect()) });
    } else if (snapshot.state === "connecting" || snapshot.state === "pairing" || snapshot.state === "configuring") {
      rows.push({ label: "Cancel", onSelect: () => this.run(() => bridge.disconnect()) });
    } else if (snapshot.state === "scanning" || (snapshot.scanResults.length > 0 && snapshot.state !== "connected")) {
      shape = "results";
      const hid = snapshot.scanResults.filter((advert) => advert.hid);
      const others = snapshot.scanResults.filter((advert) => !advert.hid);
      const pick = (advert: KeyboardAdvert): MenuItem => ({
        label: advertLabel(advert),
        disabled: snapshot.busy,
        onSelect: () => {
          this.run(() => bridge.connect({ address: advert.address, addressType: advert.addressType, name: advert.name.trim() || advert.address }));
        },
      });
      rows.push(...hid.map(pick));
      if (!hid.length && snapshot.state !== "scanning") rows.push(info("No keyboards found."), info("Put it in pairing mode."));
      if (others.length && this.showOthers) rows.push(...others.map(pick));
      else if (others.length) {
        rows.push({
          label: `Show ${others.length} other device${others.length === 1 ? "" : "s"}`,
          onSelect: (ctx) => {
            this.showOthers = true;
            this.updateRows();
            ctx.actions.requestRender();
          },
        });
      }
      if (snapshot.state !== "scanning") rows.push(scanRow("Scan again"));
      if (snapshot.saved && snapshot.state !== "scanning") {
        rows.push({ label: `Reconnect ${snapshot.saved.name || "keyboard"}`, disabled: snapshot.busy, onSelect: () => this.run(() => bridge.reconnect()) });
      }
    } else if (snapshot.state === "connected") {
      rows.push(
        { label: "Disconnect", onSelect: () => this.run(() => bridge.disconnect()) },
        forgetRow,
        scanRow("Pair a different keyboard"),
      );
    } else if (snapshot.saved) {
      shape = snapshot.waiting ? "waiting" : "saved";
      rows.push({ label: "Reconnect now", disabled: snapshot.busy, onSelect: () => this.run(() => bridge.reconnect()) });
      if (snapshot.waiting) rows.push({ label: "Stop reconnecting", onSelect: () => this.run(() => bridge.disconnect()) });
      rows.push(
        forgetRow,
        scanRow("Pair a different keyboard"),
      );
    } else {
      shape = "empty";
      rows.push(info("Put the keyboard in pairing mode,"), info("then scan."), scanRow("Scan for keyboards"));
    }

    if (snapshot.state === "idle" || snapshot.state === "connected" || snapshot.state === "error") {
      const manage: MenuItem = {
        label: "Manage pairings", disabled: snapshot.busy,
        onSelect: (ctx) => new KeyboardPairingsLayer(ctx).open(ctx),
      };
      if (snapshot.state === "error") rows.splice(1, 0, manage);
      else rows.push(manage);
    }
    const firstAction = rows.findIndex((row) => row.disabled !== true);
    if (shape !== this.shape) {
      this.shape = shape;
      this.setItems(rows, Math.max(0, firstAction));
    } else {
      this.setItems(rows);
    }
  }
}

/** The Settings row that opens the keyboard menu. */
export function keyboardSettingsMenuItem(): MenuItem {
  return {
    label: "Bluetooth keyboard",
    description:
      "Pair a Bluetooth keyboard with the glasses. It types into Terminal sessions, and its arrow keys, Enter and Escape work everywhere as scroll, select and back.",
    onSelect: (ctx) => new KeyboardSettingsLayer(ctx.stack.getBaseSize()).open(ctx),
    render: ({ image, x, y, width }) => {
      drawRightValueMenuItem(image, getDefaultSmallFont(), x, y, width, "Bluetooth keyboard", keyboardStatusBrief(keyboardService.snapshot()));
    },
  };
}
