import Foundation
import Observation

/**
 Moves the glasses with the hand wearing the watch, while the wearer has it switched on and the
 pad is in front, wrist down included (see HandSession). It is off at every launch, and switches
 itself off once forgotten, since an arm that is busy with something else makes moves nobody meant.

 The glasses show what each gesture did, so the watch doesn't buzz; its pad names what it read.
 */
@MainActor
@Observable
final class HandControl {
    private(set) var isOn = false
    /** One of the watch's own screens is open over the pad: the other hand is at work there. */
    var isPaused = false
    var isInFront = false {
        // A wearer who comes back much later didn't ask for this.
        didSet { if isInFront != oldValue { forgetWhenIdle() } }
    }
    /** What the hand did a moment ago, for the pad to show. */
    private(set) var justRead: AirGesture?
    /** The sensors are being read. */
    private(set) var isListening = false

    @ObservationIgnored private let air = AirGestures()
    @ObservationIgnored private let session = HandSession()
    @ObservationIgnored private let link: PhoneLink
    @ObservationIgnored private var clock: Task<Void, Never>?
    @ObservationIgnored private var fading: Task<Void, Never>?
    @ObservationIgnored private var lastInUse = Date()
    @ObservationIgnored private var isHolding = false
    @ObservationIgnored private var wokeAt = Date.distantPast

    /** Not in front, or in front of glasses that are dark or off, for this long: forgotten. */
    private static let idleLimit: TimeInterval = 10 * 60
    private static let tickNanos: UInt64 = 30_000_000_000
    private static let readShownNanos: UInt64 = 1_200_000_000
    /** What the hand does while the glasses light up is still part of waking them. */
    private static let wakeTime: TimeInterval = 0.8

    init(link: PhoneLink) {
        self.link = link
        air.onGesture = { [weak self] in self?.handle($0) }
        follow()
    }

    func toggle() { isOn ? switchOff() : switchOn() }

    /** The other hand uses the watch itself. */
    func watchTouched() { air.watchTouched() }

    /** The app came to the front, the only time its session can start. */
    func becameActive() { session.becameActive() }

    private func switchOn() {
        lastInUse = Date()
        isOn = true
        clock = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: Self.tickNanos)
                self?.tick()
            }
        }
    }

    private func switchOff() {
        isOn = false
        clock?.cancel()
        clock = nil
    }

    private var wantsSession: Bool { isOn && link.state?.takesInput == true }

    private var shouldListen: Bool {
        guard isOn, !isPaused, isInFront, let state = link.state else { return false }
        return state.takesInput && state.remoteEnabled && state.worn != false && !(state.locked && state.screenOn)
    }

    /** Not a view's onChange: no view is updated with the wrist down. */
    private func follow() {
        withObservationTracking {
            let listens = shouldListen
            air.isInUse = link.state?.screenOn == true
            session.update(wanted: wantsSession)
            if listens != air.isRunning { listens ? air.start() : air.stop() }
            if !listens { letGo() }
        } onChange: { [weak self] in
            Task { @MainActor in self?.follow() }
        }
        if isListening != air.isRunning { isListening = air.isRunning }
        // After, or switching itself off here would go unnoticed.
        tick()
    }

    private func tick() {
        if isInFront, let state = link.state, state.takesInput, state.worn != false, state.screenOn { lastInUse = Date() }
        forgetWhenIdle()
    }

    private func forgetWhenIdle() {
        if isOn, Date().timeIntervalSince(lastInUse) > Self.idleLimit { switchOff() }
    }

    /** Also when the watch stops listening: a hold may have a microphone open. */
    private func letGo() {
        guard isHolding else { return }
        isHolding = false
        link.sendGesture(.longPressRelease, byHand: true)
    }

    private func handle(_ gesture: AirGesture) {
        if gesture == .letGo { return letGo() }
        guard let state = link.state, Date().timeIntervalSince(wokeAt) > Self.wakeTime else { return }
        if !state.screenOn {
            guard gesture == .doublePinch else { return }
            wokeAt = Date()
        }
        guard let sent = gesture.sent else { return }
        isHolding = gesture == .hold
        show(gesture)
        link.sendGesture(sent, byHand: true)
    }

    private func show(_ gesture: AirGesture) {
        justRead = gesture
        fading?.cancel()
        fading = Task { [weak self] in
            try? await Task.sleep(nanoseconds: Self.readShownNanos)
            if !Task.isCancelled { self?.justRead = nil }
        }
    }
}

extension AirGesture {
    /** What it is on the glasses; nil for one that begins nothing there. */
    var sent: RingGesture? {
        switch self {
        case .up: .tiltUp
        case .down: .tiltDown
        case .left: .tiltLeft
        case .right: .tiltRight
        case .pinch: .click
        case .doublePinch: .doubleClick
        case .hold: .longPressStart
        case .letGo, .ready: nil
        }
    }

    /** Its name and symbol on the pad; nil for one that has none. */
    var label: (text: String, symbol: String)? {
        switch self {
        case .up: ("Up", "arrow.up")
        case .down: ("Down", "arrow.down")
        case .left: ("Left", "arrow.left")
        case .right: ("Right", "arrow.right")
        case .pinch: ("Select", "checkmark")
        case .doublePinch: ("Back", "arrow.uturn.backward")
        case .hold: ("Hold", "hand.raised")
        case .letGo, .ready: nil
        }
    }
}
