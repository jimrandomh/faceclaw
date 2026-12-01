package com.faceclaw.app

import kotlin.concurrent.Volatile
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

private const val IO = "00:6A:5E:5F:33:C2"
private const val RING = "FF:AA:F1:F6:7E:28"
private val PHONE_ID = byteArrayOf(1, 2, 3, 4, 5, 6)

private class IoClock(private val base: ProtocolPlatform) : ProtocolPlatform by base {
    @Volatile var offsetMs = 0L

    override fun elapsedRealtimeMs(): Long = base.elapsedRealtimeMs() + offsetMs
}

private fun awaitTrue(timeoutMs: Long, condition: () -> Boolean): Boolean {
    val platform = testPlatform()
    val deadline = platform.elapsedRealtimeMs() + timeoutMs
    while (platform.elapsedRealtimeMs() < deadline) {
        if (condition()) return true
        sleepMs(10)
    }
    return condition()
}

/**
 * A RayNeo iO running faceclaw-rayneo-cfw, as the phone sees it over GATT: answers the
 * handshake, guest auth, launcher status, OS version, QUERY and page controls, reassembles
 * and inflates CFW records, and ACKs each lens of every record whose CRC checks out.
 */
private class FakeIoGlasses(platform: ProtocolPlatform) : SessionLink {
    lateinit var core: GlassesSessionCore
    private val lock = platform.createLock()
    val glassesId = byteArrayOf(0x00, 0x6a, 0x5e, 0x5f, 0x33, 0xc2.toByte())
    /** The phone id the glasses accept; null = pairing mode (they bind to the next one). */
    @Volatile var boundTo: ByteArray? = null
    @Volatile var faceclaw = true
    /** Firmware with message 30 and the light sensor (IDENT's features string). */
    @Volatile var brightnessFirmware = false
    /** Firmware whose page can sleep (CTRL_PAGE_SLEEP, FaceclawCFW-IO/18). */
    @Volatile var sleepFirmware = false
    @Volatile var pageOpen = false
    /** The open page sleeps: as the firmware, until a wake, a PAGE_OPEN, a close or a visible brightness. */
    @Volatile var pageAsleep = false
    /** What the phone asked of the page's sleep (CTRL_PAGE_SLEEP arguments), in order. */
    private val sleepArgsList = ArrayList<Int>()
    val sleepArgs: List<Int> get() = lock.withLock { sleepArgsList.toList() }
    /** Controls ("ctrl:<n>") and accepted messages ("msg:<type>") in the order they arrived. */
    private val orderList = ArrayList<String>()
    val order: List<String> get() = lock.withLock { orderList.toList() }
    @Volatile var hangUps = 0
    private val controlsList = ArrayList<Int>()
    /** What the phone asked of the heading stream (CTRL_COMPASS arguments), in order. */
    private val compassArgsList = ArrayList<Int>()
    val compassArgs: List<Int> get() = lock.withLock { compassArgsList.toList() }
    /** The modes among them, leaving out the requests that only forget the calibration. */
    val compassModes: List<Int> get() = compassArgs.filter { it and RayNeoIoProtocol.COMPASS_ARG_FORGET == 0 }
    /** The sensor hub's stream did not start: no heading follows a start. */
    @Volatile var compassSilent = false

    /** COMPASS as the firmware sends it when the heading has moved. */
    fun heading(deciDegrees: Int, accuracy: Int) =
        notify(0xf0, byteArrayOf(0x1b, deciDegrees.toByte(), (deciDegrees ushr 8).toByte(), accuracy.toByte()))
    private val messagesList = ArrayList<ByteArray>()
    private val launcherList = ArrayList<String>()
    val launcher: List<String> get() = lock.withLock { launcherList.toList() }
    /** Voice-channel (business 13) messages from the phone: type to JSON. */
    private val voiceList = ArrayList<Pair<Int, String>>()
    val voice: List<Pair<Int, String>> get() = lock.withLock { voiceList.toList() }

    /** A voice-channel message from the glasses. */
    fun voiceNotify(type: Int, json: String = "{}", binary: ByteArray? = null) =
        notify(13, RayNeoIoProtocol.encodeEnvelope(RayNeoIoProtocol.Envelope(type, json, binary)))
    private val records = ArrayList<ByteArray>()
    private var current = ByteArray(0)
    private val inbound = RayNeoIoProtocol.FrameReassembler()
    private var number = 1

    val controls: List<Int> get() = lock.withLock { controlsList.toList() }
    val messages: List<ByteArray> get() = lock.withLock { messagesList.toList() }
    /** Writes to the R1 on [RING] (characteristic, bytes), and the CCCDs the session enabled on it. */
    private val ringWritesList = ArrayList<Pair<String, ByteArray>>()
    private val ringCccdsList = ArrayList<String>()
    val ringWrites: List<Pair<String, ByteArray>> get() = lock.withLock { ringWritesList.toList() }
    val ringCccds: List<String> get() = lock.withLock { ringCccdsList.toList() }

    /** A notification from the R1, as its link delivers it. */
    fun ringNotify(characteristicUuid: String, data: ByteArray) = core.onNotification(RING, characteristicUuid, data)

    fun notify(business: Int, payload: ByteArray) {
        val frame = lock.withLock { RayNeoIoProtocol.encodeFrame(number++, business, payload) }
        core.onNotification(IO, RayNeoIoBle.NOTIFY_CHAR_UUID, frame)
    }

    fun page(state: Int, reason: Int) = notify(0xf0, byteArrayOf(0x13, state.toByte(), reason.toByte()))

    override fun connect(address: String, timeoutMs: Int): Boolean = true

    override fun isConnected(address: String): Boolean = true

    override fun requestHighPriority(address: String) {}

    override fun requestMtu(address: String, mtu: Int, timeoutMs: Int): Boolean = true

    override fun negotiatedMtu(address: String): Int = 185

    override fun discoverServices(address: String, timeoutMs: Int): Boolean = true

    override fun enableNotifications(address: String, characteristicUuid: String, enable: Boolean, timeoutMs: Int): Boolean {
        if (address == RING) {
            lock.withLock { ringCccdsList.add(characteristicUuid) }
            return true
        }
        return characteristicUuid == RayNeoIoBle.NOTIFY_CHAR_UUID
    }

