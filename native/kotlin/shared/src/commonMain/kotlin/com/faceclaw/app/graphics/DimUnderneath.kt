package com.faceclaw.app

/**
 * Dims everything drawn before it: the window under a floating menu, whose depth image follows this
 * in the frame's drawings. It draws nothing itself; the scene emits the dimming (see
 * [RetainedDrawing.dimUnderneath]), which costs no pixels: the screen under the menu stays as the
 * window painted it. [factor] is the light kept, in 256ths.
 */
class DimUnderneath(val factor: Int) : RetainedDrawing {
    init { require(factor in 0..RetainedDrawing.DIM_NONE) }
    override val resources: List<CachedResource> = emptyList()
    override val fingerprint: String get() = "dim:$factor"
    override val dimUnderneath: Int get() = factor
    /** The dimming covers the whole target, wherever the surface it came with sits. */
    override fun translated(dx: Int, dy: Int): RetainedDrawing = this
    override fun calls(ids: IntArray, nowMs: Long): List<ByteArray> = emptyList()

    companion object {
        /** Mirrors presentation-wire.ts: the factor, after the [DrawRecordKind.DIM_UNDERNEATH] tag the caller consumed. */
        private const val BODY_BYTES = 2

        fun read(reader: ByteReader): DimUnderneath {
            require(reader.remaining() >= BODY_BYTES)
            return DimUnderneath(reader.getShort().toInt() and 65535)
        }
    }
}
