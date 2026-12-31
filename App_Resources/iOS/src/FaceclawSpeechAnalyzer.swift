@preconcurrency import AVFoundation
import CoreMedia
import Foundation
import Speech

/// Long-form on-device transcription with SpeechAnalyzer (iOS 26+) and its
/// SpeechTranscriber, or DictationTranscriber for the languages only that one
/// knows, for continuous capture (Transcribe, Teleprompter, Calculator):
/// FaceclawSpeech's SFSpeechRecognizer only handles short dictations. It takes
/// the same 16 kHz mono PCM16LE the cloud providers get (see
/// app/native/speech-analyzer-stt.ios.ts) and reports JSON events on the main
/// queue through eventHandler:
///
///   {"kind":"status","message":String}
///   {"kind":"ready","locale":String}           audio is accepted from here on
///   {"kind":"transcript","text":String,"final":Bool,
///    "start":Double?,"end":Double?,  the result's audio range
///    "firstWordEnd":Double?,         when its first word ends
///    "speechEnd":Double?,            when its last word ends
///    "language":String,              the one it was heard as, of those asked for
///    "confidence":Double?}           0 to 1
///   {"kind":"finished"}                         after finish(), once the last result is in
///   {"kind":"error","message":String}
///
/// Times are seconds of audio since start. Volatile results (final: false)
/// cover all audio not finalized yet, replacing the previous volatile one;
/// their word times are only as fine as the result's range. A final's first
/// word reaches back into the silence before it, so only word ends are
/// reported.
///
/// There is no way to settle text at a pause: on macOS 26.4 any mid-stream
/// SpeechAnalyzer.finalize(through:) left the next phrase's final as dots,
/// while the model splits its finals at pauses on its own.
///
/// Asked for several languages ("es,en"), each gets a DictationTranscriber,
/// which settles its text at pauses, that hears all of the audio. The listener
/// keeps the language whose finals come out most confident
/// (app/native/heard-language.ts).
/// Called from JavaScript, so on the main thread.
@MainActor
@objc(FaceclawSpeechAnalyzer)
@objcMembers
public class FaceclawSpeechAnalyzer: NSObject {
    public var eventHandler: ((String) -> Void)?
    // An AnalyzerEngine, typed loosely so the class itself loads before iOS 26.
    private var engine: AnyObject?

    /// Whether this device can transcribe with SpeechTranscriber (iOS 26 and supported hardware).
    public static func isSupported() -> Bool {
        if #available(iOS 26.0, *) { return SpeechTranscriber.isAvailable }
        return false
    }

    /// The languages this device can transcribe (ISO 639 codes, two letters where there are), once loadLanguages has asked.
    public private(set) static var languages: [String] = []

    /// Ask the system which languages it can transcribe; `languages` has them from the completion on.
    public static func loadLanguages(completion: @escaping () -> Void) {
        guard #available(iOS 26.0, *), isSupported() else { return completion() }
        Task { @MainActor in
            languages = await AnalyzerEngine.languages()
            completion()
        }
    }

    /// `language` is a locale identifier ("en", "en-US"), several of them to
    /// tell apart ("es,en"), or "" for the device's preferred language.
    public func start(language: String) {
        cancel()
        guard #available(iOS 26.0, *) else {
            emit(["kind": "error", "message": "On-device transcription needs iOS 26 or later."])
            return
        }
        let engine = AnalyzerEngine { [weak self] event in self?.emit(event) }
        self.engine = engine
        engine.start(language: language)
    }

    /// 16 kHz mono PCM16LE; ignored until "ready".
    public func acceptPcm(_ pcm: Data) {
        if #available(iOS 26.0, *) { (engine as? AnalyzerEngine)?.accept(pcm) }
    }

    /// End of audio: finalize the rest, then report "finished".
    public func finish() {
        if #available(iOS 26.0, *) { (engine as? AnalyzerEngine)?.finish() }
    }

    /// Abandon the session without further events.
    public func cancel() {
        if #available(iOS 26.0, *) { (engine as? AnalyzerEngine)?.cancel() }
        engine = nil
    }

    private func emit(_ event: [String: Any]) {
        // JSONSerialization raises (not throws) on NaN and other invalid values.
        guard JSONSerialization.isValidJSONObject(event),
              let data = try? JSONSerialization.data(withJSONObject: event),
              let json = String(data: data, encoding: .utf8) else { return }
        eventHandler?(json)
    }
}

