package com.faceclaw.app

import kotlin.test.*

class PacedFrameWriterTest {
    /** Counts waits, and lets each one move the clock instead of taking real time. */
    private class WaitPlatform(private val base: ProtocolPlatform = testPlatform()) : ProtocolPlatform by base {
        var now = 0L
        var waits = 0
        var onWait: () -> Unit = {}

        override fun elapsedRealtimeMs() = now

        override fun createCondition(): ProtocolCondition {
            val real = base.createCondition()
            return object : ProtocolCondition by real {
                override fun awaitMs(timeoutMs: Long) {
                    waits++
                    now += timeoutMs
                    // A callback needs the lock the waiter gives up.
                    real.unlock()
                    try { onWait() } finally { real.lock() }
                }
            }
        }
    }

    /** A buffer of [capacity] frames; [afterQueue] runs once the queue block returned, like a prompt callback. */
    private class Port(var capacity: Int) : PacedWritePort {
        val written = ArrayList<ByteArray>()
        var connected = true
        var visits = 0
        var afterQueue: () -> Unit = {}

        override fun onQueue(block: () -> Unit) { visits++; block(); afterQueue() }
        override fun isConnected() = connected
        override fun canSend() = capacity > 0
        override fun write(frame: ByteArray) { capacity--; written.add(frame) }
    }

    private val frames = List(10) { byteArrayOf(it.toByte()) }

    @Test fun oneQueueVisitWritesEverythingTheBufferTakes() {
        val platform = WaitPlatform()
        val port = Port(10)
        assertTrue(PacedFrameWriter(platform).write(frames, 100, port))
        assertEquals(frames, port.written)
        assertEquals(1, port.visits)
        assertEquals(0, platform.waits)
    }

    @Test fun aReadyCallbackBeforeTheWriterWaitsIsNotLost() {
        val platform = WaitPlatform()
        val writer = PacedFrameWriter(platform)
        val port = Port(3)
        port.afterQueue = { port.capacity = 3; writer.wake() }
        assertTrue(writer.write(frames, 100, port))
        assertEquals(frames, port.written)
        assertEquals(0, platform.waits, "the callback already came, so there is nothing to wait for")
    }

    @Test fun aStaleReadyCallbackDoesNotSpin() {
        val platform = WaitPlatform()
        val writer = PacedFrameWriter(platform)
        writer.wake()
        val port = Port(0)
        platform.onWait = { port.capacity = 10 }
        assertTrue(writer.write(frames, 1_000, port))
        assertEquals(1, platform.waits)
        assertEquals(2, port.visits)
    }

    @Test fun roomWithoutACallbackIsFoundByTheRecheck() {
        val platform = WaitPlatform()
        val port = Port(4)
        platform.onWait = { port.capacity = 4 }
        assertTrue(PacedFrameWriter(platform).write(frames, 1_000, port))
        assertEquals(frames, port.written)
        assertEquals(2 * PacedFrameWriter.RECHECK_MS, platform.now)
    }

    @Test fun aFullBufferTimesOut() {
        val platform = WaitPlatform()
        val port = Port(4)
        assertFalse(PacedFrameWriter(platform).write(frames, 120, port))
        assertEquals(4, port.written.size)
        assertEquals(120L, platform.now)
    }

    @Test fun aDropWhileBlockedFailsWithoutWritingMore() {
        val platform = WaitPlatform()
        val writer = PacedFrameWriter(platform)
        val port = Port(4)
        platform.onWait = { port.connected = false; port.capacity = 10; writer.wake() }
        assertFalse(writer.write(frames, 1_000, port))
        assertEquals(4, port.written.size)
        assertEquals(1, platform.waits)
    }
}
