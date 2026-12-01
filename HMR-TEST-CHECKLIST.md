# Faceclaw HMR test checklist

Use the Q25 and Rev 45 G2 as the primary hardware pair for this branch. Install
development builds under a separate Android app ID. Leave the regular Faceclaw
install and its settings alone. Check the test app's pairing and screen timeout
before measuring a hot update.

The [milestone worksheet](HMR-Milestones.xlsx) on this branch is refreshed
when a milestone passes.

## Every reloadable module

- [ ] Run TypeScript, lint the changed code, and run the host suite. Add a
  regression test for the boundary when the existing suite cannot cover it.
- [ ] Start a persistent NativeScript development run. Establish a connected
  baseline with the feature open and a non-default selection or state.
- [ ] Edit only the accepted module and make an obvious visual or behavioral
  change. Confirm the update in the Q25 preview and the G2 lenses.
- [ ] Verify the same Android process, foreground window, selection, scroll
  position, and any feature state the module should preserve.
- [ ] Check that both temples acknowledge the changed frame in the same
  Bluetooth session. Check for disconnects, reconnects, and frame stalls.
- [ ] Restore the original behavior with a second hot update. Check for stale
  or duplicate drawing, repaint loops, and increasing resource usage.
- [ ] For each boundary, exercise updates while its window is foregrounded,
  backgrounded, and closed. Reopen the window and check that it uses the latest
  code without duplicate listeners, timers, or workers.
- [ ] Exercise an update with HMR off and a development restart. Verify a
  standard build starts and renders correctly. Keep test branding, probes,
  and temporary visual edits out of the patch.

## Stock launcher and shared UI

- [ ] Top-level and folder icon rendering with built-in, custom, and fallback
  artwork. Move through multiple rows and scroll before changing the icon.
- [ ] Folder title, fill, and border. Verify an open folder stays open with the
  same selected app. Check opening and closing animation, animation disabled,
  long and clipped titles, multiple rows, and landscape or alternate viewports.
- [ ] Enter and leave folders via glasses or band input, phone taps, and watch
  navigation where available. Launch an app from a folder, return to the
  launcher, move an app between folders, and remove the last member.
- [ ] When changing shared grid, menu, or display code, exercise the other
  consumers. Check highlight, clipping, fonts, dynamic artwork, animated
  display lists, shell overlays, notifications, and phone preview parity.
- [ ] When changing display or input infrastructure, test idle, sleep and wake,
  lock and unlock, taps and swipes, Bluetooth reconnect, and restarting on
  the same saved pairing.

## Shared grid and menu coverage

| Shared code | Representative consumers and checks |
| --- | --- |
| IconGrid | Stock launcher and Files. Keep the selection and scroll position while changing the highlight. Exercise rest, scrolling, and retained draw replay. |
| Menu and MenuLayer | Settings and the launcher’s Move to folder menu. Keep the menu and selection open. Exercise focus, scrolling, and leaving the menu. Check document, media, and worker consumers before extending live coverage. |
| Selection painting | Glanceboard, onboarding, document views, and EvenHub. Check focused fill, unfocused outline, and clipping on representative screens. |

## Apps and services to cover as their code or dependencies change

| Area | Coverage |
| --- | --- |
| In-process UI | Calculator, Calendar, Compass, Files, and Weather. Verify in-progress entry, selection, navigation, and cached data where applicable. |
| Shell and persistent features | Launcher, Glanceboard, Notifications, Timers, Settings, Onboarding, Developer, and EvenHub. Exercise quick access, foreground changes, settings, registration, and widget or tray updates where applicable. |
| Media, speech, and network state | Music, Microphones, AI Chat, Transcribe, Translate, Teleprompter, Health, and Nightscout. Exercise playback or capture, permissions, background work, retry, and retained state with test data. |
| Workers and games | Blocks, Flappy, Freecell, Minesweeper, Pinball, Navigate, Roam, Terminal, and T3 Code. Verify a worker UI edit on the supported path. For worker code, verify shutdown and reopen, one live worker, and explicit state restoration wherever supported. |
| Platform and native boundaries | Check iOS, other supported glasses, watch, ring, and keyboard input when they consume the affected code. Use a regular rebuild for Kotlin, Go, native libraries, and Android resource changes. Check firmware changes through their separate hardware workflow. |

