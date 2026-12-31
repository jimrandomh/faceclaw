package com.faceclaw.app

import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertSame
import kotlin.test.assertNotSame

/** The session sends nothing for a composite whose fingerprint it has already sent. */
class UnchangedRepaintTest {
    private val pixels = ByteArray(6) { 200.toByte() }
    private val glyph = byteArrayOf(0, 1, 0, 65, 0, 0, 0, 1, 0, 0, 0, 90)

    private fun compositor() = SurfaceCompositor().apply {
        configureScreen(3, 2)
        configureSurface("app", 0, 0, 3, 2, 0, 0)
    }

    private fun SurfaceCompositor.submit(name: String, gray: ByteArray = pixels, draws: ByteArray = glyph) =
        applyAndComposite("app", ArrayByteReader(gray), 0, 0, 3, 2, name, ArrayByteReader(draws))

    @Test
    fun theSamePictureUnderANewNameIsTheSameFrame() {
        val c = compositor()
        val first = c.submit("1")
        val again = c.submit("2")
        assertEquals(first.fingerprint, again.fingerprint)
        assertContentEquals(first.screenGray, again.screenGray)
        val moved = c.submit("3", draws = glyph.copyOf().also { it[7] = 2 })
        assertNotEquals(first.fingerprint, moved.fingerprint)
        assertEquals(2, moved.draws!!.single().x)
        val changed = c.submit("4", gray = ByteArray(6) { 50 })
        assertNotEquals(moved.fingerprint, changed.fingerprint)
        assertContentEquals(ByteArray(6) { 50 }, changed.screenGray)
    }

    @Test
    fun aResizedSurfaceTakesTheSamePictureAgain() {
        val c = compositor()
        c.submit("1")
        c.configureSurface("app", 0, 0, 2, 2, 0, 0)
        c.configureSurface("app", 0, 0, 3, 2, 0, 0)
        assertContentEquals(ByteArray(6), c.composite().screenGray)
        assertContentEquals(pixels, c.submit("1").screenGray)
    }

    @Test
    fun theSameShellSceneIsNotDecodedAgain() {
        val c = compositor()
        val atDepth = { depth: Byte -> ArrayByteReader(byteArrayOf(0, 0, depth, 0)) }
        c.setShellScene(atDepth(0))
        val scene = c.composite().shellScene
        c.setShellScene(atDepth(0))
        assertSame(scene, c.composite().shellScene)
        c.setShellScene(atDepth(4))
        assertNotSame(scene, c.composite().shellScene)
    }
}
