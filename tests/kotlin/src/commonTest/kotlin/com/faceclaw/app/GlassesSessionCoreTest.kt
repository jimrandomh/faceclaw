package com.faceclaw.app

import kotlin.concurrent.Volatile
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

private const val RIGHT = "AA:00:00:00:00:01"
private const val LEFT = "AA:00:00:00:00:02"
private const val STOCK_VERSION = "2.3.0.24"

/** The test platform with a clock the tests can jump forward (the real waits keep real time). */
private class ClockPlatform(private val base: ProtocolPlatform) : ProtocolPlatform by base {
    @Volatile var offsetMs = 0L

    override fun elapsedRealtimeMs(): Long = base.elapsedRealtimeMs() + offsetMs
}

private fun waitUntil(timeoutMs: Long, condition: () -> Boolean): Boolean {
    val platform = testPlatform()
    val deadline = platform.elapsedRealtimeMs() + timeoutMs
    while (platform.elapsedRealtimeMs() < deadline) {
        if (condition()) return true
        sleepMs(10)
    }
    return condition()
}

private fun ByteArray.containsSequence(needle: ByteArray): Boolean {
    if (needle.isEmpty() || size < needle.size) return false
    outer@ for (start in 0..size - needle.size) {
        for (i in needle.indices) if (this[start + i] != needle[i]) continue@outer
        return true
    }
    return false
}

/** One logical write as the fake link saw it: the frames, the decoded pb, and the in-flight message (if any). */
private class Write(
    val address: String,
    val sid: Int,
    val frames: List<ByteArray>,
    val pb: ByteArray,
    val kind: String?,
    val label: String?,
    val magic: Int,
    val message: ByteArray?,
)

/**
 * A GATT link that records every write and, unless a kind is muted, answers it the way the
 * firmware would: EvenHub/settings/auth requests get a matching ack frame, CFW stream
 * messages get one ACK per lens.
 */
private class FakeLink(private val platform: ProtocolPlatform) : SessionLink {
    lateinit var core: GlassesSessionCore
    private val lock = platform.createLock()
    private val writesList = ArrayList<Write>()
    val muted = HashSet<String>()
    val connected = HashSet<String>()
    val disconnected = ArrayList<String>()
    @Volatile var closed = false
    /** An address whose connection attempts fail, like an arm that isn't advertising. */
    @Volatile var unreachable: String? = null
    /**
     * The firmware-extension string settings READ acks report alongside [STOCK_VERSION] on both
     * arms ("" is stock firmware, which omits the field), or null for an ack without firmware info.
     */
    @Volatile var firmwareExtension: String? = null
    /** Silent mode as a settings read gives it. */
    @Volatile var silent: Int? = null
    /** The GlassesCaseInfo body case-info queries are answered with; null answers without one. */
    @Volatile var caseInfo: ByteArray? = null
    /** Settings READ acks report the glasses charging in their case (80%). */
    @Volatile var headsetCharging = false
    @Volatile var connects = 0
    var seq = 0
    /** Behave like CoreBluetooth: [disconnect] alone leaves the physical link up. */
    @Volatile var keepsLink = false
    /** Each [releaseFromPeer] call: the address, plus what the link had seen by then. */
    val releases = ArrayList<Release>()
    /** While set, every write waits on it before going out; [held] counts the ones waiting or let through. */
    @Volatile var hold: Latch? = null
    @Volatile var held = 0

    class Release(val address: String, val characteristicUuid: String, val request: ByteArray, val cleanupsWritten: Int, val disconnects: Int)

    override fun keepsLinkAfterDisconnect(): Boolean = keepsLink

    override fun releaseFromPeer(address: String, characteristicUuid: String, request: ByteArray, timeoutMs: Int): Boolean {
        lock.withLock {
            releases.add(Release(address, characteristicUuid, request.copyOf(), writesList.count { it.kind == "cfw-cleanup" }, disconnected.size))
            connected.remove(address)
        }
        return true
    }

    val writes: List<Write>
        get() = lock.withLock { writesList.toList() }

    /** Decoded CFW image messages (the drive loop's debug-flags control rides the same stream and is excluded). */
    fun cfwMessages(): List<ByteArray> = writes.filter { it.sid == CfwTransport.SID && it.kind == "image" }.mapNotNull { it.message }

    override fun connect(address: String, timeoutMs: Int): Boolean {
        connects++
        if (address == unreachable) return false
        lock.withLock { connected.add(address) }
        return true
    }

    override fun isConnected(address: String): Boolean = lock.withLock { address in connected }

    override fun requestHighPriority(address: String) {}

    override fun requestMtu(address: String, mtu: Int, timeoutMs: Int): Boolean = true

    override fun negotiatedMtu(address: String): Int = 247

    override fun discoverServices(address: String, timeoutMs: Int): Boolean = true

    override fun enableNotifications(address: String, characteristicUuid: String, enable: Boolean, timeoutMs: Int): Boolean = true

    override fun writeFrames(address: String, characteristicUuid: String, frames: List<ByteArray>, mode: GattWriteMode, timeoutMs: Int): Boolean {
        hold?.let {
            held++
            it.await(10_000)
        }
        val sid = frames[0][6].toInt() and 255
        val magic = if (sid == CfwTransport.SID) frames[0][2].toInt() and 255 else BleProtocol.parseFrame(frames[0]).msgSeq
        // The in-flight entry gives the label/kind and the decoded CFW message.
        val inFlight = core.monitor.withLock { core.inFlightMessages.firstOrNull { it.sid == sid && it.magic == magic && magic != 0 } }
        val pb = if (sid == CfwTransport.SID) ByteArray(0) else {
            val joined = frames.flatMap { frame -> frame.slice(8 until 8 + (frame[3].toInt() and 255)) }.toByteArray()
            joined.copyOf(maxOf(0, joined.size - 2))
        }
        val write = Write(address, sid, frames, pb, inFlight?.kind, inFlight?.label, magic, inFlight?.message?.copyOf())
        lock.withLock { writesList.add(write) }
        if (inFlight != null && inFlight.kind !in muted) {
            if (sid == CfwTransport.SID) {
                for (lens in 1..2) core.onNotification(address, BleProtocol.NOTIFY_CHAR_UUID, cfwAck(magic, lens, inFlight.message.size, inFlight.cfwChecksum))
            } else {
                core.onNotification(address, BleProtocol.NOTIFY_CHAR_UUID, ackFrame(sid, magic, inFlight.kind))
            }
        }
        return true
    }

    private fun ackFrame(sid: Int, magic: Int, kind: String?): ByteArray {
        val extension = firmwareExtension
        val body = if (sid == BleProtocol.SID_SECURITY_AUTH)
            BleProtocol.encodeVarintField(1, 4) + BleProtocol.encodeVarintField(2, magic) + byteArrayOf(0x1a, 0x00)
        else if (kind == "battery" && (extension != null || headsetCharging || silent != null))
            BleProtocol.encodeVarintField(1, 1) + BleProtocol.encodeVarintField(2, magic) +
                BleProtocol.encodeBytesField(4,
                    (if (extension == null) ByteArray(0) else
                        BleProtocol.encodeBytesField(5, STOCK_VERSION.encodeToByteArray()) +
                            BleProtocol.encodeBytesField(6, STOCK_VERSION.encodeToByteArray())) +
                        (if (headsetCharging) BleProtocol.encodeVarintField(12, 80) + BleProtocol.encodeVarintField(13, 1) else ByteArray(0)) +
                        (silent?.let { BleProtocol.encodeVarintField(12, 80) + BleProtocol.encodeVarintField(14, it) } ?: ByteArray(0))) +
                (if (extension.isNullOrEmpty()) ByteArray(0) else BleProtocol.encodeBytesField(100, extension.encodeToByteArray()))
        else if (kind == "case-info")
            casePackage(magic, caseInfo)
        else
            BleProtocol.encodeVarintField(1, 1) + BleProtocol.encodeVarintField(2, magic)
        return BleProtocol.framePb(body, sid, 0x00, seq++)[0]
    }

    override fun disconnect(address: String) {
        lock.withLock {
            disconnected.add(address)
            connected.remove(address)
        }
    }

    override fun close() {
        closed = true
    }

    override fun isBonded(address: String): Boolean = true

    override fun prepareBenchmarkLink(address: String, mode: Int) {}

    override fun recordDisplayFrameSent() {}
}

private fun hex(value: String): ByteArray = value.chunked(2).map { it.toInt(16).toByte() }.toByteArray()

/** GlassesCaseDataPackage{commandId=CASE_INFO, magicRandom, caseInfo}; caseInfo omitted when null. */
private fun casePackage(magic: Int, caseInfo: ByteArray?): ByteArray =
    BleProtocol.encodeVarintField(1, BleProtocol.GLASSES_CASE_CMD_CASE_INFO) + BleProtocol.encodeVarintField(2, magic) +
        (if (caseInfo == null) ByteArray(0) else BleProtocol.encodeBytesField(3, caseInfo))

/** GlassesCaseInfo with proto3 zero-omission: soc=1, chargeStatus=2, lidStatus=3, inCaseStatus=4, errorCode=5. */
private fun caseInfoBody(soc: Int, charge: Int = 0, lid: Int = 0, inCase: Int = 0, error: Int = 0): ByteArray =
    listOf(soc, charge, lid, inCase, error).withIndex()
        .filter { it.value != 0 }
        .fold(ByteArray(0)) { acc, field -> acc + BleProtocol.encodeVarintField(field.index + 1, field.value) }

private fun cfwAck(streamId: Int, lens: Int, size: Int, checksum: Int): ByteArray {
    val packet = ByteArray(19)
    packet[0] = 0xaa.toByte()
    packet[1] = 0x12
    packet[3] = 11
    packet[4] = 1
    packet[5] = 1
    packet[6] = CfwTransport.SID.toByte()
    packet[8] = 1
    packet[9] = streamId.toByte()
    packet[12] = lens.toByte()
    packet[13] = size.toByte()
    packet[14] = (size ushr 8).toByte()
    packet[15] = checksum.toByte()
    packet[16] = (checksum ushr 8).toByte()
    val crc = CfwTransport.crc(packet.copyOfRange(8, 17))
    packet[17] = crc.toByte()
    packet[18] = (crc ushr 8).toByte()
    return packet
}

private class FakeHost(private val platform: ProtocolPlatform) : SessionHost {
    private val lock = platform.createLock()
    private val lines = ArrayList<String>()
    private var done: Latch? = null
    var wakeLock = false

    fun logs(): List<String> = lock.withLock { lines.toList() }

    fun hasLog(fragment: String): Boolean = logs().any { it.contains(fragment) }

    override fun postToMain(action: () -> Unit) = action()

    override fun currentThreadDispatcher(): SessionDispatcher = SessionDispatcher { it() }

    override fun isPhoneLocked(): Boolean = false

    override fun setScreenWakeLock(on: Boolean) {
        wakeLock = on
    }

    override fun isEvenAppActive(): Boolean = false

