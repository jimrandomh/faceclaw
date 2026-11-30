package com.faceclaw.app

import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

private const val GLASSES = "00:6A:5E:5F:33:C2"
private val PHONE = RayNeoIoIdentity(byteArrayOf(1, 2, 3, 4, 5, 6), "Pixel", "Google", "Pixel")
private val OTHER_PHONE = byteArrayOf(9, 9, 9, 9, 9, 9)

private fun noise(length: Int, seed: Int) = ByteArray(length) { ((it * 31 + seed * 17 + (it shr 3)) and 0xff).toByte() }

/** A package as app/rayneo/firmware-builder.ts writes one: a manifest and the files it lists. */
private class TestPackage {
    val files = linkedMapOf(
        "nuttx_audio.bin" to noise(9_000, 1),
        "cb_fw_venus.bin" to noise(3_000, 2),
        "nuttx_ap.bin" to noise(25_000, 3),
        "ota_installer_progress.bin" to noise(700, 4),
        "smf.json" to "{}".encodeToByteArray(),
    )
    private val burnModes = mapOf("nuttx_audio.bin" to 1, "cb_fw_venus.bin" to 3, "nuttx_ap.bin" to 1, "ota_installer_progress.bin" to 4, "smf.json" to 5)
    val manifest: String = Json.write(files.map { (name, bytes) ->
        mapOf("Name" to name, "Size" to bytes.size, "Md5" to "", "BurnMode" to burnModes.getValue(name), "BurnAddr" to "0", "BurnPath" to "")
    }, pretty = true) + "\n"

    fun read(path: String): ByteArray {
        val name = path.substringAfterLast('/')
        if (name == RayNeoIoFlashFlow.MANIFEST_NAME) return manifest.encodeToByteArray()
        return files[name] ?: throw IllegalStateException("no $name")
    }

    fun size(path: String): Long = files[path.substringAfterLast('/')]?.size?.toLong() ?: -1L
}

/**
 * A RayNeo iO behind the StockLink port, as the Mac tool met one: the handshake and guest auth, then business 9 the
 * way the stock OTA client runs it (preflight replies, then requests for the version, the manifest and each file's
 * slices, then install and a reboot). Requests are answered synchronously, from the write.
 */
private class FakeIo : StockLink {
    var inbound: StockLinkListener? = null
    var connected = false
    val glassesId = byteArrayOf(0x00, 0x6a, 0x5e, 0x5f, 0x33, 0xc2.toByte())
    var boundTo: ByteArray? = null
    var battery = 80
    var space = true
    var idle = true
    var custom = false
    /** What the glasses report after installing. */
    var confirmAfterInstall = true
    var sliceSize = 4_000
    /** Drop the link instead of asking for slice number N. */
    var dropAtSlice = -1
    /** Connects that find nothing (the glasses are rebooting). */
    var offlineConnects = 0
    /** What a Pixel on Android 14 or later ends up with: it asks for 517 whatever the app requests, and the iO grants it. */
    var mtu = 517
    var hangUps = 0
    var connects = 0

    val received = LinkedHashMap<String, ByteArray>()
    var manifestReceived: String? = null
    var otaVersionReceived: String? = null
    var otaSizeReceived: Long? = null
    var started = false
    var installed = false
    var slices = 0
    private var rows = listOf<Pair<String, Int>>()
    private var file = 0
    private var offset = 0
    private val reassembler = RayNeoIoProtocol.FrameReassembler()
    private var number = 1

    override fun setListener(listener: StockLinkListener?) { inbound = listener }
    override fun connect(address: String, timeoutMs: Int): Boolean {
        connects++
        if (offlineConnects > 0) {
            offlineConnects--
            return false
        }
        connected = true
        reassembler.reset()
        return true
    }
    override fun prepareLink(address: String, desiredMtu: Int, timeoutMs: Int) {}
    override fun discoverServices(address: String, timeoutMs: Int): Boolean = connected
    override fun enableNotifications(address: String, characteristicUuid: String, timeoutMs: Int): Boolean = connected
    override fun isConnected(address: String): Boolean = connected
    override fun bondState(address: String): BondState = BondState.NONE
    override fun negotiatedMtu(address: String): Int = mtu
    override fun disconnect(address: String) { connected = false }
    override fun close() { connected = false }

    private fun drop() {
        connected = false
        inbound?.onConnectionStateChange(GLASSES, false)
    }

    private fun notify(business: Int, payload: ByteArray) {
        val frame = RayNeoIoProtocol.encodeFrame(number++, business, payload)
        for (chunk in RayNeoIoProtocol.writes(frame, mtu)) inbound?.onNotification(GLASSES, RayNeoIoBle.NOTIFY_CHAR_UUID, chunk)
    }

