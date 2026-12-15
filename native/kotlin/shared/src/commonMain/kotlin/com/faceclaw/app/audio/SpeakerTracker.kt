package com.faceclaw.app

import kotlin.jvm.JvmStatic

/** Who a stretch of speech is attributed to. Keep the numbers in sync with app/native/speaker-timeline.ts. */
object SpeakerKind {
    const val SILENCE = 0
    const val WEARER = 1
    /** Someone else; [SpeakerLabel.id] says which voice (1, 2, ... in order of first hearing). */
    const val OTHER = 2
    /** Speech whose voice matches nobody yet. */
    const val UNKNOWN = 3
}

class SpeakerLabel(@JvmField val kind: Int, @JvmField val id: Int) {
    override fun equals(other: Any?): Boolean = other is SpeakerLabel && other.kind == kind && other.id == id

    override fun hashCode(): Int = kind * 31 + id

    override fun toString(): String = "SpeakerLabel($kind,$id)"

    companion object {
        @JvmField val SILENCE = SpeakerLabel(SpeakerKind.SILENCE, 0)
        @JvmField val WEARER = SpeakerLabel(SpeakerKind.WEARER, 0)
        @JvmField val UNKNOWN = SpeakerLabel(SpeakerKind.UNKNOWN, 0)

        @JvmStatic
        fun other(id: Int): SpeakerLabel = SpeakerLabel(SpeakerKind.OTHER, id)
    }
}

/**
 * Decides who is speaking from one voice-print per window of audio, in order. Pure logic: the
 * audio, the model and the clock live in [SpeakerTrackSession]. The numbers were tuned on AMI
 * meetings with prototype/tracker.py under docs/faceclaw/speaker (kept in step with it).
 *
 * A window is matched to the wearer's enrolled voice first, then to voices heard earlier in this
 * session; a voice nobody matches needs two agreeing windows in a row before it becomes a new
 * speaker, so one noisy window does not invent a person. The label a caller sees only changes
 * after [Config.confirm] raw labels in a row agree.
 */
class SpeakerTracker(private val wearer: FloatArray?, private val config: Config = Config()) {
    class Config(
        /** A window with less of its audio voiced than this is not labelled. */
        @JvmField val minVoiced: Double = 0.4,
        /** Similarity to the wearer's voice-print that counts as the wearer. */
        @JvmField val wearerThreshold: Float = 0.35f,
        /** Similarity to a heard voice's centroid that counts as the same voice. */
        @JvmField val otherThreshold: Float = 0.35f,
        /** The wearer must beat the best other voice by this much when both match. */
        @JvmField val margin: Float = 0f,
        /** Raw labels in a row needed to change the label. */
        @JvmField val confirm: Int = 2,
        /** A heard voice's centroid only learns from windows at least this similar to it. */
        @JvmField val updateThreshold: Float = 0.55f,
        @JvmField val maxVoices: Int = 8,
        /** Weight cap of a centroid, so an old voice can still follow a changing one. */
        @JvmField val centroidCap: Int = 24,
    )

    private class Voice(val id: Int, var centroid: FloatArray, var count: Int)

    private val voices = ArrayList<Voice>()
    private var nextId = 1
    private var pending: FloatArray? = null
    private val recent = ArrayList<SpeakerLabel?>()
    private var current: SpeakerLabel? = null

    /** How many different other voices have been told apart so far. */
    val voiceCount: Int
        get() = voices.size

    /** How well the last labelled window matched the voice it was given to (cosine, -1 to 1; 0 before any). */
    var lastScore = 0f
        private set

    /**
     * Feeds the next window. [voicedFraction] is the share of it that is speech; [embedding] is its
     * L2-normalized voice-print, or null when none was taken. Returns the label to show for the
     * window, [SpeakerLabel.SILENCE] when it holds no speech.
     */
    fun push(voicedFraction: Double, embedding: FloatArray?): SpeakerLabel {
        var raw: SpeakerLabel? = null
        if (voicedFraction >= config.minVoiced && embedding != null) {
            raw = classify(embedding)
        } else {
            pending = null
        }
        recent.add(raw)
        if (recent.size > config.confirm) recent.removeAt(0)
        return smooth(raw)
    }

