import { getDefaultSmallFont } from "../../graphics/ui-fonts";
import { truncateText } from "../../graphics/textwrap";
import { readTextFile, type DirectoryEntry } from "../../native/file-access";
import { type Layer, type LayerContext } from "../../ui/layers";
import { MenuLayer, type MenuItem } from "../../ui/menu";
import { LIST_ROW_TEXT_INSET } from "../../ui/metrics";
import {
  createInProcessWindow,
  YieldAtRootLayer,
  type InProcessAppOptions,
  type InProcessWindow,
} from "../../ui/shell/in-process-window";
import { shell } from "../../ui/shell/shell";
import { FileBrowserLayer } from "../files/file-browser";
import { TeleprompterReaderLayer } from "./reader";
import { readingTimeLabel } from "./reading-time";
import { addRecentFile, clearRecentFiles, getRecentFiles, removeRecentFile } from "./recent-files";
import { placeOf, resumePosition, savePlace } from "./script-places";
import { tokenizeScript } from "./script-tracker";
import { scrollSpeed } from "./teleprompter-settings";

export const TELEPROMPTER_WINDOW_ID = "teleprompter";
export const TELEPROMPTER_SURFACE_ID = "window:teleprompter";

const SCRIPT_FILE = /\.(txt|md|markdown|text|log)$/i;

const LIST_WIDTH = 460;
const DETAIL_GAP = 12;
const TITLE_VALUE = 200;
const SELECTED_VALUE = 255;
const DETAIL_VALUE = 90;

export type TeleprompterAppOptions = InProcessAppOptions & {
  /** Hold continuous mic capture while a script follows the voice. */
  startContinuousVoiceCapture: () => void;
  stopContinuousVoiceCapture: () => void;
  appendLog: (message: string) => void;
};

/** Everything but line breaks and tabs that isn't text, and marks that would turn the text's direction around. */
const UNREADABLE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ufeff]/g;

function plainText(text: string): string {
  return text.replace(UNREADABLE, "");
}

/** A script in the list. */
type Script = {
  title: string;
  /** What its place is remembered by. */
  key: string;
  /** Unknown for a file that hasn't been opened since places kept it. */
  words: number | null;
  sinceMs: number;
  /** Where to begin when no place is kept for it. */
  position: number;
  read: () => string | null;
  /** It is being read now. */
  opened: () => void;
  /** It couldn't be read. */
  forget: () => void;
};

/**
 * The Teleprompter: the phone files opened before, newest first, and the
 * reader over them (TeleprompterReaderLayer), which gets the whole panel.
 */