    private fun ota(type: Int, json: String) = notify(9, RayNeoIoProtocol.encodeEnvelope(RayNeoIoProtocol.Envelope(type, json)))

    override fun writeFrames(address: String, characteristicUuid: String, frames: List<ByteArray>, mode: GattWriteMode, timeoutMs: Int): Boolean {
        if (!connected) throw IllegalStateException("Not connected")
        assertEquals(RayNeoIoBle.WRITE_CHAR_UUID, characteristicUuid)
        assertTrue(frames.all { it.size <= mtu - ATT_WRITE_HEADER_BYTES }, "writes must fit the MTU")
        // Android's BluetoothGatt.writeCharacteristic throws on a value past 512 bytes, whatever the MTU; the iO gets
        // no more than the MTU Faceclaw asks it for would carry.
        assertTrue(frames.all { it.size <= RayNeoIoBle.REQUESTED_MTU - ATT_WRITE_HEADER_BYTES }, "writes must fit the requested MTU")
        for (frame in frames.flatMap { reassembler.ingest(it) }) handle(frame)
        return true
    }

    private fun handle(frame: RayNeoIoProtocol.Frame) {
        val p = frame.payload
        when (frame.business) {
            0x10 -> handshake(p)
            9 -> otaMessage(RayNeoIoProtocol.decodeEnvelope(p)!!)
            0xf0 -> if (p[0].toInt() and RayNeoIoProtocol.OPT_CONTROL != 0 && p[2].toInt() == RayNeoIoProtocol.CTRL_QUERY && custom) notify(0xf0, ident())
        }
    }

    private fun handshake(p: ByteArray) {
        val tlvs = RayNeoIoProtocol.decodeTlvs(p)!!
        val version = tlvs.firstOrNull { it.tag == 0x11 }
        val auth = tlvs.firstOrNull { it.tag == 0x18 }
        if (version != null) {
            val phone = RayNeoIoProtocol.decodeTlvs(version.value)!!.first { it.tag == 0x11 }.value
            val bound = boundTo
            if (bound != null && !bound.contentEquals(phone)) {
                hangUps++
                drop()
                return
            }
            notify(0x10, RayNeoIoProtocol.tlv(0x11, RayNeoIoProtocol.tlv(0x10, byteArrayOf(2)) +
                RayNeoIoProtocol.tlv(0x11, glassesId) + RayNeoIoProtocol.tlv(0x14, "006A5E5F33C2229".encodeToByteArray())))
        } else if (auth != null) {
            val fields = RayNeoIoProtocol.decodeTlvs(auth.value)!!
            val random = fields.first { it.tag == 0x10 }.value
            assertContentEquals(RayNeoIoProtocol.authProof(random, PHONE.phoneId, glassesId), fields.first { it.tag == 0x11 }.value)
            boundTo = PHONE.phoneId
            val mine = byteArrayOf(9, 8, 7, 6)
            notify(0x10, RayNeoIoProtocol.tlv(0x19, RayNeoIoProtocol.tlv(0x10, mine) +
                RayNeoIoProtocol.tlv(0x11, RayNeoIoProtocol.authProof(mine, PHONE.phoneId, glassesId))))
        }
    }

    private fun otaMessage(envelope: RayNeoIoProtocol.Envelope) {
        when (envelope.type) {
            1 -> ota(1, """{"OsVersion":"Strix OS 1.0.4.12","OtaValidationState":"${if (installed && !confirmAfterInstall) "pending" else "idle"}","OtaValidationConfirmed":${!installed || confirmAfterInstall}}""")
            2 -> ota(2, """{"BatteryLevel":$battery}""")
            3 -> {
                otaSizeReceived = Json.parseObject(envelope.json)["OtaSize"].asLong()
                ota(3, """{"Result":$space}""")
            }
            11 -> ota(11, """{"Result":$idle}""")
            4 -> {
                assertEquals("""{"Mode":2}""", envelope.json)
                started = true
                ota(4, """{"Result":true}""")
                ota(5, "{}")
            }
            5 -> {
                otaVersionReceived = Json.parseObject(envelope.json)["OtaVersion"].asString()
                ota(6, "{}")
            }
            6 -> {
                manifestReceived = envelope.json
                rows = Json.parseArray(envelope.json).map { it.asObject()!!["Name"].asString()!! to it.asObject()!!["Size"].asInt()!! }
                file = 0
                offset = 0
                requestSlice()
            }
            7 -> {
                val request = Json.parseObject(envelope.json)
                val name = request["Name"].asString()!!
                assertEquals(rows[file].first, name)
                assertEquals(offset.toLong(), request["Start"].asLong())
                val bytes = envelope.binary!!
                received[name] = (received[name] ?: ByteArray(0)) + bytes
                offset += bytes.size
                if (offset >= rows[file].second) {
                    file++
                    offset = 0
                }
                requestSlice()
            }
        }
    }