Repeat the relevant rows when a shared dependency changes. Record the tested
build, hardware, feature state, and observed result for each live run.

## Verified on the Q25 and Rev 45 G2

- Stock launcher icons resized and returned to normal. Glanceboard stayed
  selected and both temples acknowledged both updates in the same session.
- The open Games folder title moved and its border brightened, then both
  returned to normal. Freecell stayed selected and both temples acknowledged
  both updates in the same session. The host regression also exercises the
  replacement renderer in the folder transition.
- The launcher accepted a folder animation update while Compass stayed
  foregrounded. On returning to launcher, Games opened and closed in
  1,200 ms. A second update restored 200 ms with launcher foregrounded.
  Both temples acknowledged the opening and closing frames at both
  durations in the same process and Bluetooth session.
- The open Games folder narrowed with Freecell still highlighted, and the
  stock dimensions were restored in the same app process. Both temples
  acknowledged the resize. A Q25 tap in the former margin closed Games.
  The host regression also covers launching from a visible tile in the
  resized panel. Freecell opened in the resized folder using glasses input. The phone tap
  retest was waived. Games and Prototypes both opened and closed after
  restoring stock dimensions. Q25 watch-style swipes passed. A paired watch
  was unavailable.
- The shared highlight brightened around Glanceboard in the stock grid.
  Restoring the regular colors dimmed the highlight around Voice input
  while the System menu stayed open. Each selection held and both temples
  acknowledged the updated frames in the same app process and Bluetooth
  session. The host menu regression also preserves scroll position and
  checks the unfocused outline.
- With the stock launcher scrolled to its bottom rows, Weather stayed
  selected when the highlight brightened. In the scrolled Settings list,
  Developer stayed selected when the highlight returned to normal. The
  visible rows and clipping held on the Q25 preview and G2. Both temples
  acknowledged each swap in the same app process and Bluetooth session.
- One follow-up Q25/G2 run covered the remaining shared UI checks. Games
  kept its title, icons, border, and Freecell selection after a redraw.
  Opening and closing Games still animated correctly.
- The System menu stayed over Games with the same option highlighted, and
  a disposable phone notification stayed over Games through the next
  reload. Dismissing each overlay returned to the selected Freecell tile.
- Settings picked up the update after returning from the background with
  Developer selected and the same rows visible. Three further cycles
  changed and restored that highlight without moving the selection or
  scrolling. Both temples acknowledged all six swaps in the same process
  and Bluetooth session. The Q25 reported no app skipped-frame warnings
  during those cycles, and the sampled native and Dalvik heaps showed no
  sustained buildup.
- In the recovery phase, the G2 slept and woke and showed the lock screen
  until the Q25 was unlocked. Both temples reconnected and acknowledged
  frames after an explicit disconnect/connect and after an app relaunch,
  using the saved pairing.
- The Calendar event highlight and Calculator tab underline hot-reloaded
  on the Q25 and Rev 45 G2. With synthetic events, Calendar retained its
  selected event and scroll position and could select the next event.
- Calculator’s keyboard draft stayed on the G2 during the first swap, but
  the Q25 editor cleared when the phone page was recreated. The editor now
  reads the draft from the active shell session. On retest, both displays
  retained `48+13`, and sending from the Q25 returned `61` on the G2.
  Both temples acknowledged the tested updates without reconnecting
  during each swap.
- Compass kept its numeric heading and tracked turns after the readout
  shade swap. Weather kept its forecast selection and visible rows after
  the divider brightened, and the next synthetic period was selectable.
- Files kept the open fixture folder and the selected text file through
  the path shade swap and restore. The file opened and backing out
  returned to the same folder. Both G2 temples acknowledged all three
  swaps and the combined restore in the same Q25 process and Bluetooth
  session.
- The live Glanceboard Preview changed divider shade without leaving the
  clock widget. The clock advanced at the next minute boundary after the
  swap and again after restoring the normal shade.
