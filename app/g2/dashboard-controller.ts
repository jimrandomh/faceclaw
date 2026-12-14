import { startRemoteInput } from "../remote/service";
import { acceptInput, resetRingInputFilter } from "../ui/input-monitor";
import { Application, Dialogs, ImageSource } from "@nativescript/core";
import { DISPLAY_WAKE_PLAIN_EVENT, EvenAIStatus, EvenAIStatusName, EventSourceType, EventSourceTypeName, OsEventTypeList, OsEventTypeName, WatchGestureType, WatchGestureTypeName } from "./events";
import { isValidMacAddress, loadDeviceAddresses } from "./device-addresses";
import {
  ensureBlePermissions,
  ensureVoicePermissions,
  hasMicrophonePermission,
  requestMicrophonePermission,
} from "./android-permissions";
import { FaceclawCommunicatorBridge, type RawInputEvent } from "../native/faceclaw-communicator";
import * as frameTimings from "../native/frame-timings";
import { startForegroundNotification, stopForegroundNotification, updateForegroundNotification } from "../native/foreground-service";
import { mediaControllerBridge } from "../native/media-controller";
import { nightscoutBridge } from "../native/nightscout-bridge";
import { weatherBridge } from "../native/weather";
import { ALL_NOTIFICATIONS, onAndroidNotificationPosted, onAndroidNotificationRemoved, readActiveNotifications } from "../native/notification-icons";
import { watchNotificationListenerBinding } from "../native/notification-access";
import { openEvenAppSettings, readEvenAppNotificationState } from "../native/even-app-conflict";
import { setGlassesRingLink } from "../native/ring-status";
import { directRingRole, handRingBackToGlassesIfNeeded, noteRingSessionMode } from "./ring-connection";
import { applyGlanceAngle, glassesHeadUpTrigger, syncGlanceAngleOriginal } from "./head-angle";
import { glanceAngleTriggerDegrees, glanceTapTimeoutMs } from "../apps/glanceboard/glanceboard-settings";
import { GLANCE_TILT_MAX_MS, glanceTiltMaxMs } from "./glance-state";
import { grayImageToPreviewSource } from "../native/gray-image-preview";
import { firmwareIncompatibilityMessage, hasCompatibleFirmware } from "./firmware-compat";
import { keyboardService } from "./keyboard/service";
import type { KeyEvent } from "./keyboard/keys";
import { hasExtractedEvenHubFonts } from "./firmware-builder";
import { isHaltedSessionPhase, resumeAutoReconnect, suppressAutoReconnect } from "./reconnect-policy";
import { WearRemote, type WearRemoteInputKind } from "./wear-remote";
import {
  listenForNeuralBandActions,
  listenForNeuralBandHandwriting,
  listenForNeuralBandPointer,
  neuralBandNativeModes,
  type NeuralBandAction,
} from "../native/neural-band";
import {
  focusedNeuralBandSearchTarget,
  neuralBandCursorPlane,
  NeuralBandModalities,
  type NeuralBandCursor,
} from "./neural-band-modalities";

/** Who a synthetic (non-firmware) input stands for. */
type SyntheticInputOrigin = "ring" | "watch";
type NeuralBandNavigationAction = Exclude<NeuralBandAction, "index-double" | "index-triple" | "pointer-off" | "session-ended">;
type DashboardInputEvent = RawInputEvent | { kind: "neural-band"; action: NeuralBandNavigationAction; frameId: number };

function neuralBandInputType(action: NeuralBandNavigationAction) {
  switch (action) {
    case "select": return "click";
    // The Band's thumb scroll follows the current axis of the focused menu.
    case "swipe-left":
    case "dial-up": return "scroll-up";
    case "swipe-right":
    case "dial-down": return "scroll-down";
    default: return action;
  }
}

/** Gestures the phone's mirror view reports (see handleMirrorTouch). */
export type MirrorTouchKind =
  | "tap"
  | "double-tap"
  | "long-press"
  | "swipe-up"
  | "swipe-down"
  | "swipe-left"
  | "swipe-right";

/**
 * What a touch on the mirror other than a tap means while the display is
 * on. A hold opens the context menu, so it is the context-menu gesture
 * (tap-then-hold) rather than the long press, which Settings > Gestures may
 * give to voice input.
 */
const MIRROR_TOUCH_GESTURES: Record<Exclude<MirrorTouchKind, "tap">, WearRemoteInputKind> = {
  "double-tap": "double-click",
  "long-press": "short-then-long-press",
  "swipe-up": "swipe-up",
  "swipe-down": "swipe-down",
  "swipe-left": "swipe-left",
  "swipe-right": "swipe-right",
};
import { GlanceHost } from "./glance-host";
import { wakeGestureDestination } from "../ui/wake-gesture-settings";
import { mirrorToPanelFraction, phonePreviewCrop } from "./phone-preview-crop";
import { type GlanceEvent } from "./glance-state";
import { isPreviewOnlyMode } from "../phone-ui/onboarding-state";
import { claimGlassesOnboardingAutoLaunch, ONBOARDING_APP_ID } from "../apps/onboarding/onboarding-progress";
import { beginRenderPass, endRenderPass } from "../util/render-freshness";
import { VoiceReplay, voiceControlBridge } from "../native/voice-control";
import { voiceActivity } from "../ui/shell/voice-activity";
import { GrayImage } from "../graphics/image";
import { flattenPlanesWithDraws, planesFingerprint, type Plane } from "../graphics/plane";
import { prepareFrameDraws } from "../graphics/glyph-wire";
import { createLockScreenImage, LOCK_SCREEN_SURFACE_ID } from "./lock-screen";
import { rawInputEventToInputEvent, shell, type ShellInputOutcome } from "../ui/shell/shell";
import { NotificationPopupDelay, notificationPopupDelayMs } from "../ui/shell/notification-popup-delay";
import { makeInputEvent, type InputEvent } from "../ui/gestures";
import { registerSystemTools } from "../assistant/system-tools";
import { updateGlassesPresence } from "./glasses-presence";
import { timerEngine } from "../apps/timer/timer-engine";
import { registerNavigateTools } from "../assistant/navigate-tools";
import { registerRoamTools } from "../assistant/roam-tools";
import { syncAssistantBridge } from "../assistant/bridge-sync";
import { registerWindowTools } from "../assistant/window-tools";
import { WorkerAppHost } from "../ui/shell/worker-window";
import { ALL_APPS } from "../apps/all-apps";
import { type AppContext, type AppDefinition, type AppLaunchParams, type TextEditorHost } from "../apps/app-definition";
import { type InProcessAppOptions, type InProcessWindow } from "../ui/shell/in-process-window";
import { loadPersistedOpenApps, savePersistedOpenApps } from "../ui/shell/open-apps-persistence";
import { appViewportRect, isOnSwitcherEdge, screenHeight, screenWidth, sidebarStripVisible, windowEdges, type ScreenRect, type WindowHeightMode } from "../ui/shell/geometry";
import { sameEdges } from "../ui/viewport";
import { LayerStack, type ContinuousCaptureOptions, type LayerActions, type MicCount, type TextSettingsEditToggle, type TranscriptionChoice } from "../ui/layers";
import { type KeyboardInputSession } from "../ui/shell/keyboard-input";
import { appSwitcherPositionSetting, glassesModelName, glassesTypeSetting, statusBarPositionSetting, statusBarVisibilitySetting, windowBorderSetting, getBrightnessPreferences, displayLayoutSetting, navigateDisplayLayoutSetting, terminalDisplayLayoutSetting, elevenLabsApiKeySetting, getStringSettingById, openAiApiKeySetting, nightscoutApiTokenSetting, firmwareDebugFlagsSetting, whisperServerApiKeySetting, whisperServerLanguageSetting, whisperServerModelSetting, whisperServerUrlSetting, lockScreenEnabledSetting, nightscoutSiteUrlSetting, onAnySettingChanged, previewColorSetting, effectiveRingConnectionMode, type RingConnectionMode, saveRecordingSetting, sonioxApiKeySetting, screenTimeoutSetting, screenTimeoutSettingToMs, shouldPopUpNewNotification, suspendEvenHubWhenScreenOffSetting, voiceProviderSetting, wakeWordActionSetting, type ConfigSettingString } from "../ui/dashboard-settings";
import { isIgnoringBatteryOptimizations, requestIgnoreBatteryOptimizations } from "../native/battery-optimization";
import {
  getInstalledEvenHubAppById,
  installedEvenHubPackageId,
  uninstallEvenHubPackage,
} from "../apps/evenhub/installed-apps";
import {
  closeRunningPackage,
  launchInstalledPackage,
  onPhoneShownChanged,
  phoneUiButton,
  showOnPhone as showEvenHubPhoneUi,
  type PhoneUiButton,
} from "../apps/evenhub/manager";
import { launchEvenHubCard, openEvenHubStoreForPackage } from "../apps/evenhub";
import { installedEvenCardApp } from "../apps/evenhub/widget/cards";
import { createNotificationsAppWindow, NOTIFICATIONS_SURFACE_ID, NOTIFICATIONS_WINDOW_ID } from "../apps/notifications/notifications-app";
import { isInstalledPackagePresent } from "../apps/evenhub/updates";
import { wearerVerificationOptions } from "../apps/microphones/speakers";
import { micSession } from "../apps/microphones/mic-session";
import { micArrayCaptureConfig, micControlSupported } from "../apps/microphones/mic-control";
import { encodeMicControl } from "../apps/microphones/mic-protocol";
import {
  chargingPreviewMessage,
  glassesPadStatus,
  type GlassesDisplayState,
  type GlassesPadStatus,
} from "./glasses-display-state";
import { PreviewDisplayTarget, type DisplayTarget } from "../native/preview-display";

type ConnectionPhase = "disconnected" | "connecting" | "connected" | "charging" | "disconnecting";

export type DashboardSnapshot = {
  phase: ConnectionPhase;
  status: string;
  displayPreview: ImageSource | null;
  /**
   * When non-empty, the phone UI shows this instead of the display preview:
   * the preview would be a black rectangle indistinguishable from dead
   * glasses, and this says which harmless thing is actually going on.
   */
  displayPreviewMessage: string;
  activeTextSettingId: string | null;
  activeTextEditorTitle: string;
  activeTextSettingTitle: string;
  activeTextSettingValue: string;
  activeTextSettingInputKind: "text" | "email" | "password";
  secondaryTextSettingId: string | null;
  secondaryTextSettingTitle: string;
  secondaryTextSettingValue: string;
  secondaryTextSettingInputKind: "text" | "email" | "password";
  activeTextEditorToggleLabel: string;
  activeTextEditorToggleValue: boolean;
  activeTextEditorToggleVisible: boolean;
  /**
   * The keyboard dialog is open (opened by the phone's keyboard button): the
   * phone shows its typing panel, driven by keyboardInputSession.
   */
  keyboardInputActive: boolean;
  evenAppConflictMessage: string;
  evenAppConflictWarningVisible: boolean;
  firmwareWarningMessage: string;
  firmwareWarningVisible: boolean;
  screenRecordingActive: boolean;
  batteryOptimizationWarningVisible: boolean;
  fontsMissingWarningVisible: boolean;
  /** Why the phone may fail to ring for a set alarm; "" when nothing is wrong or armed. */
  alarmReliabilityMessage: string;
  /**
   * True while the headless preview display is standing in for a glasses
   * connection (preview-only mode): the mirror is live and interactive, but
   * nothing is paired, so "Disconnected" would be the wrong label.
   */
  previewMode: boolean;
  /**
   * The foreground glasses window's EvenHub phone UI, when it can be opened
   * (the app-icon button under the mirror); null otherwise.
   */
  evenHubPhoneUi: PhoneUiButton | null;
};

type DashboardListener = (snapshot: DashboardSnapshot) => void;

// The shell chrome (sidebar + top bar + overlays) composites above all app
// window surfaces with color-key transparency.
const SHELL_SURFACE_ID = "shell";
/** The shell chrome composites above every window surface (zOrder 0). */
const SHELL_SURFACE_Z_ORDER = 1;
// Top-bar clock refresh; the phone-side preview polls the Java composite so
// it reflects every app (including worker apps the TS side never renders).
const SHELL_REFRESH_INTERVAL_MS = 60_000;
// Safety-net poll only; the preview is event-driven (every composited frame
// schedules a refresh), so this just covers anything that slips through.
const PREVIEW_INTERVAL_MS = 1_000;
const SCREEN_TIMEOUT_CHECK_MS = 1_000;
// voiceActivity holder for continuous capture (Transcribe, Calculator's
// continuous mode, the Teleprompter reader).
const CONTINUOUS_CAPTURE_HOLDER = "continuous-capture";
// The lock screen is a short notice, not something to read at leisure; it
// ignores the screen-timeout setting (including "never").
const LOCK_SCREEN_TIMEOUT_MS = 15_000;
const EVENHUB_SCREEN_OFF_SUSPEND_DELAY_MS = 5_000;
const EVENHUB_WAKE_READY_TIMEOUT_MS = 4_500;
const FOREGROUND_NOTIFICATION_MIN_UPDATE_MS = 30_000;
const FRAME_TRANSMIT_BACKPRESSURE_TIMEOUT_MS = 6_000;
// Preview refresh floor. Refreshes are scheduled per composited frame with a
// trailing update, so the mirror tracks the glasses within this bound instead
// of the old 1s poll (which lagged up to two polls behind).
const CONNECTED_PREVIEW_MIN_UPDATE_MS = 150;
// How often a screen recording is offered a composite. Only recordings without
// replayable Bluetooth messages (preview-only mode) keep them; per-frame
// captures would balloon those.
const RECORDING_MIN_CAPTURE_MS = 1_000;
// Below this, a disconnect is more likely a flat battery than a BLE problem.
const LOW_BATTERY_PERCENT = 5;
const EVEN_APP_DETECTED_MESSAGE =
  "The Even Realities app appears to be running. If Faceclaw has trouble connecting, open its app settings and force stop it.";

// The launcher grid's app list for the paired glasses; also fixes the app ids apps.launch accepts.
const launchableApps = () => ALL_APPS.filter((app) => app.showInLauncher !== false && app.isSupported?.() !== false);

/**
 * The global settings window viewport sizes depend on: the paired glasses'
 * screen, the display mode's size (a band's position only moves windows), whether the app switcher
 * takes width beside windows, height below them or neither (a popup), and
 * the chrome rows each window loses to it: below them, whether the status
 * bar joins the row (dropping the top bar, for the window frame's top row
 * if it has a frame); with a popup, whether the status bar keeps rows of its
 * own and the window frame (where the status bar goes only moves windows).
 */
function viewportSizesKey(): string {
  const position = appSwitcherPositionSetting.get();
  const statusBar = statusBarPositionSetting.get();
  const framed = windowBorderSetting.get() === "all";
  const switcher = position === "bottom" ? `row|${statusBar}|${statusBar === "bottom" && framed}`
    : position === "popup" ? `popup|${statusBarVisibilitySetting.get()}|${framed}`
    : "strip";
  const layout = displayLayoutSetting.get();
  return `${screenWidth()}x${screenHeight()}|${layout.startsWith("band-") ? "band" : layout}|${switcher}`;
}

/** The global settings that move window surfaces without resizing them. */
function windowPlacementKey(): string {
  return `${displayLayoutSetting.get()}|${appSwitcherPositionSetting.get()}|${statusBarPositionSetting.get()}`;
}

function createInitialDisplayPreview(): ImageSource | null {
  return grayImageToPreviewSource(new GrayImage(screenWidth(), screenHeight(), 0));
}

/** Echo the controller's appendLog() trace to the console. */
const VERBOSE_CONTROLLER_LOG = false;

function formatTimestamp(date: Date): string {
  return date.toISOString().slice(11, 23);
}

function eventName(eventType: number): string {
  return OsEventTypeName[eventType] ?? `UNKNOWN_${eventType}`;
}

/**
 * Event-type label for logs. "even-ai" frames carry eEvenAIStatus, not an
 * OsEventTypeList value, so naming them with the OS table would be wrong
 * (status 1 would read as "SCROLL_TOP_EVENT").
 */
function eventLabel(kind: string, eventType: number): string {
  if (kind === "even-ai") {
    return EvenAIStatusName[eventType] ?? `EVEN_AI_UNKNOWN_${eventType}`;
  }
  if (kind === "watch-gesture") {
    return WatchGestureTypeName[eventType] ?? `WATCH_UNKNOWN_${eventType}`;
  }
  return eventName(eventType);
}

function sourceName(eventSource: number): string {
  return EventSourceTypeName[eventSource] ?? `SOURCE_${eventSource}`;
}

class DashboardController {
  private phase: ConnectionPhase = "disconnected";
  private status = "Disconnected.";
  private activeTextSettings: ConfigSettingString[] = [];
  private activeTextEditorTitle = "";
  private activeTextEditorOnFinish: (() => void) | null = null;
  /**
   * The caller's cancel callback. LayerActions has always declared this fifth
   * parameter, but neither the wiring below nor startTextSettingsEdit accepted
   * it, so it was dropped silently -- a 4-parameter function is assignable to a
   * 5-parameter type, so nothing failed to compile. A caller that tracks its own
   * "editor is open" state therefore had no way to learn the editor closed.
   */
  private activeTextEditorOnCancel: (() => void) | null = null;
  private activeTextEditorToggle: TextSettingsEditToggle | null = null;
  /**
   * The active settings' values (and the toggle's) when the edit began. The
   * phone fields write through on every keystroke, so this is what the
   * editor's Cancel button puts back.
   */
  private activeTextSettingOriginalValues: string[] = [];
  private activeTextEditorToggleOriginalValue = false;
  private evenNotificationActive = false;
  private evenAppConflictMessage = "";
  private firmwareWarningMessage = "";
  private batteryOptimizationWarningVisible = false;
  private fontsMissingWarningVisible = false;
  private alarmReliabilityMessage = "";
  // Sticky positive: the extracted-font file doesn't vanish mid-session, so a
  // successful check spares later refreshes the file read and JSON parse.
  private extractedFontsConfirmed = false;
  private screenRecordingActive = false;
  private displayPreview: ImageSource | null = createInitialDisplayPreview();
  /** The screen area displayPreview shows (Preview scaling), or null for the whole panel. */
  private displayPreviewCrop: ScreenRect | null = null;
  private silentMode = false;
  // Brightness value last pushed to the glasses; see pushBrightness.
  private lastPushedBrightness: string | null = null;
  // Last battery level the glasses reported, kept across disconnects so a
  // drop-off right after a low reading can be explained as a flat battery.
  private lastHeadsetBattery: number | null = null;
  private readonly listeners = new Set<DashboardListener>();

