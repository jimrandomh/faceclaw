import Foundation
import simd

enum AirGesture: String, Sendable {
    case left, right, up, down
    case pinch, doublePinch
    /** A pinch and then the hand lifted, until it comes down again. */
    case hold, letGo
    /** A pinch that only made the hand count again, after a while without use or after the arm had moved away. */
    case ready
}

/** One motion reading, in the watch's own axes: x out of the crown side, y towards 12 o'clock, z out of the screen. */
struct MotionSample: Sendable {
    var time: TimeInterval
    /** Unit-ish vector pointing down. */
    var gravity: SIMD3<Double>
    /** Acceleration without gravity, in g. */
    var acceleration: SIMD3<Double>
    /** Rotation rate, in rad/s. */
    var rotation: SIMD3<Double>
}

/**
 Reads small tilts of the forearm and taps of the fingers, in whatever position the arm rests.

 Quick flicks and sweeps count too, from a hand that doesn't rest as well; see FlickRecognizer.

 Wherever the hand rests is home. Rolling the forearm a little away from there is a move to that
 side, tipping it one up or down, reported on the way out. Coming home never counts, however far it
 swings past, nor does settling in a new place. A move counts once, however long the hand stays there. Lifting
 the hand right after a pinch is a hold, until the hand comes down. An arm that goes somewhere else altogether isn't
 pointing at anything any more: nothing counts until it's back or a pinch says so. The same goes
 for a hand not used for a while.

 The watch sits on the forearm: bending only the hand or the fingers hardly moves it, so directions
 can't come from those.

 No clock or sensor of its own: the owner feeds it samples, which is what makes it testable.
 */
struct AirGestureRecognizer: Sendable {
    struct Tuning: Sendable {
        /** How far the forearm rolls or tips from home for a move (rad), and how far ahead (s) that is foreseen. A flat hand can hardly turn its palm any further down. */
        var rollPalmUp = 0.18
        var rollPalmDown = 0.13
        var tip = 0.14
        var foresight = 0.05
        /** How many times further it must go that way than the other. */
        var cleanness = 1.3
        /** The muscle that lifts the forearm also turns the palm up, and does that first. So a roll that way waits while the arm rises faster than this (rad/s), and an up needs only this cleanness against it. */
        var risingRate = 0.35
        var liftCleanness = 0.7
        /** A hand turning slower than this (rad/s) for this long (s) rests, and a move starts this soon after. */
        var restRate = 0.35
        var restTime = 0.12
        var shakeTime = 0.06
        var moveTime = 0.6
        /** What part of the way out it has to come back before it can go out again, at least this part of a move, and what part of a move from home still is home. */
        var backShare = 0.4
        var leastBack = 0.6
        var homeShare = 0.5
        /** For this long the way home may swing past it, by this part of the way out. */
        var swingTime = 0.6
        var swingShare = 0.5
        /** Resting away from home this long makes that the home; the old one stays known a while. */
        var holdTime = 0.5
        var homeMemory = 3.0
        /** No hold lasts longer than this (s). */
        var longestHold = 60.0
        /** The hand is being lifted when it tips up faster than this (rad/s). */
        var liftRate = 0.3
        /** Further than this from where the hand was in use, the arm has gone somewhere else (rad). Resting near it again for a while undoes that. */
        var awayRoll = 2.4
        var awayTip = 0.9
        var nearby = 0.35
        var nearbyTime = 0.7
        /** An arm on the move accelerates more than this (g, averaged). */
        var carried = 1.0
        /** An arm tipped further than this (rad) stands or hangs, and gravity can't tell its roll. */
        var steepest = 1.1
        /** Averaging times (s): how fast the arm turns, how it accelerates, and how home and the place of use follow a hand that shifts little by little. */
        var rateTime = 0.03
        var shoveTime = 0.3
        var homeTime = 0.2
        var workplaceTime = 1.0

