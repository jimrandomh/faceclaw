import OSLog
import WatchKit

/**
 Keeps the pad in front while the hand is used with the wrist down. watchOS otherwise suspends the
 app, sensors included, as soon as the display dims. Pressing the crown still leaves the app, which
 ends the session.

 An extended runtime session rather than a workout: a workout turns on the Fitness Focus, measures
 the pulse and ends up in the wearer's activity. The session type in WatchInfo.plist is mindfulness:
 of the types that stay in front it has the longest limit, an hour. A session can only start while
 the app is active, so one that runs out with the wrist down is replaced at the next wrist raise.
 */
@MainActor
final class HandSession: NSObject, WKExtendedRuntimeSessionDelegate {
    private var session: WKExtendedRuntimeSession?
    private var isWanted = false
    /** Sessions that ended early since the app last came to the front. */
    private var failures = 0

    private static let maxFailures = 3
    private static let log = Logger(subsystem: "com.faceclaw.watch", category: "HandSession")

    func update(wanted: Bool) {
        if wanted, !isWanted { failures = 0 }
        isWanted = wanted
        if wanted { startIfNeeded() } else { stop() }
    }

    func becameActive() {
        failures = 0
        startIfNeeded()
    }

    private func startIfNeeded() {
        guard isWanted, session == nil, failures < Self.maxFailures,
              WKApplication.shared().applicationState == .active else { return }
        let next = WKExtendedRuntimeSession()
        next.delegate = self
        session = next
        next.start()
    }

    private func stop() {
        session?.invalidate()
        session = nil
    }

    private func ended(_ ended: WKExtendedRuntimeSession, failed: Bool) {
        // A late report about a session already replaced must not drop the current one.
        guard ended === session else { return }
        session = nil
        if failed { failures += 1 }
        startIfNeeded()
    }

    nonisolated func extendedRuntimeSessionDidStart(_ extendedRuntimeSession: WKExtendedRuntimeSession) {}

    nonisolated func extendedRuntimeSessionWillExpire(_ extendedRuntimeSession: WKExtendedRuntimeSession) {}

    nonisolated func extendedRuntimeSession(
        _ extendedRuntimeSession: WKExtendedRuntimeSession,
        didInvalidateWith reason: WKExtendedRuntimeSessionInvalidationReason,
        error: Error?
    ) {
        Task { @MainActor in
            Self.log.info("ended, reason \(reason.rawValue, privacy: .public) \(error?.localizedDescription ?? "", privacy: .public)")
            ended(extendedRuntimeSession, failed: reason != .expired)
        }
    }
}
