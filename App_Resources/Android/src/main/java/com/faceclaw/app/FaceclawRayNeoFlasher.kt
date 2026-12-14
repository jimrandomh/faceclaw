package com.faceclaw.app

import android.content.Context
import android.os.Handler
import android.os.Looper

/**
 * This phone's identity to a RayNeo iO, derived from ANDROID_ID so it survives reinstalls: the glasses bind to the
 * first identity that authenticates and refuse others until put in pairing mode, so the session and the flasher must
 * present the same one.
 */
object FaceclawRayNeoIdentity {
    @JvmStatic
    fun of(context: Context): RayNeoIoIdentity {
        val androidId = try {
            android.provider.Settings.Secure.getString(context.contentResolver, android.provider.Settings.Secure.ANDROID_ID)
        } catch (_: Exception) {
            null
        }
        val seed = "faceclaw-rayneo-phone-id:" + (androidId ?: android.os.Build.FINGERPRINT)
        val phoneId = java.security.MessageDigest.getInstance("SHA-256").digest(seed.toByteArray(Charsets.UTF_8)).copyOf(6)
        val model = android.os.Build.MODEL ?: "Android"
        return RayNeoIoIdentity(phoneId, model, android.os.Build.MANUFACTURER ?: "Android", model)
    }
}

/**
 * Android host for the shared [RayNeoIoFlashFlow]: owns the GATT link and the worker thread for one install on a RayNeo
 * iO, or a question about what it runs, and delivers listener callbacks on the main thread. For app/native/rayneo-flasher.ts.
 */
class FaceclawRayNeoFlasher(
    context: Context,
    address: String?,
    packageDir: String?,
    mode: String?,
    otaVersion: String?,
    otaSize: Int,
    connectWindowMs: Int,
) {
    private val link = AndroidStockLink(context.applicationContext)
    private val mainHandler = Handler(Looper.getMainLooper())
    private val lock = Any()

    @Volatile
    private var listener: FaceclawFirmwareFlasherListener? = null

    @Volatile
    private var worker: Thread? = null

    private val flow =
        RayNeoIoFlashFlow(
            link,
            address ?: "",
            packageDir ?: "",
            RayNeoIoFlashFlow.mode(mode ?: ""),
            FaceclawRayNeoIdentity.of(context.applicationContext),
            otaVersion ?: "",
            otaSize.toLong(),
            connectWindowMs.toLong(),
            object : FaceclawFirmwareFlasherListener {
                override fun onLog(line: String?) {
                    android.util.Log.i(RayNeoIoFlashFlow.TAG, line ?: "")
                    post { it.onLog(line) }
                }

                override fun onProgress(
                    lens: String?,
                    componentIndex: Int,
                    componentCount: Int,
                    blockIndex: Int,
                    blockCount: Int,
                    bytesSent: Long,
                    bytesTotal: Long,
                ) = post { it.onProgress(lens, componentIndex, componentCount, blockIndex, blockCount, bytesSent, bytesTotal) }

                override fun onState(state: String?, detail: String?) = post { it.onState(state, detail ?: "") }

                override fun onComplete(success: Boolean, detail: String?) = post { it.onComplete(success, detail ?: "") }
            },
        )

    fun setListener(listener: FaceclawFirmwareFlasherListener?) {
        this.listener = listener
    }

    fun start() {
        synchronized(lock) {
            if (worker != null) {
                return
            }
            val w = Thread({ flow.run() }, "faceclaw-rayneo-flash")
            worker = w
            w.start()
        }
    }

    fun cancel() {
        flow.cancel()
    }

    fun close() {
        cancel()
        try {
            link.close()
        } catch (ignored: Exception) {
        }
    }

    private fun post(action: (FaceclawFirmwareFlasherListener) -> Unit) {
        mainHandler.post {
            val current = listener
            if (current != null) {
                action(current)
            }
        }
    }
}