  private communicator: FaceclawCommunicatorBridge | null = null;
  // Headless stand-in for the compositor when no glasses are paired
  // (preview-only mode); a real connection always outranks it. See `display`.
  private previewTarget: PreviewDisplayTarget | null = null;
  private shellRefreshTimer: ReturnType<typeof setInterval> | null = null;
  private previewTimer: ReturnType<typeof setInterval> | null = null;
  private screenTimeoutTimer: ReturnType<typeof setInterval> | null = null;
  private evenHubSuspendTimer: ReturnType<typeof setTimeout> | null = null;
  private evenHubSessionSuspended = false;
  /**
   * The Glanceboard: the alternate sleep-time display, on its own surface
   * above the shell. Fed sleep-time input from handleInputEvent; it uses the
   * same wake barrier as the shell and hands the compositor back to the
   * screen-off path when it hides.
   */
  private readonly glance = new GlanceHost({
    getDisplay: () => this.display,
    getProvider: () => ALL_APPS.find((app) => app.glanceboard)?.glanceboard ?? null,
    showsOnWakeGesture: (gesture) => wakeGestureDestination(gesture) === "glanceboard",
    canShow: () => (this.phase === "connected" || this.isPreviewDisplayActive()) && !this.glassesLocked,
    ensureSessionActive: (frameId) => this.ensureEvenHubSessionActive(frameId),
    onHiddenWhileAsleep: () => {
      if (!shell.isScreenOn()) this.handleScreenStateChanged(false);
    },
    onVisibilityChanged: () => {
      this.schedulePreviewUpdate();
      this.emit();
    },
    appendLog: (message) => this.appendLog(message),
  });
  private evenHubResumePromise: Promise<boolean> | null = null;
  /** Faceclaw's firmware at the required revision reported in; its extensions can be used. */
  private customFirmwareConfirmed = false;
  private lastGlanceAngleDegrees = glanceAngleTriggerDegrees();
  private faceclawWakeLeaseState: boolean | null = null;
  /** Ring connection mode the current session was started with (it applies per connection). */
  private ringModeAtConnect: RingConnectionMode = "glasses";
  private glassesWorn: boolean | null = null;
  /** Put on while charging: Java reconnects on that, and the wake waits for the new session. */
  private wakeAfterChargingReconnect = false;
  private phoneLocked = false;
  private glassesLocked = false;
  // Wear OS watch remote; constructed last so it sees a fully wired shell.
  private wearRemote: WearRemote | null = null;
  private lockSurfaceConfigured = false;
  private lastLockScreenEnabled = lockScreenEnabledSetting.get();
  private offState: (() => void) | null = null;
  private offRing: (() => void) | null = null;
  private offBattery: (() => void) | null = null;
  private offCaseBattery: (() => void) | null = null;
  private offSilentMode: (() => void) | null = null;
  private offWearState: (() => void) | null = null;
  private offPhoneLockState: (() => void) | null = null;
  private offEvenAppConflict: (() => void) | null = null;
  private offFrameMetrics: (() => void) | null = null;
  private offPreviewAnimation: (() => void) | null = null;
  private offFirmwareInfo: (() => void) | null = null;
  private offVoiceStatus: (() => void) | null = null;
  private offAndroidNotification: (() => void) | null = null;
  private offAndroidNotificationRemoved: (() => void) | null = null;
  /** New notifications wait here briefly before popping up (see NotificationPopupDelay). */
  private readonly notificationPopups = new NotificationPopupDelay((notificationKey) => this.popUpAndroidNotification(notificationKey));
  private lastInput = "waiting...";
  private lastSys = "none yet";
  private shellRenderInProgress = false;
  private shellRenderQueued = false;
  /** Input frame that requested the next shell render; see requestShellRender. */
  private pendingShellRenderCauseFrameId = 0;
  private nextShellRenderWantsFreshData = false;
  /** The under-shell dim last sent to the display (see Shell.underlayDim); 1 = none. */
  private appliedUnderlayDim = 1;
  // One shared worker per app hosts all its windows; spawned on first launch.
  private readonly appHosts = new Map<string, WorkerAppHost>();
  // The window hosting the on-glasses text-setting editor (the Settings app
  // registers itself); edit flows from the phone UI reach it through this.
  private textEditorHost: TextEditorHost | null = null;
  // The open keyboard dialog's session (see Shell.startKeyboardInput); the
  // phone's typing panel feeds it.
  private keyboardInput: KeyboardInputSession | null = null;
  private neuralBandCursor: NeuralBandCursor | null = null;
  private readonly neuralBandCursorKey = LayerStack.allocateShellKey();
  private readonly neuralBandModalities = new NeuralBandModalities({
    ...neuralBandNativeModes,
    bounds: () => ({ width: screenWidth(), height: screenHeight() }),
    writingTarget: () => focusedNeuralBandSearchTarget() ?? shell.focusedKeyboardInput(),
    noteActivity: () => shell.noteUserActivity(),
    pointerChanged: (cursor) => {
      this.neuralBandCursor = cursor;
      this.requestShellRender();
    },
    pointerClick: (x, y) => {
      void this.handlePanelTap(x, y, "neural-band").catch((error) => {
        this.appendLog(`Neural Band click failed: ${this.formatError(error)}`);
      });
    },
    pointerBack: () => {
      void this.handleNeuralBandAction("back").catch((error) => {
        this.appendLog(`Neural Band back failed: ${this.formatError(error)}`);
      });
    },
  });
  // Other in-process singleton apps, keyed by windowId.
  private readonly inProcessApps = new Map<string, InProcessWindow>();
  private sharedActions!: Omit<LayerActions, "requestRender">;
  private lastForegroundNotificationUpdateAtMs = 0;
  private lastConnectedPreviewUpdateAtMs = 0;
  // Saving the open-app list is gated until the one-time restore has run, so
  // the boot-time registry (just the launcher) never clobbers the saved list.
  private openAppsRestored = false;
  private suppressOpenAppsPersist = false;
  // connect() is a long sequence of awaits against this.communicator; the
  // halted-session disconnect must not tear that communicator down
  // underneath it, so it waits for this to clear.
  private connectRunning = false;
  private haltedDisconnectPending = false;

  constructor() {
    const sharedActions = {
      disconnect: () => this.disconnect(),
      startTextSettingEdit: (setting: ConfigSettingString) => this.startTextSettingEdit(setting),
      startTextSettingsEdit: (
        settings: readonly ConfigSettingString[],
        title: string,
        onFinish?: () => void,
        toggle?: TextSettingsEditToggle,
        onCancel?: () => void,
      ) => this.startTextSettingsEdit(settings, title, onFinish, toggle, onCancel),
      endTextSettingEdit: () => this.endTextSettingEdit(),
      startVoiceCapture: (endpointing = false) => this.startVoiceCapture(endpointing),
      stopVoiceCapture: () => this.stopVoiceCapture(),
      startContinuousVoiceCapture: (client: string, options?: ContinuousCaptureOptions) =>
        this.startContinuousVoiceCapture(client, options),
      stopContinuousVoiceCapture: (client: string) => this.stopContinuousVoiceCapture(client),
      openVoiceReplay: (path: string) => this.openVoiceReplay(path),
      playBuzzerSequence: (payload: Uint8Array) => this.playBuzzerSequence(payload),
    };
    this.sharedActions = sharedActions;
    // A held capture that ended by itself starts again with what a new
    // capture would get now (see FaceclawVoiceControlBridge.handleCaptureDied).
    voiceControlBridge.setRestartOptions(() =>
      this.canCaptureVoice() ? this.voiceCaptureOptions(this.communicator) : null,
    );
    // The always-available assistant tools (calendar, media, notifications,
    // glasses state) register once at startup, independent of any connection.
    registerSystemTools();
    // nav.* tools launch the Navigate app on demand, so they need launchApp.
    registerNavigateTools((appId) => this.launchApp(appId));
    // roam.* tools launch the Roam app on demand likewise.
    registerRoamTools((appId) => this.launchApp(appId));
    // apps.* tools mirror the launcher grid and sidebar (launch, focus, close).
    registerWindowTools({
      apps: launchableApps,
      launchApp: (appId) => this.launchApp(appId),
      requestShellRender: () => this.requestShellRender(),
    });
    // The main page's EvenHub phone-UI button hides while that UI is showing.
    onPhoneShownChanged(() => this.emit());
    shell.configure({
      actions: {
        ...sharedActions,
        // Shell overlays (voice dialog, notification modals) live on the shell
        // surface, so their repaints go through the shell render path.
        requestRender: () => this.requestShellRender(),
      },
      getScreenTimeoutMs: () =>
        this.glassesLocked ? LOCK_SCREEN_TIMEOUT_MS : screenTimeoutSettingToMs(screenTimeoutSetting.get()),
      requestShellRender: () => this.requestShellRender(),
      prepareVoiceCapture: () => this.prepareVoiceCapture(),
      onKeyboardInputChanged: (session) => {
        this.keyboardInput = session;
        this.neuralBandModalities.syncFocus();
        this.emit();
      },
      onWindowsChanged: () => {
        this.persistOpenApps();
        // The foreground title is mirrored on both remote-control faces.
        this.emit();
      },
      openNotificationsWindow: () =>
        this.openInProcessAppInBackground(NOTIFICATIONS_WINDOW_ID, NOTIFICATIONS_SURFACE_ID,
          (options) => createNotificationsAppWindow(options, (section) => this.openSettings(section))),
      onSwitcherBarHeightChanged: () => this.applySwitcherBarHeight(),
      onScreenStateChanged: (on) => {
        // Any wake of the regular UI replaces a showing Glanceboard.
        if (on) this.glance.dismiss();
        else this.resetNeuralBandInput();
        this.handleScreenStateChanged(on);
        if (on) this.requestShellRender();
        if (on) keyboardService.retryNow();
        this.emit();
      },
    });
    // Boot hooks register windows that exist from startup (the launcher,
    // pinned first in the sidebar and the boot foreground).
    for (const app of ALL_APPS) {
      app.boot?.(this.buildAppContext(app));
    }
    timerEngine.onChange(() => this.refreshAlarmReliabilityWarning());
    this.offAndroidNotification = onAndroidNotificationPosted((notificationKey) => this.handleAndroidNotificationPosted(notificationKey));
    this.offAndroidNotificationRemoved = onAndroidNotificationRemoved((notificationKey) => this.handleAndroidNotificationRemoved(notificationKey));
    watchNotificationListenerBinding();
    readActiveNotifications(ALL_NOTIFICATIONS);
    // Settings toggled from the glasses can change what the phone UI shows
    // (e.g. the text-setting editor), so re-emit the snapshot on any change.
    onAnySettingChanged(() => {
      this.emit();
      // Apply a firmware-debug-flags toggle live while connected (Java dedups).
      this.pushFirmwareDebugFlags();
      this.pushBrightness();
      this.syncEvenHubScreenOffSetting();
      this.syncVoiceWake();
      // Display mode size first: a reflow repositions every surface too, so
      // the band-position check after it then has nothing left to do.
      const resized = this.applyDisplayModeIfChanged();
      this.applyVerticalPositionIfChanged();
      const appsResized = this.applyAppLayoutsIfChanged();
      // Either reflow hands windows their new edges along with their size.
      if (!resized && !appsResized) this.applyWindowEdgesIfChanged();
      syncAssistantBridge();
      this.syncLockScreenSettingIfChanged();
      this.applyGlanceAngleIfChanged();
      this.syncContinuousRecording();
      // A Preview color or scaling change should show on the mirror at once,
      // not at the next composited frame (cheap: floor-limited, dedup'd on
      // the Java side).
      this.schedulePreviewUpdate();
    });
    // Connect to the external agent bridge at boot if configured; the
    // connection stays up (with re-dial) so proactive tool calls work
    // outside voice turns.
    syncAssistantBridge();
    // The watch drives the same synthetic-input path as the phone UI's test
    // buttons, plus app/window/lock commands; it mirrors the state below.
    startRemoteInput({
      ready: () => this.phase === "connected" || this.phase === "charging",
      locked: () => this.glassesLocked,
      input: (gesture, source) => this.injectSyntheticRingInput(gesture, source),
      acceptsText: () => !!shell.foregroundWindow()?.receiveTextInput,
      text: (text, submit) => { if (!shell.isScreenOn()) shell.wake("window"); shell.sendTextToForegroundWindow(text, { submit }); this.requestShellRender(); },
      assistantAvailable: () => shell.isAssistantAvailable(),
      assistant: text => shell.sendToAssistant(text),
    });
    listenForNeuralBandActions((action) => {
      void this.handleNeuralBandAction(action).catch((error) => {
        this.appendLog(`Neural Band input failed: ${this.formatError(error)}`);
      });
    });
    listenForNeuralBandPointer((records) => {
      if (this.canUseNeuralBandModalities()) this.neuralBandModalities.onPointer(records);
    });
    listenForNeuralBandHandwriting((event) => {
      if (this.canUseNeuralBandModalities()) this.neuralBandModalities.onHandwriting(event);
    });
    // A keyboard paired through the glasses (CFW keyboard bridge). The
    // service decides what each key means (app/g2/keyboard/key-router.ts);
    // this is how it reaches the display and the input pipeline.
    keyboardService.setHost({
      ready: () => this.phase === "connected",
      locked: () => this.glassesLocked,
      wake: () => {
        void this.handleInputEvent({
          kind: "display-wake",
          containerName: "",
          // A key is no wake gesture: it wakes the regular UI whatever a double tap is set to.
          eventType: DISPLAY_WAKE_PLAIN_EVENT,
          eventSource: EventSourceType.TOUCH_EVENT_FORM_DUMMY_NULL,
          systemExitReasonCode: 0,
          frameId: 0,
        }).catch((error) => this.appendLog(`keyboard wake failed: ${this.formatError(error)}`));
      },
      gesture: (gesture, origin) => this.injectSyntheticRingInput(gesture, origin),
      log: (line) => this.appendLog(line),
      // A keyboard that is switched off would otherwise keep the glasses'
      // radio looking for it around the clock. One still connected when the
      // display sleeps stays connected, and its next key wakes the display.
      shouldReconnect: () => this.phase === "connected" && shell.isScreenOn(),
    });
    this.wearRemote = new WearRemote({
      apps: launchableApps,
      injectInput: (kind) => this.injectSyntheticRingInput(kind, "watch"),
      launchApp: (appId) => this.launchApp(appId),
      connect: () => this.connect(),
      disconnect: () => this.disconnect(),
      setGlassesLocked: (locked, reason) => this.setGlassesLocked(locked, reason),
      requestShellRender: () => this.requestShellRender(),
      getState: () => ({
        phase: this.phase,
        status: this.status,
        glassesLocked: this.glassesLocked,
        glassesWorn: this.glassesWorn,
        silentMode: this.silentMode,
        lastHeadsetBattery: this.lastHeadsetBattery,
      }),
      appendLog: (line) => this.appendLog(line),
    });
  }

  // Band position changes (and moving the app switcher between the left
  // and right edges, or a popup switcher's status bar between the top and
  // bottom) move every window surface and the chrome that aligns with them;
  // the values are tracked so unrelated setting changes don't trigger a full
  // reposition.
  private lastWindowPlacement = windowPlacementKey();

  private lastViewportSizes = viewportSizesKey();

  /**
   * Display mode size changed (Settings > Display, or the phone page's picker),
   * or the app switcher or its chrome changed what windows lose to them
   * (see viewportSizesKey): every window's viewport size changes. In-process windows re-measure in place; workers
   * that support resizing receive the new viewport. Other worker windows are
   * closed and launched again at the new size.
   */
  private applyDisplayModeIfChanged(): boolean {
    const sizes = viewportSizesKey();
    if (sizes === this.lastViewportSizes) return false;
    this.lastViewportSizes = sizes;
    // The reflow below reconfigures every surface, covering any move too.
    this.lastWindowPlacement = windowPlacementKey();
    this.appendLog(`display layout: ${sizes}`);
    const foregroundWindowId = shell.foregroundWindow()?.windowId;
    void (async () => {
      const relaunch: string[] = [];
      for (const window of Array.from(shell.getWindows())) {
        if (window.relayout) {
          window.relayout();
          await this.configureWindowSurface(
            window.surfaceId,
            this.isForegroundWindow(window.windowId),
            window.heightMode,
          );
        } else if (window.closeable) {
          relaunch.push(window.appId);
          shell.closeWindow(window.windowId);
        }
      }
      for (const appId of relaunch) {
        await this.launchApp(appId);
      }
      if (foregroundWindowId && shell.getWindows().some((w) => w.windowId === foregroundWindowId)) {
        shell.focusWindow(foregroundWindowId);
      }
      shell.foregroundWindow()?.requestRender();
      this.requestShellRender();
    })().catch((error) => {
      this.appendLog(`display mode change failed: ${this.formatError(error)}`);
    });
    return true;
  }

  /**
   * A setting changed what some windows' edges touch (geometry.ts
   * windowEdges: a border line, or blank space) without resizing them, as
   * the Border setting does under a top status bar: those windows lay out
   * again with the padding their new edges suggest. Their surfaces stay as
   * they are.
   */
  private applyWindowEdgesIfChanged(): void {
    for (const window of Array.from(shell.getWindows())) {
      const laidOut = window.layoutSize?.();
      if (!laidOut || !window.relayout || sameEdges(laidOut.edges, windowEdges(window.appId))) continue;
      window.relayout();
    }
  }

  /**
   * The bottom switcher's layout changed its height (shell.ts
   * onSwitcherBarHeightChanged): window bands move where the slack under
   * them runs out, and full-height windows resize; the rest stay as they
   * are. Windows that can't resize keep the surface they have, the switcher
   * covering any of it that it now overlaps, rather than being relaunched
   * for it.
   *
   * A window is judged by its own size as well as its surface's rect: other
   * paths (connect, a launch) configure surfaces from the geometry without
   * resizing windows, so a window laid out before the row's height was known
   * (restored at startup, at the default height) can sit behind a surface
   * that already matches, and its frames would not fit it.
   */
  private applySwitcherBarHeight(): void {
    void (async () => {
      for (const window of Array.from(shell.getWindows())) {
        if (!window.relayout) continue;
        const rect = appViewportRect(window.heightMode, window.appId);
        const size = window.layoutSize?.();
        const resized = !!size && (size.width !== rect.width || size.height !== rect.height);
        if (!resized && this.windowSurfaceRects.get(window.surfaceId) === JSON.stringify(rect)) continue;
        try {
          window.relayout();
          await this.configureWindowSurface(window.surfaceId, this.isForegroundWindow(window.windowId), window.heightMode);
        } catch (error) {
          // The rest still need to follow the row.
          this.appendLog(`switcher height change failed for ${window.windowId}: ${this.formatError(error)}`);
        }
      }
      shell.foregroundWindow()?.requestRender();
      this.requestShellRender();
    })().catch((error) => {
      this.appendLog(`switcher height change failed: ${this.formatError(error)}`);
    });
  }

  private lastAppLayouts = this.appLayouts();

  private appLayouts(): Record<string, string> {
    return {
      navigate: navigateDisplayLayoutSetting.get(),
      terminal: terminalDisplayLayoutSetting.get(),
    };
  }

