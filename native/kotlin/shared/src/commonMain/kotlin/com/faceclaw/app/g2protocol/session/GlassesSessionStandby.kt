package com.faceclaw.app

import com.faceclaw.app.GlassesSessionCore.Companion.safeMessage

/** Whether the screen is dark, the link idle, and the standby surface not yet known to be on the glasses. */
internal fun GlassesSessionCore.standbyUploadDueLocked(): Boolean =
    standbySurfaceId != null && (standbyDue || standbyGeneration != resourceCache.generation) &&
        isG2 && customFirmwareDetected && sessionReady && fixedLayoutCreated && !shutdownRequested && !benchmarkActive &&
        connectionOptions.TEXTURE_CACHE_FRAMES && connectionOptions.INCREMENTAL_FRAMES &&
        brightnessSentVisible == false && isBlankedFingerprint(lastEnqueuedFingerprint) &&
        pendingMessages.isEmpty() && inFlightMessages.isEmpty()

/** Upload what the standby surface needs (see GlassesSessionCore.setStandbySurface). Draws nothing. */
internal fun GlassesSessionCore.enqueueStandbyUploadLocked() {
    standbyDue = false
    standbyGeneration = resourceCache.generation
    val composite = standbySurfaceId?.let { compositor.standbyComposite(it) } ?: return
    val commands = try {
        scenePlanner.preload(
            BmpUtil.pack4bppFromGray8(composite.screenGray, composite.width, composite.height),
            composite.width, composite.height, composite.draws, composite.shellScene, ConnectionOptions.MULTI_RECT_MAX_RECTS,
            glanceWakeMaskLocked(composite.shellScene, composite.width, composite.height))
    } catch (e: Exception) {
        // Showing the surface plans the same frame, and reports it.
        logLine("standby upload plan failed: " + safeMessage(e))
        return
    }
    commands.forEach { enqueueResourceCommandLocked(it) }
}
