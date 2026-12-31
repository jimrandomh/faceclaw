import CommonCrypto
import CoreBluetooth
import CryptoKit
import Foundation
import os

/**
 A direct Bluetooth link to the phone app for input only, since WatchConnectivity takes 100 ms or
 more each way (212 ms there and back, measured). Every message still goes that way too, and the phone acts on whichever comes first,
 so nothing depends on this link: without it input is only slower. The phone's end is
 App_Resources/iOS/src/FaceclawWatchRadio.m; the frame is described in wear/PROTOCOL.md.

 The key comes over WatchConnectivity. What to look for is made from it, and anyone could repeat
 that, so frames are encrypted as well as signed. They carry a counter that only goes up.
 */
final class PhoneRadio: NSObject, @unchecked Sendable {
    /** The link's key never does two jobs itself: each has one made from it. Keep in sync with FaceclawWatchRadio.m. */
    struct Keys: Equatable {
        let encrypting: SymmetricKey
        let signing: SymmetricKey
        let service: CBUUID
        let input: CBUUID

        init(_ key: Data) {
            func derive(_ purpose: String) -> Data {
                Data(HMAC<SHA256>.authenticationCode(for: Data(purpose.utf8), using: SymmetricKey(data: key)))
            }
            encrypting = SymmetricKey(data: derive("encrypt"))
            signing = SymmetricKey(data: derive("sign"))
            service = CBUUID(data: derive("service").prefix(16))
            input = CBUUID(data: derive("input").prefix(16))
        }
    }

    private static let ivLength = kCCBlockSizeAES128
    private static let macLength = 16
    /** Shorter payloads are filled up to this, so that a frame's length doesn't say which gesture it is. */
    private static let paddedLength = 128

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
    private var keys: Keys?
    private var isWanted = false
    private var scanEnds: DispatchWorkItem?
    private var waiting: [Data] = []
    /** When a message last went only the slower way. */
    private var missedAt = -TimeInterval.infinity

    /** `mayAsk`: the app is in front, where watchOS can ask the wearer for Bluetooth. */
    func update(key: Data?, wanted: Bool, mayAsk: Bool) {
        queue.async { [self] in
            let keys = key.map(Keys.init)
            // Another launch of the phone app, which is found by another name.
            if keys != self.keys { close() }
            self.keys = keys
            isWanted = wanted && keys != nil
            guard isWanted else { return close() }
            if central == nil {
                guard CBManager.authorization == .allowedAlways || (mayAsk && CBManager.authorization == .notDetermined) else { return }
                central = CBCentralManager(delegate: self, queue: queue, options: [CBCentralManagerOptionShowPowerAlertKey: false])
            } else {
                look()
            }
        }
    }

    /** Send a message that also goes by WatchConnectivity. */
    func send(path: String, json: String, counter: Int64) {
        guard let code = Self.code(for: path) else { return }
        queue.async { [self] in
            if !write(code, json, counter) { missedAt = ProcessInfo.processInfo.systemUptime }
        }
    }

    /** Send a message that can't go by WatchConnectivity now; false when it can't go this way either. */
    func sendAlone(path: String, json: String, counter: Int64) -> Bool {
        guard let code = Self.code(for: path) else { return false }
        return queue.sync { write(code, json, counter) }
    }

    static func frame(code: UInt8, counter: Int64, json: String, keys: Keys) -> Data? {
        var plain = Data([code])
        withUnsafeBytes(of: counter.bigEndian) { plain.append(contentsOf: $0) }
        let body = Data(json.utf8)
        plain += body + Data(repeating: UInt8(ascii: " "), count: max(0, paddedLength - body.count))
        let iv = Data((0..<ivLength).map { _ in UInt8.random(in: .min ... .max) })
        guard let sealed = encrypt(plain, keys.encrypting, iv) else { return nil }
        let mac = HMAC<SHA256>.authenticationCode(for: iv + sealed, using: keys.signing)
        return iv + Data(mac).prefix(macLength) + sealed
    }

    /** AES-256 in counter mode, as the phone's end is Objective-C, which CryptoKit's ciphers aren't there for. */
    private static func encrypt(_ plain: Data, _ key: SymmetricKey, _ iv: Data) -> Data? {
        var cryptor: CCCryptorRef?
        let created = key.withUnsafeBytes { key in
            iv.withUnsafeBytes { iv in
                CCCryptorCreateWithMode(CCOperation(kCCEncrypt), CCMode(kCCModeCTR), CCAlgorithm(kCCAlgorithmAES), CCPadding(ccNoPadding),
                                        iv.baseAddress, key.baseAddress, key.count, nil, 0, 0, 0, &cryptor)
            }
        }
        guard created == kCCSuccess, let cryptor else { return nil }
        defer { CCCryptorRelease(cryptor) }
        var sealed = [UInt8](repeating: 0, count: plain.count), moved = 0
        let done = plain.withUnsafeBytes { CCCryptorUpdate(cryptor, $0.baseAddress, plain.count, &sealed, sealed.count, &moved) }
        return done == kCCSuccess && moved == plain.count ? Data(sealed) : nil
    }

    private func write(_ code: UInt8, _ json: String, _ counter: Int64) -> Bool {
        guard let phone, let characteristic, let keys, phone.state == .connected else {
            look()
            return false
        }
        guard ProcessInfo.processInfo.systemUptime - missedAt > Self.overtakeTime, waiting.count < Self.waitingLimit,
              let frame = Self.frame(code: code, counter: counter, json: json, keys: keys),
              frame.count <= phone.maximumWriteValueLength(for: .withoutResponse) else { return false }
        waiting.append(frame)
        flush(phone, characteristic)
        return true
    }

    private func flush(_ phone: CBPeripheral, _ characteristic: CBCharacteristic) {
        while !waiting.isEmpty, phone.canSendWriteWithoutResponse {
            phone.writeValue(waiting.removeFirst(), for: characteristic, type: .withoutResponse)
        }
    }

    private func forget() {
        phone = nil
        characteristic = nil
        waiting = []
    }

    private func look() {
        guard isWanted, let keys, phone == nil, let central, central.state == .poweredOn, !central.isScanning else { return }
        if let known = central.retrieveConnectedPeripherals(withServices: [keys.service]).first { return join(known, central) }
        central.scanForPeripherals(withServices: [keys.service])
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
        guard let keys else { return drop(peripheral) }
        peripheral.discoverServices([keys.service])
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
        guard let keys, let service = peripheral.services?.first(where: { $0.uuid == keys.service }) else { return drop(peripheral) }
        peripheral.discoverCharacteristics([keys.input], for: service)
    }

    func peripheral(_ peripheral: CBPeripheral, didDiscoverCharacteristicsFor service: CBService, error: Error?) {
        guard let found = service.characteristics?.first(where: { $0.uuid == keys?.input }) else { return drop(peripheral) }
        // Never notified: subscribing is how the phone learns that the watch has gone.
        peripheral.setNotifyValue(true, for: found)
    }

    func peripheral(_ peripheral: CBPeripheral, didUpdateNotificationStateFor characteristic: CBCharacteristic, error: Error?) {
        guard error == nil, characteristic.isNotifying else { return drop(peripheral) }
        self.characteristic = characteristic
        _ = write(Self.hello, "{}", InputCounter.next())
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
