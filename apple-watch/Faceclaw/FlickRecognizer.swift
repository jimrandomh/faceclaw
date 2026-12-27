import Foundation
import simd

/**
 Reads quick strokes of the forearm: a flick of the wrist or a sweep of the hand to a side, a jerk
 up or down. Unlike a tilt (AirGestureRecognizer) one may start from a hand that isn't resting, and
 usually comes straight back.

 The forearm turns far to one side only, so a hand lying flat has hardly any room to roll to the
 other. Sweeping the whole hand there, turning it about the vertical, does the same.

 A stroke counts once, on its way out. Its way back doesn't, nor what it overshoots by.
 */
struct FlickRecognizer: Sendable {
    struct Tuning: Sendable {
        /** How far (rad) and how fast (rad/s) the arm goes for a stroke: rolling, tipping, sweeping. */
        var roll = Reach(far: 0.35, fast: 5)
        var tip = Reach(far: 0.2, fast: 2.2)
        var sweep = Reach(far: 0.28, fast: 2.5)
        /** How many times further, measured in those, it must go one way than any other. */
        var cleanness = 1.4
        /** Slower than this (rad/s) for this long (s), the hand is between strokes; and this slow, it rests. */
        var pauseRate = 1.5
        var pauseTime = 0.05
        var restRate = 0.5
        /** Where it rests this long is where the next stroke starts from. */
        var restTime = 0.25
        /** Drifting there takes about this long (s). */
        var settling = 0.15
        /** The way back is over once this part of it is left. */
        var backShare = 0.35
        /** Pausing out there this long (s), the hand stays; going back within the memory (s) is still no stroke. */
        var stayTime = 0.3
        var stayMemory = 2.5
        /** A hand not back after this long (s) stays too, however it moves out there. */
        var longestOut = 1.0
        /** For this long after coming back (s) it may overshoot, by this part of the way out. */
        var swingTime = 0.5
        var swingShare = 0.45
        /** No stroke is on its way for longer than this (s). */
        var longest = 0.45
        /** An arm that has been this busy between strokes, turning (rad/s) over this long (s), is doing something else. */
        var busyRate = 3.0
        var busyTime = 3.0
        /** Someone walking or working jostles the arm more than this between strokes (g, averaged over the same time). Then a stroke has to be this many times bigger and faster; tipping even more, as arms swing that way. */
        var jostled = 0.05
        var jostledBy = 1.8
        var jostledTipBy = 2.5
        /** An arm on the move accelerates more than this (g, averaged over this long, s). */
        var carried = 0.8
        var shoveTime = 0.3
        /** Resting this close to where the stroke began (rad), the hand is back. */
        var back = 0.1
        /** Held more upright than this (cosine of its slope), the forearm has no sweep that differs from a roll. */
        var leastLevel = 0.35
    }

    struct Reach: Sendable {
        var far: Double
        var fast: Double
    }

    var tuning = Tuning()
    /** See AirGestureRecognizer. */
    var handSide = 1.0

    private var last: MotionSample?
    /** Turned since the hand last rested: rolled right, tipped up, swept right. */
    private var turned = SIMD3<Double>.zero
    private var restedFor = 0.0
    private var pausedFor = 0.0
    /** How fast the arm turns between strokes (rad/s), averaged. */
    private(set) var busyness = 0.0
    /** The same for its acceleration (g). */
    private(set) var jostling = 0.0
    private var shove = 0.0
    private var strokeBegan: TimeInterval?
    private var spent: Spent?
    /** The stroke the hand stayed out from, and until when it may still go back. */
    private var stayed: (stroke: Spent, until: TimeInterval)?

    /** The stroke that counted last, until the hand is back from it. */
    private struct Spent {
        var axis: Int
        var sign: Double
        var began: TimeInterval
        var far: Double
        var cameBackAt: TimeInterval?
    }

    /** Whether the hand is on its way out or back, when nothing slower can be meant. */
    var isUnderWay: Bool { spent.map { $0.cameBackAt == nil } ?? false }

    mutating func forget() {
        turned = .zero
        strokeBegan = nil
        spent = nil
        stayed = nil
        last = nil
    }

