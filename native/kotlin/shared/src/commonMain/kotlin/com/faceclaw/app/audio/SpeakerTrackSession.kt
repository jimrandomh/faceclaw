package com.faceclaw.app

import kotlin.concurrent.Volatile
import kotlin.math.max
import kotlin.math.sqrt

/** Platform services for [SpeakerTrackSession]. */
interface SpeakerTrackHost {
    val dispatcher: CallbackDispatcher

    /** The speaker model at [modelPath], or null when it is absent or will not load. May be shared across sessions. */
    fun speakerEmbedder(modelPath: String): SpeakerEmbedder?
}

/**
 * Says which 50 ms frames of 16 kHz audio are speech: the adaptive noise floor of [CaptionSegmenter],
 * but looser, with a longer hangover. In a conversation the caption gate heard only 42-50% of the
 * annotated speech of AMI meetings, this one 73-86% at 95-96% precision (docs/faceclaw/speaker,
 * gatecmp.py); it is tuned to find who talks, not where a sentence ends.
 */
class FrameGate {
    companion object {
        const val FRAME_SAMPLES = 800
        const val HANGOVER_FRAMES = 6
        const val ONSET_FACTOR = 2.0
        const val RELEASE_FACTOR = 1.4
        const val MIN_RMS = 150.0
    }

    private var floor = 0.0
    private var on = false
    private var hang = 0

    fun reset() {
        floor = 0.0
        on = false
        hang = 0
    }

    /** Whether the [FRAME_SAMPLES] samples of [pcm] from [offset] are speech. */
    fun voiced(pcm: ShortArray, offset: Int): Boolean {
        var sum = 0.0
        for (i in offset until offset + FRAME_SAMPLES) {
            val s = pcm[i].toDouble()
            sum += s * s
        }
        val rms = sqrt(sum / FRAME_SAMPLES)
        if (!on) {
            floor = if (floor == 0.0) rms else floor * (1 - CaptionSegmenter.NOISE_EMA_ALPHA) + rms * CaptionSegmenter.NOISE_EMA_ALPHA
            if (rms >= max(floor, MIN_RMS) * ONSET_FACTOR) {
                on = true
                hang = HANGOVER_FRAMES
            }
        } else if (rms >= max(floor, MIN_RMS) * RELEASE_FACTOR) {
            hang = HANGOVER_FRAMES
        } else if (--hang <= 0) {
            on = false
        }
        return on
    }
}

/**
 * Tells who is speaking in a stream of audio, on its own thread so the capture is never held up:
 * every half second it takes a voice-print of the last 1.5 s of speech and hands it to a
 * [SpeakerTracker], reporting what it decides through [FaceclawSpeakerListener]. Audio is pushed in
 * by whichever capture is running ([acceptPcm]); the speaker model is the host's.
 *
 * With [setEnrolling] the speech is collected into a voice-print for the wearer instead of labelled.
 */
