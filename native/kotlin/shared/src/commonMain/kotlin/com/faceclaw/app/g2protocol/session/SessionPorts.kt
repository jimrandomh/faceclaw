package com.faceclaw.app

import kotlin.concurrent.Volatile
import kotlin.contracts.ExperimentalContracts
import kotlin.contracts.InvocationKind
import kotlin.contracts.contract

/**
 * GATT transport used by [GlassesSessionCore]. Addresses are opaque strings (Android MAC
 * addresses, CoreBluetooth identifiers on iOS); every call blocks the calling thread until the
 * operation completes or [timeoutMs] elapses, exactly like Android's FaceclawBleManager. Inbound
 * traffic reaches the core through its FaceclawBleListener methods, which the implementation
 * must call from whatever thread the platform stack delivers on.
 */
interface SessionLink {
    /** Connect, waiting up to [timeoutMs]; waits on an attempt already started by [beginConnect]. */
    fun connect(address: String, timeoutMs: Int): Boolean

    /**
     * [connect] with the platform's background-reconnect mode (Android's autoConnect) when
     * [autoConnect] is set. The R1 ring needs it; platforms without the distinction ignore it.
     */
    fun connect(address: String, timeoutMs: Int, autoConnect: Boolean): Boolean = connect(address, timeoutMs)

    /**
     * Start connecting without waiting, so the attempt can land while the caller does other
     * work. [background] asks for a low-duty-cycle attempt that stays pending until the
     * device shows up. Returns true while a connection exists or is pending, false when the
     * link can't do this (callers then fall back to a blocking [connect]).
     */
    fun beginConnect(address: String, background: Boolean): Boolean = false

    /**
     * Whether the platform itself keeps a requested connection pending until the device shows
     * up, even while the app is suspended, and wakes the app when it lands (CoreBluetooth). The
     * session then leaves one pending between its own attempts ([requestConnect]): a phone that
     * suspends the app during a backoff would otherwise have nothing left to wake it.
     */
    fun holdsPendingConnects(): Boolean = false

    /**
     * Leave a connection to [address] pending until it lands or [disconnect]. Returns at once,
     * from any thread. Only meaningful where [holdsPendingConnects].
     */
    fun requestConnect(address: String) {}

    /** Whether a connection to [address] is up (not merely pending). */
    fun isConnected(address: String): Boolean = false

    /** Best effort; no completion point (see connectArm). */
    fun requestHighPriority(address: String)

    /**
     * Get the link onto the LE 2M PHY, re-asking in the background until it lands; returns
     * without waiting. A no-op where the OS negotiates the PHY itself (CoreBluetooth).
     */
    fun requestLe2mPhy(address: String) {}

    /** The link's current PHY for diagnostics ("2M", "1M", ...), or null when unknown. */
    fun describePhy(address: String): String? = null

    fun requestMtu(address: String, mtu: Int, timeoutMs: Int): Boolean

    fun negotiatedMtu(address: String): Int

    fun discoverServices(address: String, timeoutMs: Int): Boolean

    fun enableNotifications(address: String, characteristicUuid: String, enable: Boolean, timeoutMs: Int): Boolean

    fun writeFrames(
        address: String,
        characteristicUuid: String,
        frames: List<ByteArray>,
        mode: GattWriteMode,
        timeoutMs: Int,
    ): Boolean

    fun disconnect(address: String)

    /**
     * Whether [disconnect] can leave the physical link up. CoreBluetooth ends only this app's
     * use of a link, and iOS goes on holding the one a bonded accessory uses for ANCS: the arm
     * stays connected to the phone, never advertises, and no other phone can reach it. Only
     * the far end can close such a link, so the session asks it to ([releaseFromPeer]).
     */
    fun keepsLinkAfterDisconnect(): Boolean = false

    /**
     * Have the device hang up, if [disconnect] would leave its link up: write [request], a
     * command its firmware answers by closing the link from its end, and wait up to
     * [timeoutMs] for the link to go. Covers a link this app no longer uses but the OS still
     * holds. True when the link is down, already was, or is one [disconnect] ends by itself.
     * False when the request could not be written or the link outlived the wait; either way
     * the caller still calls [disconnect]. Only meaningful where [keepsLinkAfterDisconnect].
     */
    fun releaseFromPeer(address: String, characteristicUuid: String, request: ByteArray, timeoutMs: Int): Boolean = false

    fun close()

    /** Whether the OS still holds a pairing bond for the address (iOS: always true). */
    fun isBonded(address: String): Boolean

    /** Ask the OS to bond with a connected device, without waiting. A no-op where it pairs on demand only (CoreBluetooth). */
    fun requestBond(address: String) {}

    /** Remove this phone's half of a pairing; false where the platform can't or refused. */
    fun removeBond(address: String): Boolean = false

    /** After discovery: whether the service table has this characteristic. Enabling notifications on one it lacks may throw. */
    fun hasCharacteristic(address: String, characteristicUuid: String): Boolean = true

    /** Read the service table again, past whatever the OS cached for this address. */
    fun refreshServices(address: String, timeoutMs: Int): Boolean = discoverServices(address, timeoutMs)

