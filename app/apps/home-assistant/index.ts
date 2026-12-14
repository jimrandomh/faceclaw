import { type AppDefinition } from "../app-definition";
import { createHomeAppWindow, HOME_SURFACE_ID, HOME_WINDOW_ID } from "./home-app";

const homeAssistantApp: AppDefinition = {
  appId: "home-assistant",
  title: "Home",
  icon: "house",
  launch: (ctx) => ctx.launchInProcessApp(HOME_WINDOW_ID, HOME_SURFACE_ID, createHomeAppWindow),
};

export default homeAssistantApp;