    private fun requestSlice() {
        if (file >= rows.size) {
            ota(8, """{"progress":100}""")
            ota(9, "{}")
            installed = true
            custom = true
            drop()
            return
        }
        if (slices++ == dropAtSlice) {
            drop()
            return
        }
        val (name, size) = rows[file]
        ota(7, Json.write(mapOf("Name" to name, "Start" to offset, "Size" to minOf(sliceSize, size - offset))))
    }

    private fun ident(): ByteArray {
        val name = "FaceclawCFW-IO/15".encodeToByteArray()
        return byteArrayOf(0x11, 15, 0x1c, 0x02, 0xdc.toByte(), 0x00, 0xf0.toByte(), 0x00, 0x00, 0x01, 0x0f, 0x00, 0xff.toByte()) +
            name + byteArrayOf(0, 25) + "Faceclaw/45".encodeToByteArray() + byteArrayOf(0) + "bright30 als16".encodeToByteArray() + byteArrayOf(0)
    }
}

private class FlashRecorder : FaceclawFirmwareFlasherListener {
    val states = ArrayList<String>()
    val logs = ArrayList<String>()
    var progress = 0L
    var total = 0L
    var success: Boolean? = null
    var detail = ""

    override fun onLog(line: String?) { logs.add(line ?: "") }
    override fun onProgress(lens: String?, componentIndex: Int, componentCount: Int, blockIndex: Int, blockCount: Int, bytesSent: Long, bytesTotal: Long) {
        assertTrue(bytesSent >= progress, "progress never goes back")
        progress = bytesSent
        total = bytesTotal
    }
    override fun onState(state: String?, detail: String?) { states.add(state ?: "") }
    override fun onComplete(success: Boolean, detail: String?) {
        this.success = success
        this.detail = detail ?: ""
    }
}

private val FAST = RayNeoIoFlashTimings(
    connectTimeoutMs = 50, servicesTimeoutMs = 50, descriptorTimeoutMs = 50, writeTimeoutMs = 50,
    handshakeReplyMs = 200, retryDelayMs = 5, preflightReplyMs = 200, startReplyMs = 200, requestGapMs = 200,
    rebootDisconnectMs = 200, rebootReturnMs = 500, identReplyMs = 50, identTries = 2, idleTries = 2, idleIntervalMs = 5,
)

class RayNeoIoFlashFlowTest {
    private val pkg = TestPackage()

    private fun run(io: StockLink, mode: RayNeoIoFlashFlow.Mode = RayNeoIoFlashFlow.Mode.FLASH, window: Long = 300): FlashRecorder {
        val listener = FlashRecorder()
        RayNeoIoFlashFlow(io, GLASSES, "/pkg", mode, PHONE, "1.0.4.12", 9_279_722, window, listener, FAST, testPlatform(),
            pkg::read, pkg::size).run()
        assertNotNull(listener.success, "the flow must always finish")
        return listener
    }

    @Test
    fun aFlashServesEveryFileThenWaitsForTheConfirmedInstall() {
        val io = FakeIo()
        val result = run(io)
        assertEquals(true, result.success, result.detail + "\n" + result.logs.joinToString("\n"))
        assertEquals(pkg.manifest, io.manifestReceived, "the manifest goes as built")
        assertEquals("Strix OS 1.0.4.12", io.otaVersionReceived)
        assertEquals(9_279_722L, io.otaSizeReceived)
        for ((name, bytes) in pkg.files) assertContentEquals(bytes, io.received[name], name)
        // Progress counts what the installer burns: modes 1 and 2, and its own progress file.
        assertEquals(9_000L + 25_000L + 700L, result.total)
        assertEquals(result.total, result.progress)
        assertEquals(listOf("validating", "connecting", "checking", "flashing", "rebooting", "verifying", "done"), result.states)
        val report = Json.parseObject(result.detail)
        assertEquals("Strix OS 1.0.4.12", report["osVersion"])
        assertEquals(true, report["confirmed"])
        assertEquals(45, report["ident"].asObject()!!["faceclawRevision"].asInt())
        assertEquals(255, report["ident"].asObject()!!["flags"].asInt())
    }

