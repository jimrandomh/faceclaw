import { appleHealth } from "../../native/apple-health";
import { type AppDefinition } from "../app-definition";
import { createAppleHealthAppWindow } from "./apple-health-app";
import { createHealthAppWindow, HEALTH_SURFACE_ID, HEALTH_WINDOW_ID } from "./health-app";

const healthApp: AppDefinition = {
  appId: "health",
  title: "Health",
  icon: "activity",
  launch: (ctx) => ctx.launchInProcessApp(HEALTH_WINDOW_ID, HEALTH_SURFACE_ID, (options) => {
    const source = appleHealth();
    return source ? createAppleHealthAppWindow(options, source) : createHealthAppWindow(options);
  }),
};

export default healthApp;