        /** This long after the last gesture (s) the wearer may be doing something else, and a move has to be clearer: further by this factor, from a longer and deeper rest, and sooner after it. */
        var attention = 15.0
        /** Unused for this long (s), the hand needs a pinch or a flick to count again. */
        var sleepsAfter = 120.0
        var clearerBy = 1.4
        var clearerCleanness = 1.5
        var clearerRestTime = 0.2
        var clearerMoveTime = 0.45

        /** A slow roll one way is often the wind-up for a flick the other way: it waits this long (s), or until the hand has turned slower than this (rad/s) for a moment (s), longer than turning round takes. */
        var windUpTime = 0.28
        var windUpRate = 0.6
        var windUpPause = 0.06
        /** Tilts need an arm calmer than this between moves: turning (rad/s) and jostled (g), averaged. */
        var calm = 0.5
        var steady = 0.12
        /** A tilt and a flick the same way this close together (s) are one move. */
        var sameMoveTime = 0.45

        /** The hand must turn slower than this (rad/s) around and during a pinch, and for this long before. In use, a whole fist will do. */
        var pinchStillRate = 0.8
        var pinchStillRateInUse = 2.0
        var stillBeforePinch = 0.4
        var stillBeforePinchInUse = 0.25
        /** A pinch's jolts: change of acceleration between samples, in g, and against the background. */
        var pinchJolt = 0.17
        var pinchJoltInUse = 0.1
        var pinchOverNoise = 9.0
        /** The background is averaged over this long (s). */
        var noiseTime = 0.3
        /** What still belongs to a burst once it has begun, as a share of what begins one. */
        var burstTail = 0.3
        var pinchMaxJolt = 1.2
        /** Fingers meeting are one short burst of jolts; a slower pinch or a fist is a longer one. It's over after some quiet. */
        var burstMaxTime = 0.5
        var burstEnd = 0.07
        /** Two quick pinches can run into one burst longer than one pinch, up to this. */
        var doubleBurstMaxTime = 1.1
        /** The second pinch of two starts this long after the first did (s), and before the first is reported as a single one. */
        var secondPinchFrom = 0.27
        var pinchDecision = 0.5
        /** A hand on its way up this soon after a pinch (s) is making a hold of it, so the pinch waits. */
        var liftTime = 0.75
        /** Dark glasses are only woken by an arm that has been steady: accelerating less than this (g), averaged over this long (s). */
        var steadyAsleep = 0.06
        var steadyTime = 2.0
        /** Quiet needed before a first pinch: fingers at work jolt the wrist again and again. */
        var quietBeforePinch = 1.5
        var quietBeforePinchInUse = 0.4
    }

    /** Readings further apart than this (s) don't belong together: the sensor was off. */
    static let longestGap = 0.1

    var tuning = Tuning()
    /** +1 when the crown side of the watch faces the hand, -1 when it faces the elbow. */
    var handSide = 1.0 {
        didSet { flicks.handSide = handSide }
    }
    /** The way the forearm rolls when the palm turns up: -1 (left) on a left arm, +1 (right) on a right one. */
    var palmUpSide = -1.0
    /** The wearer is looking at lit glasses, so a pinch is likely meant; otherwise fingers at work must not wake them. */
    var isInUse = false {
        didSet { if isInUse != oldValue { beginUse() } }
    }

    private var last: MotionSample?
    private var rate = SIMD2<Double>.zero
    private var turning = SIMD3<Double>.zero
    private var shove = 0.0
    private var unsteadiness = 0.0
    private var restedFor = 0.0
    private var restedAt = -TimeInterval.infinity
    private var home: SIMD2<Double>?
    private var formerHome: (pose: SIMD2<Double>, until: TimeInterval)?
    private var move: Move?
    /** A roll of the palm up waits to see whether the arm is being lifted. */
    private var mayBeLift = false
    var flicks = FlickRecognizer()
    /** A tilt that waits to see whether it winds up for a flick, and the last one that counted. */
    private var mayBeWindUp: (way: AirGesture, since: TimeInterval, stillFor: TimeInterval)?
    private var lastTilt: (way: AirGesture, at: TimeInterval)?
    private var usedAt: TimeInterval?
    private var isAttentive = false
    private var isAsleep = false
    private var noMoveUntil = -TimeInterval.infinity
    /** Where the hand was in use, and whether it still is there. */
    private var workplace: SIMD2<Double>?
    private var isAway = false
    /** The hold going on: where the hand was before it, and until when it can last. */
    private var held: (home: SIMD2<Double>, until: TimeInterval)?
    /** Found together with the gesture before it. */
    private var owed: AirGesture?