    override fun startWorker(body: () -> Unit) {
        val latch = Latch(1, platform)
        done = latch
        startThread("test-session", true) {
            try {
                body()
            } finally {
                latch.countDown()
            }
        }
    }

    override fun joinWorker(timeoutMs: Long) {
        done?.await(timeoutMs)
    }

    override fun log(level: SessionLogLevel, tag: String, message: String, error: Throwable?) {
        lock.withLock { lines.add("$level $tag: $message") }
    }
}

private class FakeListener : FaceclawBleCommunicatorListener {
    val phases = ArrayList<String>()
    @Volatile var lastStatus = ""
    val events = ArrayList<String>()
    val finished = ArrayList<String>()
    val batteries = ArrayList<String>()
    val firmware = ArrayList<String>()

    override fun onStateChange(phase: String?, status: String?) {
        phases.add(phase ?: "")
        lastStatus = status ?: ""
    }

    override fun onRingEvent(kind: String?, containerName: String?, eventType: Int, eventSource: Int, systemExitReasonCode: Int, frameId: Int, ringTick: Long, ringType: Int, ringAux: Int, ringSpeed: Int) {
        events.add("$kind:$eventType")
    }

    override fun onBatteryState(headsetBattery: Int, headsetCharging: Int, ringBattery: Int, ringCharging: Int) {
        batteries.add("$headsetBattery/$headsetCharging/$ringBattery/$ringCharging")
    }

    val cases = ArrayList<String>()

    override fun onCaseState(caseBattery: Int, caseCharging: Int, caseDocked: Boolean) {
        cases.add("$caseBattery/$caseCharging/" + (if (caseDocked) "docked" else "out"))
    }

    override fun onSilentMode(silent: Boolean) {}

    override fun onWearState(wearing: Boolean) {}

    override fun onPhoneLockState(locked: Boolean) {}

    override fun onEvenAppConflict(message: String?) {}

    override fun onFrameMetrics(paintMs: Int, transmitMs: Int, tileCount: Int) {}

    override fun onFrameFinished(frameId: Int, outcome: String?) {
        finished.add("$frameId:$outcome")
    }

    override fun onFirmwareInfo(leftVersion: String?, rightVersion: String?, extension: String?) {
        firmware.add("$leftVersion|$rightVersion|$extension")
    }
}

private class Session {
    val platform = ClockPlatform(testPlatform())
    val link = FakeLink(platform)
    val host = FakeHost(platform)
    val listener = FakeListener()
    val frameTimings = FrameTimingsCore(platform)
    val core = GlassesSessionCore(link, host, frameTimings, platform, RIGHT, LEFT, "")

    init {
        link.core = core
        core.setListener(listener)
    }

    fun layoutCreated(): Boolean = core.monitor.withLock { core.fixedLayoutCreated }

    fun startAndAwaitLayout() {
        assertTrue(core.start())
        assertTrue(waitUntil(5_000) { layoutCreated() }, "layout never created; logs=${host.logs().takeLast(20)}")
    }

    /** A 64x32 surface frame with a marker byte at [marker]; returns the expected composite fingerprint. */
    fun submitFrame(marker: Int, value: Byte, frameId: Int): Unit {
        val pixels = ByteArray(64 * 32)
        pixels[marker] = value
        core.submitSurfaceFrame(ArrayByteReader(pixels), "s", 0, 0, 64, 32, "content-$marker-$value", 0, frameId, null)
    }

    fun displayedMatchesDesired(): Boolean = core.monitor.withLock {
        core.desiredTilesLock.locked { core.desiredFingerprint.isNotEmpty() && core.desiredFingerprint == core.displayedFingerprint }
    }
}

class GlassesSessionCoreTest {
    @Test fun brightnessConfigPrecedesFirstFrameAndSleepWakeFollowsComposites() {
        val s = Session()
        s.core.configureBrightness(false, 70, 2, 100, "0:0,1000:100", 280)
        s.core.configureCompositorScreen(640, 480)
        s.core.configureSurface("s", 0, 0, 64, 32, 0, SurfaceCompositor.TRANSPARENCY_OPAQUE)
        s.startAndAwaitLayout()
        s.core.monitor.withLock { s.core.customFirmwareDetected = true }
        try {
            s.submitFrame(1, 0x70, 1)
            assertTrue(waitUntil(5000) { s.displayedMatchesDesired() })
            fun outputs() = s.link.writes.filter { it.address == LEFT && it.kind == "brightness-output" }
            assertTrue(waitUntil(5000) { outputs().isNotEmpty() })
            val first = outputs().first().message!!
            assertContentEquals(byteArrayOf(30, 1, 70, 1, 24, 1), first)
            val writes = s.link.writes.filter { it.address == LEFT }
            assertTrue(writes.indexOfFirst { it.kind == "als-control" } < writes.indexOfFirst { it.kind == "brightness-output" })
            assertTrue(writes.indexOfFirst { it.kind == "brightness-output" } < writes.indexOfFirst { it.message?.firstOrNull() == 28.toByte() })
            s.core.setScreenBlanked(true)
            assertTrue(waitUntil(5000) { s.displayedMatchesDesired() && outputs().last().message!![3] == 0.toByte() })
            s.core.setScreenBlanked(false)
            assertTrue(waitUntil(5000) { s.displayedMatchesDesired() && outputs().last().message!![3] == 1.toByte() })
            // The ordered CFW window may replay accepted commands; those must
            // retain the same brightness and visibility, without an extra toggle.
            val visibility = outputs().map { it.message!![3].toInt() }
            val transitions = visibility.filterIndexed { i, v -> i == 0 || visibility[i-1] != v }
            assertEquals(listOf(1, 0, 1), transitions)
            assertTrue(outputs().all { it.message!![2] == 70.toByte() })
            // The demo cannot restore the stock adjuster while Faceclaw owns brightness.
            s.core.setAmbientLightPolling(false, 250, 0, 1000, true)
            s.platform.offsetMs += 3000
            s.core.interruptibleSleep.interrupt()
            assertTrue(waitUntil(5000) { s.link.writes.count { it.address == LEFT && it.kind == "als-control" } >= 2 })
            assertTrue(s.link.writes.filter { it.kind == "als-control" }.all { it.message!![1] == 1.toByte() })
        } finally { s.core.close() }
    }

    @Test
    fun connectsAuthenticatesPreludesAndCreatesTheLayout() {
        val s = Session()
        s.startAndAwaitLayout()
        val writes = s.link.writes
        assertEquals(setOf(RIGHT, LEFT), writes.filter { it.sid == BleProtocol.SID_SECURITY_AUTH }.map { it.address }.toSet())
        assertTrue(s.host.hasLog("security auth R=ok L=ok"), s.host.logs().toString())
        assertEquals(1, writes.count { it.kind == "prelude" })
        // The framebuffer lease is acquired on both arms (fire-and-forget settings writes, magic 0).
        val fbAcquire = byteArrayOf(70, 67, 1, BleProtocol.FACECLAW_FB_OP_ACQUIRE.toByte())
        assertEquals(setOf(RIGHT, LEFT), writes.filter { it.sid == BleProtocol.SID_UI_SETTING && it.pb.containsSequence(fbAcquire) }.map { it.address }.toSet())
        assertEquals(1, writes.count { it.kind == "battery" }, "settings query for firmware info")
        assertEquals(1, writes.count { it.kind == "create-layout" })
        assertTrue(s.core.isSessionReady())
        assertEquals(listOf("disconnected", "connecting", "connected"), s.listener.phases.distinct())
        s.core.disconnect()
        assertFalse(s.core.isSessionReady())
        assertEquals("disconnected", s.listener.phases.last())
        assertTrue(s.listener.phases.contains("disconnecting"))
        assertTrue(s.link.closed)
        assertEquals(listOf(RIGHT, LEFT), s.link.disconnected.takeLast(2))
        assertFalse(s.host.wakeLock)
        assertTrue(s.host.hasLog("communicator stop"))
    }

    @Test
    fun imagePipelineSendsAKeyframeThenABoundingBoxDelta() {
        val s = Session()
        s.startAndAwaitLayout()
        s.core.configureCompositorScreen(64, 32)
        s.core.configureSurface("s", 0, 0, 64, 32, 0, SurfaceCompositor.TRANSPARENCY_OPAQUE)
        s.submitFrame(100, 0x80.toByte(), 1)
        assertTrue(waitUntil(5_000) { s.link.cfwMessages().size >= 1 && s.displayedMatchesDesired() }, s.host.logs().takeLast(20).toString())
        assertTrue(s.listener.finished.contains("1:sent"), s.listener.finished.toString())
        s.submitFrame(101, 0x80.toByte(), 2)
        assertTrue(waitUntil(5_000) { s.link.cfwMessages().size >= 2 && s.displayedMatchesDesired() }, s.host.logs().takeLast(20).toString())
        val messages = s.link.cfwMessages()
        assertEquals(CFW_MSG_FULL_FRAME, messages[0][0].toInt() and CFW_MSG_TYPE_MASK, "first frame is a keyframe")
        assertEquals(CFW_MSG_BOUNDING_BOX, messages[1][0].toInt() and CFW_MSG_TYPE_MASK, "second frame is a delta")
        assertTrue(s.listener.finished.contains("2:sent"))
        // Identical content again: nothing is sent and the frame is finished as a no-change.
        s.submitFrame(101, 0x80.toByte(), 3)
        assertTrue(waitUntil(2_000) { s.listener.finished.any { it.startsWith("3:") } })
        assertTrue(s.listener.finished.any { it == "3:discarded: no change from displayed image" }, s.listener.finished.toString())
        assertEquals(2, s.link.cfwMessages().size)
        s.core.disconnect()
    }

    /** One shell layer the size of a status bar, lit at [lit]; see ShellScene.decode for the layout. */
    @Test fun mergedCompositorCallsGoOutWithTheNextUnmergedOne() {
        val s = Session()
        s.core.configureCompositorScreen(160, 96)
        s.core.configureSurface("old", 0, 0, 64, 32, 0, SurfaceCompositor.TRANSPARENCY_OPAQUE)
        s.core.configureSurface("new", 0, 0, 64, 32, 0, SurfaceCompositor.TRANSPARENCY_OPAQUE)
        s.core.setSurfaceVisible("new", false)
        fun frame(surface: String, value: Int, frameId: Int, merge: Boolean) = s.core.submitSurfaceFrame(
            ArrayByteReader(ByteArray(64 * 32) { value.toByte() }), surface, 0, 0, 64, 32, "$surface-$value", 0, frameId, null, merge)
        fun desired() = s.core.desiredTilesLock.locked { s.core.desiredFrameId to s.core.desiredFingerprint }
        fun topLeft() = s.core.desiredTilesLock.locked { s.core.desiredGray!![0].toInt() and 255 }
        val before = s.frameTimings.startFrame("render:old")
        frame("old", 0x70, before, false)
        val shown = desired()
        assertEquals(before, shown.first)
        assertEquals(0x70, topLeft())

        // A window switch. Unmerged, the first of these went to the glasses as a frame of its
        // own: the old window blanked out, with a present to wait for before the new one.
        val finishedBefore = s.listener.finished.size
        val window = s.frameTimings.startFrame("render:new")
        s.core.setSurfaceVisible("old", false, true)
        s.core.setSurfaceVisible("new", true, true)
        frame("new", 0xf0, window, true)
        assertEquals(shown, desired())
        assertFalse(s.core.isSurfaceCurrent("new", "new-240"), "its content has not reached a composite yet")
        val shell = s.frameTimings.startFrame("render:shell")
        s.core.submitShellScene(ArrayByteReader(shellScene(3)), 0, shell)
        assertEquals(shell, desired().first)
        assertEquals(0xf0, topLeft())
        assertTrue(s.core.isSurfaceCurrent("new", "new-240"))
        assertEquals(listOf("$before:discarded: superseded by frame#$shell before send", "$window:discarded: merged into frame#$shell"),
            s.listener.finished.drop(finishedBefore))

        // Left without a call to composite for it, a merged change goes out with a flush.
        s.core.setSurfaceVisible("new", false, true)
        assertEquals(0xf0, topLeft())
        s.core.submitComposite()
        assertEquals(0, topLeft())
    }

