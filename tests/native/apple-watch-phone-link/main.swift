// Runs the watch's PhoneLink on the Mac with the phone out of WatchConnectivity's reach: what still goes over the
// direct link, in which order, and what the wearer hears of the rest.
import Foundation
import WatchConnectivity

var failures = 0
func check(_ condition: @autoclosure () -> Bool, _ message: String, line: Int = #line) {
    if !condition() {
        failures += 1
        print("FAILED line \(line): \(message)")
    }
}

struct WatchBatteryReading: Equatable {
    func payload(at date: Date) -> [String: Any] { [:] }
}
enum WatchBattery {
    static func read() -> WatchBatteryReading { WatchBatteryReading() }
    static func scheduleBackgroundRefresh() {}
}

/** Stands in for the radio, connected or not, and takes a frame or not. */
final class PhoneRadio {
    nonisolated(unsafe) static var isUp = false
    nonisolated(unsafe) static var takes = true
    nonisolated(unsafe) static var sent: [String] = []
    static func code(for path: String) -> UInt8? { path == WirePath.input ? 1 : nil }
    func update(key: Data?, wanted: Bool, mayAsk: Bool) {}
    func send(path: String, json: String, counter: Int64) {}
    func sendAlone(path: String, json: String, counter: Int64) -> Bool {
        guard Self.isUp, Self.takes else { return false }
        Self.sent.append(gesture(in: json))
        return true
    }
}
enum InputCounter {
    nonisolated(unsafe) private static var last: Int64 = 0
    static func next() -> Int64 { last += 1; return last }
}

func gesture(in json: String) -> String {
    let body = try? JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any]
    return body?["gesture"] as? String ?? "?"
}

let press = RingGesture.longPressStart, letGo = RingGesture.longPressRelease
/** Longer than a message is held. */
let holdNanos: UInt64 = 1_800_000_000

/** What reaches the phone over the radio alone, and the notice the wearer is left with. */
@MainActor
func outOfReach(_ use: (PhoneLink) -> Void, later: (PhoneLink) -> Void = { _ in }) async -> (sent: [String], notice: Notice?) {
    WCSession.default.isReachable = false
    (PhoneRadio.isUp, PhoneRadio.takes, PhoneRadio.sent) = (true, true, [])
    let link = PhoneLink()
    use(link)
    try? await Task.sleep(nanoseconds: holdNanos)
    later(link)
    return (PhoneRadio.sent, link.notice)
}

@MainActor
func run() async {
    var result = await outOfReach { link in
        link.sendGesture(press)
        link.sendGesture(letGo)
    }
    check(result.sent == [press.rawValue, letGo.rawValue] && result.notice == nil, "the direct link is enough: \(result)")

    result = await outOfReach { link in
        PhoneRadio.isUp = false
        link.sendGesture(press)
        PhoneRadio.isUp = true
        link.sendGesture(letGo)
    }
    check(result.sent == [press.rawValue, letGo.rawValue], "the end of a hold waits for its start: \(result)")

    result = await outOfReach { link in
        PhoneRadio.takes = false
        link.sendGesture(press)
    }
    check(result.sent.isEmpty && result.notice?.isError == true, "one that the radio won't take isn't lost in silence: \(result)")

    result = await outOfReach { link in
        link.sendGesture(press)
        PhoneRadio.takes = false
        link.sendGesture(letGo)
        PhoneRadio.takes = true
    }
    check(result.sent == [press.rawValue, letGo.rawValue] && result.notice == nil, "it is tried again before it's given up: \(result)")

    result = await outOfReach { link in
        link.sendText("typed")
        link.sendGesture(press)
    }
    check(result.sent.isEmpty && result.notice?.isError == true, "nothing overtakes text, which never goes that way: \(result)")
}

await run()
print(failures == 0 ? "watch phone link: all checks passed" : "watch phone link: \(failures) failed")
exit(failures == 0 ? 0 : 1)
