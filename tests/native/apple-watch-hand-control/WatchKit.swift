// What HandSession.swift uses of WatchKit, for the Mac: the test decides how each session ends.
import Foundation

public enum WKExtendedRuntimeSessionInvalidationReason: Int {
    case error = -1, none, sessionInProgress, expired, resignedFrontmost, suppressedBySystem
}

public protocol WKExtendedRuntimeSessionDelegate: NSObjectProtocol {
    func extendedRuntimeSessionDidStart(_ extendedRuntimeSession: WKExtendedRuntimeSession)
    func extendedRuntimeSessionWillExpire(_ extendedRuntimeSession: WKExtendedRuntimeSession)
    func extendedRuntimeSession(_ extendedRuntimeSession: WKExtendedRuntimeSession,
                                didInvalidateWith reason: WKExtendedRuntimeSessionInvalidationReason, error: Error?)
}

public final class WKExtendedRuntimeSession: NSObject, @unchecked Sendable {
    public nonisolated(unsafe) static var onStart: (WKExtendedRuntimeSession) -> Void = { _ in }
    public weak var delegate: WKExtendedRuntimeSessionDelegate?
    public func start() { Self.onStart(self) }
    public func invalidate() {}
}

public enum WKApplicationState { case active, inactive, background }

@MainActor
public final class WKApplication {
    private static let app = WKApplication()
    public static func shared() -> WKApplication { app }
    public var applicationState = WKApplicationState.active
}