    /** A tilt that counted, until the hand rests again. */
    private struct Move {
        var way: AirGesture
        /** How far out the hand went, and how far back since. */
        var far: Double
        var near: Double
        var cameHomeAt: TimeInterval?
        var began: TimeInterval
    }

    private struct Burst {
        var began: TimeInterval
        var last: TimeInterval
        var isPinch: Bool
    }

    private var stillFor = 0.0
    private var noise = 0.02
    private var noPinchUntil = -TimeInterval.infinity
    private var burst: Burst?
    private var lastJoltAt = -TimeInterval.infinity
    /** When the pinch still waiting for a possible second one began. */
    private var firstPinchAt: TimeInterval?

    /** The other hand is on the watch, which moves both. */
    mutating func ignoreEverything(until time: TimeInterval) {
        noMoveUntil = max(noMoveUntil, time)
        noPinchUntil = noMoveUntil
        clearPinch()
    }

    mutating func process(_ sample: MotionSample) -> AirGesture? {
        defer { last = sample }
        guard let last, sample.time > last.time, sample.time - last.time < Self.longestGap else {
            forgetHand()
            clearPinch()
            return endHold()
        }
        if let owed {
            self.owed = nil
            return owed
        }
        let dt = sample.time - last.time
        unsteadiness += (simd_length(sample.acceleration) - unsteadiness) * min(1, dt / tuning.steadyTime)
        if let held { return holds(held, sample) }
        if isInUse {
            if usedAt == nil || sample.time < noMoveUntil { usedAt = sample.time }
            let unusedFor = sample.time - (usedAt ?? sample.time)
            isAttentive = unusedFor < tuning.attention
            isAsleep = unusedFor > tuning.sleepsAfter
            // Finding a move forgets where the hand was.
            let start = home, flick = flicks.process(sample)
            if sample.time < noMoveUntil {
                forgetHand()
                flicks.forget()
            } else if let way = directed(sample, dt: dt, flick: flick) {
                if isAway || isAsleep { beginUse() }
                usedAt = sample.time
                let followsPinch = firstPinchAt != nil
                clearPinch()
                guard followsPinch else { return way }
                if way == .up, let start {
                    held = (start, sample.time + tuning.longestHold)
                    return .hold
                }
                // The pinch was a single one after all.
                owed = way
                return .pinch
            }
        }
        stillFor = simd_length(sample.rotation) < (isAttentive ? tuning.pinchStillRateInUse : tuning.pinchStillRate) ? stillFor + dt : 0
        guard let pinch = pinched(at: sample.time, dt: dt, jolt: simd_length(sample.acceleration - last.acceleration)),
              isInUse || unsteadiness < tuning.steadyAsleep else { return nil }
        // Doesn't count as attention: fingers at work would keep themselves counting.
        guard isInUse, isAway || isAsleep else { return pinch }
        beginUse()
        // Two are seldom an accident, and doing nothing would look broken.
        return pinch == .doublePinch ? pinch : .ready
    }

    // MARK: - Holds

    private mutating func holds(_ held: (home: SIMD2<Double>, until: TimeInterval), _ sample: MotionSample) -> AirGesture? {
        let up = distance(turn(from: held.home, to: pose(sample)), .up)
        return !isInUse || sample.time > held.until || up < tuning.tip * tuning.homeShare ? endHold() : nil
    }