@available(iOS 26.0, *)
@MainActor
private final class AnalyzerEngine {
    private static let sampleRate = 16000.0
    /// The two kinds of transcriber.
    private enum Transcriber {
        case speech(SpeechTranscriber)
        case dictation(DictationTranscriber)

        var module: any SpeechModule {
            switch self {
            case .speech(let transcriber): return transcriber
            case .dictation(let transcriber): return transcriber
            }
        }
    }
    /// A language as it was asked for, the transcriber that knows it and the locale that goes by.
    private struct Hearing {
        let language: String
        let transcriber: Transcriber
        let locale: Locale
    }
    /// The analyzer at work for one language, and the audio going into it.
    private struct Lane {
        let analyzer: SpeechAnalyzer
        let input: AsyncStream<AnalyzerInput>.Continuation
        let results: Task<Void, Never>

        func cancel() {
            input.finish()
            results.cancel()
            Task { await analyzer.cancelAndFinishNow() }
        }
    }
    /// What the results of both kinds have in common.
    private struct Heard {
        let text: AttributedString
        let range: CMTimeRange
        let isFinal: Bool
    }
    private let emit: ([String: Any]) -> Void
    private let pcmFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: AnalyzerEngine.sampleRate, channels: 1, interleaved: true)!
    private var lanes: [Lane] = []
    // Languages with results still to come.
    private var collecting = 0
    private var analyzerFormat: AVAudioFormat?
    // Nil when the analyzer takes the input format as it is.
    private var converter: AVAudioConverter?
    private var ready = false
    private var finishing = false
    private var closed = false
    private var setup: Task<Void, Never>?

    init(emit: @escaping ([String: Any]) -> Void) { self.emit = emit }

    func start(language: String) {
        setup = Task { [weak self] in await self?.prepare(language: language) }
    }

    /// Events stop once the session is cancelled, even from work still winding down.
    private func send(_ event: [String: Any]) {
        if !closed { emit(event) }
    }

    static func languages() async -> [String] {
        let locales = await SpeechTranscriber.supportedLocales + DictationTranscriber.supportedLocales
        return Set(locales.compactMap { $0.language.languageCode?.identifier(.alpha2) }).sorted()
    }

    private static func identifier(for language: String) -> String {
        let preferred = Locale.preferredLanguages
        if language.isEmpty { return preferred.first ?? "en-US" }
        let asked = Locale.Language(identifier: language)
        if asked.region != nil { return language }
        // A bare "en" would give whichever English the system lists first.
        return preferred.first { Locale.Language(identifier: $0).languageCode == asked.languageCode } ?? asked.maximalIdentifier
    }

    /// How to hear a language, by DictationTranscriber if that is preferred and knows it, or nil when this device can't.
    private static func hearing(_ language: String, preferDictation: Bool) async -> Hearing? {
        let asked = Locale(identifier: identifier(for: language))
        let speech = await SpeechTranscriber.supportedLocale(equivalentTo: asked)
        if speech == nil || preferDictation, let locale = await DictationTranscriber.supportedLocale(equivalentTo: asked) {
            let transcriber = DictationTranscriber(locale: locale, contentHints: [], transcriptionOptions: [.punctuation],
                                                   reportingOptions: [.volatileResults, .frequentFinalization],
                                                   attributeOptions: [.audioTimeRange, .transcriptionConfidence])
            return Hearing(language: language, transcriber: .dictation(transcriber), locale: locale)
        }
        guard let speech else { return nil }
        let transcriber = SpeechTranscriber(locale: speech, transcriptionOptions: [], reportingOptions: [.volatileResults],
                                            attributeOptions: [.audioTimeRange, .transcriptionConfidence])
        return Hearing(language: language, transcriber: .speech(transcriber), locale: speech)
    }

    /// Keep the locales' models installed between sessions (best effort). An app
    /// may hold only a few, so the ones of languages used before make room.
    private static func reserve(_ wanted: [Locale]) async {
        var reserved = await AssetInventory.reservedLocales
        for locale in wanted where !reserved.contains(locale) {
            while reserved.count >= AssetInventory.maximumReservedLocales, let old = reserved.lastIndex(where: { !wanted.contains($0) }) {
                await AssetInventory.release(reservedLocale: reserved.remove(at: old))
            }
            if (try? await AssetInventory.reserve(locale: locale)) == true { reserved.append(locale) }
        }
    }

    private func prepare(language: String) async {
        send(["kind": "status", "message": "Preparing on-device transcription…"])
        let asked = language.split(separator: ",").map(String.init)
        var hearings: [Hearing] = []
        for one in asked.isEmpty ? [""] : asked {
            guard let hearing = await Self.hearing(one, preferDictation: asked.count > 1) else {
                fail("On-device transcription doesn't support \(Self.identifier(for: one)). Choose a cloud or Whisper server transcription provider (Settings > Voice).")
                return
            }
            hearings.append(hearing)
        }
        if closed { return }
        let modules = hearings.map(\.transcriber.module)
        do {
            await Self.reserve(hearings.map(\.locale))
            if closed { return }
            if let request = try await AssetInventory.assetInstallationRequest(supporting: modules) {
                if closed { return }
                try await download(request)
            }
            if closed { return }
            guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: modules) else {
                fail("On-device transcription has no usable audio format.")
                return
            }
            if closed { return }
            if format != pcmFormat {
                guard let converter = AVAudioConverter(from: pcmFormat, to: format) else {
                    fail("On-device transcription can't convert the microphone audio.")
                    return
                }
                self.converter = converter
            }
            analyzerFormat = format
            collecting = hearings.count
            for hearing in hearings {
                let analyzer = SpeechAnalyzer(modules: [hearing.transcriber.module])
                let (stream, input) = AsyncStream<AnalyzerInput>.makeStream()
                lanes.append(Lane(analyzer: analyzer, input: input,
                                  results: Task { [weak self] in await self?.collect(hearing) }))
                try await analyzer.prepareToAnalyze(in: format)
                try await analyzer.start(inputSequence: stream)
                if closed { return }
            }
            ready = true
            send(["kind": "ready", "locale": hearings.map(\.locale.identifier).joined(separator: ",")])
            if finishing { await finishAnalysis() }
        } catch {
            fail("On-device transcription: \(error.localizedDescription)")
        }
    }

    /// Fetch the locales' models, reporting progress while it downloads.
    private func download(_ request: AssetInstallationRequest) async throws {
        let progress = request.progress
        let reporter = Task { [weak self] in
            while !Task.isCancelled {
                let percent = Int((progress.fractionCompleted * 100).rounded())
                self?.send(["kind": "status", "message": "Downloading on-device speech model… \(percent)%"])
                try? await Task.sleep(nanoseconds: 1_000_000_000)
            }
        }
        defer { reporter.cancel() }
        try await request.downloadAndInstall()
    }

    func accept(_ pcm: Data) {
        guard ready, !finishing, !closed, let analyzerFormat else { return }
        let frames = AVAudioFrameCount(pcm.count / 2)
        guard frames > 0, let buffer = AVAudioPCMBuffer(pcmFormat: pcmFormat, frameCapacity: frames),
              let channel = buffer.int16ChannelData else { return }
        buffer.frameLength = frames
        pcm.withUnsafeBytes { raw in
            if let base = raw.baseAddress { memcpy(channel[0], base, Int(frames) * 2) }
        }
        guard let converter else { return feed(buffer) }
        let capacity = AVAudioFrameCount((Double(frames) * analyzerFormat.sampleRate / AnalyzerEngine.sampleRate).rounded(.up)) + 32
        guard let converted = AVAudioPCMBuffer(pcmFormat: analyzerFormat, frameCapacity: capacity) else { return }
        var consumed = false
        var error: NSError?
        // noDataNow, not endOfStream: the converter keeps its resampling state for the next chunk.
        converter.convert(to: converted, error: &error) { _, status in
            if consumed {
                status.pointee = .noDataNow
                return nil
            }
            consumed = true
            status.pointee = .haveData
            return buffer
        }
        if error == nil && converted.frameLength > 0 { feed(converted) }
    }

    private func feed(_ buffer: AVAudioPCMBuffer) {
        for lane in lanes { lane.input.yield(AnalyzerInput(buffer: buffer)) }
    }

    func finish() {
        guard !finishing, !closed else { return }
        finishing = true
        // Before "ready", prepare() finishes once the analyzer is running.
        if ready { Task { await finishAnalysis() } }
    }

    private func finishAnalysis() async {
        for lane in lanes { lane.input.finish() }
        do {
            for lane in lanes { try await lane.analyzer.finalizeAndFinishThroughEndOfInput() }
        } catch {
            fail("On-device transcription: \(error.localizedDescription)")
        }
        // collect() reports "finished" once the last results sequence ends.
    }

    func cancel() {
        guard !closed else { return }
        closed = true
        setup?.cancel()
        lanes.forEach { $0.cancel() }
        lanes = []
    }

    private func collect(_ hearing: Hearing) async {
        do {
            switch hearing.transcriber {
            case .speech(let transcriber):
                try await report(transcriber.results, hearing.language) { Heard(text: $0.text, range: $0.range, isFinal: $0.isFinal) }
            case .dictation(let transcriber):
                try await report(transcriber.results, hearing.language) { Heard(text: $0.text, range: $0.range, isFinal: $0.isFinal) }
            }
            collecting -= 1
            if collecting == 0 { send(["kind": "finished"]) }
        } catch {
            fail("On-device transcription: \(error.localizedDescription)")
        }
    }

    private func report<Results: AsyncSequence>(_ results: Results, _ language: String, as heard: (Results.Element) -> Heard) async throws {
        for try await result in results {
            if closed { return }
            send(event(for: heard(result), language))
        }
    }

    private func event(for result: Heard, _ language: String) -> [String: Any] {
        let text = result.text
        var firstWordEnd: Double?
        var speechEnd: Double?
        var confidences: [Double] = []
        for run in text.runs {
            guard let range = run.audioTimeRange,
                  !String(text[run.range].characters).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { continue }
            speechEnd = finite(range.end) ?? speechEnd
            firstWordEnd = firstWordEnd ?? speechEnd
            if let confidence = run.transcriptionConfidence, confidence.isFinite { confidences.append(confidence) }
        }
        return [
            "kind": "transcript",
            "text": String(text.characters),
            "final": result.isFinal,
            "start": finite(result.range.start) ?? NSNull(),
            "end": finite(result.range.end) ?? NSNull(),
            "firstWordEnd": firstWordEnd ?? NSNull(),
            "speechEnd": speechEnd ?? NSNull(),
            "language": language,
            "confidence": confidences.isEmpty ? NSNull() : confidences.reduce(0, +) / Double(confidences.count),
        ]
    }

    private func finite(_ time: CMTime) -> Double? {
        let seconds = time.seconds
        return seconds.isFinite ? seconds : nil
    }

    private func fail(_ message: String) {
        guard !closed else { return }
        emit(["kind": "error", "message": message])
        cancel()
    }
}
