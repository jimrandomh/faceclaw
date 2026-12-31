// What PhoneLink.swift uses of WatchKit, for the Mac.
public enum WKApplicationState { case active, inactive, background }

@MainActor
public final class WKApplication {
    private static let app = WKApplication()
    public static func shared() -> WKApplication { app }
    public var applicationState = WKApplicationState.active
}