    private mutating func endHold() -> AirGesture? {
        guard held != nil else { return nil }
        held = nil
        forgetHand()
        clearPinch()
        usedAt = nil
        return .letGo
    }

    // MARK: - Tilts

    /** A move by a flick or else by a tilt. */
    private mutating func directed(_ sample: MotionSample, dt: Double, flick: AirGesture?) -> AirGesture? {
        let time = sample.time
        if let flick {
            forgetHand()
            if let lastTilt, lastTilt.way == flick, time - lastTilt.at < tuning.sameMoveTime { return nil }
            return flick
        }
        guard !isAsleep, !flicks.isUnderWay, flicks.busyness < tuning.calm, flicks.jostling < tuning.steady else {
            forgetHand()
            return nil
        }
        var tilt = moved(sample, dt: dt)
        if var waiting = mayBeWindUp {
            waiting.stillFor = simd_length(sample.rotation) < tuning.windUpRate ? waiting.stillFor + dt : 0
            mayBeWindUp = waiting
            if tilt != nil {
                mayBeWindUp = nil
            } else if waiting.stillFor > tuning.windUpPause || time - waiting.since > tuning.windUpTime {
                mayBeWindUp = nil
                tilt = waiting.way
            }
        } else if let way = tilt, way == .left || way == .right {
            mayBeWindUp = (way, time, 0)
            return nil
        }
        if let tilt { lastTilt = (tilt, time) }
        return tilt
    }

    private mutating func beginUse() {
        forgetHand()
        workplace = nil
        isAway = false
        usedAt = nil
        isAttentive = isInUse
        isAsleep = false
    }

    private mutating func forgetHand() {
        restedFor = 0
        restedAt = -.infinity
        home = nil
        formerHome = nil
        move = nil
        mayBeLift = false
        mayBeWindUp = nil
    }

    /** How the forearm is rolled to the right and tipped up, as seen from the elbow. Gravity tells both, so neither drifts. */
    private func pose(_ sample: MotionSample) -> SIMD2<Double> {
        let up = -simd_normalize(sample.gravity)
        return SIMD2(handSide * atan2(up.y, up.z), asin(max(-1, min(1, handSide * up.x))))
    }

    private func turn(from start: SIMD2<Double>, to end: SIMD2<Double>) -> SIMD2<Double> {
        SIMD2((end.x - start.x).remainder(dividingBy: 2 * .pi), end.y - start.y)
    }

    private mutating func moved(_ sample: MotionSample, dt: Double) -> AirGesture? {
        let time = sample.time, now = pose(sample)
        if let last { rate += (turn(from: pose(last), to: now) / dt - rate) * min(1, dt / tuning.rateTime) }
        shove += (simd_length(sample.acceleration) - shove) * min(1, dt / tuning.shoveTime)
        // Averaged, since fingers and pulse shake a hand that goes nowhere.
        turning += (sample.rotation - turning) * min(1, dt / tuning.shakeTime)
        restedFor = simd_length(turning) < tuning.restRate ? restedFor + dt : 0
        let rests = restedFor >= (isAttentive ? tuning.restTime : tuning.clearerRestTime)
        if rests { restedAt = time }

        noteWhereabouts(now, dt: dt, rests: rests)
        guard !isAway, abs(now.y) < tuning.steepest else {
            home = nil
            move = nil
            return nil
        }
        guard let home else {
            if rests { self.home = now }
            return nil
        }
        let off = turn(from: home, to: now), soon = off + rate * tuning.foresight
        if let move { return goesOn(move, off: off, soon: soon, now: now, time: time, rests: rests) }
        if rests { self.home = home + off * min(1, dt / tuning.homeTime) }
        let waited = mayBeLift
        mayBeLift = false
        guard time - restedAt < (isAttentive ? tuning.moveTime : tuning.clearerMoveTime), shove < tuning.carried, let way = way(of: soon) else { return nil }
        if way == palmUp, isLifting(soon) {
            mayBeLift = true
            return nil
        }
        // The roll may be over by the time the wait is.
        guard speed(way) > 0 || (waited && way == palmUp) else { return nil }
        return start(way, off: off, home: home, time: time)
    }