    private fun shellScene(lit: Int, dim: Int = 256): ByteArray {
        val width = 40
        val height = 6
        val gray = ByteArray(width * height) { if (it % width == lit) 0xf0.toByte() else 0x30 }
        return DrawProtocol.word(1) + DrawProtocol.word(7) + DrawProtocol.word(8) + DrawProtocol.word(2) +
            DrawProtocol.word(width) + DrawProtocol.word(height) + DrawProtocol.word(dim) + DrawProtocol.word(0) +
            DrawProtocol.word(0) + gray + DrawProtocol.word(0)
    }

    @Test
    fun screenRecordingStartedMidSessionReplaysToThePhonesComposite() {
        val s = Session()
        // A small screen keeps the fixture this test leaves for the visualizer's tests small.
        s.core.configureCompositorScreen(160, 96)
        s.core.configureSurface("s", 0, 0, 64, 32, 0, SurfaceCompositor.TRANSPARENCY_OPAQUE)
        s.startAndAwaitLayout()
        s.core.monitor.withLock { s.core.customFirmwareDetected = true }
        try {
            // Before the recording: an app frame and a shell layer, so the glasses already hold
            // screen pixels, a surface resource and a root list when it starts.
            s.submitFrame(100, 0x70, 0)
            s.core.submitShellScene(ArrayByteReader(shellScene(3)), 0, 0)
            assertTrue(waitUntil(5_000) { s.displayedMatchesDesired() }, s.host.logs().takeLast(20).toString())
            assertNull(s.core.stopScreenRecording())

            s.core.startScreenRecording()
            s.core.startScreenRecording() // already running: ignored
            val input = s.frameTimings.startFrame("input:test tap")
            s.submitFrame(101, 0xf0.toByte(), input)
            assertTrue(waitUntil(5_000) { s.displayedMatchesDesired() }, s.host.logs().takeLast(20).toString())
            val shell = s.frameTimings.startFrame("render:shell", input)
            s.core.submitShellScene(ArrayByteReader(shellScene(20, 128)), 0, shell)
            assertTrue(waitUntil(5_000) { s.displayedMatchesDesired() }, s.host.logs().takeLast(20).toString())
            s.core.recordScreenFrame() // messages say what is on the screen: no composite is taken
            val recorder = assertNotNull(s.core.stopScreenRecording())
            assertNull(s.core.stopScreenRecording())
            assertFalse(recorder.isTruncated)

            val text = recorder.encodeToString()
            val replay = RecordingReplay(text).run()
            assertEquals("g2", replay.header["glasses"])
            assertEquals(160, replay.header["width"].asInt())
            // The state dump alone reproduces the starting screen, and the messages the final one.
            val state = replay.ofType("state").single()
            assertEquals(ScreenRecorder.LENS_BOTH, state["lenses"].asInt())
            assertTrue(state["resources"].asArray()!!.any { it.asObject()!!["owner"] == "shell:7:40x6" })
            val screens = replay.ofType("screen")
            assertEquals(listOf("phone", "phone"), screens.map { it["source"] })
            val started = RecordingReplay(text.lines().takeWhile { !it.startsWith("{\"type\":\"msg\"") }.joinToString("\n")).run()
            val first = replay.decodeScreen(screens.first())
            assertContentEquals(first, started.lenses[0].composition)
            assertContentEquals(replay.lastScreen(), replay.lenses[0].composition)
            assertContentEquals(replay.lenses[0].composition, replay.lenses[1].composition)
            assertFalse(first.contentEquals(replay.lastScreen()))

            // Every display message carries the frame that produced it, and both frames are in the log.
            val display = replay.ofType("msg").filter { it["kind"] == "image" || it["kind"] == "resources" }
            assertTrue(display.size >= 4, display.toString())
            assertEquals(setOf(input, shell), display.map { it["frame"].asInt() }.toSet())
            assertTrue(display.none { it["baseline"] == true })
            assertEquals(listOf(input, shell), replay.ofType("frame").map { it["id"].asInt() })
            assertEquals(setOf(input, shell), replay.ofType("frame-end").filter { it["outcome"] == "sent" }.map { it["id"].asInt() }.toSet())
            for (message in display) {
                val id = message["id"]
                assertEquals(1, replay.ofType("sent").count { it["id"] == id && it["ok"] == true })
                assertEquals(listOf(1, 2), replay.ofType("lens-ack").filter { it["id"] == id }.map { it["lens"].asInt() })
                assertEquals(1, replay.ofType("ack").count { it["id"] == id })
            }
            assertTrue(replay.ofType("log").any { (it["text"] as String).startsWith("queue image update#") })
            assertEquals("end", replay.records.last()["type"])
            writeRecordingFixture("session.fcrec.jsonl", text)
        } finally { s.core.close() }
    }

    @Test
    fun heartbeatAndLeaseRenewalFollowTheClock() {
        val s = Session()
        s.startAndAwaitLayout()
        // The first heartbeat follows the layout at once (nothing has been acked yet); the
        // next one waits for HEARTBEAT_READY_MS since that ack.
        assertTrue(waitUntil(3_000) { s.link.writes.count { it.kind == "heartbeat" } == 1 }, s.host.logs().takeLast(10).toString())
        assertTrue(s.host.hasLog("Got ACK for heartbeat"))
        sleepMs(300)
        assertEquals(1, s.link.writes.count { it.kind == "heartbeat" })
        s.platform.offsetMs += ConnectionOptions.HEARTBEAT_READY_MS + 100L
        s.core.interruptibleSleep.interrupt()
        assertTrue(waitUntil(3_000) { s.link.writes.count { it.kind == "heartbeat" } == 2 }, s.host.logs().takeLast(10).toString())
        val leaseWritesBefore = s.link.writes.count { it.sid == BleProtocol.SID_UI_SETTING && it.pb.containsSequence(byteArrayOf(70, 67, 1, BleProtocol.FACECLAW_FB_OP_ACQUIRE.toByte())) }
        s.platform.offsetMs += GlassesSessionCore.FACECLAW_WAKE_LEASE_RENEW_MS + 100L
        s.core.interruptibleSleep.interrupt()
        assertTrue(waitUntil(3_000) {
            s.link.writes.count { it.sid == BleProtocol.SID_UI_SETTING && it.pb.containsSequence(byteArrayOf(70, 67, 1, BleProtocol.FACECLAW_FB_OP_ACQUIRE.toByte())) } == leaseWritesBefore + 2
        }, "framebuffer lease renewed on both arms")
        s.core.disconnect()
    }

    @Test
    fun deferredWakeIsClaimedAndReadyIsSentAfterResume() {
        val s = Session()
        s.startAndAwaitLayout()
        s.core.configureCompositorScreen(64, 32)
        s.core.configureSurface("s", 0, 0, 64, 32, 0, SurfaceCompositor.TRANSPARENCY_OPAQUE)
        s.submitFrame(7, 0x40, 1)
        assertTrue(waitUntil(5_000) { s.displayedMatchesDesired() })

        assertTrue(s.core.suspendEvenHubSession())
        assertTrue(s.core.monitor.withLock { s.core.shutdownRequested })
        assertEquals(1, s.link.writes.count { it.kind == "shutdown" })

        // CFW deferred double-tap wake on the right arm: field 102 [F,C,ver,event=1,nonce LE16].
        val nonce = 0x1234
        val event = byteArrayOf(70, 67, 1, 1, (nonce and 0xff).toByte(), (nonce ushr 8).toByte())
        val pb = BleProtocol.encodeVarintField(1, 1) + BleProtocol.encodeVarintField(2, 0) + BleProtocol.encodeBytesField(BleProtocol.FACECLAW_WAKE_EVENT_FIELD, event)
        s.core.onNotification(RIGHT, BleProtocol.NOTIFY_CHAR_UUID, BleProtocol.framePb(pb, BleProtocol.SID_UI_SETTING, BleProtocol.FLAG_NOTIFY, 9)[0])
        assertTrue(s.listener.events.contains("display-wake:${BleProtocol.EVENT_DOUBLE_CLICK}"), s.listener.events.toString())
        val claim = byteArrayOf(70, 67, 1, BleProtocol.FACECLAW_WAKE_OP_CLAIM.toByte(), (nonce and 0xff).toByte(), (nonce ushr 8).toByte())
        assertTrue(waitUntil(3_000) { s.link.writes.count { it.pb.containsSequence(claim) } == 2 }, "CLAIM written to both arms")
        assertEquals(RIGHT, s.link.writes.first { it.pb.containsSequence(claim) }.address, "right arm first")

        assertTrue(s.core.resumeEvenHubSession())
        assertEquals(2, s.link.writes.count { it.kind == "prelude" })
        assertTrue(waitUntil(5_000) { s.layoutCreated() && s.displayedMatchesDesired() }, s.host.logs().takeLast(20).toString())
        assertTrue(s.core.awaitEvenHubSessionReady(5_000))
        val ready = byteArrayOf(70, 67, 1, BleProtocol.FACECLAW_WAKE_OP_READY.toByte(), (nonce and 0xff).toByte(), (nonce ushr 8).toByte())
        assertEquals(2, s.link.writes.count { it.pb.containsSequence(ready) }, "READY written to both arms")
        s.core.disconnect()
    }

