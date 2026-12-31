#if FACECLAW_CROWN_PRESS
import CallKit
import Foundation

/**
 Makes a crown press a select. watchOS gives the press to its home screen and no app can
 stop that, so this recognizes the press by its effect, the app in use going straight to
 the background, and then brings the app back.

 Coming back uses a private call that App Review rejects, so this is only compiled into
 Debug builds that ask for it: FACECLAW_WATCH_CROWN_PRESS in scripts/apple-watch-embed.cjs.
 If the call ever goes away, a press just leaves the app again.
 */
@MainActor
final class CrownPress {
    private let calls = CXCallObserver()
    private var leftAt: TimeInterval?

    /** The closing animation takes about 0.6 s. A return to the clock comes much later. */
    private static let maxClosingTime: TimeInterval = 1.2

    /** The app stopped being active. `inUse` is whether the pad was lit and in front until now. */
    func resigned(inUse: Bool) {
        leftAt = inUse ? ProcessInfo.processInfo.systemUptime : nil
    }

    func becameActive() { leftAt = nil }

    /** The app reached the background: was that a crown press? A call taking the screen isn't. */
    func wasPressed() -> Bool {
        defer { leftAt = nil }
        guard let leftAt, ProcessInfo.processInfo.systemUptime - leftAt < Self.maxClosingTime else { return false }
        return !calls.calls.contains { !$0.hasEnded }
    }

    /** Bring the app back to the front. Off the main thread: the call blocks for a third of a second. */
    func reopen() {
        guard let id = Bundle.main.bundleIdentifier else { return }
        Task.detached(priority: .userInitiated) {
            let current = NSSelectorFromString("defaultWorkspace")
            let open = NSSelectorFromString("openApplicationWithBundleID:")
            guard let type = NSClassFromString("LSApplicationWorkspace") as? NSObject.Type, type.responds(to: current),
                  let workspace = type.perform(current)?.takeUnretainedValue() as? NSObject, workspace.responds(to: open)
            else { return }
            _ = workspace.perform(open, with: id)
        }
    }
}
#endif
