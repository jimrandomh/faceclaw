# Faceclaw for Apple Watch

A watch remote for Faceclaw on iOS: everything the Even R1 ring can do, plus the
things it can't. It's the same remote as the [Wear OS app](../wear/README.md), and
speaks the [same protocol](../wear/PROTOCOL.md), so the glasses treat them alike.
Needs watchOS 10 or later (Series 6, SE 2, Ultra and newer) and is a remote, not a
standalone app: without Faceclaw on the iPhone it only tells you to install it.

## What it does

**The pad** (the home screen; the whole display is the touch surface):

| On the watch | On the glasses |
| --- | --- |
| tap | select |
| double-tap | **back**, everywhere: closes menus, leaves a settings column, leaves a folder or the launcher grid, returns to the sidebar (and from the sidebar turns the display off, as the ring does) |
| press and hold | a long press, held until you lift your finger: voice input, or the context menu, as the phone's Settings > Gestures says (apps that use a long press themselves, such as games, get it instead) |
| tap, then press and hold | the context menu: the app's own entries beside Close window, Focus app switcher and Voice input |
| swipe ↑ ↓ ← → | **spatial navigation**: the launcher moves one app by a row or a column, the settings panel moves between its columns and down its lists, the sidebar moves up and down, Music skips tracks. Right goes *into* things and left comes back *out*. Anywhere without a spatial meaning, up/down scroll, right selects and left goes back. One step per swipe. |
| turn the crown | previous / next, one step per detent. Clockwise is previous; reverse it in Settings > Watch on the glasses, where **Crown steps through icons** also makes it visit every icon of a grid instead of moving by rows. Sensitivity is in the watch's own settings. |
| the Double Tap hand gesture (Series 9, Ultra 2, SE 3 and later, watchOS 11) | select |
| the hand button, top left | hand control on or off, see below |

**Hand control** moves the glasses with the hand wearing the watch, wrist down included. It
is experimental, and off until you press the hand button:

| The hand | On the glasses |
| --- | --- |
| tip the forearm up or down | move up or down |
| roll the forearm, or sweep the hand, to the left | back out, as a swipe to the left |
| roll or sweep to the right | go in, as a swipe to the right; nothing where that would be a click |
| pinch, firmly | select |
| pinch twice | back, or wake a dark display |
| pinch, then lift the hand | a long press, until the hand comes down |

A quick flick and a slow small tilt both count, once each, and coming back doesn't. The arm
can rest anywhere. The pad names what it read; the watch doesn't buzz. Touching the
glasses, the ring, a paired keyboard, the phone or the pad pauses it for 1.5 seconds. It
switches itself off after ten minutes without a gesture that reached the phone, and leaving
the app stops it.
While it is on, the Double Tap gesture does nothing on the pad, since both read the same pinches.

A swipe is sent once the finger has moved far enough, before it lifts. The watch buzzes as
a tap lifts, but the tap itself is sent 0.3 s later, once it can't be a double-tap. To send
it at once, turn off **Double tap for back** in the watch app's Settings: go back with a
swipe left instead. Tap-then-hold is off with it, so to reach the context menu, set the
phone's Settings > Gestures > Long press to open it. While the glasses' display is off or
locked, double-tap works either way.

Swipe up from the bottom edge to reveal the buttons, and down from them to hide them:

- **Assistant** — ask from the wrist using the system text sheet, which offers
  dictation, and read the reply as it streams. The watch buzzes when it finishes. A
  reply that finishes with your wrist down is waiting when you raise it. "Hey Even"
  instead opens the glasses' own voice dialog.
- **Type into app** — dictate or type into the foreground app, such as the terminal.
- **Apps** — the open windows (tap to switch, × to close) and the full launcher,
  including installed EvenHub apps.
- **Status** — connection, display on/off, lock/unlock, whether Faceclaw is
  answering on the iPhone, and the watch's settings.

Phone-side switches live in Faceclaw's Settings > Watch, including vibration and
sound effects. While the glasses display
is off, a double-tap wakes it and a tap or hold shows the Glanceboard; other gestures
do nothing. The watch buzzes differently when the phone refuses or doesn't answer a
gesture, and the pill at the bottom says why.

With no glasses connected, the pad drives the iPhone's on-screen preview instead, so
all of this can be tried without them.

### What's different from Wear OS

These come from what watchOS allows apps to do:

- **No two-finger gestures.** SwiftUI on watchOS only reports one finger.
- **No side buttons.** The crown press and side button belong to the system.
- **Vibration and sound come as a pair.** watchOS has no call that plays only one, and
  only the watch's own Silent Mode mutes the sound. With sound effects off, every input
  gets a light tap rather than its own cue; with them on, inputs vibrate even if
  Vibrate on input is off.
