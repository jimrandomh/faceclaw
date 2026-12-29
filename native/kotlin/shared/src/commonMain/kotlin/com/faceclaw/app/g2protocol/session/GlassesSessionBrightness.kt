package com.faceclaw.app

/** These functions run under the session monitor. Config survives reconnection;
 * queued state and sensor freshness do not. Private commands are ordered with
 * frames, so wake starts on the intended PRESENT, never on an older black frame. */
internal fun GlassesSessionCore.enqueueBrightnessLocked(frameVisible: Boolean? = null) {
    if (isIo) {
        ioNoteFrameVisibleLocked(frameVisible)
        // Older iO firmware has no message 30; ioMaintain drives the launcher's (and the screen) instead.
        if (!ioFirmwareOwnsBrightness) return
    }
    if (!customFirmwareDetected || !sessionReady || !fixedLayoutCreated || shutdownRequested) return
    val visible = frameVisible ?: brightnessSentVisible ?: return
    val target = silentModeSettleLevelLocked(brightnessPolicy.target)
    if (brightnessSentLevel == target && brightnessSentVisible == visible) return
    if (frameVisible == null && hasPendingImageLocked()) return
    if (frameVisible == null && hasPendingOrInflightKindLocked("brightness-output")) return
    val duration = if (brightnessSentVisible != visible) brightnessPolicy.fadeMs
        else if (brightnessPolicy.automatic) 1200 else 120
    val payload = brightnessPayload(target, visible, duration)
    val label = "brightness target=$target visible=$visible fade=$duration"
    val retry = MessageCallback {
        brightnessSentLevel = -1
        brightnessSentVisible = null
        // Retry with a PRESENT even if the scene did not change during recovery.
        lastEnqueuedFingerprint = ""
    }
    if (isG1) {
        g1EnqueueBrightnessLocked(payload, label, brightnessSentVisible != visible, retry)
    } else {
        val message = messageBuilder.customMessage("brightness-output", payload, label, -1, connectionOptions.sendImagesToLeft)
        message.onTimeout = retry
        pendingMessages.addLast(message)
    }
    brightnessSentLevel = target
    brightnessSentVisible = visible
    if (isIo) io.lastBrightnessAtMs = now()
}

/**
 * On leaving silent mode the stock firmware sets the panel to its own brightness, some time after
 * our page is back, and doesn't report it. The patches (brightness_service in g2flash
 * patches/brightness.c) write the panel only when the level they last wrote changes, so sending
 * the same level again does nothing. Step to the next level and back a few times instead: each
 * step is a write, and one level is too small a difference to see.
 */
private fun GlassesSessionCore.silentModeSettleLevelLocked(target: Int): Int {
    if (!isG2 || silentModeEndedAtMs == 0L) return target
    val step = (now() - silentModeEndedAtMs) / SILENT_MODE_SETTLE_STEP_MS
    if (step >= SILENT_MODE_SETTLE_STEPS || step % 2 == 0L) return target
    return if (target > G2_SLEEP_LEVEL) target - 1 else target + 1
}

internal fun GlassesSessionCore.maintainBrightnessLocked(now: Long) {
    if (!customFirmwareDetected || !sessionReady || !fixedLayoutCreated || shutdownRequested) return
    val interval = alsPassiveIntervalLocked()
    // The G2's stock can close the sensor, so it hears this again; the iO's polling lasts as long as the page.
    val alsDue = if (isIo) interval != io.alsIntervalSent else now - brightnessAlsStartedAt >= 2000
    if (alsDue && !hasPendingOrInflightKindLocked("als-control")) {
        enqueueAmbientLightControlLocked(alsPassivePayload(interval), "brightness passive ALS", false)
        brightnessAlsStartedAt = now
        if (isIo) io.alsIntervalSent = interval
    }
    enqueueBrightnessLocked()
}

/**
 * Passive polling owns stock ALS even in manual mode. Slower manual polling
 * keeps stock from writing the panel without needlessly streaming samples.
 */
internal fun GlassesSessionCore.alsPassiveIntervalLocked(): Int =
    if (brightnessDemoPolling) 250 else if (brightnessPolicy.automatic) 500 else 5000

/** `[16][1 passive][flags 1][interval u16][min-delta u16][heartbeat u16 = 1000]`. */
internal fun alsPassivePayload(interval: Int): ByteArray = byteArrayOf(CFW_MSG_AMBIENT_LIGHT.toByte(), 1, 1,
    interval.toByte(), (interval shr 8).toByte(), 0, 0, 0xe8.toByte(), 3)

/** `[30][version 1][level][visible][fade u16]`. */
internal fun brightnessPayload(target: Int, visible: Boolean, durationMs: Int): ByteArray =
    byteArrayOf(CFW_MSG_BRIGHTNESS.toByte(), 1, target.toByte(), (if (visible) 1 else 0).toByte(),
        durationMs.toByte(), (durationMs shr 8).toByte())