    override fun writeFrames(address: String, characteristicUuid: String, frames: List<ByteArray>, mode: GattWriteMode, timeoutMs: Int): Boolean {
        if (address == RING) {
            lock.withLock { for (frame in frames) ringWritesList.add(characteristicUuid to frame) }
            return true
        }
        assertEquals(RayNeoIoBle.WRITE_CHAR_UUID, characteristicUuid)
        assertTrue(frames.all { it.size <= 185 - 3 }, "writes must fit the MTU")
        val decoded = lock.withLock { frames.flatMap { inbound.ingest(it) } }
        for (frame in decoded) handle(frame)
        return true
    }

    private fun handle(frame: RayNeoIoProtocol.Frame) {
        val p = frame.payload
        when (frame.business) {
            0x10 -> {
                val tlvs = RayNeoIoProtocol.decodeTlvs(p)!!
                val version = tlvs.firstOrNull { it.tag == 0x11 }
                val auth = tlvs.firstOrNull { it.tag == 0x18 }
                if (version != null) {
                    val phone = RayNeoIoProtocol.decodeTlvs(version.value)!!.first { it.tag == 0x11 }.value
                    val bound = boundTo
                    if (bound != null && !bound.contentEquals(phone)) {
                        hangUps++
                        core.onConnectionStateChange(IO, false)
                        return
                    }
                    notify(0x10, RayNeoIoProtocol.tlv(0x11, RayNeoIoProtocol.tlv(0x10, byteArrayOf(2)) +
                        RayNeoIoProtocol.tlv(0x11, glassesId) + RayNeoIoProtocol.tlv(0x14, "006A5E5F33C2229".encodeToByteArray())))
                } else if (auth != null) {
                    val fields = RayNeoIoProtocol.decodeTlvs(auth.value)!!
                    val phoneRandom = fields.first { it.tag == 0x10 }.value
                    val phone = PHONE_ID
                    assertTrue(RayNeoIoProtocol.authProof(phoneRandom, phone, glassesId).contentEquals(fields.first { it.tag == 0x11 }.value))
                    boundTo = phone
                    val random = byteArrayOf(9, 8, 7, 6)
                    notify(0x10, RayNeoIoProtocol.tlv(0x19, RayNeoIoProtocol.tlv(0x10, random) +
                        RayNeoIoProtocol.tlv(0x11, RayNeoIoProtocol.authProof(random, phone, glassesId))))
                }
            }
            15 -> {
                lock.withLock { launcherList.add(RayNeoIoProtocol.decodeEnvelope(p)!!.json) }
                notify(15, RayNeoIoProtocol.encodeEnvelope(RayNeoIoProtocol.Envelope(1,
                """{"generalStatus":{"battery":77,"isCharging":false}}""", sequence = RayNeoIoProtocol.decodeEnvelope(p)!!.sequence, mode = 2)))
            }
            9 -> notify(9, RayNeoIoProtocol.encodeEnvelope(RayNeoIoProtocol.Envelope(1, """{"OsVersion":"Strix OS 1.0.4.12"}""")))
            13 -> {
                val envelope = RayNeoIoProtocol.decodeEnvelope(p)!!
                lock.withLock { voiceList.add(envelope.type to envelope.json) }
            }
            0xf0 -> cfw(p)
        }
    }

    private fun cfw(p: ByteArray) {
        val opt = p[0].toInt() and 255
        val stream = p[1].toInt() and 255
        if (opt and RayNeoIoProtocol.OPT_CONTROL != 0) {
            val ctrl = p[2].toInt() and 255
            lock.withLock {
                controlsList.add(ctrl)
                orderList.add("ctrl:$ctrl" + (if (p.size > 3) ":" + (p[3].toInt() and 255) else ""))
            }
            val asleepReason = RayNeoIoProtocol.PAGE_REASON_ASLEEP
            when (ctrl) {
                RayNeoIoProtocol.CTRL_QUERY -> if (faceclaw) notify(0xf0, ident())
                RayNeoIoProtocol.CTRL_PAGE_OPEN -> { pageOpen = true; pageAsleep = false; page(1, 0) }
                // the firmware's keepalive renews an open page only, and says whether it sleeps
                RayNeoIoProtocol.CTRL_KEEPALIVE -> if (sleepFirmware) {
                    if (pageOpen) page(1, if (pageAsleep) asleepReason else 0)
                } else { pageOpen = true; page(1, 0) }
                RayNeoIoProtocol.CTRL_PAGE_CLOSE -> { pageOpen = false; pageAsleep = false; page(0, 0) }
                RayNeoIoProtocol.CTRL_PAGE_SLEEP -> if (sleepFirmware) {
                    val arg = p[3].toInt() and 255
                    lock.withLock { sleepArgsList.add(arg) }
                    if (!pageOpen) page(0, 0)
                    else {
                        pageAsleep = arg != RayNeoIoProtocol.PAGE_SLEEP_ARG_WAKE
                        page(1, if (pageAsleep) asleepReason else 0)
                    }
                }
                RayNeoIoProtocol.CTRL_COMPASS -> {
                    val arg = p[3].toInt() and 255
                    lock.withLock { compassArgsList.add(arg) }
                    // A started stream reports where the wearer faces at once; so does one that forgot its offset.
                    if (arg and 3 == RayNeoIoProtocol.COMPASS_MODE_HEADINGS && !compassSilent) heading(900, 0)
                }
            }
            return
        }
        val complete = lock.withLock {
            if (opt and RayNeoIoProtocol.OPT_RESET != 0) current = ByteArray(0)
            current += p.copyOfRange(2, p.size)
            val len = if (current.size >= 5) (current[1].toInt() and 255) or ((current[2].toInt() and 255) shl 8) else -1
            if (len >= 0 && current.size == 5 + len) current.also { records.add(it); current = ByteArray(0) } else null
        } ?: return
        val message = lock.withLock { inflateRecords(records).last() }
        val crc = (complete[3].toInt() and 255) or ((complete[4].toInt() and 255) shl 8)
        val type = message[0].toInt() and 255
        val ok = pageOpen && CfwTransport.crc(message) == crc &&
            (ioSupportsCfwType(type) || (brightnessFirmware && (type == CFW_MSG_BRIGHTNESS || type == CFW_MSG_AMBIENT_LIGHT)))
        if (ok) lock.withLock {
            messagesList.add(message)
            orderList.add("msg:$type")
        }
        // a display meant to be seen is not asleep (bright.c)
        if (ok && type == CFW_MSG_BRIGHTNESS && message.size >= 4 && message[3].toInt() == 1) pageAsleep = false
        for (lens in 1..2) {
            notify(0xf0, byteArrayOf(if (ok) 1 else 3, stream.toByte(), 0, 0, lens.toByte(),
                message.size.toByte(), (message.size ushr 8).toByte(), crc.toByte(), (crc ushr 8).toByte()))
        }
    }

