import { ensureLocationPermission, hasLocationPermission } from "../../native/location-permissions";
import { weatherBridge } from "../../native/weather";
import { onAnySettingChanged, toggleSettingMenuItem } from "../../ui/dashboard-settings";
import { openSettingsSubMenu } from "../../ui/dashboard/settings-panel";
import { WeatherLayer } from "./weather";
import { weatherShowInStatusBarSetting, weatherShowOnSystemCardSetting } from "./weather-settings";
import {
  createInProcessWindow,
  YieldAtRootLayer,
  type InProcessAppOptions,
  type InProcessWindow,
} from "../../ui/shell/in-process-window";
import { shell } from "../../ui/shell/shell";
import * as defaultStyle from "./_forecast-style";

export const WEATHER_WINDOW_ID = "weather";
export const WEATHER_SURFACE_ID = "window:weather";

let forecastStyle = defaultStyle;

declare const module: { hot?: { accept(path: string, callback: () => void): void } };

if (typeof module !== "undefined" && module.hot) {
  module.hot.accept("./_forecast-style", () => {
    forecastStyle = require("./_forecast-style") as typeof defaultStyle;
    const window = shell.foregroundWindow();
    if (window?.windowId === WEATHER_WINDOW_ID) window.requestRender();
  });
}

/** Local current conditions and forecast from the National Weather Service, or Open-Meteo outside the US. */
export function createWeatherAppWindow(options: InProcessAppOptions): InProcessWindow {
  let closed = false;
  let requestingPermission = false;
  let unsubscribe: (() => void) | null = null;
  let unsubscribeSettings: (() => void) | null = null;

  const requestUpdate = () => {
    if (closed || requestingPermission) return;
    if (hasLocationPermission()) {
      weatherBridge.start();
      return;
    }
    requestingPermission = true;
    void ensureLocationPermission().then((granted) => {
      requestingPermission = false;
      if (closed) return;
      if (granted) weatherBridge.start();
      app.requestRender();
    }).catch((error) => { requestingPermission = false; console.warn(`Weather permission: ${error}`); });
  };

  // An indicator switched on without location access asks for it here, since
  // its background refreshes have no screen of their own to prompt from.
  const indicatorSettingOptions = {
    onChange: (_ctx: unknown, enabled: boolean) => {
      if (enabled && !hasLocationPermission()) requestUpdate();
    },
  };

  const app = createInProcessWindow({
    appId: "weather",
    windowId: WEATHER_WINDOW_ID,
    title: "Weather",
    iconLetter: "W",
    icon: "cloud-sun",
    closeable: true,
    menuItems: () => [
      {
        label: "Refresh",
        onSelect: (ctx) => {
          ctx.stack.pop();
          requestUpdate();
        },
      },
      {
        label: "Settings",
        onSelect: (ctx) => {
          // Pop the menu first so closing the settings modal lands back on
          // the forecast, not this menu.
          ctx.stack.pop();
          openSettingsSubMenu(ctx, "Weather settings", [
            toggleSettingMenuItem(weatherShowInStatusBarSetting, indicatorSettingOptions),
            toggleSettingMenuItem(weatherShowOnSystemCardSetting, indicatorSettingOptions),
          ]);
        },
      },
    ],
    actions: options.actions,
    baseLayer: new YieldAtRootLayer(new WeatherLayer(() => weatherBridge.snapshot(), requestUpdate, () => forecastStyle)),
    submitFrame: options.submitFrame,
    setSurfaceVisible: options.setSurfaceVisible,
    removeSurface: options.removeSurface,
    reconfigureSurface: options.reconfigureSurface,
    onClosed: () => {
      closed = true;
      unsubscribe?.();
      unsubscribe = null;
      unsubscribeSettings?.();
      unsubscribeSettings = null;
      weatherBridge.stop();
      options.onClosed();
    },
  });
  unsubscribe = weatherBridge.onStateChange(() => app.requestRender());
  // Repaint for a temperature-unit change made in the Settings app.
  unsubscribeSettings = onAnySettingChanged(() => app.requestRender());
  requestUpdate();
  return app;
}
