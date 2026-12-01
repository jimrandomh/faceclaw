# Faceclaw HMR continuation

## Branch and tracking

- Continue on `codex/stock-launcher-hmr` in the `RimbyCarkey/faceclaw-hmr`
  fork. Check the branch and remotes before pushing. Keep HMR work on the
  fork until the owner approves work in the upstream repository.
- Use the [milestone worksheet](HMR-Milestones.xlsx) for status and the
  [test checklist](HMR-TEST-CHECKLIST.md) for hardware evidence.
  Record each test pass in the local worksheet. Refresh the GitHub copy
  when a full milestone passes or when the owner asks to publish a snapshot.

## Where to resume

The worksheet has 42 of 42 checks complete. Milestones M1 through M7
are complete within the signed-off test scope.

- M4.01 passed. Calculator retained a draft on both displays and submitted
  it after reload. Calendar retained the selected fixture event and scroll.
- M4.02 passed. Compass kept tracking, Weather kept the selected forecast
  period, and Files kept its folder and selection. The test file opened
  and returned to the same folder.
- M4.03 passed. Glanceboard's clock kept updating in Preview. Notifications
  retained focus, opened and dismissed a fixture, and hid the lock-test
  notification until unlock.
- M4.04 passed. The countdown and tray advanced, Settings kept its selected
  preference and value, and the timer subscription count held through reload
  and close/reopen. The preference and disposable timer state were restored.
- M4.05 passed. Onboarding kept the selected text size, Developer kept its
  input history, and the offline EvenHub fixture kept its scroll and WebView.
  The original settings and package registry were restored after testing.
- M5.01 passed. Music retained playback and queue selection, and its
  transport controls and notification access recovery worked. G2 mic
  capture stayed live through reload and released on close. The fixture
  was removed and the original Android permissions were restored.
- M5.02 passed. AI Chat kept its fixture draft and conversation scroll.
  Transcribe recovered from a missing recording, then kept its playhead
  and transcript through reload while transcribing synthetic speech on-device.
- M5.03 passed. Translate retained French, its draft, and its scroll
  position. Teleprompter kept its reading position and resumed at the same
  word after the script was reopened.
- M5.04 passed. Health retained the heart-rate page and refreshed its
  fictional samples. Nightscout kept its cached reading through a local
  endpoint failure and updated on retry. Both cleaned up on close.
- M6 passed. The games, Navigate, Roam, Terminal, and T3 Code were
  exercised on the Q25 and G2. Rapid reopen waited for the old worker
  to stop and produced one visible replacement window.
- M7 passed. The owner accepted the Apple and paired Wear OS simulator
  coverage, and the Q25 passed virtual HID keyboard input. Direct
  Wear-to-Q25-to-G2, over-the-air Bluetooth keyboard pairing, the R1,
  and other glasses were deferred.

## Live test workflow

1. Use the Q25 and Rev 45 G2 with the stock launcher. The last run ended
   with both temples connected to the fixture-free **HMR Test** build.
   Verify current pairing and confirm the glasses timeout is set to Never
   before the next run.
2. Keep Android test branding local. Use the label **HMR Test** and package
   `com.faceclaw.hmrtest` with the existing debug signing key. The regular
   Faceclaw app uses `com.faceclaw.app`. Apply the test ID in
   `nativescript.config.ts` and the label in the Android resources and
   phone page. Preserve the installed test app's data and saved pairing.
3. With Node, NativeScript and the Android toolchain available, source
   `scripts/before_build.sh` from Bash. Run
   `nativescript run android --device <adb-device-id>` with an explicit
   Q25 ID and keep the watcher alive for the batch.
4. Start with a small presentation module. Follow the existing
   `module.hot.accept` handlers in the window owners and their
   `hmr-core` exclusions in `webpack.config.js`. Keep the live state
   owner, session, and subscriptions in place. Use disposable app data and
   restore the normal appearance in the same session.
5. Compare the Q25 preview with what the wearer sees on the G2. Use scoped
   logs to confirm that the same process survives the swap and that both
   lens acknowledgments arrive in the same Bluetooth session. Record
   what worked and any checks that still need hardware confirmation.
6. Run `npx tsc --noEmit`, scoped `./lint.sh`, and `npm test`.
   The latest host run had 1,534 passing tests. Remove
   temporary styling, fixtures, and test branding from the commit.
   Verify a fixture-free HMR Test install and both temple connections
   whenever replacing a build that contained fixtures.
