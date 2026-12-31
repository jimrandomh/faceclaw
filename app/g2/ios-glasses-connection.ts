import { BLE_STATE_POWERED_ON, iosBluetooth } from '../native/ios-bluetooth'
import { hasCompletedOnboarding, isPreviewOnlyMode } from '../phone-ui/onboarding-state'
import { loadDeviceAddresses } from './device-addresses'
import { deviceAddressError } from './ios-peripheral-identity'
import { IosPreviewController } from './ios-preview-controller'
import { isAutoReconnectSuppressed } from './reconnect-policy'

/**
 * The app's one controller, which outlives any page: iOS can start the app in the background to handle
 * the glasses, and then no scene connects, so NativeScript never creates the main page.
 */
type ControllerEvents = ConstructorParameters<typeof IosPreviewController>
export type GlassesView = {
  onFrame: ControllerEvents[0]
  onError: ControllerEvents[1]
  onConnectionState: NonNullable<ControllerEvents[2]>
  onKeyboardInputChanged: NonNullable<ControllerEvents[3]>
  onEvenHubPhoneUiChanged: NonNullable<ControllerEvents[4]>
}

/** How long after launch the app counts as started in the background. */
const SCENE_WAIT_MS = 1_000

let controller: IosPreviewController | null = null
let view: GlassesView | null = null
let keyboardInput: Parameters<GlassesView['onKeyboardInputChanged']>[0] = null
let evenHubPhoneUi: Parameters<GlassesView['onEvenHubPhoneUiChanged']>[0] = null

function glassesController(): IosPreviewController {
  if (controller) return controller
  controller = new IosPreviewController(
    (image, pad) => view?.onFrame(image, pad),
    message => view?.onError(message),
    state => view?.onConnectionState(state),
    session => { keyboardInput = session; view?.onKeyboardInputChanged(session) },
    button => { evenHubPhoneUi = button; view?.onEvenHubPhoneUiChanged(button) },
  )
  // A connect asked for while Bluetooth was off failed before there was a session to retry it.
  iosBluetooth().onEvent(event => { if (event.kind === 'state' && event.state === BLE_STATE_POWERED_ON) autoConnect(true) })
  return controller
}

/** Hands the controller to a page, replacing the one before. Its resume() reports the rest of the state. */
export function showGlassesOn(next: GlassesView): IosPreviewController {
  const shown = glassesController()
  view = next
  if (keyboardInput) next.onKeyboardInputChanged(keyboardInput)
  if (evenHubPhoneUi) next.onEvenHubPhoneUiChanged(evenHubPhoneUi)
  return shown
}

/** Connects unless there is nothing to connect to or the user disconnected. */
export function autoConnect(fromBackground = false): void {
  if (isPreviewOnlyMode() || isAutoReconnectSuppressed() || deviceAddressError(loadDeviceAddresses())) return
  void glassesController().connect(fromBackground)
}

/**
 * Call at didFinishLaunching: connects if iOS (a glasses connection landed, see IosBleCentral) or the
 * watch started the app. A scene-based app is in the Background state at every launch and leaves it when
 * its scene comes to the front, so this looks again a moment later. An ordinary launch is left to the
 * main page, whose connect may also scan (IosBluetooth.refreshIdentifiers).
 */
export function connectOnBackgroundLaunch(): void {
  setTimeout(() => {
    if (UIApplication.sharedApplication.applicationState === UIApplicationState.Background && hasCompletedOnboarding()) autoConnect(true)
  }, SCENE_WAIT_MS)
}