class SpeakerTrackSession(
    private val host: SpeakerTrackHost,
    private val platform: ProtocolPlatform = protocolPlatform(),
    private val threadName: String = "FaceclawSpeakerTrack",
    private val logError: (String, Throwable) -> Unit = { message, error -> PlatformLog.e(TAG, message, error) },
) {
    companion object {
        const val TAG = "FaceclawSpeaker"
        const val SAMPLE_RATE = 16000
        const val WINDOW_SAMPLES = SAMPLE_RATE * 3 / 2
        const val HOP_SAMPLES = SAMPLE_RATE / 2
        const val WINDOW_FRAMES = WINDOW_SAMPLES / FrameGate.FRAME_SAMPLES
        const val HOP_FRAMES = HOP_SAMPLES / FrameGate.FRAME_SAMPLES
        /** About 20 s of 50 ms chunks: past that the oldest audio is dropped rather than letting the worker fall further behind. */
        const val MAX_QUEUE_CHUNKS = 400
        const val MODEL_MISSING = "Speaker voice model missing"
    }

    private class Chunk(val pcm: ShortArray, val angleDegrees: Int, val ssr: Int)

    private val lock = platform.createLock()
    private val queue = DroppingPacketQueue<Chunk>(MAX_QUEUE_CHUNKS, platform)
    @Volatile
    private var listener: FaceclawSpeakerListener? = null
    @Volatile
    private var modelPath: String? = null
    @Volatile
    private var wearer: FloatArray? = null
    @Volatile
    private var enrolling = false
    @Volatile
    private var started = false
    private var workerFinished: Latch? = null

    fun setListener(listener: FaceclawSpeakerListener?) {
        this.listener = listener
    }

    /** The speaker model file, and the wearer's enrolled voice-print (null when none). Set before [start]. */
    fun configure(modelPath: String?, wearer: FloatArray?) {
        this.modelPath = modelPath
        this.wearer = wearer
    }

    /** Collect the wearer's voice-print from the speech heard, instead of labelling it. Set before [start]. */
    fun setEnrolling(enrolling: Boolean) {
        this.enrolling = enrolling
    }

    fun start() {
        lock.withLock {
            if (started) return
            started = true
            queue.clear()
            val finished = Latch(1, platform)
            workerFinished = finished
            startThread(threadName, true) { runLoop(finished) }
        }
    }

    /** Stops, waiting up to 2 s for the worker. */
    fun stop() {
        var finished: Latch? = null
        lock.withLock {
            if (!started) return
            started = false
            finished = workerFinished
        }
        queue.wake()
        finished?.await(2000)
    }

    /** Whether [acceptPcm] is being listened to. */
    val running: Boolean
        get() = started

    /** Push [count] samples of 16 kHz mono PCM, with the glasses' direction readings (0 when there are none). Never blocks. */
    fun acceptPcm(pcm: ShortArray, count: Int, angleDegrees: Int, ssr: Int) {
        if (!started || count <= 0) return
        queue.put(Chunk(pcm.copyOf(count), angleDegrees, ssr))
    }

    private fun runLoop(finished: Latch) {
        try {
            val path = modelPath
            val embedder = if (path != null) try {
                emitStatus("Loading voice model...")
                host.speakerEmbedder(path)
            } catch (t: Throwable) {
                logError("speaker model failed to load", t)
                null
            } else null
            if (embedder == null) {
                emitStatus(MODEL_MISSING)
                return
            }
            emitStatus("Listening for voices...")
            process(embedder)
        } catch (t: Throwable) {
            logError("speaker tracking failed", t)
            emitStatus("Speaker tracking failed: ${t.message ?: t}")
        } finally {
            lock.withLock {
                if (workerFinished === finished) {
                    started = false
                    workerFinished = null
                }
            }
            finished.countDown()
        }
    }

    private fun process(embedder: SpeakerEmbedder) {
        val gate = FrameGate()
        val tracker = SpeakerTracker(wearer)
        val enrollment = if (enrolling) SpeakerEnrollment() else null
        val ring = ShortArray(WINDOW_SAMPLES)
        val voiced = BooleanArray(WINDOW_FRAMES)
        var frames = 0L
        val frame = ShortArray(FrameGate.FRAME_SAMPLES)
        var filled = 0
        var angle = 0
        var ssr = 0
        while (started) {
            val chunk = queue.take(250) { started } ?: continue
            angle = chunk.angleDegrees
            ssr = chunk.ssr
            var offset = 0
            while (offset < chunk.pcm.size) {
                val n = minOf(frame.size - filled, chunk.pcm.size - offset)
                chunk.pcm.copyInto(frame, filled, offset, offset + n)
                filled += n
                offset += n
                if (filled < frame.size) continue
                filled = 0
                val slot = (frames % WINDOW_FRAMES).toInt()
                frame.copyInto(ring, slot * FrameGate.FRAME_SAMPLES)
                voiced[slot] = gate.voiced(frame, 0)
                frames++
                if (frames >= WINDOW_FRAMES && frames % HOP_FRAMES == 0L) {
                    window(embedder, tracker, enrollment, ring, voiced, frames, angle, ssr)
                    if (enrollment != null && enrollment.done) return
                }
            }
        }
    }

    private fun window(
        embedder: SpeakerEmbedder,
        tracker: SpeakerTracker,
        enrollment: SpeakerEnrollment?,
        ring: ShortArray,
        voiced: BooleanArray,
        frames: Long,
        angle: Int,
        ssr: Int,
    ) {
        var count = 0
        for (v in voiced) if (v) count++
        val fraction = count.toDouble() / WINDOW_FRAMES
        var embedding: FloatArray? = null
        if (fraction >= 0.3) {
            // The ring holds the newest frame at (frames - 1) % WINDOW_FRAMES: lay the window out oldest first.
            val start = (frames % WINDOW_FRAMES).toInt() * FrameGate.FRAME_SAMPLES
            val ordered = ShortArray(WINDOW_SAMPLES)
            ring.copyInto(ordered, 0, start, WINDOW_SAMPLES)
            ring.copyInto(ordered, WINDOW_SAMPLES - start, 0, start)
            embedding = try {
                embedder.embed(AudioSegmentation.pcm16ToLittleEndian(ordered, 0, ordered.size), SAMPLE_RATE)
            } catch (t: Throwable) {
                logError("voice-print failed", t)
                null
            }
        }
        val endMs = frames * FrameGate.FRAME_SAMPLES * 1000 / SAMPLE_RATE
        if (enrollment != null) {
            enrollment.add(fraction, embedding)
            if (enrollment.done) emitEnrolled(enrollment.profile())
            return
        }
        val label = tracker.push(fraction, embedding)
        // The label belongs to the middle half second of its 1.5 s window, where its audio is.
        val slotEnd = endMs - HOP_SAMPLES * 1000L / SAMPLE_RATE
        emitSpeaker(label, slotEnd - HOP_SAMPLES * 1000L / SAMPLE_RATE, slotEnd, if (label.kind == SpeakerKind.SILENCE) 0f else tracker.lastScore, angle, ssr)
    }

    private fun emitSpeaker(label: SpeakerLabel, startMs: Long, endMs: Long, confidence: Float, angle: Int, ssr: Int) {
        val l = listener ?: return
        host.dispatcher.post { l.onSpeaker(label.kind, label.id, startMs, endMs, confidence, angle, ssr) }
    }

    private fun emitEnrolled(profile: FloatArray?) {
        val l = listener ?: return
        host.dispatcher.post { l.onEnrolled(profile) }
    }

    private fun emitStatus(status: String) {
        val l = listener ?: return
        host.dispatcher.post { l.onStatus(status) }
    }
}