- **The display can't be kept on.** To keep the remote open between glances, set
  Settings > General > Return to Clock > Faceclaw on the watch to a longer time.
- **The tap that wakes the display does nothing.** The system consumes it, and an
  app can't tell it from a wrist raise, so it can't stand in for a first tap.
- **Holding near the top edge opens Notification Center.** The system takes that
  touch after about 300 ms, and watchOS has no way to defer it. Hold lower down.
- **The system's small clock stays in the corner**, beside the pad's large one. An
  app can't hide it.
- **The glasses' Watch battery indicator can lag.** A closed app can't be asked for
  its level, so it reports when open and when the system grants background time. The
  phone hides a level more than 4 hours old.
- **Hand control has limits.** The watch sits on the forearm, so bending only the hand or the
  fingers can't give a direction. Up is the hardest to read, an arm that walks makes a few
  stray moves a minute, and light pinches are missed. The tuning comes from one person's wrist
  (`Tuning` in AirGestureRecognizer.swift and FlickRecognizer.swift).
- **Hand control needs the pad in front.** It holds an extended runtime session, an hour at a
  time (HandSession.swift), since watchOS stops the sensors when the display dims. Only a
  workout could keep them on behind another app, and that turns on the Fitness Focus and
  measures the pulse.

There's no tip-tap detector like Wear OS's experimental one; Double Tap is the
system's reliable version of the same idea.

## Installing

The watch app comes inside Faceclaw for iPhone, and the system installs it; no iPhone
app can do that itself. With Automatic App Install on (Watch app > General) it follows
the iPhone app on its own. Otherwise, start from Faceclaw on the iPhone: with a watch
paired, Settings (the gear under the preview) has an **Apple Watch app** row. Its
**Install** button opens the place the system installs it from, and the row changes to
*Installed* once the watch has the app. First-run setup offers the same button when you
say you have an Apple Watch, and so does **Install watch app** in Settings > Watch on
the glasses, for as long as the watch lacks the app.

iOS only lets the app on screen open another one. Chosen on the glasses with the iPhone
in a pocket, Install watch app says to unlock the phone and open Faceclaw; the hand-over
then happens by itself, if that's within two minutes.

Where the button leads depends on where the iPhone app came from:

- **The App Store, or built from source**: the iPhone's Watch app. Scroll down to
  Available Apps and tap Install next to Faceclaw.
- **TestFlight**: the TestFlight app. On Faceclaw's page, the button that installs the
  Apple Watch app is under Information. (The Watch app lists a beta under Available
  Apps too, but only says "Install from TestFlight app…" beside it.)

A build from source that was made without the watch app (see below) says so instead of
showing the button. The code is `app/native/watch-app-install.ios.ts`, and the wording
of the steps is in `app/g2/watch-app-install-guide.ts`; the TestFlight route hasn't
been run yet, since that needs a TestFlight build.

## Building

The watch app is its own Xcode project, so it can be opened and previewed alone:

```bash
./build_apple_watch.sh             # simulator build, no signing
./build_apple_watch.sh --device    # signed build for a real watch
./build_apple_watch.sh --install   # as --device, then installs on the paired watch
npm run install:apple-watch        # the same as --install
```

**It only works with a phone app that embeds it.** The system links the two apps
through the copy in the phone app's `Watch/` folder; install them separately and each
reports the other as not installed. Embedding is off by default, because signing it
needs a watch registered to your team and would break device builds for everyone
without one. To turn it on, in `build_paths.sh`:

```bash
export IOS_TEAM_ID=...            # as for any iOS device build
export FACECLAW_EMBED_WATCH=1
```

Then, the first time:

1. Connect the iPhone, and enable Developer Mode on the watch (Settings > Privacy &
   Security; it appears after Xcode has seen the watch in Window > Devices and
   Simulators). After it restarts, accept any "Trust this computer" prompt.
2. `./build_apple_watch.sh --install`, which registers the watch with your team and
   installs the app on it.
3. `npm run run:ios -- --device <iphone-id> --no-hmr` builds and installs the iPhone
   app with the watch app inside.

Once the watch is registered, step 2 is optional: the iPhone app from step 3 can put
its embedded copy on the watch, as described under Installing.

