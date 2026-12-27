#if FACECLAW_CROWN_PRESS
import XCTest

/** `press(.home)` is the crown press. */
@MainActor
final class CrownPressTests: XCTestCase {
    func testCrownPressComesBackUnlessTheButtonsShow() {
        let app = XCUIApplication()
        app.launch()
        let pad = app.descendants(matching: .any)["pad"]
        XCTAssertTrue(pad.waitForExistence(timeout: 10))
        for _ in 0..<2 {
            XCUIDevice.shared.press(.home)
            _ = app.wait(for: .runningBackground, timeout: 1)
            XCTAssertTrue(app.wait(for: .runningForeground, timeout: 5), "a press should come back to the pad")
            RunLoop.current.run(until: Date().addingTimeInterval(1.5))
        }
        let bottom = pad.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.97))
        bottom.press(forDuration: 0.02, thenDragTo: pad.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)))
        XCTAssertTrue(app.buttons["Apps"].waitForExistence(timeout: 3))
        XCUIDevice.shared.press(.home)
        RunLoop.current.run(until: Date().addingTimeInterval(3))
        XCTAssertNotEqual(app.state, .runningForeground, "with the buttons showing a press should leave")
    }
}
#endif
