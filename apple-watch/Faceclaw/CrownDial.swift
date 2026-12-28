import Foundation

/**
 Turns crown rotation into steps the glasses can follow: one step per detent, and never
 faster than the eye. Rotation beyond that is dropped rather than queued, so the selection
 stops when the finger does.

 No clock of its own: the owner passes the time, which is what makes it testable.
 */
struct CrownDial {
    /** Shortest time between two steps. */
    static let minStepGap: TimeInterval = 0.09
    /** After this long without turning, a half-finished detent is forgotten. */
    static let restTime: TimeInterval = 0.4
    /**
     How many detents the crown's value spans each way before it wraps, so it only has to
     exceed any single turn. Keep it small: watchOS uses memory for every detent in the
     range, and with a million each way the first turn took 315 MB and got the app killed.
     */
    static let detentsEachWay = 50.0
    /** The value reports a detent as a sum of small fractions, which can land just short of one. */
    private static let wholeDetent = 0.999

    private var partial = 0.0
    private var lastTurnAt = -TimeInterval.infinity
    private var lastStepAt = -TimeInterval.infinity

    /** Detents between two crown values, the short way round when the value wrapped. */
    static func detents(from old: Double, to new: Double, detent: Double) -> Double {
        (new - old).remainder(dividingBy: 2 * detentsEachWay * detent) / detent
    }

    /** `detents` turned since the last call, signed. Returns -1, 0 or 1. */
    mutating func turned(by detents: Double, at time: TimeInterval) -> Int {
        // Turning back, or starting afresh, owes nothing to the turn before it.
        if time - lastTurnAt > Self.restTime || partial * detents < 0 { partial = 0 }
        lastTurnAt = time
        partial += detents
        guard abs(partial) >= Self.wholeDetent else { return 0 }
        guard time - lastStepAt >= Self.minStepGap else {
            partial = partial > 0 ? Self.wholeDetent : -Self.wholeDetent
            return 0
        }
        let step = partial > 0 ? 1 : -1
        partial = (partial - Double(step)).truncatingRemainder(dividingBy: 1)
        lastStepAt = time
        return step
    }
}