- In Notifications, the selected fixture card stayed selected as its
  border changed. Opening and dismissing it left the second fixture in
  the list. A third fixture posted while the Q25 was locked stayed hidden
  on the G2 until unlock. Both temples acknowledged the updated frames
  in the same process and Bluetooth session.
- The Timers divider changed and returned to normal while the countdown
  went from 3:01 to 2:43 to 2:28 on the Q25. The tray advanced from 4m to
  3m, and the timer kept its original deadline. Both G2 temples acknowledged
  the updates in the same process and Bluetooth session. The engine kept
  three listeners through reload, dropped to two when Timers closed, and
  returned to three on reopen.
- In Settings > Display, Wake into last app stayed selected and On while
  the divider brightened and returned to normal. The Q25 preview confirmed
  the selection and value, and the wearer confirmed the brighter divider
  and retained selection on the G2. Both temples acknowledged both updates
  in the same process and Bluetooth session. A tap on the selected row
  restored Off. The disposable timers and their duration history were cleared.
- Onboarding kept 17 px selected as the Text size preview border brightened
  and returned to normal. Continue saved 17 px and opened the next page.
  After restoring the original 16 px preference, Onboarding reopened on
  Welcome and recommended 16 px again.
- Developer's Input events kept all three entries as its heading dimmed and
  returned to normal. The next input produced one event. Reopening the tool
  started an empty log, and another input appeared only in the new log.
- An offline EvenHub fixture registered and opened from the installed-app
  registry. The scrollbar dimmed and returned to normal with row 04 still
  at the top in the same WebView. The next swipe moved the text, and closing
  and reopening created a fresh WebView at the top. Removing the fixture
  restored the original registry and cleared the package and unpacked files.
- The wearer confirmed all three foreground changes. Both G2 temples
  acknowledged each update and restore in the same Q25 process and Bluetooth
  session. A combined reload retained the three windows' state in the
  background. Restoring the styles while closed took effect on reopen.
- The fixture-free Android build started with HMR disabled, rendered the
  stock launcher, and reconnected to both G2 temples on the saved pairing.
- Music kept Tone B highlighted while Tone A played through the divider
  reload. Its playhead advanced, and both G2 temples acknowledged the update.
  The local Android media session kept playing while Music was in the
  background. The glasses controls switched to Tone B, paused with a stable
  playhead, and resumed. Temporarily denying HMR Test notification access
  showed the access prompt. Restoring access brought the fixture back.
- Microphone Levels kept the same G2 capture as its heading dimmed and
  returned to normal. The wearer confirmed that the meter still responded to
  sound, and both temples acknowledged the updated frame. The G2 raw tap
  stayed live in the background and during a temporary denial of Q25 phone
  microphone access. Captions, translation, and recording stayed off.
- Music and Microphones picked up changes made while both were closed.
  Reopening produced one listener per window and one fresh G2 capture.
  Closing released both listeners, the microphone timers, and the raw tap.
  The offline player was removed and both Android access settings were restored.
- After M5.01, the fixture-free build started with HMR disabled. The Q25
  showed the stock launcher and both G2 temples acknowledged frames on the
  saved pairing.
- AI Chat retained the selected fixture conversation, scroll position, and
  partial draft through an accepted divider reload. The Q25 preview and G2
  showed the change while the same process, window, and draft stayed active.
  Synthetic transcript events completed the draft once to a local test sink.
- Transcribe displayed an error for a missing recording. After the synthetic
  recording was added, Restart recovered in the same window. Moonshine ran
  on the Q25, and the playhead and partial results advanced through the
  text-style reload while existing text stayed in the same transcript model.
  Both G2 temples acknowledged the updated frames, and the wearer confirmed
  the visible changes in both apps. The temporary draft, audio, and model
  were removed after the checks.
- After M5.02, the fixture-free Android build started with HMR disabled,
  and both G2 temples reconnected on the saved pairing.
- Translate retained the French selection, scroll offset, and draft text
  and translation through the scrollbar reload. The same window and
  translation job stayed active. A local fixture supplied the partial and
  final text. Reopening kept French selected and installed one listener.
