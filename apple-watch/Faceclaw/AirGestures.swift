import CoreMotion
import Foundation
import WatchKit

/** Feeds the watch's motion sensors to AirGestureRecognizer and hands on what it finds, on the main actor. */
@MainActor
final class AirGestures {
    /** See AirGestureRecognizer. */
    var isInUse = false {
        didSet { if isInUse != oldValue { worker.setInUse(isInUse) } }
    }
    var onGesture: (AirGesture) -> Void = { _ in }
    private(set) var isRunning = false
    private let worker = Worker()
    /** The other hand is at the watch until then (system uptime). */
    private var touchedUntil: TimeInterval = 0

    /** The fastest watchOS gives an app live. */
    private static let sampleInterval: TimeInterval = 0.01
    /** How long after a touch or a crown turn the other hand is still at it. Keep in sync with HAND_YIELDS_MS in app/g2/wear-remote.ts. */
    private static let touchTime: TimeInterval = 1.5
    /** watchOS may hold readings back for a while; a move found this late (s) would only surprise. */
    private static let latest: TimeInterval = 1

    /** Apple asks for no more than one per app. */
    private static let motion = CMMotionManager()

    static var isAvailable: Bool { motion.isDeviceMotionAvailable }

    func start() {
        guard !isRunning, Self.isAvailable else { return }
        isRunning = true
        worker.begin(handSide: Self.handSide, palmUpSide: Self.palmUpSide, isInUse: isInUse)
        worker.ignoreEverything(until: touchedUntil)
        Self.motion.deviceMotionUpdateInterval = Self.sampleInterval
        Self.motion.startDeviceMotionUpdates(to: worker.queue) { [worker, weak self] data, _ in
            guard let data, let gesture = worker.process(MotionSample(data)) else { return }
            let age = ProcessInfo.processInfo.systemUptime - data.timestamp
            Task { @MainActor in
                // The end of a hold always counts, or the microphone would stay on.
                guard let self, self.isRunning, age < Self.latest || gesture == .letGo else { return }
                self.onGesture(gesture)
            }
        }
    }

    func stop() {
        guard isRunning else { return }
        isRunning = false
        Self.motion.stopDeviceMotionUpdates()
    }

    /** The other hand is on the watch: whatever this one does meanwhile isn't a gesture. */
    func watchTouched() {
        touchedUntil = ProcessInfo.processInfo.systemUptime + Self.touchTime
        if isRunning { worker.ignoreEverything(until: touchedUntil) }
    }

    /** Which way the hand is, going by how the watch says it's worn; see AirGestureRecognizer. */
    private static var handSide: Double {
        let device = WKInterfaceDevice.current()
        return (device.wristLocation == .left) == (device.crownOrientation == .right) ? 1 : -1
    }

    private static var palmUpSide: Double {
        WKInterfaceDevice.current().wristLocation == .left ? -1 : 1
    }

    /** Owns the recognizer, on the sensor's queue. */
    private final class Worker: @unchecked Sendable {
        let queue: OperationQueue = {
            let queue = OperationQueue()
            queue.maxConcurrentOperationCount = 1
            queue.qualityOfService = .userInteractive
            return queue
        }()
        private var recognizer = AirGestureRecognizer()

        func begin(handSide: Double, palmUpSide: Double, isInUse: Bool) {
            queue.addOperation { [self] in
                recognizer = AirGestureRecognizer()
                recognizer.handSide = handSide
                recognizer.palmUpSide = palmUpSide
                recognizer.isInUse = isInUse
            }
        }

        func setInUse(_ inUse: Bool) {
            queue.addOperation { [self] in recognizer.isInUse = inUse }
        }

        func ignoreEverything(until time: TimeInterval) {
            queue.addOperation { [self] in recognizer.ignoreEverything(until: time) }
        }

        /** Only from the queue. */
        func process(_ sample: MotionSample) -> AirGesture? { recognizer.process(sample) }
    }
}

private extension MotionSample {
    init(_ data: CMDeviceMotion) {
        self.init(
            time: data.timestamp,
            gravity: SIMD3(data.gravity.x, data.gravity.y, data.gravity.z),
            acceleration: SIMD3(data.userAcceleration.x, data.userAcceleration.y, data.userAcceleration.z),
            rotation: SIMD3(data.rotationRate.x, data.rotationRate.y, data.rotationRate.z)
        )
    }
}