    @Test
    fun faceclawFirmwareKeepsTheSessionAliveWithPrivateNoOps() {
        val s = Session()
        s.core.setRequiredFirmwareRevision(45)
        s.link.firmwareExtension = "Faceclaw/45"
        s.startAndAwaitLayout()
        try {
            fun keepalives() = s.link.writes.filter { it.kind == "keepalive" }
            // Entering EvenHub was a private message, and its ACK reset the stock keepalive:
            // no heartbeat follows the layout.
            sleepMs(300)
            assertEquals(0, keepalives().size)
            s.platform.offsetMs += ConnectionOptions.HEARTBEAT_READY_MS + 100L
            s.core.interruptibleSleep.interrupt()
            assertTrue(waitUntil(3_000) { keepalives().size == 1 }, s.host.logs().takeLast(10).toString())
            val keepalive = keepalives().single()
            assertEquals(CfwTransport.SID, keepalive.sid)
            assertContentEquals(byteArrayOf(CFW_MSG_DIAGNOSTICS.toByte(), CFW_DIAGNOSTICS_NOOP.toByte()), keepalive.message)
            assertTrue(waitUntil(3_000) { s.host.hasLog("Got ACK for keepalive") })
            sleepMs(300)
            assertEquals(1, keepalives().size, "its ACK restarts the clock")
            assertEquals(0, s.link.writes.count { it.kind == "heartbeat" }, "the stock heartbeat is never sent")
        } finally { s.core.close() }
    }

    @Test
    fun theGlassesKeepTheirResourcesAcrossASuspend() {
        val s = Session()
        s.core.setRequiredFirmwareRevision(45)
        s.link.firmwareExtension = "Faceclaw/45"
        s.core.configureCompositorScreen(160, 96)
        s.core.configureSurface("s", 0, 0, 64, 32, 0, SurfaceCompositor.TRANSPARENCY_OPAQUE)
        s.startAndAwaitLayout()
        try {
            s.submitFrame(100, 0x70, 1)
            s.core.submitShellScene(ArrayByteReader(shellScene(3)), 0, 0)
            fun displayCommands() = s.link.writes
                .filter { it.sid == CfwTransport.SID && (it.kind == "resources" || it.kind == "image") }
                .map { it.message!![0].toInt() and CFW_MSG_TYPE_MASK }
            assertTrue(waitUntil(5_000) { s.displayedMatchesDesired() && CFW_MSG_CREATE_SURFACE in displayCommands() },
                s.host.logs().takeLast(20).toString())
            /** Suspend, resume and return the display commands that put the same frame back. */
            fun sleepAndWake(): List<Int> {
                val before = displayCommands().size
                assertTrue(s.core.suspendEvenHubSession())
                assertTrue(s.core.resumeEvenHubSession())
                assertTrue(waitUntil(5_000) {
                    s.layoutCreated() && s.displayedMatchesDesired() &&
                        displayCommands().size > before && displayCommands().last() == CFW_MSG_PRESENT
                }, s.host.logs().takeLast(20).toString())
                return displayCommands().drop(before)
            }
            // Nothing to evict, create, upload or draw again: the frame is presented as it stands.
            assertEquals(listOf(CFW_MSG_PRESENT), sleepAndWake())
            // The page's exit event, which the glasses send after a suspend, ends the page only.
            assertTrue(s.core.suspendEvenHubSession())
            val exit = BleProtocol.encodeVarintField(1, 2) + BleProtocol.encodeBytesField(13,
                BleProtocol.encodeBytesField(3, BleProtocol.encodeVarintField(1, BleProtocol.EVENT_SYSTEM_EXIT)))
            s.core.onNotification(RIGHT, BleProtocol.NOTIFY_CHAR_UUID,
                BleProtocol.framePb(exit, BleProtocol.SID_EVENHUB, BleProtocol.FLAG_NOTIFY, 11)[0])
            assertTrue(s.core.monitor.withLock { s.core.lastShutdownExitAtMs > 0 }, "the exit event was handled")
            assertEquals(listOf(CFW_MSG_PRESENT), sleepAndWake())
        } finally { s.core.close() }
    }

    @Test
    fun aGlanceboardWakeKeepsBothLensesBlackUntilBrightnessStepsOffTheSleepLevel() {
        val s = Session()
        s.core.setRequiredFirmwareRevision(45)
        s.link.firmwareExtension = "Faceclaw/45"
        s.core.configureBrightness(false, 23, 2, 100, BrightnessPolicy.DEFAULT_CURVE, 280)
        s.core.configureCompositorScreen(64, 32)
        s.core.setScreenBlanked(true)
        s.startAndAwaitLayout()
        try {
            assertTrue(waitUntil(5_000) { s.displayedMatchesDesired() })
            assertTrue(s.core.suspendEvenHubSession())
            // GlanceHost paints the board and makes it visible while still blanked. No dividers
            // or other animations are needed for the board to follow the wake.
            s.core.configureSurface("glance", 0, 0, 64, 32, 900, SurfaceCompositor.TRANSPARENCY_OPAQUE)
            s.core.setSurfaceVisible("glance", false)
            s.core.setSurfaceDepth("glance", 4)
            s.core.submitSurfaceFrame(ArrayByteReader(ByteArray(64 * 32) { 0x70 }), "glance",
                0, 0, 64, 32, "board", 0, 1, null)
            s.core.setSurfaceVisible("glance", true)
            assertTrue(s.core.resumeEvenHubSession())
            s.core.setScreenBlanked(false)
            assertTrue(s.core.awaitEvenHubSessionReady(5_000), s.host.logs().takeLast(20).toString())
            val state = s.core.monitor.withLock { s.core.scenePlanner.deviceState() }
            val screen = DisplayListRenderer.Target(assertNotNull(state.screen), state.width, state.height)
            val resources = state.resources.associate { it.id to it.data }
            for (right in listOf(false, true)) {
                val renderer = DisplayListRenderer(resources, rightLens = right)
                fun draw(fade: Int): ByteArray {
                    val output = ByteArray(screen.bytes.size) { -1 }
                    val moving = fade < DrawEvaluation.FADE_ONE
                    renderer.render(state.root, screen, DisplayListRenderer.Target(output, state.width, state.height),
                        DrawEvaluation(0, fade, moving))
                    assertEquals(moving, renderer.animationPending)
                    return output
                }
                // At 23 over 280 ms, the G2's smoothstep rounds to level 2 at 0, 11 and 22 ms,
                // then writes level 3 at 33 ms. A panel restored by stock can still be bright
                // until that write. Every replay starts from the same unmodified screen.
                for (ms in listOf(0, 11, 22)) {
                    assertTrue(draw(ms * DrawEvaluation.FADE_ONE / 280).all { it == 0.toByte() })
                }
                val shown = draw(DrawEvaluation.FADE_ONE)
                assertTrue(shown.any { it == 0x77.toByte() })
                assertContentEquals(shown, draw(33 * DrawEvaluation.FADE_ONE / 280))
                assertContentEquals(shown, draw(DrawEvaluation.FADE_ONE / 2))
            }
        } finally { s.core.close() }
    }

    @Test
    fun onlyAG2GlanceboardWithABrightnessStepNeedsTheWakeMask() {
        val core = Session().core
        val board = ShellScene(emptyList(), overlayId = "glance")
        fun mask(scene: ShellScene = board) = core.monitor.withLock { core.glanceWakeMaskLocked(scene, 64, 32) }
        try {
            assertNotNull(mask())
            assertNull(mask(ShellScene.EMPTY))
            assertNull(mask(ShellScene(emptyList(), overlayId = "lock")))
            core.configureBrightness(false, 2, 2, 100, BrightnessPolicy.DEFAULT_CURVE, 280)
            assertNull(mask(), "level 2 has no brightness step")
            core.configureBrightness(false, 20, 2, 100, BrightnessPolicy.DEFAULT_CURVE, 0)
            assertNull(mask(), "disabled fades show the board immediately")
            core.configureBrightness(false, 20, 2, 100, BrightnessPolicy.DEFAULT_CURVE, 56)
            assertNotNull(mask())
            core.glassesType = GlassesType.RAYNEO_IO
            assertNull(mask())
            core.glassesType = GlassesType.G1
            assertNull(mask())
        } finally { core.close() }
    }

    @Test
    fun aScreenOffFadesOutAheadOfItsBlankFrameAndAWakeInBetweenNeverSendsIt() {
        val fadeMs = 1500
        // The fade, and the tick the glasses can take to start it.
        val holdMs = fadeMs + BRIGHTNESS_TICK_MS
        val s = Session()
        s.core.setRequiredFirmwareRevision(45)
        s.link.firmwareExtension = "Faceclaw/45"
        s.core.configureBrightness(false, 70, 2, 100, "0:0,1000:100", fadeMs)
        s.core.configureCompositorScreen(160, 96)
        s.core.configureSurface("s", 0, 0, 64, 32, 0, SurfaceCompositor.TRANSPARENCY_OPAQUE)
        s.startAndAwaitLayout()
        try {
            fun type(write: Write) = write.message?.firstOrNull()?.toInt()?.and(CFW_MSG_TYPE_MASK)
            fun display() = s.link.writes
                .filter { it.sid == CfwTransport.SID && it.address == LEFT && (it.kind == "resources" || it.kind == "image") }
                .map { type(it) }
            fun outputs() = s.link.writes.filter { it.address == LEFT && it.kind == "brightness-output" }
            s.submitFrame(1, 0x70, 1)
            assertTrue(waitUntil(5_000) { s.displayedMatchesDesired() }, s.host.logs().takeLast(20).toString())
            val shown = display().size
            s.core.setScreenBlanked(true)
            // The glasses start fading at once, and keep the frame they have to animate.
            assertTrue(waitUntil(5_000) { outputs().lastOrNull()?.message?.get(3) == 0.toByte() }, s.host.logs().takeLast(20).toString())
            assertContentEquals(byteArrayOf(30, 1, 70, 0, fadeMs.toByte(), (fadeMs shr 8).toByte()), outputs().last().message)
            assertFalse(waitUntil(300) { display().size > shown }, "the blank frame waits for the fade")
            assertTrue(s.host.hasLog("holding the blank frame ${holdMs}ms for the fade-out"))
            // Woken mid-fade: the blank frame is never sent. The frame the glasses hold is the
            // one wanted, so a bare PRESENT gives them something to fade back in on.
            s.core.setScreenBlanked(false)
            // (The frame on the glasses never stopped being the wanted one, so wait for the PRESENT itself.)
            assertTrue(waitUntil(5_000) { outputs().last().message!![3] == 1.toByte() && display().size > shown && s.displayedMatchesDesired() },
                s.host.logs().takeLast(20).toString())
            assertEquals(listOf<Int?>(CFW_MSG_PRESENT), display().drop(shown))
            val writes = s.link.writes.filter { it.address == LEFT }
            assertTrue(writes.indexOfLast { it.kind == "brightness-output" } < writes.indexOfLast { it.message?.firstOrNull() == CFW_MSG_PRESENT.toByte() },
                "the wake's brightness precedes its PRESENT")
            // Left to run out, the fade is followed by the blank frame.
            val awake = display().size
            s.core.setScreenBlanked(true)
            assertTrue(waitUntil(5_000) { outputs().last().message!![3] == 0.toByte() })
            assertFalse(waitUntil(200) { display().size > awake })
            s.platform.offsetMs += holdMs
            s.core.interruptibleSleep.interrupt()
            assertTrue(waitUntil(5_000) { s.displayedMatchesDesired() && display().size > awake }, s.host.logs().takeLast(20).toString())
            assertEquals(CFW_MSG_PRESENT, display().last())
            assertTrue(CFW_MSG_DRAW_CALLS in display().drop(awake), "the blank frame's pixels")
            val visibility = outputs().map { it.message!![3].toInt() }
            assertEquals(listOf(0, 1, 0), visibility.filterIndexed { i, v -> i == 0 || visibility[i - 1] != v }.takeLast(3))
        } finally { s.core.close() }
    }