    mutating func process(_ sample: MotionSample) -> AirGesture? {
        defer { last = sample }
        guard let last, sample.time > last.time, sample.time - last.time < AirGestureRecognizer.longestGap else {
            forget()
            return nil
        }
        let dt = sample.time - last.time, speed = simd_length(sample.rotation)
        shove += (simd_length(sample.acceleration) - shove) * min(1, dt / tuning.shoveTime)
        if spent == nil {
            busyness += (speed - busyness) * min(1, dt / tuning.busyTime)
            jostling += (simd_length(sample.acceleration) - jostling) * min(1, dt / tuning.busyTime)
        }
        guard let rate = rates(sample) else {
            forget()
            return nil
        }
        turned += rate * dt
        restedFor = speed < tuning.restRate ? restedFor + dt : 0
        pausedFor = speed < tuning.pauseRate ? pausedFor + dt : 0
        if restedFor >= tuning.restTime {
            turned -= turned * min(1, dt / tuning.settling)
            if spent != nil, simd_length(turned) < tuning.back { spent = nil }
        }
        if pausedFor >= tuning.pauseTime {
            strokeBegan = nil
            // Slow turning before a stroke isn't part of it.
            if spent == nil { turned -= turned * min(1, dt / tuning.settling) }
        } else if strokeBegan == nil {
            strokeBegan = sample.time
        }
        if var spent {
            let out = turned[spent.axis] * spent.sign
            if spent.cameBackAt == nil {
                spent.far = max(spent.far, out)
                if out < spent.far * tuning.backShare { spent.cameBackAt = sample.time }
                if pausedFor >= tuning.stayTime || sample.time - spent.began > tuning.longestOut {
                    stayed = (spent, sample.time + tuning.stayMemory)
                    self.spent = nil
                    turned = .zero
                    return nil
                }
            } else if let back = spent.cameBackAt, sample.time - back > tuning.swingTime {
                self.spent = nil
                turned = .zero
                return nil
            }
            self.spent = spent
        }
        guard let strokeBegan, sample.time - strokeBegan < tuning.longest || spent != nil, busyness < tuning.busyRate, shove < tuning.carried else { return nil }
        return stroke(rate, at: sample.time)
    }

    private mutating func stroke(_ rate: SIMD3<Double>, at time: TimeInterval) -> AirGesture? {
        let reaches = [tuning.roll, tuning.tip, tuning.sweep]
        let shares = (0..<3).map { abs(turned[$0]) / reaches[$0].far }
        guard let axis = shares.indices.max(by: { shares[$0] < shares[$1] }) else { return nil }
        let sign = turned[axis] < 0 ? -1.0 : 1.0
        let bar = jostling < tuning.jostled ? 1 : axis == 1 ? tuning.jostledTipBy : tuning.jostledBy
        var needed = bar
        if let spent {
            // Still out, or coming back from there.
            guard spent.cameBackAt != nil else { return nil }
            if spent.axis == axis, sign != spent.sign { needed += spent.far * tuning.swingShare / reaches[axis].far }
        }
        guard shares[axis] > needed, rate[axis] * sign > reaches[axis].fast * bar,
              shares.indices.allSatisfy({ $0 == axis || shares[$0] * tuning.cleanness < shares[axis] }) else { return nil }
        if let stayed, time < stayed.until, stayed.stroke.axis == axis, stayed.stroke.sign != sign {
            self.stayed = nil
            turned[axis] += stayed.stroke.sign * stayed.stroke.far
            spent = stayed.stroke
            return nil
        }
        stayed = nil
        spent = Spent(axis: axis, sign: sign, began: time, far: abs(turned[axis]))
        switch axis {
        case 1: return sign > 0 ? .up : .down
        default: return sign > 0 ? .right : .left
        }
    }

    /** How fast the forearm rolls to the right, tips up and sweeps to the right (rad/s), as seen from the elbow; nil for one held upright. */
    private func rates(_ sample: MotionSample) -> SIMD3<Double>? {
        let up = -simd_normalize(sample.gravity), turn = sample.rotation
        let level = (up.y * up.y + up.z * up.z).squareRoot()
        guard level > tuning.leastLevel else { return nil }
        return SIMD3(
            handSide * turn.x,
            handSide * (up.y * turn.z - up.z * turn.y) / level,
            -(up.y * turn.y + up.z * turn.z) / level
        )
    }
}
