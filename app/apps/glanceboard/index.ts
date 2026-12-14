import { type AppDefinition } from "../app-definition";
import { GlanceBoard } from "./board";
import { createGlanceboardAppWindow, GLANCEBOARD_SURFACE_ID, GLANCEBOARD_WINDOW_ID } from "./glanceboard-app";
import {
  glanceboardEnabledSetting,
  glanceDepth,
  glanceLayout,
  glanceShowOnHeadTiltSetting,
  glanceShowOnTap,
  glanceTapTimeoutMs,
  glanceTiltTimeoutMs,
} from "./glanceboard-settings";

const glanceboardApp: AppDefinition = {
  appId: "glanceboard",
  title: "Glanceboard",
  icon: "eye",
  launch: (ctx) =>
    ctx.launchInProcessApp(GLANCEBOARD_WINDOW_ID, GLANCEBOARD_SURFACE_ID, (options) =>
      createGlanceboardAppWindow(options, (section) => {
        void ctx.launchApp("settings", { section }).catch((error) => {
          ctx.appendLog(`settings launch failed: ${error}`);
        });
      })),
  glanceboard: {
    get size() {
      const layout = glanceLayout();
      return { width: layout.width, height: layout.height };
    },
    isEnabled: () => glanceboardEnabledSetting.get(),
    showOnTap: glanceShowOnTap,
    tapTimeoutMs: glanceTapTimeoutMs,
    tiltTimeoutMs: glanceTiltTimeoutMs,
    showOnHeadTilt: () => glanceShowOnHeadTiltSetting.get(),
    depth: glanceDepth,
    createBoard: (requestRender) => new GlanceBoard(requestRender),
  },
};

export default glanceboardApp;
