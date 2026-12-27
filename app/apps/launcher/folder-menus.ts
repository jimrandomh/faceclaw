/** The menus that arrange a launcher folder: its name, and the apps in it. */
import { truncateText } from "../../graphics/textwrap";
import { getDefaultSmallFont } from "../../graphics/ui-fonts";
import { type LayerContext } from "../../ui/layers";
import { drawToggleMenuItem, MenuLayer } from "../../ui/menu";
import { shell } from "../../ui/shell/shell";
import { WINDOW_MENU_LAYOUT } from "../../ui/window-menu";
import { cleanFolderName } from "./folder-names";

/** Asks for a folder's name: one of the suggested, or a spoken or typed one. */
export class FolderNameLayer extends MenuLayer {
  constructor(suggestions: readonly string[], private readonly onNamed: (name: string, ctx: LayerContext) => void,
      private readonly onClosed: () => void) {
    super("Folder name", [
      ...suggestions.map((name) => ({ label: name, onSelect: (ctx: LayerContext) => this.choose(name, ctx) })),
      { label: "Say a name", onSelect: () => { shell.startVoiceInput(); } },
    ], WINDOW_MENU_LAYOUT);
  }

  receiveTextInput(text: string, ctx: LayerContext): void {
    const name = cleanFolderName(text);
    if (name) this.choose(name, ctx);
  }

  onRemoved(): void {
    this.onClosed();
  }

  private choose(name: string, ctx: LayerContext): void {
    ctx.stack.pop();
    this.onNamed(name, ctx);
  }
}

/** Room a row leaves for its switch. */
const SWITCH_WIDTH = 48;

/** A switch for each app that can be in a folder. */
export class FolderAppsLayer extends MenuLayer {
  constructor(folder: string, apps: ReadonlyArray<{ appId: string; label: string }>,
      isIn: (appId: string) => boolean, setIn: (appId: string, isIn: boolean) => void, private readonly onClosed: () => void) {
    super(folder, apps.map(({ appId, label }) => ({
      label,
      onSelect: () => setIn(appId, !isIn(appId)),
      render: ({ image, x, y, width, selected, text }) => {
        const font = getDefaultSmallFont();
        drawToggleMenuItem(image, font, x, y, width, truncateText(font, text, width - SWITCH_WIDTH), isIn(appId), selected,
          `folder-app:${appId}`);
      },
    })), WINDOW_MENU_LAYOUT);
  }

  onRemoved(): void {
    this.onClosed();
  }
}
