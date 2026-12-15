package com.faceclaw.app

import kotlin.math.sqrt
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class SpeakerTrackerTest {
    /** A unit vector at [angle] radians in the first two dimensions, so two voices' similarity is cos of their gap. */
    private fun voice(angle: Double, dim: Int = 4): FloatArray {
        val v = FloatArray(dim)
        v[0] = kotlin.math.cos(angle).toFloat()
        v[1] = kotlin.math.sin(angle).toFloat()
        return v
    }

    private val me = voice(0.0)
    private val ann = voice(1.5) // cos 1.5 = 0.07 from me
    private val bob = voice(3.0)

    private fun TrackerRun.speak(who: FloatArray, windows: Int, voiced: Double = 1.0): List<SpeakerLabel> =
        List(windows) { tracker.push(voiced, who) }

    private class TrackerRun(val tracker: SpeakerTracker)

    private fun run(wearer: FloatArray? = me) = TrackerRun(SpeakerTracker(wearer))

    @Test
    fun wearerIsRecognisedAndOthersGetStableNumbers() {
        val r = run()
        assertEquals(SpeakerLabel.WEARER, r.speak(me, 3).last())
        val first = r.speak(ann, 3)
        assertEquals(SpeakerLabel.other(1), first.last())
        assertEquals(SpeakerLabel.other(2), r.speak(bob, 3).last())
        assertEquals(SpeakerLabel.other(1), r.speak(ann, 3).last())
        assertEquals(SpeakerLabel.WEARER, r.speak(me, 3).last())
        assertEquals(2, r.tracker.voiceCount)
    }

    @Test
    fun aNewVoiceNeedsTwoAgreeingWindowsAndSingleGlitchesAreIgnored() {
        val r = run()
        r.speak(me, 3)
        // One odd window in the middle of the wearer's speech does not change the label or invent a person.
        assertEquals(SpeakerLabel.WEARER, r.tracker.push(1.0, ann))
        assertEquals(0, r.tracker.voiceCount)
        assertEquals(SpeakerLabel.WEARER, r.tracker.push(1.0, me))
        // Two agreeing ones make a voice, and a third (two raw labels in a row) changes the label.
        r.tracker.push(1.0, ann)
        assertEquals(SpeakerLabel.WEARER, r.tracker.push(1.0, ann))
        assertEquals(1, r.tracker.voiceCount)
        assertEquals(SpeakerLabel.other(1), r.tracker.push(1.0, ann))
    }

    @Test
    fun aChangeNeedsTwoRawLabelsInARow() {
        val r = run()
        r.speak(me, 3)
        r.speak(ann, 1) // pending: unknown voice
        assertEquals(SpeakerLabel.WEARER, r.tracker.push(1.0, me))
        assertEquals(SpeakerLabel.WEARER, r.tracker.push(1.0, me))
    }

    @Test
    fun silenceEndsTheTurnAndUnvoicedWindowsAreNotLabelled() {
        val r = run()
        r.speak(me, 3)
        assertEquals(SpeakerLabel.SILENCE, r.tracker.push(0.1, me))
        assertEquals(SpeakerLabel.SILENCE, r.tracker.push(0.0, null))
        // The next voice is adopted at once, not held back by the old turn.
        assertEquals(SpeakerLabel.other(1), r.speak(ann, 2).last())
    }

    @Test
    fun withoutAnEnrolledVoiceNobodyIsTheWearer() {
        val r = run(wearer = null)
        assertEquals(SpeakerLabel.other(1), r.speak(me, 3).last())
    }

    @Test
    fun aVoiceNearBothTheWearerAndAnotherGoesToTheClearerMatch() {
        val r = run()
        r.speak(ann, 3)
        val between = voice(0.4) // 0.92 to me
        assertEquals(SpeakerLabel.WEARER, r.speak(between, 3).last())
    }

    @Test
    fun theNumberOfVoicesIsCapped() {
        val r = SpeakerTracker(null, SpeakerTracker.Config(maxVoices = 2))
        for (i in 0 until 4) repeat(3) { r.push(1.0, voice(i * 1.6)) }
        assertEquals(2, r.voiceCount)
    }

    @Test
    fun enrollmentAveragesCleanWindowsOnly() {
        val e = SpeakerEnrollment(needed = 3)
        assertTrue(!e.add(0.5, me)) // too little speech
        assertTrue(!e.add(1.0, null))
        assertNull(e.profile())
        repeat(3) { assertTrue(e.add(1.0, voice(0.1 * it))) }
        assertTrue(e.done)
        assertTrue(!e.add(1.0, me))
        val profile = assertNotNull(e.profile())
        var norm = 0.0
        for (x in profile) norm += x.toDouble() * x
        assertEquals(1.0, sqrt(norm), 1e-5)
        assertTrue(VoicePrint.dot(profile, voice(0.1)) > 0.99)
    }
}
