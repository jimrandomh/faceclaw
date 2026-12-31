import { Application, Frame } from '@nativescript/core'
declare const FaceclawConfigPort: any

// Apply transferred preferences before settings getters or app workers load.
FaceclawConfigPort.processPendingRequest()
require('./phone-ui/onboarding-register.ios')
// Opt-in analytics (app/analytics/), started once the app is up.
Application.on(Application.launchEvent, () => {
  setTimeout(() => require('./analytics/analytics-sources').startAppAnalytics(), 0)
})
// Launched in the background there is no scene, so no page to connect from.
Application.ios.addNotificationObserver(UIApplicationDidFinishLaunchingNotification, () => {
  (require('./g2/ios-glasses-connection') as typeof import('./g2/ios-glasses-connection')).connectOnBackgroundLaunch()
})
const { hasCompletedOnboarding } = require('./phone-ui/onboarding-state') as typeof import('./phone-ui/onboarding-state')
Application.run({ create: () => {
  const frame = new Frame()
  frame.navigate({ moduleName: hasCompletedOnboarding() ? 'phone-ui/main-page' : 'phone-ui/onboarding-page' })
  return frame
} })