/**
 * The glasses act on a brightness command at their next brightness tick, so a fade starts up to
 * this long after its command arrives. Keep in sync with BRIGHTNESS_TICK_MS in g2flash
 * patches/brightness.h.
 */
internal const val BRIGHTNESS_TICK_MS = 40

/** Keep in sync with GLANCE_SURFACE_ID in app/g2/glance-host.ts. */
private const val GLANCE_SURFACE_ID = "glance"

/** The G2's sleep endpoint, from g2flash/patches/brightness.c. */
private const val G2_SLEEP_LEVEL = 2

/** How long each brightness level is held after silent mode, and for how many steps; an even count ends on the wanted level. */
internal const val SILENT_MODE_SETTLE_STEP_MS = 2_500L
internal const val SILENT_MODE_SETTLE_STEPS = 4

/**
 * If stock restores panel brightness on wake without the display task observing a power-off,
 * the G2 still remembers level 2 and skips writing it. Until the first changed level,
 * even a correctly ordered PRESENT can show the board at stock brightness.
 *
 * Clear the completed board on both lenses while the fade still rounds to the sleep level.
 * FADE also arranges the replay that uncovers it, even with the board's dividers off. Keep
 * the call on subsequent board updates so a widget refresh can't uncover it early.
 */
internal fun GlassesSessionCore.glanceWakeMaskLocked(scene: ShellScene, width: Int, height: Int): ByteArray? {
    if (!isG2 || scene.overlayId != GLANCE_SURFACE_ID || brightnessPolicy.fadeMs == 0) return null
    val range = brightnessPolicy.target - G2_SLEEP_LEVEL
    if (range <= 0) return null // No brightness step to wait for.

    // brightness_interpolate in g2flash/patches/brightness.c truncates the smoothstep gain
    // to 1/1024 units, then rounds gain * range to the nearest brightness step.
    val one = DrawEvaluation.FADE_ONE
    val firstGain = (one / 2 + range - 1) / range
    val y = ByteSink().apply {
        fun integer(n: Int) {
            write(DrawExpression.PUSH_I32)
            write(ExtendedVarint.signed(n))
        }
        write(DrawExpression.FADE)
        write(DrawExpression.SMOOTHSTEP)
        integer(one)
        write(DrawExpression.I2F)
        write(DrawExpression.FMUL)
        write(DrawExpression.F2I)
        integer(firstGain)
        write(DrawExpression.IDIV)
        integer(1)
        write(DrawExpression.IMIN)
        integer(height)
        write(DrawExpression.IMUL)
    }
    // Once the first step is reached, move the entire clip below the screen.
    return DrawProtocol.clear(clip = DrawClip.animated(DrawValue.Integer(0), DrawValue.Expression(y.toByteArray()),
        DrawValue.Integer(width), DrawValue.Integer(height)))
}

/**
 * How long the blank frame of a screen-off still has to wait, 0 when nothing is held.
 *
 * A G2 keeps replaying the frame on screen while it fades out, so whatever that frame
 * animates, and whatever it draws from the fade itself, keeps moving until the screen is dark.
 * Staging the blank frame's draws would stop that at once. So on a G2 a screen-off
 * starts the fade here, ahead of its frame, and the frame waits the fade out: the fade's own
 * length, whatever the Screen fade speed makes it, and the tick it can take to start. A wake
 * that comes first never sends the frame at all.
 *
 * A RayNeo iO whose firmware owns its brightness does the same (faceclaw-rayneo-cfw
 * fc_glue.c, bright.c); it acts on the command at once, so the tick is only slack there.
 * One without has no fade of its own: the command is never queued and the frame goes out.
 */
internal fun GlassesSessionCore.blankFrameHoldMsLocked(now: Long): Long {
    val desired = desiredFingerprintSnapshot()
    if (!isBlankedFingerprint(desired)) {
        if (blankFrameHeldUntilMs != 0L) {
            // Told to fade out, the glasses now need a PRESENT to fade back in on, even though
            // the frame they hold may be the very one wanted.
            blankFrameHeldUntilMs = 0L
            lastEnqueuedFingerprint = ""
            logLine("screen back on before its blank frame was sent")
        }
        return 0L
    }
    if (blankFrameHeldUntilMs == 0L) {
        if (!(isG2 || isIo) || brightnessSentVisible != true || brightnessPolicy.fadeMs <= 0
                || desired == lastEnqueuedFingerprint) return 0L
        enqueueBrightnessLocked(false)
        // Not queued (the display path is not ready): the frame goes out as usual.
        if (brightnessSentVisible != false) return 0L
        val holdMs = brightnessPolicy.fadeMs + BRIGHTNESS_TICK_MS
        blankFrameHeldUntilMs = now + holdMs
        logLine("holding the blank frame " + holdMs + "ms for the fade-out")
    }
    return maxOf(0L, blankFrameHeldUntilMs - now)
}

/** SurfaceCompositor's fingerprint for a frame with the display blanked, which the brightness follows. */
internal fun isBlankedFingerprint(fingerprint: String): Boolean = fingerprint.startsWith("blanked:")
