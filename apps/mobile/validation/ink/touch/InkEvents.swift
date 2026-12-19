import XCTest

final class InkEvents: XCTestCase {
  func testShortStrokes() {
    continueAfterFailure = false
    let app = XCUIApplication(bundleIdentifier: "com.txiong.tau.inklab")
    app.activate()
    XCTAssertTrue(app.wait(for: .runningForeground, timeout: 15))
    func point(_ x: Double, _ y: Double) -> XCUICoordinate {
      app.coordinate(withNormalizedOffset: CGVector(dx: x, dy: y))
    }
    for i in 0..<12 {
      let x = 0.16 + Double(i) * 0.06
      point(x, 0.39).tap()
      point(x, 0.48).press(
        forDuration: 0.025, thenDragTo: point(x + 0.025, 0.565),
        withVelocity: .fast, thenHoldForDuration: 0)
    }
  }
}