    @Test
    fun aSessionStartsInOneMessageAndAResumeLeavesThePreludeToTheGlasses() {
        val s = Session()
        s.core.setRequiredFirmwareRevision(45)
        s.link.firmwareExtension = "Faceclaw/45"
        s.core.configureCompositorScreen(160, 96)
        s.core.configureSurface("s", 0, 0, 64, 32, 0, SurfaceCompositor.TRANSPARENCY_OPAQUE)
        s.startAndAwaitLayout()
        try {
            fun type(write: Write) = write.message?.firstOrNull()?.toInt()?.and(CFW_MSG_TYPE_MASK)
            fun sessionStarts() = s.link.writes.filter { it.sid == CfwTransport.SID && type(it) == CFW_MSG_SESSION_START }
            fun displayCommands() = s.link.writes
                .filter { it.sid == CfwTransport.SID && (it.kind == "resources" || it.kind == "image") }
                .map { type(it) }
            val start = sessionStarts().single().message!!
            // [34][9][passive ALS][6][brightness], in place of the separate controls.
            assertEquals(listOf(9, CFW_MSG_AMBIENT_LIGHT, 6, CFW_MSG_BRIGHTNESS),
                listOf(start[1].toInt(), start[2].toInt(), start[11].toInt(), start[12].toInt()))
            assertEquals(2 + 9 + 1 + 6, start.size)
            s.submitFrame(100, 0x70, 1)
            s.core.submitShellScene(ArrayByteReader(shellScene(3)), 0, 0)
            assertTrue(waitUntil(5_000) { s.displayedMatchesDesired() && CFW_MSG_CREATE_SURFACE in displayCommands() },
                s.host.logs().takeLast(20).toString())
            assertEquals(0, s.link.writes.count { it.kind == "brightness-output" }, "the session start set the brightness")

            val preludes = s.link.writes.count { it.kind == "prelude" }
            val before = displayCommands().size
            assertTrue(s.core.suspendEvenHubSession())
            assertTrue(s.core.resumeEvenHubSession())
            assertTrue(waitUntil(5_000) {
                s.layoutCreated() && s.displayedMatchesDesired() &&
                    displayCommands().size > before && displayCommands().last() == CFW_MSG_PRESENT
            }, s.host.logs().takeLast(20).toString())
            assertEquals(listOf(CFW_MSG_PRESENT), displayCommands().drop(before))
            assertEquals(preludes, s.link.writes.count { it.kind == "prelude" }, "the glasses run the prelude")
            assertEquals(2, sessionStarts().size)
        } finally { s.core.close() }
    }

    @Test
    fun unexpectedAndDuplicateAcksAreLoggedNotApplied() {
        val s = Session()
        s.startAndAwaitLayout()
        val unknown = BleProtocol.framePb(BleProtocol.encodeVarintField(1, 1) + BleProtocol.encodeVarintField(2, 150), BleProtocol.SID_EVENHUB, 0, 5)[0]
        s.core.onNotification(RIGHT, BleProtocol.NOTIFY_CHAR_UUID, unknown)
        assertTrue(s.host.hasLog("unexpected ACK sid=${BleProtocol.SID_EVENHUB} magic=150"), s.host.logs().takeLast(5).toString())
        val layout = s.link.writes.first { it.kind == "create-layout" }
        val duplicate = BleProtocol.framePb(BleProtocol.encodeVarintField(1, 1) + BleProtocol.encodeVarintField(2, layout.magic), layout.sid, 0, 6)[0]
        s.core.onNotification(RIGHT, BleProtocol.NOTIFY_CHAR_UUID, duplicate)
        assertTrue(s.host.hasLog("duplicate ACK for already-acked message sid=${layout.sid} magic=${layout.magic}"), s.host.logs().takeLast(5).toString())
        assertTrue(s.layoutCreated())
        s.core.disconnect()
    }

    @Test
    fun ackTimeoutOnTheLayoutReconnects() {
        val s = Session()
        s.link.muted.add("create-layout")
        assertTrue(s.core.start())
        assertTrue(waitUntil(5_000) { s.link.writes.any { it.kind == "create-layout" } })
        assertFalse(s.layoutCreated())
        s.platform.offsetMs += ConnectionOptions.ACK_TIMEOUT_MS + ConnectionOptions.WRITE_TIMEOUT_MS + 1_000L
        s.core.interruptibleSleep.interrupt()
        assertTrue(waitUntil(3_000) { s.listener.phases.contains("retrying") }, s.host.logs().takeLast(10).toString())
        assertTrue(s.host.hasLog("message timed out: create-layout"))
        assertTrue(s.host.hasLog("Transport failure: create layout ack timeout"))
        assertTrue(s.link.disconnected.containsAll(listOf(RIGHT, LEFT)))
        s.core.disconnect()
        assertEquals("disconnected", s.listener.phases.last())
    }

    @Test
    fun cfwNackTriggersReplayWithAFreshStreamId() {
        val s = Session()
        s.link.muted.add("image")
        s.startAndAwaitLayout()
        s.core.configureCompositorScreen(64, 32)
        s.core.configureSurface("s", 0, 0, 64, 32, 0, SurfaceCompositor.TRANSPARENCY_OPAQUE)
        s.submitFrame(3, 0x20, 1)
        assertTrue(waitUntil(5_000) { s.link.cfwMessages().size == 1 })
        val first = s.link.writes.first { it.sid == CfwTransport.SID && it.kind == "image" }
        val message = assertNotNull(s.core.monitor.withLock { s.core.inFlightMessages.firstOrNull { it.magic == first.magic } })
        // A NACK from lens 1 marks the message for replay; the window re-sends it under a new id.
        val nack = cfwAck(first.magic, 1, 0, 0).also { it[8] = 3; val crc = CfwTransport.crc(it.copyOfRange(8, 17)); it[17] = crc.toByte(); it[18] = (crc ushr 8).toByte() }
        s.core.onNotification(LEFT, BleProtocol.NOTIFY_CHAR_UUID, nack)
        assertTrue(waitUntil(3_000) { s.link.cfwMessages().size == 2 }, s.host.logs().takeLast(10).toString())
        assertTrue(s.host.hasLog("CFW replay id=${first.magic}"))
        val second = s.link.writes.filter { it.sid == CfwTransport.SID && it.kind == "image" }[1]
        assertTrue(second.magic != first.magic)
        assertEquals(1, message.cfwRetries)
        assertContentEquals(first.message, second.message)
        s.core.disconnect()
    }

    @Test
    fun aCfwAckSlowerThanHalfASecondIsNotReplayed() {
        val s = Session()
        s.link.muted.add("image")
        s.startAndAwaitLayout()
        s.core.configureCompositorScreen(64, 32)
        s.core.configureSurface("s", 0, 0, 64, 32, 0, SurfaceCompositor.TRANSPARENCY_OPAQUE)
        try {
            s.submitFrame(3, 0x20, 1)
            assertTrue(waitUntil(5_000) { s.link.cfwMessages().size == 1 })
            // Well past the old 500 ms deadline, but inside the 3 s ack window.
            s.platform.offsetMs += 1_500
            sleepMs(400)
            assertFalse(s.host.hasLog("CFW recovery"), s.host.logs().takeLast(10).toString())
            assertEquals(1, s.link.cfwMessages().size)
            // The late ack still completes the frame.
            val first = s.link.writes.first { it.sid == CfwTransport.SID && it.kind == "image" }
            val message = assertNotNull(s.core.monitor.withLock { s.core.inFlightMessages.firstOrNull { it.magic == first.magic } })
            for (lens in 1..2) {
                s.core.onNotification(LEFT, BleProtocol.NOTIFY_CHAR_UUID, cfwAck(first.magic, lens, message.message.size, message.cfwChecksum))
            }
            assertTrue(waitUntil(3_000) { s.displayedMatchesDesired() })
        } finally {
            s.core.close()
        }
    }

    @Test
    fun cfwAckDeadlinesFollowTheirOwnArmsWritesAndAcks() {
        val core = Session().core
        fun cfw(magic: Int, leftArm: Boolean) = OutboundMessage(
            "image", "m$magic", CfwTransport.SID, 0, magic, byteArrayOf(1), CfwMessageWindow.ACK_STALL_MS, 0, leftArm)
        val left = cfw(1, true)
        val right = cfw(2, false)
        core.monitor.withLock {
            for (message in listOf(left, right)) {
                message.sentAtMs = 1_000
                message.ackDeadlineAtMs = 4_000
                core.inFlightMessages.addLast(message)
            }
            core.lastArmCfwAckAtMs[0] = 2_000
            core.lastArmWriteAtMs[1] = 5_000
            core.refreshCfwAckDeadlinesLocked()
        }
        assertEquals(5_000L, left.ackDeadlineAtMs)
        assertEquals(5_500L, right.ackDeadlineAtMs)
        // Any CFW ack from an arm counts as that arm's progress, matched or not.
        val before = core.now()
        core.onNotification(LEFT, BleProtocol.NOTIFY_CHAR_UUID, cfwAck(77, 1, 1, 0))
        assertTrue(core.monitor.withLock { core.lastArmCfwAckAtMs[0] } >= before)
        assertEquals(0L, core.monitor.withLock { core.lastArmCfwAckAtMs[1] })
    }

    @Test
    fun reconnectBackoffGrowsAndRestartsAfterAStableSession() {
        val core = Session().core
        core.monitor.withLock {
            assertEquals(2_000L, core.scheduleReconnectLocked(false))
            assertEquals(6_000L, core.scheduleReconnectLocked(false))
            assertEquals(10_000L, core.scheduleReconnectLocked(false))
            assertEquals(10_000L, core.scheduleReconnectLocked(false))
            // A session that dies soon after coming up keeps backing off...
            core.lastSessionReadyAtMs = core.now() - 1_000
            assertEquals(10_000L, core.scheduleReconnectLocked(true))
            // ...one that stayed up starts the schedule over.
            core.lastSessionReadyAtMs = core.now() - ConnectionOptions.STABLE_SESSION_MS
            assertEquals(2_000L, core.scheduleReconnectLocked(true))
            assertEquals(6_000L, core.scheduleReconnectLocked(false))
        }
    }

