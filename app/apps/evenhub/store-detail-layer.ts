import { getDefaultSmallFont } from "../../graphics/ui-fonts";
import { GrayImage } from "../../graphics/image";
import { truncateText, wrapText } from "../../graphics/textwrap";
import { type InputEvent } from "../../ui/gestures";
import { type Layer, type LayerContext } from "../../ui/layers";
import { Menu } from "../../ui/menu-core";
import { TextViewerLayer } from "../files/text-viewer";
import { evenHubApi, type EvenHubStoreApp } from "./even-api";
import {
  getInstalledEvenHubApp,
  installedEvenHubAppId,
  setInstalledEvenHubIcon,
  type InstalledEvenHubApp,
} from "./installed-apps";
import { cleanError, installStoreApp } from "./store-install";
import { describeUpdate } from "./updates";
import { lineStep, listRowHeight } from "../../ui/metrics";

/** How far an action row's highlight box overhangs the column of text it belongs to, on each side. */
const ACTION_BOX_OVERHANG = 5;
/** The side-by-side layout: the action menu's label column, and the gap between the details and its box. */
const SIDE_MENU_WIDTH = 150;
const SIDE_MENU_GAP = 9;

type DetailAction = "about" | "whats-new" | "primary";
const ACTIONS: readonly DetailAction[] = ["about", "whats-new", "primary"];

export type EvenHubStoreDetailOptions = {
  launchApp: (appId: string) => Promise<void> | void;
  appendLog: (message: string) => void;
  /** A package was installed, updated, or reinstalled from this page. */
  onInstalled?: (app: InstalledEvenHubApp) => void;
  /** Offered every failure first; returns true if it was a rejected session (and was dealt with). */
  onAuthError?: (ctx: LayerContext, error: unknown) => boolean;
};

/** Storefront metadata and the Install/Launch action for one public app. */
export class EvenHubStoreDetailLayer implements Layer {
  /** About, What's New, Install/Launch; starts on the primary action. */
  private readonly actions = new Menu<DetailAction>({
    items: ACTIONS,
    selectedIndex: 2,
    rowGap: 1,
    highlight: { radius: 8 },
    getHeight: () => listRowHeight(getDefaultSmallFont()) + 4,
    draw: ({ image, item, x, y, width, selected }) => {
      const font = getDefaultSmallFont();
      const label = item === "about" ? "About" : item === "whats-new" ? "What's New" : this.primaryLabel;
      const value = this.working && item === "primary" ? 145 : selected ? 245 : 190;
      image.drawText(font, x + 11, y + 5, truncateText(font, label, width - 18), value);
    },
  });
  /** The primary action's label for the paint in progress. */
  private primaryLabel = "";
  private working = false;
  /** What the primary action is doing, in place of its label; "" while it is idle. */
  private workingLabel = "";
  private detailPromise: Promise<void> | null = null;
  private status = "";

  constructor(
    private app: EvenHubStoreApp,
    private readonly options: EvenHubStoreDetailOptions,
  ) {}

  paint(ctx: LayerContext): GrayImage {
    if (!this.detailPromise) void this.ensureDetail(ctx);
    const font = getDefaultSmallFont();
    const { width, height, padding } = ctx.stack.getBaseSize();
    const image = new GrayImage(width, height, 0);
    const step = lineStep(font);
    const actionRowH = listRowHeight(font) + 4;
    // The action rows' highlight boxes are the outermost thing drawn toward
    // the edges they reach, so they sit at the padding suggested for those
    // edges; the details keep to the text column inside the boxes' overhang.
    const textX = padding.left + ACTION_BOX_OVERHANG;
    const fullTextWidth = Math.max(0, width - padding.left - padding.right - 2 * ACTION_BOX_OVERHANG);

    const installed = getInstalledEvenHubApp(this.app.packageId);
    this.primaryLabel = this.workingLabel || this.primaryActionLabel(installed);

    // Detail lines as (text, shade, extra gap below); built per candidate
    // width so the layout choice below can measure before drawing.
    const buildLines = (textWidth: number): { text: string; value: number; gapAfter: number }[] => {
      const lines: { text: string; value: number; gapAfter: number }[] = [];
      lines.push({ text: truncateText(font, this.app.name, textWidth), value: 235, gapAfter: 2 });
      const creator = this.app.creatorName ? `by ${this.app.creatorName}` : this.app.packageId;
      lines.push({ text: truncateText(font, creator, textWidth), value: 130, gapAfter: 6 });
      const summary = this.app.tagline || this.app.description || "No description supplied.";
      const summaryLines = wrapText(font, summary, textWidth).slice(0, 3);
      for (const [index, line] of summaryLines.entries()) {
        lines.push({ text: line, value: 205, gapAfter: index === summaryLines.length - 1 ? 4 : 0 });
      }
      const metadata = [
        `${formatCount(this.app.installCount)} installs  ·  ${formatCount(this.app.likeCount)} likes`,
        this.app.version ? `Version ${this.app.version}${this.app.fileSize ? `  ·  ${formatBytes(this.app.fileSize)}` : ""}` : "",
        this.app.categories.length ? `Categories: ${this.app.categories.join(", ")}` : "",
        this.app.firstPublishedAt ? `Published: ${formatDate(this.app.firstPublishedAt)}` : "",
      ].filter(Boolean);
      for (const line of metadata) {
        lines.push({ text: truncateText(font, line, textWidth), value: 125, gapAfter: 0 });
      }
      if (installed && !this.status) {
        const standing = describeUpdate(installed, this.app);
        const note = standing.packageMissing
          ? "  ·  package missing, reinstall"
          : standing.updateAvailable
            ? "  ·  update available"
            : "";
        lines.push({ text: truncateText(font, `Installed version ${installed.version}${note}`, textWidth), value: 155, gapAfter: 0 });
      }
      if (this.status) {
        lines.push({ text: truncateText(font, this.status, textWidth), value: 180, gapAfter: 0 });
      }
      return lines;
    };
    const linesHeight = (lines: { gapAfter: number }[]): number =>
      lines.reduce((sum, line) => sum + step + line.gapAfter, 0);

    // Stacked layout (details full-width, actions at the bottom) when it
    // fits; otherwise the actions become a narrow top-right menu and the
    // details flow down a left column beside it.
    const stackedActionTop = height - padding.bottom - ACTIONS.length * actionRowH;
    const stacked = padding.top + linesHeight(buildLines(fullTextWidth)) + 6 <= stackedActionTop;
    const sideBoxWidth = SIDE_MENU_WIDTH + 2 * ACTION_BOX_OVERHANG;
    const sideBoxX = width - padding.right - sideBoxWidth;
    const textWidth = stacked ? fullTextWidth : Math.max(0, sideBoxX - SIDE_MENU_GAP - textX);

    let y = padding.top;
    for (const line of buildLines(textWidth)) {
      image.drawText(font, textX, y, line.text, line.value);
      y += step + line.gapAfter;
    }

    const actionBox = stacked
      ? { x: padding.left, y: stackedActionTop, width: fullTextWidth + 2 * ACTION_BOX_OVERHANG }
      : { x: sideBoxX, y: padding.top, width: sideBoxWidth };
    this.actions.paint(image, { ...actionBox, height: ACTIONS.length * actionRowH - 1 }, ctx.stack.isFocused());
    return image;
  }