    /** Bandwidth-benchmark link tuning; 0: current link, 1: HIGH priority, 2: 2M PHY, 3: both. */
    fun prepareBenchmarkLink(address: String, mode: Int)

    /** Traffic counter hook: one display frame fully acknowledged. */
    fun recordDisplayFrameSent()
}

/** Delivers an action on a specific thread (a Looper, a dispatch queue, ...). */
fun interface SessionDispatcher {
    fun post(action: () -> Unit)
}

enum class SessionLogLevel {
    DEBUG,
    INFO,
    WARN,
    ERROR,
}

/**
 * Platform side effects the session core needs. Listener callbacks are marshalled through
 * [postToMain]; everything else is a synchronous query or command on the calling thread.
 */
interface SessionHost {
    fun postToMain(action: () -> Unit)

    /** A dispatcher for the calling thread (its Looper/queue), falling back to the main thread. */
    fun currentThreadDispatcher(): SessionDispatcher

    fun isPhoneLocked(): Boolean

    /** Hold (true) or release (false) the "glasses screen on" wake lock; idempotent. */
    fun setScreenWakeLock(on: Boolean)

    /** Whether the stock Even app appears active (it can hold the BLE link). */
    fun isEvenAppActive(): Boolean

    /** Start the worker thread that runs [body] (the core's run loop) once. */
    fun startWorker(body: () -> Unit)

    /** Interrupt (where supported) and wait up to [timeoutMs] for the worker started by [startWorker]. */
    fun joinWorker(timeoutMs: Long)

    fun log(level: SessionLogLevel, tag: String, message: String, error: Throwable?)

    /**
     * Start the direct-ring worker thread running [body] once. Ring connect/write/health waits
     * run there so they never park the glasses sender. The core joins it through its own latch.
     */
    fun startRingWorker(body: () -> Unit) = startThread("FaceclawRing", false, body)

    /** Interrupt the ring worker's blocking waits where the platform supports it. */
    fun interruptRingWorker() {}

    /**
     * Whether this platform runs the R1 health-data protocol (handshake, pulls, page ACKs).
     * Requires [appendRingFrameJournal] and a consumer for the decoded records; without
     * one, ring notifications only feed the gesture decoder.
     */
    fun supportsRingHealth(): Boolean = false

    /**
     * Durably append one line to the private ring-frame journal (health/ring-frames.jsonl in
     * the app's files directory), syncing before returning. Throws when the line could not be
     * stored; the caller then withholds the page ACK so the ring keeps the data.
     */
    fun appendRingFrameJournal(line: String) {
        throw UnsupportedOperationException("no ring frame journal on this platform")
    }
}

/**
 * Java-monitor replacement: a reentrant state lock plus a separate condition used only at the
 * blocking wait sites. Waiters must hold [lock] exactly once when calling [awaitMs]; notifiers
 * may hold it (they normally do). Ordering is always lock -> signal, and the waiter never holds
 * the signal while acquiring the lock, so the pair cannot deadlock and cannot lose a wake-up:
 * the predicate is checked under [lock], the signal is taken before [lock] is released, and
 * [ProtocolCondition.awaitMs] releases the signal atomically.
 */
internal class SessionMonitor(platform: ProtocolPlatform) {
    val lock: ProtocolLock = platform.createLock()
    private val signal: ProtocolCondition = platform.createCondition()

    fun signalAll() {
        signal.lock()
        try {
            signal.signalAll()
        } finally {
            signal.unlock()
        }
    }

    /** Caller holds [lock] once; returns with it held again. Spurious wake-ups are possible. */
    fun awaitMs(timeoutMs: Long) {
        signal.lock()
        lock.unlock()
        try {
            signal.awaitMs(timeoutMs)
        } finally {
            signal.unlock()
        }
        lock.lock()
    }
}

/** Snapshot-iterated listener list (java.util.concurrent.CopyOnWriteArrayList stand-in). */
internal class CopyOnWriteList<T>(platform: ProtocolPlatform) : Iterable<T> {
    private val lock = platform.createLock()

    @Volatile private var items: List<T> = emptyList()

    fun add(item: T) {
        lock.withLock { items = items + item }
    }

    fun remove(item: T) {
        lock.withLock { items = items - item }
    }

    fun isEmpty(): Boolean = items.isEmpty()

    override fun iterator(): Iterator<T> = items.iterator()
}

/** Runs [action] under the monitor's state lock; the contract lets `val`s be assigned inside, like `synchronized`. */
@OptIn(ExperimentalContracts::class)
internal inline fun <T> SessionMonitor.withLock(action: () -> T): T {
    contract { callsInPlace(action, InvocationKind.EXACTLY_ONCE) }
    lock.lock()
    try {
        return action()
    } finally {
        lock.unlock()
    }
}

/** [ProtocolLock.withLock] with a call-in-place contract. */
@OptIn(ExperimentalContracts::class)
internal inline fun <T> ProtocolLock.locked(action: () -> T): T {
    contract { callsInPlace(action, InvocationKind.EXACTLY_ONCE) }
    lock()
    try {
        return action()
    } finally {
        unlock()
    }
}
