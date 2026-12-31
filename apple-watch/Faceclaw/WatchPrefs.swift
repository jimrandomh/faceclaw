import Foundation
import Observation
import SwiftUI
import WatchKit

enum CrownSensitivity: String, CaseIterable {
    case low = "Low"
    case normal = "Normal"
    case high = "High"

    var next: CrownSensitivity {
        let all = Self.allCases
        return all[(all.firstIndex(of: self)! + 1) % all.count]
    }

    /**
     How far the crown turns for one step, in its value's own units: a full turn is 13 of
     them at medium sensitivity (measured on a Series 8 with rotateDigitalCrown).
     */
    var detent: Double {
        switch self {
        case .low: return 3
        case .normal: return 2
        case .high: return 1.25
        }
    }
}

/**
 Crown sensitivity and double-tap are the watch's own. Vibration and sound follow Settings > Watch on
 the glasses, through the mirrored state, which the application context keeps for
 when the phone is out of reach.
 */
@MainActor
@Observable
final class WatchPrefs {
    /** Confirm each gesture sent, and tick on crown detents. */
    var haptics: Bool { link.state?.vibrateOnInput ?? true }

    /** Give each gesture its own cue, sound included; see Haptics. */
    var soundEffects: Bool { link.state?.soundEffects ?? false }

    /** Double-tap is back. Off: each tap acts as the finger lifts, with no wait for a second. */
    var doubleTapBack: Bool {
        didSet { store.set(doubleTapBack, forKey: Keys.doubleTapBack) }
    }

    var crownSensitivity: CrownSensitivity {
        didSet { store.set(crownSensitivity.rawValue, forKey: Keys.crown) }
    }

    #if FACECLAW_CROWN_PRESS
    /** A crown press selects and the remote comes back, instead of leaving it; see CrownPress. */
    var crownPressSelects: Bool {
        didSet { store.set(crownPressSelects, forKey: Keys.crownPressSelects) }
    }
    #endif

    @ObservationIgnored private let link: PhoneLink
    @ObservationIgnored private let store = UserDefaults.standard

    private enum Keys {
        static let doubleTapBack = "doubleTapBack"
        static let crown = "crownSensitivity"
        #if FACECLAW_CROWN_PRESS
        static let crownPressSelects = "crownPressSelects"
        #endif
    }

    init(link: PhoneLink) {
        self.link = link
        doubleTapBack = store.object(forKey: Keys.doubleTapBack) as? Bool ?? true
        crownSensitivity = store.string(forKey: Keys.crown).flatMap(CrownSensitivity.init(rawValue:)) ?? .normal
        #if FACECLAW_CROWN_PRESS
        crownPressSelects = store.object(forKey: Keys.crownPressSelects) as? Bool ?? true
        #endif
    }
}

/**
 The wrist's confirmation of what was sent. watchOS has no call that plays only a
 vibration or only a sound: every WKHapticType is both, and only the watch's own Silent
 Mode mutes the sound. So sound effects on means the full set of cues, which vibrate
 whatever the vibrate setting says, and off means `.click` for everything. Whether
 `.click` is truly silent is unconfirmed; see notes/apple-watch-followups.md.
 */
@MainActor
struct Haptics {
    let prefs: WatchPrefs

    /** A sent click, swipe or command. */
    func click() { play(.click) }
    /** A sent double-click: back. */
    func doubleClick() { play(.directionDown) }
    /** The start of a hold. */
    func heavy() { play(.start) }
    /** A reply finished arriving. */
    func done() { play(.success) }

    /** The phone refused or did not answer; always plays, and never feels like a sent gesture. */
    func error() {
        let device = WKInterfaceDevice.current()
        if prefs.soundEffects {
            device.play(.failure)
            return
        }
        device.play(.click)
        Task {
            try? await Task.sleep(nanoseconds: Self.errorTapGapNanos)
            device.play(.click)
        }
    }

    private func play(_ cue: WKHapticType) {
        if prefs.soundEffects {
            WKInterfaceDevice.current().play(cue)
        } else if prefs.haptics {
            WKInterfaceDevice.current().play(.click)
        }
    }

    /** Apple's documentation asks for at least 100 ms between haptics. */
    private static let errorTapGapNanos: UInt64 = 150_000_000
}