- Teleprompter kept the same paused reading position through the footer
  reload and reopened the disposable script at the same highlighted word.
  The previous reader released its subscriptions. The Q25 preview and the
  G2 wearer confirmed the visible updates in both apps. The test script,
  recents changes, and temporary Translate settings were restored.
- Health kept its heart-rate page, cached fictional readings, and refresh
  timer through the Sample data border reload. The existing timer picked up
  a changed sample on the next refresh and was released when Health closed.
- Nightscout fetched 12 fictional entries from a local endpoint. A simulated
  HTTP 503 left reading 117 and its graph visible through the heading reload.
  Refresh then returned 121. Closing removed the window renderer and kept
  the shell's shared observers and polling state intact. The Q25 preview and
  the G2 wearer confirmed both visual changes. The test endpoint and Health
  samples were removed.
- After M5.04, the fixture-free Android build started with HMR disabled,
  reopened the prior Settings window, and reconnected to both G2 temples
  using the saved pairing.

## Worker reload behavior

Main-thread HMR applies to accepted shell or presentation modules. A redraw
can request a frame from the existing worker and preserve its in-memory state.
A worker bundle edit requires closing its windows and waiting for that worker
to finish shutdown before reopening. Reopen with a regular development
restart if the app is still needed by a background feature or if LiveSync
reports that it could not apply the change.

The last window sends `close-window` before `check-idle`. If the app still
owns background work, the host keeps the existing worker. If the worker
reports idle and still has no windows, the host sends `shutdown` and clears
its tray, published state, and host-side navigation sensors. App-owned
resources and the isolate's settings observer are released before
`worker-stopped`. A five-second timeout terminates an unresponsive worker.
Concurrent reopen requests during shutdown share one replacement, and its
messages queue until `worker-ready`. A reopen before an idle reply can reuse
the original worker.

| App | State available after a fresh worker opens |
| --- | --- |
| Blocks and Freecell | A new board. In-progress pieces, deals, and undo history live in the worker. |
| Flappy and Pinball | Saved high score. The current run or ball starts fresh. |
| Minesweeper | Saved difficulty. The current board starts fresh. |
| Navigate and Roam | Saved preferences and destinations where supported. Start live navigation or exploration again after worker shutdown. |
| Terminal and T3 Code | Saved connection or environment configuration. Reattach through the remote service to sessions or threads that service still owns. Local buffers, sockets, and in-flight calls belong to the old worker. |

### M6 on the Q25 and Rev 45 G2

- Blocks ran and paused with its frame held. Flappy advanced and paused
  and read a disposable high score after reopening. Freecell moved a card,
  kept the move while its menu was open, and dealt a new board on reopen.
  Both lenses acknowledged game frames from all three apps.
- Minesweeper revealed cells, advanced its clock while active, and held
  its paused frame. Pinball moved the ball and rendered successive frames
  before pausing. The wearer confirmed the paused view. Reopen restored
  Minesweeper difficulty and Pinball high score with fresh boards.
- Navigate advanced along a simulated route in the foreground and
  offscreen. The offscreen window did not submit new frames. Closing
  released location, compass, and the tick timer. Roam held its offscreen
  frame and refreshed a fictional daily note when foregrounded. The
  wearer confirmed the fictional rows were visible.
- The Terminal and T3 Code workers used protocol fixtures on a loopback
  endpoint. Terminal attached to a disposable session and echoed input.
  T3 Code listed and read a disposable thread and sent a fixture message.
  Both recovered from a dropped socket and completed I/O again in the
  same workers. Closing the last windows left zero fixture sockets or
  app workers. Test connection settings were restored.
- The open Flappy worker retained its original title through a worker
  bundle edit. Four close and concurrent reopen cycles verified
  `close-window`, `check-idle`, `worker-idle`, `shutdown`,
  `worker-stopped`, then termination. Delaying the stopped reply kept
  the old host registered with zero windows. Each replacement reached
  ready with one host, one window, and an empty outbound startup queue.
  A late initial surface setup had blanked the focused replacement.
  The fix kept the new frame visible on the Q25 and both G2 lenses.
- The fixture-free Android build reopened Timers with HMR disabled
  and both G2 lenses connected on the saved pairing.

### M7 compatibility and release checks

