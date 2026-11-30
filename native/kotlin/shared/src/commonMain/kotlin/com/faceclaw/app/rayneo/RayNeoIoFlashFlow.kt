package com.faceclaw.app

import kotlin.concurrent.Volatile
import kotlin.jvm.JvmField
import kotlin.random.Random

/**
 * Who the phone says it is to a RayNeo iO. The glasses bind to the first identity that completes guest authentication
 * and hang up on any other until put in pairing mode, so the flasher must use the session's identity.
 */
class RayNeoIoIdentity(
    @JvmField val phoneId: ByteArray,
    @JvmField val phoneName: String,
    @JvmField val manufacturer: String,
    @JvmField val model: String,
)

class RayNeoIoFlashTimings(
    @JvmField val connectTimeoutMs: Int = ConnectionOptions.CONNECT_TIMEOUT_MS,
    @JvmField val servicesTimeoutMs: Int = ConnectionOptions.SERVICES_TIMEOUT_MS,
    @JvmField val descriptorTimeoutMs: Int = ConnectionOptions.DESCRIPTOR_TIMEOUT_MS,
    @JvmField val writeTimeoutMs: Int = ConnectionOptions.WRITE_TIMEOUT_MS,
    @JvmField val handshakeReplyMs: Long = 5_000,
    @JvmField val retryDelayMs: Long = 2_000,
    @JvmField val preflightReplyMs: Long = 15_000,
    @JvmField val startReplyMs: Long = 30_000,
    /** Between the glasses' requests during the transfer. */
    @JvmField val requestGapMs: Long = 60_000,
    /** After the install request, for the glasses to go down to reboot. */
    @JvmField val rebootDisconnectMs: Long = 120_000,
    /** For them to come back (a reboot plus reconnect took about a minute on hardware). */
    @JvmField val rebootReturnMs: Long = 300_000,
    @JvmField val identReplyMs: Long = 3_000,
    @JvmField val identTries: Int = 4,
    @JvmField val idleTries: Int = 10,
    @JvmField val idleIntervalMs: Long = 2_000,
)

/**
 * Installs an OTA package on a RayNeo iO over the stock business-9 protocol, or asks the glasses what they run. A port
 * of the Glassly SDK's RayNeoIOFlasher (MIT, tetramo-labs/glassly) as faceclaw-rayneo-cfw/tools/rayneo-io-mac runs it,
 * which is how the custom firmware was first flashed.
 *
 * The package is a directory holding OtaFileInfo.json and the files it lists, as the phone built it from RayNeo's stock
 * archive (app/rayneo/firmware-builder.ts). After preflight (version, battery, free space, idle, start) the glasses pull
 * the manifest and then slices of each file; nothing changes on them until they ask to install. They then reboot, and
 * the install counts only once they come back reporting it confirmed. Last, the custom firmware's link is QUERYed for
 * IDENT, so the report says what runs now.
 *
 * [run] blocks; the worker thread is the host's. The report ([FaceclawFirmwareFlasherListener.onComplete]) is JSON:
 * `{"osVersion","otaState","confirmed","battery","ident":{"name","revision","flags","faceclawRevision"}|null}`.
 */