export function createTeleprompterAppWindow(options: TeleprompterAppOptions): InProcessWindow {
  /** The scripts of the rows, to keep the selection on its script as the list changes. */
  let rows: Script[] = [];

  /** The script being read, also under the context menu. */
  let openReader: TeleprompterReaderLayer | null = null;

  const home = new MenuLayer("Teleprompter", [], {
    page: true,
    width: LIST_WIDTH,
  });

  /** The layer on top of the window's stack (the list at its base). */
  const topLayer = (): Layer => {
    let top: Layer = home;
    created.stack.topMatches((layer) => {
      top = layer;
      return true;
    });
    return top;
  };

  function listScripts(): Script[] {
    return getRecentFiles().map(({ path, name, openedMs, position }): Script => ({
      title: fileTitle(path, name), key: `file:${path}`, words: placeOf(`file:${path}`)?.words ?? null, sinceMs: openedMs, position,
      read: () => {
        const text = readTextFile(path);
        return text === null ? null : plainText(text);
      },
      opened: () => addRecentFile(path, name),
      forget: () => removeRecentFile(path),
    })).sort((a, b) => b.sinceMs - a.sinceMs);
  }

  /** A file's name without its extension; all of it, and its folder's, where that would leave two the same. */
  function fileTitle(path: string, name: string): string {
    const title = name.replace(SCRIPT_FILE, "");
    const same = getRecentFiles().filter((file) => file.name.replace(SCRIPT_FILE, "") === title);
    return same.length < 2 ? title : path.split("/").slice(-2).join("/");
  }

  /** How far it was read, else how long it takes. */
  function detail(script: Script): string {
    if (!script.words) return "";
    const position = resumePosition(script.key, script.words);
    return position > 0 ? `${Math.round((100 * position) / script.words)}%` : readingTimeLabel(script.words, scrollSpeed());
  }

  function scriptItem(script: Script): MenuItem {
    const info = detail(script);
    return {
      label: script.title,
      onSelect: (ctx) => openScript(ctx, script),
      render: ({ image, x, y, width, selected, text }) => {
        const font = getDefaultSmallFont();
        const infoWidth = font.measureText(info);
        image.drawText(font, x, y + LIST_ROW_TEXT_INSET, truncateText(font, text, width - infoWidth - DETAIL_GAP), selected ? SELECTED_VALUE : TITLE_VALUE);
        image.drawText(font, x + width - infoWidth, y + LIST_ROW_TEXT_INSET, info, DETAIL_VALUE);
      },
    };
  }

  function refreshHome(): void {
    const selected = home.selectedIndex === null ? undefined : rows[home.selectedIndex];
    const onOpenFile = rows.length > 0 && home.selectedIndex === rows.length;
    rows = listScripts();
    const items = rows.map(scriptItem);
    items.push({ label: "Open a file", onSelect: openBrowser });
    const kept = selected ? rows.findIndex((script) => script.key === selected.key) : -1;
    home.setItems(items, onOpenFile ? rows.length : Math.max(0, kept));
  }

  function openScript(ctx: LayerContext, script: Script): void {
    const text = script.read();
    if (text === null) {
      script.forget();
      refreshHome();
      options.appendLog("teleprompter: could not read a script");
      shell.showAlert(`Can't read ${script.title}`);
      return;
    }
    script.opened();
    const tokenized = tokenizeScript(text);
    const start = placeOf(script.key) ? resumePosition(script.key, tokenized.words.length) : script.position;
    const reader = new TeleprompterReaderLayer(tokenized, start, {
      requestRender: () => created.requestRender(),
      startCapture: () => options.startContinuousVoiceCapture(),
      stopCapture: options.stopContinuousVoiceCapture,
      savePlace: (position, count) => savePlace(script.key, { position, words: count }),
      onClosed: () => {
        openReader = null;
        created.setImmersive(false);
        refreshHome();
      },
    });
    openReader = reader;
    ctx.stack.push(reader);
    created.setImmersive(true);
    reader.start();
  }

  function openBrowser(ctx: LayerContext): void {
    const { stack } = ctx;
    stack.push(new FileBrowserLayer({
      isSupportedFile: (name) => SCRIPT_FILE.test(name),
      onLeave: () => stack.pop(),
      onFilePicked: (entry: DirectoryEntry, pickCtx) => {
        if (!SCRIPT_FILE.test(entry.name)) {
          shell.showAlert("Pick a text file (.txt, .md)");
          return;
        }
        pickCtx.stack.pop();
        addRecentFile(entry.path, entry.name);
        refreshHome();
        openScript(pickCtx, rows.find((script) => script.key === `file:${entry.path}`)!);
      },
    }));
  }

  const created = createInProcessWindow({
    appId: "teleprompter",
    windowId: TELEPROMPTER_WINDOW_ID,
    title: "Teleprompter",
    iconLetter: "Tp",
    icon: "scroll-text",
    closeable: true,
    actions: options.actions,
    menuItems: () => {
      const top = topLayer();
      if (top instanceof TeleprompterReaderLayer) return top.menuItems();
      if (top instanceof FileBrowserLayer) return top.buildMenuItems();
      if (top !== home || getRecentFiles().length === 0) return [];
      return [
        {
          label: "Clear opened files",
          onSelect: (ctx) => {
            clearRecentFiles();
            refreshHome();
            ctx.stack.pop();
          },
        },
      ];
    },
    onFocus: (lastInput) => {
      const top = topLayer();
      if (top instanceof FileBrowserLayer) top.onFocus(lastInput);
    },
    onForegroundChanged: (foreground) => {
      if (!foreground) openReader?.pause();
    },
    setScreenOn: (on) => {
      if (!on) openReader?.pause();
    },
    // Paused, it may turn off like anywhere else.
    keepsScreenOn: () => openReader?.isRunning ?? false,
    baseLayer: new YieldAtRootLayer(home),
    submitFrame: options.submitFrame,
    setSurfaceVisible: options.setSurfaceVisible,
    removeSurface: options.removeSurface,
    reconfigureSurface: options.reconfigureSurface,
    onClosed: options.onClosed,
  });
  refreshHome();
  return created;
}
