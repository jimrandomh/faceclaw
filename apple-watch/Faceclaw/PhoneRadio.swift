import CoreBluetooth
import CryptoKit
import Foundation
import os

/**
 A direct Bluetooth link to the phone app for input only, since WatchConnectivity takes 100 ms or
 more each way (212 ms there and back, measured). Every message still goes that way too, and the phone acts on whichever comes first,
 so nothing depends on this link: without it input is only slower. The phone's end is
 App_Resources/iOS/src/FaceclawWatchRadio.m; the frame is described in wear/PROTOCOL.md.

 Anyone can write to the phone's characteristic, so each frame is signed with a key that came over
 WatchConnectivity and carries a counter that only goes up.
 */
final class PhoneRadio: NSObject, @unchecked Sendable {
    // Keep in sync with FaceclawWatchRadio.m.
    static let service = CBUUID(string: "8B1D2C5E-6F0A-4E57-9C39-2F6A7D10FC01")
    static let input = CBUUID(string: "8B1D2C5E-6F0A-4E57-9C39-2F6A7D10FC02")
    static let macLength = 16

    /** What a frame carries, by the message's path; nothing else goes over this link. */
    static func code(for path: String) -> UInt8? {
        switch path {
        case WirePath.input: return 1
        case WirePath.press: return 2
        case WirePath.command: return 3
        default: return nil
        }
    }
    /** Says the link works, so that the phone can ask for a fast one. */
    private static let hello: UInt8 = 0

    private static let scanTime: TimeInterval = 20
    /** The phone app may only just be starting, so the search goes on after a rest. */
    private static let scanRest: TimeInterval = 5
    /** A message without the radio takes no longer than this as a rule; the next mustn't overtake it. */
    private static let overtakeTime: TimeInterval = 0.6
    private static let waitingLimit = 8
    private static let log = Logger(subsystem: "com.faceclaw.watch", category: "PhoneRadio")

    /** Guards everything below; the central's callbacks come on it as well. */
    private let queue = DispatchQueue(label: "com.faceclaw.watch.radio", qos: .userInteractive)
    private var central: CBCentralManager?
    private var phone: CBPeripheral?
    private var characteristic: CBCharacteristic?
    private var key: SymmetricKey?
    private var isWanted = false
    private var scanEnds: DispatchWorkItem?
    private var waiting: [Data] = []
    /** When a message last went only the slower way. */
    private var missedAt = -TimeInterval.infinity

    /** Called on the radio's queue when messages begin or cease to get through this way. */
    var onConnection: (@Sendable (Bool) -> Void)?

    /** `mayAsk`: the app is in front, where watchOS can ask the wearer for Bluetooth. */
    func update(key: Data?, wanted: Bool, mayAsk: Bool) {
        queue.async { [self] in
            self.key = key.map { SymmetricKey(data: $0) }
            isWanted = wanted && key != nil
            guard isWanted else { return close() }
            if central == nil {
                guard CBManager.authorization == .allowedAlways || (mayAsk && CBManager.authorization == .notDetermined) else { return }
                central = CBCentralManager(delegate: self, queue: queue, options: [CBCentralManagerOptionShowPowerAlertKey: false])
            } else {
                look()
            }
        }
    }

    /** Whether a message sent now would get to the phone this way. */
    var isConnected: Bool { queue.sync { phone?.state == .connected && characteristic != nil } }

    func send(path: String, json: String, counter: Int64) {
        guard let code = Self.code(for: path) else { return }
        queue.async { [self] in write(code, json, counter) }
    }

    static func frame(code: UInt8, counter: Int64, json: String, key: SymmetricKey) -> Data {
        var head = Data([code])
        withUnsafeBytes(of: counter.bigEndian) { head.append(contentsOf: $0) }
        let body = Data(json.utf8)
        let mac = HMAC<SHA256>.authenticationCode(for: head + body, using: key)
        return head + Data(mac).prefix(macLength) + body
    }

    private func write(_ code: UInt8, _ json: String, _ counter: Int64) {
        let now = ProcessInfo.processInfo.systemUptime
        guard let phone, let characteristic, let key, phone.state == .connected else {
            missedAt = now
            return look()
        }
        let frame = Self.frame(code: code, counter: counter, json: json, key: key)
        guard now - missedAt > Self.overtakeTime, waiting.count < Self.waitingLimit,
              frame.count <= phone.maximumWriteValueLength(for: .withoutResponse) else {
            missedAt = now
            return
        }
        waiting.append(frame)
        flush(phone, characteristic)
    }

