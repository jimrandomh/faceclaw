import type { HealthSource } from "../../health/health-source";
import { createInProcessWindow, YieldAtRootLayer, type InProcessAppOptions, type InProcessWindow } from "../../ui/shell/in-process-window";
import { DetailLayer } from "./detail-layer";
import { HEALTH_WINDOW_ID } from "./health-app";
import { PAGES, type Choice } from "./pages";
import { SummaryLayer } from "./summary-layer";

/** How often the ages on screen ("3 min ago") are brought up to date. */
const AGE_REFRESH_MS = 30_000;

/** Health on an iPhone, from Apple Health: the day at a look, and a page for each part of it. */
export function createAppleHealthAppWindow(options: InProcessAppOptions, source: HealthSource): InProcessWindow {
  const choice: Choice = { page: PAGES[0] };
  let unwatch: (() => void) | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let foreground = false;
  let screenOn = true;

  /** Read health data only while the wearer can see it. */
  const updateWatching = () => {
    const watching = foreground && screenOn;
    if (watching === (unwatch !== null)) return;
    if (!watching) {
      unwatch?.();
      unwatch = null;
      if (timer !== null) clearInterval(timer);
      timer = null;
      return;
    }
    // Watching may report at once, before there is anything to call to stop it.
    unwatch = () => {};
    unwatch = source.watch(() => app.requestRender());
    timer = setInterval(() => app.requestRender(), AGE_REFRESH_MS);
  };

  const app = createInProcessWindow({
    appId: "health",
    windowId: HEALTH_WINDOW_ID,
    title: "Health",
    iconLetter: "H",
    icon: "activity",
    closeable: true,
    actions: options.actions,
    baseLayer: new YieldAtRootLayer(new SummaryLayer(source, choice, (ctx) => ctx.stack.push(new DetailLayer(source, choice)))),
    submitFrame: options.submitFrame,
    setSurfaceVisible: options.setSurfaceVisible,
    removeSurface: options.removeSurface,
    reconfigureSurface: options.reconfigureSurface,
    onForegroundChanged: (now) => {
      foreground = now;
      updateWatching();
    },
    setScreenOn: (on) => {
      screenOn = on;
      updateWatching();
    },
    onClosed: () => {
      foreground = false;
      updateWatching();
      options.onClosed();
    },
  });
  return app;
}
