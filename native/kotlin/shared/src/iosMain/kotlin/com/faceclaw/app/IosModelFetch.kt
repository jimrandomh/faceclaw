package com.faceclaw.app

import kotlin.concurrent.Volatile

/**
 * Downloads one model file with the shared resumable [IosModelDownloader], for TypeScript to poll:
 * it reads [bytes], [done] and [error] on a timer, so no Kotlin listener has to be implemented in JavaScript.
 */
class IosModelFetch(url: String, destPath: String, expectedSha256: String, expectedBytes: Long) {
    /** Bytes downloaded so far. */
    @Volatile
    var bytes: Long = 0
        private set

    /** The file is complete, verified and in place. */
    @Volatile
    var done = false
        private set

    /** What went wrong ("" while nothing has). */
    @Volatile
    var error = ""
        private set

    private val downloader = IosModelDownloader(
        url,
        destPath,
        expectedSha256,
        expectedBytes,
        object : FaceclawModelDownloaderListener {
            override fun onProgress(bytesDownloaded: Long, totalBytes: Long) {
                bytes = bytesDownloaded
            }

            override fun onDone(path: String?) {
                done = true
            }

            override fun onError(message: String?) {
                error = message ?: "download failed"
            }
        },
    )

    fun start() = downloader.start()

    /** Stops; a later fetch of the same file resumes. */
    fun cancel() = downloader.cancel()
}