  private applyAppLayoutsIfChanged(): boolean {
    const layouts = this.appLayouts();
    const changed = Object.keys(layouts).filter((appId) => layouts[appId] !== this.lastAppLayouts[appId]);
    if (!changed.length) return false;
    this.lastAppLayouts = layouts;
    void (async () => {
      for (const window of Array.from(shell.getWindows())) {
        if (!changed.includes(window.appId)) continue;
        await this.configureWindowSurface(window.surfaceId, this.isForegroundWindow(window.windowId), window.heightMode);
        window.relayout?.();
      }
      shell.foregroundWindow()?.requestRender();
      this.requestShellRender();
    })().catch((error) => this.appendLog(`app layout change failed: ${this.formatError(error)}`));
    return true;
  }

  private applyVerticalPositionIfChanged(): void {
    const placement = windowPlacementKey();
    if (placement === this.lastWindowPlacement) return;
    this.lastWindowPlacement = placement;
    void (async () => {
      for (const window of shell.getWindows()) {
        await this.configureWindowSurface(
          window.surfaceId,
          this.isForegroundWindow(window.windowId),
          window.heightMode,
        );
      }
      // Repaint after the surfaces have moved: window content is unchanged
      // but the moved surfaces need a recomposite, and the chrome band moved.
      shell.foregroundWindow()?.requestRender();
      this.requestShellRender();
    })().catch((error) => {
      this.appendLog(`vertical reposition failed: ${this.formatError(error)}`);
    });
  }

  private handleScreenStateChanged(on: boolean): void {
    if (on) {
      this.cancelEvenHubSuspendTimer();
      void this.ensureEvenHubSessionActive().catch((error) => {
        this.appendLog(`screen wake failed: ${this.formatError(error)}`);
      });
      return;
    }

    const communicator = this.communicator;
    if (communicator) {
      // Blanking is a compositor-level flag so worker-window surfaces go dark
      // too; retained state survives while the EvenHub page is absent.
      void (async () => {
        await communicator.setScreenBlanked(true);
        await communicator.setG2ScreenOn(false);
      })().catch((error) => {
        this.appendLog(`screen sleep failed: ${this.formatError(error)}`);
      });
      this.scheduleEvenHubSuspend();
      return;
    }
    const preview = this.previewTarget;
    if (!preview) return;
    // Preview mode: the mirror goes dark like the lens would; retained
    // surfaces survive for the next wake.
    void preview
      .setScreenBlanked(true)
      .then(() => this.schedulePreviewUpdate())
      .catch((error) => {
        this.appendLog(`preview screen sleep failed: ${this.formatError(error)}`);
      });
  }

  private syncLockScreenSettingIfChanged(): void {
    const enabled = lockScreenEnabledSetting.get();
    if (enabled === this.lastLockScreenEnabled) return;
    this.lastLockScreenEnabled = enabled;
    if (!enabled) {
      this.setGlassesLocked(false, "lock screen disabled");
      return;
    }
    if (this.phoneLocked && this.glassesWorn === false) {
      this.setGlassesLocked(true, "lock screen enabled while glasses are off-head");
    }
    this.ensureWearStateTracking();
  }

  private handleWearState(wearing: boolean): void {
    // Only an observed OFF_HEAD -> ON_HEAD transition counts as putting the
    // glasses on; the first snapshot of a session (null) is just the status.
    const putOn = wearing && this.glassesWorn === false;
    this.glassesWorn = wearing;
    updateGlassesPresence({ worn: wearing });
    this.appendLog(wearing ? "glasses wear state: ON_HEAD" : "glasses wear state: OFF_HEAD");
    this.wearRemote?.schedulePublish();
    if (!wearing && this.phoneLocked && lockScreenEnabledSetting.get()) {
      this.setGlassesLocked(true, "glasses removed while phone locked");
    }
    if (!wearing) this.wakeAfterChargingReconnect = false;
    if (putOn && this.phase === "charging") {
      // They can't be worn in the case, so charging is over even though no
      // battery poll has said so yet. Java reconnects on this same report
      // (the wake barrier needs the rebuilt session), so wake after that.
      this.wakeAfterChargingReconnect = true;
      this.appendLog("glasses put on while charging; waking after reconnect");
    } else if (putOn) {
      this.wakeForGlassesPutOn();
    }
  }

  /**
   * Putting the glasses on wakes the screen, like a double-tap would. While
   * locked that shows the lock-screen notice (which then times out on its
   * own short timer); otherwise it lands on the sidebar as a normal wake.
   */
  private wakeForGlassesPutOn(): void {
    if (this.phase !== "connected" || !this.communicator || shell.isScreenOn()) return;
    // wake() -> onScreenStateChanged(true) dismisses a showing Glanceboard,
    // runs the EvenHub wake barrier and repaints the shell.
    if (shell.wake("sidebar")) this.appendLog("screen woken: glasses put on");
  }

  /**
   * Finish a put-on that arrived while charging. Each arm reports "connected"
   * as it links, before the prelude; the ready session reports it again.
   */
  private maybeWakeAfterChargingReconnect(): void {
    if (!this.wakeAfterChargingReconnect || !this.communicator?.isSessionReady()) return;
    this.wakeAfterChargingReconnect = false;
    this.wakeForGlassesPutOn();
  }

  private handlePhoneLockState(locked: boolean): void {
    if (locked === this.phoneLocked) return;
    this.phoneLocked = locked;
    this.appendLog(`phone lock state: ${locked ? "locked" : "unlocked"}`);
    if (!locked) {
      this.setGlassesLocked(false, "phone unlocked");
    } else if (this.glassesWorn === false && lockScreenEnabledSetting.get()) {
      this.setGlassesLocked(true, "phone locked while glasses are off-head");
    }
  }

  private setGlassesLocked(locked: boolean, reason: string): void {
    if (locked === this.glassesLocked) return;
    this.glassesLocked = locked;
    if (locked) this.resetNeuralBandInput();
    this.appendLog(`glasses ${locked ? "locked" : "unlocked"}: ${reason}`);
    this.wearRemote?.schedulePublish();
    void this.syncLockSurface().catch((error) => {
      this.appendLog(`lock screen update failed: ${this.formatError(error)}`);
    });
  }

  private ensureWearStateTracking(): void {
    const communicator = this.communicator;
    // Charging counts: a session that starts in the case (firmware confirmed
    // only after charging mode began) needs the OFF_HEAD snapshot so that
    // putting the glasses on registers as a put-on.
    if (
      !lockScreenEnabledSetting.get() ||
      !this.customFirmwareConfirmed ||
      (this.phase !== "connected" && this.phase !== "charging") ||
      !communicator
    ) {
      return;
    }
    void communicator.enableWearDetectionAndRequestState().catch((error) => {
      this.appendLog(`wear detector setup failed: ${this.formatError(error)}`);
    });
  }

  private async configureLockSurface(communicator: FaceclawCommunicatorBridge): Promise<void> {
    await communicator.configureSurface(LOCK_SCREEN_SURFACE_ID, {
      x: 0,
      y: 0,
      width: screenWidth(),
      height: screenHeight(),
      zOrder: 1000,
      transparency: "opaque",
    });
    await communicator.setSurfaceVisible(LOCK_SCREEN_SURFACE_ID, false);
    const image = createLockScreenImage();
    await communicator.submitSurfaceFrame(
      LOCK_SCREEN_SURFACE_ID,
      image.to8bppBuffer(),
      { x: 0, y: 0, width: image.width, height: image.height },
      image.fingerprint(),
    );
    if (this.communicator === communicator) {
      this.lockSurfaceConfigured = true;
    }
  }

  private async syncLockSurface(): Promise<void> {
    const communicator = this.communicator;
    if (!communicator || !this.lockSurfaceConfigured) return;
    await communicator.setSurfaceVisible(LOCK_SCREEN_SURFACE_ID, this.glassesLocked);
    this.updateCompositePreview();
  }

  /**
   * The single wake barrier for every source: restore the EvenHub lifecycle,
   * unblank the retained compositor, and resolve only after that frame is
   * visible. Concurrent display-wake, shell, and wakeword callbacks share the
   * same operation.
   */
  /**
   * frameId (0 when the caller has none) attributes the barrier's four
   * round trips to the input frame waiting on them; a wake barrier is the
   * largest single input-to-display term there is, so knowing which step
   * owns the second matters. Callers that join an in-flight barrier share
   * the first caller's spans.
   */
  private ensureEvenHubSessionActive(frameId = 0): Promise<boolean> {
    if (this.evenHubResumePromise) return this.evenHubResumePromise;
    const communicator = this.communicator;
    if (!communicator) {
      // Preview mode has no plugin session to restore; waking is just
      // unblanking the headless compositor so the mirror lights back up.
      const preview = this.previewTarget;
      if (!preview) return Promise.resolve(false);
      return preview.setScreenBlanked(false).then(() => {
        this.schedulePreviewUpdate();
        return true;
      });
    }
    if (this.phase === "charging" || this.phase === "disconnected") {
      return Promise.resolve(false);
    }

    const operation = (async () => {
      await frameTimings.spanAsync(frameId, "wake:screen-on", () => communicator.setG2ScreenOn(true));
      const resumed = await frameTimings.spanAsync(frameId, "wake:resume-session", () =>
        communicator.resumeEvenHubSession(),
      );
      if (!resumed) {
        return false;
      }
      // Resume first: setScreenBlanked(false) then recomposites retained state
      // as the desired first frame for the fresh layout.
      await frameTimings.spanAsync(frameId, "wake:unblank", () => communicator.setScreenBlanked(false));
      const ready = await frameTimings.spanAsync(frameId, "wake:await-ready", () =>
        communicator.awaitEvenHubSessionReady(EVENHUB_WAKE_READY_TIMEOUT_MS),
      );
      if (ready && this.communicator === communicator) {
        this.evenHubSessionSuspended = false;
      }
      return ready;
    })();
    this.evenHubResumePromise = operation;
    const clearOperation = () => {
      if (this.evenHubResumePromise === operation) {
        this.evenHubResumePromise = null;
      }
    };
    void operation.then(clearOperation, clearOperation);
    return operation;
  }

  private desiredFaceclawWakeLeaseState(): boolean {
    // The same firmware lease owns two stock wake paths: deferred dashboard
    // launch while EvenHub is suspended, and suppression of the stock Even AI
    // foreground app when Faceclaw handles the glasses wakeword. Without the
    // latter, Even AI displaces EvenHub before our first wake frame can ACK.
    return (
      this.customFirmwareConfirmed &&
      (suspendEvenHubWhenScreenOffSetting.get() || wakeWordActionSetting.get() !== "off")
    );
  }

  private async syncFaceclawWakeLease(
    communicator = this.communicator,
    force = false,
  ): Promise<boolean> {
    if (!communicator || communicator !== this.communicator) return false;
    const enabled = this.desiredFaceclawWakeLeaseState();
    if (!force && this.faceclawWakeLeaseState === enabled) return true;
    const applied = await communicator.setFaceclawWakeLeaseEnabled(enabled);
    if (this.communicator === communicator) {
      this.faceclawWakeLeaseState = applied || !enabled ? enabled : null;
    }
    return applied;
  }

  /** What the communicator was last told about the glasses' own wake word (null: not yet). */
  private voiceWakeSent: boolean | null = null;

  /**
   * The glasses' own wake word follows the wake action: on a RayNeo iO, its
   * "Hey RayNeo" switch (G2 glasses use the wake lease, syncFaceclawWakeLease).
   */
  private syncVoiceWake(communicator = this.communicator): void {
    if (!communicator) return;
    const enabled = wakeWordActionSetting.get() !== "off";
    if (this.voiceWakeSent === enabled) return;
    this.voiceWakeSent = enabled;
    void communicator.setVoiceWakeEnabled(enabled).catch((error) => {
      this.voiceWakeSent = null;
      this.appendLog(`wake word sync failed: ${this.formatError(error)}`);
    });
  }

  private syncEvenHubScreenOffSetting(): void {
    void this.syncFaceclawWakeLease().catch((error) => {
      this.appendLog(`wake takeover lease sync failed: ${this.formatError(error)}`);
    });
    if (suspendEvenHubWhenScreenOffSetting.get() && !shell.isScreenOn()) {
      this.scheduleEvenHubSuspend();
      return;
    }

    this.cancelEvenHubSuspendTimer();
    if (!this.evenHubSessionSuspended) return;

    // Turning the experiment off restores the legacy all-black page even if
    // the screen remains asleep.
    const communicator = this.communicator;
    if (!communicator) return;
    void communicator
      .resumeEvenHubSession()
      .then((resumed) => {
        if (resumed && this.communicator === communicator) {
          this.evenHubSessionSuspended = false;
        }
      })
      .catch((error) => {
        this.appendLog(`EvenHub resume failed: ${this.formatError(error)}`);
      });
  }

  private scheduleEvenHubSuspend(): void {
    this.cancelEvenHubSuspendTimer();
    if (
      !suspendEvenHubWhenScreenOffSetting.get() ||
      shell.isScreenOn() ||
      this.glance.isVisible() ||
      this.phase !== "connected" ||
      !this.communicator ||
      this.evenHubSessionSuspended
    ) {
      return;
    }

    const communicator = this.communicator;
    this.evenHubSuspendTimer = setTimeout(() => {
      this.evenHubSuspendTimer = null;
      if (
        !suspendEvenHubWhenScreenOffSetting.get() ||
        shell.isScreenOn() ||
        this.glance.isVisible() ||
        this.phase !== "connected" ||
        this.communicator !== communicator
      ) {
        // A showing Glanceboard re-arms this when it hides.
        return;
      }

      if (voiceControlBridge.isCaptureHeld()) {
        // Ending the plugin task ends the mic with it, so a live capture (the
        // Transcribe window, typically) outranks the screen-off power save.
        // Check before the lease refresh below, which costs a BLE message.
        this.scheduleEvenHubSuspend();
        return;
      }

      void (async () => {
        if (this.customFirmwareConfirmed) {
          // Refresh immediately before teardown so the first suspended wake
          // cannot race an old lease's expiry.
          const leaseReady = await this.syncFaceclawWakeLease(communicator, true);
          if (!leaseReady) {
            this.appendLog("EvenHub suspend deferred; wake takeover lease was not delivered");
            this.scheduleEvenHubSuspend();
            return;
          }
        }
        if (
          !suspendEvenHubWhenScreenOffSetting.get() ||
          shell.isScreenOn() ||
          this.glance.isVisible() ||
          this.phase !== "connected" ||
          this.communicator !== communicator
        ) {
          return;
        }
        this.evenHubSessionSuspended = true;
        return communicator.suspendEvenHubSession();
      })()
        .then((suspended) => {
          if (suspended === undefined) return;
          if (suspended) {
            // A capture that raced the suspend lost its mic with the plugin
            // task; park it for the resume path.
            voiceControlBridge.handleSessionEnded();
            this.appendLog("EvenHub session suspended while screen is off");
            return;
          }
          if (this.communicator !== communicator || shell.isScreenOn()) return;
          this.evenHubSessionSuspended = false;
          this.scheduleEvenHubSuspend();
        })
        .catch((error) => {
          if (this.communicator === communicator) {
            this.evenHubSessionSuspended = false;
            this.appendLog(`EvenHub suspend failed: ${this.formatError(error)}`);
            this.scheduleEvenHubSuspend();
          }
        });
    }, EVENHUB_SCREEN_OFF_SUSPEND_DELAY_MS);
  }

  private cancelEvenHubSuspendTimer(): void {
    if (this.evenHubSuspendTimer === null) return;
    clearTimeout(this.evenHubSuspendTimer);
    this.evenHubSuspendTimer = null;
  }

  /**
   * A Direct-mode session may have unpaired the R1 from the glasses (see
   * GlassesSessionRing.releaseRingFromGlassesLocked), and a RayNeo iO
   * session (always Direct) may have cleared the ring's glasses targets.
   * The first G2 session in another mode asks the glasses to connect to it
   * again; the ring's own glasses targets were cleared, so it accepts them.
   * Called on connect.
   */
  private handRingBackToGlassesIfNeeded(): void {
    const ring = loadDeviceAddresses().ring;
    if (handRingBackToGlassesIfNeeded(this.ringModeAtConnect, ring, (address, name) => setGlassesRingLink("connect", address, name))) {
      this.appendLog(`Handing the R1 ring ${ring} back to the glasses`);
    }
  }

  private pushFirmwareDebugFlags(): void {
    if (!this.communicator) return;
    void this.communicator
      .setFirmwareDebugFlags(firmwareDebugFlagsSetting.get())
      .catch(() => {});
  }

  /**
   * Push the brightness setting to the glasses. Deduped TS-side (the change
   * listener fires for every setting, and each push queues a real BLE
   * message); `force` skips the dedup so a fresh connection always gets the
   * configured value regardless of what the firmware restored.
   */
  private pushBrightness(force = false): void {
    if (!this.communicator) return;
    const preferences = getBrightnessPreferences();
    const value = JSON.stringify(preferences);
    if (!force && value === this.lastPushedBrightness) return;
    this.lastPushedBrightness = value;
    void this.communicator.configureBrightness(preferences).catch((error) => {
      this.lastPushedBrightness = null;
      this.appendLog(`brightness configuration failed: ${this.formatError(error)}`);
    });
  }

  /** Save the occupied part of the composited screen as a 4-bit grayscale PNG. */
  saveScreenshot(): string {
    const path = this.display?.saveScreenshot(shell.screenshotCropRect()) ?? "";
    this.appendLog(path ? `screenshot saved: ${path}` : "screenshot skipped: no display");
    return path;
  }

  /**
   * Begin a screen recording: the glasses' display state at this moment, then
   * a log of every Bluetooth message written to them, with frame timings and
   * the session log. tools/screen-recording-visualizer replays it. Without
   * glasses (preview-only mode) there are no messages, so composites are
   * captured at the points the phone-side preview is refreshed instead.
   */
  startScreenRecording(): void {
    if (this.screenRecordingActive) return;
    const display = this.display;
    if (!display) {
      this.appendLog("screen recording skipped: no display");
      return;
    }
    display.startScreenRecording();
    this.screenRecordingActive = true;
    this.appendLog("screen recording started");
    this.emit();
  }

  /** Finish the recording and save it; returns the path or "". */
  stopScreenRecording(): string {
    if (!this.screenRecordingActive) return "";
    this.screenRecordingActive = false;
    let path = "";
    try {
      path = this.display?.stopScreenRecording() ?? "";
    } finally {
      this.emit();
    }
    this.appendLog(path ? `screen recording saved: ${path}` : "screen recording discarded: none was running");
    return path;
  }

