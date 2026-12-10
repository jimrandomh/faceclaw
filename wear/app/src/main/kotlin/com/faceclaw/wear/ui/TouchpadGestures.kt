package com.faceclaw.wear.ui

import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.pointer.AwaitPointerEventScope
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.PointerInputChange
import androidx.compose.ui.input.pointer.PointerInputScope
import androidx.compose.ui.input.pointer.positionChanged
import kotlin.math.abs

/** What the remote's touch surface can report. */
class TouchpadCallbacks(
    /**
     * A finger landed (each first finger down, the second tap of a pair
     * included), before it is known what the touch will become.
     */
    val onPress: () -> Unit,
    val onTap: (position: Offset) -> Unit,
    val onDoubleTap: (position: Offset) -> Unit,
    /** A tap whose immediate second press was held: the G2 tap-then-hold gesture. */
    val onShortThenLongPress: () -> Unit,
    val onTwoFingerTap: () -> Unit,
    /** Two fingers travelled past touch slop; dx/dy are the primary finger's displacement. */
    val onTwoFingerSwipe: (dx: Float, dy: Float) -> Unit,
    val onLongPressStart: () -> Unit,
    val onLongPressEnd: () -> Unit,
    /** Finger travelled past touch slop; dx/dy are the total displacement. */
    val onSwipe: (start: Offset, dx: Float, dy: Float, durationMs: Long) -> Unit,
)

/**
 * A first tap the pad never saw: the touch that woke the display, which the
 * system consumes. Armed by the pad on a wake; the next press inside the
 * window is then the second tap of a pair (a double-tap, or tap-then-hold),
 * and if no press comes the pad decides what a lone wake-tap meant. Main
 * thread only.
 */
class PendingTap {
    private var armedAt = -1L
    private var windowMs = 0L

    fun arm(uptimeMillis: Long, windowMs: Long) {
        armedAt = uptimeMillis
        this.windowMs = windowMs
    }

    fun disarm() {
        armedAt = -1L
    }

    /** A press just landed: whether it pairs with the pending tap (which is spent either way). */
    fun claim(downUptimeMillis: Long): Boolean {
        val at = armedAt
        armedAt = -1L
        return at >= 0 && downUptimeMillis - at in 0..windowMs
    }

    /** The window closed: whether the tap was still pending (it is spent now). */
    fun expire(): Boolean {
        val pending = armedAt >= 0
        armedAt = -1L
        return pending
    }
}

/**
 * One detector for everything the pad does, so a gesture is reported exactly
 * once: tap, double-tap (a second tap inside the double-tap timeout), a hold
 * (reported at the long-press timeout and again on release), tap-then-hold (a
 * second tap held past the long-press timeout, with the same report on
 * release), a swipe, and a two-finger tap
 * or swipe; each finger-down is also reported as it lands (a press), before
 * any of those is known. Written as a single awaitEachGesture loop because the stock
 * detectors would each claim the same finger. A press that pairs with
 * [pendingTap] skips straight to the second-tap handling.
 */
