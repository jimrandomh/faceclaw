package com.faceclaw.app

import kotlin.concurrent.Volatile
import kotlin.jvm.JvmField

/**
 * The Faceclaw glasses session: connect/auth/prelude, the send scheduler and CFW
 * message window, the image pipeline, and every EvenHub/CFW control the app
 * drives. Platform-neutral; GATT goes through [SessionLink], side effects
 * through [SessionHost], clocks/locks through [ProtocolPlatform]. The worker
 * thread that runs [run] is started by the host from [start].
 *
 * The class body holds the state and the public API; the scheduler, image
 * pipeline and control helpers are extension functions in the sibling files
 * (GlassesSessionSend.kt, GlassesSessionControls.kt), which is why the state is
 * `internal` rather than private.
 *
 * Locking: [monitor] guards session state (reentrant); its wait sites are the
 * public blocking waits and the connect settling sleep, each of which holds the
 * lock exactly once. [desiredTilesLock] guards the desired-frame slot and is
 * taken inside the monitor where both are needed.
 */
class GlassesSessionCore(
    internal val link: SessionLink,
    internal val host: SessionHost,
    internal val frameTimings: FrameTimingsCore,
    internal val platform: ProtocolPlatform,
    rightAddress: String?,
    leftAddress: String?,
    ringAddress: String?,
) : FaceclawBleListener {
    companion object {
        const val TAG = "FaceclawComm"

        /** Relay-frame signature ('A','N') checked by [rawFrameTap]. */
        internal const val RELAY_TAG_A: Byte = 0x41
        internal const val RELAY_TAG_N: Byte = 0x4e

        // Local metadata for custom-command bookkeeping, not an EvenHub container.
        // Submitted frames supply pixel geometry; the stock layout only captures input.
        internal val DASHBOARD_TILE: BleProtocol.ImageTileOptions =
            BleProtocol.ImageTileOptions("img00", 10, 0, 0, 576, 288)

        internal const val FACECLAW_WAKE_LEASE_RENEW_MS = 45_000L
        // The glasses report silent mode as the wearer asks for it, show a page about it for some
        // 3 s, and only then switch and report it again. A settings read in between still says off.
        internal const val SILENT_ENTRY_MS = 5_000L
        // Entering and leaving silent mode, a page each. Not reported off by then: read it instead.
        internal const val SILENT_LEAVE_MS = 8_000L
        internal const val FACECLAW_WAKE_CONTROL_WAIT_MS = 1_500L
        internal const val CFW_CLEANUP_WAIT_MS = 4_000L
        /** How long an arm gets to hang up after a release request; it normally takes a few connection intervals. */
        internal const val LINK_RELEASE_WAIT_MS = 1_500
        internal const val COMPASS_REPORT_INTERVAL_MS = 100
        internal const val COMPASS_MIN_CHANGE_DEGREES = 0

        // A timed-out benchmark message aborts the run, but its already-in-flight
        // peers still time out one by one; keep the window comfortably below
        // MAX_CONSECUTIVE_ACK_TIMEOUTS so a dead run can't escalate into a
        // transport-failure reconnect all by itself.
        internal const val BENCHMARK_MAX_WINDOW = 6

        internal fun chargingStatusText(battery: Int): String {
            return if (battery >= 0)
                "Glasses charging. Battery $battery%."
            else
                "Glasses charging."
        }

        internal fun timestamp(elapsedMs: Long): String {
            val wallMs = currentTimeMillis()
            return formatLocalTime(wallMs, "yyyy-MM-dd HH:mm:ss.SSS") + " elapsed=${elapsedMs}ms"
        }

        private fun requireAddress(name: String, address: String?): String {
            if (address == null || address.trim().isEmpty()) {
                throw IllegalArgumentException("$name is required")
            }
            return address.trim()
        }

        internal fun hex(data: ByteArray?): String {
            if (data == null || data.isEmpty()) {
                return ""
            }
            val out = CharArray(data.size * 2)
            val digits = "0123456789abcdef".toCharArray()
            for (i in data.indices) {
                val value = data[i].toInt() and 0xff
                out[i * 2] = digits[value ushr 4]
                out[i * 2 + 1] = digits[value and 0x0f]
            }
            return out.concatToString()
        }

        internal fun safeMessage(t: Throwable?): String {
            if (t == null) {
                return "unknown"
            }
            val trace = t.stackTraceToString()
            if (trace.trim().isNotEmpty()) {
                return trace
            }
            val message = t.message
            return if (message == null || message.trim().isEmpty()) t.toString() else message
        }
    }

    internal val interruptibleSleep = InterruptibleSleep(platform)
    internal val monitor = SessionMonitor(platform)
    internal val rightAddress: String = requireAddress("rightAddress", rightAddress)
    internal val leftAddress: String = requireAddress("leftAddress", leftAddress)
    internal val ringAddress: String = ringAddress?.trim() ?: ""

    @Volatile internal var listener: FaceclawBleCommunicatorListener? = null

    /** G2 unless [useRayNeoIo] was called before [start]. */
    @Volatile internal var glassesType = GlassesType.G2
    /** RayNeo iO link state (GlassesSessionIo.kt); guarded by [monitor]. */
    internal val io = IoSessionState()
    /** Even G1 link state (GlassesSessionG1.kt); guarded by [monitor]. */
    internal val g1 = G1SessionState()

    /**
     * Optional tap for relay frames the session does not interpret: notifications on the
     * right arm's data characteristic whose first two bytes are 'A','N' (the iOS ANCS
     * notification relay, consumed by the phone-side ANCS client). Unset (Android) they
     * fall through to the normal frame parser exactly as before. Called on the BLE thread.
     */
    @Volatile internal var rawFrameTap: ((ByteArray) -> Unit)? = null
    internal val imuListeners = CopyOnWriteList<FaceclawImuListener>(platform)
    /** A compass subscriber plus the dispatcher it registered from (see addCompassListener). */
    internal class CompassSubscription(
        @JvmField val listener: FaceclawCompassListener,
        @JvmField val dispatcher: SessionDispatcher,
    )

    internal val compassSubscriptions = CopyOnWriteList<CompassSubscription>(platform)
    internal val ambientLightListeners = CopyOnWriteList<FaceclawAmbientLightListener>(platform)
    internal val micStatusListeners = CopyOnWriteList<FaceclawMicStatusListener>(platform)
    internal val keyboardEventListeners = CopyOnWriteList<FaceclawKeyboardEventListener>(platform)
    internal val audioMonitorListeners = CopyOnWriteList<FaceclawAudioPacketListener>(platform)
    @Volatile internal var running = false
    @Volatile internal var userDisconnectRequested = false
    // Set when a connect attempt failed while an arm's OS bond is gone, or the
    // glasses reported firmware this app can't run: retrying is pointless until
    // the user re-pairs or installs the custom firmware, so the worker loop parks
    // instead of redialing. Cleared by start() (a fresh explicit connect).
    @Volatile internal var reconnectHalted = false
    // The Faceclaw firmware revision this app needs; see setRequiredFirmwareRevision.
    @Volatile internal var requiredFirmwareRevision = 0
    // Firmware info from a settings ack that failed requiredFirmwareRevision. While
    // set, driveSession sends nothing; the worker loop halts on it (handleIncompatibleFirmware).
    internal var incompatibleFirmware: BleProtocol.FirmwareInfo? = null

    internal var phase = "disconnected"
    internal var status = "Disconnected."

    internal var rightConnected = false
    internal var leftConnected = false
    internal var ringConnected = false
    internal var ringNotificationsReady = false
    // Ring connect/write/health waits must never park the glasses sender; they
    // run on their own worker (see GlassesSessionRing.kt). The link serializes
    // GATT operations per device address. Counted down when that worker exits.
    @Volatile internal var ringWorkerDone: Latch? = null
    // R1 health-data protocol (RingProtocol). The reassembler and the outbound
    // queue are both guarded by `monitor`. Page ACKs are queued rather than
    // written inline because notifications arrive on the GATT callback thread
    // and link.writeFrames() blocks waiting for the write callback, which that
    // same thread has to deliver — writing there would deadlock until the
    // write timeout. The ring worker drains the queue instead.
    internal val ringReassembler = RingProtocol.Reassembler()
    internal val ringOutbound = ArrayDeque<ByteArray>()
    /**
     * Ring-write backoff after a failed write (see writeRingFrame). Every ring
     * write shares the platform's GATT pipeline with the glasses, and a failing
     * one can hold it for the whole write timeout, so failures must not be
     * retried at ring-worker tick rate. Reset on each ring connect. Guarded by
     * `monitor`.
     */
    internal var ringWriteBlockedUntilMs = 0L
    internal var ringWriteFailures = 0
    /** Consecutive failed direct-ring connect attempts; stretches the retry delay. Guarded by `monitor`. */
    internal var ringConnectFailures = 0
    internal val ringHealthRecords = ArrayList<RingProtocol.HealthRecord>()
    /**
     * Total records ever appended to [ringHealthRecords], including every
     * one already consumed or evicted. Never reset.
     *
     * This is the identity behind the ingest watermark. Record N is the Nth
     * ever decoded this session, so a consumer that has durably stored
     * everything below some N can ask for exactly that much to be dropped
     * without racing the pages still arriving above it - see
     * [takeRingHealthBatch] and [clearRingHealthRecordsBelow]. A plain "clear
     * the list" could not do that: a page landing between the read and the
     * clear would be thrown away having never been ingested. Guarded by
     * `monitor`.
     */
    internal var ringHealthTotalAdded = 0L
    /**
     * The phone-side sequence counter. One counter shared by BOTH ring channels
     * (measured: 78 phone-to-ring writes in the reference capture step by
     * exactly +1 regardless of channel, restarting at 1 on a new connection).
     */
    internal var ringSeq = 0
    internal var ringNonce = 0
    /**
     * Response-driven health-pull state (2026-09-11). Set from
     * handleRingHealthNotification (GATT callback thread), waited on from
     * requestRingHealth (ring worker), both guarded by `monitor`. Replaces a
     * blind fixed-sleep loop - see requestRingHealth's own doc for why: a real
     * successful Even sync (extracted from `/tmp/btsnoop_fresh.log` on
     * bazzite-desktop, 2026-09-11) is response-paced, not sleep-paced, and
     * ACKs each DATA page immediately rather than after the whole run.
     */
    internal var ringHealthRspSeen = false
    /** Bumped once per decoded health DATA page (any type) so a waiter can
     * detect "a page just arrived" without polling ringHealthRecords. */
    internal var ringHealthPageCounter = 0
    /**
     * now() of the last time requestRingHealth() was attempted, or 0 if never.
     * Health data updates hourly at the source (heart rate/HRV/SpO2) or
     * slower, but a ring reconnect can happen far more often than that (BLE
     * drops, Doze, app restarts - live testing saw reconnects every few
     * seconds under load). Pulling on every reconnect would be pure waste even
     * ignoring the risk below; given the race condition documented on
     * requestRingHealth() - a request that loses its race may silently discard
     * real backlog rather than just delay it - it is actively worse than
     * waste, so this is throttled.
     */
    internal var ringHealthLastRequestedAtMs = 0L
    /**
     * Set by [requestRingHealthNow] from whatever thread the UI is on;
     * cleared by the ring worker, which is the only thread allowed to run the
     * pull. Guarded by `monitor`.
     */
    internal var ringHealthPullRequested = false
    /**
     * Aborted-pull retries spent since the last pull that COMPLETED its
     * sequence. Guarded by `monitor`. See RING_HEALTH_ABORTED_RETRY_LIMIT.
     */
    internal var ringHealthAbortedRetries = 0
    /**
     * Direct mode (configured role "glasses") only: the direct link has been
     * handed to the phone role for one health pull, and returns to the glasses
     * role when that pull ends, or at [ringHealthWindowDeadlineMs] if the
     * phone-role link never comes up. See beginRingHealthWindowLocked.
     * Guarded by `monitor`.
     */
    internal var ringHealthWindowActive = false
    internal var ringHealthWindowDeadlineMs = 0L
    /** Outcome of the last health pull, for the Ring status page. Guarded by `monitor`. */
    internal var lastRingHealthPullResult = ""
    internal var lastRingHealthPullAtMs = 0L
    /**
     * Timeout waiting for a health REQ's own RSP. In the reference capture
     * (a real successful Even sync) RSPs land within ~150ms; this only needs
     * to bound the pathological "ring stopped answering entirely" case.
     * Variable only so tests can shorten it.
     */
    internal var ringHealthRspTimeoutMs = 3000L
    /**
     * How long to keep waiting after the most recent DATA page for a health
     * type before deciding its transfer is over (or that there was never
     * going to be one). Chosen from the same reference capture: consecutive
     * pages for one type land well under a second apart, so 1.5s covers
     * that with real margin while still moving on quickly when a type
     * genuinely has nothing new. Variable only so tests can shorten it.
     */
    internal var ringHealthDataIdleMs = 1500L
    internal var sessionReady = false
    internal var fixedLayoutCreated = false
    internal var shutdownRequested = false
    // CFW firmware-debug-flags overlay (mode 7). Desired value pushed from TS; the
    // sub-op last sent this session (-1 = not yet), reset on (re)connect so the
    // overlay state is re-asserted on every reconnect and whenever the value changes.
    @Volatile internal var firmwareDebugFlagsEnabled = false
    internal var firmwareDebugFlagsLastSent = -1
    // Desired CFW mode-10 compass state. It survives reconnects; lastSent is
    // reset with each session so an open Compass window is re-asserted.
    /**
     * Who currently wants the stock compass running (the Compass window, the
     * Navigate worker, ...). The magnetometer is one shared resource, so it
     * stays on while any owner holds it and is released when the last lets go;
     * this keeps one app's release from silently switching off another's feed.
     */
    internal val compassOwners: MutableSet<String?> = HashSet()
    internal var compassControlLastSent = -1
    // Whether the glasses-side compass may still be running: set when an enable
    // is enqueued, cleared only when a disable is acked. Drives the forced
    // disable sent ahead of an EvenHub shutdown/suspend, since a pending
    // disable can be wiped by the shutdown's queue flush and the retry loop
    // does not run while shutdownRequested (magnetometer left on = battery drain).
    internal var compassMaybeOn = false
    internal var startupProbePending = false
    // Desired ownership of CFW's fail-open stock-wake lease (dashboard launch
    // and Even AI foreground takeover). This survives a transport reconnect;
    // the lease itself is volatile firmware state and is re-acquired once both
    // arms are ready.
    internal var faceclawWakeLeaseEnabled = false
    internal var lastFaceclawWakeLeaseQueuedAtMs = 0L
    internal var faceclawWakeControlGeneration = 0
    internal var faceclawWakeControlSentCount = 0
    internal var lastFaceclawFramebufferLeaseQueuedAtMs = 0L
    internal var faceclawFramebufferControlGeneration = 0
    internal var faceclawFramebufferControlSentCount = 0
    internal var faceclawWakePendingNonce = -1
    /**
     * The last firmware-info read said the glasses run Faceclaw's custom
     * firmware. Gates the private modes (cleanup, resource cache, ...) so stock
     * or third-party firmware never sees them; a revision mismatch halts the
     * session (handleIncompatibleFirmware), so no per-feature gating is needed
     * here.
     */
    internal var customFirmwareDetected = false
    /** [releaseArmLinks] ran for this start(): close() repeats disconnect(), and one request is enough. */
    private var armLinksReleased = false
    internal val brightnessPolicy = BrightnessPolicy()
    internal var brightnessSentVisible: Boolean? = null
    /** When a screen-off's blank frame may be sent, or 0 while none is held: see blankFrameHoldMsLocked. */
    internal var blankFrameHeldUntilMs = 0L
    internal var brightnessSentLevel = -1
    internal var brightnessAlsStartedAt = -2000L
    internal var brightnessDemoPolling = false
    internal var cfwCleanupDelivered = false
    internal var lastCfwCleanupAckMagic = 0

    internal var reconnectAfterMs = 0L
    // Failed connects/sessions since the last stable session; indexes RECONNECT_BACKOFF_MS.
    internal var consecutiveReconnects = 0
    internal var ringReconnectAfterMs = 0L
    internal var lastAckAtMs = 0L
    internal var lastIncomingAtMs = 0L
    internal var lastHeartbeatSentAtMs = 0L
    internal var lastHeartbeatAckedAtMs = 0L
    internal var lastConnectionOrInputAtMs = 0L
    internal var lastBatteryRefreshAtMs = 0L
    internal var imageRetryAfterMs = 0L
    internal var lastSessionReadyAtMs = 0L
    internal var lastEvenAppConflictAtMs = 0L
    internal var consecutiveAckTimeouts = 0
    internal var lastAudioControlAckMagic = 0

    internal val connectionOptions = ConnectionOptions()
    internal val magicPool = BleMagicPool(platform)
    internal val messageBuilder = MessageBuilder(magicPool)
    internal var nextTransportSeq = 0x40
    internal var nextMapSessionIdValue = 0
    internal var nextImageUpdateId = 1
    // Wire frame id for mode-3 deltas (CFW reorder/skip/dup diagnostic). uint16,
    // advanced by 1 per emitted delta; kept in [1, 0xfffe] to avoid the CFW's
    // 0xffff "empty" sentinel.
    internal var nextImageFrameId = 1
    internal var lastShutdownAckMagic = 0
    internal var lastShutdownExitAtMs = 0L
    internal var headsetBattery = -1
    internal var headsetCharging = -1
    internal var ringBattery = -1
    internal var ringCharging = -1
    // Battery read over the direct ring link (device-channel 00:01); preferred
    // over the glasses-relayed ringBattery while the ring is connected.
    internal var directRingBattery = -1
    internal var directRingCharging = -1
    // Ring diagnostics for the Developer > Ring status page (now() clock, 0 = never).
    internal var lastDirectRingNotifyAtMs = 0L
    internal var lastDirectRingInputAtMs = 0L
    internal var lastDirectRingInputLabel = ""
    internal var lastGlassesRingInputAtMs = 0L
    internal var lastGlassesRingInputLabel = ""
    internal var lastGlassesRingBatteryAtMs = 0L
    // Head-up (look-up wake) state from settings reads: -1 switch = not read yet.
    internal var headUpSwitch = -1
    internal var headUpAngle = 0
    internal var headUpCalibration = 0
    internal var headUpReadAtMs = 0L
    // The trigger pitch TS asked for (degrees, 1..90), or -1 to leave the glasses'
    // own setting alone. Reapplied after every read that disagrees with it.
    internal var desiredHeadUpTrigger = -1
    // The glasses' own switch and angle from before Faceclaw first changed them
    // (switch -1 = unknown): captured before the first write, or handed back by TS,
    // which persists them across app restarts. Written back while
    // headUpRestorePending (TS stopped managing the trigger), then forgotten once a
    // read confirms them.
    internal var headUpOriginalSwitch = -1
    internal var headUpOriginalAngle = 0
    internal var headUpRestorePending = false
    // Set after queueing a correction so the next settings read comes right away to
    // confirm it; cleared by that read, so a firmware that refuses the value is
    // retried on the normal poll cadence, not in a loop.
    internal var headUpVerifyPending = false
    internal var ringConnectedChangedAtMs = 0L
    internal var ringConnectCount = 0
    internal var lastDirectRingError = ""
    // What the glasses themselves said about their ring link (sid 0x80
    // RING_CONNECT_INFO / sid 0x91 ring events). The MAC is kept in wire byte
    // order so a reconnect can echo it back without guessing the order.
    internal var glassesRingMac: ByteArray? = null
    internal var glassesRingName = ""
    internal var lastGlassesRingReport = ""
    internal var lastGlassesRingReportAtMs = 0L
    // The last glasses ring-link command we sent, and how each temple answered.
    internal var lastRingLinkCommand = ""
    internal var lastRingLinkCommandAtMs = 0L
    internal var lastRingLinkResultR = ""
    internal var lastRingLinkResultL = ""
    // Which of the ring's two roles the direct link claims; see setDirectRingRole.
    internal var directRingRole = DIRECT_RING_ROLE_PHONE
    internal var ringRoleReconnectPending = false
    // Glasses-role direct link: the per-connection setup (legacy pair-auth +
    // touch source on) still to be written, what the ring made of the
    // pair-auth, and the once-per-connection target clear after a rejection.
    internal var ringGlassesSetupPending = false
    internal var directGlassesAuth = ""
    internal var directGlassesAuthAtMs = 0L
    internal var directGlassesAuthRetried = false
    // Last time we asked the glasses to unpair the ring for the direct link.
    internal var lastRingReleaseAtMs = 0L
    // Ring-side binding commands (system channel) waiting for the ring worker,
    // the one written and not yet answered, and the last one's outcome.
    internal val ringConfigQueue = ArrayDeque<RingConfigCommand>()
    internal var ringConfigAwaiting: RingConfigCommand? = null
    internal var lastRingConfigCommand = ""
    internal var lastRingConfigCommandAtMs = 0L
    internal var lastRingConfigResult = ""
    // Last direct-link notification nothing decoded (e.g. legacy-channel
    // frames while claiming the glasses role).
    internal var lastDirectRingRaw = ""
    internal var lastDirectRingRawAtMs = 0L
    // Last charging-case reading reported to the listener (-1 = none yet this
    // connection). See updateCaseInfoLocked.
    internal var caseBattery = -1
    internal var caseCharging = -1
    internal var caseDocked = -1
    // The session-start case read is still to be sent. It waits for the layout
    // (see the drive loop), so a firmware that ignores it can't delay the first frame.
    internal var caseInfoReadPending = false
    // When to read the battery after the case reported the glasses docking
    // (0 = not scheduled). See updateCaseInfoLocked and the drive loop.
    internal var dockedBatteryCheckAtMs = 0L
    // When the glasses said they were entering silent mode, until they say they have (0 = settled). See SILENT_ENTRY_MS.
    internal var silentEnteringAtMs = 0L
    internal var silentSinceMs = 0L
    // Silent mode: 1 = on, 0 = off, -1 = not yet known. See updateSilentModeLocked.
    internal var silentMode = -1
    internal var wearState = -1
    internal var phoneLockState = -1
    internal var lastPhoneLockCheckAtMs = 0L
    internal var audioCaptureActive = false
    // Glasses are in the charging case: nobody is wearing them, so display
    // communication pauses and only battery polls flow (see driveSession).
    internal var chargingMode = false
    @Volatile internal var audioPacketListener: FaceclawAudioPacketListener? = null

    // BLE bandwidth benchmark (Developer app). Streams no-op image payloads
    // (CFW mode 7 with an unused sub-op: parsed, acked, and discarded — stock
    // firmware likewise ignores unknown image modes) for a fixed duration with
    // a selectable message size and pipeline window, then reports throughput.
    // While active, desired-frame sends are held back and heartbeats are
    // satisfied by the benchmark's own acks, so the stream is the only image
    // traffic. All state below is guarded by `monitor`; results are read with
    // getBandwidthBenchmarkStatus() and survive until the next run starts.
    internal var benchmarkActive = false
    internal var benchmarkAborted = false
    internal var benchmarkMessageSize = 0
    internal var benchmarkWindowSize = 0
    internal var benchmarkDurationMs = 0
    internal var benchmarkLinkMode = 0
    internal var benchmarkLinkPending = false
    internal var benchmarkReadyAtMs = 0L
    internal var benchmarkStartAtMs = 0L     // first benchmark write; 0 until then
    internal var benchmarkDeadlineAtMs = 0L  // start + duration; MAX_VALUE until first write
    internal var benchmarkLastAckAtMs = 0L
    internal var benchmarkEndAtMs = 0L       // 0 while running; set when the run drains
    internal var benchmarkMessagesSent = 0
    internal var benchmarkMessageCounter = 0
    internal var benchmarkMessagesAcked = 0
    internal var benchmarkTimeouts = 0
    internal var benchmarkPayloadBytesAcked = 0L
    internal var benchmarkWireBytesAcked = 0L

    internal var displayedFingerprint = ""
    // The frame the firmware shadow will hold once the current image pipeline
    // drains: the most recently ENQUEUED image (headerless packed 4bpp, see
    // BmpUtil.pack4bppFromGray8), which is the correct base for the next delta
    // when frames are pipelined. Set at enqueue; cleared whenever the image
    // pipeline is cleared (clearAllMessagesLocked / clearMessagesOfKindLocked
    // "image"), so it is only ever read while it holds a valid current-session base.
    internal var lastEnqueuedPacked: ByteArray = ByteArray(0)
    internal var lastEnqueuedWidth = 0
    internal var lastEnqueuedHeight = 0
    internal var lastEnqueuedFingerprint = ""
    internal val imageUpdateStats: MutableMap<Int, BleImageOptimizer.ImageUpdateStats> = HashMap()

    internal val desiredTilesLock: ProtocolLock = platform.createLock()
    internal var desiredFingerprint = ""
    // Composited 8bpp frame plus its pixel dimensions. The send loop packs it to
    // the headerless 4bpp wire format (BmpUtil.pack4bppFromGray8) when it picks
    // the frame up, so frames superseded before sending are never packed and
    // the packing stays off the submitting (main) thread.
    internal var desiredGray: ByteArray? = ByteArray(0)
    internal var desiredWidth = 0
    internal var desiredHeight = 0
    internal var desiredPaintMs = 0
    internal var desiredFrameId = 0
    // Screen-space deferred draws (glyphs + images) whose pixels are baked
    // into desiredGray; the resource-cache planner may replay them as
    // on-glasses cached draws.
    internal var desiredDraws: Array<SurfaceCompositor.ScreenDraw>? = arrayOf()
    // (frame, reason) of the last "waiting to send" line, so a frame that
    // stalls for seconds records one line per state change (see
    // noteImageStallLocked). Send-loop thread only.
    internal var stallFrameId = 0
    internal var stallReason = ""
    // Highest compositor sequence stored as the desired frame; composites that
    // lost a store race to a newer one are discarded (their content is already
    // included in the newer composite).
    internal var lastStoredCompositeSeq = 0L
    /** Frames left to the next composite (see leaveToNextComposite); guarded by desiredTilesLock. */
    private val mergedFrameIds = ArrayList<Int>()

    // Wire submissions need screenGray + the shell scene, never preview pixels.
    // Preview/screenshot/recording callers render those explicitly on demand.
    internal val compositor = SurfaceCompositor(false)

    // Phone-side model of the CFW's resource cache (ResourceCacheState.CACHE_SIZE).
    // Reset whenever the image pipeline / EvenHub session is torn down: the
    // firmware frees the cache with the fb lease, and after any resync the
    // cheap safe assumption is an empty cache (glyphs re-upload lazily).
    internal val resourceCache = ResourceCacheState()
    internal val scenePlanner = ScenePlanner(resourceCache, platform)
    internal var desiredShellScene: ShellScene = ShellScene.EMPTY

    internal val pendingMessages = ArrayDeque<OutboundMessage>()
    internal val cfwTransports = arrayOf(CfwTransport(platform), CfwTransport(platform))
    // Per arm (0 = left, 1 = right, like cfwTransports): when a write to it last
    // completed and when a CFW ack last arrived from it. The CFW window's liveness
    // signals (see CfwMessageWindow.ackDeadline).
    internal val lastArmWriteAtMs = LongArray(2)
    internal val lastArmCfwAckAtMs = LongArray(2)
    internal val inFlightMessages = ArrayDeque<OutboundMessage>()
    internal var prewrittenMessage: OutboundMessage? = null
    internal var prewrittenFrames: List<ByteArray> = emptyList()

    internal fun now(): Long = platform.elapsedRealtimeMs()

    internal fun logLine(line: String) {
        screenRecorder?.log(now(), "I", line)
        host.log(SessionLogLevel.INFO, TAG, line, null)
    }

    internal fun logDebug(line: String) = host.log(SessionLogLevel.DEBUG, TAG, line, null)

    internal fun logWarn(line: String, error: Throwable? = null) {
        screenRecorder?.log(now(), "W", line)
        host.log(SessionLogLevel.WARN, TAG, line, error)
    }

    internal fun logError(line: String) {
        screenRecorder?.log(now(), "E", line)
        host.log(SessionLogLevel.ERROR, TAG, line, null)
    }

    // ---------------------------------------------------------------------
    // Screen recording (GlassesSessionRecording.kt)

    /** The recording in progress, or null. Its hooks read this without the monitor. */
    @Volatile internal var screenRecorder: ScreenRecorder? = null

    /** See [beginScreenRecording]. */
    fun startScreenRecording() = beginScreenRecording()

    /** See [captureScreenRecordingFrame]. */
    fun recordScreenFrame() = captureScreenRecordingFrame()

    /** See [endScreenRecording]. */
    fun stopScreenRecording(): ScreenRecorder? = endScreenRecording()

    // ---------------------------------------------------------------------
    // Lifecycle

    /** See [rawFrameTap]; null restores the default (frames parsed by the session). */
    fun setRawFrameTap(tap: ((ByteArray) -> Unit)?) {
        rawFrameTap = tap
    }

    /**
     * Write one already-framed packet to an arm outside the message scheduler (the ANCS
     * relay client builds its own packets). Blocks like any link write; false when the
     * arm is unknown, the link rejects the write, or the session is not running. A G1 has a
     * characteristic for them, whose ATT errors say why a command was refused.
     */
    fun writeRawPacket(arm: String, packet: ByteArray): Boolean {
        val address = when (arm.uppercase()) {
            "R", "RIGHT" -> rightAddress
            "L", "LEFT" -> leftAddress
            else -> return false
        }
        val active = monitor.withLock { running }
        if (!active) return false
        screenRecorder?.rawWrite(now(), armIndex(address) == 0, "raw packet", listOf(packet))
        return try {
            val result = if (isG1) {
                link.writeFrames(address, G1Ble.ANCS_CHAR_UUID, listOf(packet), GattWriteMode.WITH_RESPONSE, ConnectionOptions.WRITE_TIMEOUT_MS)
            } else {
                link.writeFrames(address, BleProtocol.WRITE_CHAR_UUID, listOf(packet), ConnectionOptions.WRITE_MODE, ConnectionOptions.WRITE_TIMEOUT_MS)
            }
            if (result) monitor.withLock { noteWriteCompletedLocked(address, now()) }
            result
        } catch (t: Throwable) {
            logLine("raw packet write failed: " + safeMessage(t))
            false
        }
    }

    fun setListener(listener: FaceclawBleCommunicatorListener?) {
        this.listener = listener
        emitState()
        emitPhoneLockStateIfChanged(true)
    }

    /**
     * The Faceclaw firmware revision this app needs (REQUIRED_FACECLAW_FIRMWARE_VERSION in
     * app/g2/firmware-compat.ts; the TS bridges pass it in before start()). A settings ack
     * reporting anything else halts the session. 0 accepts any Faceclaw revision.
     */
    fun setRequiredFirmwareRevision(revision: Int) {
        requiredFirmwareRevision = revision
    }

    /**
     * Drive a RayNeo iO instead of a G2: one BLE link (pass its address as both arms; no
     * ring), the iO handshake and page lease, and the Faceclaw display lists of the
     * faceclaw-rayneo-cfw firmware. [phoneId] is this phone's stable 6-byte protocol identity:
     * the glasses bind to the first one that authenticates and refuse others until they are
     * put in pairing mode. Call before [start].
     */
    fun useRayNeoIo(phoneId: ByteArray, phoneName: String, manufacturer: String, model: String) {
        require(phoneId.size == 6) { "RayNeo iO phone id must be 6 bytes" }
        require(rightAddress.equals(leftAddress, ignoreCase = true)) { "RayNeo iO uses one address for both arms" }
        monitor.withLock {
            glassesType = GlassesType.RAYNEO_IO
            io.phoneId = phoneId.copyOf()
            io.phoneName = phoneName.ifEmpty { "Faceclaw" }
            io.manufacturer = manufacturer.ifEmpty { "Android" }
            io.model = model.ifEmpty { "Android" }
        }
    }

    /** Drive an Even G1 on g1v0 instead of a G2 (see [G1SessionState]). Before [start]. */
    fun useG1() {
        monitor.withLock { glassesType = GlassesType.G1 }
    }

    /** True when this session drives an Even G1. */
    fun isEvenG1(): Boolean = isG1

    /** Whether the glasses can relay iPhone notifications, as far as the session knows: a G2's depends on its firmware revision, which TS checks. */
    fun ancsRelayAvailable(): Boolean = !isG1 || monitor.withLock { g1.ancsRelay }

    /** True when this session drives a RayNeo iO. */
    fun isRayNeoIo(): Boolean = isIo

    /**
     * Whether the mic stream sends packets at a steady rate for as long as it is on, speech or
     * not, so that silence on the link means it stopped. The G2's mixed stream does (a packet
     * every 50 ms); the others' cadence isn't relied on.
     */
    fun micStreamsContinuously(): Boolean = isG2

    /** Start the worker (through the host); false when it was already running. */
    fun start(): Boolean {
        monitor.withLock {
            if (running) {
                return false
            }
            running = true
            armLinksReleased = false
            userDisconnectRequested = false
            reconnectHalted = false
            incompatibleFirmware = null
            shutdownRequested = false
            host.startWorker { run() }
            if (hasRingAddress()) {
                val done = Latch(1, platform)
                ringWorkerDone = done
                host.startRingWorker {
                    try {
                        runRingWorker()
                    } finally {
                        done.countDown()
                    }
                }
            }
            return true
        }
    }

    fun disconnect() {
        /* On the normal path DashboardController already sent mode 11 after
         * quiescing its producers. Also cover direct/early close callers here;
         * a successful cleanup must remain the final BLE message. When it
         * cannot be sent (no page is up), fall back to the standalone
         * framebuffer-lease release. */
        if (!cfwCleanupDelivered && !sendCfwCleanup() && isG2) {
            releaseFaceclawFramebufferLease()
        }
        monitor.withLock {
            ConnectionCounters.increment("g2.disconnect-requested")
            if (sessionReady) countSessionEnded("requested")
            userDisconnectRequested = true
            running = false
            audioCaptureActive = false
            audioPacketListener = null
            monitor.signalAll()
        }
        setStateDisplay("disconnecting", "Disconnecting...")
        interruptibleSleep.interrupt()
        val ringDone = ringWorkerDone
        if (ringDone != null) host.interruptRingWorker()
        host.joinWorker(5_000)
        ringDone?.await(5_000)
        ringWorkerDone = null
        if (isIo && link.isConnected(rightAddress)) {
            // Otherwise the blank page stays up until the firmware's 120 s lease runs out.
            try {
                ioWriteControl(RayNeoIoProtocol.CTRL_PAGE_CLOSE)
            } catch (t: Throwable) {
                logLine("RayNeo iO page close failed: " + safeMessage(t))
            }
        }
        monitor.withLock {
            resetSessionStateLocked()
            clearAllMessagesLocked("disconnect")
            // Unknown until the next connection's first push or settings poll.
            silentMode = -1
            silentEnteringAtMs = 0L
        }
        if (!armLinksReleased) {
            armLinksReleased = true
            releaseArmLinks()
        }
        link.disconnect(rightAddress)
        link.disconnect(leftAddress)
        if (hasRingAddress()) {
            link.disconnect(ringAddress)
        }
        link.close()
        host.setScreenWakeLock(false)
        setStateDisplay("disconnected", "Disconnected.")
    }

    /**
     * Before a requested disconnect, ask each arm to hang up where the platform would otherwise
     * keep the link ([SessionLink.keepsLinkAfterDisconnect]): iOS holds the one a bonded
     * accessory reads ANCS over, which leaves the glasses unreachable from any other phone.
     * Both arms are offered and the link asks only the one the system keeps (on iOS, the arm
     * it shares notifications with); an arm this session already let go of (a failed session
     * cancels both) is covered too, the link reattaching to what the system still holds. This
     * is the session's last write, after the cleanup message. An arm this session never
     * identified, or a G1 arm whose firmware is too old for the request, is left alone: it
     * would not act on it.
     */
    private fun releaseArmLinks() {
        if (isIo || !link.keepsLinkAfterDisconnect()) return
        val characteristic = if (isG1) G1Ble.CTRL_CHAR_UUID else BleProtocol.WRITE_CHAR_UUID
        val needed = if (isG1) "g1v0 " + G1Ble.LINK_RELEASE_FIRMWARE else "Faceclaw's firmware"
        for (arm in intArrayOf(1, 0)) {
            val address = if (arm == 1) rightAddress else leftAddress
            val side = if (arm == 1) "right" else "left"
            val (firmware, request) = monitor.withLock { linkReleaseRequestLocked(arm) }
            if (request == null) {
                // Worth a line only when there is a link it could have applied to.
                if (firmware.isNotEmpty() || link.isConnected(address)) {
                    logLine("not asking the $side arm to hang up (needs $needed, it reports "
                        + firmware.ifEmpty { "nothing" } + "); the system may keep its link open")
                }
                continue
            }
            val released = try {
                link.releaseFromPeer(address, characteristic, request, LINK_RELEASE_WAIT_MS)
            } catch (t: Throwable) {
                logLine("$side arm link release failed: " + safeMessage(t))
                false
            }
            if (!released) logLine("$side arm did not hang up; the system may keep its link open")
        }
    }

    /**
     * What a G1 arm (0 left, 1 right) last said it runs ("" if it never did, and for a G2), and
     * the request that makes the arm's firmware hang up, or null when it has none: relay op 3
     * on a G2 running Faceclaw's firmware, the `HANGUP` control request on a G1 (g1v0 0.5.67).
     */
    private fun linkReleaseRequestLocked(arm: Int): Pair<String, ByteArray?> {
        if (isG1) {
            val version = g1.armVersions[arm]
            if (version.isEmpty()) return "" to null
            val request = if (G1Ble.firmwareAtLeast(version, G1Ble.LINK_RELEASE_FIRMWARE)) {
                G1Protocol.control(G1Protocol.OP_HANGUP, g1.nextTag())
            } else null
            return "g1v0 $version" to request
        }
        return "" to (if (customFirmwareDetected) BleProtocol.linkReleaseCommand() else null)
    }

    fun close() {
        disconnect()
        for (transport in cfwTransports) transport.close()
        // A recording its owner never stopped must not go on collecting frame timings.
        endScreenRecording()
    }

    /** The platform's screen-on/off/user-present signal: refresh the lock state and wake the worker. */
    fun onPhoneLockSignal() {
        emitPhoneLockStateIfChanged(true)
        interruptibleSleep.interrupt()
    }

    fun setG2ScreenOn(screenOn: Boolean) {
        host.postToMain { host.setScreenWakeLock(screenOn) }
    }

    fun setFirmwareDebugFlags(enabled: Boolean) {
        // Just record it; the drive loop emits the mode-7 control message when the
        // display path is ready and idle, and re-emits when this value changes.
        firmwareDebugFlagsEnabled = enabled
    }

    fun startG2AudioCapture(listener: FaceclawAudioPacketListener?): Boolean {
        if (listener == null) {
            throw IllegalArgumentException("listener is required")
        }
        // The iO's packets are Opus from its remote audio stream (see ioStartAudioCapture).
        if (isIo) return ioStartAudioCapture(listener)
        if (isG1) return g1StartAudioCapture(listener)
        var magic = 0
        monitor.withLock {
            if (!running || !sessionReady || shutdownRequested || !fixedLayoutCreated) {
                logLine("skip G2 mic enable; EvenHub display path not ready")
                return false
            }
            audioPacketListener = listener
            val message = createAudioControlMessageLocked(true)
            magic = message.magic
            // Ahead of queued display traffic, but behind any mic_control record still
            // waiting: a STOP that reached the glasses after this enable would stop the
            // audio service under the stream it had just started.
            pendingMessages.add(pendingMessages.indexOfLast { it.kind == MessageBuilder.MIC_CONTROL_KIND } + 1, message)
            logLine("queue G2 mic enable")
        }
        interruptibleSleep.interrupt()
        return waitForAudioControlAck(magic, "enable")
    }

    /**
     * End the mic capture. With [owner], only when it is still that listener's: a capture
     * winding down late must not take the stream from the one that started after it.
     */
    fun stopG2AudioCapture(owner: FaceclawAudioPacketListener? = null) {
        if (isIo) return ioStopAudioCapture()
        if (isG1) return g1StopAudioCapture()
        var magic = 0
        monitor.withLock {
            if (owner != null && audioPacketListener != null && audioPacketListener !== owner) {
                logLine("skip G2 mic disable; another capture holds the stream")
                return
            }
            audioPacketListener = null
            audioCaptureActive = false
            clearMessagesOfKindLocked(MessageBuilder.AUDIO_CONTROL_KIND)
            // The enable lives in the EvenHub page and ends with it. With no page the
            // glasses don't answer a disable, and waiting on one would stall the caller.
            if (running && sessionReady && !shutdownRequested && fixedLayoutCreated) {
                val message = createAudioControlMessageLocked(false)
                magic = message.magic
                pendingMessages.addFirst(message)
                logLine("queue G2 mic disable")
            } else if (running && sessionReady) {
                logLine("skip G2 mic disable; no EvenHub page")
            }
        }
        interruptibleSleep.interrupt()
        if (magic != 0) {
            waitForAudioControlAck(magic, "disable")
        }
    }

    // ---------------------------------------------------------------------
    // Direct ring health (see GlassesSessionRing.kt)

    /**
     * Ask for a health pull as soon as the ring worker can run one. Safe to
     * call from any thread; returns immediately without blocking.
     *
     * Called when the health app opens, so a glance shows something current
     * rather than whatever the last automatic pull happened to catch. Subject
     * to a one-minute on-demand floor; a request inside that window is dropped
     * rather than queued, because a stale duplicate pull has no value and
     * every pull carries the discard risk documented on requestRingHealth().
     */
    fun requestRingHealthNow() {
        monitor.withLock {
            ringHealthPullRequested = true
            monitor.signalAll()
        }
        interruptibleSleep.interrupt()
    }

    /**
     * Snapshot of everything the ring has pushed and not yet been consumed,
     * with the watermark needed to hand it back as consumed.
     */
    fun takeRingHealthBatch(): RingHealthBatch {
        monitor.withLock {
            return RingHealthBatch(ArrayList(ringHealthRecords), ringHealthTotalAdded)
        }
    }

    /**
     * Drop every held record whose identity is below [watermark] - that is,
     * everything the caller has durably stored.
     *
     * "Cut and paste instead of copy paste. If you didn't receive the pull
     * then it should not delete yet." Call this ONLY after the store write has
     * succeeded; a caller that dies before calling it simply sees the same
     * records again, which is a no-op at the store.
     *
     * Records that arrived after the snapshot sit above the watermark and
     * are left alone, so a page landing during an ingest is never lost. If the
     * buffer evicted its oldest in the meantime the arithmetic accounts for it
     * via ringHealthTotalAdded rather than clearing the wrong end.
     *
     * @return how many records were actually removed.
     */
    fun clearRingHealthRecordsBelow(watermark: Long): Int {
        monitor.withLock {
            val firstHeldIndex = ringHealthTotalAdded - ringHealthRecords.size
            var toRemove = watermark - firstHeldIndex
            if (toRemove <= 0) {
                return 0
            }
            if (toRemove > ringHealthRecords.size) {
                toRemove = ringHealthRecords.size.toLong()
            }
            ringHealthRecords.subList(0, toRemove.toInt()).clear()
            return toRemove.toInt()
        }
    }

    /**
     * Snapshot of everything the ring has pushed this session, WITHOUT
     * consuming it.
     *
     * Kept for callers that only want to look. The ingest path must use
     * [takeRingHealthBatch] instead - a pure copy is what let the buffer grow
     * unbounded and every tick re-process the whole session.
     */
    fun getRingHealthRecords(): List<RingProtocol.HealthRecord> {
        monitor.withLock {
            return ArrayList(ringHealthRecords)
        }
    }

    fun isSessionReady(): Boolean {
        monitor.withLock {
            return running && sessionReady
        }
    }

    /**
     * Whether the glasses mic is enabled right now. The enable lives in the
     * current EvenHub session, so it dies with a transport drop, the charging
     * case, or a suspend — silently, from the phone's point of view. Callers
     * that track a capture across those events must check this rather than
     * assume their earlier enable still holds.
     */
    /**
     * Whether the glasses' own wake word should reach Faceclaw (its configured wake action).
     * RayNeo iO: the launcher's "Hey RayNeo" switch, and the stock session it opens is
     * ended in favor of Faceclaw's. G2 glasses use the wake lease instead (no-op here).
     */
    fun setVoiceWakeEnabled(enabled: Boolean) {
        if (isIo) ioSetVoiceWakeEnabled(enabled)
    }

    fun isAudioCaptureActive(): Boolean {
        monitor.withLock {
            return running && sessionReady && !shutdownRequested && audioCaptureActive
        }
    }

    /**
     * Acquire/renew or release CFW's volatile wake-takeover lease on both
     * arms. Delivery (not a protocol ACK) is awaited so a caller can ensure
     * the fail-open firmware policy is installed before relying on wakeword
     * interception or suspending EvenHub.
     */
    fun setFaceclawWakeLeaseEnabled(enabled: Boolean): Boolean {
        val generation: Int
        monitor.withLock {
            faceclawWakeLeaseEnabled = enabled
            // A G2 firmware lease; the iO's wake word is setVoiceWakeEnabled.
            if (!isG2) return true
            if (!running || !sessionReady) {
                return !enabled
            }
            generation = enqueueFaceclawWakeControlLocked(
                if (enabled) BleProtocol.FACECLAW_WAKE_OP_ACQUIRE else BleProtocol.FACECLAW_WAKE_OP_RELEASE,
                0,
                true
            )
            if (!enabled) {
                faceclawWakePendingNonce = -1
            }
        }
        interruptibleSleep.interrupt()
        return waitForFaceclawWakeControlDelivery(generation, FACECLAW_WAKE_CONTROL_WAIT_MS)
    }

    /**
     * Wait until the recreated layout and retained compositor frame have both
     * landed. If this wake came from CFW's deferred double tap, READY
     * is then sent to both arms to cancel their stock-dashboard fallback.
     */
    fun awaitEvenHubSessionReady(timeoutMs: Int): Boolean {
        val deadline = now() + maxOf(0, timeoutMs)
        var readyGeneration = 0
        monitor.withLock {
            while (running && sessionReady) {
                var frameReady = false
                desiredTilesLock.locked {
                    frameReady = desiredFingerprint.isNotEmpty()
                        && desiredFingerprint == displayedFingerprint
                }
                if (!shutdownRequested && fixedLayoutCreated && frameReady) {
                    if (faceclawWakePendingNonce >= 0) {
                        readyGeneration = enqueueFaceclawWakeControlLocked(
                            BleProtocol.FACECLAW_WAKE_OP_READY,
                            faceclawWakePendingNonce,
                            true
                        )
                        faceclawWakePendingNonce = -1
                    }
                    break
                }
                val remaining = deadline - now()
                if (remaining <= 0) {
                    return false
                }
                monitor.awaitMs(minOf(remaining, 100L))
            }
            if (!running || !sessionReady) {
                return false
            }
        }
        if (readyGeneration != 0) {
            interruptibleSleep.interrupt()
            if (!waitForFaceclawWakeControlDelivery(readyGeneration, FACECLAW_WAKE_CONTROL_WAIT_MS)) {
                logLine("wake READY delivery not confirmed before fallback deadline")
            }
        }
        return true
    }

    /**
     * Enable or disable the IMU (accelerometer) report stream. Fire-and-forget:
     * the control message is queued ahead of other traffic; readings arrive via
     * registered FaceclawImuListeners. reportFrq is the requested sample rate
     * (ignored on disable).
     */
    fun setImuReportEnabled(enable: Boolean, reportFrq: Int) {
        if (isG1) return g1SetImuReport(enable)
        monitor.withLock {
            if (!running || !sessionReady) {
                logLine("skip IMU " + (if (enable) "enable" else "disable") + "; session not ready")
                return
            }
            clearMessagesOfKindLocked("imu-control")
            val message = messageBuilder.enableOrDisableImu(enable, reportFrq)
            message.onTimeout = MessageCallback { logLine("IMU control ack timeout") }
            pendingMessages.addFirst(message)
            logLine("queue IMU " + (if (enable) "enable freq=$reportFrq" else "disable"))
        }
        interruptibleSleep.interrupt()
    }

    /**
     * Enable/disable the glasses' compass. The desired state is retained across
     * reconnects, and headings go to FaceclawCompassListeners. On a G2 this is
     * the stock compass, through CFW image-handler mode 10, reporting in stock
     * sid-0x08 navigation notifications; on a RayNeo iO, the firmware's heading
     * stream (see ioMaintain).
     */
    fun setCompassEnabled(enable: Boolean) {
        setCompassEnabled("compass", enable)
    }

    /**
     * As above, on behalf of a named owner. The compass runs while at least
     * one owner has enabled it; an owner disabling it only takes effect once
     * no other owner still wants it.
     */
    fun setCompassEnabled(owner: String?, enable: Boolean) {
        monitor.withLock {
            val before = compassOwners.isNotEmpty()
            if (enable) {
                compassOwners.add(owner)
            } else {
                compassOwners.remove(owner)
            }
            val wanted = compassOwners.isNotEmpty()
            if (isIo) {
                // A control packet from ioMaintain, not a queued message.
                if (wanted != before) logLine("compass " + (if (wanted) "wanted" else "released") + " by " + owner)
                interruptibleSleep.interrupt()
                return
            }
            if (wanted == before && compassControlLastSent == (if (wanted) 1 else 0)) {
                logLine("compass " + (if (enable) "enable" else "disable") + " by " + owner
                    + "; state unchanged (owners=" + compassOwners + ")")
                return
            }
            compassControlLastSent = -1
            clearMessagesOfKindLocked("compass-control")
            if (running && sessionReady && !shutdownRequested && fixedLayoutCreated) {
                enqueueCompassControlLocked(true, wanted)
            } else {
                logLine("defer compass " + (if (enable) "enable" else "disable") + "; display path not ready")
            }
        }
        interruptibleSleep.interrupt()
    }

    /**
     * Have the glasses forget their magnetometer's calibration and find it again as the wearer
     * turns. A RayNeo iO's firmware keeps the range of readings it has seen, which a magnet can
     * stretch for good; a G2 calibrates itself. Returns whether these glasses take the request.
     */
    fun resetCompassCalibration(): Boolean {
        if (!isIo) return false
        monitor.withLock { io.compassForgetPending = true }
        interruptibleSleep.interrupt()
        return true
    }

    /** Update desired brightness; retained before readiness and across reconnect. */
    fun setBrightness(autoAdjust: Boolean, brightnessLevel: Int) {
        monitor.withLock {
            brightnessPolicy.setMode(autoAdjust, brightnessLevel)
        }
        interruptibleSleep.interrupt()
    }

    fun configureBrightness(auto: Boolean, level: Int, minimum: Int, maximum: Int, curve: String, fadeMs: Int) {
        monitor.withLock { brightnessPolicy.configure(auto, level, minimum, maximum, curve, fadeMs) }
        interruptibleSleep.interrupt()
    }

    /**
     * Enable the stock wear detector, then ask CFW to emit its current cached
     * state. The queue order matters: the query must run after the setting is
     * applied, including on a fresh install where wear detection was disabled.
     */
    fun enableWearDetectionAndRequestState() {
        monitor.withLock {
            if (!running || !sessionReady) {
                logLine("skip wear detector setup; session not ready")
                return
            }
            clearMessagesOfKindLocked("wear-detection-control")
            clearMessagesOfKindLocked("wear-query-control")
            val queryLeft = messageBuilder.faceclawWearQuery(true)
            val queryRight = messageBuilder.faceclawWearQuery(false)
            val enable = messageBuilder.setWearDetection(true)
            enable.onTimeout = MessageCallback { logLine("wear detection enable ack timeout") }
            pendingMessages.addFirst(queryLeft)
            pendingMessages.addFirst(queryRight)
            pendingMessages.addFirst(enable)
            logLine("queue wear detection enable + current-state query")
        }
        interruptibleSleep.interrupt()
    }

    /** Ask the glasses to enter or leave their own silent mode; onSilentMode tells when they have. */
    fun setSilentMode(silent: Boolean) {
        monitor.withLock {
            if (!running || !sessionReady) {
                logLine("skip silent mode; session not ready")
                return
            }
            clearMessagesOfKindLocked("silent-mode-control")
            pendingMessages.addFirst(messageBuilder.setSilentMode(silent))
            if (!silent && silentMode == 1 && now() - silentSinceMs > SILENT_LEAVE_MS) lastBatteryRefreshAtMs = 0L
            logLine("queue silent mode " + (if (silent) "on" else "off"))
        }
        interruptibleSleep.interrupt()
    }

    /**
     * Set the pitch (degrees, 1..90) at which looking up wakes the display, or 0 to stop
     * managing it. Kept for the life of this object and reapplied on every connection: the
     * next settings read supplies the glasses' calibration, then the switch and angle are
     * written (see reconcileHeadUpLocked) and a follow-up read confirms them.
     *
     * [originalSwitch] (0/1, or -1 when unknown) and [originalAngle] are the glasses' own
     * values from before Faceclaw changed them, as TS saved them from getHeadUpStatus; they
     * take precedence over what this object captured. With degrees 0 they are written back.
     */
    fun setHeadUpTrigger(degrees: Int, originalSwitch: Int, originalAngle: Int) {
        monitor.withLock {
            if (originalSwitch in 0..1) {
                headUpOriginalSwitch = originalSwitch
                headUpOriginalAngle = originalAngle
            }
            // A change of mind drops writes still queued for the previous value.
            clearMessagesOfKindLocked("head-up-control")
            headUpVerifyPending = false
            desiredHeadUpTrigger = if (degrees in 1..90) degrees else -1
            headUpRestorePending = desiredHeadUpTrigger < 0 && headUpOriginalSwitch >= 0
            logLine(when {
                desiredHeadUpTrigger > 0 -> "head-up trigger requested: ${desiredHeadUpTrigger}°"
                headUpRestorePending -> "head-up trigger: restore the glasses' own " +
                    "(switch=$headUpOriginalSwitch angle=$headUpOriginalAngle)"
                else -> "head-up trigger: left to the glasses"
            })
            if (!running || !sessionReady) return
            if (desiredHeadUpTrigger <= 0 && !headUpRestorePending) return
            if (headUpSwitch >= 0) {
                applyHeadUpLocked(verifying = false)
            } else {
                // Calibration unknown: read the settings first; the ack applies the trigger.
                lastBatteryRefreshAtMs = 0L
            }
        }
        interruptibleSleep.interrupt()
    }

    /** Head-up settings as last read, as JSON (switch -1 = not read on this connection). */
    fun getHeadUpStatus(): String {
        monitor.withLock {
            val status = linkedMapOf<String, Any?>()
            status["switch"] = headUpSwitch
            status["angle"] = headUpAngle
            status["calibration"] = headUpCalibration
            status["desired"] = desiredHeadUpTrigger
            status["originalSwitch"] = headUpOriginalSwitch
            status["originalAngle"] = headUpOriginalAngle
            status["restorePending"] = headUpRestorePending
            status["readAgeMs"] = if (headUpReadAtMs == 0L) -1L else maxOf(0L, now() - headUpReadAtMs)
            return try { Json.write(status) } catch (e: Exception) { "{}" }
        }
    }

    // ---------------------------------------------------------------------
    // Bandwidth benchmark

    /**
     * Start the BLE bandwidth benchmark: stream messageSize-byte no-op image
     * payloads for durationMs, keeping up to windowSize messages awaiting ack
     * at once, then leave the results for getBandwidthBenchmarkStatus().
     * Returns false when a run is already active or the image path is not
     * ready. The duration clock starts at the first benchmark write, so
     * traffic already queued ahead of the run doesn't count against it.
     */
    fun startBandwidthBenchmark(messageSize: Int, windowSize: Int, durationMs: Int): Boolean {
        return startBandwidthBenchmarkWithLinkMode(messageSize, windowSize, durationMs, 0)
    }

    // 0: current link; 1: re-request HIGH; 2: request 2M; 3: both.
    fun startBandwidthBenchmarkWithLinkMode(messageSize: Int, windowSize: Int,
                                            durationMs: Int, linkMode: Int): Boolean {
        monitor.withLock {
            if (benchmarkActive || !running || !sessionReady || !fixedLayoutCreated
                    || shutdownRequested || chargingMode) {
                logLine("skip bandwidth benchmark; already running or image path not ready")
                return false
            }
            benchmarkMessageSize = maxOf(2, minOf(messageSize, ConnectionOptions.IMAGE_FRAGMENT_SIZE))
            benchmarkWindowSize = maxOf(1, minOf(windowSize, BENCHMARK_MAX_WINDOW))
            benchmarkDurationMs = maxOf(1_000, durationMs)
            benchmarkLinkMode = linkMode and 3
            benchmarkLinkPending = true
            benchmarkReadyAtMs = Long.MAX_VALUE
            benchmarkStartAtMs = 0
            benchmarkDeadlineAtMs = Long.MAX_VALUE
            benchmarkLastAckAtMs = 0
            benchmarkEndAtMs = 0
            benchmarkMessagesSent = 0
            benchmarkMessagesAcked = 0
            benchmarkTimeouts = 0
            benchmarkPayloadBytesAcked = 0
            benchmarkWireBytesAcked = 0
            benchmarkAborted = false
            benchmarkActive = true
            logLine("bandwidth benchmark start: size=" + benchmarkMessageSize
                + "B window=" + benchmarkWindowSize + " duration=" + benchmarkDurationMs
                + "ms linkMode=" + benchmarkLinkMode)
        }
        interruptibleSleep.interrupt()
        return true
    }

    /**
     * Cancel an in-progress benchmark (benchmark page closed). Queued no-op
     * messages are dropped; in-flight ones drain through their normal acks.
     */
    fun cancelBandwidthBenchmark() {
        monitor.withLock {
            if (!benchmarkActive) {
                return
            }
            clearMessagesOfKindLocked("bandwidth")
            finishBenchmarkLocked(true, "cancelled")
        }
        interruptibleSleep.interrupt()
    }

    /**
     * Ring connection/input diagnostics as JSON. Times are reported as ages
     * in ms (-1 = never) so the caller needs no access to this clock.
     */
    fun getRingStatus(): String {
        monitor.withLock {
            val now = now()
            fun age(atMs: Long): Long = if (atMs == 0L) -1L else maxOf(0L, now - atMs)
            val status = linkedMapOf<String, Any?>()
            status["directEnabled"] = hasRingAddress()
            status["ringAddress"] = ringAddress
            status["glassesConnected"] = rightConnected && leftConnected
            status["sessionReady"] = sessionReady
            status["directConnected"] = ringConnected
            status["directNotificationsReady"] = ringNotificationsReady
            status["directConnectCount"] = ringConnectCount
            status["directStateAgeMs"] = age(ringConnectedChangedAtMs)
            status["directBattery"] = directRingBattery
            status["lastDirectNotifyAgeMs"] = age(lastDirectRingNotifyAtMs)
            status["lastDirectInputAgeMs"] = age(lastDirectRingInputAtMs)
            status["lastDirectInput"] = lastDirectRingInputLabel
            status["glassesRingBattery"] = ringBattery
            status["glassesRingBatteryAgeMs"] = age(lastGlassesRingBatteryAtMs)
            status["lastGlassesInputAgeMs"] = age(lastGlassesRingInputAtMs)
            status["lastGlassesInput"] = lastGlassesRingInputLabel
            status["lastDirectError"] = lastDirectRingError
            status["glassesRingMac"] = glassesRingMac?.let { hex(it) } ?: ""
            status["glassesRingName"] = glassesRingName
            status["lastGlassesReport"] = lastGlassesRingReport
            status["lastGlassesReportAgeMs"] = age(lastGlassesRingReportAtMs)
            status["lastCommand"] = lastRingLinkCommand
            status["lastCommandAgeMs"] = age(lastRingLinkCommandAtMs)
            status["lastCommandResultR"] = lastRingLinkResultR
            status["lastCommandResultL"] = lastRingLinkResultL
            status["directRole"] = directRingRole
            status["healthWindowActive"] = ringHealthWindowActive
            status["lastHealthPull"] = lastRingHealthPullResult
            status["lastHealthPullAgeMs"] = age(lastRingHealthPullAtMs)
            status["heldHealthRecords"] = ringHealthRecords.size
            status["directGlassesAuth"] = directGlassesAuth
            status["directGlassesAuthAgeMs"] = age(directGlassesAuthAtMs)
            status["lastRingCommand"] = lastRingConfigCommand
            status["lastRingCommandAgeMs"] = age(lastRingConfigCommandAtMs)
            status["lastRingCommandResult"] = lastRingConfigResult
            status["lastDirectRaw"] = lastDirectRingRaw
            status["lastDirectRawAgeMs"] = age(lastDirectRingRawAtMs)
            return try { Json.write(status) } catch (e: Exception) { "{}" }
        }
    }

    /**
     * Which ring role the direct link claims. The R1 holds one phone role and
     * one glasses role, on separate links, and sends gestures and battery
     * pushes only to the glasses role:
     * - "phone" (default): pairAuth on the system channel and health sync,
     *   with only the data CCCD, like Even's app. The glasses keep the ring.
     * - "glasses": act as the ring's glasses (legacy CCCD, legacy pair-auth,
     *   touch source on; see runRingGlassesSetup) and take the ring over from
     *   the glasses when they still hold it. The ring answers system requests
     *   (health included) only on a phone-role link, so each health pull
     *   briefly reconnects the link in the phone role and then returns it
     *   (see beginRingHealthWindowLocked).
     * Asking for both on one link (the old behavior) made the ring drop the
     * link every ~6 s while the glasses held it. A change while the direct
     * link is up reconnects it.
     */
    fun setDirectRingRole(role: String?) {
        val normalized = if (role == DIRECT_RING_ROLE_GLASSES) DIRECT_RING_ROLE_GLASSES else DIRECT_RING_ROLE_PHONE
        monitor.withLock {
            if (normalized == directRingRole) return
            directRingRole = normalized
            // A health window only exists to borrow the phone role from the glasses role.
            ringHealthWindowActive = false
            if (ringConnected || ringNotificationsReady) {
                ringRoleReconnectPending = true
                monitor.signalAll()
            }
        }
        logLine("direct ring role set to $normalized")
    }

    /**
     * EXPERIMENTAL: ring-side binding commands over the direct link, plus the
     * two combined flows. Returns a one-line outcome for the UI. Actions:
     * "pair-auth", "targets-glasses", "targets-clear", "touch-on",
     * "touch-off", "remove-ring" (see [queueRingConfigCommandLocked]);
     * "bind" = advStart(our glasses), then after the ring answers the glasses
     * RING_CONNECT_INFO connect=1 (the official app's order); "unbind" = the
     * glasses' UNPAIR_INFO, then removeRingNotify to the ring.
     * `fallbackAddress`/`fallbackName` are the ring's, for the glasses side.
     */
    fun sendRingConfigCommand(action: String, fallbackAddress: String?, fallbackName: String?): String {
        val outcome = monitor.withLock {
            if (!running || !sessionReady) return "not sent: no glasses session"
            val directReady = ringNotificationsReady
            when (action) {
                "bind" -> {
                    if (!directReady) return "not sent: direct ring link not ready"
                    queueRingConfigCommandLocked("targets-glasses", "connect", fallbackAddress ?: "", fallbackName ?: "")
                }
                "unbind" -> {
                    val glasses = queueGlassesRingLinkCommandLocked("unpair", fallbackAddress ?: "", fallbackName ?: "")
                    val ring = directReady && queueRingConfigCommandLocked("remove-ring", null, "", "") == null
                    when {
                        glasses && ring -> null
                        glasses -> "glasses unpair sent; ring part skipped (direct link not ready)"
                        ring -> "ring part sent; glasses unpair skipped (no ring address)"
                        else -> "not sent: no ring address and no direct link"
                    }
                }
                else -> {
                    if (!directReady) return "not sent: direct ring link not ready"
                    queueRingConfigCommandLocked(action, null, "", "")
                }
            }
        }
        interruptibleSleep.interrupt()
        return outcome ?: "sent"
    }

    /**
     * EXPERIMENTAL: ask the glasses to drop, forget or re-establish their own
     * link to the ring, so the phone can take the ring over directly and later
     * hand it back. `action` is "disconnect", "release", "unpair" or "connect"; see
     * [queueGlassesRingLinkCommandLocked]. `fallbackAddress` ("AA:BB:..") and
     * `fallbackName` are used only when the glasses have not reported their
     * ring target this session. False when no session is up.
     */
    fun setGlassesRingLink(action: String, fallbackAddress: String?, fallbackName: String?): Boolean {
        monitor.withLock {
            if (!running || !sessionReady) {
                logLine("skip glasses ring link command; session not ready")
                return false
            }
            val ok = queueGlassesRingLinkCommandLocked(action, fallbackAddress ?: "", fallbackName ?: "")
            if (!ok) return false
        }
        interruptibleSleep.interrupt()
        return true
    }

    /** Status/results of the current or most recent benchmark run, as JSON. */
    fun getBandwidthBenchmarkStatus(): String {
        monitor.withLock {
            val state = if (benchmarkActive)
                (if (benchmarkStartAtMs == 0L) "starting" else "running")
            else
                (if (benchmarkEndAtMs != 0L) "done" else "idle")
            val end = if (benchmarkActive) now() else benchmarkEndAtMs
            val elapsed = if (benchmarkStartAtMs == 0L) 0L else maxOf(0L, end - benchmarkStartAtMs)
            try {
                val status = linkedMapOf<String, Any?>()
                status["state"] = state
                status["messageSize"] = benchmarkMessageSize
                status["windowSize"] = benchmarkWindowSize
                status["linkMode"] = benchmarkLinkMode
                status["elapsedMs"] = elapsed
                status["messagesSent"] = benchmarkMessagesSent
                status["messagesAcked"] = benchmarkMessagesAcked
                status["timeouts"] = benchmarkTimeouts
                status["payloadBytesAcked"] = benchmarkPayloadBytesAcked
                status["wireBytesAcked"] = benchmarkWireBytesAcked
                status["aborted"] = benchmarkAborted
                status["leftPhy"] = link.describePhy(leftAddress)
                status["rightPhy"] = link.describePhy(rightAddress)
                return Json.write(status)
            } catch (e: Exception) {
                return "{\"state\":\"idle\"}"
            }
        }
    }

    // ---------------------------------------------------------------------
    // Sensor and status listeners

    fun addImuListener(listener: FaceclawImuListener?) {
        if (listener != null) {
            imuListeners.add(listener)
        }
    }

    fun removeImuListener(listener: FaceclawImuListener?) {
        if (listener != null) {
            imuListeners.remove(listener)
        }
    }

    fun addAmbientLightListener(listener: FaceclawAmbientLightListener?) {
        if (listener != null) {
            ambientLightListeners.add(listener)
        }
    }

    fun removeAmbientLightListener(listener: FaceclawAmbientLightListener?) {
        if (listener != null) {
            ambientLightListeners.remove(listener)
        }
    }

    /** Request one CFW ambient-light report (image-handler mode 16 op 0). */
    fun queryAmbientLight() {
        monitor.withLock {
            if (isG1) {
                g1.lastLightAtMs = 0
                interruptibleSleep.interrupt()
                return
            }
            enqueueAmbientLightControlLocked(byteArrayOf(CFW_MSG_AMBIENT_LIGHT.toByte(), 0.toByte()), "als query", false)
        }
        interruptibleSleep.interrupt()
    }

    /**
     * Start or stop CFW passive light-sensor polling (image-handler mode 16
     * ops 1/2). While polling, the firmware reads its OPT3001 every intervalMs
     * (clamped 100..5000 by the firmware), never steps the panel brightness
     * itself, and pushes a field-105 report when the reading moved by at least
     * minDelta or heartbeatMs elapsed. bindToLease stops polling automatically
     * when the Faceclaw framebuffer lease is released or lapses. Starting is
     * idempotent and re-opens the sensor if the stock firmware closed it.
     */
    fun setAmbientLightPolling(enable: Boolean, intervalMs: Int, minDelta: Int,
                               heartbeatMs: Int, bindToLease: Boolean) {
        // The brightness controller owns passive mode throughout a CFW session.
        // The demo can request faster samples without releasing that ownership.
        if (customFirmwareDetected) {
            monitor.withLock { brightnessDemoPolling = enable; brightnessAlsStartedAt = -2000 }
            interruptibleSleep.interrupt()
            return
        }
        val payload = if (enable)
            byteArrayOf(
                CFW_MSG_AMBIENT_LIGHT.toByte(),
                1.toByte(),
                (if (bindToLease) 1 else 0).toByte(),
                (intervalMs and 0xff).toByte(),
                ((intervalMs shr 8) and 0xff).toByte(),
                (minDelta and 0xff).toByte(),
                ((minDelta shr 8) and 0xff).toByte(),
                (heartbeatMs and 0xff).toByte(),
                ((heartbeatMs shr 8) and 0xff).toByte(),
            )
        else
            byteArrayOf(CFW_MSG_AMBIENT_LIGHT.toByte(), 2.toByte())
        monitor.withLock {
            clearMessagesOfKindLocked("als-control")
            enqueueAmbientLightControlLocked(payload, "als polling " + (if (enable) "start" else "stop"), true)
        }
        interruptibleSleep.interrupt()
    }

    fun addMicStatusListener(listener: FaceclawMicStatusListener?) {
        if (listener != null) {
            micStatusListeners.add(listener)
        }
    }

    fun removeMicStatusListener(listener: FaceclawMicStatusListener?) {
        if (listener != null) {
            micStatusListeners.remove(listener)
        }
    }

    /**
     * Observe every packet on the audio (render) characteristic, on the main
     * thread, whether or not any capture is active. Purely passive: sends
     * nothing to the glasses and does not affect the capture listener, so it
     * shows what another app's mic activation actually produces.
     */
    fun addAudioMonitorListener(listener: FaceclawAudioPacketListener?) {
        if (listener != null) {
            audioMonitorListeners.add(listener)
        }
    }

    fun removeAudioMonitorListener(listener: FaceclawAudioPacketListener?) {
        if (listener != null) {
            audioMonitorListeners.remove(listener)
        }
    }

    /**
     * Queue a CFW mic_control record (['M','C',ver,op,...]) as a settings
     * field-103 write to both temples, or to a single one. Fire-and-forget:
     * the firmware answers with a field-104 status notify per temple, which
     * arrives through addMicStatusListener. Returns false when nothing was
     * queued (no session, or a malformed record).
     */
    fun sendFaceclawMicControl(record: ByteArray?, label: String, rightTemple: Boolean, leftTemple: Boolean): Boolean {
        if (!isG2 || record == null || record.size < 4) {
            return false
        }
        monitor.withLock {
            if (!running || !sessionReady) {
                logLine("skip mic control ($label); session not ready")
                return false
            }
            if (rightTemple) {
                pendingMessages.addLast(messageBuilder.faceclawMicControl(record, label, false))
            }
            if (leftTemple) {
                pendingMessages.addLast(messageBuilder.faceclawMicControl(record, label, true))
            }
            logLine("queue mic control $label")
        }
        interruptibleSleep.interrupt()
        return true
    }

    fun addKeyboardEventListener(listener: FaceclawKeyboardEventListener?) {
        if (listener != null) {
            keyboardEventListeners.add(listener)
        }
    }

    fun removeKeyboardEventListener(listener: FaceclawKeyboardEventListener?) {
        if (listener != null) {
            keyboardEventListeners.remove(listener)
        }
    }

    /**
     * Queue a CFW keyboard-bridge control (['K','B',ver,op,request,epoch,...]) as a settings
     * field-130 write to the right temple. Fire-and-forget: the firmware answers with field-131
     * records, which arrive through addKeyboardEventListener. Returns false when nothing was
     * queued (not a G2, no session, or a malformed record).
     */
    fun sendFaceclawKeyboardControl(record: ByteArray?, label: String): Boolean {
        if (!isG2 || record == null || record.size < 8) {
            return false
        }
        monitor.withLock {
            if (!running || !sessionReady) {
                logLine("skip keyboard control ($label); session not ready")
                return false
            }
            pendingMessages.addLast(messageBuilder.faceclawKeyboardControl(record, label))
        }
        interruptibleSleep.interrupt()
        return true
    }

    /**
     * Forward render-characteristic audio packets to the listener WITHOUT
     * sending the stock EvenHub audio-control enable. Used for the CFW
     * mic_control streaming path, where capture is armed through settings
     * field 103 and the temples emit 'SM' frames on the same characteristic
     * that stock mono LC3 uses. Returns false when no session is up.
     */
    fun startG2AudioForwarding(listener: FaceclawAudioPacketListener?): Boolean {
        if (listener == null) {
            throw IllegalArgumentException("listener is required")
        }
        monitor.withLock {
            if (!running || !sessionReady || shutdownRequested) {
                logLine("skip G2 audio forwarding; session not ready")
                return false
            }
            audioPacketListener = listener
            audioCaptureActive = true
            logLine("G2 audio forwarding enabled")
        }
        return true
    }

    /** End forwarding; with [owner], only when it is still that listener's (see stopG2AudioCapture). */
    fun stopG2AudioForwarding(owner: FaceclawAudioPacketListener? = null) {
        monitor.withLock {
            if (owner != null && audioPacketListener != null && audioPacketListener !== owner) {
                logLine("skip G2 audio forwarding stop; another capture holds the stream")
                return
            }
            audioPacketListener = null
            audioCaptureActive = false
            logLine("G2 audio forwarding disabled")
        }
    }

    /**
     * Subscribe to compass events. Callbacks are delivered on the dispatcher of
     * the thread that registered (falling back to the main thread), so app
     * worker isolates can listen without a cross-thread hop into their JS.
     */
    fun addCompassListener(listener: FaceclawCompassListener?) {
        if (listener == null) {
            return
        }
        compassSubscriptions.add(CompassSubscription(listener, host.currentThreadDispatcher()))
    }

    fun removeCompassListener(listener: FaceclawCompassListener?) {
        if (listener == null) {
            return
        }
        for (subscription in compassSubscriptions) {
            if (subscription.listener === listener) {
                compassSubscriptions.remove(subscription)
            }
        }
    }

    // ---------------------------------------------------------------------
    // Compositor entry points (pixels arrive as ByteReaders; the platform
    // adapter wraps its native buffers without copying)

    /** Set the compositor's output frame size. Call before configuring surfaces. */
    fun configureCompositorScreen(width: Int, height: Int) {
        compositor.configureScreen(width, height)
    }

    /** The current composite for previews/screenshots, or null before any surface exists. */
    fun previewComposite(): SurfaceCompositor.Composite? = compositor.previewComposite()

    /** See SurfaceCompositor.setPreviewAnimationListener; runs on the redraw scheduler's thread. */
    fun setPreviewAnimationListener(listener: (() -> Unit)?) = compositor.setPreviewAnimationListener(listener)

    /** Stereo depth for a full-screen surface; applies from its next frame. */
    fun setSurfaceDepth(id: String, depth: Int) = compositor.setSurfaceDepth(id, depth)

    /**
     * Show or hide a compositor surface, immediately submitting the resulting
     * frame. Recompositing here (rather than waiting for the next surface
     * update) is what makes a just-foregrounded window's retained frame
     * actually appear — otherwise a static window (e.g. the terminal hub) whose
     * frame landed while briefly hidden would stay blank until its next repaint.
     *
     * merge leaves that submit to a compositor call the caller already has
     * queued behind this one, here and in submitSurfaceFrame and
     * submitShellScene. A window switch hides one surface, shows another, and
     * submits the new window's frame and the shell's in one go; each as a
     * frame of its own had the glasses draw the old window blanked out, at the
     * cost of a full present, before the frame that mattered. The caller must
     * follow a merged call with an unmerged one.
     */
    fun setSurfaceVisible(id: String, visible: Boolean, merge: Boolean = false) {
        if (merge) {
            compositor.setSurfaceVisible(id, visible)
            logLine("surface $id visible=$visible, left to the next composite")
            return
        }
        // Its own frame: this recomposite is a real screen update with real
        // latency, and without one it would show up in other frames' logs only
        // as an anonymous "superseded by frame#0".
        val frameId = frameTimings.startFrame(
                "compositor:visible $id=$visible")
        compositor.setSurfaceVisible(id, visible)
        storeDesiredComposite(compositor.composite(), 0, frameId)
    }

    /**
     * Submit the compositor's current state as a frame: for a caller whose
     * merged calls (see [setSurfaceVisible]) lost the call that was to
     * composite for them.
     */
    fun submitComposite() {
        val frameId = frameTimings.startFrame("compositor:flush")
        storeDesiredComposite(compositor.composite(), 0, frameId)
    }

    /**
     * Blank (screen off) or unblank the composited output, immediately
     * submitting the resulting frame. Retained surface state is untouched, so
     * unblanking restores the previous screen content without repaints.
     */
    fun setScreenBlanked(blanked: Boolean) {
        val frameId = frameTimings.startFrame(
                "compositor:" + (if (blanked) "blank" else "unblank"))
        compositor.setBlanked(blanked)
        storeDesiredComposite(compositor.composite(), 0, frameId)
    }

    /**
     * Create or reconfigure a compositor surface. transparency is one of the
     * SurfaceCompositor.TRANSPARENCY_* constants. Geometry changes take effect
     * when the next frame is submitted.
     */
    fun configureSurface(id: String?, x: Int, y: Int, width: Int, height: Int, zOrder: Int, transparency: Int) {
        compositor.configureSurface(id, x, y, width, height, zOrder, transparency)
    }

    fun removeSurface(id: String) {
        compositor.removeSurface(id)
    }

    /**
     * Stage an immutable shell snapshot alongside the retained app screen.
     * merge: see [setSurfaceVisible].
     */
    fun submitShellScene(bytes: ByteReader, paintMs: Int, frameId: Int, merge: Boolean = false) {
        compositor.setShellScene(bytes)
        if (merge) {
            leaveToNextComposite(frameId)
            return
        }
        val composite = compositor.composite()
        storeDesiredComposite(composite, paintMs, frameId)
    }

    /** Legacy compositor dimming for callers without a shell scene. */
    fun setUnderlayDim(belowZOrder: Int, factor256: Int) {
        compositor.setUnderlayDim(belowZOrder, factor256)
    }

    /**
     * Apply an update to one compositor surface and submit the recomposited
     * screen as the desired frame. The update covers the rect (rectX, rectY,
     * rectWidth, rectHeight) in surface-local coordinates; contentFingerprint
     * identifies the surface's full content after the update. glyphs carries
     * the frame's glyph draws (see SurfaceCompositor's glyph overload for the
     * buffer format), or null when the submitter has no glyph metadata; the
     * pixels alone remain fully correct. merge: see [setSurfaceVisible].
     */
    fun submitSurfaceFrame(
            pixels8bpp: ByteReader,
            surfaceId: String,
            rectX: Int,
            rectY: Int,
            rectWidth: Int,
            rectHeight: Int,
            contentFingerprint: String?,
            paintMs: Int,
            frameId: Int,
            glyphs: ByteReader?,
            merge: Boolean = false
    ) {
        logLine("Received an updated frame for surface $surfaceId")
        frameTimings.log(frameId, "surface " + surfaceId + " updated rect="
                + rectWidth + "x" + rectHeight + "+" + rectX + "+" + rectY
                + (if (glyphs == null) " (no glyph draws)" else ""))
        if (merge) {
            compositor.submitSurface(
                    surfaceId, pixels8bpp, rectX, rectY, rectWidth, rectHeight, contentFingerprint ?: "", glyphs)
            leaveToNextComposite(frameId)
            return
        }
        frameTimings.spanStart(frameId, "composite")
        val composite = compositor.applyAndComposite(
                surfaceId, pixels8bpp, rectX, rectY, rectWidth, rectHeight, contentFingerprint, glyphs)
        frameTimings.spanEnd(frameId, "composite")
        storeDesiredComposite(composite, paintMs, frameId)
    }

    /** See [SurfaceCompositor.isSurfaceCurrent]. */
    fun isSurfaceCurrent(surfaceId: String, fingerprint: String): Boolean =
        compositor.isSurfaceCurrent(surfaceId, fingerprint)

    /**
     * A frame whose change went into the compositor without a composite of its
     * own (a merged call, see [setSurfaceVisible]): the next composite stored
     * carries it, and says so in this frame's log.
     */
    private fun leaveToNextComposite(frameId: Int) {
        frameTimings.log(frameId, "left to the next composite")
        if (frameId != 0) {
            desiredTilesLock.locked { mergedFrameIds.add(frameId) }
        }
    }

    /** Store a composite as the desired frame unless a newer one won the race. */
    internal fun storeDesiredComposite(composite: SurfaceCompositor.Composite, paintMs: Int, frameId: Int) {
        var supersededFrameId = 0
        var stale = false
        var merged: List<Int> = emptyList()
        desiredTilesLock.locked {
            if (composite.seq <= lastStoredCompositeSeq) {
                // A concurrent submission composited after us and stored first;
                // its composite already includes this surface update.
                stale = true
            } else {
                merged = mergedFrameIds.toList()
                mergedFrameIds.clear()
                lastStoredCompositeSeq = composite.seq
                supersededFrameId = desiredFrameId
                desiredGray = composite.screenGray
                desiredWidth = composite.width
                desiredHeight = composite.height
                desiredFingerprint = composite.fingerprint
                desiredPaintMs = paintMs
                desiredFrameId = frameId
                desiredDraws = composite.draws
                desiredShellScene = composite.shellScene
            }
        }
        if (stale) {
            finishFrame(frameId, "discarded: composite superseded before store")
            return
        }
        if (supersededFrameId != 0 && supersededFrameId != frameId) {
            finishFrame(supersededFrameId, "discarded: superseded by frame#$frameId before send")
        }
        for (mergedFrameId in merged) {
            if (mergedFrameId != frameId) {
                finishFrame(mergedFrameId, "discarded: merged into frame#$frameId")
            }
        }
        frameTimings.log(frameId, "image submitted as desired frame")
        interruptibleSleep.interrupt()
    }

    /**
     * Play a tone sequence via CFW load_image_z mode 5 kind 4. The payload is
     * the complete wire buffer ([5][4][nSteps][freqLo,freqHi,duty,msLo,msHi]*n,
     * up to 48 steps), built on the TS side; it rides the arbitrary-payload
     * image path like the other mode-5 controls.
     */
    fun playBuzzerSequence(bytes: ByteArray?) {
        monitor.withLock {
            if (!running || !sessionReady || !fixedLayoutCreated) {
                logLine("skip buzzer sequence; session not ready")
                return
            }
            if (bytes == null || bytes.size < 3) {
                logLine("skip buzzer sequence; empty payload")
                return
            }
            val message = messageBuilder.imagePayload(
                DASHBOARD_TILE,
                nextMapSessionId(),
                bytes,
                "buzzer sequence " + bytes.size + "B",
                connectionOptions.sendImagesToLeft
            )
            message.onTimeout = MessageCallback {
                handleTransportFailure("buzzer sequence ack timeout")
            }
            pendingMessages.addLast(message)
            logLine("queue " + message.label)
        }
        interruptibleSleep.interrupt()
    }

    // ---------------------------------------------------------------------
    // EvenHub page lifecycle

    fun sendShutdown(exitMode: Int): Boolean {
        if (isIo) return ioSuspend(sleep = false)
        if (isG1) return g1Suspend()
        return sendShutdownInternal(exitMode, true)
    }

    /**
     * Send CFW image-handler mode 11 after quiescing normal traffic. A successful
     * return means the cleanup was ACKed and no later Faceclaw message should be
     * emitted before closing BLE. False when it could not be sent (other firmware,
     * or no page up), so callers can fall back to a shutdown and lease release.
     */
    fun sendCfwCleanup(): Boolean {
        if (isG1) {
            // Fire and forget: the firmware keeps no session that could outlive the link.
            monitor.withLock {
                if (cfwCleanupDelivered) return true
                shutdownRequested = true
                cfwCleanupDelivered = true
                clearPendingMessagesLocked("G1 cleanup")
            }
            g1HideBeforeDisconnect()
            return true
        }
        val magic: Int
        monitor.withLock {
            if (cfwCleanupDelivered) {
                return true
            }
            if (!customFirmwareDetected || !running || !sessionReady
                    || shutdownRequested || !fixedLayoutCreated) {
                logLine("skip CFW cleanup; mode 11 unavailable or image path not ready")
                return false
            }

            /* Stop auto-renewals, heartbeats, image generation, and control
             * retries, then discard everything that has not reached BLE yet. */
            shutdownRequested = true
            lastCfwCleanupAckMagic = 0
            clearPendingMessagesLocked("CFW cleanup requested")
            logLine("quiescing transport for CFW cleanup")
        }
        interruptibleSleep.interrupt()

        /* WINDOW_SIZE can exceed one, so merely appending cleanup would allow it
         * to overlap previously-written image fragments. Wait until all of those
         * ACK or time out; shutdownRequested prevents the drive loop from adding
         * any fresh automatic traffic meanwhile. */
        val drainDeadline = now() + CFW_CLEANUP_WAIT_MS
        monitor.withLock {
            while (running && sessionReady && !inFlightMessages.isEmpty()) {
                val remaining = drainDeadline - now()
                if (remaining <= 0) break
                monitor.awaitMs(minOf(remaining, 100L))
            }
            if (!running || !sessionReady || !inFlightMessages.isEmpty()) {
                shutdownRequested = false
                logLine("CFW cleanup could not drain prior traffic")
                return false
            }

            /* External producers are expected to be stopped by the caller, but
             * clear once more at the barrier so cleanup is definitely last. */
            clearPendingMessagesLocked("CFW cleanup barrier")
            val message = messageBuilder.cfwCleanup(
                DASHBOARD_TILE,
                nextMapSessionId(),
                connectionOptions.sendImagesToLeft
            )
            magic = message.magic
            message.onAck = MessageCallback {
                lastCfwCleanupAckMagic = message.magic
                cfwCleanupDelivered = true
                compassMaybeOn = false
                faceclawWakeLeaseEnabled = false
                logLine("CFW cleanup completed")
            }
            message.onTimeout = MessageCallback { logLine("CFW cleanup ack timeout") }
            pendingMessages.addLast(message)
            logLine("queue CFW cleanup")
        }
        interruptibleSleep.interrupt()

        val deadline = now() + CFW_CLEANUP_WAIT_MS
        monitor.withLock {
            while (running
                    && sessionReady
                    && lastCfwCleanupAckMagic != magic
                    && hasPendingOrInflightMagicLocked(magic)) {
                val remaining = deadline - now()
                if (remaining <= 0) break
                monitor.awaitMs(minOf(remaining, 100L))
            }
            val acked = lastCfwCleanupAckMagic == magic
            if (!acked) shutdownRequested = false
            return acked
        }
    }

    /**
     * End the EvenHub page while retaining both arm GATT connections and all
     * notification subscriptions. A missed ACK is intentionally non-fatal:
     * reconnecting Bluetooth here would defeat the power-saving mode.
     */
    fun suspendEvenHubSession(): Boolean {
        if (isIo) return ioSuspend(sleep = true)
        if (isG1) return g1Suspend()
        // The resource cache, root list and screen buffer outlive the plugin task: the glasses
        // free them only when the framebuffer lease ends (released, lapsed or a CFW cleanup),
        // and the lease is renewed through the suspend. So the phone keeps its model of them
        // and the wake frame sends only what changed. Dropping queued display commands (the
        // shutdown flushes the queue) does reset it; a lease that may have lapsed is caught
        // on resume.
        if (sendShutdownInternal(0, false)) {
            return true
        }
        monitor.withLock {
            // A shutdown ACK can be lost even though the command took effect.
            // If the transport remains intentionally quiesced, callers still
            // need to remember to run the resume path on the next wake.
            return running && sessionReady && shutdownRequested
        }
    }

    /**
     * Start a fresh EvenHub plugin task on the existing BLE transport, then let
     * the session driver create the layout, warm up the image path, and send
     * the desired frame.
     */
    fun resumeEvenHubSession(): Boolean {
        if (isIo) return ioResume()
        if (isG1) return g1Resume()
        var claimGeneration = 0
        val sessionStart: Boolean
        monitor.withLock {
            if (!running || !sessionReady || chargingMode) {
                logLine("skip EvenHub resume; transport not ready")
                return false
            }
            if (!shutdownRequested) {
                return true
            }
            if (faceclawWakePendingNonce >= 0
                    && hasPendingOrInflightKindLocked("wake-lease-control")) {
                claimGeneration = faceclawWakeControlGeneration
            }
            // The custom firmware's session start runs the prelude on the glasses, queued behind CLAIM.
            sessionStart = customFirmwareDetected
            logLine(if (sessionStart) "resuming EvenHub with a session start"
                else "replaying session prelude for EvenHub resume")
        }

        if (!sessionStart) {
            // A custom double-tap wake has only a short unclaimed fail-open
            // deadline. Let the worker put CLAIM on both arms before the direct
            // prelude write begins.
            if (claimGeneration != 0) {
                waitForFaceclawWakeControlDelivery(claimGeneration, 500)
            }

            try {
                // Empty-name Cmd=9 tears down the whole plugin task, not just its
                // image container. Re-run the launch prelude before Cmd=0 CREATE.
                sendPrelude(true)
            } catch (t: Throwable) {
                logLine("EvenHub resume prelude failed: " + safeMessage(t))
                handleTransportFailure("EvenHub resume prelude failed")
                return false
            }
        }

        monitor.withLock {
            if (!running || !sessionReady || chargingMode) {
                return false
            }
            shutdownRequested = false
            fixedLayoutCreated = false
            startupProbePending = false
            audioCaptureActive = false
            clearAllMessagesPreservingWakeLeaseLocked("EvenHub resume")
            displayedFingerprint = ""
            imageRetryAfterMs = 0
            lastHeartbeatSentAtMs = 0
            lastHeartbeatAckedAtMs = 0
            logLine("EvenHub session resume requested")
        }
        interruptibleSleep.interrupt()
        return true
    }

    // ---------------------------------------------------------------------
    // Worker loop and inbound traffic

    /** The worker loop; runs on the thread the host started from [start]. */
    fun run() {
        logLine("communicator start R=$rightAddress L=$leftAddress ring=$ringAddress")
        while (true) {
            try {
                if (!running) {
                    logWarn("Exiting event looop")
                    break
                }
                emitPhoneLockStateIfChanged(false)
                if (monitor.withLock { incompatibleFirmware != null }) {
                    handleIncompatibleFirmware()
                    continue
                }
                if (!sessionReady) {
                    if (reconnectHalted) {
                        interruptibleSleep.sleep(ConnectionOptions.IDLE_SLEEP_MS.toLong())
                        continue
                    }
                    val now = now()
                    if (now < reconnectAfterMs) {
                        interruptibleSleep.sleep(minOf(ConnectionOptions.IDLE_SLEEP_MS.toLong(), reconnectAfterMs - now))
                        continue
                    }
                    logWarn("Attempting to connect")
                    if (isIo) ioConnectLoopOnce() else if (isG1) g1ConnectLoopOnce() else connectLoopOnce()
                    continue
                }

                val sleepMs = driveSession()
                if (sleepMs > 0) {
                    interruptibleSleep.sleep(if (isG1) minOf(sleepMs, g1MaxSleepMs()) else sleepMs)
                }
            } catch (t: Throwable) {
                if (!running) {
                    // The host interrupted the worker to stop it (JVM thread
                    // interrupt surfacing from a wait); nothing to recover.
                    logLine("communicator loop interrupted while stopping: " + (t.message ?: t.toString()))
                    break
                }
                logLine("communicator loop error: " + safeMessage(t))
                handleTransportFailure("loop error")
            }
        }
        logLine("communicator stop")
    }

    override fun onNotification(address: String?, characteristicUuid: String?, data: ByteArray?) {
        if (address == null || characteristicUuid == null || data == null) {
            return
        }
        val uuid = characteristicUuid.lowercase()
        // The phone's own R1 link, beside either glasses (the iO's ring is always direct).
        if (isDirectRingNotification(address, uuid)) {
            handleDirectRingNotification(uuid, data)
            return
        }
        if (isIo) {
            ioOnNotification(address, uuid, data)
            return
        }
        if (isG1) {
            g1OnNotification(address, uuid, data)
            return
        }
        if (BleProtocol.RENDER_NOTIFY_UUID == uuid) {
            handleRenderNotification(address, data)
            return
        }
        if (BleProtocol.NOTIFY_CHAR_UUID != uuid) {
            return
        }
        if (data.size >= 7 && (data[6].toInt() and 255) == CfwTransport.SID) {
            val acks = CfwTransport.parseAcks(data) ?: return
            monitor.withLock {
                acceptCfwAcksLocked(address, acks, data[2].toInt() and 255, data)
            }
            interruptibleSleep.interrupt()
            return
        }
        val tap = rawFrameTap
        if (tap != null && data.size >= 2 && data[0] == RELAY_TAG_A && data[1] == RELAY_TAG_N
                && address.equals(rightAddress, ignoreCase = true)) {
            monitor.withLock { lastIncomingAtMs = now() }
            tap(data.copyOf())
            return
        }
        val frame = BleProtocol.parseFrame(data)
        if (frame.ok && frame.sid == BleProtocol.SID_UI_SETTING) {
            // CFW keyboard-bridge records (field 131) come from whichever temple hosts the
            // keyboard. They are their own stream: neither an ACK nor glasses input, and the
            // once-a-second status record among them must not count as user activity (which
            // would hold off battery polling). A touchpad sends a hundred of them a second
            // while a finger is on it, so they are not logged one by one either.
            val keyboardEvent = BleProtocol.parseFaceclawKeyboardEvent(frame.pb)
            if (keyboardEvent != null) {
                monitor.withLock { lastIncomingAtMs = now() }
                emitKeyboardEvent(keyboardEvent)
                return
            }
        }
        logDebug("onNotification: address=" + address + " characteristicUuid=" + characteristicUuid + " data.length=" + data.size)
        val decodedWearState = BleProtocol.parseWearState(frame)
        val compassEvent = if (address.equals(rightAddress, ignoreCase = true))
            BleProtocol.parseCompassEvent(frame)
        else
            null
        var emitWearState = false
        var putOnWhileCharging = false
        var event: G2Event? = null
        monitor.withLock {
            lastIncomingAtMs = now()
            if (decodedWearState >= 0 && decodedWearState != wearState) {
                // An observed OFF_HEAD -> ON_HEAD means charging is over, up
                // to CHARGING_BATTERY_POLL_MS before a battery poll would say
                // so. Like TS's put-on wake, a first snapshot doesn't count.
                putOnWhileCharging = chargingMode && wearState == 0 && decodedWearState == 1
                wearState = decodedWearState
                emitWearState = true
            }
            if (frame.ok
                    && (frame.sid == BleProtocol.SID_SECURITY_AUTH || frame.sid == BleProtocol.SID_RING_DATA)) {
                recordGlassesRingReportLocked(frame, address)
            }
            var faceclawWakeNotification = false
            if (shutdownRequested
                    && frame.ok
                    && frame.sid == BleProtocol.SID_UI_SETTING
                    && address.equals(rightAddress, ignoreCase = true)) {
                val wakeNonce = BleProtocol.parseFaceclawWakeEvent(frame.pb)
                if (wakeNonce >= 0) {
                    faceclawWakePendingNonce = wakeNonce
                    enqueueFaceclawWakeControlLocked(
                        BleProtocol.FACECLAW_WAKE_OP_CLAIM,
                        wakeNonce,
                        true
                    )
                    faceclawWakeNotification = true
                    lastConnectionOrInputAtMs = lastIncomingAtMs
                    // The event type says which gesture woke the glasses: TS
                    // gives a head-up the Glanceboard and a double tap the
                    // regular UI. The claim handshake is the same for both.
                    val headUp = BleProtocol.parseFaceclawWakeEventCode(frame.pb) ==
                        BleProtocol.FACECLAW_WAKE_EVENT_HEAD_UP
                    event = G2Event(
                        "display-wake",
                        "",
                        if (headUp) BleProtocol.EVENT_HEAD_UP else BleProtocol.EVENT_DOUBLE_CLICK,
                        0,
                        0
                    )
                    logLine("claimed deferred dashboard wake nonce=" + wakeNonce
                        + (if (headUp) " (head-up)" else ""))
                }
            }
            if (!faceclawWakeNotification
                    && shutdownRequested
                    && frame.ok
                    && frame.sid == BleProtocol.SID_UI_SETTING
                    && address.equals(rightAddress, ignoreCase = true)) {
                // CFW idle-gesture forwarding (firmware revision 2+): with no
                // EvenHub page the stock display thread drops taps, long
                // presses and releases; the CFW reports them on the settings
                // sid while our wake lease is held. Deliver them as the
                // sys-events a live page would have produced, so TS treats a
                // sleep-time tap or hold exactly like one during soft sleep
                // (the Glanceboard).
                val gesture = BleProtocol.parseFaceclawGestureEvent(frame.pb)
                if (gesture != null) {
                    lastConnectionOrInputAtMs = lastIncomingAtMs
                    event = G2Event("sys-event", "", gesture.eventType, gesture.eventSource, 0)
                    logLine("idle gesture forwarded by CFW: type=" + gesture.eventType
                        + " source=" + gesture.eventSource)
                }
            }
            if (!faceclawWakeNotification
                    && event == null
                    && shutdownRequested
                    && address.equals(rightAddress, ignoreCase = true)
                    && BleProtocol.isDisplayWakeStateChange(frame)) {
                // With no EvenHub page, ring/arm double-taps are handled by the
                // stock display lifecycle and surface only as this state ping.
                // Translate it back into an input event so TS can wake the shell
                // and recreate the page.
                event = G2Event(
                    "display-wake",
                    "",
                    BleProtocol.EVENT_DOUBLE_CLICK,
                    0,
                    0
                )
            }
            if (!faceclawWakeNotification
                    && frame.ok
                    && frame.sid == BleProtocol.SID_UI_SETTING) {
                // Mode-17 query notifications; settings READs are handled by
                // createBatteryQueryMessageLocked so headset/ring update together.
                if (address.equals(rightAddress, ignoreCase = true)
                        && (frame.flag == BleProtocol.FLAG_NOTIFY || frame.flag == BleProtocol.FLAG_NOTIFY_ALT)) {
                    val ring = BleProtocol.parseRingBattery(frame.pb)
                    if (ring != null) {
                        ringBattery = ring.battery
                        ringCharging = ring.charging
                        lastGlassesRingBatteryAtMs = now()
                        emitBatteryState(headsetBattery, headsetCharging)
                        if (ring.battery >= 0) releaseRingFromGlassesLocked("glasses report the ring connected")
                    }
                }
                // CFW mic status (field 104) rides both standalone pushes and
                // settings read acks, from each temple on its own link.
                val micStatus = BleProtocol.parseFaceclawMicStatus(frame.pb)
                if (micStatus != null) {
                    emitMicStatus(micStatus, address)
                }
            }
            if (!faceclawWakeNotification
                    && frame.ok
                    && frame.sid == BleProtocol.SID_UI_SETTING) {
                // CFW ambient-light report (field 105) from the master temple.
                val alsReport = BleProtocol.parseFaceclawAlsReport(frame.pb)
                if (alsReport != null) {
                    if (address.equals(rightAddress, ignoreCase = true)) brightnessPolicy.sample(alsReport, now())
                    emitAmbientLight(alsReport)
                }
            }
            if (!faceclawWakeNotification
                    && decodedWearState < 0
                    && frame.ok
                    && frame.sid == BleProtocol.SID_UI_SETTING) {
                // Device-initiated settings push. It carries a magic the glasses
                // chose, so it would otherwise fall through to resolveAckLocked,
                // match nothing, and be logged as an unexpected ack.
                val pushedSilentMode = BleProtocol.parseSilentModePush(frame.pb)
                if (pushedSilentMode >= 0) {
                    updateSilentModeLocked(pushedSilentMode > 0, pushed = true)
                    return
                }
            }
            if (frame.ok && frame.sid == BleProtocol.SID_GLASSES_CASE) {
                // Read replies and the glasses' own pushes (flag 0x01, which
                // skips the ack path below) carry the same reading.
                BleProtocol.parseCaseInfo(frame.pb)?.let { updateCaseInfoLocked(it) }
            }
            if (!faceclawWakeNotification
                    && decodedWearState < 0
                    && frame.ok
                    && frame.msgSeq >= 0
                    && frame.flag != BleProtocol.FLAG_NOTIFY
                    && frame.flag != BleProtocol.FLAG_NOTIFY_ALT) {
                lastAckAtMs = lastIncomingAtMs
                resolveAckLocked(frame.sid, frame.msgSeq, frame.pb)
            }
            if (!faceclawWakeNotification
                    && event == null
                    && frame.ok
                    && address.equals(rightAddress, ignoreCase = true)
                    && (frame.flag == BleProtocol.FLAG_NOTIFY || frame.flag == BleProtocol.FLAG_NOTIFY_ALT)) {
                var decoded = G2Event.decode(frame)
                if (decoded != null
                        && "sys-event" == decoded.kind
                        && decoded.eventType == BleProtocol.EVENT_HEAD_UP) {
                    // CFW forwards the IMU head-up while our page is on screen
                    // (soft sleep). Surface it as the same wake-only input the
                    // deferred head-up wake produces from a dark display.
                    decoded = G2Event("display-wake", "", BleProtocol.EVENT_HEAD_UP, decoded.eventSource, 0)
                    logLine("head-up forwarded by CFW while page on screen")
                } else if (decoded != null
                        && "sys-event" == decoded.kind
                        && decoded.eventType == BleProtocol.EVENT_HEAD_DOWN) {
                    // Faceclaw/38 also forwards the head coming back down. TS uses
                    // it to end a head-tilt Glanceboard and otherwise drops it
                    // before the shell, so it never counts as activity.
                    logLine("head-down forwarded by CFW")
                }
                event = decoded
                if (decoded != null) {
                    // Pure IMU samples arrive continuously; don't let them count
                    // as user input (which would starve battery polling).
                    val pureImuSample = "sys-event" == decoded.kind
                        && decoded.eventType == BleProtocol.EVENT_IMU_DATA_REPORT
                    if (!pureImuSample) {
                        lastConnectionOrInputAtMs = lastIncomingAtMs
                        if (decoded.eventSource == BleProtocol.EVENT_SOURCE_RING) {
                            lastGlassesRingInputAtMs = lastIncomingAtMs
                            lastGlassesRingInputLabel = decoded.kind + " type=" + decoded.eventType
                            releaseRingFromGlassesLocked("ring input relayed by the glasses")
                        }
                    }
                    if ("list-click" == decoded.kind || "text-click" == decoded.kind) {
                        // Container-routed touchpad input reached us, so the
                        // firmware is dispatching input: silent mode is off,
                        // whether or not its end-of-silent push arrived.
                        updateSilentModeLocked(false)
                    }
                    if ("sys-event" == decoded.kind) {
                        if (decoded.eventType == BleProtocol.EVENT_ABNORMAL_EXIT || decoded.eventType == BleProtocol.EVENT_SYSTEM_EXIT) {
                            if (shutdownRequested) {
                                lastShutdownExitAtMs = now()
                            } else {
                                ConnectionCounters.increment(
                                    if (decoded.eventType == BleProtocol.EVENT_ABNORMAL_EXIT) "g2.firmware-abnormal-exit"
                                    else "g2.firmware-system-exit"
                                )
                            }
                            fixedLayoutCreated = false
                            displayedFingerprint = ""
                            // The mic enable ended with the page; a capture that reads
                            // isAudioCaptureActive sees it and asks again on the new one.
                            audioCaptureActive = false
                            // The page ended (our own suspend sends this too), not the CFW
                            // session: resources, root list and screen buffer are intact.
                            clearAllMessagesLocked("firmware exit event", keepResources = true)
                        } else if (decoded.eventType == BleProtocol.EVENT_FOREGROUND_ENTER) {
                            logLine("firmware overlay opened over the EvenHub page")
                        } else if (decoded.eventType == BleProtocol.EVENT_FOREGROUND_EXIT) {
                            // Despite its name this does not end the page: stock
                            // evenhub_page_event_handler sends it when a firmware
                            // overlay announced by FOREGROUND_ENTER closes, and
                            // restores the page and its keepalive. Teardown is
                            // always SYSTEM_EXIT/ABNORMAL_EXIT. Re-creating the
                            // layout here sent a create the firmware ignores while
                            // the page exists, so the session timed out (#42).
                            // Re-present over whatever the overlay left instead.
                            logLine("firmware overlay closed; re-presenting")
                            lastEnqueuedFingerprint = ""
                        }
                    }
                }
            }
        }
        interruptibleSleep.interrupt()
        if (emitWearState) {
            logLine(if (decodedWearState > 0) "wear state ON_HEAD" else "wear state OFF_HEAD")
            emitWearState(decodedWearState > 0)
        }
        if (putOnWhileCharging) {
            // After the emit, so TS sees the put-on while still in its
            // charging phase and wakes once the rebuilt session is ready.
            monitor.withLock { endChargingModeLocked("glasses put on while charging") }
        }
        if (compassEvent != null) {
            emitCompassEvent(compassEvent)
        }
        val finalEvent = event
        if (finalEvent != null) {
            if (finalEvent.hasImu) {
                emitImuData(finalEvent.imuX, finalEvent.imuY, finalEvent.imuZ, finalEvent.eventSource)
            }
            // A standalone IMU_DATA_REPORT is a sensor sample, not a gesture:
            // deliver it only to IMU listeners, skipping the input pipeline (and
            // its per-frame latency bookkeeping) to avoid flooding it.
            val pureImuSample = "sys-event" == finalEvent.kind
                && finalEvent.eventType == BleProtocol.EVENT_IMU_DATA_REPORT
            if (!pureImuSample) {
                val frameId = frameTimings.startFrame(
                    "input:" + finalEvent.kind + " type=" + finalEvent.eventType + " src=" + finalEvent.eventSource)
                frameTimings.log(frameId, "input event decoded from BLE notification")
                emitRingEvent(finalEvent, frameId)
            }
        }
    }

    internal fun handleDirectRingNotification(characteristicUuid: String, data: ByteArray) {
        monitor.withLock { lastDirectRingNotifyAtMs = now() }
        if (handleRingHealthNotification(characteristicUuid, data)) {
            return
        }
        if (handleRingLegacyControl(data)) {
            return
        }
        val decoded = FaceclawRingEventDecoder.decode(data)
        if (decoded == null) {
            monitor.withLock {
                lastDirectRingRaw = characteristicUuid.take(8) + " " + hex(data.copyOf(minOf(data.size, 24)))
                lastDirectRingRawAtMs = now()
            }
            logDebug("direct ring notify ignored: characteristicUuid=" + characteristicUuid + " raw=" + hex(data))
            return
        }

        val event = decoded.event
        val arrivalMs = now()
        monitor.withLock {
            lastIncomingAtMs = arrivalMs
            lastConnectionOrInputAtMs = arrivalMs
            lastDirectRingInputAtMs = arrivalMs
            lastDirectRingInputLabel = decoded.label + " " + decoded.detail
            if (isIo) ioReclaimPageOnInputLocked()
        }
        logLine("direct ring " + decoded.label + " " + decoded.detail + " raw=" + hex(data))
        val frameId = frameTimings.startFrame("input:ring:" + decoded.label)
        frameTimings.log(frameId, "input event decoded from direct ring notification")
        emitRingEvent(event, frameId)
        interruptibleSleep.interrupt()
    }

    internal fun handleRenderNotification(address: String, data: ByteArray) {
        val listenerToCall: FaceclawAudioPacketListener?
        val arrivalMs = now()
        monitor.withLock {
            lastIncomingAtMs = arrivalMs
            listenerToCall = if (audioCaptureActive) audioPacketListener else null
        }
        val arm = if (address.equals(leftAddress, ignoreCase = true)) "L" else if (address.equals(rightAddress, ignoreCase = true)) "R" else "?"
        emitAudioMonitorPacket(data, arm, arrivalMs)
        if (listenerToCall == null) {
            return
        }
        try {
            listenerToCall.onAudioPacket(data.copyOf(), arm, arrivalMs)
        } catch (t: Throwable) {
            logLine("G2 mic packet listener failed: " + safeMessage(t))
        }
    }

    /**
     * Apply CFW ACKs/NACKs from [address] (the G2's `aa 12` frames, or the iO's 9-byte bodies)
     * to the in-flight messages they name, then complete what they finished.
     */
    internal fun acceptCfwAcksLocked(address: String, acks: Array<CfwTransport.Ack>, txSeq: Int, payload: ByteArray) {
        lastIncomingAtMs = now()
        val arm = armIndex(address)
        if (arm >= 0) lastArmCfwAckAtMs[arm] = lastIncomingAtMs
        for (ack in acks) {
            for (message in inFlightMessages) {
                val ingress = if (message.isLeftArmMessage) leftAddress else rightAddress
                if (message.sid == CfwTransport.SID && address.equals(ingress, ignoreCase = true) && message.magic == ack.streamId) {
                    val ackedBefore = message.cfwAckLenses
                    message.acceptCfwAck(ack)
                    if (ack.nack || message.cfwAckLenses != ackedBefore) {
                        screenRecorder?.lensAck(lastIncomingAtMs, message, ack.lens, ack.nack)
                    }
                    if (ack.nack) ConnectionCounters.increment("g2.cfw-nack")
                    logLine("CFW " + (if (ack.nack) "NACK" else "ACK") + " id=" + ack.streamId
                            + " ordinal=" + ack.messageId + " lens=" + ack.lens + " txseq=" + txSeq
                            + " redundant=" + (ack !== acks[0])
                            + " size=" + ack.size + " crc=" + ack.checksum
                            + " expected=" + message.message.size + "/" + message.cfwChecksum
                            + " ackedLenses=" + message.cfwAckLenses
                            + " ageMs=" + (lastIncomingAtMs - message.sentAtMs))
                    message.ackPayload = payload.copyOf()
                    break
                }
            }
        }
        drainCfwAcknowledgementsLocked()
    }

    override fun onConnectionStateChange(address: String?, connected: Boolean) {
        if (address == null) {
            return
        }
        if (isConfiguredRingAddress(address)) {
            monitor.withLock {
                if (connected != ringConnected) ringConnectedChangedAtMs = now()
                if (connected && !ringConnected) ringConnectCount++
                ringConnected = connected
                if (connected) {
                    // A background connect landed: finish setting it up right away.
                    ringReconnectAfterMs = 0
                } else {
                    ringNotificationsReady = false
                    ringReconnectAfterMs = now() + ConnectionOptions.RING_RECONNECT_DELAY_MS
                    // Half-received fragments and unsent ACKs do not survive the
                    // link; the sequence counter restarts on the next connect.
                    ringReassembler.reset()
                    ringOutbound.clear()
                    dropRingConfigCommandsLocked("direct link dropped")
                    directRingBattery = -1
                    directRingCharging = -1
                    emitBatteryState(headsetBattery, headsetCharging)
                }
                // Wakes the ring worker, which owns ring connect/setup.
                monitor.signalAll()
            }
            ConnectionCounters.increment(if (connected) "ring.direct.connect" else "ring.direct.disconnect")
            logLine(if (connected) "direct ring BLE connected" else "direct ring BLE disconnected")
            return
        }
        var lostSession = false
        monitor.withLock {
            if (address.equals(rightAddress, ignoreCase = true)) {
                rightConnected = connected
                // The iO's one link stands for both arms.
                if (isIo) leftConnected = connected
            } else if (address.equals(leftAddress, ignoreCase = true)) {
                leftConnected = connected
            } else {
                return
            }
            if (!connected && isIo) io.reassembler.reset()
            if (!connected && isG1 && g1CarryOnWithoutArmLocked(address)) {
                // The session goes on; the worker brings this arm back.
            } else if (!connected) {
                // Before the session is ready, this is an attempt failing (or an arm
                // dropping mid-setup): the connect sequence notices on its own and
                // schedules the retry, so leave the backoff alone.
                lostSession = sessionReady
                if (lostSession) {
                    ConnectionCounters.increment(
                        if (address.equals(rightAddress, ignoreCase = true)) "g2.arm-drop.right" else "g2.arm-drop.left"
                    )
                    countSessionEnded("arm-drop")
                }
                sessionReady = false
                fixedLayoutCreated = false
                startupProbePending = false
                chargingMode = false
                audioCaptureActive = false
                audioPacketListener = null
                clearAllMessagesLocked("connection lost")
                displayedFingerprint = ""
                if (lostSession && !reconnectHalted) {
                    scheduleReconnectLocked(true)
                }
            }
        }
        interruptibleSleep.interrupt()
        if (lostSession && !reconnectHalted) {
            // While parked on a missing bond, keep the "unpaired" display.
            setStateDisplay("connecting", "Connecting to the glasses...")
        }
    }

    // ---------------------------------------------------------------------
    // Connect sequence (worker thread)

    internal fun connectLoopOnce() {
        monitor.withLock {
            // TS treats a wear snapshot as per-transport and forgets it on a
            // reconnect; forget ours too, or the new session's first report
            // (the CFW query reply) is deduped away and TS never relearns it.
            wearState = -1
            // Same for the case: the glasses may have left it while the link
            // was down, and the new session's read should reach TS either way.
            caseBattery = -1
            caseCharging = -1
            caseDocked = -1
        }
        setStateDisplay("connecting", "Connecting to the glasses...")
        ConnectionCounters.increment("g2.connect-attempt")
        try {
            // Dial both arms at once, so the left arm's attempt is already pending (and
            // can land) while the right arm is being set up; they share one window.
            val deadlineMs = now() + ConnectionOptions.ARM_CONNECT_WINDOW_MS
            link.beginConnect(rightAddress, false)
            link.beginConnect(leftAddress, false)
            connectArm(rightAddress, true, deadlineMs)
            connectArm(leftAddress, true, deadlineMs)
            if (!sleepDuringConnectSettling(800)) {
                return
            }
            authenticateArms()
            sendPrelude()

            monitor.withLock {
                sessionReady = true
                // A fresh transport prelude always starts an active EvenHub
                // lifecycle, even if the previous connection dropped while
                // its page was intentionally suspended.
                shutdownRequested = false
                fixedLayoutCreated = false
                clearAllMessagesLocked("session ready")
                displayedFingerprint = ""
                // New connection: re-assert the firmware-debug-flags overlay once the layout is
                // ready (the mode-7 send is gated on this having reset). The flag lives in the
                // CFW context, which a suspended plugin task doesn't touch, so a wake keeps it.
                firmwareDebugFlagsLastSent = -1
                lastAckAtMs = now()
                lastIncomingAtMs = lastAckAtMs
                lastConnectionOrInputAtMs = lastAckAtMs
                lastSessionReadyAtMs = lastAckAtMs
                lastBatteryRefreshAtMs = 0
                dockedBatteryCheckAtMs = 0
                imageRetryAfterMs = 0
                lastHeartbeatSentAtMs = 0
                lastHeartbeatAckedAtMs = 0
                consecutiveAckTimeouts = 0
                lastAudioControlAckMagic = 0
                audioCaptureActive = false
                faceclawWakePendingNonce = -1
                cfwCleanupDelivered = false
                for (transport in cfwTransports) transport.reset()
                lastCfwCleanupAckMagic = 0
                lastFaceclawWakeLeaseQueuedAtMs = 0
                lastFaceclawFramebufferLeaseQueuedAtMs = 0
                enqueueFaceclawFramebufferControlLocked(
                    BleProtocol.FACECLAW_FB_OP_ACQUIRE,
                    true
                )
                if (faceclawWakeLeaseEnabled) {
                    enqueueFaceclawWakeControlLocked(
                        BleProtocol.FACECLAW_WAKE_OP_ACQUIRE,
                        0,
                        true
                    )
                }
            }
            setStateDisplay("connected", "Connected.")
            ConnectionCounters.increment("g2.session-ready")
            logLine("session ready")
            monitor.withLock {
                // Query settings at the start of every session so firmware
                // version/extension (and battery) arrive without waiting for
                // the input-quiet battery poll. The reply is the firmware-
                // compatibility check, and the drive loop only creates the
                // layout once the queue is empty, so it lands before any
                // custom-firmware traffic -- including after a reconnect to
                // glasses that were reflashed in the meantime.
                lastBatteryRefreshAtMs = now()
                pendingMessages.addLast(createBatteryQueryMessageLocked())
                logLine("queue settings query for firmware info")
                // The case reports only while the glasses are docked, possibly
                // fully charged and so not in charging mode; out of the case
                // this read comes back empty. Later changes are pushed. The
                // drive loop sends it once the layout is up.
                caseInfoReadPending = true
            }
            // Wake the ring worker; it owns the (blocking) ring connect.
            monitor.signalAll()
        } catch (t: Throwable) {
            logLine("connect failed: " + safeMessage(t))
            val unpairedArm = firstUnpairedArm()
            if (unpairedArm != null) {
                handleUnpairedFailure(unpairedArm)
            } else if (t is ArmUnreachableException) {
                val otherArm = if (t.side == "left") rightAddress else leftAddress
                if (link.isConnected(otherArm)) {
                    handleTransportFailure(
                        t.side + " arm not found",
                        "Can't reach the " + t.side + " arm of the glasses. It may be connected to"
                            + " another device, or be off or out of range."
                    )
                } else {
                    handleTransportFailure("glasses not found", "Can't find the glasses. They may be off or out of range.")
                }
            } else {
                handleTransportFailure("connect failed")
            }
        }
    }

    internal fun sleepDuringConnectSettling(delayMs: Long): Boolean {
        val deadline = now() + delayMs
        monitor.withLock {
            while (running && !userDisconnectRequested) {
                val remaining = deadline - now()
                if (remaining <= 0) {
                    return true
                }
                monitor.awaitMs(minOf(remaining, 100L))
            }
            return false
        }
    }

    internal fun connectArm(address: String, enableRenderNotify: Boolean, deadlineMs: Long) {
        val timeoutMs = maxOf(deadlineMs - now(), ConnectionOptions.CONNECT_TIMEOUT_MS.toLong())
        if (!link.connect(address, timeoutMs.toInt())) {
            throw ArmUnreachableException(if (address.equals(leftAddress, ignoreCase = true)) "left" else "right", address)
        }
        // requestConnectionPriority has no callback in this Android compile target, so there is
        // no reliable completion point to keep it in the global GATT operation pipeline. But it's
        // important enough for performance that we call it anyways.
        link.requestHighPriority(address)

        link.requestMtu(address, ConnectionOptions.DESIRED_MTU, ConnectionOptions.CONNECT_TIMEOUT_MS)

        if (!link.discoverServices(address, ConnectionOptions.SERVICES_TIMEOUT_MS)) {
            throw IllegalStateException("discoverServices failed: $address")
        }
        if (!link.enableNotifications(address, BleProtocol.NOTIFY_CHAR_UUID, true, ConnectionOptions.DESCRIPTOR_TIMEOUT_MS)) {
            throw IllegalStateException("enableNotifications failed: " + address + " " + BleProtocol.NOTIFY_CHAR_UUID)
        }
        if (enableRenderNotify) {
            link.enableNotifications(address, BleProtocol.RENDER_NOTIFY_UUID, true, ConnectionOptions.DESCRIPTOR_TIMEOUT_MS)
        }
        // The connectGatt PHY preference only covers the connection's establishment, so every
        // connection comes up on 1M and has to ask for 2M (which the CFW enables). Asked last,
        // once the stack has the glasses' feature bits; the link keeps retrying on its own.
        link.requestLe2mPhy(address)
        monitor.withLock {
            if (address.equals(rightAddress, ignoreCase = true)) {
                rightConnected = true
            } else if (address.equals(leftAddress, ignoreCase = true)) {
                leftConnected = true
            }
        }
    }

    internal fun shouldAttemptRingConnect(): Boolean {
        if (!hasRingAddress()) {
            return false
        }
        val now = now()
        monitor.withLock {
            return running
                && sessionReady
                && !ringNotificationsReady
                && now >= ringReconnectAfterMs
        }
    }

    internal fun tryConnectRing(reason: String) {
        if (!hasRingAddress()) {
            return
        }
        try {
            // The ring is often out of range or bound to the glasses. Rather than block the
            // ring worker (and the health ACKs behind it) on a timed connect, keep a
            // low-duty background connection pending; its callback wakes the worker to
            // finish setup. The periodic recheck re-arms it if the attempt died without a
            // callback.
            if (!link.isConnected(ringAddress) && link.beginConnect(ringAddress, true)) {
                monitor.withLock {
                    ringReconnectAfterMs = now() + ConnectionOptions.RING_RECONNECT_DELAY_MS
                }
                return
            }
            connectRing()
        } catch (t: Throwable) {
            // Back off exponentially: each attempt's setup steps hold the
            // GATT pipeline the glasses share, and an unreachable ring (e.g.
            // held by the glasses) fails the same way every time.
            val retryDelayMs = monitor.withLock {
                val delay = minOf(ConnectionOptions.RING_RECONNECT_MAX_DELAY_MS,
                    ConnectionOptions.RING_RECONNECT_DELAY_MS.toLong() shl minOf(ringConnectFailures, 5))
                ringConnectFailures++
                ringConnected = false
                ringNotificationsReady = false
                ringReconnectAfterMs = now() + delay
                lastDirectRingError = "connect failed: " + safeMessage(t)
                delay
            }
            logLine("direct ring connect failed (" + reason + "): " + safeMessage(t)
                + "; retry in " + (retryDelayMs / 1000) + "s")
            // Start the next attempt from a fresh connection rather than retrying setup on
            // one that just failed it.
            link.disconnect(ringAddress)
        }
    }

    internal fun connectRing() {
        logLine("connecting direct ring $ringAddress")
        // autoConnect=true (see SessionLink.connect's 3-arg overload) -
        // matches what Even's own app does for this device specifically.
        // Direct connect (false, the default used for the glasses) was
        // measured dying ~5s into an otherwise-idle ring connection,
        // repeatedly, with nothing else competing for it.
        if (!link.connect(ringAddress, ConnectionOptions.RING_CONNECT_TIMEOUT_MS, true)) {
            throw IllegalStateException("connect failed: $ringAddress")
        }

        // Deliberately NOT requesting CONNECTION_PRIORITY_HIGH here (2026-09-11).
        // Even's own app never requests any priority for the ring at all - it
        // logs no requestConnectionPriority/onConnectionUpdated call anywhere -
        // and just runs on whatever Android's default (BALANCED) parameters are.
        // HIGH negotiated interval=12 (15ms) / timeout=500 (5000ms) here, and a
        // live test found the ring-only connection reliably dying at
        // 5.5-5.7s, matching that 5000ms supervision timeout almost exactly,
        // on every attempt, with nothing else competing for the ring. If the
        // ring's firmware occasionally needs more than 5s of headroom after a
        // burst of writes, HIGH priority's short timeout would kill the link
        // while Even's default (longer) one wouldn't - untested but the timing
        // match is exact, not approximate. Leaving default priority for the
        // ring only; the glasses' own HIGH-priority request is untouched.
        link.requestMtu(ringAddress, ConnectionOptions.RING_DESIRED_MTU, ConnectionOptions.CONNECT_TIMEOUT_MS)

        if (!link.discoverServices(ringAddress, ConnectionOptions.SERVICES_TIMEOUT_MS)) {
            throw IllegalStateException("discoverServices failed: $ringAddress")
        }

        // Even's app subscribes only to the health-data notify CCCD (ATT
        // handle 24) and never touches the phone-notify one (handle 19). That
        // difference was briefly suspected on 2026-09-11 of causing the ring's
        // total silence and this call was dropped to match - it changed
        // nothing, and the real cause turned out to be the malformed 00:08
        // frame (see sendRingHandshake). Restored, because the phone-notify
        // channel is plausibly what carries ring-as-remote gesture events,
        // which are a daily-driver feature; matching Even byte-for-byte here
        // buys nothing and risks breaking them.
        //
        // Per openCFW's R1 decompilation, the "phone-notify" characteristic
        // (bae80011) is really the legacy channel the glasses use. Enabling its
        // CCCD appears to be what assigns a link the ring's glasses role (BAE8
        // service events 6/7), and the ring sends gestures (00 09 61 00 ...)
        // only to that role. The direct ring
        // role setting decides which CCCDs we enable; see setDirectRingRole.
        val configuredRole: String
        val role = monitor.withLock {
            configuredRole = directRingRole
            effectiveRingRoleLocked()
        }
        val legacyNotify = role == DIRECT_RING_ROLE_GLASSES
            && enableRingNotification(BleProtocol.R1_LEGACY_NOTIFY_CHAR_UUID)
        val dataNotify = enableRingNotification(BleProtocol.R1_NOTIFY_CHAR_UUID)
        if (!legacyNotify && !dataNotify) {
            throw IllegalStateException("no R1 notify characteristic subscribed")
        }

        monitor.withLock {
            ringConnected = true
            ringNotificationsReady = true
            ringReconnectAfterMs = 0
            // The ring's sequence counter restarts with the connection.
            ringSeq = 0
            ringNonce = 0
            ringReassembler.reset()
            ringOutbound.clear()
            ringWriteBlockedUntilMs = 0L
            ringWriteFailures = 0
            ringConnectFailures = 0
            // The ring forgets touch-source state with the link, so every
            // glasses-role connection repeats the setup (runRingGlassesSetup).
            ringGlassesSetupPending = role == DIRECT_RING_ROLE_GLASSES
            directGlassesAuth = ""
            directGlassesAuthAtMs = 0L
            directGlassesAuthRetried = false
        }
        logLine("direct ring ready role=$role legacyNotify=$legacyNotify dataNotify=$dataNotify"
            + (if (role != configuredRole) " (health window; configured role $configuredRole)" else ""))

        // The glasses role means no pairAuth (it would ask for the phone role
        // on the same link) and therefore no health sync. Direct mode gets its
        // health through a temporary phone-role connection instead (see
        // beginRingHealthWindowLocked), which takes this branch.
        if (dataNotify && host.supportsRingHealth() && role == DIRECT_RING_ROLE_PHONE) {
            onRingDataChannelReady()
        }
    }

    internal fun enableRingNotification(characteristicUuid: String): Boolean {
        try {
            return link.enableNotifications(
                ringAddress,
                characteristicUuid,
                true,
                ConnectionOptions.DESCRIPTOR_TIMEOUT_MS
            )
        } catch (t: Throwable) {
            logDebug("direct ring notify subscribe skipped: " + characteristicUuid + " " + safeMessage(t))
            return false
        }
    }

    /**
     * Complete the sid-0x80 security-auth exchange on both freshly opened arm
     * connections. Firmware 2.2.9 answers no queries until it completes over an
     * encrypted link and closes unauthenticated links after ~30 s (see
     * ../notes/ble-connections-2.2.9.md); on an unbonded phone the exchange is
     * also what triggers SMP pairing. Deliberately soft: on timeout we log and
     * continue rather than fail the connect — the custom firmware's response
     * behavior is not yet hardware-verified, and on stock firmware an
     * unanswered auth just means the prelude fails exactly as it did before.
     * A pairing prompt accepted after our window still bonds at the OS level,
     * so the next reconnect attempt authenticates promptly.
     */
    internal fun authenticateArms() {
        val right = messageBuilder.securityAuth(false)
        val left = messageBuilder.securityAuth(true)
        val now = now()
        for (message in arrayOf(right, left)) {
            message.onAck = MessageCallback {
            }
            message.onTimeout = MessageCallback {
            }
            message.sentAtMs = now
            writeMessage(message)
        }
        val deadline = now() + ConnectionOptions.SECURITY_AUTH_SOFT_TIMEOUT_MS
        while (running && !userDisconnectRequested && !inFlightMessages.isEmpty()) {
            val done = monitor.withLock {
                !running || userDisconnectRequested || inFlightMessages.isEmpty()
            }
            if (done) {
                break
            }
            val remaining = deadline - now()
            if (remaining <= 0) {
                break
            }
            interruptibleSleep.sleep(minOf(remaining, 100L))
        }
        monitor.withLock {
            if (!inFlightMessages.isEmpty()) {
                clearInFlightMessagesLocked("security auth timeout")
                ConnectionCounters.increment("g2.auth-unacknowledged")
                logLine("security auth not acknowledged; continuing (2.2.9 stock requires it; older/custom firmware may not answer)")
                return
            }
        }
        val rightOk = BleProtocol.isAuthenticationSuccess(right.ackPayload, right.magic)
        val leftOk = BleProtocol.isAuthenticationSuccess(left.ackPayload, left.magic)
        logLine("security auth R=" + (if (rightOk) "ok" else "unconfirmed") + " L=" + (if (leftOk) "ok" else "unconfirmed"))
    }

    internal fun sendPrelude() {
        sendPrelude(false)
    }

    internal fun sendPrelude(preserveWakeLeaseControls: Boolean) {
        monitor.withLock {
            if (preserveWakeLeaseControls) {
                clearAllMessagesPreservingWakeLeaseLocked("prelude")
            } else {
                clearAllMessagesLocked("prelude")
            }
        }
        val now = now()
        val prelude = messageBuilder.prelude()
        prelude.onAck = MessageCallback {
        }
        prelude.onTimeout = MessageCallback {
            handleTransportFailure("prelude ack timeout")
        }
        prelude.sentAtMs = now
        writeMessage(prelude)

        // The ACK signals the monitor (resolveAckLocked): waiting on it rather than polling
        // saves up to a poll interval on every wake, which starts with this prelude.
        val deadline = now() + ConnectionOptions.PRELUDE_TIMEOUT_MS
        monitor.withLock {
            while (running && !userDisconnectRequested && !inFlightMessages.isEmpty()) {
                val remaining = deadline - now()
                if (remaining <= 0) {
                    break
                }
                monitor.awaitMs(minOf(remaining, 100L))
            }
            if (!inFlightMessages.isEmpty()) {
                clearInFlightMessagesLocked("prelude timeout")
                throw IllegalStateException("prelude ack timeout")
            }
        }
    }

    // ---------------------------------------------------------------------
    // Small helpers shared by the extension files

    internal fun nextMapSessionId(): Int {
        val id = nextMapSessionIdValue
        val increment = if (connectionOptions.skipSessionIds) 2 else 1
        nextMapSessionIdValue = (nextMapSessionIdValue + increment) and 0xff
        return id
    }

    /** 0 for the left arm, 1 for the right (the cfwTransports order), -1 for anything else. */
    internal fun armIndex(address: String): Int = when {
        address.equals(leftAddress, ignoreCase = true) -> 0
        address.equals(rightAddress, ignoreCase = true) -> 1
        else -> -1
    }

    internal fun hasRingAddress(): Boolean {
        return ringAddress.trim().isNotEmpty()
    }

    internal fun isConfiguredRingAddress(address: String?): Boolean {
        return hasRingAddress() && address != null && address.equals(ringAddress, ignoreCase = true)
    }

    internal fun isDirectRingNotification(address: String?, characteristicUuid: String?): Boolean {
        if (!isConfiguredRingAddress(address) || characteristicUuid == null) {
            return false
        }
        return BleProtocol.R1_LEGACY_NOTIFY_CHAR_UUID == characteristicUuid
            || BleProtocol.R1_NOTIFY_CHAR_UUID == characteristicUuid
    }

    internal fun desiredFingerprintSnapshot(): String {
        desiredTilesLock.locked {
            return desiredFingerprint
        }
    }
}

/** An arm's connection never came up within the connect window ([side] is "left" or "right"). */
internal class ArmUnreachableException(val side: String, address: String) :
    IllegalStateException("connect failed: $side arm $address")
