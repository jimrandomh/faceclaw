package com.faceclaw.app

import android.os.Handler
import android.os.Looper
import android.util.Base64

import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.InterruptedIOException
import java.io.RandomAccessFile
import java.net.SocketTimeoutException
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

import okhttp3.Call
import okhttp3.Headers
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response

import org.json.JSONArray

/** Native HTTP owned by one hosted app page/session, not a global request pool. */
class FaceclawEvenHubHttp(
    cacheDirPath: String?,
    listener: FaceclawEvenHubHttpListener?,
    allowedOrigins: Array<String?>?
) {
    private val cacheRoot = File(
        cacheDirPath?.takeIf { it.isNotEmpty() }
            ?: throw IllegalArgumentException("cacheDirPath is required"),
        "evenhub-native-http",
    )
    private val cacheDir = File(File(cacheRoot, PROCESS_ID), UUID.randomUUID().toString())
    private val listener = listener ?: throw IllegalArgumentException("listener is required")
    private val allowedOrigins: List<HttpUrl>? = allowedOrigins?.map { entry ->
        val origin = (entry ?: throw IllegalArgumentException("Invalid network whitelist entry")).toHttpUrl()
        require(origin.isHttps || origin.scheme == "http") { "Network whitelist entries must be HTTP(S) origins" }
        require(origin.encodedPath == "/" && origin.query == null && origin.fragment == null
            && origin.username.isEmpty() && origin.password.isEmpty()) {
            "Network whitelist entries must be exact HTTP(S) origins"
        }
        origin
    }
    private val callbackHandler = Handler(Looper.myLooper() ?: Looper.getMainLooper())
    private val executor = Executors.newFixedThreadPool(MAX_CONCURRENT_DOWNLOADS) { runnable ->
        Thread(runnable, "FaceclawEvenHubHttp")
    }
    private val readExecutor = Executors.newFixedThreadPool(2) { runnable ->
        Thread(runnable, "FaceclawEvenHubHttpRead")
    }
    private val requests = HashMap<String, Entry>()
    private val lock = Object()

    @Volatile
    private var closed = false

    init {
        synchronized(lock) {
            check(cacheRoot.isDirectory || cacheRoot.mkdirs()) { "Could not create the native HTTP cache." }
            // Every process gets a fresh identity. Any directory left by an
            // earlier process is unusable and is removed immediately. Other
            // sessions in this process keep their isolated cache.
            cacheRoot.listFiles()?.forEach { file ->
                if (file.isDirectory && file.name != PROCESS_ID) file.deleteRecursively()
                if (file.isFile && file.name.endsWith(RESPONSE_SUFFIX)
                    && file.lastModified() < System.currentTimeMillis() - RESPONSE_RETENTION_MS) {
                    file.delete()
                }
            }
            check(cacheDir.isDirectory || cacheDir.mkdirs()) { "Could not create the native HTTP cache." }
        }
    }

    private class Entry(
        val id: String,
        val file: File,
        val maxBytes: Long,
        @Volatile var call: Call? = null,
        @Volatile var ready: Boolean = false,
        @Volatile var delivered: Boolean = false,
        var bodyLength: Long = -1,
        var lastTouchedAt: Long = System.currentTimeMillis(),
    )

    /**
     * Start a GET or HEAD. The caller may supply an ID before the request
     * resolves, allowing cancellation while a download is still in flight.
     * Native IDs are random UUIDs when no caller ID is supplied.
     */
    fun request(
        requestedId: String?,
        url: String?,
        method: String?,
        headers: Array<String?>?,
        timeoutMs: Long,
        maxBytes: Long,
    ): String {
        require(!closed) { "Native HTTP session is closed." }
        require(!url.isNullOrEmpty()) { "url is required" }
        require(method == "GET" || method == "HEAD") { "method must be GET or HEAD" }
        require(timeoutMs > 0) { "timeoutMs must be positive" }
        require(maxBytes in 1..MAX_REQUEST_BYTES) { "maxBytes exceeds the 64 MiB limit" }
        val id = requestedId?.takeIf { it.isNotEmpty() } ?: UUID.randomUUID().toString()
        require(REQUEST_ID_PATTERN.matches(id)) { "requestId must contain only letters, digits, underscores, or hyphens" }
        val flat = SseStream.unpackHeaders(headers)
        val requestBuilder = Request.Builder().url(url).method(method, null)
        for ((name, value) in flat) requestBuilder.addHeader(name, value)
        val request = requestBuilder.build()
        if (!originAllowed(request.url)) throw IOException(WHITELIST_ERROR)

        val entry = Entry(id, File(cacheDir, "$id$RESPONSE_SUFFIX"), maxBytes)
        synchronized(lock) {
            check(!closed) { "Native HTTP session is closed." }
            check(!requests.containsKey(id)) { "requestId is already active in this session." }
            pruneExpiredResponsesLocked()
            check(requests.size < MAX_ACTIVE_REQUESTS) {
                "Too many active native HTTP responses; cancel completed responses before retrying."
            }
            check(requests.values.count { !it.ready } < MAX_CONCURRENT_DOWNLOADS) {
                "Too many concurrent native HTTP requests."
            }
            val reservedBytes = requests.values.sumOf { if (it.ready) it.bodyLength else it.maxBytes }
            check(reservedBytes + maxBytes <= MAX_TOTAL_RESPONSE_BYTES) {
                "Native HTTP session storage limit reached; cancel completed responses before retrying."
            }
            requests[id] = entry
        }
        try {
            executor.execute { run(entry, request, timeoutMs, maxBytes) }
        } catch (error: Exception) {
            cancel(id)
            throw error
        }
        return id
    }

    /**
     * Queue file I/O and base64/JSON encoding off the JS/main thread. The
     * callback ID identifies this read, not the network request.
     */
    fun read(requestId: String?, offset: Long, maxBytes: Int, callbackId: Int) {
        require(offset >= 0) { "offset must be non-negative" }
        require(maxBytes in 1..MAX_CHUNK_BYTES) { "maxBytes exceeds the 1 MiB chunk limit" }
        require(callbackId >= 0) { "callbackId must be non-negative" }
        readExecutor.execute {
            var result: String? = null
            var error: String? = null
            try {
                result = readBlocking(requestId, offset, maxBytes)
            } catch (_: Exception) {
                error = "Native HTTP response could not be read."
            }
            callbackHandler.post {
                if (!closed) listener.onReadResult(callbackId, result, error)
            }
        }
    }

    private fun readBlocking(requestId: String?, offset: Long, maxBytes: Int): String {
        val entry = synchronized(lock) {
            pruneExpiredResponsesLocked()
            requests[requestId]?.also {
                it.lastTouchedAt = System.currentTimeMillis()
                it.file.setLastModified(it.lastTouchedAt)
            }
        } ?: throw IOException("Unknown response")
        check(entry.ready) { "Native HTTP response is not ready." }
        val fileLength = entry.file.length()
        if (!entry.file.isFile || fileLength != entry.bodyLength) {
            throw IOException("Native HTTP response file is unavailable.")
        }
        val count = minOf(maxBytes.toLong(), (fileLength - offset).coerceAtLeast(0)).toInt()
        val bytes = ByteArray(count)
        if (count > 0) {
            RandomAccessFile(entry.file, "r").use { input ->
                input.seek(offset)
                input.readFully(bytes)
            }
        }
        return JSONArray()
            .put(Base64.encodeToString(bytes, Base64.NO_WRAP))
            .put(offset + count >= fileLength)
            .toString()
    }

    /** Cancel and remove one active or completed request. Idempotent. */
    fun cancel(requestId: String?) {
        val entry = synchronized(lock) { requests.remove(requestId) } ?: return
        entry.call?.cancel()
        entry.file.delete()
    }

    /** Cancel every request/read and delete this session's response files. */
    fun close() {
        val entries: List<Entry>
        synchronized(lock) {
            if (closed) return
            closed = true
            entries = requests.values.toList()
            requests.clear()
        }
        executor.shutdownNow()
        readExecutor.shutdownNow()
        for (entry in entries) {
            entry.call?.cancel()
            entry.file.delete()
        }
        cacheDir.deleteRecursively()
    }

    private fun run(entry: Entry, initialRequest: Request, timeoutMs: Long, maxBytes: Long) {
        var completed = false
        val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMs)
        try {
            var request = initialRequest
            var redirects = 0
            while (true) {
                val remainingNanos = deadline - System.nanoTime()
                if (remainingNanos <= 0) throw SocketTimeoutException("Native HTTP request timed out.")
                val call = clientForTimeout(remainingNanos).newCall(request)
                entry.call = call
                if (!isRegistered(entry)) return
                val response = call.execute()
                val location = response.header("Location")
                if (response.code in REDIRECT_CODES && location != null) {
                    response.close()
                    if (redirects >= MAX_REDIRECTS) throw IOException("Too many redirects")
                    val target = request.url.resolve(location) ?: throw IOException("Invalid redirect target")
                    if (!originAllowed(target)) throw IOException(WHITELIST_ERROR)
                    request = if (sameOrigin(request.url, target)) {
                        request.newBuilder().url(target).build()
                    } else {
                        // A different origin may be an HTTP→HTTPS upgrade or a
                        // CDN. Never forward any caller-supplied header there.
                        request.newBuilder().url(target).headers(Headers.Builder().build()).build()
                    }
                    redirects++
                    continue
                }
                response.use {
                    val body = response.body
                    val contentLength = body?.contentLength() ?: -1L
                    if (contentLength > maxBytes) throw IOException("Response exceeds maxBytes ($maxBytes).")
                    var total = 0L
                    // Android may clear cache while this session is alive.
                    check(entry.file.parentFile?.isDirectory == true || entry.file.parentFile?.mkdirs() == true) {
                        "Could not create the native HTTP cache."
                    }
                    FileOutputStream(entry.file).use { output ->
                        if (body != null) {
                            body.byteStream().use { input ->
                                val buffer = ByteArray(64 * 1024)
                                while (true) {
                                    val count = input.read(buffer)
                                    if (count < 0) break
                                    if (count == 0) continue
                                    total += count
                                    if (total > maxBytes) throw IOException("Response exceeds maxBytes ($maxBytes).")
                                    output.write(buffer, 0, count)
                                }
                            }
                        }
                    }
                    synchronized(lock) {
                        if (requests[entry.id] !== entry || closed) return
                        entry.bodyLength = total
                        entry.lastTouchedAt = System.currentTimeMillis()
                        entry.file.setLastModified(entry.lastTouchedAt)
                        entry.ready = true
                    }
                    completed = true
                    postResponse(entry, response)
                    return
                }
            }
        } catch (e: Exception) {
            if (isRegistered(entry)) postFailure(entry, failureMessage(e))
        } finally {
            entry.call = null
            if (!completed && !entry.delivered) entry.file.delete()
        }
    }

    private fun isRegistered(entry: Entry): Boolean =
        synchronized(lock) { !closed && requests[entry.id] === entry }

    private fun removeAndDelete(entry: Entry) {
        synchronized(lock) { requests.remove(entry.id, entry) }
        entry.file.delete()
    }

    private fun pruneExpiredResponsesLocked() {
        val now = System.currentTimeMillis()
        val expired = requests.values.filter {
            it.ready && (now - it.lastTouchedAt > RESPONSE_RETENTION_MS
                || !it.file.isFile || it.file.length() != it.bodyLength)
        }
        for (entry in expired) {
            requests.remove(entry.id, entry)
            entry.file.delete()
        }
    }

    private fun postResponse(entry: Entry, response: Response) {
        val headers = JSONArray()
        for ((name, value) in response.headers) headers.put(JSONArray().put(name).put(value))
        callbackHandler.post {
            if (isRegistered(entry)) {
                listener.onResponse(entry.id, response.code, response.request.url.toString(), headers.toString())
            }
        }
    }

    private fun postFailure(entry: Entry, message: String) {
        callbackHandler.post {
            if (isRegistered(entry)) {
                entry.delivered = true
                removeAndDelete(entry)
                listener.onFailure(entry.id, message)
            }
        }
    }

    private fun failureMessage(error: Exception): String = when {
        error is SocketTimeoutException || error is InterruptedIOException ->
            "Native HTTP request timed out."
        error.message?.startsWith("Response exceeds maxBytes") == true ->
            "Response exceeds the configured maxBytes limit."
        error.message == WHITELIST_ERROR -> WHITELIST_ERROR
        error.message == "Too many redirects" -> "Native HTTP request exceeded the redirect limit."
        error.message == "Could not create the native HTTP cache." -> error.message!!
        else -> "Native HTTP request failed."
    }

    private fun originAllowed(url: HttpUrl): Boolean {
        if (url.username.isNotEmpty() || url.password.isNotEmpty()) return false
        val origins = allowedOrigins
        return origins == null || origins.isEmpty() || origins.any { sameOrigin(it, url) }
    }

    private fun clientForTimeout(remainingNanos: Long): OkHttpClient = getClient().newBuilder()
        .connectTimeout(remainingNanos, TimeUnit.NANOSECONDS)
        .readTimeout(remainingNanos, TimeUnit.NANOSECONDS)
        .callTimeout(remainingNanos, TimeUnit.NANOSECONDS)
        .build()

    companion object {
        const val MAX_REQUEST_BYTES = 64L * 1024L * 1024L
        const val MAX_CHUNK_BYTES = 1024 * 1024
        private const val MAX_TOTAL_RESPONSE_BYTES = 64L * 1024L * 1024L
        private const val MAX_ACTIVE_REQUESTS = 8
        private const val MAX_CONCURRENT_DOWNLOADS = 4
        private const val MAX_REDIRECTS = 10
        private const val RESPONSE_RETENTION_MS = 24L * 60L * 60L * 1000L
        private const val RESPONSE_SUFFIX = ".response"
        private const val WHITELIST_ERROR = "URL is outside the app's network whitelist."
        private val REDIRECT_CODES = setOf(301, 302, 303, 307, 308)
        private val REQUEST_ID_PATTERN = Regex("[A-Za-z0-9_-]{1,128}")
        private val PROCESS_ID = UUID.randomUUID().toString()

        private fun sameOrigin(first: HttpUrl, second: HttpUrl): Boolean =
            (first.scheme == "http" || first.scheme == "https")
                && first.scheme == second.scheme
                && first.host == second.host
                && first.port == second.port
                && second.username.isEmpty()
                && second.password.isEmpty()

        @Volatile
        private var sharedClient: OkHttpClient? = null

        private fun getClient(): OkHttpClient {
            if (sharedClient == null) {
                synchronized(FaceclawEvenHubHttp::class.java) {
                    if (sharedClient == null) {
                        sharedClient = OkHttpClient.Builder()
                            .followRedirects(false)
                            .followSslRedirects(false)
                            .addInterceptor(FaceclawHttp.userAgentInterceptor())
                            .build()
                    }
                }
            }
            return sharedClient!!
        }
    }
}
