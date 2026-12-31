// Exercises the watch app's hand gestures on the Mac, with motion made up for a forearm.
import Foundation
import simd

var failures = 0
func check(_ condition: @autoclosure () -> Bool, _ message: String, line: Int = #line) {
    if !condition() {
        failures += 1
        print("FAILED line \(line): \(message)")
    }
}

/** A forearm lying level, watch face up, turned at the given rates; what the recognizer makes of it. */
struct Arm {
    var recognizer = AirGestureRecognizer()
    var found: [AirGesture] = []
    private var time: TimeInterval = 10
    private var gravity = SIMD3(0.0, 0, -1)
    private var tap = SIMD3<Double>.zero

    init() { recognizer.isInUse = true }

    mutating func turn(for seconds: TimeInterval, jostle: Double = 0, _ rate: (Double) -> SIMD3<Double>) {
        let step = 0.01
        for i in 0..<Int((seconds / step).rounded()) {
            let rotation = rate(Double(i) * step)
            gravity = simd_normalize(gravity - simd_cross(rotation, gravity) * step)
            time += step
            let shake = SIMD3(sin(time * 12), cos(time * 9), sin(time * 7)) * jostle + tap
            tap = .zero
            if let gesture = recognizer.process(MotionSample(time: time, gravity: gravity, acceleration: shake, rotation: rotation)) {
                found.append(gesture)
            }
        }
    }
    /** Fingers meet: a short jolt. */
    mutating func pinch(_ strength: Double = 0.4) {
        for sign in [1.0, -1, 0.5] {
            tap = SIMD3(0, 0, strength * sign)
            turn(for: 0.01) { _ in .zero }
        }
    }
    mutating func rest(_ seconds: TimeInterval) { turn(for: seconds) { _ in .zero } }
    /** Out and straight back: the way back is as quick, and overshoots a little. */
    mutating func flick(_ axis: SIMD3<Double>, peak: Double, jostle: Double = 0) {
        let out = 0.18
        turn(for: out, jostle: jostle) { axis * peak * sin(.pi * $0 / out) }
        turn(for: 0.06, jostle: jostle) { _ in .zero }
        turn(for: out, jostle: jostle) { -axis * peak * 1.15 * sin(.pi * $0 / out) }
        turn(for: 0.1, jostle: jostle) { axis * peak * 0.27 * sin(.pi * $0 / 0.1) }
    }
}

