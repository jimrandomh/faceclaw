package com.faceclaw.app

/** OS services used by the protocol state machines; supplied by their owner. */
interface ProtocolPlatform {
    /** Monotonic milliseconds since boot, including time spent asleep. */
    fun elapsedRealtimeMs(): Long

    fun createLock(): ProtocolLock

    fun createDeflater(): ProtocolDeflater

    /** A mutex plus condition variable for blocking waits (see [ProtocolCondition]). */
    fun createCondition(): ProtocolCondition
}

/**
 * Mutex + condition variable. NOT reentrant: iOS backs it with NSCondition, so a thread that
 * already holds the lock must not lock it again (Android's implementation would tolerate it
 * and hide the bug). Hold the lock while calling [awaitMs] and [signalAll].
 */
interface ProtocolCondition {
    fun lock()

    fun unlock()

    /** Waits up to [timeoutMs] (spurious wake-ups possible); the lock is held again on return. */
    fun awaitMs(timeoutMs: Long)

    fun signalAll()
}

inline fun <T> ProtocolCondition.withLock(action: () -> T): T {
    lock()
    try {
        return action()
    } finally {
        unlock()
    }
}

/** Must be reentrant: transport encoding can reset its history under the lock. */
interface ProtocolLock {
    fun lock()

    fun unlock()
}

/** Persistent zlib stream. Each write completes a SYNC_FLUSH, not a new stream. */
interface ProtocolDeflater {
    fun reset()

    fun syncFlush(message: ByteArray): ByteArray

    fun close()
}

internal inline fun <T> ProtocolLock.withLock(action: () -> T): T {
    lock()
    try {
        return action()
    } finally {
        unlock()
    }
}

enum class GattWriteMode {
    WITH_RESPONSE,
    WITHOUT_RESPONSE,
}

/** The ATT MTU of a link nobody has negotiated. */
const val ATT_DEFAULT_MTU = 23

/** What an ATT write spends of the MTU on itself: the opcode and the attribute handle. */
const val ATT_WRITE_HEADER_BYTES = 3

/** The longest value an attribute can hold, whatever the MTU (Bluetooth Core, Vol 3 Part F, 3.2.9). */
const val ATT_MAX_VALUE_BYTES = 512

/**
 * The longest value one ATT write can carry on a link with this MTU. The MTU alone is not the limit: Android 14 and
 * later ask for an MTU of 517 whatever the app requests, a peer that grants it leaves room for 514 bytes, and
 * BluetoothGatt.writeCharacteristic throws on anything past [ATT_MAX_VALUE_BYTES]. (CoreBluetooth's
 * maximumWriteValueLength has both limits in it already.)
 */
fun attWriteCapacity(mtu: Int): Int = minOf(maxOf(mtu, ATT_DEFAULT_MTU) - ATT_WRITE_HEADER_BYTES, ATT_MAX_VALUE_BYTES)

/** Keeps message callbacks independent of java.lang.Runnable. */
fun interface MessageCallback {
    fun run()
}