    private fun similarity(a: FloatArray?, b: FloatArray): Float = if (a == null || a.size != b.size) -1f else VoicePrint.dot(a, b).toFloat()

    private fun classify(e: FloatArray): SpeakerLabel {
        val sw = similarity(wearer, e)
        var best: Voice? = null
        var sv = -1f
        for (voice in voices) {
            val s = similarity(voice.centroid, e)
            if (s > sv) {
                sv = s
                best = voice
            }
        }
        if (sw >= config.wearerThreshold && (best == null || sw >= sv + config.margin)) {
            pending = null
            lastScore = sw
            return SpeakerLabel.WEARER
        }
        if (best != null && sv >= config.otherThreshold) {
            pending = null
            lastScore = sv
            if (sv >= config.updateThreshold) learn(best, e)
            return SpeakerLabel.other(best.id)
        }
        if (sw >= config.wearerThreshold) {
            pending = null
            lastScore = sw
            return SpeakerLabel.WEARER
        }
        lastScore = maxOf(sw, sv)
        val before = pending
        if (before != null && similarity(before, e) >= config.otherThreshold && voices.size < config.maxVoices) {
            val centroid = FloatArray(e.size) { before[it] + e[it] }
            VoicePrint.l2Normalize(centroid)
            val voice = Voice(nextId++, centroid, 2)
            voices.add(voice)
            pending = null
            return SpeakerLabel.other(voice.id)
        }
        pending = e
        return SpeakerLabel.UNKNOWN
    }

    private fun learn(voice: Voice, e: FloatArray) {
        val weight = minOf(voice.count, config.centroidCap)
        val merged = FloatArray(e.size) { voice.centroid[it] * weight + e[it] }
        VoicePrint.l2Normalize(merged)
        voice.centroid = merged
        voice.count++
    }

    private fun smooth(raw: SpeakerLabel?): SpeakerLabel {
        if (raw == null) {
            // Two silent windows in a row end the turn.
            if (recent.size >= 2 && recent[recent.size - 2] == null) current = null
            return SpeakerLabel.SILENCE
        }
        val held = current
        if (held == null) {
            if (raw != SpeakerLabel.UNKNOWN) current = raw
        } else if (raw != held && recent.size >= config.confirm && recent.all { it == raw }) {
            current = raw
        }
        return current ?: SpeakerLabel.UNKNOWN
    }
}

/**
 * Gathers the wearer's voice-print from their speech: the mean of [needed] clean windows. Asked
 * for through "Enroll my voice"; every voiced window is taken to be the wearer's.
 */
class SpeakerEnrollment(private val needed: Int = DEFAULT_WINDOWS, private val minVoiced: Double = MIN_VOICED) {
    companion object {
        /** About seven seconds of speech: windows are 1.5 s taken every 0.5 s. */
        const val DEFAULT_WINDOWS = 12
        const val MIN_VOICED = 0.8
    }

    private var sum: FloatArray? = null
    var windows = 0
        private set

    val done: Boolean
        get() = windows >= needed

    /** Adds a window; returns whether it counted. */
    fun add(voicedFraction: Double, embedding: FloatArray?): Boolean {
        if (done || embedding == null || voicedFraction < minVoiced) return false
        val total = sum ?: FloatArray(embedding.size).also { sum = it }
        if (total.size != embedding.size) return false
        for (i in total.indices) total[i] += embedding[i]
        windows++
        return true
    }

    /** The voice-print once [done], else null. */
    fun profile(): FloatArray? {
        val total = sum
        if (!done || total == null) return null
        return VoicePrint.l2Normalize(total.copyOf())
    }
}