    private func flush(_ phone: CBPeripheral, _ characteristic: CBCharacteristic) {
        while !waiting.isEmpty, phone.canSendWriteWithoutResponse {
            phone.writeValue(waiting.removeFirst(), for: characteristic, type: .withoutResponse)
        }
    }

    private func forget() {
        if characteristic != nil { onConnection?(false) }
        phone = nil
        characteristic = nil
        waiting = []
    }

    private func look() {
        guard isWanted, phone == nil, let central, central.state == .poweredOn, !central.isScanning else { return }
        if let known = central.retrieveConnectedPeripherals(withServices: [Self.service]).first { return join(known, central) }
        central.scanForPeripherals(withServices: [Self.service])
        let ends = DispatchWorkItem { [weak self] in self?.rest() }
        scanEnds = ends
        queue.asyncAfter(deadline: .now() + Self.scanTime, execute: ends)
    }

    private func rest() {
        central?.stopScan()
        let goesOn = DispatchWorkItem { [weak self] in self?.look() }
        scanEnds = goesOn
        queue.asyncAfter(deadline: .now() + Self.scanRest, execute: goesOn)
    }

    private func close() {
        scanEnds?.cancel()
        if central?.state == .poweredOn {
            central?.stopScan()
            if let phone { central?.cancelPeripheralConnection(phone) }
        }
        forget()
    }

    private func join(_ peripheral: CBPeripheral, _ central: CBCentralManager) {
        phone = peripheral
        peripheral.delegate = self
        central.connect(peripheral)
    }
}

extension PhoneRadio: CBCentralManagerDelegate, CBPeripheralDelegate {
    func centralManagerDidUpdateState(_ central: CBCentralManager) {
        guard central.state == .poweredOn else {
            forget()
            return
        }
        look()
    }

    func centralManager(_ central: CBCentralManager, didDiscover peripheral: CBPeripheral, advertisementData: [String: Any], rssi: NSNumber) {
        guard isWanted, phone == nil else { return }
        scanEnds?.cancel()
        central.stopScan()
        join(peripheral, central)
    }

    func centralManager(_ central: CBCentralManager, didConnect peripheral: CBPeripheral) {
        peripheral.discoverServices([Self.service])
    }

    func centralManager(_ central: CBCentralManager, didFailToConnect peripheral: CBPeripheral, error: Error?) { lost(peripheral, error) }

    func centralManager(_ central: CBCentralManager, didDisconnectPeripheral peripheral: CBPeripheral, error: Error?) { lost(peripheral, error) }

    private func lost(_ peripheral: CBPeripheral, _ error: Error?) {
        guard peripheral === phone else { return }
        Self.log.info("lost: \(error?.localizedDescription ?? "closed", privacy: .public)")
        forget()
        look()
    }

    func peripheral(_ peripheral: CBPeripheral, didDiscoverServices error: Error?) {
        guard let service = peripheral.services?.first(where: { $0.uuid == Self.service }) else { return drop(peripheral) }
        peripheral.discoverCharacteristics([Self.input], for: service)
    }

    func peripheral(_ peripheral: CBPeripheral, didDiscoverCharacteristicsFor service: CBService, error: Error?) {
        guard let found = service.characteristics?.first(where: { $0.uuid == Self.input }) else { return drop(peripheral) }
        // Never notified: subscribing is how the phone learns that the watch has gone.
        peripheral.setNotifyValue(true, for: found)
    }

    func peripheral(_ peripheral: CBPeripheral, didUpdateNotificationStateFor characteristic: CBCharacteristic, error: Error?) {
        guard error == nil, characteristic.isNotifying else { return drop(peripheral) }
        self.characteristic = characteristic
        onConnection?(true)
        write(Self.hello, "{}", InputCounter.next())
    }

    func peripheralIsReady(toSendWriteWithoutResponse peripheral: CBPeripheral) {
        if let characteristic { flush(peripheral, characteristic) }
    }

    func peripheral(_ peripheral: CBPeripheral, didModifyServices invalidatedServices: [CBService]) { drop(peripheral) }

    private func drop(_ peripheral: CBPeripheral) { central?.cancelPeripheralConnection(peripheral) }
}

/** Numbers that only go up, across launches as well, by which the phone tells a message's two copies and refuses old ones. */
enum InputCounter {
    nonisolated(unsafe) private static var last: Int64 = 0
    private static let lock = NSLock()

    static func next() -> Int64 {
        lock.lock()
        defer { lock.unlock() }
        last = max(last + 1, Int64(Date().timeIntervalSince1970 * 1000))
        return last
    }
}