    @Test
    fun unreachableArmIsNamedAndRetriedWithBackoff() {
        val s = Session()
        s.link.unreachable = LEFT
        fun retryDelayMs() = s.core.monitor.withLock { s.core.reconnectAfterMs } - s.platform.elapsedRealtimeMs()
        fun attempts() = s.core.monitor.withLock { s.core.consecutiveReconnects }
        try {
            assertTrue(s.core.start())
            assertTrue(waitUntil(5_000) { attempts() == 1 }, s.host.logs().takeLast(10).toString())
            assertTrue(s.host.hasLog("Transport failure: left arm not found"))
            assertTrue(s.listener.lastStatus.startsWith("Can't reach the left arm"), s.listener.lastStatus)
            assertTrue(retryDelayMs() in 1_000L..2_000L)
            // Both arms are torn down, so the right arm doesn't sit connected on its own.
            assertTrue(s.link.disconnected.containsAll(listOf(RIGHT, LEFT)))

            s.platform.offsetMs += 2_000
            assertTrue(waitUntil(5_000) { attempts() == 2 })
            assertTrue(retryDelayMs() in 5_000L..6_000L)
            s.platform.offsetMs += 6_000
            assertTrue(waitUntil(5_000) { attempts() == 3 })
            assertTrue(retryDelayMs() in 9_000L..10_000L)

            // Once the arm answers again, the session comes up.
            s.link.unreachable = null
            s.platform.offsetMs += 10_000
            assertTrue(waitUntil(5_000) { s.layoutCreated() }, s.host.logs().takeLast(10).toString())
        } finally {
            s.core.close()
        }
    }

    @Test
    fun stockFirmwareHaltsTheSessionBeforeAnyCustomFirmwareTraffic() {
        val s = Session()
        s.core.setRequiredFirmwareRevision(36)
        s.link.firmwareExtension = ""
        try {
            assertTrue(s.core.start())
            assertTrue(waitUntil(5_000) { s.listener.phases.contains("incompatible-firmware") }, s.host.logs().takeLast(10).toString())
            assertEquals(listOf("$STOCK_VERSION|$STOCK_VERSION|"), s.listener.firmware)
            assertTrue(s.host.hasLog("incompatible firmware"), s.host.logs().takeLast(10).toString())
            // The settings reply precedes the layout, so stock never sees a private-stream message.
            assertEquals(0, s.link.writes.count { it.kind == "create-layout" })
            assertEquals(0, s.link.writes.count { it.sid == CfwTransport.SID })
            assertTrue(s.link.disconnected.containsAll(listOf(RIGHT, LEFT)))
            assertFalse(s.core.isSessionReady())
            // Parked rather than retrying: no redial even well past the backoff schedule.
            val connects = s.link.connects
            s.platform.offsetMs += 60_000
            s.core.interruptibleSleep.interrupt()
            sleepMs(300)
            assertEquals(connects, s.link.connects)
            assertEquals("incompatible-firmware", s.listener.phases.last())
            assertFalse(s.listener.phases.contains("retrying"))
        } finally {
            s.core.close()
        }
    }

    @Test
    fun anOlderFaceclawRevisionAlsoHalts() {
        val s = Session()
        s.core.setRequiredFirmwareRevision(36)
        s.link.firmwareExtension = "Faceclaw/35"
        try {
            assertTrue(s.core.start())
            assertTrue(waitUntil(5_000) { s.listener.phases.contains("incompatible-firmware") }, s.host.logs().takeLast(10).toString())
            assertEquals(0, s.link.writes.count { it.kind == "create-layout" })
        } finally {
            s.core.close()
        }
    }

    @Test
    fun compatibleFirmwareIsCheckedAgainOnEverySession() {
        val s = Session()
        s.core.setRequiredFirmwareRevision(36)
        s.link.firmwareExtension = "Faceclaw/36"
        try {
            s.startAndAwaitLayout()
            assertTrue(s.core.monitor.withLock { s.core.customFirmwareDetected })
            assertFalse(s.listener.phases.contains("incompatible-firmware"))
            // The glasses come back on stock firmware (reflashed while the link was down):
            // the new session's own settings query catches it before the layout.
            s.link.firmwareExtension = ""
            s.core.handleTransportFailure("test drop")
            s.platform.offsetMs += 10_000
            s.core.interruptibleSleep.interrupt()
            assertTrue(waitUntil(5_000) { s.listener.phases.contains("incompatible-firmware") }, s.host.logs().takeLast(10).toString())
            assertEquals(2, s.link.writes.count { it.kind == "battery" })
            assertEquals(1, s.link.writes.count { it.kind == "enter-evenhub" })
            assertEquals(0, s.link.writes.count { it.kind == "create-layout" })
        } finally {
            s.core.close()
        }
    }

    @Test
    fun customFirmwareStartsItsSessionTheSameWayEveryTimeInsteadOfCreatingTheLayout() {
        val s = Session()
        s.core.setRequiredFirmwareRevision(37)
        s.link.firmwareExtension = "Faceclaw/37"
        try {
            s.startAndAwaitLayout()
            fun enters() = s.link.writes.filter { it.kind == "enter-evenhub" }
            assertEquals(1, enters().size)
            assertEquals(CfwTransport.SID, enters()[0].sid)
            assertEquals(CFW_MSG_SESSION_START.toByte(), enters()[0].message!![0])
            // The settings reply that identifies the firmware comes first.
            assertTrue(s.link.writes.indexOfFirst { it.kind == "battery" } < s.link.writes.indexOf(enters()[0]))
            // A reconnect may find the previous session's page still up. The session start
            // ACKs in that state, so the session is entered the same way again.
            s.core.handleTransportFailure("test drop")
            assertTrue(waitUntil(5_000) { !s.layoutCreated() })
            s.platform.offsetMs += 10_000
            s.core.interruptibleSleep.interrupt()
            assertTrue(waitUntil(5_000) { s.layoutCreated() && enters().size == 2 }, s.host.logs().takeLast(10).toString())
            assertEquals(0, s.link.writes.count { it.kind == "create-layout" })
        } finally {
            s.core.close()
        }
    }

    @Test
    fun aLinkTheSystemWouldKeepIsHungUpByTheGlassesOnDisconnect() {
        val s = Session()
        s.core.setRequiredFirmwareRevision(45)
        s.link.firmwareExtension = "Faceclaw/45"
        s.link.keepsLink = true
        s.startAndAwaitLayout()
        s.core.disconnect()
        // Both arms are asked, right first, after the cleanup message and before the local disconnect.
        assertEquals(listOf(RIGHT, LEFT), s.link.releases.map { it.address })
        for (release in s.link.releases) {
            assertEquals(BleProtocol.WRITE_CHAR_UUID, release.characteristicUuid)
            assertContentEquals(hex("414e010301000000"), release.request)
            assertEquals(1, release.cleanupsWritten)
            assertEquals(0, release.disconnects)
        }
        assertEquals(listOf(RIGHT, LEFT), s.link.disconnected)
        // close() runs disconnect() again; the glasses are not asked twice.
        s.core.close()
        assertEquals(2, s.link.releases.size)
    }

    @Test
    fun armsNeverIdentifiedAsRunningFaceclawsFirmwareAreNotAskedToHangUp() {
        val s = Session()
        s.link.keepsLink = true
        s.startAndAwaitLayout()
        s.core.close()
        assertEquals(0, s.link.releases.size)
        assertEquals(listOf(RIGHT, LEFT), s.link.disconnected.take(2))
        assertTrue(s.host.hasLog("not asking the right arm to hang up (needs Faceclaw's firmware, it reports nothing)"), s.host.logs().takeLast(10).toString())
    }

    @Test
    fun aLinkThatDropsOnDisconnectIsNotAskedToHangUp() {
        val s = Session()
        s.core.setRequiredFirmwareRevision(45)
        s.link.firmwareExtension = "Faceclaw/45"
        s.startAndAwaitLayout()
        s.core.close()
        assertEquals(0, s.link.releases.size)
        assertEquals(listOf(RIGHT, LEFT), s.link.disconnected.take(2))
    }

    @Test
    fun anArmAFailedSessionAlreadyLetGoOfIsStillAskedToHangUp() {
        val s = Session()
        s.core.setRequiredFirmwareRevision(45)
        s.link.firmwareExtension = "Faceclaw/45"
        s.link.keepsLink = true
        s.startAndAwaitLayout()
        // The session fails and cancels both arms; the user disconnects before the redial.
        s.core.handleTransportFailure("test drop")
        assertTrue(waitUntil(5_000) { !s.layoutCreated() })
        assertFalse(s.link.isConnected(RIGHT) || s.link.isConnected(LEFT))
        s.core.close()
        assertEquals(listOf(RIGHT, LEFT), s.link.releases.map { it.address })
    }

    @Test
    fun firmwareCompatibilityFollowsTheRevisionString() {
        fun info(extension: String) = BleProtocol.FirmwareInfo(STOCK_VERSION, STOCK_VERSION, extension)
        assertEquals(-1, info("").faceclawRevision())
        assertEquals(-1, info("EVENCFW/22 img640").faceclawRevision())
        assertEquals(-1, info("Faceclaw/abc").faceclawRevision())
        assertEquals(-1, info("OtherCFW/36").faceclawRevision())
        assertEquals(36, info(" Faceclaw/36 ").faceclawRevision())
        assertFalse(info("").isCompatible(36))
        assertFalse(info("Faceclaw/35").isCompatible(36))
        assertTrue(info("Faceclaw/36").isCompatible(36))
        assertTrue(info("Faceclaw/40").isCompatible(36))
        assertTrue(info("Faceclaw/1").isCompatible(0))
        assertFalse(info("EVENCFW/22").isCompatible(0))
    }

    @Test
    fun caseInfoQueryMatchesTheEvenAppAndRepliesParse() {
        // commandId=CASE_INFO, magicRandom=42, empty caseInfo.
        assertContentEquals(hex("0801102a1a00"), BleProtocol.buildCaseInfoQuery(42))
        // Through a real frame, so the trailing CRC is present as it is on the wire.
        fun parse(pb: ByteArray) = BleProtocol.parseCaseInfo(
            BleProtocol.parseFrame(BleProtocol.framePb(pb, BleProtocol.SID_GLASSES_CASE, 0x00, 3)[0]).pb)
        val full = parse(casePackage(7, caseInfoBody(64, charge = 1, lid = 1, inCase = 1)))!!
        assertEquals(BleProtocol.CaseInfoSnapshot(64, 1, 1, 1, 0), full)
        assertTrue(full.hasLevel() && full.isDocked() && full.isCaseCharging())
        assertFalse(parse(casePackage(7, caseInfoBody(80, error = 7)))!!.hasLevel())
        // An empty caseInfo is a reading: not docked, no level.
        val out = parse(casePackage(7, ByteArray(0)))!!
        assertEquals(BleProtocol.CaseInfoSnapshot(-1, 0, 0, 0, 0), out)
        assertFalse(out.isDocked() || out.hasLevel())
        // No caseInfo at all, or another command, is not.
        assertEquals(null, parse(casePackage(7, null)))
        assertEquals(null, parse(BleProtocol.encodeVarintField(2, 7) + BleProtocol.encodeBytesField(3, caseInfoBody(50))))
        assertEquals(null, BleProtocol.parseCaseInfo(null))
        // Captured from G2 2.3.0.24 / Faceclaw/38 (CRC stripped). Out of the case the reply is empty;
        // docking pushes inCase alone (proto3 dropped soc: no level, not 0%), then the level.
        assertEquals(out, parse(hex("08011086011a00")))
        val docked = parse(hex("08011a022001"))!!
        assertEquals(BleProtocol.CaseInfoSnapshot(-1, 0, 0, 1, 0), docked)
        assertTrue(docked.isDocked())
        assertFalse(docked.hasLevel())
        assertEquals(BleProtocol.CaseInfoSnapshot(88, 0, 0, 1, 0), parse(hex("080110011a0408582001")))
    }

