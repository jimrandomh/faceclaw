import { type AppDefinition } from "./app-definition";
import aiChatApp from "./ai-chat";
import launcherApp from "./launcher";
import timerApp from "./timer";
import calculatorApp from "./calculator";
import terminalApp from "./terminal";
import t3codeApp from "./t3code";
import filesApp from "./files";
import musicApp from "./music";
import nightscoutApp from "./nightscout";
import homeAssistantApp from "./home-assistant";
import healthApp from "./health";
import transcribeApp from "./transcribe";
import translateApp from "./translate";
import teleprompterApp from "./teleprompter";
import microphonesApp from "./microphones";
import notificationsApp from "./notifications";
import calendarApp from "./calendar";
import weatherApp from "./weather";
import navigateApp from "./navigate";
import compassApp from "./compass";
import roamApp from "./roam";
import blocksApp from "./blocks";
import minesweeperApp from "./minesweeper";
import freecellApp from "./freecell";
import pinballApp from "./pinball";
import flappyApp from "./flappy";
import developerApp from "./developer";
import evenhubApp from "./evenhub";
import glanceboardApp from "./glanceboard";
import settingsApp from "./settings";
import onboardingApp from "./onboarding";

/**
 * Every app, in launcher-grid order (the launcher itself is first but hidden
 * from the grid). The sole registry: the controller, launcher, and assistant
 * tools all discover apps here.
 */
export const ALL_APPS: readonly AppDefinition[] = [
  launcherApp,
  aiChatApp,
  timerApp,
  calculatorApp,
  terminalApp,
  t3codeApp,
  filesApp,
  musicApp,
  nightscoutApp,
  homeAssistantApp,
  healthApp,
  transcribeApp,
  translateApp,
  teleprompterApp,
  microphonesApp,
  notificationsApp,
  calendarApp,
  weatherApp,
  navigateApp,
  compassApp,
  roamApp,
  blocksApp,
  minesweeperApp,
  freecellApp,
  pinballApp,
  flappyApp,
  developerApp,
  evenhubApp,
  glanceboardApp,
  settingsApp,
  onboardingApp,
];
