package com.faceclaw.app

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class SpeakerTrackSessionTest {
    private val sampleRate = 16000

    private class Event(val kind: Int, val id: Int, val startMs: Long, val endMs: Long, val angle: Int, val ssr: Int)

    /** [expected] events (or statuses, once enough have come) open [done]. Callbacks run on the worker, so read after it stopped. */
    private class Recorder(expected: Int = 1) : FaceclawSpeakerListener {
        val done = Latch(expected, testPlatform())
        val events = mutableListOf<Event>()
        val statuses = mutableListOf<String>()
        var enrolled: FloatArray? = null
        val enrolledLatch = Latch(1, testPlatform())
        override fun onSpeaker(kind: Int, id: Int, startMs: Long, endMs: Long, confidence: Float, angleDegrees: Int, ssr: Int) {
            events.add(Event(kind, id, startMs, endMs, angleDegrees, ssr))
            done.countDown()
        }
        override fun onEnrolled(embedding: FloatArray?) {
            enrolled = embedding
            enrolledLatch.countDown()
        }
        override fun onStatus(status: String?) { statuses.add(status ?: "") }
        fun snapshot(): List<Event> = events.toList()
    }

    /** A voice per loudness: the fake model reads who is talking from the clip's level. */
    private val embedder = object : SpeakerEmbedder {
        override fun embed(pcm16le: ByteArray, sampleRate: Int): FloatArray? {
            val level = (pcm16le[pcm16le.size / 2 + 1].toInt() shl 8) or (pcm16le[pcm16le.size / 2].toInt() and 0xff)
            val angle = when {
                level > 5000 -> 3.0
                level > 2000 -> 1.5
                else -> 0.0
            }
            return floatArrayOf(kotlin.math.cos(angle).toFloat(), kotlin.math.sin(angle).toFloat(), 0f, 0f)
        }
        override fun release() {}
    }

    private fun host(model: SpeakerEmbedder? = embedder) = object : SpeakerTrackHost {
        override val dispatcher = CallbackDispatcher { it() }
        override fun speakerEmbedder(modelPath: String): SpeakerEmbedder? = model
    }

    private fun chunk(amplitude: Int, ms: Int = 50): ShortArray =
        ShortArray(sampleRate * ms / 1000) { if (it % 2 == 0) amplitude.toShort() else (-amplitude).toShort() }

    private fun feed(session: SpeakerTrackSession, amplitude: Int, seconds: Int, angle: Int = 0, ssr: Int = 0) =
        repeat(seconds * 20) { session.acceptPcm(chunk(amplitude), 800, angle, ssr) }

    @Test
    fun speechIsLabelledEveryHalfSecondOnTheAudioClock() {
        val rec = Recorder(expected = 14)
        val session = SpeakerTrackSession(host(), testPlatform(), "speaker-test") { m, e -> error("$m: $e") }
        session.setListener(rec)
        session.configure("model", floatArrayOf(1f, 0f, 0f, 0f))
        session.start()
        feed(session, 100, 2) // idle noise: seeds the floor
        feed(session, 1500, 4, angle = -20, ssr = 7) // the wearer's voice (cos 0 = 1 to the enrolled print)
        feed(session, 6000, 4) // someone else
        assertTrue(rec.done.await(5000))
        session.stop()
        val events = rec.snapshot()
        assertTrue(events.size >= 14, "got ${events.size} events")
        // Events tile the clock in half seconds, each centred on the window's middle.
        for (i in 1 until events.size) assertEquals(events[i - 1].endMs, events[i].startMs)
        assertTrue(events.all { it.endMs - it.startMs == 500L })
        assertTrue(events.any { it.kind == SpeakerKind.WEARER && it.angle == -20 && it.ssr == 7 })
        assertTrue(events.last().kind == SpeakerKind.OTHER && events.last().id == 1)
        assertTrue(events.first().kind == SpeakerKind.SILENCE)
        assertEquals("Listening for voices...", rec.statuses.last())
    }

    @Test
    fun aMissingModelIsReportedAndNothingIsLabelled() {
        val rec = Recorder()
        val session = SpeakerTrackSession(host(null), testPlatform(), "speaker-test-missing") { m, e -> error("$m: $e") }
        session.setListener(rec)
        session.configure("nope", null)
        session.start()
        feed(session, 3000, 3)
        session.stop()
        assertEquals(SpeakerTrackSession.MODEL_MISSING, rec.statuses.last())
        assertTrue(rec.snapshot().isEmpty())
        assertTrue(!session.running)
    }

    @Test
    fun enrollingReturnsTheMeanVoicePrintOfCleanSpeech() {
        val rec = Recorder()
        val session = SpeakerTrackSession(host(), testPlatform(), "speaker-test-enrol") { m, e -> error("$m: $e") }
        session.setListener(rec)
        session.configure("model", null)
        session.setEnrolling(true)
        session.start()
        feed(session, 100, 2)
        feed(session, 3000, 12)
        assertTrue(rec.enrolledLatch.await(5000))
        session.stop()
        val profile = rec.enrolled!!
        assertTrue(VoicePrint.dot(profile, floatArrayOf(kotlin.math.cos(1.5).toFloat(), kotlin.math.sin(1.5).toFloat(), 0f, 0f)) > 0.99)
        assertTrue(rec.snapshot().isEmpty()) // enrolling labels nothing
    }

    @Test
    fun theFrameGateFollowsSpeechWithAHangover() {
        val gate = FrameGate()
        val quiet = chunk(100)
        val loud = chunk(3000)
        repeat(5) { assertTrue(!gate.voiced(quiet, 0)) }
        assertTrue(gate.voiced(loud, 0))
        // Six quiet frames of hangover (the loud frame was the first), then it lets go.
        repeat(FrameGate.HANGOVER_FRAMES - 1) { assertTrue(gate.voiced(quiet, 0)) }
        assertTrue(!gate.voiced(quiet, 0))
    }
}