    private fun ident(): ByteArray {
        val name = "GLASSLYCFW-IO/13".encodeToByteArray()
        return byteArrayOf(0x11, 13, 0x1c, 0x02, 0xdc.toByte(), 0x00, 0xf0.toByte(), 0x00, 0x00, 0x01, 0x0d, 0x00, 0xff.toByte()) +
            name + byteArrayOf(0, 25) + "Faceclaw/38".encodeToByteArray() + byteArrayOf(0) +
            (if (features().isNotEmpty()) features().encodeToByteArray() + byteArrayOf(0) else ByteArray(0))
    }

    private fun features(): String = listOfNotNull(
        if (brightnessFirmware) "bright30 als16" else null,
        if (sleepFirmware) RayNeoIoProtocol.FEATURE_PAGE_SLEEP else null,
    ).joinToString(" ")

    /** RPL_ALS as the firmware sends it: a poll of [tenths] of a lux from a healthy sensor. */
    fun alsPoll(tenths: Int) {
        val report = ByteArray(25)
        report[0] = 0x1f
        report[1] = 65
        report[2] = 76
        report[3] = 1
        report[4] = 2       // poll
        report[5] = 0x0b    // opened, passive, read ok
        report[6] = 3
        for (i in 0..3) report[7 + i] = (tenths ushr (8 * i)).toByte()
        notify(0xf0, report)
    }

    override fun disconnect(address: String) {}

    override fun close() {}

    override fun isBonded(address: String): Boolean = false

    override fun prepareBenchmarkLink(address: String, mode: Int) {}

    override fun recordDisplayFrameSent() {}
}

private class IoListener : FaceclawBleCommunicatorListener {
    val phases = ArrayList<String>()
    @Volatile var lastStatus = ""
    val events = ArrayList<String>()
    val batteries = ArrayList<String>()
    val ringBatteries = ArrayList<String>()
    val firmware = ArrayList<String>()

    override fun onStateChange(phase: String?, status: String?) {
        phases.add(phase ?: "")
        lastStatus = status ?: ""
    }

    override fun onRingEvent(kind: String?, containerName: String?, eventType: Int, eventSource: Int, systemExitReasonCode: Int, frameId: Int, ringTick: Long, ringType: Int, ringAux: Int, ringSpeed: Int) {
        events.add("$kind:$eventType:$eventSource")
    }

    override fun onBatteryState(headsetBattery: Int, headsetCharging: Int, ringBattery: Int, ringCharging: Int) {
        batteries.add("$headsetBattery/$headsetCharging")
        if (ringBattery >= 0) ringBatteries.add("$ringBattery/$ringCharging")
    }

    override fun onSilentMode(silent: Boolean) {}

    override fun onWearState(wearing: Boolean) {}

    override fun onPhoneLockState(locked: Boolean) {}

    override fun onCaseState(caseBattery: Int, caseCharging: Int, caseDocked: Boolean) {}

    override fun onEvenAppConflict(message: String?) {}

    override fun onFrameMetrics(paintMs: Int, transmitMs: Int, tileCount: Int) {}

    override fun onFrameFinished(frameId: Int, outcome: String?) {}

    override fun onFirmwareInfo(leftVersion: String?, rightVersion: String?, extension: String?) {
        firmware.add("$leftVersion|$extension")
    }
}