    /** Decides whether the arm left the place where it was in use. */
    private mutating func noteWhereabouts(_ now: SIMD2<Double>, dt: Double, rests: Bool) {
        guard let workplace else {
            if rests { self.workplace = now }
            return
        }
        let off = turn(from: workplace, to: now)
        if abs(off.x) > tuning.awayRoll || abs(off.y) > tuning.awayTip {
            isAway = true
        } else if isAway {
            isAway = !(restedFor >= tuning.nearbyTime && abs(off.x) < tuning.nearby && abs(off.y) < tuning.nearby)
        } else if rests, move == nil {
            self.workplace = workplace + off * min(1, dt / tuning.workplaceTime)
        }
    }

    private mutating func start(_ way: AirGesture, off: SIMD2<Double>, home: SIMD2<Double>, time: TimeInterval) -> AirGesture? {
        if let former = formerHome, time < former.until, let original = way.opposite, distance(turn(from: former.pose, to: home), original) > threshold(way) * tuning.homeShare {
            // Only going back to where it was before it stayed out.
            self.home = former.pose
            formerHome = nil
            let far = distance(turn(from: former.pose, to: home), original)
            move = Move(way: original, far: far, near: far, began: time)
            return nil
        }
        formerHome = nil
        move = Move(way: way, far: distance(off, way), near: .infinity, began: time)
        return way
    }

    private mutating func goesOn(_ current: Move, off: SIMD2<Double>, soon: SIMD2<Double>, now: SIMD2<Double>, time: TimeInterval, rests: Bool) -> AirGesture? {
        var current = current
        let out = distance(off, current.way), least = threshold(current.way)
        if current.near == .infinity || (!cameBack(current) && out > current.far) {
            current.far = max(current.far, out)
            current.near = current.far
        }
        current.near = min(current.near, out)
        if current.cameHomeAt == nil, out < least * tuning.homeShare { current.cameHomeAt = time }
        move = current

        // Hands come back to about where they were, not exactly.
        if rests, cameBack(current) || out < least * tuning.homeShare {
            move = nil
            home = now
            return nil
        }
        if restedFor >= tuning.holdTime, let old = home {
            formerHome = (old, time + tuning.homeMemory)
            home = now
            move = nil
            return nil
        }
        guard shove < tuning.carried * 2, let next = way(of: soon) else {
            // Out again the same way, before it got all the way home.
            if cameBack(current), speed(current.way) > 0, distance(soon, current.way) - max(0, current.near) > least { return again(current.way, out: out, time: time) }
            return nil
        }
        if next == current.way {
            guard cameBack(current), speed(next) > 0, distance(soon, next) - max(0, current.near) > least else { return nil }
            return again(next, out: out, time: time)
        }
        guard let cameHomeAt = current.cameHomeAt, speed(next) > 0, next != palmUp || !isLifting(soon) else { return nil }
        let across = distance(off, next)
        if next == current.way.opposite, time - cameHomeAt < tuning.swingTime, across < threshold(next) + current.far * tuning.swingShare { return nil }
        return again(next, out: across, time: time)
    }

    private mutating func again(_ way: AirGesture, out: Double, time: TimeInterval) -> AirGesture {
        move = Move(way: way, far: out, near: .infinity, began: time)
        return way
    }

    private func cameBack(_ move: Move) -> Bool {
        move.far - move.near > max(threshold(move.way) * tuning.leastBack, move.far * tuning.backShare)
    }

    private func threshold(_ way: AirGesture) -> Double {
        let far = switch way {
        case .left, .right: way == palmUp ? tuning.rollPalmUp : tuning.rollPalmDown
        default: tuning.tip
        }
        return far * (isAttentive ? 1 : tuning.clearerBy)
    }

