package com.faceclaw.app

/** One link's write-without-response side, as [PacedFrameWriter] needs it. */
internal interface PacedWritePort {
    /** Run [block] on the serial queue that also delivers the link's callbacks, and wait for it. */
    fun onQueue(block: () -> Unit)

    /** Called on the queue. */
    fun isConnected(): Boolean

    /** Whether the controller's buffer takes another frame. Called on the queue. */
    fun canSend(): Boolean

    /** Called on the queue, only after [canSend] said yes. */
    fun write(frame: ByteArray)
}

/**
 * Writes frames as fast as the controller's buffer takes them, for a link that reports "ready
 * again" once after refusing a write (CoreBluetooth's peripheralIsReadyToSendWriteWithoutResponse).
 */
internal class PacedFrameWriter(private val platform: ProtocolPlatform) {
    companion object {
        /** The buffer can free up without a callback, so a blocked writer looks again this often. */
        const val RECHECK_MS = 50L
    }

    private val cond = platform.createCondition()
    private var wake = false

    /** The buffer has room again, or the link dropped: let a blocked writer look. */
    fun wake() {
        cond.withLock {
            wake = true
            cond.signalAll()
        }
    }

    /** False if the link drops, or the buffer stays full past [timeoutMs], before every frame is handed over. */
    fun write(frames: List<ByteArray>, timeoutMs: Int, port: PacedWritePort): Boolean {
        val deadline = platform.elapsedRealtimeMs() + timeoutMs
        var next = 0
        while (true) {
            var connected = true
            port.onQueue {
                // Cleared on the callback queue before asking, so the ready callback for a refusal
                // below can only arrive after this. Clearing it after the refusal lost callbacks
                // that landed in between, and the writer slept until the recheck.
                cond.withLock { wake = false }
                while (next < frames.size) {
                    connected = port.isConnected()
                    if (!connected || !port.canSend()) break
                    port.write(frames[next++])
                }
            }
            if (!connected) return false
            if (next == frames.size) return true
            val left = deadline - platform.elapsedRealtimeMs()
            if (left <= 0) return false
            cond.withLock { if (!wake) cond.awaitMs(minOf(left, RECHECK_MS)) }
        }
    }
}