class RayNeoIoFlashFlow(
    private val link: StockLink,
    private val address: String,
    private val packageDir: String,
    private val mode: Mode,
    private val identity: RayNeoIoIdentity,
    /** What the glasses are told the package is (`Strix OS` is added). */
    private val otaVersion: String,
    /** What the free-space check is told: the size of the package as an OTA zip. */
    private val otaSize: Long,
    /** How long to keep trying to reach the glasses, including while they refuse this phone. */
    private val connectWindowMs: Long,
    private val listener: FaceclawFirmwareFlasherListener,
    private val timings: RayNeoIoFlashTimings = RayNeoIoFlashTimings(),
    private val platform: ProtocolPlatform = protocolPlatform(),
    private val readFile: (String) -> ByteArray = ::readFileData,
    private val fileSize: (String) -> Long = ::fileLength,
) : StockLinkListener {
    enum class Mode {
        /** Install the package. */
        FLASH,
        /** Only report what the glasses run. */
        PROBE,
    }

    companion object {
        const val TAG = "FaceclawRayNeoFlash"
        const val MIN_BATTERY_PERCENT = 50
        const val OTA_VERSION = 1
        const val OTA_BATTERY = 2
        const val OTA_SPACE = 3
        const val OTA_START = 4
        const val OTA_REQUEST_VERSION = 5
        const val OTA_REQUEST_MANIFEST = 6
        const val OTA_REQUEST_SLICE = 7
        const val OTA_PROGRESS = 8
        const val OTA_INSTALL = 9
        const val OTA_PROGRESS_ALT = 10
        const val OTA_IDLE = 11
        const val MANIFEST_NAME = "OtaFileInfo.json"
        const val INSTALLER_PROGRESS_NAME = "ota_installer_progress.bin"
        const val MAX_SLICE_BYTES = 51_200
        const val PAIRING_HINT = "The glasses aren't accepting this phone. Put them in pairing mode: on the charger, " +
            "hold the button about 5 seconds until the light blinks blue. Then retry."

        fun mode(name: String): Mode = when (name) {
            "flash" -> Mode.FLASH
            "probe" -> Mode.PROBE
            else -> throw IllegalArgumentException("unknown mode $name")
        }

        /** The bytes a slice request gets: start and size clamped to the file and to [MAX_SLICE_BYTES]. */
        fun slice(file: ByteArray, start: Long, size: Int): ByteArray {
            val from = minOf(start, file.size.toLong()).toInt()
            val to = minOf(from + minOf(size, MAX_SLICE_BYTES), file.size)
            return file.copyOfRange(from, to)
        }

        internal fun int(value: Any?): Int? = when (value) {
            is String -> value.trim().toIntOrNull()
            is Boolean -> null
            else -> value.asInt()
        }

        internal fun bool(value: Any?): Boolean? = when (value) {
            is Boolean -> value
            is String -> when (value.trim().lowercase()) {
                "true", "1" -> true
                "false", "0" -> false
                else -> null
            }
            else -> value.asLong()?.let { it != 0L }
        }
    }

    /** One file the manifest lists. */
    class ManifestRow(@JvmField val name: String, @JvmField val size: Long, @JvmField val burnMode: Int) {
        /** The files the installer burns, whose bytes count toward progress. */
        val countsTowardProgress: Boolean get() = burnMode == 1 || burnMode == 2 || name == INSTALLER_PROGRESS_NAME
    }

    private class LinkLostException(what: String) : Exception("the glasses disconnected while waiting for $what")

    /** The glasses hung up at the version request: bound to another phone, or not in pairing mode. */
    private class PairingRefusedException : Exception("the glasses refused this phone")

    private class CancelledException : Exception("Cancelled.")

    private val condition = platform.createCondition()
    private val sleeper = InterruptibleSleep(platform)
    private val reassembler = RayNeoIoProtocol.FrameReassembler()
    private val inbox = ArrayDeque<RayNeoIoProtocol.Envelope>()
    private var linkUp = false
    private var versionReply: RayNeoIoProtocol.VersionReply? = null
    private var authReply: ByteArray? = null
    private var ident: RayNeoIoProtocol.Ident? = null
    private var messageNumber = Random.nextInt(0, 0x10000)

    private var cachedName: String? = null
    private var cachedBytes = ByteArray(0)

    @Volatile
    private var cancelled = false

    fun cancel() {
        cancelled = true
        condition.withLock { condition.signalAll() }
        sleeper.interrupt()
    }

    fun run() {
        link.setListener(this)
        try {
            if (mode == Mode.PROBE) probe() else flash()
        } catch (e: Exception) {
            val message = if (cancelled) "Cancelled." else StockLinkSession.messageOf(e)
            log("failed: $message")
            listener.onState("error", message)
            listener.onComplete(false, message)
        } finally {
            quietly { link.disconnect(address) }
        }
    }

    private fun probe() {
        listener.onState("connecting", "")
        bringUp(connectWindowMs)
        listener.onState("checking", "")
        val version = request(OTA_VERSION, "{}", timings.preflightReplyMs)
        val battery = try {
            int(request(OTA_BATTERY, "{}", timings.preflightReplyMs)["BatteryLevel"])
        } catch (e: StockTimeoutException) {
            null
        }
        listener.onComplete(true, report(version, battery, identify()))
    }

    private fun flash() {
        listener.onState("validating", "")
        val (manifestText, rows) = openPackage()
        val total = rows.filter { it.countsTowardProgress }.sumOf { it.size }.coerceAtLeast(1L)
        log("package: ${rows.size} files, ${rows.sumOf { it.size }} bytes, told the glasses it is $otaSize bytes")

        listener.onState("connecting", "")
        bringUp(connectWindowMs)

        listener.onState("checking", "")
        val before = request(OTA_VERSION, "{}", timings.preflightReplyMs)
        log("glasses run ${before["OsVersion"].asString() ?: "an unknown version"}")
        val battery = int(request(OTA_BATTERY, "{}", timings.preflightReplyMs)["BatteryLevel"]) ?: -1
        log("battery $battery%")
        if (battery < MIN_BATTERY_PERCENT) {
            throw IllegalStateException("The glasses' battery is at $battery%. Charge them to at least $MIN_BATTERY_PERCENT% first.")
        }
        requireResult(request(OTA_SPACE, Json.write(mapOf("OtaSize" to otaSize)), timings.preflightReplyMs), "The glasses have no room for the update.")
        requireResult(request(OTA_IDLE, "{}", timings.preflightReplyMs), "The glasses are busy. Wait a moment and retry.")
        requireResult(request(OTA_START, Json.write(mapOf("Mode" to 2)), timings.startReplyMs), "The glasses refused to start the update.")

        listener.onState("flashing", "")
        serve(manifestText, rows, total)

        listener.onState("rebooting", "")
        if (!waitUntil(timings.rebootDisconnectMs) { !linkUp }) {
            log("still connected ${timings.rebootDisconnectMs / 1000} s after the install request; dropping the link")
            quietly { link.disconnect(address) }
        }
        condition.withLock { linkUp = false }
        sleeper.sleep(timings.retryDelayMs)
        throwIfCancelled()
        try {
            bringUp(timings.rebootReturnMs)
        } catch (e: CancelledException) {
            throw e
        } catch (e: Exception) {
            throw IllegalStateException("The glasses haven't come back from installing the update (${StockLinkSession.messageOf(e)}). " +
                "Leave them on the charger for a few minutes, then check them from Faceclaw.")
        }

        listener.onState("verifying", "")
        val after = request(OTA_VERSION, "{}", timings.startReplyMs)
        val state = (after["OtaValidationState"].asString() ?: "").lowercase()
        val confirmed = bool(after["OtaValidationConfirmed"]) ?: false
        if (!confirmed || state != "idle") {
            throw IllegalStateException("The glasses didn't confirm the update (state ${state.ifEmpty { "unknown" }}, confirmed $confirmed).")
        }
        // The confirmed version reply is what proves the install. Idle only says whether the launcher has settled,
        // which can lag the reconnect by several seconds: wait for it, as that is when the custom firmware answers.
        var idle = false
        for (attempt in 0 until timings.idleTries) {
            if (attempt > 0) sleeper.sleep(timings.idleIntervalMs)
            throwIfCancelled()
            idle = bool(request(OTA_IDLE, "{}", timings.preflightReplyMs)["Result"]) ?: false
            if (idle) break
        }
        if (!idle) log("confirmed, but the glasses still report busy")
        val ident = identify()
        listener.onState("done", "")
        listener.onComplete(true, report(after, null, ident))
    }

    /** Preflight is over: serve the glasses' requests until they ask to install. */
    private fun serve(manifestText: String, rows: List<ManifestRow>, total: Long) {
        val served = HashMap<String, Long>()
        var timeout = timings.startReplyMs
        while (true) {
            val envelope = nextOta(timeout, "the glasses' next request")
            when (envelope.type) {
                OTA_REQUEST_VERSION -> {
                    send(RayNeoIoProtocol.BUSINESS_OTA, RayNeoIoProtocol.encodeEnvelope(RayNeoIoProtocol.Envelope(
                        envelope.type, Json.write(mapOf("OtaVersion" to "Strix OS $otaVersion")))))
                    timeout = timings.startReplyMs
                }
                OTA_REQUEST_MANIFEST -> {
                    log("sending the manifest")
                    send(RayNeoIoProtocol.BUSINESS_OTA, RayNeoIoProtocol.encodeEnvelope(RayNeoIoProtocol.Envelope(envelope.type, manifestText)))
                    timeout = timings.requestGapMs
                }
                OTA_REQUEST_SLICE -> {
                    val request = Json.parse(envelope.json).asObject()
                    val name = request?.get("Name").asString()
                    val start = request?.get("Start").asLong()
                    val size = int(request?.get("Size"))
                    if (name == null || start == null || size == null || start < 0 || size < 0) {
                        throw IllegalStateException("The glasses sent a malformed request: ${envelope.json}")
                    }
                    val index = rows.indexOfFirst { it.name == name }
                    if (index < 0) throw IllegalStateException("The glasses asked for $name, which the package doesn't have.")
                    val bytes = slice(fileBytes(name), start, size)
                    // The request's JSON goes back as is, with the bytes.
                    send(RayNeoIoProtocol.BUSINESS_OTA, RayNeoIoProtocol.encodeEnvelope(RayNeoIoProtocol.Envelope(envelope.type, envelope.json, bytes)))
                    if (rows[index].countsTowardProgress) {
                        served[name] = maxOf(served[name] ?: 0L, minOf(start + bytes.size, rows[index].size))
                    }
                    listener.onProgress("glasses", index + 1, rows.size, 0, 0, minOf(served.values.sum(), total), total)
                    timeout = timings.requestGapMs
                }
                OTA_PROGRESS, OTA_PROGRESS_ALT -> log("progress ${envelope.json}")
                OTA_INSTALL -> {
                    log("the glasses are installing the update")
                    cachedName = null
                    cachedBytes = ByteArray(0)
                    return
                }
                else -> log("ignoring OTA message ${envelope.type} ${envelope.json.take(160)}")
            }
        }
    }

    // ---- the package -----------------------------------------------------------

    private fun openPackage(): Pair<String, List<ManifestRow>> {
        val manifestText = try {
            readFile("$packageDir/$MANIFEST_NAME").decodeToString()
        } catch (e: Exception) {
            throw IllegalStateException("The firmware package is missing its manifest.", e)
        }
        val rows = (Json.parse(manifestText).asArray() ?: throw IllegalStateException("The firmware package's manifest is not a list."))
            .map { item ->
                val row = item.asObject() ?: throw IllegalStateException("The firmware package's manifest has a bad row.")
                val name = row["Name"].asString() ?: throw IllegalStateException("A manifest row has no name.")
                if (name.isEmpty() || name.contains('/') || name == "..") throw IllegalStateException("Bad file name in the manifest: $name")
                ManifestRow(name, row["Size"].asLong() ?: -1L, int(row["BurnMode"]) ?: 0)
            }
        if (rows.isEmpty()) throw IllegalStateException("The firmware package lists no files.")
        for (row in rows) {
            val size = fileSize("$packageDir/${row.name}")
            if (size != row.size) throw IllegalStateException("The firmware package is damaged: ${row.name} is $size bytes, not ${row.size}.")
        }
        return manifestText to rows
    }

    /** One file at a time stays in memory: the glasses ask for each in order. */
    private fun fileBytes(name: String): ByteArray {
        if (cachedName != name) {
            cachedBytes = readFile("$packageDir/$name")
            cachedName = name
        }
        return cachedBytes
    }

    // ---- connecting --------------------------------------------------------------

    /** Connect and authenticate, retrying until [windowMs] is up (the glasses may be rebooting, or out of pairing mode). */
    private fun bringUp(windowMs: Long) {
        val deadline = now() + windowMs
        var attempts = 0
        while (true) {
            throwIfCancelled()
            attempts++
            val refused: Boolean
            val reason: String
            try {
                connectOnce()
                return
            } catch (e: CancelledException) {
                throw e
            } catch (e: PairingRefusedException) {
                refused = true
                reason = StockLinkSession.messageOf(e)
                listener.onState("pairing", PAIRING_HINT)
            } catch (e: Exception) {
                refused = false
                reason = StockLinkSession.messageOf(e)
            }
            log("connect attempt $attempts: $reason")
            quietly { link.disconnect(address) }
            condition.withLock { linkUp = false }
            if (now() + timings.retryDelayMs >= deadline) {
                throw IllegalStateException(if (refused) PAIRING_HINT
                    else "Couldn't reach the glasses ($reason). Take them out of the case, keep them near the phone, and make sure no other app is connected to them.")
            }
            sleeper.sleep(timings.retryDelayMs)
        }
    }

    private fun connectOnce() {
        condition.withLock {
            linkUp = false
            reassembler.reset()
            inbox.clear()
            versionReply = null
            authReply = null
            ident = null
        }
        if (!link.connect(address, timings.connectTimeoutMs)) throw IllegalStateException("not found")
        condition.withLock { linkUp = true }
        link.prepareLink(address, RayNeoIoBle.REQUESTED_MTU, timings.connectTimeoutMs)
        if (!link.discoverServices(address, timings.servicesTimeoutMs)) throw IllegalStateException("service discovery failed")
        if (!link.hasCharacteristic(address, RayNeoIoBle.NOTIFY_CHAR_UUID)) throw IllegalStateException("not a RayNeo iO")
        if (!link.enableNotifications(address, RayNeoIoBle.NOTIFY_CHAR_UUID, timings.descriptorTimeoutMs)) {
            throw IllegalStateException("couldn't subscribe to the glasses")
        }
        // Glasses bound to another phone (or not in pairing mode) hang up ~100 ms after this request.
        send(RayNeoIoProtocol.BUSINESS_HANDSHAKE, RayNeoIoProtocol.versionRequest(
            identity.phoneId, identity.phoneName, identity.manufacturer, identity.model))
        val reply = try {
            awaitValue(timings.handshakeReplyMs, "the version reply") { versionReply }
        } catch (e: LinkLostException) {
            throw PairingRefusedException()
        }
        if (reply.accountBound) throw PairingRefusedException()
        log("glasses ${hex(reply.glassesId)} serial ${reply.serial} protocol ${reply.protocolVersion}")
        val random = Random.nextBytes(4)
        send(RayNeoIoProtocol.BUSINESS_HANDSHAKE, RayNeoIoProtocol.guestAuthRequest(random, identity.phoneId, reply.glassesId))
        val proof = awaitValue(timings.handshakeReplyMs, "guest authentication") { authReply }
        if (!RayNeoIoProtocol.verifyGuestAuthReply(proof, identity.phoneId, reply.glassesId)) {
            throw IllegalStateException("guest authentication failed")
        }
    }

    // ---- requests ----------------------------------------------------------------

    private fun request(type: Int, json: String, timeoutMs: Long): Map<String, Any?> {
        condition.withLock { inbox.clear() }
        send(RayNeoIoProtocol.BUSINESS_OTA, RayNeoIoProtocol.encodeEnvelope(RayNeoIoProtocol.Envelope(type, json)))
        val deadline = now() + timeoutMs
        while (true) {
            val envelope = nextOta(deadline - now(), "the reply to OTA message $type")
            if (envelope.type == type) return Json.parse(envelope.json).asObject() ?: emptyMap()
            log("ignoring OTA message ${envelope.type} while waiting for $type")
        }
    }

    private fun requireResult(reply: Map<String, Any?>, refusal: String) {
        if (bool(reply["Result"]) != true) throw IllegalStateException(refusal)
    }

    /** QUERY the custom firmware's link; stock firmware stays silent. */
    private fun identify(): RayNeoIoProtocol.Ident? {
        for (attempt in 1..timings.identTries) {
            throwIfCancelled()
            send(RayNeoIoProtocol.BUSINESS_CFW, RayNeoIoProtocol.controlPacket(RayNeoIoProtocol.CTRL_QUERY))
            try {
                return awaitValue(timings.identReplyMs, "IDENT") { ident }
            } catch (e: StockTimeoutException) {
                // stock firmware, or a launcher that hasn't settled yet
            }
        }
        return null
    }

    private fun report(version: Map<String, Any?>, battery: Int?, ident: RayNeoIoProtocol.Ident?): String {
        val identJson = ident?.let {
            mapOf("name" to it.name, "revision" to it.revision, "flags" to it.flags, "faceclawRevision" to it.faceclawRevision)
        }
        log("glasses run ${version["OsVersion"].asString() ?: "?"}, " +
            (if (ident == null) "no custom firmware" else "${ident.name} flags 0x${ident.flags.toString(16)} Faceclaw ${ident.faceclawRevision}"))
        return Json.write(mapOf(
            "osVersion" to (version["OsVersion"].asString() ?: ""),
            "otaState" to (version["OtaValidationState"].asString() ?: ""),
            "confirmed" to (bool(version["OtaValidationConfirmed"]) ?: false),
            "battery" to battery,
            "ident" to identJson,
        ))
    }

    private fun send(business: Int, payload: ByteArray) {
        throwIfCancelled()
        if (!condition.withLock { linkUp }) confirmLinkDown("a write")
        val number = condition.withLock {
            val n = messageNumber and 0xffff
            messageNumber = (messageNumber + 1) and 0xffff
            n
        }
        val frame = RayNeoIoProtocol.encodeFrame(number, business, payload)
        val writes = RayNeoIoProtocol.writes(frame, link.negotiatedMtu(address))
        if (!link.writeFrames(address, RayNeoIoBle.WRITE_CHAR_UUID, writes, GattWriteMode.WITHOUT_RESPONSE, timings.writeTimeoutMs)) {
            throw LinkLostException("a write")
        }
    }

    // ---- waiting -----------------------------------------------------------------

    private fun <T : Any> awaitValue(timeoutMs: Long, what: String, value: () -> T?): T {
        val deadline = now() + timeoutMs
        while (true) {
            val got: T? = condition.withLock {
                var v = value()
                while (v == null && linkUp && !cancelled && now() < deadline) {
                    condition.awaitMs((deadline - now()).coerceIn(1L, 200L))
                    v = value()
                }
                v
            }
            if (got != null) return got
            if (cancelled) throw CancelledException()
            if (now() >= deadline) throw StockTimeoutException("timed out waiting for $what")
            confirmLinkDown(what)
        }
    }

    /**
     * The link looked down. A late callback from an earlier connection can say so too, so ask the link itself, outside
     * the lock: throws when it is down, else marks it up again.
     */
    private fun confirmLinkDown(what: String) {
        if (!link.isConnected(address)) throw LinkLostException(what)
        condition.withLock { linkUp = true }
    }

    private fun nextOta(timeoutMs: Long, what: String): RayNeoIoProtocol.Envelope =
        awaitValue(timeoutMs, what) { inbox.removeFirstOrNull() }

    private fun waitUntil(timeoutMs: Long, done: () -> Boolean): Boolean {
        val deadline = now() + timeoutMs
        condition.withLock {
            while (!done()) {
                if (cancelled) throw CancelledException()
                val left = deadline - now()
                if (left <= 0) return false
                condition.awaitMs(minOf(left, 200L))
            }
            return true
        }
    }

    private fun throwIfCancelled() {
        if (cancelled) throw CancelledException()
    }

    private fun now(): Long = platform.elapsedRealtimeMs()

    private fun log(line: String) = listener.onLog(line)

    private fun hex(bytes: ByteArray): String = bytes.joinToString("") { (it.toInt() and 255).toString(16).padStart(2, '0') }

    private inline fun quietly(action: () -> Unit) {
        try {
            action()
        } catch (ignored: Exception) {
        }
    }

    // ---- inbound -----------------------------------------------------------------

    override fun onNotification(address: String, characteristicUuid: String, data: ByteArray) {
        if (!characteristicUuid.equals(RayNeoIoBle.NOTIFY_CHAR_UUID, ignoreCase = true)) return
        condition.withLock {
            for (frame in reassembler.ingest(data)) {
                when (frame.business) {
                    RayNeoIoProtocol.BUSINESS_HANDSHAKE -> {
                        val version = RayNeoIoProtocol.parseVersionReply(frame.payload)
                        if (version != null) versionReply = version
                        else if (RayNeoIoProtocol.isGuestAuthReply(frame.payload)) authReply = frame.payload
                    }
                    RayNeoIoProtocol.BUSINESS_OTA -> RayNeoIoProtocol.decodeEnvelope(frame.payload)?.let { inbox.addLast(it) }
                    RayNeoIoProtocol.BUSINESS_CFW -> {
                        if (frame.payload.isNotEmpty() && frame.payload[0].toInt() == RayNeoIoProtocol.KIND_IDENT) {
                            ident = RayNeoIoProtocol.parseIdent(frame.payload)
                        }
                    }
                }
            }
            condition.signalAll()
        }
    }

    override fun onConnectionStateChange(address: String, connected: Boolean) {
        if (connected) return
        condition.withLock {
            linkUp = false
            condition.signalAll()
        }
    }
}
