// Runs the watch's HandControl and HandSession on the Mac, with the sensors, the phone and the clock made up.
import Foundation
import Observation
import WatchKit

var failures = 0
func check(_ condition: @autoclosure () -> Bool, _ message: String, line: Int = #line) {
    if !condition() {
        failures += 1
        print("FAILED line \(line): \(message)")
    }
}

/** Stands in for Foundation's in the code under test. */
struct Date {
    nonisolated(unsafe) static var now: TimeInterval = 1_000_000
    static let distantPast = Date(time: 0)
    private let time: TimeInterval

    init() { time = Self.now }
    private init(time: TimeInterval) { self.time = time }
    func timeIntervalSince(_ other: Date) -> TimeInterval { time - other.time }
}

@MainActor
final class AirGestures {
    static var last: AirGestures?
    var isInUse = false
    var onGesture: (AirGesture) -> Void = { _ in }
    private(set) var isRunning = false
    init() { Self.last = self }
    func start() { isRunning = true }
    func stop() { isRunning = false }
    func watchTouched() {}
}

@MainActor
@Observable
final class PhoneLink {
    struct Status { var phoneReachable = true }
    var state: PhoneState?
    var link = Status()
    private(set) var sent: [RingGesture] = []
    func sendGesture(_ gesture: RingGesture, steps: Int = 1, byHand: Bool = false) { sent.append(gesture) }
}

/** Lets what waits on the main actor run. */
@MainActor
func settle() async {
    for _ in 0..<20 { await Task.yield() }
}

let minute: TimeInterval = 60

/** Hand control switched on, in front of glasses that are lit and worn. */
@MainActor
func inUse() async -> (hand: HandControl, link: PhoneLink, wait: (TimeInterval) async -> Void) {
    let link = PhoneLink()
    var state = PhoneState()
    (state.connected, state.screenOn, state.worn) = (true, true, true)
    link.state = state
    let hand = HandControl(link: link)
    hand.isInFront = true
    hand.toggle()
    await settle()
    // The battery in the phone's reports changes, which is one of the times it looks at the clock.
    return (hand, link, { minutes in
        for step in 0..<Int(minutes * 2) {
            Date.now += minute / 2
            link.state?.battery = step % 2
            await settle()
        }
    })
}

@MainActor
func testForgetting() async {
    do {
        let (hand, _, wait) = await inUse()
        check(hand.isListening, "listens once on")
        await wait(9)
        check(hand.isOn, "still on after nine quiet minutes")
        await wait(2)
        check(!hand.isOn, "lit, worn glasses alone don't keep it on")
    }
    do {
        let (hand, link, wait) = await inUse()
        for _ in 0..<4 {
            await wait(6)
            AirGestures.last?.onGesture(.left)
        }
        check(hand.isOn && link.sent == Array(repeating: .tiltLeft, count: 4), "each gesture starts the ten minutes again")
        link.link.phoneReachable = false
        for _ in 0..<2 {
            await wait(6)
            AirGestures.last?.onGesture(.left)
        }
        check(!hand.isOn, "gestures that can't reach the phone don't")
    }
}

/** Sessions started when each one ends at once for `reason`, having begun or not. */
@MainActor
func sessions(endingWith reason: WKExtendedRuntimeSessionInvalidationReason, begun: Bool, drive: (HandSession) async -> Void) async -> Int {
    var started = 0
    let limit = 50
    WKExtendedRuntimeSession.onStart = { session in
        started += 1
        guard started < limit else { return }
        if begun { session.delegate?.extendedRuntimeSessionDidStart(session) }
        session.delegate?.extendedRuntimeSession(session, didInvalidateWith: reason, error: nil)
    }
    let session = HandSession()
    session.update(wanted: true)
    for _ in 0..<limit { await settle() }
    await drive(session)
    for _ in 0..<limit { await settle() }
    return started
}

@MainActor
func testSessions() async {
    for reason in [WKExtendedRuntimeSessionInvalidationReason.error, .none, .sessionInProgress, .resignedFrontmost, .suppressedBySystem] {
        for begun in [false, true] {
            let started = await sessions(endingWith: reason, begun: begun) { _ in }
            check(started == 3, "reason \(reason.rawValue), begun \(begun): gives up after three, not \(started)")
        }
    }
    let again = await sessions(endingWith: .suppressedBySystem, begun: false) { $0.becameActive() }
    check(again == 6, "coming to the front tries again: \(again)")
    let toggled = await sessions(endingWith: .suppressedBySystem, begun: false) { session in
        session.update(wanted: true)
        session.update(wanted: false)
        session.update(wanted: true)
    }
    check(toggled == 6, "so does switching it on again: \(toggled)")
    let expiring = await sessions(endingWith: .expired, begun: true) { _ in }
    check(expiring > 6, "one that ran its time is always replaced: \(expiring)")
}

await testForgetting()
await testSessions()
print(failures == 0 ? "apple-watch-hand-control: ok" : "apple-watch-hand-control: \(failures) failed")
exit(failures == 0 ? 0 : 1)