suspend fun PointerInputScope.detectTouchpadGestures(callbacks: TouchpadCallbacks, pendingTap: PendingTap) {
    val longPressTimeout = viewConfiguration.longPressTimeoutMillis
    val doubleTapTimeout = viewConfiguration.doubleTapTimeoutMillis
    val slop = viewConfiguration.touchSlop

    awaitEachGesture {
        val down = awaitFirstDown()
        down.consume()
        callbacks.onPress()
        val downTime = down.uptimeMillis
        if (pendingTap.claim(downTime)) {
            secondTap(callbacks, longPressTimeout, down.position, down)
            return@awaitEachGesture
        }
        var maxPointers = 1
        var moved = false
        var longPressed = false
        var longPressEnded = false
        var displacement = Offset.Zero
        var releaseTime = downTime

        // The finally clause pairs every onLongPressStart with an
        // onLongPressEnd, whatever ends the gesture: a parent consuming the
        // events (the break below) or the pointerInput coroutine being
        // cancelled mid-hold. The phone treats a start without a release as a
        // hold still in progress, so dropping the release leaves a stuck
        // long-press (and eventually the shell escape menu).
        try {
            while (true) {
                val remaining = if (longPressed || moved || maxPointers > 1) {
                    HOLD_POLL_MS
                } else {
                    longPressTimeout - (System.currentTimeMillis() - wallClockAt(downTime))
                }
                val event = withTimeoutOrNull(remaining.coerceAtLeast(1L)) { awaitPointerEvent() }
                if (event == null) {
                    if (!longPressed && !moved && maxPointers == 1) {
                        longPressed = true
                        callbacks.onLongPressStart()
                    }
                    continue
                }
                // Something above us (the system, a parent) took the gesture:
                // Compose reports that as already-consumed changes. Drop it rather
                // than mistaking the cancellation for a tap.
                if (event.changes.any { it.isConsumed }) break
                val pressedCount = event.changes.count { it.pressed }
                if (pressedCount > maxPointers) maxPointers = pressedCount
                val primary = event.changes.firstOrNull { it.id == down.id } ?: event.changes.first()
                if (primary.positionChanged()) {
                    displacement = primary.position - down.position
                    if (!moved && !longPressed && displacement.getDistance() > slop) moved = true
                }
                for (change in event.changes) change.consume()
                if (pressedCount > 0) continue

                releaseTime = event.changes.maxOf { it.uptimeMillis }
                val duration = releaseTime - downTime
                when {
                    longPressed -> {
                        longPressEnded = true
                        callbacks.onLongPressEnd()
                    }
                    maxPointers >= 2 -> if (moved) callbacks.onTwoFingerSwipe(displacement.x, displacement.y) else callbacks.onTwoFingerTap()
                    moved -> callbacks.onSwipe(down.position, displacement.x, displacement.y, duration)
                    else -> {
                        // A plain tap; give a second tap a chance to make it a double.
                        val second = withTimeoutOrNull(doubleTapTimeout) { awaitFirstDown() }
                        if (second == null) {
                            callbacks.onTap(down.position)
                        } else {
                            callbacks.onPress()
                            secondTap(callbacks, longPressTimeout, down.position, second)
                        }
                    }
                }
                break
            }
        } finally {
            if (longPressed && !longPressEnded) callbacks.onLongPressEnd()
        }
    }
}

/**
 * The second press of a pair. Released within the long-press timeout it's a
 * double-tap; held past it, the G2 tap-then-hold gesture (reported once at
 * the timeout, movement tolerated), whose end is reported as a hold's is
 * (onLongPressEnd), as the glasses do: what the gesture began on the phone
 * may last until then. The finally clause pairs the two whatever ends the
 * gesture, as for a plain hold.
 */
private suspend fun AwaitPointerEventScope.secondTap(
    callbacks: TouchpadCallbacks,
    longPressTimeout: Long,
    first: Offset,
    second: PointerInputChange,
) {
    second.consume()
    var held = false
    try {
        while (true) {
            val remaining = if (held) {
                HOLD_POLL_MS
            } else {
                longPressTimeout - (System.currentTimeMillis() - wallClockAt(second.uptimeMillis))
            }
            val event = withTimeoutOrNull(remaining.coerceAtLeast(1L)) { awaitPointerEvent() }
            if (event == null) {
                if (!held) {
                    held = true
                    callbacks.onShortThenLongPress()
                }
                continue
            }
            if (event.changes.any { it.isConsumed }) break
            for (change in event.changes) change.consume()
            if (event.changes.none { it.pressed }) {
                if (!held) callbacks.onDoubleTap(first)
                break
            }
        }
    } finally {
        if (held) callbacks.onLongPressEnd()
    }
}

/**
 * Observe the button tray before its child buttons consume a pointer. A
 * downward drag claims the gesture and dismisses the tray; a tap remains
 * untouched so the button below receives its normal click.
 */
suspend fun PointerInputScope.detectTrayDismiss(onDismiss: () -> Unit) {
    val slop = viewConfiguration.touchSlop
    awaitEachGesture {
        val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
        var dismissed = false
        while (true) {
            val event = awaitPointerEvent(PointerEventPass.Initial)
            val primary = event.changes.firstOrNull { it.id == down.id } ?: event.changes.first()
            val displacement = primary.position - down.position
            if (!dismissed && displacement.y > slop && displacement.y >= abs(displacement.x)) {
                dismissed = true
                onDismiss()
            }
            if (dismissed) event.changes.forEach { it.consume() }
            if (event.changes.none { it.pressed }) break
        }
    }
}

/** Poll interval while a hold or drag is in progress (no timeout semantics needed). */
private const val HOLD_POLL_MS = 60_000L

/**
 * Pointer timestamps are SystemClock.uptimeMillis; map one to wall-clock so the
 * remaining long-press time can be computed without a second clock.
 */
private fun wallClockAt(uptimeMillis: Long): Long =
    System.currentTimeMillis() - (android.os.SystemClock.uptimeMillis() - uptimeMillis)
