import Foundation
import NaturalLanguage
import SwiftUI
import Translation
import UIKit

/// Apple's on-device translation (Translation framework, iOS 26+) and language
/// detection, for the Translate app (app/native/phone-languages.ios.ts).
/// Languages are codes as in app/native/apple-languages.ts. A session made
/// without a view only works with languages already on the device, and only the
/// system's own sheet can download one, so that needs the app open on the phone.
/// Translation came with iOS 18. Everything used of it is behind #available, so
/// it is linked weakly and the app still launches on older iOS.
/// Called from JavaScript, so on the main thread; completions run there too.
@MainActor
@objc(FaceclawTranslation)
@objcMembers
public class FaceclawTranslation: NSObject {
    private static var sessions: [String: AnyObject] = [:]
    private static var downloadHost: UIViewController?

    /// "installed", "supported" (needs its download) or "unsupported".
    public static func status(from: String, to: String, completion: @escaping (String) -> Void) {
        guard #available(iOS 26.0, *) else { return completion("unsupported") }
        Task { @MainActor in
            switch await LanguageAvailability().status(from: .init(identifier: from), to: .init(identifier: to)) {
            case .installed: completion("installed")
            case .supported: completion("supported")
            default: completion("unsupported")
            }
        }
    }

    /// Translate with languages already on the device. `error` is empty on success.
    public static func translate(_ text: String, from: String, to: String, completion: @escaping (_ text: String, _ error: String) -> Void) {
        guard #available(iOS 26.0, *) else { return completion("", "Translation needs iOS 26.") }
        let pair = "\(from)>\(to)"
        let session = sessions[pair] as? TranslationSession
            ?? TranslationSession(installedSource: .init(identifier: from), target: .init(identifier: to))
        sessions[pair] = session
        Task { @MainActor in
            do {
                completion(try await session.translate(text).targetText, "")
            } catch {
                sessions[pair] = nil
                completion("", error.localizedDescription)
            }
        }
    }

    /// Have the system ask, on the phone, to download the two languages. `error` is empty once they are there.
    public static func download(from: String, to: String, completion: @escaping (_ error: String) -> Void) {
        guard #available(iOS 26.0, *) else { return completion("Translation needs iOS 26.") }
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        guard UIApplication.shared.applicationState == .active,
              let root = scenes.flatMap(\.windows).first(where: \.isKeyWindow)?.rootViewController else {
            return completion("Open the app on the phone first.")
        }
        endDownload()
        let view = DownloadView(configuration: .init(source: .init(identifier: from), target: .init(identifier: to))) { error in
            endDownload()
            completion(error)
        }
        let host = UIHostingController(rootView: view)
        host.view.isUserInteractionEnabled = false
        host.view.backgroundColor = .clear
        root.addChild(host)
        root.view.addSubview(host.view)
        host.didMove(toParent: root)
        downloadHost = host
    }

    private static func endDownload() {
        downloadHost?.willMove(toParent: nil)
        downloadHost?.view.removeFromSuperview()
        downloadHost?.removeFromParent()
        downloadHost = nil
    }

    /// Which of the languages the text is in, or "" when it can't tell.
    public static func language(of text: String, among languages: [String]) -> String {
        let recognizer = NLLanguageRecognizer()
        recognizer.languageConstraints = languages.map { NLLanguage($0) }
        recognizer.processString(text)
        return recognizer.dominantLanguage?.rawValue ?? ""
    }
}

/// Nothing to see: only a view's session can have the system offer a download.
@available(iOS 26.0, *)
private struct DownloadView: View {
    let configuration: TranslationSession.Configuration
    let done: (String) -> Void

    var body: some View {
        Color.clear.translationTask(configuration) { session in
            do {
                try await session.prepareTranslation()
                done("")
            } catch {
                done(error.localizedDescription)
            }
        }
    }
}
