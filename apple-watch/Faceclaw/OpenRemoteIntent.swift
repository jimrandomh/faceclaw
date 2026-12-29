import AppIntents

/** Lets Siri, the Shortcuts app and AssistiveTouch open the remote. */
struct OpenRemoteIntent: AppIntent {
    static let title: LocalizedStringResource = "Open Remote"
    static let description = IntentDescription("Opens the glasses remote.")
    static let openAppWhenRun = true

    func perform() async throws -> some IntentResult { .result() }
}

struct FaceclawShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: OpenRemoteIntent(),
            phrases: ["Open \(.applicationName) remote"],
            shortTitle: "Open Remote",
            systemImageName: "eyeglasses"
        )
    }
}