    @Test
    fun theCaseIsReadAfterTheLayoutAndOnDockingThenPushesCarryIt() {
        val s = Session()
        try {
            // Out of the case the session-start read answers with an empty caseInfo,
            // which reports "not docked" once.
            s.link.caseInfo = ByteArray(0)
            s.startAndAwaitLayout()
            fun queries() = s.link.writes.filter { it.kind == "case-info" }
            assertTrue(waitUntil(5_000) { queries().size == 1 })
            assertTrue(waitUntil(5_000) { s.listener.cases.isNotEmpty() })
            assertEquals(listOf("-1/0/out"), s.listener.cases)
            // It waits for the layout, so a firmware that ignores it can't delay the first frame.
            assertTrue(s.link.writes.indexOf(queries()[0]) > s.link.writes.indexOfFirst { it.kind == "create-layout" })
            s.link.caseInfo = caseInfoBody(64, charge = 1, inCase = 1)
            s.core.monitor.withLock { s.core.updateChargingModeLocked(true, 80) }
            s.core.interruptibleSleep.interrupt()
            assertTrue(waitUntil(5_000) { s.listener.cases.size == 2 }, s.host.logs().takeLast(10).toString())
            assertEquals("64/1/docked", s.listener.cases.last())
            assertEquals(listOf(RIGHT, RIGHT), queries().map { it.address })
            // Pushes (flag 0x01, the glasses' own magic) update it without being taken for acks.
            fun push(info: ByteArray) = s.core.onNotification(RIGHT, BleProtocol.NOTIFY_CHAR_UUID,
                BleProtocol.framePb(casePackage(200, info), BleProtocol.SID_GLASSES_CASE, BleProtocol.FLAG_NOTIFY, 99)[0])
            push(caseInfoBody(63, lid = 1, inCase = 1))
            assertEquals("63/0/docked", s.listener.cases.last())
            // Unchanged level and charge, docked with no level yet, or a failed read: nothing to report.
            push(caseInfoBody(63, inCase = 1))
            push(caseInfoBody(0, inCase = 1))
            push(caseInfoBody(70, inCase = 1, error = 3))
            assertEquals(3, s.listener.cases.size)
            assertFalse(s.host.hasLog("unexpected"), s.host.logs().filter { it.contains("unexpected") }.toString())
            // Later charging-mode battery polls do not read the case again.
            s.platform.offsetMs += 2L * ConnectionOptions.CHARGING_BATTERY_POLL_MS
            s.core.interruptibleSleep.interrupt()
            sleepMs(300)
            assertEquals(2, queries().size)
            // Leaving the case is reported even with the same level, and without one.
            push(caseInfoBody(63))
            assertEquals("63/0/out", s.listener.cases.last())
            push(ByteArray(0))
            assertEquals("-1/0/out", s.listener.cases.last())
            push(ByteArray(0))
            assertEquals(5, s.listener.cases.size)
        } finally {
            s.core.close()
        }
    }

    @Test
    fun dockingReadsTheBatteryEvenWithTheDisplaySuspended() {
        val s = Session()
        s.link.caseInfo = ByteArray(0)
        try {
            s.startAndAwaitLayout()
            assertTrue(waitUntil(5_000) { s.listener.cases == listOf("-1/0/out") }, s.listener.cases.toString())
            // Off the face the display is suspended, which stops the regular battery poll.
            s.core.monitor.withLock { s.core.shutdownRequested = true }
            fun batteryQueries() = s.link.writes.count { it.kind == "battery" }
            val before = batteryQueries()
            val wait = ConnectionOptions.DOCKED_BATTERY_CHECK_DELAY_MS + 1_000L
            s.platform.offsetMs += wait
            s.core.interruptibleSleep.interrupt()
            sleepMs(300)
            assertEquals(before, batteryQueries())
            // Docking: the case push schedules a battery read a few seconds later.
            s.core.onNotification(RIGHT, BleProtocol.NOTIFY_CHAR_UUID, BleProtocol.framePb(
                casePackage(200, caseInfoBody(98, inCase = 1)), BleProtocol.SID_GLASSES_CASE, BleProtocol.FLAG_NOTIFY, 99)[0])
            assertEquals("98/0/docked", s.listener.cases.last())
            s.core.interruptibleSleep.interrupt()
            sleepMs(300)
            assertEquals(before, batteryQueries(), "not before the delay")
            s.platform.offsetMs += wait
            s.core.interruptibleSleep.interrupt()
            assertTrue(waitUntil(5_000) { batteryQueries() == before + 1 }, s.host.logs().takeLast(10).toString())
            // It reads once; the docking push is not repeated for later level changes.
            s.core.onNotification(RIGHT, BleProtocol.NOTIFY_CHAR_UUID, BleProtocol.framePb(
                casePackage(201, caseInfoBody(97, inCase = 1)), BleProtocol.SID_GLASSES_CASE, BleProtocol.FLAG_NOTIFY, 100)[0])
            s.platform.offsetMs += wait
            s.core.interruptibleSleep.interrupt()
            sleepMs(300)
            assertEquals(before + 1, batteryQueries())
        } finally {
            s.core.close()
        }
    }

    @Test
    fun glassesChargingAtConnectReadTheCaseOnce() {
        val s = Session()
        s.link.headsetCharging = true
        s.link.caseInfo = caseInfoBody(90, charge = 1, lid = 1, inCase = 1)
        try {
            assertTrue(s.core.start())
            assertTrue(waitUntil(5_000) { s.listener.cases.isNotEmpty() }, s.host.logs().takeLast(10).toString())
            assertEquals(listOf("90/1/docked"), s.listener.cases)
            // Charging mode skips the layout, and with it the session-start read;
            // the charging-mode read is the only one.
            s.platform.offsetMs += 2L * ConnectionOptions.CHARGING_BATTERY_POLL_MS
            s.core.interruptibleSleep.interrupt()
            sleepMs(300)
            assertEquals(1, s.link.writes.count { it.kind == "case-info" })
            assertEquals(0, s.link.writes.count { it.kind == "create-layout" })
            assertFalse(s.host.hasLog("late ACK"), s.host.logs().filter { it.contains("late ACK") }.toString())
        } finally {
            s.core.close()
        }
    }

    private fun silentPush(s: Session, silent: Int) {
        val pb = BleProtocol.encodeVarintField(1, 3) + BleProtocol.encodeVarintField(2, 0) +
            BleProtocol.encodeBytesField(5, BleProtocol.encodeVarintField(2, silent))
        s.core.onNotification(RIGHT, BleProtocol.NOTIFY_CHAR_UUID,
            BleProtocol.framePb(pb, BleProtocol.SID_UI_SETTING, BleProtocol.FLAG_NOTIFY, 9)[0])
    }

    private fun pageEntries(s: Session) = s.link.writes.count { it.kind == "enter-evenhub" }

    /** A session with Faceclaw's firmware whose page is up and drawn. */
    private fun sessionWithPage(): Session {
        val s = Session()
        s.core.setRequiredFirmwareRevision(45)
        s.link.firmwareExtension = "Faceclaw/45"
        s.core.configureCompositorScreen(64, 32)
        s.core.configureSurface("s", 0, 0, 64, 32, 0, SurfaceCompositor.TRANSPARENCY_OPAQUE)
        s.startAndAwaitLayout()
        s.submitFrame(7, 0x40, 1)
        assertTrue(waitUntil(5_000) { s.displayedMatchesDesired() }, s.host.logs().takeLast(10).toString())
        return s
    }

    private fun readSettings(s: Session) {
        val reads = s.link.writes.count { it.kind == "battery" }
        s.core.monitor.withLock {
            s.core.lastBatteryRefreshAtMs = 0L
            s.core.lastConnectionOrInputAtMs = 0L // reads wait for a pause in the input
        }
        s.core.interruptibleSleep.interrupt()
        assertTrue(waitUntil(3_000) { s.link.writes.count { it.kind == "battery" } > reads })
        sleepMs(200)
    }

    @Test
    fun leavingSilentModeOpensThePageAgain() {
        val s = sessionWithPage()
        try {
            silentPush(s, 0)
            sleepMs(300)
            assertEquals(1, pageEntries(s), "silent mode was not on")
            silentPush(s, 1)
            sleepMs(300)
            assertEquals(1, pageEntries(s), "silent mode refuses launches")
            silentPush(s, 0)
            assertTrue(waitUntil(5_000) { pageEntries(s) == 2 && s.displayedMatchesDesired() }, s.host.logs().takeLast(20).toString())
        } finally { s.core.close() }
    }

    @Test
    fun silentModeCommandCarriesTheSwitch() {
        for ((silent, switch) in listOf(true to 1, false to 0)) {
            val body = BleProtocol.readFieldBytes(BleProtocol.buildSetSilentMode(7, silent), 3)!!
            assertEquals(switch, BleProtocol.readVarintFieldValue(BleProtocol.readFieldBytes(body, 6)!!, 1, -1))
        }
        val s = sessionWithPage()
        try {
            s.core.setSilentMode(false)
            assertTrue(waitUntil(3_000) { s.link.writes.any { it.kind == "silent-mode-control" && it.sid == BleProtocol.SID_UI_SETTING } })
        } finally { s.core.close() }
    }

    @Test
    fun silentModeCommandWaitsForNoSession() {
        val s = Session()
        try {
            s.core.setSilentMode(false)
            assertTrue(s.host.hasLog("skip silent mode"))
        } finally { s.core.close() }
    }

    @Test
    fun aSettingsReadWhileTheGlassesEnterSilentModeDoesNotEndIt() {
        val s = sessionWithPage()
        try {
            s.link.silent = 0
            silentPush(s, 1)
            readSettings(s)
            assertEquals(1, s.core.silentMode, "their page about it is still up")
            // They are in it now: from here on a read says what is so.
            silentPush(s, 1)
            readSettings(s)
            assertEquals(0, s.core.silentMode)
        } finally { s.core.close() }
    }

    @Test
    fun aReadEndsSilentModeWhenItsEndWasNotReported() {
        val s = sessionWithPage()
        try {
            silentPush(s, 1)
            silentPush(s, 1)
            s.link.silent = 0
            s.core.setSilentMode(false)
            sleepMs(300)
            assertEquals(1, s.core.silentMode, "they get the time to say so themselves")
            s.platform.offsetMs += GlassesSessionCore.SILENT_LEAVE_MS + 100L
            s.core.setSilentMode(false)
            assertTrue(waitUntil(5_000) { s.core.silentMode == 0 && pageEntries(s) == 2 }, s.host.logs().takeLast(20).toString())
        } finally { s.core.close() }
    }