let rollRight = SIMD3(1.0, 0, 0), tipUp = SIMD3(0.0, -1, 0), sweepRight = SIMD3(0.0, 0, -1)
let flicks: [(String, SIMD3<Double>, Double, AirGesture)] = [
    ("roll right", rollRight, 14, .right), ("roll left", -rollRight, 14, .left),
    ("small roll left", -rollRight, 6, .left),
    ("sweep right", sweepRight, 7, .right), ("sweep left", -sweepRight, 7, .left),
    ("jerk up", tipUp, 6, .up), ("jerk down", -tipUp, 6, .down),
]
for (name, axis, peak, expected) in flicks {
    var arm = Arm()
    arm.rest(1.5)
    for _ in 0..<3 {
        arm.flick(axis, peak: peak)
        arm.rest(0.4)
    }
    check(arm.found == [expected, expected, expected], "\(name): three flicks are three moves, not their ways back: \(arm.found)")
}
do {
    // Staying out there is one move, and coming back from it later none.
    var arm = Arm()
    arm.rest(1.5)
    arm.turn(for: 0.18) { rollRight * 12 * sin(.pi * $0 / 0.18) }
    arm.rest(1.2)
    arm.turn(for: 0.18) { -rollRight * 12 * sin(.pi * $0 / 0.18) }
    arm.rest(1)
    check(arm.found == [.right], "a hand that stays turned moves once: \(arm.found)")
}
do {
    // Slowly winding up the other way isn't a move of its own.
    var arm = Arm()
    arm.rest(1.5)
    arm.turn(for: 0.2) { _ in -rollRight * 1.2 }
    arm.flick(rollRight, peak: 14)
    arm.rest(1)
    check(arm.found == [.right], "a wind-up doesn't count: \(arm.found)")
}
do {
    // Arms that swing in walking: tipping and rolling to and fro, jostled at each step.
    var arm = Arm()
    arm.turn(for: 60, jostle: 0.35) { tipUp * 1.8 * sin(5.6 * $0) + rollRight * 1.2 * sin(5.6 * $0 + 1) }
    check(arm.found.isEmpty, "walking moves nothing: \(arm.found.count)")
    // Between steps a flick still counts, a big one.
    arm.flick(rollRight, peak: 16, jostle: 0.35)
    check(arm.found == [.right], "a big flick counts while walking: \(arm.found)")
}
do {
    var arm = Arm()
    arm.rest(120)
    check(arm.found.isEmpty, "a resting hand moves nothing")
}
do {
    var arm = Arm()
    arm.rest(2)
    arm.pinch()
    arm.rest(0.4)
    check(arm.found.isEmpty, "a pinch waits for a second one: \(arm.found)")
    arm.rest(0.6)
    check(arm.found == [.pinch], "a pinch: \(arm.found)")
    arm.pinch(); arm.rest(0.3); arm.pinch(); arm.rest(1)
    check(arm.found == [.pinch, .doublePinch], "two quick ones are one gesture: \(arm.found)")
    arm.pinch(0.03); arm.rest(1)
    check(arm.found.count == 2, "fingers that hardly touch are none: \(arm.found)")
    arm.pinch(); arm.rest(0.2)
    arm.flick(rollRight, peak: 14)
    arm.rest(1)
    check(arm.found.suffix(2) == [.pinch, .right], "a move after a pinch leaves both: \(arm.found)")
}
do {
    // Pinch, lift and stay up, then come down: with a slow lift and a quick one.
    for time in [0.5, 0.2] {
        var arm = Arm()
        arm.rest(2)
        arm.pinch(); arm.rest(0.15)
        arm.turn(for: time) { tipUp * (0.7 / time) * sin(.pi * $0 / time) }
        arm.rest(5)
        check(arm.found == [.hold], "a pinch and a lift hold (\(time) s): \(arm.found)")
        arm.turn(for: 0.5) { -tipUp * 1.4 * sin(.pi * $0 / 0.5) }
        arm.rest(1)
        check(arm.found == [.hold, .letGo], "until the hand comes down (\(time) s): \(arm.found)")
    }
    var arm = Arm()
    arm.rest(2)
    arm.pinch(); arm.rest(0.15)
    arm.turn(for: 0.5) { tipUp * 1.4 * sin(.pi * $0 / 0.5) }
    arm.recognizer.isInUse = false
    arm.rest(0.1)
    check(arm.found == [.hold, .letGo], "glasses that go dark end it: \(arm.found)")
}
do {
    var arm = Arm()
    arm.recognizer.isInUse = false
    arm.rest(3)
    arm.flick(rollRight, peak: 14); arm.rest(3)
    check(arm.found.isEmpty, "dark glasses ignore moves: \(arm.found)")
    arm.pinch(); arm.rest(0.3); arm.pinch(); arm.rest(1)
    check(arm.found == [.doublePinch], "but hear two pinches: \(arm.found)")
}
do {
    var arm = Arm()
    arm.rest(2)
    arm.recognizer.ignoreEverything(until: 10 + 2 + 1.5)
    arm.flick(rollRight, peak: 14); arm.pinch(); arm.rest(1.2)
    check(arm.found.isEmpty, "nothing counts while the watch is touched: \(arm.found)")
    arm.flick(rollRight, peak: 14); arm.rest(1)
    check(arm.found == [.right], "and again after: \(arm.found)")
    // Not used for long, one pinch only makes the hand count again.
    arm.rest(130)
    arm.pinch(); arm.rest(1); arm.pinch(); arm.rest(1)
    check(arm.found == [.right, .ready, .pinch], "a pinch after a long rest: \(arm.found)")
}
do {
    // Worn the other way round, or on the other arm, the same turn of the forearm reads the other way in the watch's axes.
    var arm = Arm()
    arm.recognizer.handSide = -1
    arm.rest(1.5)
    arm.flick(-rollRight, peak: 14); arm.rest(0.6)
    arm.flick(-tipUp, peak: 6); arm.rest(0.6)
    arm.flick(sweepRight, peak: 7); arm.rest(0.6)
    check(arm.found == [.right, .up, .right], "crown towards the elbow: \(arm.found)")
}

if failures > 0 {
    print("\(failures) check(s) failed")
    exit(1)
}
print("apple-watch hand gestures: all checks passed")
