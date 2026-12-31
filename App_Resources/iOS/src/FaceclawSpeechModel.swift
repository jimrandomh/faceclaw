import Foundation
import Speech

/// Whether FaceclawSpeechAnalyzer can start without downloading anything.
@objc(FaceclawSpeechModel)
@objcMembers
public class FaceclawSpeechModel: NSObject {
    /// Answers on the main queue whether the SpeechTranscriber model for the
    /// device's preferred language is on this phone. Asking doesn't fetch it.
    public static func isInstalled(completion: @escaping (Bool) -> Void) {
        guard #available(iOS 26.0, *) else {
            completion(false)
            return
        }
        Task { @MainActor in
            // The same language as FaceclawSpeechAnalyzer without one asked for.
            let language = Locale(identifier: Locale.preferredLanguages.first ?? "en-US")
            guard let locale = await SpeechTranscriber.supportedLocale(equivalentTo: language) else {
                completion(false)
                return
            }
            // Not AssetInventory.status: that is "supported" until this app has reserved the
            // language, even with the model on the phone.
            completion(await SpeechTranscriber.installedLocales.contains { $0.identifier(.bcp47) == locale.identifier(.bcp47) })
        }
    }
}
