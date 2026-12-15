package com.faceclaw.app

import kotlin.concurrent.Volatile
import platform.Foundation.NSData

/**
 * The shared [SpeakerTrackSession] for the iPhone's Objective-C and TypeScript sides. The voice-print
 * model lives in Objective-C (FaceclawSpeakerEmbedder wraps sherpa-onnx), so it is handed in as a block
 * ([embedder]); results go out as one JSON line per event through [eventHandler] on the main queue.
 * Function-typed properties become blocks, so neither side implements a Kotlin protocol.
 *
 * Event lines: {"speaker":{"kind","id","startMs","endMs","confidence","angle","ssr"}},
 * {"enrolled":"<comma-separated floats>"} and {"status":"..."}.
 */
class IosSpeakerTracker {
    /** Loads the speaker model at a path; returns what went wrong, or null when it is ready. Called on the tracker's thread. */
    @Volatile
    var loader: ((String) -> String?)? = null

    /** Returns the L2-normalized float32 voice-print of 16 kHz mono PCM16LE audio, or null. Called on the tracker's thread. */
    @Volatile
    var embedder: ((NSData) -> NSData?)? = null

    @Volatile
    var eventHandler: ((String) -> Unit)? = null

    @Volatile
    private var session: SpeakerTrackSession? = null

    /** Whether audio pushed in with [accept] is being tracked. */
    val running: Boolean
        get() = session?.running == true

    /**
     * Starts tracking. [modelPath] is the speaker model file, [wearerPrint] the enrolled voice-print as
     * comma-separated floats ("" for none); with [enrolling] the speech is collected into a print instead.
     */
    fun start(modelPath: String, wearerPrint: String, enrolling: Boolean) {
        stop()
        val created = SpeakerTrackSession(host, IosProtocolPlatform, "FaceclawSpeakerTrack")
        created.setListener(listener)
        created.configure(modelPath, parsePrint(wearerPrint))
        created.setEnrolling(enrolling)
        session = created
        created.start()
    }

    fun stop() {
        session?.stop()
        session = null
    }

    /** Pushes one chunk of 16 kHz mono PCM16LE with the glasses' direction readings (0, 0 from the phone's microphone). */
    fun accept(pcm: NSData, angleDegrees: Int, ssr: Int) {
        val current = session ?: return
        val bytes = pcm.byteArray()
        val samples = ShortArray(bytes.size / 2) { AudioSegmentation.pcm16le(bytes[it * 2], bytes[it * 2 + 1]) }
        current.acceptPcm(samples, samples.size, angleDegrees, ssr)
    }

    private val host = object : SpeakerTrackHost {
        override val dispatcher = CallbackDispatcher { action -> dispatchToMain(action) }

        override fun speakerEmbedder(modelPath: String): SpeakerEmbedder? {
            val load = loader ?: return null
            val problem = load(modelPath)
            if (problem != null) {
                PlatformLog.w("FaceclawSpeaker", "speaker model not loaded: $problem")
                return null
            }
            return object : SpeakerEmbedder {
                override fun embed(pcm16le: ByteArray, sampleRate: Int): FloatArray? {
                    val block = embedder ?: return null
                    val print = block(pcm16le.data()) ?: return null
                    return SpeakerEmbeddings.blobToFloats(print.byteArray())
                }

                override fun release() {}
            }
        }
    }

    private val listener = object : FaceclawSpeakerListener {
        override fun onSpeaker(kind: Int, id: Int, startMs: Long, endMs: Long, confidence: Float, angleDegrees: Int, ssr: Int) {
            emit(
                "{\"speaker\":{\"kind\":$kind,\"id\":$id,\"startMs\":$startMs,\"endMs\":$endMs," +
                    "\"confidence\":${formatFixed(confidence.toDouble(), 3)},\"angle\":$angleDegrees,\"ssr\":$ssr}}",
            )
        }

        override fun onEnrolled(embedding: FloatArray?) {
            if (embedding != null) emit("{\"enrolled\":\"${embedding.joinToString(",")}\"}")
        }

        override fun onStatus(status: String?) {
            emit("{\"status\":\"${jsonEscape(status ?: "")}\"}")
        }
    }

    private fun emit(line: String) {
        eventHandler?.invoke(line)
    }
}

internal fun parsePrint(text: String): FloatArray? {
    if (text.isEmpty()) return null
    val parts = text.split(',')
    val out = FloatArray(parts.size)
    for (i in parts.indices) out[i] = parts[i].toFloatOrNull() ?: return null
    return if (out.size >= 2) out else null
}

private fun jsonEscape(text: String): String {
    val out = StringBuilder()
    for (c in text) when (c) {
        '"' -> out.append("\\\"")
        '\\' -> out.append("\\\\")
        '\n' -> out.append("\\n")
        else -> if (c < ' ') out.append(' ') else out.append(c)
    }
    return out.toString()
}
