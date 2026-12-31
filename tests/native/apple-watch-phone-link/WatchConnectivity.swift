// What PhoneLink.swift uses of WatchConnectivity, for the Mac: the test decides whether the phone can be reached.
import Foundation

public enum WCSessionActivationState: Int { case notActivated, inactive, activated }

public struct WCError: Error {
    public enum Code { case notReachable, companionAppNotInstalled }
    public var code: Code
}

public protocol WCSessionDelegate: NSObjectProtocol {}

public final class WCSession: NSObject, @unchecked Sendable {
    public static let `default` = WCSession()
    public static func isSupported() -> Bool { true }
    public weak var delegate: WCSessionDelegate?
    public var activationState = WCSessionActivationState.activated
    public var isReachable = false
    public var isCompanionAppInstalled = true
    public var receivedApplicationContext: [String: Any] = [:]
    public var sent: [[String: Any]] = []
    public func activate() {}
    public func updateApplicationContext(_ context: [String: Any]) throws {}
    public func sendMessage(_ message: [String: Any], replyHandler: (([String: Any]) -> Void)?, errorHandler: ((Error) -> Void)?) { sent.append(message) }
}