/** An iO session; with [ring], also the phone's own link to an R1 in the glasses role (Direct). */
private class IoSession(ring: String = "") {
    val platform = IoClock(testPlatform())
    val glasses = FakeIoGlasses(platform)
    private val host = object : SessionHost {
        private val lock = platform.createLock()
        private val lines = ArrayList<String>()
        private var done: Latch? = null

        fun logs(): List<String> = lock.withLock { lines.toList() }

        override fun postToMain(action: () -> Unit) = action()

        override fun currentThreadDispatcher(): SessionDispatcher = SessionDispatcher { it() }

        override fun isPhoneLocked(): Boolean = false

        override fun setScreenWakeLock(on: Boolean) {}

        override fun isEvenAppActive(): Boolean = false

        override fun startWorker(body: () -> Unit) {
            val latch = Latch(1, platform)
            done = latch
            startThread("io-test-session", true) {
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
    val listener = IoListener()
    val core = GlassesSessionCore(glasses, host, FrameTimingsCore(platform), platform, IO, IO, ring)

    init {
        glasses.core = core
        core.setListener(listener)
        core.setRequiredFirmwareRevision(38)
        core.useRayNeoIo(PHONE_ID, "Pixel", "Google", "Pixel 11")
        if (ring.isNotEmpty()) core.setDirectRingRole("glasses")
    }

    fun pageUp(): Boolean = core.monitor.withLock { core.sessionReady && core.fixedLayoutCreated }

    fun displayedMatchesDesired(): Boolean = core.monitor.withLock {
        core.desiredTilesLock.locked { core.desiredFingerprint.isNotEmpty() && core.desiredFingerprint == core.displayedFingerprint }
    }

    fun submitFrame(value: Byte, frameId: Int) {
        val pixels = ByteArray(64 * 32) { if (it % 7 == 0) value else 0 }
        core.submitSurfaceFrame(ArrayByteReader(pixels), "s", 0, 0, 64, 32, "content-$value", 0, frameId, null)
    }

    fun tail(): String = host.logs().takeLast(25).joinToString("\n")
}

class RayNeoIoSessionTest {
    @Test
    fun connectsAuthenticatesOpensThePageAndPresentsFrames() {
        val s = IoSession()
        s.core.configureBrightness(false, 70, 2, 100, "0:0,1000:100", 280)
        s.core.configureCompositorScreen(540, 220)
        s.core.configureSurface("s", 0, 0, 64, 32, 0, SurfaceCompositor.TRANSPARENCY_OPAQUE)
        try {
            assertTrue(s.core.start())
            assertTrue(awaitTrue(5_000) { s.pageUp() }, "page never opened:\n" + s.tail())
            assertTrue(s.core.isRayNeoIo())
            assertTrue(s.listener.firmware.contains("Strix OS 1.0.4.12|Faceclaw/38"), s.listener.firmware.toString())
            assertTrue(awaitTrue(2_000) { s.listener.batteries.contains("77/0") }, s.listener.batteries.toString())
            assertEquals(listOf(RayNeoIoProtocol.CTRL_QUERY, RayNeoIoProtocol.CTRL_PAGE_OPEN), s.glasses.controls.take(2))

            s.submitFrame(0x7f, 1)
            assertTrue(awaitTrue(5_000) { s.displayedMatchesDesired() }, "frame never displayed:\n" + s.tail())
            val types = s.glasses.messages.map { it[0].toInt() and 255 }
            assertTrue(types.contains(CFW_MSG_PRESENT), types.toString())
            // nothing G2-only (brightness 30, ENTER_EVENHUB 31, debug flags 7, ...) reaches the iO
            assertTrue(types.all { ioSupportsCfwType(it) }, types.toString())
            // a visible frame wakes the screen through the launcher's brightness (70% -> level 6)
            assertTrue(awaitTrue(3_000) { s.glasses.launcher.any { it.contains("brightness_change") && it.contains("\"value\":6") } },
                s.glasses.launcher.toString())

            // a second, different frame goes out as an update
            val before = s.glasses.messages.size
            s.submitFrame(0x30, 2)
            assertTrue(awaitTrue(5_000) { s.displayedMatchesDesired() && s.glasses.messages.size > before })
        } finally {
            s.core.close()
        }
        // disconnect closes the page so the glasses go back to their own UI at once
        assertEquals(RayNeoIoProtocol.CTRL_PAGE_CLOSE, s.glasses.controls.last())
    }

    @Test
    fun firmwareWithBrightnessControlGetsTheG2Messages() {
        val s = IoSession()
        s.glasses.brightnessFirmware = true
        s.core.configureBrightness(false, 70, 2, 100, "0:0,1000:100", 280)
        s.core.configureCompositorScreen(540, 220)
        s.core.configureSurface("s", 0, 0, 64, 32, 0, SurfaceCompositor.TRANSPARENCY_OPAQUE)
        val reportLock = s.platform.createLock()
        val reports = ArrayList<ByteArray>()
        s.core.addAmbientLightListener(object : FaceclawAmbientLightListener {
            override fun onAmbientLight(body: ByteArray?) { reportLock.withLock { reports.add(body!!) } }
        })
        fun ofType(type: Int) = s.glasses.messages.filter { (it[0].toInt() and 255) == type }
        try {
            assertTrue(s.core.start())
            assertTrue(awaitTrue(5_000) { s.pageUp() }, "page never opened:\n" + s.tail())
            s.submitFrame(0x7f, 1)
            assertTrue(awaitTrue(5_000) { s.displayedMatchesDesired() }, "frame never displayed:\n" + s.tail())

            // visible at 70%, fading over the configured 280 ms, ahead of the frame it fades in
            val wake = byteArrayOf(30, 1, 70, 1, 0x18, 0x01)
            assertTrue(awaitTrue(3_000) { ofType(CFW_MSG_BRIGHTNESS).isNotEmpty() }, s.tail())
            assertTrue(ofType(CFW_MSG_BRIGHTNESS).first().contentEquals(wake))
            val order = s.glasses.messages.map { it[0].toInt() and 255 }
            assertTrue(order.indexOf(CFW_MSG_BRIGHTNESS) < order.indexOf(CFW_MSG_PRESENT), order.toString())
            // the launcher's command writes preferences and loses to stock auto: not used
            assertTrue(s.glasses.launcher.none { "brightness_change" in it }, s.glasses.launcher.toString())

            // the light sensor, at the manual rate; the iO needs telling only once
            assertTrue(awaitTrue(3_000) { ofType(CFW_MSG_AMBIENT_LIGHT).isNotEmpty() }, s.tail())
            val poll = ofType(CFW_MSG_AMBIENT_LIGHT).first()
            assertEquals(listOf(16, 1), poll.take(2).map { it.toInt() })
            assertEquals(5000, (poll[3].toInt() and 255) or ((poll[4].toInt() and 255) shl 8))

            // each 5 s the same command, as the screen keepalive
            val sent = ofType(CFW_MSG_BRIGHTNESS).size
            s.platform.offsetMs += IoTimings.SCREEN_REFRESH_MS + 1
            assertTrue(awaitTrue(3_000) { ofType(CFW_MSG_BRIGHTNESS).size > sent }, s.tail())
            assertTrue(ofType(CFW_MSG_BRIGHTNESS).last().let { it[2].toInt() == 70 && it[3].toInt() == 1 })
            assertEquals(1, ofType(CFW_MSG_AMBIENT_LIGHT).size)

            // Auto: reports reach the policy and listeners, the sample rate follows, a target goes out
            s.core.configureBrightness(true, 70, 20, 100, "0:0,100:100", 280)
            assertTrue(awaitTrue(3_000) { ofType(CFW_MSG_AMBIENT_LIGHT).size == 2 }, s.tail())
            assertEquals(500, ofType(CFW_MSG_AMBIENT_LIGHT).last().let { (it[3].toInt() and 255) or ((it[4].toInt() and 255) shl 8) })
            s.glasses.alsPoll(1000)   // 100 lux, the curve's top
            assertTrue(awaitTrue(3_000) { ofType(CFW_MSG_BRIGHTNESS).last()[2].toInt() == 100 }, s.tail())
            assertTrue(awaitTrue(1_000) { reportLock.withLock { reports.isNotEmpty() } })
            assertEquals(65, reportLock.withLock { reports.first()[0].toInt() })

            // A request dropped with the queue before it was written goes out again
            s.core.monitor.withLock { s.core.clearAllMessagesLocked("test") }
            val queued = ofType(CFW_MSG_AMBIENT_LIGHT).size
            s.glasses.alsPoll(1000)
            assertTrue(awaitTrue(3_000) { ofType(CFW_MSG_AMBIENT_LIGHT).size > queued }, s.tail())

            // A reopened page starts over: the firmware gave brightness back when it closed
            val before = ofType(CFW_MSG_AMBIENT_LIGHT).size
            s.glasses.pageOpen = false
            s.glasses.page(0, 3)
            assertTrue(awaitTrue(5_000) { s.glasses.pageOpen && s.pageUp() }, s.tail())
            s.submitFrame(0x30, 2)
            assertTrue(awaitTrue(5_000) { ofType(CFW_MSG_AMBIENT_LIGHT).size > before }, s.tail())
        } finally {
            s.core.close()
        }
    }

    @Test
    fun refusalAsksForPairingModeAndConnectsOnceItIsOn() {
        val s = IoSession()
        s.glasses.boundTo = byteArrayOf(9, 9, 9, 9, 9, 9)
        try {
            assertTrue(s.core.start())
            assertTrue(awaitTrue(5_000) { s.glasses.hangUps >= 1 && s.listener.lastStatus.contains("pairing mode") },
                "no pairing-mode prompt:\n" + s.tail())
            assertFalse(s.pageUp())
            s.glasses.boundTo = null // the wearer held the button
            s.platform.offsetMs += 5_000
            s.core.interruptibleSleep.interrupt()
            assertTrue(awaitTrue(5_000) { s.pageUp() }, "never connected after pairing mode:\n" + s.tail())
            assertTrue(s.glasses.boundTo!!.contentEquals(PHONE_ID))
        } finally {
            s.core.close()
        }
    }

    @Test
    fun stockFirmwareIsIncompatible() {
        val s = IoSession()
        s.glasses.faceclaw = false
        try {
            assertTrue(s.core.start())
            assertTrue(awaitTrue(8_000) { s.listener.phases.contains("incompatible-firmware") }, "not halted:\n" + s.tail())
            assertTrue(s.listener.firmware.contains("Strix OS 1.0.4.12|"))
            assertFalse(s.glasses.controls.contains(RayNeoIoProtocol.CTRL_PAGE_OPEN))
        } finally {
            s.core.close()
        }
    }

    @Test
    fun aWakeWithoutASuspendLeavesThePageAndItsContentsAlone() {
        val s = IoSession()
        s.core.configureBrightness(false, 70, 2, 100, "0:0,1000:100", 280)
        s.core.configureCompositorScreen(540, 220)
        s.core.configureSurface("s", 0, 0, 64, 32, 0, SurfaceCompositor.TRANSPARENCY_OPAQUE)
        fun opens() = s.glasses.controls.count { it == RayNeoIoProtocol.CTRL_PAGE_OPEN }
        try {
            assertTrue(s.core.start())
            assertTrue(awaitTrue(5_000) { s.pageUp() }, s.tail())
            s.submitFrame(0x7f, 1)
            assertTrue(awaitTrue(5_000) { s.displayedMatchesDesired() }, "frame never displayed:\n" + s.tail())
            // The dashboard resumes the session on every wake. Nothing was suspended: no PAGE_OPEN, nothing
            // cleared, nothing sent again (each wake used to evict and re-upload every resource).
            val opened = opens()
            val sent = s.glasses.messages.size
            assertTrue(s.core.resumeEvenHubSession())
            assertTrue(s.pageUp() && s.displayedMatchesDesired())
            s.core.interruptibleSleep.interrupt()
            sleepMs(300)
            assertEquals(opened, opens())
            assertEquals(sent, s.glasses.messages.size)

            // a real suspend closes the page, and its resume reopens it and repaints
            assertTrue(s.core.suspendEvenHubSession())
            assertTrue(awaitTrue(5_000) { s.glasses.controls.last() == RayNeoIoProtocol.CTRL_PAGE_CLOSE }, s.tail())
            assertTrue(s.core.resumeEvenHubSession())
            assertTrue(awaitTrue(5_000) { s.pageUp() && opens() == opened + 1 }, "page not reopened:\n" + s.tail())
            assertTrue(awaitTrue(5_000) { s.displayedMatchesDesired() && s.glasses.messages.size > sent }, s.tail())
        } finally {
            s.core.close()
        }
    }

    @Test
    fun aSuspendPutsThePageToSleepAndItsResumeWakesIt() {
        val s = IoSession()
        s.glasses.brightnessFirmware = true
        s.glasses.sleepFirmware = true
        s.core.configureBrightness(false, 70, 2, 100, "0:0,1000:100", 280)
        s.core.configureCompositorScreen(540, 220)
        s.core.configureSurface("s", 0, 0, 64, 32, 0, SurfaceCompositor.TRANSPARENCY_OPAQUE)
        fun count(ctrl: Int) = s.glasses.controls.count { it == ctrl }
        fun uploads() = s.glasses.messages.count { (it[0].toInt() and 255) == CFW_MSG_UPLOAD_RESOURCE }
        val sleep = RayNeoIoProtocol.PAGE_SLEEP_ARG_SLEEP
        val wake = RayNeoIoProtocol.PAGE_SLEEP_ARG_WAKE
        try {
            assertTrue(s.core.start())
            assertTrue(awaitTrue(5_000) { s.pageUp() }, s.tail())
            s.submitFrame(0x7f, 1)
            assertTrue(awaitTrue(5_000) { s.displayedMatchesDesired() }, "frame never displayed:\n" + s.tail())
            assertEquals(emptyList(), s.glasses.sleepArgs)
            val opened = count(RayNeoIoProtocol.CTRL_PAGE_OPEN)
            val uploaded = uploads()

            // The page is not closed: it sleeps, open, and the session still counts it as up.
            assertTrue(s.core.suspendEvenHubSession())
            assertTrue(awaitTrue(5_000) { s.glasses.pageAsleep }, "page not put to sleep:\n" + s.tail())
            assertEquals(listOf(sleep), s.glasses.sleepArgs)
            assertEquals(0, count(RayNeoIoProtocol.CTRL_PAGE_CLOSE))
            assertTrue(s.glasses.pageOpen && s.pageUp())

            // The wearer's input still comes, and by itself changes nothing: waking is the dashboard's call.
            s.glasses.notify(0xf0, byteArrayOf(7, 3, 4, 0, 0, 0, 0))
            s.glasses.notify(0xf0, byteArrayOf(7, 1, 0, 0, 0, 0, 0))
            assertEquals(listOf("sys-event:3:1", "sys-event:1:1"), s.listener.events)
            // Its lease is kept, each keepalive answered "asleep", and it is not told to sleep twice.
            val keepalives = count(RayNeoIoProtocol.CTRL_KEEPALIVE)
            s.platform.offsetMs += 31_000
            s.core.interruptibleSleep.interrupt()
            assertTrue(awaitTrue(5_000) { count(RayNeoIoProtocol.CTRL_KEEPALIVE) > keepalives }, s.tail())
            s.platform.offsetMs += 4_000
            s.core.interruptibleSleep.interrupt()
            sleepMs(300)
            assertTrue(s.glasses.pageAsleep && s.pageUp())
            assertEquals(listOf(sleep), s.glasses.sleepArgs)
            assertEquals(opened, count(RayNeoIoProtocol.CTRL_PAGE_OPEN))

            // The resume wakes it ahead of the frame, which lands on what the page still holds:
            // no PAGE_OPEN, and nothing uploaded again.
            val before = s.glasses.order.size
            assertTrue(s.core.resumeEvenHubSession())
            assertTrue(awaitTrue(5_000) { s.displayedMatchesDesired() && !s.glasses.pageAsleep }, "not woken:\n" + s.tail())
            assertEquals(listOf(sleep, wake), s.glasses.sleepArgs)
            val after = s.glasses.order.drop(before)
            assertEquals("ctrl:" + RayNeoIoProtocol.CTRL_PAGE_SLEEP + ":" + wake, after.first(), after.toString())
            assertTrue(after.contains("msg:$CFW_MSG_BRIGHTNESS") && after.contains("msg:$CFW_MSG_PRESENT"), after.toString())
            assertEquals(opened, count(RayNeoIoProtocol.CTRL_PAGE_OPEN))
            assertEquals(uploaded, uploads())

            // A wake that was lost shows in the next PAGE reply, and is said again.
            s.glasses.pageAsleep = true
            s.platform.offsetMs += 31_000
            s.core.interruptibleSleep.interrupt()
            assertTrue(awaitTrue(5_000) { s.glasses.sleepArgs == listOf(sleep, wake, wake) && !s.glasses.pageAsleep }, s.tail())
        } finally {
            s.core.close()
        }
    }

    @Test
    fun aPageLostInItsSleepIsReopenedAsleepAndAShutdownStillClosesIt() {
        val s = IoSession()
        s.glasses.sleepFirmware = true
        s.core.configureBrightness(false, 70, 2, 100, "0:0,1000:100", 280)
        s.core.configureCompositorScreen(540, 220)
        s.core.configureSurface("s", 0, 0, 64, 32, 0, SurfaceCompositor.TRANSPARENCY_OPAQUE)
        fun count(ctrl: Int) = s.glasses.controls.count { it == ctrl }
        val sleep = RayNeoIoProtocol.PAGE_SLEEP_ARG_SLEEP
        try {
            assertTrue(s.core.start())
            assertTrue(awaitTrue(5_000) { s.pageUp() }, s.tail())
            s.submitFrame(0x7f, 1)
            assertTrue(awaitTrue(5_000) { s.displayedMatchesDesired() }, "frame never displayed:\n" + s.tail())
            assertTrue(s.core.suspendEvenHubSession())
            assertTrue(awaitTrue(5_000) { s.glasses.pageAsleep }, s.tail())

            // The lease ran out on the glasses while the page slept: a new page, put to sleep in its turn.
            val opened = count(RayNeoIoProtocol.CTRL_PAGE_OPEN)
            s.glasses.pageOpen = false
            s.glasses.pageAsleep = false
            s.glasses.page(0, 3)
            assertFalse(s.pageUp())
            s.platform.offsetMs += 4_000
            s.core.interruptibleSleep.interrupt()
            assertTrue(awaitTrue(5_000) { s.pageUp() && s.glasses.pageAsleep }, "not reopened asleep:\n" + s.tail())
            assertEquals(opened + 1, count(RayNeoIoProtocol.CTRL_PAGE_OPEN))
            assertEquals(listOf(sleep, sleep), s.glasses.sleepArgs)
            // Its resume repaints the new page from scratch.
            val sent = s.glasses.messages.size
            assertTrue(s.core.resumeEvenHubSession())
            assertTrue(awaitTrue(5_000) { s.displayedMatchesDesired() && !s.glasses.pageAsleep && s.glasses.messages.size > sent }, s.tail())

            // A shutdown (the disconnect path) hands the display back: the page closes, sleep or no sleep.
            assertTrue(s.core.sendShutdown(0))
            assertTrue(awaitTrue(5_000) { s.glasses.controls.last() == RayNeoIoProtocol.CTRL_PAGE_CLOSE && !s.glasses.pageOpen }, s.tail())
            assertFalse(s.glasses.pageAsleep)
        } finally {
            s.core.close()
        }
    }

    @Test
    fun gesturesPageLossAndKeepalive() {
        val s = IoSession()
        s.core.configureCompositorScreen(540, 220)
        try {
            assertTrue(s.core.start())
            assertTrue(awaitTrue(5_000) { s.pageUp() }, s.tail())
            // taps/crown arrive as G2 sys-events from the right temple; head up wakes; head down is dropped
            s.glasses.notify(0xf0, byteArrayOf(7, 3, 1, 0, 0, 0, 0))
            s.glasses.notify(0xf0, byteArrayOf(7, 1, 0, 0, 0, 0, 0))
            s.glasses.notify(0xf0, byteArrayOf(7, 12, 2, 0, 0, 0, 0))
            s.glasses.notify(0xf0, byteArrayOf(7, 15, 2, 0, 0, 0, 0))
            assertEquals(listOf("sys-event:3:1", "sys-event:1:1", "display-wake:12:1"), s.listener.events)

            // the lease ran out on the glasses: the session reopens the page
            s.glasses.pageOpen = false
            s.glasses.page(0, 3)
            assertFalse(s.pageUp())
            s.platform.offsetMs += 4_000
            s.core.interruptibleSleep.interrupt()
            assertTrue(awaitTrue(5_000) { s.pageUp() }, "page not reopened:\n" + s.tail())

            // keepalives well inside the 120 s lease
            val keepalives = s.glasses.controls.count { it == RayNeoIoProtocol.CTRL_KEEPALIVE }
            s.platform.offsetMs += 31_000
            s.core.interruptibleSleep.interrupt()
            assertTrue(awaitTrue(5_000) { s.glasses.controls.count { it == RayNeoIoProtocol.CTRL_KEEPALIVE } > keepalives })

            // the wearer closed it: stay closed until they touch the glasses again
            s.glasses.pageOpen = false
            s.glasses.page(0, 4)
            s.platform.offsetMs += 4_000
            s.core.interruptibleSleep.interrupt()
            sleepMs(300)
            assertFalse(s.pageUp())
            s.glasses.notify(0xf0, byteArrayOf(7, 0, 1, 0, 0, 0, 0))
            s.core.interruptibleSleep.interrupt()
            assertTrue(awaitTrue(5_000) { s.pageUp() }, "touch did not reopen:\n" + s.tail())
        } finally {
            s.core.close()
        }
    }

    @Test
    fun theHeadingStreamFollowsItsOwnersAndThePage() {
        val s = IoSession()
        s.core.configureCompositorScreen(540, 220)
        val lock = s.platform.createLock()
        val headings = ArrayList<String>()
        s.core.addCompassListener(object : FaceclawCompassListener {
            override fun onCompassEvent(command: Int, headingDegrees: Int, magneticAccuracy: Int, magneticAnomalies: Int,
                orientationSource: Int, diagnosticFlags: Int, sampleTimeMs: Long) {
                lock.withLock { headings.add("$command:$headingDegrees:$magneticAccuracy:$magneticAnomalies:$orientationSource:$diagnosticFlags") }
            }
        })
        fun modes() = s.glasses.compassModes
        fun skip(ms: Long) {
            s.platform.offsetMs += ms
            s.core.interruptibleSleep.interrupt()
        }
        try {
            // wanted before there is a session: asked for once the page is up
            s.core.setCompassEnabled("compass", true)
            assertTrue(s.core.start())
            assertTrue(awaitTrue(5_000) { modes() == listOf(1) }, s.tail())
            // listeners get the G2's event: degrees, the sweep as the accuracy, GMRV, sample-matched
            s.glasses.heading(3596, 3)
            s.glasses.heading(1234, 2)
            assertEquals(listOf("15:90:0:-1:2:130", "15:0:3:-1:2:130", "15:123:2:-1:2:130"), lock.withLock { headings.toList() })

            // another owner changes nothing; the stream stops when the last one lets go
            s.core.setCompassEnabled("glanceboard", true)
            s.core.setCompassEnabled("compass", false)
            sleepMs(300)
            assertEquals(listOf(1), modes())
            s.core.setCompassEnabled("glanceboard", false)
            assertTrue(awaitTrue(5_000) { modes() == listOf(1, 0) }, s.tail())

            // a start no heading follows is asked for again, until one comes
            s.glasses.compassSilent = true
            s.core.setCompassEnabled("compass", true)
            assertTrue(awaitTrue(5_000) { modes() == listOf(1, 0, 1) }, s.tail())
            skip(3_100)
            assertTrue(awaitTrue(5_000) { modes() == listOf(1, 0, 1, 1) }, s.tail())
            s.glasses.compassSilent = false
            s.glasses.heading(100, 1)
            skip(3_100)
            sleepMs(300)
            assertEquals(listOf(1, 0, 1, 1), modes())

            // the wearer closed the page, which leaves the firmware streaming: stopped, then started with the page
            s.glasses.pageOpen = false
            s.glasses.page(0, 4)
            s.core.interruptibleSleep.interrupt()
            assertTrue(awaitTrue(5_000) { modes() == listOf(1, 0, 1, 1, 0) }, s.tail())
            s.glasses.notify(0xf0, byteArrayOf(7, 0, 1, 0, 0, 0, 0))
            s.core.interruptibleSleep.interrupt()
            assertTrue(awaitTrue(5_000) { modes() == listOf(1, 0, 1, 1, 0, 1) }, s.tail())

            // the wearer resets the sensor: the forget goes with the running mode, once, and restarts nothing
            val asked = s.glasses.compassArgs.size
            assertTrue(s.core.resetCompassCalibration())
            assertTrue(awaitTrue(5_000) { s.glasses.compassArgs.size == asked + 1 }, s.tail())
            assertEquals(RayNeoIoProtocol.COMPASS_MODE_HEADINGS or RayNeoIoProtocol.COMPASS_ARG_FORGET, s.glasses.compassArgs.last())
            skip(3_100)
            sleepMs(300)
            assertEquals(asked + 1, s.glasses.compassArgs.size)

            // a suspend closes the page from the phone: the stream goes with it
            assertTrue(s.core.suspendEvenHubSession())
            assertTrue(awaitTrue(5_000) { modes().last() == 0 }, s.tail())
            // reset while nothing streams: said with the stop, for the next start
            val stopped = s.glasses.compassArgs.size
            assertTrue(s.core.resetCompassCalibration())
            assertTrue(awaitTrue(5_000) { s.glasses.compassArgs.size == stopped + 1 }, s.tail())
            assertEquals(RayNeoIoProtocol.COMPASS_MODE_STOP or RayNeoIoProtocol.COMPASS_ARG_FORGET, s.glasses.compassArgs.last())
        } finally {
            s.core.close()
        }
    }

    @Test
    fun anR1BesideTheIoIsTheSessionsOwnRingInput() {
        val s = IoSession(RING)
        s.core.configureCompositorScreen(540, 220)
        try {
            assertTrue(s.core.start())
            assertTrue(awaitTrue(5_000) { s.pageUp() }, s.tail())
            // The phone takes the ring's glasses role itself: legacy CCCD, the glasses
            // pair-auth, then the touch source on, all on the ring's link.
            assertTrue(awaitTrue(5_000) { s.glasses.ringWrites.size >= 2 }, "ring setup not sent:\n" + s.tail())
            assertTrue(BleProtocol.R1_LEGACY_NOTIFY_CHAR_UUID in s.glasses.ringCccds)
            val (authChar, auth) = s.glasses.ringWrites[0]
            assertEquals(BleProtocol.R1_LEGACY_WRITE_CHAR_UUID, authChar)
            assertTrue(auth.contentEquals(RingProtocol.LEGACY_GLASSES_PAIR_AUTH))

            // Its battery and gestures reach the listener as they do beside a G2,
            // not the iO's protocol parser.
            s.glasses.ringNotify(BleProtocol.R1_LEGACY_NOTIFY_CHAR_UUID, byteArrayOf(0x00, 0x09, 0x8b.toByte(), 0x00, 64, 1))
            assertTrue(awaitTrue(2_000) { "64/1" in s.listener.ringBatteries }, s.listener.ringBatteries.toString())
            val swipe = byteArrayOf(0x00, 0x09, 0x61, 0x00, 0x04, 0x35, 0x00, 0x09, 0xcc.toByte(), 0x00, 0x00)
            s.glasses.ringNotify(BleProtocol.R1_LEGACY_NOTIFY_CHAR_UUID, swipe)
            assertTrue(awaitTrue(2_000) { s.listener.events.isNotEmpty() }, s.tail())
            val expected = FaceclawRingEventDecoder.decode(swipe)!!.event
            assertEquals("${expected.kind}:${expected.eventType}:${expected.eventSource}", s.listener.events.single())

            // The wearer closed the page: a ring gesture takes it back, as a temple touch does.
            s.glasses.pageOpen = false
            s.glasses.page(0, 4)
            s.platform.offsetMs += 4_000
            s.core.interruptibleSleep.interrupt()
            sleepMs(300)
            assertFalse(s.pageUp())
            s.glasses.ringNotify(BleProtocol.R1_LEGACY_NOTIFY_CHAR_UUID, byteArrayOf(0x00, 0x09, 0x61, 0x00, 0x01, 0x00, 0x00, 0x10, 0xcc.toByte(), 0x00, 0x00))
            s.core.interruptibleSleep.interrupt()
            assertTrue(awaitTrue(5_000) { s.pageUp() }, "ring input did not reopen:\n" + s.tail())
        } finally {
            s.core.close()
        }
    }

    @Test
    fun theWakeWordAndTheMicStream() {
        val s = IoSession()
        s.core.configureCompositorScreen(540, 220)
        val lock = s.platform.createLock()
        val packets = ArrayList<ByteArray>()
        val listener = object : FaceclawAudioPacketListener {
            override fun onAudioPacket(data: ByteArray?, arm: String?, arrivalMs: Long) {
                lock.withLock { packets.add(data!!) }
            }
        }
        val count = { lock.withLock { packets.size } }
        fun sent(type: Int, json: String) = s.glasses.voice.count { it == type to json }
        val start = """{"rc":1}"""
        val stop = """{"rc":2}"""
        try {
            assertTrue(s.core.start())
            assertTrue(awaitTrue(5_000) { s.pageUp() }, s.tail())

            // "Hey RayNeo" goes to Faceclaw: the launcher's switch on, then each wake ends the
            // stock session (declined, then aborted) and arrives as the G2's EVEN_AI_WAKE_UP.
            s.core.setVoiceWakeEnabled(true)
            // The firmware reads the switch from "mode", not "value".
            assertTrue(awaitTrue(3_000) { s.glasses.launcher.any { "set_ai_voice_wakeup" in it && "\"mode\":1" in it } }, s.tail())
            s.glasses.voiceNotify(RayNeoIoProtocol.VOICE_WAKE, """{"rc":2,"mode":2,"linkType":0}""")
            assertTrue(awaitTrue(2_000) { "even-ai:${BleProtocol.EVEN_AI_STATUS_WAKE_UP}:0" in s.listener.events }, s.listener.events.toString())
            // The same phrase's second-stage wake is not a second wake.
            s.glasses.voiceNotify(RayNeoIoProtocol.VOICE_WAKE, """{"rc":2,"mode":3,"linkType":0}""")
            sleepMs(200)
            assertEquals(1, s.listener.events.count { it.startsWith("even-ai:") })
            assertTrue(awaitTrue(2_000) {
                sent(RayNeoIoProtocol.VOICE_RC, stop) >= 1 && sent(RayNeoIoProtocol.VOICE_ABORT, start) >= 1
            }, s.glasses.voice.toString())

            // The mic: capture opens the remote stream, its Opus packets go to the listener as
            // they came, and stopping closes it.
            assertTrue(s.core.startG2AudioCapture(listener))
            assertTrue(awaitTrue(2_000) { sent(RayNeoIoProtocol.VOICE_STREAM_CONTROL, start) == 1 }, s.tail())
            s.glasses.voiceNotify(RayNeoIoProtocol.VOICE_STREAM_AUDIO, binary = byteArrayOf(0x78, 1, 2, 3))
            assertTrue(awaitTrue(2_000) { count() == 1 })
            assertTrue(lock.withLock { packets[0] }.contentEquals(byteArrayOf(0x78, 1, 2, 3)))
            assertTrue(s.core.isAudioCaptureActive())
            // A voice session that took the recorder ended: the stream is asked for again.
            s.glasses.voiceNotify(RayNeoIoProtocol.VOICE_EXITED)
            assertTrue(awaitTrue(2_000) { sent(RayNeoIoProtocol.VOICE_STREAM_CONTROL, start) == 2 }, s.tail())
            s.core.stopG2AudioCapture()
            assertTrue(awaitTrue(2_000) { sent(RayNeoIoProtocol.VOICE_STREAM_CONTROL, stop) == 1 }, s.tail())
            assertFalse(s.core.isAudioCaptureActive())
            s.glasses.voiceNotify(RayNeoIoProtocol.VOICE_STREAM_AUDIO, binary = byteArrayOf(9))
            sleepMs(200)
            assertEquals(1, count())

            // With the wake action off: the switch follows, and a wake is ended but not reported.
            s.core.setVoiceWakeEnabled(false)
            assertTrue(awaitTrue(3_000) { s.glasses.launcher.any { "set_ai_voice_wakeup" in it && "\"mode\":0" in it } }, s.tail())
            val events = s.listener.events.size
            val aborts = sent(RayNeoIoProtocol.VOICE_ABORT, start)
            s.platform.offsetMs += 5_000
            s.glasses.voiceNotify(RayNeoIoProtocol.VOICE_WAKE)
            assertTrue(awaitTrue(2_000) { sent(RayNeoIoProtocol.VOICE_ABORT, start) > aborts }, s.glasses.voice.toString())
            assertEquals(events, s.listener.events.size)
        } finally {
            s.core.close()
        }
    }
}