    @Test
    fun theGlassesMayTakeAWhileToComeBack() {
        val io = FakeIo()
        // Not found for the first few tries after the install; the very first connect is before it.
        var armed = false
        val result = run(object : StockLink by io {
            override fun connect(address: String, timeoutMs: Int): Boolean {
                if (io.installed && !armed) {
                    armed = true
                    io.offlineConnects = 3
                }
                return io.connect(address, timeoutMs)
            }
        })
        assertEquals(true, result.success, result.detail)
        assertEquals(1 + 4, io.connects)
    }

    @Test
    fun aLowBatteryStopsBeforeTheUpdateStarts() {
        val io = FakeIo()
        io.battery = 30
        val result = run(io)
        assertEquals(false, result.success)
        assertTrue("30%" in result.detail, result.detail)
        assertFalse(io.started)
    }

    @Test
    fun glassesWithoutRoomOrBusyRefuseBeforeTheUpdateStarts() {
        val full = FakeIo().also { it.space = false }
        assertEquals(false, run(full).success)
        assertFalse(full.started)
        val busy = FakeIo().also { it.idle = false }
        val result = run(busy)
        assertEquals(false, result.success)
        assertTrue("busy" in result.detail, result.detail)
        assertFalse(busy.started)
    }

    @Test
    fun glassesBoundToAnotherPhoneAskForPairingMode() {
        val io = FakeIo().also { it.boundTo = OTHER_PHONE }
        val result = run(io)
        assertEquals(false, result.success)
        assertTrue("pairing mode" in result.detail, result.detail)
        assertTrue("pairing" in result.states)
        assertTrue(io.hangUps >= 2, "it keeps asking while the window lasts")
        assertFalse(io.started)
    }

    @Test
    fun glassesInPairingModeBindToThisPhone() {
        val io = FakeIo()
        assertEquals(true, run(io, RayNeoIoFlashFlow.Mode.PROBE).success)
        assertContentEquals(PHONE.phoneId, io.boundTo)
    }

    @Test
    fun aDropMidTransferFailsWithoutInstalling() {
        val io = FakeIo().also { it.dropAtSlice = 3 }
        val result = run(io)
        assertEquals(false, result.success)
        assertFalse(io.installed)
        assertFalse("rebooting" in result.states)
    }

    @Test
    fun anUnconfirmedInstallIsAFailure() {
        val io = FakeIo().also { it.confirmAfterInstall = false }
        val result = run(io)
        assertEquals(false, result.success)
        assertTrue("didn't confirm" in result.detail, result.detail)
    }

    @Test
    fun aDamagedPackageFailsBeforeConnecting() {
        val io = FakeIo()
        val listener = FlashRecorder()
        RayNeoIoFlashFlow(io, GLASSES, "/pkg", RayNeoIoFlashFlow.Mode.FLASH, PHONE, "1.0.4.12", 1, 300, listener, FAST, testPlatform(),
            pkg::read, { path -> pkg.size(path) - (if (path.endsWith("nuttx_ap.bin")) 1 else 0) }).run()
        assertEquals(false, listener.success)
        assertTrue("damaged" in listener.detail, listener.detail)
        assertEquals(0, io.connects)
    }

    @Test
    fun aProbeReportsStockFirmware() {
        val io = FakeIo()
        val result = run(io, RayNeoIoFlashFlow.Mode.PROBE)
        assertEquals(true, result.success)
        val report = Json.parseObject(result.detail)
        assertEquals("Strix OS 1.0.4.12", report["osVersion"])
        assertEquals(80, report["battery"].asInt())
        assertNull(report["ident"])
        assertFalse(io.started)
    }

    @Test
    fun aProbeReportsTheCustomFirmware() {
        val io = FakeIo().also { it.custom = true }
        val report = Json.parseObject(run(io, RayNeoIoFlashFlow.Mode.PROBE).detail)
        assertEquals("FaceclawCFW-IO/15", report["ident"].asObject()!!["name"])
        assertEquals(45, report["ident"].asObject()!!["faceclawRevision"].asInt())
    }

    @Test
    fun slicesAreClampedToTheFileAndTheMaximum() {
        val file = noise(60_000, 5)
        assertEquals(RayNeoIoFlashFlow.MAX_SLICE_BYTES, RayNeoIoFlashFlow.slice(file, 0, 100_000).size)
        assertContentEquals(file.copyOfRange(59_000, 60_000), RayNeoIoFlashFlow.slice(file, 59_000, 4_000))
        assertEquals(0, RayNeoIoFlashFlow.slice(file, 70_000, 10).size)
    }
}
