/**
 * An installed app's dashboard card in a window of its own: its widget's
 * Expanded view, which is the size of the window an EvenHub app gets. Opened
 * from the app's entry in the launcher, beside the app rather than in its
 * place. Like the card it has nothing to select: a double-click leaves it.
 */
import { GrayImage } from "../../../graphics/image";
import { type Layer, type LayerContext } from "../../../ui/layers";
import { makeImageWindowIcon, windowIcon } from "../../../ui/shell/chrome-layer";
import { createInProcessWindow, YieldAtRootLayer } from "../../../ui/shell/in-process-window";
import { shell } from "../../../ui/shell/shell";
import { type AppContext } from "../../app-definition";
import { installedEvenHubAppId, renderInstalledEvenHubIcon, type InstalledEvenHubApp } from "../installed-apps";
import { evenCardId } from "./cards";
import { WidgetPainter } from "./widget-render";
import { widgetRuntime, type WidgetRuntime } from "./widget-runtime";

class ExpandedCardLayer implements Layer {
  private readonly painter: WidgetPainter;

  constructor(private readonly runtime: WidgetRuntime) {
    this.painter = new WidgetPainter(runtime.widget);
  }

  paint(ctx: LayerContext): GrayImage {
    const size = ctx.stack.getBaseSize();
    const view = this.painter.paint("expanded", this.runtime.values);
    if (view.width === size.width && view.height === size.height) return view;
    // A window of another size (Full Screen is wider) shows the view at its
    // own size, centred across.
    const image = new GrayImage(size.width, size.height, 0);
    view.composeInto(image, Math.max(0, Math.floor((size.width - view.width) / 2)), 0);
    return image;
  }

  handleInput(): void {}
}

function cardWindowId(packageId: string): string {
  return `evenhub:card:${packageId}`;
}

/** Open the window of an installed app's card, or focus it if it is open. */
export async function openEvenHubCard(ctx: AppContext, app: InstalledEvenHubApp): Promise<void> {
  const runtime = widgetRuntime(app.packageId);
  if (!runtime) throw new Error(`${app.name} has no card.`);
  const windowId = cardWindowId(app.packageId);
  const letter = app.name.charAt(0).toUpperCase() || "E";
  await ctx.launchInProcessApp(windowId, `window:${windowId}`, (options) => {
    // The data stays current for as long as the window is open.
    const release = runtime.retain();
    const created = createInProcessWindow({
      appId: evenCardId(app.packageId),
      windowId,
      title: app.name,
      iconLetter: letter,
      drawIcon: makeImageWindowIcon((size) => renderInstalledEvenHubIcon(app.packageId, size), windowIcon("package", letter)),
      closeable: true,
      heightMode: "medium",
      menuItems: () => [{
        label: "Refresh",
        onSelect: (menuCtx: LayerContext) => {
          menuCtx.stack.pop();
          runtime.refresh();
        },
      }],
      actions: options.actions,
      baseLayer: new YieldAtRootLayer(new ExpandedCardLayer(runtime)),
      submitFrame: options.submitFrame,
      setSurfaceVisible: options.setSurfaceVisible,
      removeSurface: options.removeSurface,
      reconfigureSurface: options.reconfigureSurface,
      onClosed: () => {
        unsubscribe();
        release();
        options.onClosed();
      },
    });
    created.window.launcherAppId = installedEvenHubAppId(app.packageId);
    const unsubscribe = runtime.subscribe(created.requestRender);
    return created;
  });
}

/** Close a package's card window, if open: the package is being removed or replaced. */
export function closeEvenHubCard(packageId: string): void {
  shell.closeWindow(cardWindowId(packageId));
}