  async handleInput(event: InputEvent, ctx: LayerContext): Promise<void> {
    if (event.type === "double-click") {
      if (!this.working) ctx.stack.pop();
      return;
    }
    if (this.working) return;
    if (event.type === "scroll-up" || event.type === "scroll-down") {
      await this.actions.handleInput(event);
      return;
    }
    if (event.type !== "click") return;

    // Never hold the serialized input queue across network work or a dialog
    // that needs a subsequent input to resolve.
    void this.activate(ctx);
  }

  private async activate(ctx: LayerContext): Promise<void> {
    this.working = true;
    try {
      await this.ensureDetail(ctx);

      const action = this.actions.selectedItem;
      if (action === "about") {
        ctx.stack.push(new TextViewerLayer(this.app.description || "No description supplied.", "About"));
        return;
      }
      if (action === "whats-new") {
        ctx.stack.push(new TextViewerLayer(this.app.changelog || "No release notes supplied.", "What's New"));
        return;
      }

      const installed = getInstalledEvenHubApp(this.app.packageId);
      if (installed && this.primaryActionLabel(installed) === "Launch") {
        this.workingLabel = "Launching...";
        ctx.actions.requestRender();
        await this.options.launchApp(installedEvenHubAppId(installed.packageId));
        return;
      }

      await this.install(ctx);
    } catch (error) {
      if (this.options.onAuthError?.(ctx, error)) return;
      this.status = cleanError(error);
      this.options.appendLog(`evenhub store: ${this.status}`);
    } finally { this.working = false; this.workingLabel = ""; ctx.actions.requestRender(); }
  }

  /** Install for a new app; Update / Reinstall when the installed copy is stale or gone. */
  private primaryActionLabel(installed: InstalledEvenHubApp | null): string {
    if (!installed) return "Install";
    const standing = describeUpdate(installed, this.app);
    if (standing.packageMissing) return "Reinstall";
    return standing.updateAvailable ? "Update" : "Launch";
  }

  private async install(ctx: LayerContext): Promise<void> {
    this.working = true;
    this.workingLabel = "Installing...";
    ctx.actions.requestRender();
    try {
      const result = await installStoreApp(ctx, this.app, {
        appendLog: this.options.appendLog,
        onStatus: (status) => {
          this.status = status;
          ctx.actions.requestRender();
        },
      });
      if (!result) {
        this.status = "Installation canceled.";
        return;
      }
      this.status = "Installed";
      this.options.onInstalled?.(result);
      ctx.actions.requestRender();
      await this.options.launchApp(installedEvenHubAppId(result.packageId));
    } catch (error) {
      if (this.options.onAuthError?.(ctx, error)) return;
      this.status = cleanError(error);
      this.options.appendLog(`evenhub store: ${this.status}`);
    } finally {
      this.working = false;
      this.workingLabel = "";
      ctx.actions.requestRender();
    }
  }

  private ensureDetail(ctx: LayerContext): Promise<void> {
    if (this.detailPromise) return this.detailPromise;
    this.detailPromise = evenHubApi
      .getStoreAppDetail(this.app.packageId)
      .then((detail) => {
        if (detail) this.app = { ...this.app, ...detail };
        const installed = getInstalledEvenHubApp(this.app.packageId);
        if (installed && !installed.iconFile && this.app.iconPath) {
          return evenHubApi.downloadPublicAsset(this.app.iconPath).then((icon) => {
            setInstalledEvenHubIcon(this.app.packageId, icon);
          });
        }
        return undefined;
      })
      .catch((error) => {
        if (this.options.onAuthError?.(ctx, error)) return;
        this.options.appendLog(`evenhub store: app details unavailable: ${cleanError(error)}`);
      })
      .finally(() => ctx.actions.requestRender());
    return this.detailPromise;
  }
}

function formatCount(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}m`;
  if (value >= 1000) return `${(value / 1000).toFixed(value >= 10_000 ? 0 : 1)}k`;
  return String(value);
}

function formatDate(value: string): string {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : value;
}

function formatBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}