  subscribe(listener: DashboardListener): () => void {
    this.listeners.add(listener);
    listener(this.snapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  snapshot(): DashboardSnapshot {
    const primaryTextSetting = this.activeTextSettings[0] ?? null;
    const secondaryTextSetting = this.activeTextSettings[1] ?? null;
    return {
      phase: this.phase,
      status: this.status,
      displayPreview: this.displayPreview,
      displayPreviewMessage: this.displayPreviewMessage(),
      activeTextSettingId: primaryTextSetting?.id ?? null,
      activeTextEditorTitle: this.activeTextEditorTitle,
      activeTextSettingTitle: primaryTextSetting?.editorTitle ?? "",
      activeTextSettingValue: primaryTextSetting?.get() ?? "",
      activeTextSettingInputKind: primaryTextSetting?.inputKind ?? "text",
      secondaryTextSettingId: secondaryTextSetting?.id ?? null,
      secondaryTextSettingTitle: secondaryTextSetting?.editorTitle ?? "",
      secondaryTextSettingValue: secondaryTextSetting?.get() ?? "",
      secondaryTextSettingInputKind: secondaryTextSetting?.inputKind ?? "text",
      activeTextEditorToggleLabel: this.activeTextEditorToggle?.label ?? "",
      activeTextEditorToggleValue: this.activeTextEditorToggle?.setting.get() ?? false,
      activeTextEditorToggleVisible: this.activeTextEditorToggle !== null,
      keyboardInputActive: this.keyboardInput !== null,
      evenAppConflictMessage: this.evenAppConflictMessage,
      evenAppConflictWarningVisible: this.evenAppConflictMessage.length > 0,
      firmwareWarningMessage: this.firmwareWarningMessage,
      firmwareWarningVisible: this.firmwareWarningMessage.length > 0,
      screenRecordingActive: this.screenRecordingActive,
      batteryOptimizationWarningVisible: this.batteryOptimizationWarningVisible,
      fontsMissingWarningVisible: this.fontsMissingWarningVisible,
      alarmReliabilityMessage: this.alarmReliabilityMessage,
      previewMode: this.isPreviewDisplayActive(),
      evenHubPhoneUi: phoneUiButton(),
    };
  }

  /** Overlay an EvenHub app's phone UI (the app-icon button under the mirror). */
  showEvenHubPhoneUi(windowId: string): void {
    showEvenHubPhoneUi(windowId);
  }

  /**
   * Message to show in place of the display preview, or "" to show the preview.
   *
   * These states look identical to a dead pair of glasses from the phone side:
   * charging and silent mode both make the display unavailable while BLE stays
   * up, and a battery that just ran out simply stops answering.
   */
  private displayPreviewMessage(): string {
    if (this.phase === "charging") {
      return chargingPreviewMessage(this.glassesDisplayState());
    }
    if (this.silentMode && this.phase === "connected") {
      // Say how to leave it. Silent mode is entered and exited only by the
      // same gesture on the glasses, the firmware ignores all input and blanks
      // the display while it is on, and nothing here can turn it off -- there
      // is no setter, only onSilentMode. So a user who triggered it by
      // accident sees a connected pair of glasses that answers nothing, with
      // no way to find out why. The instruction belongs where they are looking.
      return "Connected (Silent mode — long-press both touchpads on the glasses to exit)";
    }
    // The preview compositor keeps the mirror live (including as a black
    // frame while the simulated screen is off), so never cover it.
    if (this.isPreviewDisplayActive()) {
      return "";
    }
    const connectionFailing = this.phase === "disconnected" || this.phase === "connecting";
    if (
      connectionFailing &&
      this.lastHeadsetBattery !== null &&
      this.lastHeadsetBattery < LOW_BATTERY_PERCENT
    ) {
      return "Disconnected (low battery)";
    }
    return "";
  }

  /**
   * The watch-style controls' face: what occupies the foreground-title line,
   * whether it reads "Display off" (the face adds a wake hint under it), and
   * the smaller line under it (the case level while charging).
   */
  glassesPadStatus(): GlassesPadStatus {
    return glassesPadStatus(this.glassesDisplayState());
  }

  private glassesDisplayState(): GlassesDisplayState {
    const batteries = shell.getBatteryLevels();
    return {
      phase: this.phase,
      silentMode: this.silentMode,
      screenOn: shell.isScreenOn(),
      battery: this.lastHeadsetBattery,
      glassesModel: glassesModelName(),
      caseBattery: batteries.case,
      caseCharging: batteries.caseCharging,
      foregroundTitle: shell.getForegroundApp()?.title ?? null,
      previewMode: this.isPreviewDisplayActive(),
    };
  }

  /**
   * Re-check the Doze exemption (cheap system call, but cached so snapshot()
   * stays trivial). Called on connect, page load, and after the user answers
   * the system exemption dialog.
   */
  refreshBatteryOptimizationStatus(): void {
    const warningVisible = !isIgnoringBatteryOptimizations();
    if (warningVisible !== this.batteryOptimizationWarningVisible) {
      this.batteryOptimizationWarningVisible = warningVisible;
      this.emit();
    }
  }

  requestBatteryOptimizationExemption(): void {
    requestIgnoreBatteryOptimizations();
    // The system dialog is asynchronous and there is no result callback from
    // this context; poll briefly so the banner clears once granted.
    let checksLeft = 12;
    const poll = setInterval(() => {
      this.refreshBatteryOptimizationStatus();
      if (!this.batteryOptimizationWarningVisible || --checksLeft <= 0) {
        clearInterval(poll);
      }
    }, 5_000);
  }

  /**
   * Warn when glasses are paired but the phone-side G2 fonts were never
   * extracted (the onboarding flash flow normally extracts them, but a dev
   * install or an imported config can arrive paired without them). Preview-only
   * users have no addresses configured and are never warned.
   */
  refreshEvenHubFontStatus(): void {
    const addresses = loadDeviceAddresses();
    const paired = isValidMacAddress(addresses.right) && isValidMacAddress(addresses.left);
    if (paired && !this.extractedFontsConfirmed) {
      this.extractedFontsConfirmed = hasExtractedEvenHubFonts();
    }
    const warningVisible = paired && !this.extractedFontsConfirmed;
    if (warningVisible !== this.fontsMissingWarningVisible) {
      this.fontsMissingWarningVisible = warningVisible;
      this.emit();
    }
  }

  /**
   * Mirror the Timers engine's phone self-check into the warnings modal. The
   * engine re-checks on its own schedule and on every timer/alarm change;
   * a page load forces a fresh check so a just-fixed setting clears at once.
   */
  refreshAlarmReliabilityWarning(force = false): void {
    if (force) timerEngine.refreshReliability(true);
    const message = timerEngine.phoneReliabilityMessage();
    if (message !== this.alarmReliabilityMessage) {
      this.alarmReliabilityMessage = message;
      this.emit();
    }
  }

  openAlarmReliabilityFix(): void {
    timerEngine.openPhoneReliabilityFix();
    // The system screen is asynchronous with no result; poll briefly so the
    // warning clears once the setting is changed.
    let checksLeft = 12;
    const poll = setInterval(() => {
      this.refreshAlarmReliabilityWarning(true);
      if (!this.alarmReliabilityMessage || --checksLeft <= 0) clearInterval(poll);
    }, 5_000);
  }

  refreshEvenAppStatus(): void {
    this.refreshBatteryOptimizationStatus();
    this.refreshEvenHubFontStatus();
    this.refreshAlarmReliabilityWarning(true);
    const state = readEvenAppNotificationState();
    const wasActive = this.evenNotificationActive;
    this.evenNotificationActive = state.evenNotificationActive;
    if (state.evenNotificationActive && !wasActive) {
      this.appendLog("Even app notification is active.");
    }
    if (state.evenNotificationActive && !this.evenAppConflictMessage) {
      this.evenAppConflictMessage = EVEN_APP_DETECTED_MESSAGE;
      this.emit();
    }
    if (!state.evenNotificationActive && this.evenAppConflictMessage) {
      this.evenAppConflictMessage = "";
      this.emit();
    }
  }

  openEvenAppSettings(): void {
    openEvenAppSettings();
  }

  setActiveTextSettingValue(value: string, settingId?: string): void {
    shell.noteUserActivity();
    const setting = settingId
      ? this.activeTextSettings.find((candidate) => candidate.id === settingId) ?? null
      : this.activeTextSettings[0] ?? null;
    if (!setting) return;
    if (setting.get() === value) return;
    setting.set(value);
    // Deliberately do NOT emit() here. The phone TextField is the source of
    // truth while typing; echoing activeTextSettingValue back into its two-way
    // binding on every keystroke drops fast/pasted characters (observed: a
    // 51-char API key stored as its first 46 chars). Just refresh the preview.
    this.previewOrRenderAfterTextSettingChange();
  }

  /**
   * The phone's keyboard button: open the keyboard dialog on the glasses
   * (the typed twin of the mic button's wakeword). Needs a display to draw
   * on and, like ring input, does nothing while the glasses are locked.
   */
  startKeyboardInput(): void {
    if (this.phase !== "connected" && this.phase !== "charging" && !this.isPreviewDisplayActive()) return;
    if (this.glassesLocked) {
      this.appendLog("keyboard input ignored while the glasses are locked");
      return;
    }
    shell.startKeyboardInput();
  }

  /** The open keyboard dialog, for the phone's typing panel (KeyboardInputViewModel). */
  get keyboardInputSession(): KeyboardInputSession | null {
    return this.keyboardInput;
  }

  setActiveTextEditorToggleValue(value: boolean): void {
    if (!this.activeTextEditorToggle || this.activeTextEditorToggle.setting.get() === value) return;
    this.activeTextEditorToggle.setting.set(value);
    this.emit();
  }

  /**
   * Where composited frames go and where the phone mirror, screenshots, and
   * recordings come from: the live glasses connection when there is one,
   * otherwise the headless preview compositor (preview-only mode), otherwise
   * nothing (frames are discarded).
   */
  private get display(): DisplayTarget | null {
    return this.communicator ?? this.previewTarget;
  }

  private isPreviewDisplayActive(): boolean {
    return this.communicator === null && this.previewTarget !== null;
  }

  /**
   * Bring up the headless preview display for preview-only mode (onboarding's
   * "Preview Only" path): the same shell/app/compositor pipeline as a live
   * session minus the BLE transport, so the phone mirror and its touch/watch
   * controls work with no glasses paired. Idempotent; called from the main
   * page alongside autoConnect. A real connection outranks it — connect()
   * tears it down before creating the communicator.
   */
  async ensurePreviewDisplay(): Promise<void> {
    if (!isPreviewOnlyMode()) return;
    if (this.communicator || this.previewTarget || this.connectRunning) return;
    const target = new PreviewDisplayTarget();
    // Published before the awaits below so a second call (or connect()) sees
    // it; the target's calls all complete in microtasks, so the screen size
    // is in place before any real render can reach the compositor.
    this.previewTarget = target;
    try {
      await target.configureCompositorScreen(screenWidth(), screenHeight());
      await target.configureSurface(SHELL_SURFACE_ID, {
        x: 0,
        y: 0,
        width: screenWidth(),
        height: screenHeight(),
        zOrder: SHELL_SURFACE_Z_ORDER,
        transparency: "color-key",
      });
      // A fresh (or reused) compositor starts undimmed; the shell render
      // loop re-applies the current dim from here.
      await target.setUnderlayDim(SHELL_SURFACE_Z_ORDER, 1);
      this.appliedUnderlayDim = 1;
      for (const window of shell.getWindows()) {
        await this.configureWindowSurface(
          window.surfaceId,
          this.isForegroundWindow(window.windowId),
          window.heightMode,
          target,
        );
      }
    } catch (error) {
      if (this.previewTarget === target) this.previewTarget = null;
      this.appendLog(`preview display setup failed: ${this.formatError(error)}`);
      return;
    }
    // Workers find the compositor through its Java static; the per-frame
    // callback keeps the mirror current (the connected path gets the same
    // from Java's frame metrics).
    target.activate(() => this.schedulePreviewUpdate());
    this.setStatus("Preview mode (no glasses paired).");
    this.appendLog("Preview-only display active; frames render to the phone mirror only.");
    shell.foregroundWindow()?.requestRender();
    this.requestShellRender();
    // The same recurring upkeep a live session gets: top-bar clock refresh,
    // the preview safety-net poll, and the screen timeout (a timed-out
    // preview screen wakes on double-tap, like the glasses would).
    this.shellRefreshTimer = setInterval(() => {
      this.requestShellRender();
      this.updateCompositePreview();
    }, SHELL_REFRESH_INTERVAL_MS);
    this.previewTimer = setInterval(() => this.updateCompositePreview(), PREVIEW_INTERVAL_MS);
    this.screenTimeoutTimer = setInterval(() => {
      if (!this.isPreviewDisplayActive()) return;
      if (!shell.applyScreenTimeout()) return;
      this.endTextSettingEdit();
      this.requestShellRender();
    }, SCREEN_TIMEOUT_CHECK_MS);
    this.emit();
  }

  /** Drop the headless preview display (a real connection is taking over). */
  private teardownPreviewDisplay(): void {
    const target = this.previewTarget;
    if (!target) return;
    this.previewTarget = null;
    this.resetNeuralBandInput();
    this.glance.reset();
    // A recording lives in the display it was started on: save it, as a
    // disconnect does, rather than lose it with this one.
    if (this.screenRecordingActive) {
      this.screenRecordingActive = false;
      try {
        const path = target.stopScreenRecording();
        this.appendLog(path ? `screen recording saved: ${path}` : "screen recording discarded: none was running");
      } catch (error) {
        this.appendLog(`screen recording save failed: ${this.formatError(error)}`);
      }
    }
    target.release();
    this.clearDashboardTimer();
    this.appendLog("Preview-only display released.");
  }

  async connect(): Promise<void> {
    if (this.phase !== "disconnected") return;
    // Connecting is the explicit way out of the manual-disconnected state.
    resumeAutoReconnect();

    const addresses = loadDeviceAddresses();
    if (!addresses.right || !addresses.left) {
      const message = "Configure both left and right arm MAC addresses before connecting.";
      this.setPhase("disconnected");
      this.setStatus(`Failed: ${message}`);
      this.appendLog(`error: ${message}`);
      throw new Error(message);
    }
    // Glasses are configured, so the real pipeline owns the display from here
    // (also frees the preview timers for connect() to replace).
    this.teardownPreviewDisplay();
    this.lastInput = "waiting...";
    this.lastSys = "none yet";
    this.firmwareWarningMessage = "";
    this.glassesWorn = null;
    this.wakeAfterChargingReconnect = false;
    this.glassesLocked = false;
    this.refreshBatteryOptimizationStatus();
    this.refreshEvenAppStatus();
    this.setPhase("connecting");
    this.setStatus("Connecting to the glasses...");
    // "Only via glasses" (the G2's default) means the phone never opens its
    // own link to the ring: the glasses relay its gestures to us anyway. An
    // empty address disables every direct-ring code path in the communicator.
    // A RayNeo iO (one link, its address in both arm slots) can't relay a
    // ring, so with one the phone always takes the ring directly.
    const ringMode = effectiveRingConnectionMode();
    this.ringModeAtConnect = ringMode;
    const glassesType = glassesTypeSetting.get();
    const ringAddress = ringMode !== "glasses" ? addresses.ring : "";
    noteRingSessionMode(ringMode, ringAddress);
    this.appendLog((glassesType === "rayneo-io"
      ? `Using configured RayNeo iO: ${addresses.right}`
      : `Using configured arms: R=${addresses.right} L=${addresses.left}`) + (ringAddress ? ` ring=${ringAddress}` : ""),
    );

    let communicator: FaceclawCommunicatorBridge | null = null;
    this.customFirmwareConfirmed = false;
    this.faceclawWakeLeaseState = null;
    this.lockSurfaceConfigured = false;
    this.glance.reset();
    this.evenHubResumePromise = null;
    this.connectRunning = true;

    try {
      await ensureBlePermissions();
      startForegroundNotification("Connecting to the glasses");
      communicator = new FaceclawCommunicatorBridge({
        right: addresses.right,
        left: addresses.left,
        ring: ringAddress,
        ringRole: directRingRole(ringMode),
        glassesType,
      });
      this.communicator = communicator;
      // Size the compositor before anything else is awaited: windows opened
      // during the bridge start-ups below (the terminal hub, restored apps)
      // configure their surfaces through this.communicator, and the Java call
      // queue is FIFO, so enqueuing the screen size first guarantees it lands
      // ahead of them. Mirrors ensurePreviewDisplay.
      // The paired glasses' screen: the G2's 640x480 or the RayNeo iO's 540x220.
      await communicator.configureCompositorScreen(screenWidth(), screenHeight());
      await communicator.configureBrightness(getBrightnessPreferences());
      this.voiceWakeSent = null;
      this.syncVoiceWake(communicator);
      this.offState = communicator.onStateChange((state) => {
        if (state.phase !== "connected") resetRingInputFilter();
        if (isHaltedSessionPhase(state.phase)) {
          // The shared session parked its retry loop (an arm's Android bond
          // is gone, or the firmware can't run Faceclaw), so every redial
          // would fail the same way. Tear down into the manual-disconnected
          // state and keep the session's explanation as the visible status.
          this.scheduleHaltedSessionDisconnect(state.status);
          return;
        }
        const mappedPhase =
          state.phase === "connected"
            ? "connected"
            : state.phase === "charging"
              ? "charging"
              : state.phase === "disconnecting"
                ? "disconnecting"
                : state.phase === "disconnected"
                  ? "disconnected"
                  : "connecting";
        if (mappedPhase === "charging" && this.phase !== "charging") {
          // Nobody is wearing the glasses; drop the G2-screen wakelock so the
          // phone can sleep normally while they charge.
          void this.communicator?.setG2ScreenOn(false).catch(() => {});
        }
        if (mappedPhase === "connected" && this.phase !== "connected") {
          // A transport reconnect starts with a live EvenHub lifecycle again;
          // if the shell is asleep, begin a fresh five-second grace period.
          this.evenHubSessionSuspended = false;
          // Firmware leases are volatile, and the Java transport may have been
          // rebuilt underneath this long-lived controller. Do not let a cached
          // TypeScript value suppress re-acquisition on the new session.
          this.faceclawWakeLeaseState = null;
          // Push the CFW firmware-debug-flags overlay preference; Java emits the
          // mode-7 control message once the dashboard container is warmed up.
          this.pushFirmwareDebugFlags();
          this.pushBrightness(true);
          this.handRingBackToGlassesIfNeeded();
        }
        if (mappedPhase !== "connected" && mappedPhase !== "charging") {
          // A wear snapshot is session-scoped. CFW reports a fresh value when
          // the transport comes back, so do not make lock decisions from a
          // stale pre-disconnect value in the meantime. Charging keeps the
          // link (and the value), so putting the glasses on registers.
          this.glassesWorn = null;
          updateGlassesPresence({ worn: null });
        }
        if (mappedPhase !== "connected") {
          // The mic enable was session-scoped: park any live capture so
          // the next session restarts it, instead of leaving a holder that
          // makes every later request think the mic is already running.
          voiceControlBridge.handleSessionEnded();
        }
        this.setPhase(mappedPhase);
        this.setStatus(state.status);
        if (mappedPhase === "connected") {
          this.syncEvenHubScreenOffSetting();
          this.ensureWearStateTracking();
          // The session reapplies it on reconnects; restate it for a new session.
          applyGlanceAngle();
          this.maybeWakeAfterChargingReconnect();
        } else if (mappedPhase !== "charging") {
          this.cancelEvenHubSuspendTimer();
          this.evenHubSessionSuspended = false;
        }
      });
      this.offRing = communicator.onRingEvent((event) => {
        void this.handleInputEvent(event).catch((error) => {
          const message = this.formatError(error);
          this.appendLog(`input handler failed: ${message}`);
        });
      });
      this.offSilentMode = communicator.onSilentMode((silent) => {
        if (this.silentMode === silent) return;
        this.silentMode = silent;
        this.emit();
      });
      this.offWearState = communicator.onWearState((wearing) => {
        this.handleWearState(wearing);
      });
      this.offPhoneLockState = communicator.onPhoneLockState((locked) => {
        this.handlePhoneLockState(locked);
      });
      this.offBattery = communicator.onBatteryState((state) => {
        // An unavailable reading must not erase the useful last-known value,
        // especially while the glasses remain reachable in their case.
        const hasBatteryLevel = Number.isInteger(state.battery) && state.battery >= 0 && state.battery <= 100;
        if (hasBatteryLevel) this.lastHeadsetBattery = state.battery;
        const ringBattery = state.ringBattery;
        const hasRingBattery = typeof ringBattery === "number" && Number.isInteger(ringBattery)
          && ringBattery >= 0 && ringBattery <= 100;
        shell.setBatteryLevels({
          headset: hasBatteryLevel ? state.battery : this.lastHeadsetBattery,
          headsetCharging: state.chargingStatus > 0,
          ring: hasRingBattery ? ringBattery : null,
          ringCharging: hasRingBattery ? state.ringChargingStatus === 1 : null,
        });
        updateGlassesPresence({ charging: state.chargingStatus > 0 || this.phase === "charging" });
        if ((this.phase === "connected" || this.phase === "charging") && this.communicator) {
          // Repaint the top bar (battery indicators live in the shell chrome).
          this.requestShellRender();
        }
        // Battery belongs in the charging stand-in on the phone as well as in
        // the watch state, so refresh both consumers on every report.
        this.emit();
      });
      this.offCaseBattery = communicator.onCaseState((state) => {
        // The level is kept when a reading has none (the glasses left the case)
        // and across disconnects: the case only reports while the glasses are
        // docked and only drains while charging them, so the last level holds.
        // Whether the case is on USB is only known while they are docked.
        shell.setBatteryLevels({
          ...(state.battery !== null ? { case: state.battery } : {}),
          caseCharging: state.docked ? state.charging : null,
        });
        this.emit();
      });
      this.offEvenAppConflict = communicator.onEvenAppConflict((message) => {
        this.refreshEvenAppStatus();
        if (!this.evenNotificationActive) {
          this.appendLog(`Even app conflict suspected, but notification was not active: ${message}`);
          return;
        }
        this.evenAppConflictMessage = message;
        this.appendLog(message);
        this.emit();
      });
      this.offFrameMetrics = communicator.onFrameMetrics(() => {
        // Every composited frame refreshes the phone-side mirror (bounded by
        // CONNECTED_PREVIEW_MIN_UPDATE_MS) so it tracks the glasses instead
        // of trailing the 1s safety-net poll.
        this.schedulePreviewUpdate();
        if (this.phase === "connected") {
          this.setStatus("Connected.");
          // A rendered frame also means the display path is warm enough for
          // the glasses to accept a mic enable, so this is where a capture
          // parked by the previous session (or by an EvenHub suspend) resumes.
          this.resumeVoiceCapture();
          // A rendered frame means the session is warmed up (fixedLayoutCreated),
          // so the onboarding's welcome jingle won't be dropped. Open the
          // on-glasses onboarding if this version hasn't been through it.
          if (claimGlassesOnboardingAutoLaunch()) {
            this.launchApp(ONBOARDING_APP_ID).catch((error) => {
              this.appendLog(`onboarding launch failed: ${this.formatError(error)}`);
            });
          }
        }
      });
      // A menu slide reaches the glasses as one frame whose display list
      // animates on-device; the mirror replays it in the compositor and needs
      // a pull per step, or it keeps whichever mid-motion frame it last got.
      this.offPreviewAnimation = communicator.onPreviewAnimationFrame(() => this.schedulePreviewUpdate());
      this.offFirmwareInfo = communicator.onFirmwareInfo((info) => {
        this.appendLog(
          `firmware: L=${info.leftVersion || "?"} R=${info.rightVersion || "?"}` +
            (info.extension ? ` ext="${info.extension}"` : " (no firmware extension string)"),
        );
        const warning = firmwareIncompatibilityMessage(info) ?? "";
        // The firmware contract is all-or-nothing: a compatible revision has
        // every extension (wake lease, wear notifications, ...) we use.
        const customFirmwareConfirmed = !warning && hasCompatibleFirmware(info);
        if (customFirmwareConfirmed !== this.customFirmwareConfirmed) {
          this.customFirmwareConfirmed = customFirmwareConfirmed;
          this.faceclawWakeLeaseState = null;
          void this.syncFaceclawWakeLease().catch((error) => {
            this.appendLog(`wake takeover lease sync failed: ${this.formatError(error)}`);
          });
          this.ensureWearStateTracking();
          this.syncKeyboardLink();
        }
        // The shared session halts on incompatible firmware by itself
        // ("incompatible-firmware" phase); this only explains why.
        if (warning !== this.firmwareWarningMessage) {
          this.firmwareWarningMessage = warning;
          if (warning) {
            this.appendLog(`firmware compatibility warning: ${warning}`);
          }
          this.emit();
        }
      });
      // The Music and Nightscout apps subscribe to their bridges directly and
      // repaint their own windows, so bridge updates need no controller action.
      this.offVoiceStatus = voiceControlBridge.onStatus((state) => {
        this.appendLog(state.status);
      });

      await mediaControllerBridge.start();
      await nightscoutBridge.start();
      weatherBridge.setSessionActive(true);
      // Register the compositor surfaces: the shell chrome above all windows,
      // and a surface per live window (only the foreground one is composited).
      await communicator.configureSurface(SHELL_SURFACE_ID, {
        x: 0,
        y: 0,
        width: screenWidth(),
        height: screenHeight(),
        zOrder: SHELL_SURFACE_Z_ORDER,
        transparency: "color-key",
      });
      // A fresh (or reused) compositor starts undimmed; the shell render
      // loop re-applies the current dim from here.
      await communicator.setUnderlayDim(SHELL_SURFACE_Z_ORDER, 1);
      this.appliedUnderlayDim = 1;
      await this.configureLockSurface(communicator);
      for (const window of shell.getWindows()) {
        await this.configureWindowSurface(
          window.surfaceId,
          this.isForegroundWindow(window.windowId),
          window.heightMode,
        );
      }
      await communicator.start();
      await this.syncLockSurface();
      this.syncEvenHubScreenOffSetting();
      shell.foregroundWindow()?.requestRender();
      this.requestShellRender();
      // Refresh the top-bar clock and the phone-side preview once a minute,
      // and keep the Android persistent notification current.
      this.shellRefreshTimer = setInterval(() => {
        this.requestShellRender();
        this.updateCompositePreview();
        this.updateConnectedForegroundNotification();
        syncGlanceAngleOriginal();
      }, SHELL_REFRESH_INTERVAL_MS);
      this.previewTimer = setInterval(() => this.updateCompositePreview(), PREVIEW_INTERVAL_MS);
      this.screenTimeoutTimer = setInterval(() => {
        if (this.phase !== "connected" || !this.communicator) return;
        if (!shell.applyScreenTimeout()) return;
        this.endTextSettingEdit();
        this.requestShellRender();
      }, SCREEN_TIMEOUT_CHECK_MS);
    } catch (error) {
      const message = this.formatError(error);
      this.offState?.();
      this.offState = null;
      this.offRing?.();
      this.offRing = null;
      this.offBattery?.();
      this.offBattery = null;
      this.offCaseBattery?.();
      this.offCaseBattery = null;
      this.offSilentMode?.();
      this.offSilentMode = null;
      this.offWearState?.();
      this.offWearState = null;
      this.offPhoneLockState?.();
      this.offPhoneLockState = null;
      this.offEvenAppConflict?.();
      this.offEvenAppConflict = null;
      this.offFrameMetrics?.();
      this.offFrameMetrics = null;
      this.offPreviewAnimation?.();
      this.offPreviewAnimation = null;
      this.offFirmwareInfo?.();
      this.offFirmwareInfo = null;
      this.offVoiceStatus?.();
      this.offVoiceStatus = null;
      await mediaControllerBridge.stop().catch(() => {});
      await nightscoutBridge.stop().catch(() => {});
      weatherBridge.setSessionActive(false);
      voiceControlBridge.stop();
      // The parked continuous capture went with it; the next session starts
      // it afresh for any window still asking.
      this.continuousAttemptedOn = undefined;
      this.syncContinuousClaim();
      if (communicator) {
        await communicator.setFaceclawWakeLeaseEnabled(false).catch(() => false);
        await communicator.close().catch(() => {});
      }
      this.communicator = null;
      this.lockSurfaceConfigured = false;
      this.glance.reset();
      this.customFirmwareConfirmed = false;
      this.faceclawWakeLeaseState = null;
      this.evenHubResumePromise = null;
      this.clearDashboardTimer();
      stopForegroundNotification();
      this.setPhase("disconnected");
      this.setStatus(`Failed: ${message}`);
      this.appendLog(`error: ${message}`);
      throw error;
    } finally {
      this.connectRunning = false;
    }
  }

  /**
   * The shared session parked its retry loop (an arm's Android bond is gone,
   * or the glasses run firmware Faceclaw can't use; see isHaltedSessionPhase)
   * and dropped both arms. Finish the teardown (without the CFW-directed
   * cleanup messages, which incompatible firmware would misread) and hold in
   * the manual-disconnected state until the user connects explicitly,
   * re-pairs or installs the custom firmware, keeping [message] from the
   * session as the status the user sees.
   */
  private scheduleHaltedSessionDisconnect(message: string): void {
    if (this.haltedDisconnectPending) return;
    this.haltedDisconnectPending = true;
    const attempt = () => {
      // The halt can be reported while connect() is still mid-flight; let it
      // finish so the teardown doesn't race its surface setup.
      if (this.connectRunning) {
        setTimeout(attempt, 200);
        return;
      }
      this.haltedDisconnectPending = false;
      if (this.phase === "disconnected" || this.phase === "disconnecting") {
        // The session ended some other way; still stop auto-reconnect from
        // re-dialing glasses that would fail the same way.
        suppressAutoReconnect();
        this.setStatus(message);
        return;
      }
      this.appendLog(`Disconnecting: ${message} Auto-reconnect is disabled until you connect manually.`);
      void this.disconnect({ skipFirmwareCleanup: true })
        .then(() => this.setStatus(message))
        .catch((error) => {
          this.appendLog(`halted-session disconnect failed: ${this.formatError(error)}`);
        });
    };
    setTimeout(attempt, 0);
  }

  /**
   * Tear down the connection and enter the manual-disconnected state: every
   * caller is deliberate (the phone/glasses Disconnect actions, entering the
   * flash flow, an incompatible-firmware bailout), so auto-reconnect stays
   * off until an explicit connect or a successful firmware install.
   *
   * skipFirmwareCleanup: don't send the CFW cleanup/shutdown or wake-lease
   * messages — used when the firmware is incompatible and would misread them.
   */
  async disconnect(options?: { skipFirmwareCleanup?: boolean }): Promise<void> {
    suppressAutoReconnect();
    // The phone menu offers Disconnect during the connecting phase (it is the
    // only way out of a reconnection-attempt loop), so a call can land while
    // connect() is still mid-flight; let it finish so the teardown doesn't
    // race its surface setup. connect() returns once the Java worker thread
    // owns the retry loop, so this wait is short.
    while (this.connectRunning) {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    if (this.phase === "disconnected" || this.phase === "disconnecting") return;

    this.setPhase("disconnecting");
    this.setStatus("Disconnecting...");
    this.clearDashboardTimer();
    this.offState?.();
    this.offState = null;
    this.offRing?.();
    this.offRing = null;
    this.offBattery?.();
    this.offBattery = null;
    this.offCaseBattery?.();
    this.offCaseBattery = null;
    this.offSilentMode?.();
    this.offSilentMode = null;
    this.offWearState?.();
    this.offWearState = null;
    this.offPhoneLockState?.();
    this.offPhoneLockState = null;
    this.offEvenAppConflict?.();
    this.offEvenAppConflict = null;
    this.offFrameMetrics?.();
    this.offFrameMetrics = null;
    this.offPreviewAnimation?.();
    this.offPreviewAnimation = null;
    this.offFirmwareInfo?.();
    this.offFirmwareInfo = null;
    this.offVoiceStatus?.();
    this.offVoiceStatus = null;

    const communicator = this.communicator;
    this.communicator = null;
    this.lockSurfaceConfigured = false;
    this.glance.reset();
    this.evenHubSessionSuspended = false;
    this.evenHubResumePromise = null;

    // The recording lives in the communicator, so save what has accumulated
    // rather than silently losing it with the connection.
    if (this.screenRecordingActive) {
      this.screenRecordingActive = false;
      try {
        const path = communicator?.stopScreenRecording() ?? "";
        this.appendLog(path ? `screen recording saved: ${path}` : "screen recording discarded: none was running");
      } catch (error) {
        this.appendLog(`screen recording save failed: ${this.formatError(error)}`);
      }
    }

    try {
      const skipFirmwareCleanup = options?.skipFirmwareCleanup === true;
      if (!skipFirmwareCleanup) {
        const leaseReleased = await communicator?.setFaceclawWakeLeaseEnabled(false).catch((error) => {
          this.appendLog(`wake takeover lease release failed: ${this.formatError(error)}`);
          return false;
        });
        if (leaseReleased === true) {
          this.faceclawWakeLeaseState = false;
        }
      }

      // Quiesce every producer that can enqueue a glasses command before the
      // firmware cleanup barrier. On cleanup-capable CFW this leaves mode 11 as
      // Faceclaw's final BLE message before the transport closes.
      await mediaControllerBridge.stop().catch(() => {});
      await nightscoutBridge.stop().catch(() => {});
      weatherBridge.setSessionActive(false);
      voiceControlBridge.handleSessionEnded();

      const cleanupAcked = skipFirmwareCleanup
        ? false
        : await communicator?.sendCfwCleanup().catch((error) => {
            this.appendLog(`CFW cleanup failed: ${this.formatError(error)}`);
            return false;
          });
      if (cleanupAcked === true) {
        this.appendLog("CFW cleanup completed.");
      } else if (communicator && !skipFirmwareCleanup) {
        // The cleanup could not be sent (no page is up, say). Shut the page
        // down instead; close() will also release the framebuffer lease.
        const shutdownAcked = await communicator.sendShutdown(0).catch((error) => {
          this.appendLog(`shutdown command failed: ${this.formatError(error)}`);
          return false;
        });
        if (shutdownAcked) {
          this.appendLog("Shutdown command completed (cleanup fallback).");
        } else {
          this.appendLog("Cleanup did not complete before disconnect.");
        }
      }
      await communicator?.close().catch(() => {});
    } finally {
      stopForegroundNotification();
      this.customFirmwareConfirmed = false;
      this.faceclawWakeLeaseState = null;
      this.setPhase("disconnected");
      this.setStatus("Disconnected.");
      this.appendLog("Disconnected from the glasses.");
    }
  }

  /**
   * Feed a ring gesture from somewhere other than the ring (the phone UI's
   * test buttons, the watch). "long-press" is a complete short hold;
   * "long-press-start" / "long-press-release" let a source with a real
   * finger-down/finger-up (the watch) hold for as long as the user does.
   * Such a source also sends "ring-press" at each finger-down, as the ring
   * does before it knows which gesture the touch will become.
   */
  async injectSyntheticRingInput(kind: WearRemoteInputKind, origin: SyntheticInputOrigin = "ring"): Promise<void> {
    // Match the ring while the display is dark: a tap shows the Glanceboard
    // and the wake gestures (double-click, hold, short-then-long) do what
    // Settings > Gestures gives them; scrolls mean nothing. This check
    // also protects against a watch acting on a stale state snapshot.
    if (origin === "watch" && !shell.isScreenOn() && (kind === "scroll-up" || kind === "scroll-down")) {
      this.appendLog(`${kind} (watch scheme) ignored while display is off`);
      return;
    }
    if (kind === "long-press") {
      // Hardware delivers a press event and then a release when the finger
      // lifts; emulate a short hold, so nothing is left waiting on a release.
      await this.handleInputEvent(this.buildSyntheticRingInput("long-press", origin));
      await this.handleInputEvent(this.buildSyntheticRingInput("long-press-release", origin));
      return;
    }
    const event = this.buildSyntheticRingInput(kind === "long-press-start" ? "long-press" : kind, origin);
    await this.handleInputEvent(event);
  }

  private canUseNeuralBandModalities(): boolean {
    return !this.glassesLocked && !this.evenHubResumePromise && shell.isScreenOn() &&
      (this.phase === "connected" || this.isPreviewDisplayActive());
  }

  private resetNeuralBandInput(): void {
    this.neuralBandModalities.stop();
    shell.resetNeuralBandInput();
  }

  private async handleNeuralBandAction(action: NeuralBandAction): Promise<void> {
    if (action === "session-ended") {
      this.resetNeuralBandInput();
      return;
    }
    if (action === "pointer-off") {
      this.neuralBandModalities.pointerOff();
      return;
    }
    // The logical display comes on before the glasses finish waking. An
    // input made during this transition must not operate the unseen UI later.
    if (this.evenHubResumePromise) return;
    if (this.phase !== "connected" && !this.isPreviewDisplayActive()) return;
    if (this.glassesLocked) {
      if (action === "double-click" || action === "screen-toggle") {
        await this.handleInputEvent({ kind: "neural-band", action, frameId: 0 });
      }
      return;
    }
    if (shell.isScreenOn()) {
      if (action === "index-double") {
        shell.noteUserActivity();
        this.neuralBandModalities.togglePointer();
        return;
      }
      if (action === "index-triple") {
        shell.noteUserActivity();
        if (!focusedNeuralBandSearchTarget() && !shell.focusedKeyboardInput() && !shell.hasOverlay()) {
          if (!shell.startKeyboardInput("handwriting")) return;
        }
        this.neuralBandModalities.toggleHandwriting();
        return;
      }
      if (action === "back" && this.neuralBandModalities.stopHandwriting()) return;
      await this.handleInputEvent({ kind: "neural-band", action, frameId: 0 });
    } else if (action === "select" || action === "double-click" || action === "screen-toggle") {
      // A Band wake gesture only wakes the glasses. Wait for the EvenHub
      // session using the same directional wake path as the keyboard.
      await this.handleInputEvent({
        kind: "display-wake",
        containerName: "",
        eventType: OsEventTypeList.DOUBLE_CLICK_EVENT,
        eventSource: EventSourceType.TOUCH_EVENT_FORM_DUMMY_NULL,
        systemExitReasonCode: 0,
        frameId: 0,
      });
    }
  }

  /**
   * A touch on the phone's mirror of the glasses display. Gestures other than
   * a tap are the watch scheme (swipes navigate, double-tap is back, a hold
   * is the menu). A tap lands on what the mirror shows: a sidebar icon
   * switches to that window, a launcher cell opens, anything else selects.
   * Coordinates are fractions of the mirror (0..1).
   */
  async handleMirrorTouch(kind: MirrorTouchKind, nx: number, ny: number): Promise<void> {
    if (this.phase !== "connected" && this.phase !== "charging" && !this.isPreviewDisplayActive()) return;
    if (this.glassesLocked) {
      // Same as the ring: only a double-tap reaches a locked display.
      if (kind === "double-tap") await this.injectSyntheticRingInput("double-click", "watch");
      return;
    }
    if (!shell.isScreenOn()) {
      // Asleep, the mirror offers the sleep gestures: a tap shows the
      // Glanceboard for its timeout, and a double-tap and a hold are wake
      // gestures (Settings > Gestures). The mirror's hold has no real
      // release (the synthetic long-press releases at once, which would only
      // flash a board it showed), so where it is set to the Glanceboard it
      // counts as a tap.
      if (kind === "double-tap") await this.injectSyntheticRingInput("double-click", "watch");
      else if (kind === "tap" || (kind === "long-press" && wakeGestureDestination("hold") === "glanceboard")) {
        await this.injectSyntheticRingInput("click", "watch");
      } else if (kind === "long-press") await this.injectSyntheticRingInput("long-press", "watch");
      return;
    }
    if (kind !== "tap") {
      await this.injectSyntheticRingInput(MIRROR_TOUCH_GESTURES[kind], "watch");
      return;
    }
    const at = mirrorToPanelFraction(this.displayPreviewCrop, nx, ny);
    const x = Math.round(Math.min(1, Math.max(0, at.nx)) * screenWidth());
    const y = Math.round(Math.min(1, Math.max(0, at.ny)) * screenHeight());
    await this.handlePanelTap(x, y, "mirror");
  }

  private async handlePanelTap(x: number, y: number, source: "mirror" | "neural-band"): Promise<void> {
    if (source === "neural-band" && !this.canUseNeuralBandModalities()) return;
    this.appendLog(`${source} tap at ${x},${y}`);
    if (await shell.hitTestOverlay(x, y, source)) {
      this.requestShellRender();
      return;
    }
    const foreground = shell.foregroundWindow();
    const stripShown = sidebarStripVisible(shell.getFocus(), foreground?.appId);
    if (shell.focusStatusItemAt(x, y)) {
      this.appendLog(`${source} tap: status bar item`);
      this.requestShellRender();
      return;
    }
    if (stripShown && isOnSwitcherEdge(x, y, foreground?.heightMode ?? "min", foreground?.appId)) {
      const target = shell.windowAtSidebarPoint(x, y);
      if (target) {
        this.appendLog(`${source} tap: sidebar -> ${target.title}`);
        shell.focusWindow(target.windowId);
        shell.foregroundWindow()?.requestRender();
        this.requestShellRender();
      }
      return;
    }
    const window = shell.foregroundWindow();
    if (window) {
      const rect = appViewportRect(window.heightMode, window.appId);
      const inside = x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height;
      if ((inside || source === "mirror") && shell.getFocus() !== "window") {
        shell.focusWindow(window.windowId);
        this.requestShellRender();
      }
      if (inside && window.hitTest && (await window.hitTest(x - rect.x, y - rect.y, source))) {
        this.appendLog(`${source} tap: ${window.title} at ${x - rect.x},${y - rect.y}`);
        this.requestShellRender();
        return;
      }
    }
    if (source === "mirror") await this.injectSyntheticRingInput("click", "watch");
  }

  /** A document arrived via Android's Share intent: open it as a new window. */
  async openSharedTextDocument(text: string): Promise<void> {
    this.appendLog(`shared text document received (${text.length} chars)`);
    if (!shell.isScreenOn()) {
      shell.wake("sidebar");
    }
    const handler = ALL_APPS.find((app) => app.openSharedText);
    if (!handler?.openSharedText) {
      this.appendLog("no app handles shared text");
      return;
    }
    handler.openSharedText(this.buildAppContext(handler), "Shared text", text);
  }

  private startTextSettingEdit(setting: ConfigSettingString): void {
    this.startTextSettingsEdit([setting], setting.editorTitle);
  }

  private startTextSettingsEdit(
    settings: readonly ConfigSettingString[],
    title: string,
    onFinish?: () => void,
    toggle?: TextSettingsEditToggle,
    onCancel?: () => void,
  ): void {
    this.activeTextSettings = Array.from(settings.slice(0, 2));
    this.activeTextSettingOriginalValues = this.activeTextSettings.map((setting) => setting.get());
    this.activeTextEditorTitle = title;
    this.activeTextEditorOnFinish = onFinish ?? null;
    this.activeTextEditorToggle = toggle ?? null;
    this.activeTextEditorToggleOriginalValue = toggle?.setting.get() ?? false;
    this.activeTextEditorOnCancel = onCancel ?? null;
    this.emit();
  }

  /**
   * Begin voice capture with the provider chosen in settings. Used by both
   * push-to-talk and the Transcribe app. Android mic permission is the consent
   * gate even though the audio source is the G2 mic over BLE.
   */
  private pttCaptureGeneration = 0;

  private async startVoiceCapture(endpointing = false): Promise<void> {
    await this.beginVoiceCapture("ptt", endpointing);
  }

  private stopVoiceCapture(): Promise<void> | void {
    ++this.pttCaptureGeneration;
    return voiceControlBridge.stopPushToTalk();
  }

  // Windows that want continuous capture, and what each needs of it. They
  // share one stream, which runs while any of them wants it: one window
  // letting go must not cut off another.
  private readonly continuousClients = new Map<string, ContinuousCaptureOptions>();
  // The connection a continuous-capture start was last tried on (undefined:
  // none since the last teardown), so a window waiting on the glasses is
  // retried once per new session rather than on every frame.
  private continuousAttemptedOn: FaceclawCommunicatorBridge | null | undefined = undefined;

  private startContinuousVoiceCapture(client: string, options: ContinuousCaptureOptions = {}): void {
    this.continuousClients.set(client, options);
    this.syncContinuousRecording();
    this.retargetContinuousCapture();
    this.ensureContinuousCapture(true);
  }

  private stopContinuousVoiceCapture(client: string): void {
    if (!this.continuousClients.delete(client)) return;
    this.syncContinuousRecording();
    if (this.continuousClients.size > 0) {
      // The window that needed its own provider may be the one that left.
      this.retargetContinuousCapture();
      return;
    }
    try {
      voiceControlBridge.stopContinuousCapture();
    } finally {
      this.syncContinuousClaim();
    }
  }

  /**
   * Start continuous capture for the windows asking for it, unless it is
   * running or parked across a session outage. A window restored at launch
   * asks before the glasses connect, so this is retried on each new session
   * (from resumeVoiceCapture); `force` retries on the same one.
   */
  private ensureContinuousCapture(force = false): void {
    if (this.continuousClients.size === 0 || voiceControlBridge.holdsCapture("continuous")) return;
    // Nothing to capture from yet (still connecting, or charging): this is
    // not an attempt, so the session's first frame makes one.
    if (!this.canCaptureVoice()) return;
    if (!force && this.continuousAttemptedOn === this.communicator) return;
    const attemptedOn = this.communicator;
    this.continuousAttemptedOn = attemptedOn;
    void this.beginVoiceCapture("continuous")
      .then((outcome) => {
        // The connection changed under the permission check: not an attempt either.
        if (outcome === "skipped" && this.continuousAttemptedOn === attemptedOn) this.continuousAttemptedOn = undefined;
      })
      .finally(() => this.syncContinuousClaim());
  }

  /**
   * Whether a capture can start now: preview mode captures from the phone mic
   * (voiceCaptureOptions with a null communicator); otherwise a live glasses
   * session must be the source.
   */
  private canCaptureVoice(): boolean {
    return this.isPreviewDisplayActive() || (this.phase === "connected" && this.communicator !== null);
  }

  /**
   * Record to the first client's requested name while Save Recording is on
   * (it is toggled from those windows' menus, so this also runs when a
   * setting changes).
   */
  private syncContinuousRecording(): void {
    const name = saveRecordingSetting.get()
      ? Array.from(this.continuousClients.values(), (options) => options.recordAs).find(Boolean) ?? ""
      : "";
    voiceControlBridge.recordTo(name);
  }

  /** Move a running continuous capture onto the provider its windows now call for. */
  private retargetContinuousCapture(): void {
    voiceControlBridge.retargetContinuousCapture(this.voiceCaptureOptions(this.communicator));
  }

  /** The provider and language a continuous-capture window needs (Translate's), if any. */
  private transcriptionChoice(): TranscriptionChoice | undefined {
    for (const options of this.continuousClients.values()) {
      if (options.transcription) return options.transcription;
    }
    return undefined;
  }

  /**
   * How many of the glasses' microphones the continuous-capture windows call
   * for (the most any asks for), where the glasses can stream them
   * separately: G2 with the microphone channel in use. Otherwise 1, the
   * mixed stream.
   */
  private continuousMics(): MicCount {
    if (glassesTypeSetting.get() !== "g2" || !micControlSupported()) return 1;
    let mics: MicCount = 1;
    for (const options of this.continuousClients.values()) {
      if ((options.mics ?? 1) > mics) mics = options.mics!;
    }
    return mics;
  }

  /**
   * A recording as a capture of its own (see VoiceReplay), transcribed with
   * the provider and processing settings a microphone capture would get.
   * "My voice only" is left out: a recording is of whoever spoke.
   */
  private openVoiceReplay(path: string): VoiceReplay {
    return new VoiceReplay(path, () => ({ ...this.voiceCaptureOptions(null), speakerVerification: undefined }));
  }

  /**
   * Continuous capture's claim on the mic (the Microphones app and EvenHub
   * mic apps stand down while it is held) follows whether the capture really
   * holds the mic, not merely whether a window asked: a start that never
   * happened (no glasses yet, permission refused) must not idle every other
   * mic user.
   */
  private syncContinuousClaim(): void {
    voiceActivity.setActive(
      this.continuousClients.size > 0 && voiceControlBridge.holdsCapture("continuous"),
      CONTINUOUS_CAPTURE_HOLDER,
    );
  }

  /**
   * Provider and key settings for a capture on the given connection; a null
   * communicator means preview-only mode, where the phone's own microphone
   * stands in for the G2 mic.
   */
  private voiceCaptureOptions(communicator: FaceclawCommunicatorBridge | null) {
    // A window that needs its own provider and language sets them for every
    // capture while it is open, so push-to-talk still shares its stream.
    // Otherwise only Whisper server is told a language (its own setting).
    const choice = this.transcriptionChoice();
    const provider = choice?.provider ?? voiceProviderSetting.get();
    // Separate microphones only come from connected glasses.
    const mics = communicator ? this.continuousMics() : 1;
    const micConfig = mics === 1 ? null : micArrayCaptureConfig(mics);
    return {
      communicator: communicator?.getNativeCommunicator() ?? null,
      usePhoneMic: communicator === null,
      micArray: micConfig ? { configure: encodeMicControl("configure", micConfig) } : null,
      // Stored in a recording of the capture (see Save Recording).
      captureInfo: {
        glasses: communicator ? glassesModelName() : null,
        mics,
        micConfig: micConfig && {
          source: micConfig.source,
          channelMask: micConfig.channelMask,
          codec: micConfig.codec,
          format: micConfig.format,
          sampleRateHz: micConfig.sampleRateHz,
          directionDetection: micConfig.beamform,
        },
      },
      provider,
      language: choice ? choice.language : provider === "whisper-server" ? whisperServerLanguageSetting.get() : "",
      elevenLabsApiKey: elevenLabsApiKeySetting.get(),
      openAiApiKey: openAiApiKeySetting.get(),
      sonioxApiKey: sonioxApiKeySetting.get(),
      whisperServerUrl: whisperServerUrlSetting.get(),
      whisperServerModel: whisperServerModelSetting.get(),
      whisperServerApiKey: whisperServerApiKeySetting.get(),
      // "My voice only" (Microphones app): verify command utterances
      // against the enrolled wearer voice-print; non-matching speakers'
      // finals are suppressed by the bridge.
      speakerVerification: wearerVerificationOptions() ?? undefined,
      // The Microphones app's processing config applies to every capture:
      // spectral noise suppression and the Sonic Radar listening beam.
      ...micSession.captureProcessingOptions(),
    };
  }

  /**
   * Restart the mic for a capture that a previous session left holding, and
   * start a continuous capture asked for before this session. Cheap to call
   * per frame: it does nothing unless one is actually waiting.
   */
  private resumeVoiceCapture(): void {
    const communicator = this.communicator;
    if (!communicator || this.phase !== "connected") return;
    if (voiceControlBridge.hasSuspendedCapture()) {
      this.appendLog("resuming voice capture on the new glasses session");
      voiceControlBridge.resumeCapture(this.voiceCaptureOptions(communicator));
    }
    // A continuous capture asked for before this session existed.
    this.ensureContinuousCapture();
  }

  /**
   * Gate for opening the voice dialog (the shell asks before pushing the
   * layer). Connected sessions always proceed — the mic permission prompt,
   * if needed, appears over the open dialog as it always has. Preview mode
   * captures from the phone mic, so a missing permission turns the tap into
   * the system permission prompt instead of a dialog that would listen to
   * nothing; a grant lets the dialog open right away.
   */
  private async prepareVoiceCapture(): Promise<boolean> {
    if (!this.isPreviewDisplayActive()) {
      // The mic belongs to the EvenHub plugin task. A dialog that a wake
      // gesture opens (Settings > Gestures) comes with a wake still
      // under way, so it waits for the session that wake is restoring.
      if (this.evenHubSessionSuspended || this.evenHubResumePromise) await this.ensureEvenHubSessionActive();
      return true;
    }
    if (hasMicrophonePermission()) return true;
    const granted = await requestMicrophonePermission();
    if (!granted) {
      this.appendLog("voice input blocked: microphone permission denied");
    }
    return granted;
  }

  /**
   * Resolves to "started" once the capture was asked of the bridge, "skipped"
   * when there was nothing to capture from or the request was overtaken while
   * permission was pending, and "failed" when permission was refused or the
   * start threw.
   */
  private async beginVoiceCapture(
    kind: "ptt" | "continuous",
    endpointing = false,
  ): Promise<"started" | "skipped" | "failed"> {
    const pttGeneration = kind === "ptt" ? ++this.pttCaptureGeneration : 0;
    const previewCapture = this.isPreviewDisplayActive();
    if (!this.canCaptureVoice()) {
      return "skipped";
    }
    const communicator = this.communicator;
    // The system prompt appears on the phone; tell the glasses dialog so it
    // sends the user there rather than claiming to listen.
    if (!hasMicrophonePermission()) voiceControlBridge.reportPermissionPrompt();
    return ensureVoicePermissions()
      .then((): "started" | "skipped" => {
        if (kind === "ptt" && pttGeneration !== this.pttCaptureGeneration) return "skipped";
        if (previewCapture) {
          if (!this.isPreviewDisplayActive()) return "skipped";
        } else if (this.phase !== "connected" || this.communicator !== communicator) {
          return "skipped";
        }
        const options = { ...this.voiceCaptureOptions(communicator), endpointing };
        if (kind === "ptt") {
          voiceControlBridge.startPushToTalk(options);
        } else {
          // Every window may have let go while permission was pending.
          if (this.continuousClients.size === 0) return "skipped";
          // Claimed before the capture starts so the Microphones app and
          // EvenHub mic apps stand down first, as they do for the voice dialog.
          voiceActivity.setActive(true, CONTINUOUS_CAPTURE_HOLDER);
          voiceControlBridge.startContinuousCapture(options);
        }
        return "started";
      })
      .catch((error): "failed" => {
        this.appendLog(`voice permission failed: ${this.formatError(error)}`);
        if (!hasMicrophonePermission()) voiceControlBridge.reportPermissionDenied();
        else voiceControlBridge.reportStartFailed(this.formatError(error));
        return "failed";
      });
  }

  private endTextSettingEdit(): void {
    const finishedSettings = this.activeTextSettings;
    // Closing without the done key is a cancel from the caller's point of view.
    // finishTextSettingEdit clears this first, so a completed edit never fires it.
    const onCancel = this.activeTextEditorOnCancel;
    this.activeTextSettings = [];
    this.activeTextSettingOriginalValues = [];
    this.activeTextEditorTitle = "";
    this.activeTextEditorOnFinish = null;
    this.activeTextEditorToggle = null;
    this.activeTextEditorOnCancel = null;
    this.emit();
    onCancel?.();
    if (finishedSettings.includes(nightscoutSiteUrlSetting) || finishedSettings.includes(nightscoutApiTokenSetting)) {
      void this.refreshNightscoutAfterSettingsChange();
    }
  }

  /**
   * Finish the active edit from the phone side (e.g. the IME's done key):
   * ends the edit session and navigates the Settings app's glasses editor
   * out of the edit page.
   */
  finishActiveTextSettingEdit(): void {
    if (!this.activeTextSettings.length) return;
    const invalid = this.activeTextSettings.find(setting => setting.validationError());
    if (invalid) {
      void Dialogs.alert({ title: invalid.editorTitle, message: invalid.validationError()!, okButtonText: "OK" });
      return;
    }
    const onFinish = this.activeTextEditorOnFinish;
    // Completing is not cancelling: drop the cancel callback before
    // endTextSettingEdit, which fires whatever is still set.
    this.activeTextEditorOnCancel = null;
    const closesGlassesEditor = this.activeTextSettings.length === 1;
    this.endTextSettingEdit();
    if (closesGlassesEditor && this.textEditorHost?.closeTextEditor()) {
      this.textEditorHost.requestRender();
    }
    onFinish?.();
  }

  /**
   * The phone editor's Cancel button: put back the values the edit started
   * with, end the edit as a cancel (the caller's onCancel fires), and
   * navigate the Settings app's glasses editor out of the edit page.
   */
  cancelActiveTextSettingEdit(): void {
    if (!this.activeTextSettings.length) return;
    this.activeTextSettings.forEach((setting, index) => {
      const original = this.activeTextSettingOriginalValues[index] ?? "";
      if (setting.get() !== original) setting.set(original);
    });
    const toggle = this.activeTextEditorToggle;
    if (toggle && toggle.setting.get() !== this.activeTextEditorToggleOriginalValue) {
      toggle.setting.set(this.activeTextEditorToggleOriginalValue);
    }
    const closesGlassesEditor = this.activeTextSettings.length === 1;
    this.endTextSettingEdit();
    if (closesGlassesEditor && this.textEditorHost?.closeTextEditor()) {
      this.textEditorHost.requestRender();
    }
  }

  private updateTextSetting(setting: ConfigSettingString, value: string): void {
    if (setting.get() !== value) {
      setting.set(value);
      this.emit();
      this.previewOrRenderAfterTextSettingChange();
    }
  }

  private async refreshNightscoutAfterSettingsChange(): Promise<void> {
    await nightscoutBridge.refreshNow().catch((error) => {
      this.appendLog(`nightscout settings refresh failed: ${this.formatError(error)}`);
    });
  }

  private previewOrRenderAfterTextSettingChange(): void {
    // Echo phone-side keystrokes into the Settings app's glasses editor.
    if (this.textEditorHost?.isTextEditorOnTop()) {
      this.textEditorHost.requestRender();
    }
  }

  private async handleInputEvent(event: DashboardInputEvent): Promise<void> {
    const frameId =
      event.frameId > 0 ? event.frameId : frameTimings.startFrame(`input:${event.kind} (untracked source)`);
    const label = event.kind === "neural-band" ? event.action : eventLabel(event.kind, event.eventType);
    frameTimings.logFrame(frameId, `TS input handler start: ${event.kind} ${label}`);
    let frameOwned = false;
    try {
      if (event.kind === "sys-event" && event.eventType === OsEventTypeList.HEAD_DOWN_EVENT) {
        // Only the Glanceboard cares (it ends a head-tilt showing); never
        // shell input, so it can't count as activity or wake anything.
        const glanceEvent = this.glance.eventForGesture("head-down");
        if (glanceEvent) {
          await this.glance.handleEvent(glanceEvent, frameId);
          frameOwned = true;
        }
        return;
      }
      const inputEvent = event.kind === "neural-band"
        ? makeInputEvent({ type: neuralBandInputType(event.action), source: "neural-band" })
        : rawInputEventToInputEvent(event);
      if (!acceptInput(inputEvent)) return;
      // The gesture, plus which app is on screen and whether input goes to it,
      // the sidebar, or a shell overlay. Java only knows the raw event codes,
      // and without the target the export says what was pressed but not who
      // spent the time drawing the answer.
      frameTimings.annotateFrame(frameId, `${inputEvent.type} ${shell.describeInputTarget()}`);
      if (this.glassesLocked) {
        const ringDoubleTap =
          inputEvent.type === "double-click" &&
          event.kind !== "neural-band" &&
          (event.eventSource === EventSourceType.TOUCH_EVENT_FROM_RING ||
            event.eventSource === EventSourceType.TOUCH_EVENT_FROM_WATCH);
        const bandDisplayToggle = event.kind === "neural-band" &&
          (inputEvent.type === "double-click" || inputEvent.type === "screen-toggle");
        const suspendedDisplayWake = inputEvent.type === "display-wake";
        if (ringDoubleTap || bandDisplayToggle || suspendedDisplayWake) {
          if (shell.isScreenOn()) {
            if (ringDoubleTap || bandDisplayToggle) shell.sleep();
          } else {
            shell.wake("sidebar");
            const ready = await frameTimings.spanAsync(frameId, "wake-barrier", () =>
              this.ensureEvenHubSessionActive(frameId),
            );
            if (!ready) {
              this.appendLog("EvenHub wake barrier timed out for locked display");
            }
          }
          frameTimings.finishFrame(frameId, "locked display toggled");
          frameOwned = true;
        }
        return;
      }
      if (event.kind !== "neural-band" && !shell.isScreenOn()) {
        // The Glanceboard sees sleep-time gestures first: a tap, a head
        // tilt or a wake gesture set to it shows it (the shell would ignore
        // them), and a wake gesture set to something else while it is up
        // dismisses it and falls through to the shell's wake below.
        const glanceEvent = this.glanceEventFor(inputEvent, event);
        if (glanceEvent?.type === "dismiss") {
          this.glance.dismiss();
        } else if (glanceEvent) {
          frameTimings.annotateFrame(frameId, `glanceboard ${glanceEvent.type}`);
          await this.glance.handleEvent(glanceEvent, frameId);
          frameOwned = true;
          return;
        }
      }
      const wakewordShouldWake =
        event.kind === "even-ai" &&
        event.eventType === EvenAIStatus.EVEN_AI_WAKE_UP &&
        wakeWordActionSetting.get() !== "off";
      const displayShouldWake = event.kind === "display-wake";
      let shellPreWoke = false;
      if (wakewordShouldWake || displayShouldWake) {
        if (!shell.isScreenOn()) {
          shellPreWoke = displayShouldWake ? shell.applyDisplayWake(inputEvent) : shell.wake("sidebar");
        }
        if (shellPreWoke || this.evenHubSessionSuspended || this.evenHubResumePromise) {
          const ready = await frameTimings.spanAsync(frameId, "wake-barrier", () =>
            this.ensureEvenHubSessionActive(frameId),
          );
          if (!ready) {
            this.appendLog(`EvenHub wake barrier timed out for ${event.kind}`);
          }
        }
      }
      frameTimings.spanStart(frameId, "handle-input");
      let outcome: ShellInputOutcome;
      try {
        // The shell consumes its reserved gestures and forwards the rest to
        // the focused window; the outcome says which surfaces changed.
        outcome = await shell.receiveInput(inputEvent, frameId);
      } finally {
        frameTimings.spanEnd(frameId, "handle-input");
      }
      if (shellPreWoke && !outcome.shell) {
        outcome = { ...outcome, shell: true };
      }

      if (event.kind === "watch-gesture") {
        this.appendLog(`watch-gesture ${eventLabel(event.kind, event.eventType)}`);
      }
      if (event.kind === "sys-event") {
        this.lastSys = `${sourceName(event.eventSource)}/${eventName(event.eventType)}`;
        this.appendLog(`sys-event ${this.lastSys}`);
        if (
          event.eventType === OsEventTypeList.ABNORMAL_EXIT_EVENT ||
          event.eventType === OsEventTypeList.SYSTEM_EXIT_EVENT
        ) {
          this.appendLog("display state invalidated by firmware exit event");
        }
        if (
          event.eventSource === EventSourceType.TOUCH_EVENT_FROM_RING ||
          event.eventSource === EventSourceType.TOUCH_EVENT_FROM_WATCH
        ) {
          this.lastInput = eventName(event.eventType);
        }
      }

      if (outcome.shell) {
        // Pass frameId as the cause, not the owner: the chrome render gets its
        // own child frame under this one, so the export shows the input and
        // every render it triggered on a single timeline.
        this.requestShellRender(frameId);
      }
      if (outcome.window) {
        // The window adapter owned frameId (render or explicit finish).
        frameOwned = true;
      } else if (outcome.shell) {
        frameOwned = true;
        frameTimings.finishFrame(frameId, "handled by shell; chrome render spawned");
      }
    } finally {
      if (!frameOwned) {
        frameTimings.finishFrame(frameId, "discarded: input did not trigger a render");
      }
    }
  }

  /** Re-send the head-tilt angle when it changed (the setting, from either settings UI, or the Glanceboard toggle). */
  private applyGlanceAngleIfChanged(): void {
    const degrees = glanceAngleTriggerDegrees();
    if (degrees === this.lastGlanceAngleDegrees) return;
    this.lastGlanceAngleDegrees = degrees;
    applyGlanceAngle();
  }

  /**
   * Tell the keyboard bridge whether the session can host a keyboard: a G2
   * on firmware with the bridge, connected and in use. While the glasses
   * charge in their case the link stays up but nobody is typing, so the
   * firmware is told to let the keyboard go.
   */
  private syncKeyboardLink(): void {
    const up =
      this.phase === "connected" &&
      this.customFirmwareConfirmed &&
      glassesTypeSetting.get() === "g2";
    // Charging, or a disconnect the user asked for: the link is still up, so
    // the DISABLE gets out ahead of everything the teardown sends.
    if (up) keyboardService.linkReady();
    else keyboardService.linkLost(this.phase === "charging" || this.phase === "disconnecting");
  }

  /**
   * The Glanceboard event a sleep-time input means, or null when the shell
   * should see the input as usual. A display-wake carries the head-tilt
   * gesture (HEAD_UP_EVENT) as a tilt, which lasts until the head-down; the
   * double-tap display-wake is the Double-tap wake gesture, and any other is
   * the regular UI's wake.
   */
  private glanceEventFor(inputEvent: InputEvent, event: RawInputEvent): GlanceEvent | null {
    if (inputEvent.type === "display-wake") {
      if (event.eventType !== OsEventTypeList.HEAD_UP_EVENT) {
        return inputEvent.doubleTap ? this.glance.eventForGesture("double-click") : null;
      }
      const glanceEvent = this.glance.eventForGesture("head-tilt");
      if (glanceEvent?.type !== "tilt") return glanceEvent;
      const maxMs = glanceTiltMaxMs({
        capMs: glanceEvent.maxMs === undefined ? GLANCE_TILT_MAX_MS : glanceEvent.maxMs,
        resumedSession: this.evenHubSessionSuspended || this.evenHubResumePromise !== null,
        triggerDegrees: glassesHeadUpTrigger() ?? (glanceAngleTriggerDegrees() || null),
        tapTimeoutMs: glanceTapTimeoutMs(),
      });
      return { type: "tilt", maxMs };
    }
    return this.glance.eventForGesture(inputEvent.type);
  }

  /** Launch or focus an in-process singleton app (notifications, debug tests). */
  private async launchInProcessApp(
    windowId: string,
    surfaceId: string,
    create: (options: InProcessAppOptions) => InProcessWindow,
  ): Promise<void> {
    const existing = this.inProcessApps.get(windowId);
    if (existing) {
      shell.focusWindow(windowId);
      this.requestShellRender();
      return;
    }
    const app = this.createInProcessApp(windowId, surfaceId, create);
    await this.configureWindowSurface(surfaceId, false, app.window.heightMode);
    shell.focusWindow(windowId);
    this.requestShellRender();
    this.appendLog(`launched ${windowId}`);
  }

  /**
   * An in-process singleton app's window, opened in the background (neither
   * foregrounded nor focused) unless it is open already: for the shell to
   * bring forward itself (the Notifications window under a notification
   * selected in the switcher, or an app widget's window under the widget). The bridge runs calls in order, so the
   * shell may foreground it at once: its surface's visibility is settled
   * when the configure call is queued, ahead of any frame.
   */
  private openInProcessAppInBackground(
    windowId: string,
    surfaceId: string,
    create: (options: InProcessAppOptions) => InProcessWindow,
  ): { window: InProcessWindow; opened: boolean } {
    const existing = this.inProcessApps.get(windowId);
    if (existing) return { window: existing, opened: false };
    const app = this.createInProcessApp(windowId, surfaceId, create);
    void this.configureWindowSurface(surfaceId, this.isForegroundWindow(windowId), app.window.heightMode).catch((error) => {
      this.appendLog(`${windowId} surface configure failed: ${this.formatError(error)}`);
    });
    this.appendLog(`opened ${windowId} in the background`);
    return { window: app, opened: true };
  }

  /** Create an in-process singleton app's window and register it with the shell. */
  private createInProcessApp(
    windowId: string,
    surfaceId: string,
    create: (options: InProcessAppOptions) => InProcessWindow,
  ): InProcessWindow {
    const app = create({
      actions: {
        ...this.sharedActions,
        requestRender: () => {}, // rebound by createInProcessWindow
      },
      submitFrame: (planes, paintMs, frameId) => this.submitWindowFrame(surfaceId, planes, paintMs, frameId),
      setSurfaceVisible: (visible) => this.setWindowSurfaceVisible(surfaceId, visible),
      removeSurface: () => this.removeWindowSurface(surfaceId),
      reconfigureSurface: (heightMode) => {
        // Resize the surface rect to the new band; a foreground window stays
        // visible. The shell re-renders so the chrome (top bar) follows.
        void this.configureWindowSurface(surfaceId, this.isForegroundWindow(windowId), heightMode);
        this.requestShellRender();
      },
      onClosed: () => {
        this.inProcessApps.delete(windowId);
      },
    });
    this.inProcessApps.set(windowId, app);
    shell.registerWindow(app.window);
    return app;
  }

  /** Get or spawn the worker host for an app. */
  private ensureWorkerHost(appId: string, createWorker: () => Worker): WorkerAppHost {
    const existing = this.appHosts.get(appId);
    if (existing) return existing;
    const host = new WorkerAppHost({
      appId,
      worker: createWorker(),
      onStopping: () => { if (this.appHosts.get(appId) === host) this.appHosts.delete(appId); },
      configureSurface: (surfaceId, visible, heightMode) =>
        this.configureWindowSurface(surfaceId, visible, heightMode),
      setSurfaceVisible: (surfaceId, visible) => this.setWindowSurfaceVisible(surfaceId, visible),
      removeSurface: (surfaceId) => this.removeWindowSurface(surfaceId),
      requestShellRender: () => this.requestShellRender(),
      openSettings: (section) => this.openSettings(section),
      startTextSettingEdit: (settingId) => {
        const setting = getStringSettingById(settingId);
        if (setting) {
          this.startTextSettingEdit(setting);
        } else {
          this.appendLog(`worker requested edit of unknown setting ${settingId}`);
        }
      },
      endTextSettingEdit: () => this.endTextSettingEdit(),
      unhandledKey: (event) => keyboardService.handleUnhandledKey(event as KeyEvent),
    });
    this.appHosts.set(appId, host);
    return host;
  }

  /** The services an app's launch/boot callbacks may use; see AppContext. */
  private buildAppContext(app: AppDefinition): AppContext {
    return {
      appId: app.appId,
      apps: ALL_APPS,
      actions: this.sharedActions,
      launchApp: (appId, params) => this.launchApp(appId, params),
      uninstallApp: (appId) => this.uninstallApp(appId),
      launchInProcessApp: (windowId, surfaceId, create) => this.launchInProcessApp(windowId, surfaceId, create),
      openInProcessAppInBackground: (windowId, surfaceId, create) =>
        this.openInProcessAppInBackground(windowId, surfaceId, create),
      ensureWorkerHost: (createWorker) => this.ensureWorkerHost(app.appId, createWorker),
      submitWindowFrame: (surfaceId, planes, paintMs, frameId) =>
        this.submitWindowFrame(surfaceId, planes, paintMs, frameId),
      setWindowSurfaceVisible: (surfaceId, visible) => this.setWindowSurfaceVisible(surfaceId, visible),
      requestShellRender: () => this.requestShellRender(),
      appendLog: (message) => this.appendLog(message),
      setTextEditorHost: (host) => {
        this.textEditorHost = host;
      },
    };
  }

  /** Save which apps are open (and which is foreground) for restoreOpenApps. */
  private persistOpenApps(): void {
    if (!this.openAppsRestored || this.suppressOpenAppsPersist) return;
    const open: string[] = [];
    for (const window of shell.getWindows()) {
      if (window.appId === "launcher" || window.restoresApp === false) continue;
      if (!open.includes(window.appId)) open.push(window.appId);
    }
    const foreground = shell.foregroundWindow();
    savePersistedOpenApps({ open, foreground: foreground && foreground.restoresApp !== false ? foreground.appId : null });
  }

  /**
   * Reopen the apps that were open when the app last ran — a development
   * convenience so installing a new build restores the working set. Shallow by
   * design: apps relaunch fresh (no within-app state), and multi-window apps
   * reopen only their primary window. Runs once, on reaching the main page;
   * windows opened here get compositor surfaces at connect like any launch.
   */
  async restoreOpenApps(): Promise<void> {
    if (this.openAppsRestored) return;
    this.openAppsRestored = true;
    const saved = loadPersistedOpenApps();
    if (!saved.open.length) return;
    const known = new Set(ALL_APPS.map((app) => app.appId));
    this.suppressOpenAppsPersist = true;
    try {
      for (const appId of saved.open) {
        if (!known.has(appId) && !getInstalledEvenHubAppById(appId) && !installedEvenCardApp(appId)) continue;
        try {
          await this.launchApp(appId);
        } catch (error) {
          this.appendLog(`restore of ${appId} failed: ${this.formatError(error)}`);
        }
      }
      const foreground = saved.foreground
        ? shell.getWindows().find((window) => window.appId === saved.foreground)
        : undefined;
      if (foreground) shell.focusWindow(foreground.windowId);
    } finally {
      this.suppressOpenAppsPersist = false;
    }
    // Re-save the canonical post-restore state (drops apps that failed to open).
    this.persistOpenApps();
    this.requestShellRender();
  }

  /** Open or focus the Settings app, optionally on a section (by label). */
  private openSettings(section?: string): void {
    void this.launchApp("settings", { section }).catch((error) => {
      this.appendLog(`settings launch failed: ${this.formatError(error)}`);
    });
  }

  /**
   * Launch an app by id: the launcher grid, assistant tools, window-menu
   * Settings item, and open-apps restore all come through here. Apps with an
   * open window focus it instead of opening another.
   */
  private async launchApp(appId: string, params?: AppLaunchParams): Promise<void> {
    const app = ALL_APPS.find((entry) => entry.appId === appId);
    if (app) {
      await app.launch(this.buildAppContext(app), params);
      return;
    }
    const host = ALL_APPS.find((entry) => entry.appId === "evenhub")!;
    // An installed EvenHub app's dashboard card, in a window of its own.
    if (await launchEvenHubCard(this.buildAppContext({ ...host, appId }), appId)) return;
    const installed = getInstalledEvenHubAppById(appId);
    if (installed) {
      if (!isInstalledPackagePresent(installed.packageId)) {
        // The registry knows the app but its package is gone (a settings
        // import after a reinstall): offer the store's Reinstall page.
        this.appendLog(`evenhub: package missing for ${installed.packageId}; opening store page`);
        await openEvenHubStoreForPackage(this.buildAppContext(host), installed);
        return;
      }
      await launchInstalledPackage(this.buildAppContext({ ...host, appId }), installed);
      return;
    }
    this.appendLog(`unknown app: ${appId}`);
  }

  private async uninstallApp(appId: string): Promise<void> {
    const packageId = installedEvenHubPackageId(appId);
    if (!packageId) {
      this.appendLog(`app is not uninstallable: ${appId}`);
      return;
    }
    closeRunningPackage(packageId);
    if (uninstallEvenHubPackage(packageId)) {
      this.appendLog(`evenhub: uninstalled ${packageId}`);
    }
  }

  /**
   * Create/refresh a window surface on the compositor, if a display target exists.
   *
   * `visible` may be a function, asked only after the surface is configured,
   * right when the visibility call is queued. Callers that loop over windows
   * or resize one in place must pass one (isForegroundWindow): the configure
   * call yields, the foreground can change meanwhile, and a visibility decided
   * before the await then lands AFTER the focus change's own calls, since the
   * bridge runs Java calls in order. At startup, restoreOpenApps focuses
   * windows while connect() registers surfaces, so a foreground read before
   * that loop left the old window visible and the new foreground hidden.
   */
  private async configureWindowSurface(
    surfaceId: string,
    visible: boolean | (() => boolean),
    heightMode: WindowHeightMode = "min",
    // ensurePreviewDisplay passes its not-yet-published target explicitly.
    target: DisplayTarget | null = this.display,
  ): Promise<void> {
    if (!target) return;
    const rect = appViewportRect(heightMode, shell.getWindows().find((window) => window.surfaceId === surfaceId)?.appId);
    this.windowSurfaceRects.set(surfaceId, JSON.stringify(rect));
    await target.configureSurface(surfaceId, { ...rect, zOrder: 0, transparency: "opaque" });
    await target.setSurfaceVisible(surfaceId, typeof visible === "function" ? visible() : visible);
  }

  /** Each window surface's rect as last configured (applySwitcherBarHeight skips those that stay). */
  private readonly windowSurfaceRects = new Map<string, string>();

  /** A late answer to "is this window in front?", for configureWindowSurface. */
  private isForegroundWindow(windowId: string): () => boolean {
    return () => shell.foregroundWindow()?.windowId === windowId;
  }

  private removeWindowSurface(surfaceId: string): void {
    this.windowSurfaceRects.delete(surfaceId);
    const display = this.display;
    if (!display) return;
    void display.removeSurface(surfaceId).catch((error) => {
      this.appendLog(`surface removal failed: ${this.formatError(error)}`);
    });
  }

  /** Submit a painted frame for an in-process window (e.g. the launcher). */
  private async submitWindowFrame(surfaceId: string, planes: Plane[], paintMs: number, frameId: number): Promise<void> {
    const display = this.display;
    if (!display || this.phase === "charging") {
      frameTimings.finishFrame(frameId, "discarded: window frame with no display target");
      return;
    }
    const fingerprint = frameTimings.span(frameId, "fingerprint", () => planesFingerprint(planes));
    // An identical repaint (e.g. every in-process window re-renders when the
    // switcher brings it to the foreground) would flatten, encode and
    // composite only to be deduped before sending.
    if (display.isSurfaceCurrent(surfaceId, fingerprint)) {
      frameTimings.finishFrame(frameId, "discarded: surface unchanged");
      return;
    }
    const { image, draws } = frameTimings.span(frameId, "flatten", () => flattenPlanesWithDraws(planes));
    const buffer = frameTimings.span(frameId, "to8bpp", () => image.to8bppBuffer());
    const preparedDraws = frameTimings.span(frameId, "prepareFrameDraws", () => prepareFrameDraws(draws));
    await frameTimings.spanAsync(frameId, "submit", () =>
      display.submitSurfaceFrame(
        surfaceId,
        buffer,
        { x: 0, y: 0, width: image.width, height: image.height },
        fingerprint,
        paintMs,
        frameId,
        preparedDraws,
      ),
    );
  }

  /** Flip a window surface's compositor visibility; fire-and-forget. */
  private setWindowSurfaceVisible(surfaceId: string, visible: boolean): void {
    const display = this.display;
    if (!display) return;
    void display.setSurfaceVisible(surfaceId, visible).catch((error) => {
      this.appendLog(`surface visibility change failed: ${this.formatError(error)}`);
    });
  }

  /**
   * Re-render and resubmit the shell surface (sidebar, top bar, shell
   * overlays). Coalesces like requestRender: one render in flight, at most
   * one queued.
   */
  requestShellRender(causeFrameId = 0): void {
    this.neuralBandModalities.syncFocus();
    // Remember the input frame that asked for this chrome repaint so
    // renderShell can nest its frame under it; without that link an input
    // event and the shell render it caused show up as two unrelated frames
    // and the real input-to-pixels latency is never measured.
    if (causeFrameId > 0 && this.pendingShellRenderCauseFrameId === 0) {
      this.pendingShellRenderCauseFrameId = causeFrameId;
    }
    if (this.shellRenderInProgress) {
      this.shellRenderQueued = true;
      return;
    }
    this.shellRenderInProgress = true;
    void (async () => {
      try {
        do {
          this.shellRenderQueued = false;
          await this.renderShell();
        } while (this.shellRenderQueued);
      } catch (error) {
        this.appendLog(`shell render failed: ${this.formatError(error)}`);
      } finally {
        this.shellRenderInProgress = false;
      }
    })();
  }

  private async renderShell(): Promise<void> {
    const causeFrameId = this.pendingShellRenderCauseFrameId;
    this.pendingShellRenderCauseFrameId = 0;
    const frameId = frameTimings.startFrame("render:shell", causeFrameId);
    frameTimings.annotateFrame(frameId, shell.describeInputTarget());
    // Nothing to send a frame to: stop here, BEFORE painting. This check used
    // to run only after the paint, which made a no-display state a
    // main-thread busy loop: paint (~55 ms) -> endRenderPass reports stale
    // data -> requestShellRender re-queues (shellRenderQueued, since a render
    // is in progress) -> the display check discards the work -> the do/while
    // in requestShellRender goes straight round again. Measured on a device
    // with the glasses not presenting: 40 of 40 frames discarded, ~19 a
    // second, enough to starve input and ANR. Leaving early costs nothing and
    // breaks the loop, because the re-request lives downstream of this point.
    if (!this.display || this.phase === "charging") {
      frameTimings.finishFrame(frameId, "discarded: shell render with no display target");
      return;
    }
    const wantFreshData = this.nextShellRenderWantsFreshData;
    this.nextShellRenderWantsFreshData = false;
    if (wantFreshData) frameTimings.logFrame(frameId, "follow-up repaint that must not use cached data");
    beginRenderPass(!wantFreshData);
    const paintStartedAtMs = Date.now();
    const planes = frameTimings.span(frameId, "paint", () => frameTimings.runWithFrame(frameId, () => {
      const cursor = this.neuralBandCursor;
      return shell.paintScene(cursor ? neuralBandCursorPlane(cursor, this.neuralBandCursorKey) : undefined);
    }));
    const paintMs = Date.now() - paintStartedAtMs;
    const paintUsedStaleData = endRenderPass();
    if (paintUsedStaleData) {
      // Repaint with fresh data (e.g. notification icons) once this frame is
      // out; mirrors renderDashboard's stale-data contract. Linked to this
      // frame so the export shows one input costing two round trips instead of
      // an unexplained extra render.
      this.nextShellRenderWantsFreshData = true;
      this.requestShellRender(frameId);
    }
    // The display-target check that used to live here now runs before the
    // paint, at the top of this function. Nothing between the two can change
    // it -- paintScene is synchronous and there is no await in between -- so
    // repeating it here is dead code, and the compiler agrees: the early
    // return narrows this.phase, making the "charging" comparison impossible.
    const display = this.display;
    await frameTimings.spanAsync(frameId, "submit", () => display.submitShellScene(planes, paintMs, frameId));
    // Backpressure: the next shell render waits for this one to reach the
    // glasses. Timing out here means the loop was blocked for the full timeout
    // and any input arriving meanwhile had its chrome repaint delayed, so say
    // so in the frame rather than leaving a silent stall. (The preview target
    // resolves immediately; nothing transmits.)
    const outcome = await display.waitForFrameFinished(frameId, FRAME_TRANSMIT_BACKPRESSURE_TIMEOUT_MS);
    if (outcome === null) {
      frameTimings.logFrame(
        frameId,
        `still unsent after ${FRAME_TRANSMIT_BACKPRESSURE_TIMEOUT_MS}ms; shell render loop released`,
      );
    }
    this.schedulePreviewUpdate();
  }

  private handleAndroidNotificationPosted(notificationKey: string): void {
    // The tray shows the notification at once; its popup waits out a short
    // delay, so one withdrawn right away (see NotificationPopupDelay) never shows.
    const notification = readActiveNotifications(ALL_NOTIFICATIONS).find((item) => item.key === notificationKey);
    if (notification && shouldPopUpNewNotification(notification.packageName)) {
      this.notificationPopups.post(notificationKey, notificationPopupDelayMs(notification));
    }
    this.requestShellRender();
  }

  private handleAndroidNotificationRemoved(notificationKey: string): void {
    if (this.notificationPopups.withdraw(notificationKey)) {
      this.appendLog(`android notification ${notificationKey} withdrawn before its popup`);
    }
    try {
      shell.notificationRemoved(notificationKey);
    } catch (error) {
      this.appendLog(`closing a removed notification's popup failed: ${this.formatError(error)}`);
    }
    this.requestShellRender();
  }

  /** A posted notification waited out its popup delay: show it, if it is still there. */
  private popUpAndroidNotification(notificationKey: string): void {
    try {
      const notification = readActiveNotifications(ALL_NOTIFICATIONS).find((item) => item.key === notificationKey);
      if (!notification || !shouldPopUpNewNotification(notification.packageName)) return;
      // New notifications open a shell modal over the app viewport; if the
      // screen was off, wake for it and go back to sleep when it is closed.
      // Waking while already on would steal focus, so only wake from sleep.
      const wokeScreen = shell.isScreenOn() ? false : shell.wake("sidebar");
      if (wokeScreen) {
        this.appendLog("android notification woke the screen");
      }
      shell.openNotificationModal(notificationKey, wokeScreen);
      this.requestShellRender();
    } catch (error) {
      this.appendLog(`notification popup failed: ${this.formatError(error)}`);
    }
  }

  private async playBuzzerSequence(payload: Uint8Array): Promise<void> {
    if (this.phase !== "connected" || !this.communicator) {
      return;
    }
    await this.communicator.playBuzzerSequence(payload);
  }

  private clearDashboardTimer(): void {
    this.cancelEvenHubSuspendTimer();
    if (this.shellRefreshTimer) {
      clearInterval(this.shellRefreshTimer);
      this.shellRefreshTimer = null;
    }
    if (this.previewTimer) {
      clearInterval(this.previewTimer);
      this.previewTimer = null;
    }
    if (this.previewTrailingTimer) {
      clearTimeout(this.previewTrailingTimer);
      this.previewTrailingTimer = null;
    }
    if (this.screenTimeoutTimer) {
      clearInterval(this.screenTimeoutTimer);
      this.screenTimeoutTimer = null;
    }
  }

  private setPhase(phase: ConnectionPhase): void {
    if (this.phase === phase) return;
    this.phase = phase;
    if (phase !== "connected" && !this.isPreviewDisplayActive()) this.resetNeuralBandInput();
    this.syncKeyboardLink();
    if (phase !== "connected" && phase !== "charging") {
      shell.setBatteryLevels({ ring: null, ringCharging: null });
    }
    // "charging" is a live BLE link with the glasses in their case.
    updateGlassesPresence({
      connected: phase === "connected" || phase === "charging",
      charging: phase === "charging" || (shell.getBatteryLevels().headsetCharging ?? false),
    });
    if (phase === "disconnected") {
      // Kept across "connecting": silent mode blocks app launches, so it can
      // itself cause the reconnect churn, and Java re-reports it either way.
      this.silentMode = false;
    }
    this.emit();
  }

  private setStatus(status: string): void {
    if (this.status === status) return;
    this.status = status;
    this.emit();
  }

  private updateConnectedForegroundNotification(): void {
    if (this.phase !== "connected") return;
    const now = Date.now();
    if (now - this.lastForegroundNotificationUpdateAtMs < FOREGROUND_NOTIFICATION_MIN_UPDATE_MS) return;
    this.lastForegroundNotificationUpdateAtMs = now;
    updateForegroundNotification("Connected");
  }

  private appendLog(line: string): void {
    if (VERBOSE_CONTROLLER_LOG) console.log(`[${formatTimestamp(new Date())}] ${line}`);
  }

  private setDisplayPreview(preview: ImageSource | null): void {
    if (this.displayPreview === preview) return;
    this.displayPreview = preview;
    this.emit();
  }

  /**
   * Phone-side preview of what is on the glasses, fetched from the Java
   * compositor so it reflects every surface (chrome + whichever app is
   * foreground, including worker apps the TS side never renders). Throttled
   * to avoid rebuilding the bitmap faster than the phone UI needs it.
   */
  private previewTrailingTimer: ReturnType<typeof setTimeout> | null = null;
  private lastRecordCaptureAtMs = 0;
  private phonePreviewVisible: (() => boolean) | null = null;

  /** The main page owns the mirror; other phone pages must not keep it rendering. */
  attachPhonePreview(isVisible: () => boolean): () => void {
    this.phonePreviewVisible = isVisible;
    this.lastConnectedPreviewUpdateAtMs = 0;
    this.updateCompositePreview();
    return () => {
      if (this.phonePreviewVisible !== isVisible) return;
      this.phonePreviewVisible = null;
      if (this.previewTrailingTimer) {
        clearTimeout(this.previewTrailingTimer);
        this.previewTrailingTimer = null;
      }
    };
  }

  /**
   * Refresh the preview now if the floor allows, otherwise once the floor
   * expires — so the last frame of a burst always reaches the mirror instead
   * of waiting for the safety-net poll.
   */
  private schedulePreviewUpdate(): void {
    if (!this.phonePreviewVisible && !this.screenRecordingActive) return;
    if (this.previewTrailingTimer) return;
    const wait = this.lastConnectedPreviewUpdateAtMs + CONNECTED_PREVIEW_MIN_UPDATE_MS - Date.now();
    if (wait <= 0) {
      this.updateCompositePreview();
      return;
    }
    this.previewTrailingTimer = setTimeout(() => {
      this.previewTrailingTimer = null;
      // Re-check rather than pull directly: a timer that fires a millisecond
      // early would fail the floor in updateCompositePreview and drop the
      // burst's last frame (an animation's settled frame) until the 1s poll.
      this.schedulePreviewUpdate();
    }, wait);
  }

  private updateCompositePreview(): void {
    const display = this.display;
    if (!display) return;
    // The floor comes first (and stamps even when backgrounded below): with
    // it after the background check, per-frame refresh requests from a
    // backgrounded app never advance the timestamp and every one of them
    // pays the foreground-activity lookup.
    const now = Date.now();
    if (
      this.lastConnectedPreviewUpdateAtMs > 0 &&
      now - this.lastConnectedPreviewUpdateAtMs < CONNECTED_PREVIEW_MIN_UPDATE_MS
    ) {
      return;
    }
    this.lastConnectedPreviewUpdateAtMs = now;
    // A user-requested recording is an independent consumer, including while
    // the phone is asleep or another page/app is foregrounded.
    if (this.screenRecordingActive && now - this.lastRecordCaptureAtMs >= RECORDING_MIN_CAPTURE_MS) {
      this.lastRecordCaptureAtMs = now;
      display.recordScreenFrame();
    }
    if (!this.phonePreviewVisible?.()) return;
    // The connected foreground service intentionally keeps this controller
    // alive after the phone UI is backgrounded. Do not keep constructing
    // 640x480 Android Bitmaps for a window that cannot display them: besides
    // being wasted work, paused NativeScript views can retain queued image
    // updates long enough to put severe pressure on the native heap.
    if (global.isAndroid) {
      const activity = Application.android.foregroundActivity;
      if (!activity || !activity.hasWindowFocus()) return;
      const power = activity.getSystemService(android.content.Context.POWER_SERVICE) as android.os.PowerManager;
      if (!power?.isInteractive()) return;
    }
    const crop = phonePreviewCrop(this.glassesLocked, this.glance.screenRect());
    const preview = display.getCompositePreview(previewColorSetting.get() === "green", crop);
    if (preview) {
      this.displayPreviewCrop = crop;
      this.setDisplayPreview(preview);
    }
  }

  private formatError(error: unknown): string {
    const raw = (error as Error)?.message ?? String(error);
    const sanitized = raw.replace(/[\x00-\x1f]+/g, " ").replace(/\s+/g, " ").trim();
    if (sanitized.length <= 240) return sanitized;
    return `${sanitized.slice(0, 237)}...`;
  }

  private buildSyntheticRingInput(
    kind:
      | "ring-press"
      | "click"
      | "double-click"
      | "scroll-up"
      | "scroll-down"
      | "long-press"
      | "long-press-release"
      | "short-then-long-press"
      | "wakeword"
      | "swipe-left"
      | "swipe-right"
      | "swipe-up"
      | "swipe-down",
    origin: SyntheticInputOrigin = "ring",
  ): RawInputEvent {
    const frameId = frameTimings.startFrame(`input:synthetic:${kind}`);
    // The phone UI's test buttons stand in for the ring; the watch is its own
    // source so the UI can give it a richer scheme (see InputSource).
    const eventSource =
      origin === "watch" ? EventSourceType.TOUCH_EVENT_FROM_WATCH : EventSourceType.TOUCH_EVENT_FROM_RING;
    switch (kind) {
      case "swipe-left":
      case "swipe-right":
      case "swipe-up":
      case "swipe-down":
        // Watch-only directional input; see WatchGestureType.
        return {
          kind: "watch-gesture",
          containerName: "",
          eventType: {
            "swipe-left": WatchGestureType.SWIPE_LEFT,
            "swipe-right": WatchGestureType.SWIPE_RIGHT,
            "swipe-up": WatchGestureType.SWIPE_UP,
            "swipe-down": WatchGestureType.SWIPE_DOWN,
          }[kind],
          eventSource: 0,
          systemExitReasonCode: 0,
          frameId,
        };
      case "wakeword":
        // Same event the glasses report for the spoken wakeword (sid 0x07).
        return {
          kind: "even-ai",
          containerName: "",
          eventType: EvenAIStatus.EVEN_AI_WAKE_UP,
          eventSource: 0,
          systemExitReasonCode: 0,
          frameId,
        };
      case "ring-press":
        return {
          kind: "sys-event",
          containerName: "",
          eventType: OsEventTypeList.RING_PRESS_EVENT,
          eventSource,
          systemExitReasonCode: 0,
          frameId,
        };
      case "long-press":
        return {
          kind: "sys-event",
          containerName: "",
          eventType: OsEventTypeList.RING_LONG_PRESS_EVENT,
          eventSource,
          systemExitReasonCode: 0,
          frameId,
        };
      case "long-press-release":
        return {
          kind: "sys-event",
          containerName: "",
          eventType: OsEventTypeList.RING_LONG_PRESS_RELEASE_EVENT,
          eventSource,
          systemExitReasonCode: 0,
          frameId,
        };
      case "short-then-long-press":
        // Discrete, unlike a hold: the firmware's later generic release is a
        // hardware artifact the shell ignores, so synthetic sources send none.
        return {
          kind: "sys-event",
          containerName: "",
          eventType: OsEventTypeList.SHORT_THEN_LONG_PRESS_EVENT,
          eventSource,
          systemExitReasonCode: 0,
          frameId,
        };
      case "click":
        return {
          kind: "sys-event",
          containerName: "",
          eventType: OsEventTypeList.CLICK_EVENT,
          eventSource,
          systemExitReasonCode: 0,
          frameId,
        };
      case "double-click":
        return {
          kind: "sys-event",
          containerName: "",
          eventType: OsEventTypeList.DOUBLE_CLICK_EVENT,
          eventSource,
          systemExitReasonCode: 0,
          frameId,
        };
      case "scroll-up":
        return {
          kind: "text-click",
          containerName: "",
          eventType: OsEventTypeList.SCROLL_TOP_EVENT,
          eventSource,
          systemExitReasonCode: 0,
          frameId,
        };
      case "scroll-down":
      default:
        return {
          kind: "text-click",
          containerName: "",
          eventType: OsEventTypeList.SCROLL_BOTTOM_EVENT,
          eventSource,
          systemExitReasonCode: 0,
          frameId,
        };
    }
  }

  private emit(): void {
    const snapshot = this.snapshot();
    for (const listener of this.listeners) {
      listener(snapshot);
    }
    this.wearRemote?.schedulePublish();
  }
}

export const dashboardController = new DashboardController();