Xcode has to be new enough for the watch's OS: Xcode 26.4 can't prepare a watch on
watchOS 27 for development ("Could not support development", "doesn't have a known
architecture"), and that also blocks registering it and installing directly. On an
older Xcode you can still add the watch's UDID by hand at developer.apple.com and let
the iPhone's Watch app install the embedded copy.

To see what the watch shows without looking at it (Xcode 27):

```bash
xcrun devicectl device capture screenshot --device <watch-udid> --destination watch.png
```

A hook (`scripts/apple-watch-embed.cjs`) adds the watch project to the generated iOS
project after each prepare, and takes it back out if the setting is removed. The
bundle ID follows `IOS_BUNDLE_ID` (the watch app's is `<that>.watchremote`) and the
version follows `app/version.ts`.

### TestFlight releases

Build the iPhone release with embedding enabled:

```bash
FACECLAW_EMBED_WATCH=1 npm run build:ios -- --release
```

Keep `FACECLAW_EMBED_WATCH=1` in `build_paths.sh` if that file sets the option.
Distribute the resulting `platforms/ios/build/Release-iphoneos/faceclaw.xcarchive`
through Xcode Organizer using App Store Connect. The watch companion travels inside
the iOS archive; do not upload the standalone watch development build.

Before uploading, check that `Products/Applications/faceclaw.app/Watch/Faceclaw.app`
exists in the archive. Its bundle ID must be `com.faceclaw.app.watchremote` for the
public release, with `WKCompanionAppBundleIdentifier` set to `com.faceclaw.app`.
Both apps must have the same version and build number; the hook copies the build
number from `App_Resources/iOS/Info.plist`. The watch app is dependent on the phone
app, and includes its own privacy manifest for preferences and gesture timing.

Include UUID-matching debug symbols for both apps and their embedded frameworks in
the archive's `dSYMs` directory. Name the watch symbol bundle
`FaceclawWatch.app.dSYM` when copying it from `Release-watchos/Faceclaw.app.dSYM`,
so it doesn't overwrite the phone's `faceclaw.app.dSYM` on a case-insensitive disk.
After Apple processes the upload, verify that
TestFlight's build metadata recognizes the Apple Watch companion before adding it
to Public Beta.

## Testing

```bash
node tests/apple-watch-native.cjs             # gestures, wire format, status line, on the Mac
node tests/apple-watch-hands-native.cjs       # hand gestures, with made-up motion
node --test tests/ios-watch-remote.test.cjs   # the phone side
```

The UI tests drive the real app with synthesized touches on a watch simulator. Those
that talk to the phone need Faceclaw running on the paired iPhone simulator, and skip
themselves otherwise:

```bash
# Once: a watchOS simulator runtime and a pair (ids from `xcrun simctl list devices`).
xcodebuild -downloadPlatform watchOS
xcrun simctl pair <watch> <iphone>
xcrun simctl boot <iphone>; xcrun simctl boot <watch>

# The phone app, embedding the watch app.
FACECLAW_EMBED_WATCH=1 scripts/ios.sh build ios
xcrun simctl install <iphone> platforms/ios/build/Debug-iphonesimulator/faceclaw.app
xcrun simctl spawn <iphone> defaults write com.faceclaw.app onboarding.complete -bool YES
xcrun simctl spawn <iphone> defaults write com.faceclaw.app onboarding.previewOnly -bool YES
xcrun simctl launch <iphone> com.faceclaw.app

# The tests, which install the watch app themselves.
xcodebuild test -project apple-watch/Faceclaw.xcodeproj -scheme Faceclaw \
  -destination "platform=watchOS Simulator,id=<watch>" \
  -derivedDataPath apple-watch/build CODE_SIGNING_ALLOWED=NO

# What the phone made of each gesture.
xcrun simctl spawn <iphone> log show --last 5m --style compact \
  --predicate 'process == "faceclaw" AND eventMessage CONTAINS "apple-watch"'
```

The simulator delivers messages in bursts about a second apart, which real hardware
isn't expected to do; don't judge gesture latency from it. `XCUIElement.tap()` lands
near an element's top-left corner, so tests that hold must use a coordinate.

## Troubleshooting

- *`Timed out while attempting to establish tunnel`, or the watch stays `connecting`
  in `devicectl`* — check the watch's Wi-Fi network. It has to reach this Mac directly,
  and a watch that joined a different network on the same router fails like this, even
  though it still looks paired. It also powers down Wi-Fi when idle, so raise your
  wrist; the first connection can take a minute or two.
- *"No phone"* — the watch can't reach the iPhone right now.
- *"Install Faceclaw on phone"* — the system doesn't see a linked phone app: it isn't
  installed, or it was built without `FACECLAW_EMBED_WATCH=1`, or the bundle IDs differ.
  A watch app installed before 0.9.0 is in the last group for good: its bundle ID was
  `<phone app's>.watchkitapp`, and it's now `.watchremote`. Delete it from the watch and
  install the current one.
- *"Open Faceclaw on phone"* — the phone app woke for our message but its dashboard
  isn't up (for instance, onboarding isn't finished). Open it once.
- *"The glasses are not connected"* — tap Status > Connect.
- Nothing happens and no message: check Settings > Watch on the phone.

Protocol details: [wear/PROTOCOL.md](../wear/PROTOCOL.md).