    private func distance(_ turn: SIMD2<Double>, _ way: AirGesture) -> Double {
        switch way {
        case .right: return turn.x
        case .left: return -turn.x
        case .up: return turn.y
        case .down: return -turn.y
        case .pinch, .doublePinch, .hold, .letGo, .ready: return 0
        }
    }

    private var palmUp: AirGesture { palmUpSide > 0 ? .right : .left }

    private func speed(_ way: AirGesture) -> Double { distance(rate, way) }

    private func way(of turn: SIMD2<Double>) -> AirGesture? {
        let sideways = abs(turn.x) / threshold(turn.x > 0 ? .right : .left), upright = abs(turn.y) / threshold(.up)
        let cleanness = isAttentive ? tuning.cleanness : tuning.clearerCleanness
        if sideways > 1, sideways > upright * cleanness { return turn.x > 0 ? .right : .left }
        let isLift = turn.y > 0 && turn.x * palmUpSide > 0
        if upright > 1, upright > sideways * (isLift ? min(cleanness, tuning.liftCleanness) : cleanness) { return turn.y > 0 ? .up : .down }
        return nil
    }

    private func isLifting(_ turn: SIMD2<Double>) -> Bool {
        turn.y > 0 && rate.y > tuning.risingRate
    }

    // MARK: - Pinches

    private mutating func pinched(at time: TimeInterval, dt: Double, jolt: Double) -> AirGesture? {
        if time < noPinchUntil {
            burst = nil
            lastJoltAt = time
            return nil
        }
        let begins = max(isAttentive ? tuning.pinchJoltInUse : tuning.pinchJolt, noise * tuning.pinchOverNoise)
        if jolt > (burst == nil ? begins : begins * tuning.burstTail) {
            if burst == nil {
                let isSecond = firstPinchAt.map { time - $0 >= tuning.secondPinchFrom } ?? false
                let isFirst = firstPinchAt == nil && time - lastJoltAt >= (isAttentive ? tuning.quietBeforePinchInUse : tuning.quietBeforePinch)
                burst = Burst(began: time, last: time, isPinch: (isFirst || isSecond) && stillFor >= (isAttentive ? tuning.stillBeforePinchInUse : tuning.stillBeforePinch))
            }
            burst?.last = time
            if jolt > tuning.pinchMaxJolt { burst?.isPinch = false }
            lastJoltAt = time
        } else if burst == nil {
            // The background level, learnt between jolts so that a pinch doesn't raise its own bar.
            noise += (jolt - noise) * min(1, dt / tuning.noiseTime)
        }
        if stillFor == 0 { burst?.isPinch = false }

        if let done = burst, time - done.last >= tuning.burstEnd {
            burst = nil
            let length = done.last - done.began
            let isTwo = firstPinchAt == nil && length > tuning.burstMaxTime
            guard done.isPinch, length <= (isTwo ? tuning.doubleBurstMaxTime : tuning.burstMaxTime) else {
                // Other finger work, which makes the pinch before it part of the same.
                firstPinchAt = nil
                return nil
            }
            if isTwo || firstPinchAt != nil {
                firstPinchAt = nil
                return .doublePinch
            }
            firstPinchAt = done.began
        }
        guard let first = firstPinchAt, burst == nil, time - first >= tuning.pinchDecision else { return nil }
        // A hand already on its way up is making a hold of it.
        if isInUse, home != nil, speed(.up) > tuning.liftRate, time - first < tuning.liftTime { return nil }
        firstPinchAt = nil
        return .pinch
    }

    private mutating func clearPinch() {
        burst = nil
        firstPinchAt = nil
    }
}

private extension AirGesture {
    var opposite: AirGesture? {
        switch self {
        case .left: return .right
        case .right: return .left
        case .up: return .down
        case .down: return .up
        case .pinch, .doublePinch, .hold, .letGo, .ready: return nil
        }
    }
}
