package com.faceclaw.app

interface FaceclawSpeakerListener {
    /**
     * Who spoke during [startMs, endMs) on the capture's sample clock (milliseconds of audio since
     * it began): [kind] is a [SpeakerKind], and [id] numbers the other voice for [SpeakerKind.OTHER].
     * [confidence] is the match's cosine similarity. [angleDegrees] and [ssr] are the glasses' own
     * direction and strength readings at the end of the window (0 when the source has none).
     * One call per half second of speech or silence; silence is reported too, so a timeline has no gaps.
     */
    fun onSpeaker(kind: Int, id: Int, startMs: Long, endMs: Long, confidence: Float, angleDegrees: Int, ssr: Int): Unit

    /** Enrolment collected enough speech: the wearer's L2-normalized voice-print. */
    fun onEnrolled(embedding: FloatArray?): Unit

    /** Progress or trouble worth showing ("Loading voice model...", "Voice model missing"). */
    fun onStatus(status: String?): Unit
}