    @Test
    fun keyboardControlsGoToTheRightArmAndKeyboardRecordsReachTheirListenerOnly() {
        val s = Session()
        val records = ArrayList<ByteArray>()
        val lock = s.platform.createLock()
        val listener = object : FaceclawKeyboardEventListener {
            override fun onKeyboardEvent(body: ByteArray?) { lock.withLock { records.add(body!!) } }
        }
        s.core.addKeyboardEventListener(listener)
        // ['K','B',1,QUERY, request 7, epoch 0]
        val control = byteArrayOf(75, 66, 1, 0, 7, 0, 0, 0)
        try {
            assertFalse(s.core.sendFaceclawKeyboardControl(control, "query"), "refused before the session is up")
            s.startAndAwaitLayout()
            assertFalse(s.core.sendFaceclawKeyboardControl(null, "none"))
            assertFalse(s.core.sendFaceclawKeyboardControl(byteArrayOf(75, 66, 1), "short"))
            assertTrue(s.core.sendFaceclawKeyboardControl(control, "query"))
            fun controls() = s.link.writes.filter { it.sid == BleProtocol.SID_UI_SETTING && it.pb.containsSequence(control) }
            assertTrue(waitUntil(5_000) { controls().isNotEmpty() })
            // One copy, down the right arm: a second one would run the control twice.
            assertEquals(listOf(RIGHT), controls().map { it.address })
            assertContentEquals(
                BleProtocol.encodeVarintField(1, 1) + BleProtocol.encodeVarintField(2, 0) +
                    BleProtocol.encodeBytesField(BleProtocol.FACECLAW_KEYBOARD_CONTROL_FIELD, control),
                controls().single().pb,
            )

            // A field-131 record: ['K','B',1,STATUS, seq 1, epoch 0, request 7, ...] with a 10-byte body.
            val record = byteArrayOf(75, 66, 1, 1, 1, 0, 0, 0, 0, 0, 7, 0, 0, 0, 0, 0, 10, 0, 0, 0, 1, 2, 3, 4) + ByteArray(10)
            fun push(address: String, body: ByteArray, flag: Int) = s.core.onNotification(address, BleProtocol.NOTIFY_CHAR_UUID,
                BleProtocol.framePb(
                    BleProtocol.encodeVarintField(1, 3) + BleProtocol.encodeVarintField(2, 0) +
                        BleProtocol.encodeBytesField(BleProtocol.FACECLAW_KEYBOARD_EVENT_FIELD, body),
                    BleProtocol.SID_UI_SETTING, flag, 33)[0])
            val eventsBefore = s.listener.events.size
            val activityBefore = s.core.monitor.withLock { s.core.lastConnectionOrInputAtMs }
            s.platform.offsetMs += 5_000
            push(RIGHT, record, BleProtocol.FLAG_NOTIFY)
            // Whichever temple hosts the keyboard reports it, and the flag doesn't matter.
            push(LEFT, record, BleProtocol.FLAG_REQUEST)
            assertEquals(2, lock.withLock { records.size })
            assertContentEquals(record, lock.withLock { records[0] })
            // Not glasses input, not user activity, and not an ACK for anything.
            assertEquals(eventsBefore, s.listener.events.size)
            assertEquals(activityBefore, s.core.monitor.withLock { s.core.lastConnectionOrInputAtMs })
            assertFalse(s.host.hasLog("unexpected ack"), s.host.logs().takeLast(5).toString())
            // Too short to hold the fixed header, or not a keyboard record: left to the normal path.
            push(RIGHT, record.copyOf(23), BleProtocol.FLAG_NOTIFY)
            push(RIGHT, byteArrayOf(77, 67) + ByteArray(30), BleProtocol.FLAG_NOTIFY)
            assertEquals(2, lock.withLock { records.size })
            s.core.removeKeyboardEventListener(listener)
            push(RIGHT, record, BleProtocol.FLAG_NOTIFY)
            assertEquals(2, lock.withLock { records.size })
        } finally {
            s.core.close()
        }
    }

    private class Packets : FaceclawAudioPacketListener {
        @Volatile var count = 0

        override fun onAudioPacket(data: ByteArray?, arm: String?, arrivalMs: Long) {
            count++
        }
    }

    private fun micWrites(s: Session, label: String) = s.link.writes.filter { it.kind == MessageBuilder.AUDIO_CONTROL_KIND && it.label == label }

    @Test
    fun aMicDisableIsNotSentOnceThePageIsGoneAndAnotherCapturesStreamIsLeftAlone() {
        val s = Session()
        s.startAndAwaitLayout()
        try {
            val first = Packets()
            assertTrue(s.core.startG2AudioCapture(first))
            assertTrue(s.core.isAudioCaptureActive())
            // A capture that was replaced can't take the stream from the one that replaced it.
            val second = Packets()
            assertTrue(s.core.startG2AudioCapture(second))
            s.core.stopG2AudioCapture(first)
            assertTrue(s.core.isAudioCaptureActive())
            assertEquals(0, micWrites(s, "G2 mic disable").size)
            s.core.onNotification(LEFT, BleProtocol.RENDER_NOTIFY_UUID, ByteArray(205))
            assertEquals(1, second.count)
            assertEquals(0, first.count)

            // The suspend ends the page and the enable with it: nothing would answer a disable.
            assertTrue(s.core.suspendEvenHubSession())
            assertFalse(s.core.isAudioCaptureActive())
            val startedAt = s.platform.elapsedRealtimeMs()
            s.core.stopG2AudioCapture(second)
            assertTrue(s.platform.elapsedRealtimeMs() - startedAt < 1000, "the stop waited on an acknowledgement")
            assertEquals(0, micWrites(s, "G2 mic disable").size)
            assertTrue(s.host.hasLog("skip G2 mic disable; no EvenHub page"))
            assertTrue(s.core.isSessionReady())
        } finally { s.core.close() }
    }

    @Test
    fun aMicDisableThatGoesUnansweredLeavesTheSessionUp() {
        val s = Session()
        s.startAndAwaitLayout()
        try {
            assertTrue(s.core.startG2AudioCapture(Packets()))
            val connects = s.link.connects
            s.link.muted.add(MessageBuilder.AUDIO_CONTROL_KIND)
            val stopped = Latch(1, s.platform)
            startThread("test-mic-stop", true) {
                s.core.stopG2AudioCapture()
                stopped.countDown()
            }
            assertTrue(waitUntil(5_000) { micWrites(s, "G2 mic disable").isNotEmpty() })
            s.platform.offsetMs += 10_000
            s.core.interruptibleSleep.interrupt()
            assertTrue(stopped.await(5_000))
            assertTrue(waitUntil(5_000) { s.host.hasLog("G2 mic disable went unanswered") }, s.host.logs().takeLast(20).toString())
            assertFalse(s.host.hasLog("Transport failure"), s.host.logs().takeLast(20).toString())
            assertTrue(s.core.isSessionReady())
            assertEquals(connects, s.link.connects)
        } finally { s.core.close() }
    }

    @Test
    fun anUnansweredMicEnableStillReconnects() {
        val s = Session()
        s.startAndAwaitLayout()
        try {
            s.link.muted.add(MessageBuilder.AUDIO_CONTROL_KIND)
            val refused = Latch(1, s.platform)
            startThread("test-mic-start", true) {
                if (!s.core.startG2AudioCapture(Packets())) refused.countDown()
            }
            assertTrue(waitUntil(5_000) { micWrites(s, "G2 mic enable").isNotEmpty() })
            s.platform.offsetMs += 10_000
            s.core.interruptibleSleep.interrupt()
            assertTrue(refused.await(5_000))
            assertTrue(waitUntil(5_000) { s.host.hasLog("Transport failure: audio control ack timeout") }, s.host.logs().takeLast(20).toString())
        } finally { s.core.close() }
    }

    @Test
    fun aPageThatEndsOnItsOwnTakesTheMicEnableWithIt() {
        val s = Session()
        s.startAndAwaitLayout()
        try {
            val packets = Packets()
            assertTrue(s.core.startG2AudioCapture(packets))
            val exit = BleProtocol.encodeVarintField(1, 2) + BleProtocol.encodeBytesField(13,
                BleProtocol.encodeBytesField(3, BleProtocol.encodeVarintField(1, BleProtocol.EVENT_SYSTEM_EXIT)))
            s.core.onNotification(RIGHT, BleProtocol.NOTIFY_CHAR_UUID,
                BleProtocol.framePb(exit, BleProtocol.SID_EVENHUB, BleProtocol.FLAG_NOTIFY, 11)[0])
            assertFalse(s.core.isAudioCaptureActive())
            // The session puts the page back; the capture has to ask for the mic again.
            assertTrue(waitUntil(5_000) { s.layoutCreated() })
            assertFalse(s.core.isAudioCaptureActive())
            assertTrue(s.core.startG2AudioCapture(packets))
            assertTrue(s.core.isAudioCaptureActive())
        } finally { s.core.close() }
    }

    @Test
    fun theMicEnableGoesOutBehindAMicControlStopThatWasQueuedFirst() {
        val s = Session()
        s.startAndAwaitLayout()
        try {
            val stop = MicArrayProtocol.control(MicArrayProtocol.OP_STOP)
            fun stopWrites() = s.link.writes.filter { it.sid == BleProtocol.SID_UI_SETTING && it.pb.containsSequence(stop) }
            // Hold the link so the left temple's STOP is still queued when the enable is.
            assertTrue(waitUntil(5_000) { s.core.monitor.withLock { s.core.pendingMessages.isEmpty() && s.core.inFlightMessages.isEmpty() } })
            val hold = Latch(1, s.platform)
            s.link.hold = hold
            val heldBefore = s.link.held
            assertTrue(s.core.sendFaceclawMicControl(stop, "stop", true, true))
            assertTrue(waitUntil(5_000) { s.link.held > heldBefore })
            val enabled = Latch(1, s.platform)
            startThread("test-mic-start", true) {
                if (s.core.startG2AudioCapture(Packets())) enabled.countDown()
            }
            assertTrue(waitUntil(5_000) {
                s.core.monitor.withLock { s.core.pendingMessages.any { it.kind == MessageBuilder.AUDIO_CONTROL_KIND } }
            })
            s.link.hold = null
            hold.countDown()
            assertTrue(enabled.await(5_000), s.host.logs().takeLast(20).toString())
            val writes = s.link.writes
            val lastStop = writes.indexOfLast { it.sid == BleProtocol.SID_UI_SETTING && it.pb.containsSequence(stop) }
            val enable = writes.indexOfFirst { it.kind == MessageBuilder.AUDIO_CONTROL_KIND && it.label == "G2 mic enable" }
            assertEquals(setOf(RIGHT, LEFT), stopWrites().map { it.address }.toSet())
            assertTrue(lastStop in 0 until enable, "stop at $lastStop, enable at $enable")
        } finally { s.core.close() }
    }
}