- All 30 apps in the branch registry had live Q25/G2 coverage. The
  launcher and 20 in-process apps and shell surfaces had presentation
  hot reload checks. The nine worker apps had lifecycle checks, and
  Flappy also verified that a worker code edit appeared after reopening.
- On the Q25 and Rev 45 G2, Calculator kept the keyboard draft `48+13`
  through a presentation hot reload in the same process and glasses
  session. The wearer confirmed the retained draft. Submitting it from
  the phone gave `61`. Injected ring, Wear OS, and keyboard inputs reached
  the expected shell destinations. Android enumerated the on-device
  virtual HID keyboard as external on bus `0x0005`, and its reports
  entered `48+13` into Faceclaw. The Q25 did not list the advertised
  radio keyboard. Bluetooth discovery and pairing remain unverified.
  The owner has no R1 or other supported glasses available for M7.
- The Wear OS 5.1 emulator booted on Linux with KVM. The watch and
  phone test APKs had the same application ID and signing certificate.
  Faceclaw launched on the watch, and the pad tray and Status screen
  worked. The direct Q25 connection did not complete the Wear Data
  Layer handshake. The watch paired with a disposable Google Play phone
  emulator after the owner approved Wear OS setup with optional
  diagnostics and location disabled. The watch received an affirmative
  state-request acknowledgement, showed the mirrored app list, and sent
  battery state. Swipe-right, swipe-up, and tap reached the phone, which
  returned the expected disconnected-glasses response for each gesture.
  The paired emulator test covered the transport and app response.
  The prior Q25/G2 test covered shell navigation via injected watch
  input. Direct watch-to-Q25-to-G2 coverage remains unverified.
- The standalone iPhone simulator builds launched for the HMR branch
  and upstream. With HMR disabled, the branch rendered `48+13` in Preview
  and the UI test verified that Discard closed the keyboard. With
  LiveSync enabled, the control run held the draft. An accepted launcher
  icon update retained the same process but closed the keyboard field,
  so the draft retention test failed. On retest, the presentation-only
  LiveSync guard kept the same root and process. The keyboard still showed
  `48+13` after the accepted launcher update and Discard closed it.
- An earlier direct Xcode build with Watch embedding trapped in
  NativeScript's V8 startup on the phone. The NativeScript build now
  clears its Watch marker before prepare and recreates it afterward.
  Two consecutive builds contained the Watch bundle, and the combined
  iPhone app cold-started in the simulator. The paired Watch opened
  Calculator and passed both the gesture and typing UI tests. Switching
  embedding on and off produced the expected bundle each time.
  The Apple Watch native gesture and message tests passed, and the
  simulator tray test opened the app list. With the standalone phone
  build running, the paired Watch opened Calculator, sent gestures
  confirmed in the phone log, and passed the typing test. The Watch
  settings UI test still expects a vibration switch that the unchanged
  screen no longer exposes. A temporary test of the current Crown
  sensitivity control verified that its changed value survived relaunch.
- A clean Android build and all 449 Android Kotlin tests passed. On the
  Mac, Kotlin and Go built for iOS devices and the simulator. The iOS
  Kotlin test target initially stopped during compilation because upstream
  `G1FlashTest.kt` calls `toSortedMap` from common test code. All 455 iOS
  Kotlin tests passed after replacing it with a portable entry sort in
  the disposable test checkout.
- TypeScript and scoped lint passed. The host suite passed all 1,534
  tests after the iPhone LiveSync fix. The clean Android install started
  with HMR disabled and both G2 lenses reconnected on the saved pairing.
- The audit against upstream main at `ade261f7` found the intended HMR
  changes, related fixes, tests, and documentation. The patch passed
  `git diff --check`. Temporary branding, visual changes for live
  tests, and diagnostic hooks were absent.
- The owner accepted iPhone and Apple Watch simulator results as
  complete for M7. The R1 and other glasses were unavailable. The
  Q25/G2, virtual keyboard, and paired Wear OS emulator checks are
  recorded. The owner signed off on M7 and deferred direct
  Wear-to-Q25-to-G2 testing, over-the-air Bluetooth keyboard pairing,
  the R1, and other glasses.
