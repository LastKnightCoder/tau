import XCTest

final class InkEvents: XCTestCase {
  func testLandscape() {
    continueAfterFailure = false
    let app = XCUIApplication(bundleIdentifier: "com.txiong.tau.inklab")
    app.activate()
    XCTAssertTrue(app.wait(for: .runningForeground, timeout: 15))
    defer { XCUIDevice.shared.orientation = .portrait }
    XCUIDevice.shared.orientation = .landscapeLeft
    let rotated = expectation(
      for: NSPredicate { _, _ in
        guard app.state == .runningForeground else { return false }
        return app.frame.width > app.frame.height
      }, evaluatedWith: app)
    wait(for: [rotated], timeout: 15)
    XCTAssertEqual(app.state, .runningForeground)
    let capture = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
    capture.name = "ink-landscape"
    capture.lifetime = .keepAlways
    add(capture)
  }

  func testResume() {
    continueAfterFailure = false
    let app = XCUIApplication(bundleIdentifier: "com.txiong.tau.inklab")
    app.activate()
    XCTAssertTrue(app.wait(for: .runningForeground, timeout: 10))
    XCUIDevice.shared.press(.home)
    XCTAssertTrue(app.wait(for: .runningBackground, timeout: 10))
    app.activate()
    XCTAssertTrue(app.wait(for: .runningForeground, timeout: 10))
  }

  func testPageCorners() {
    continueAfterFailure = false
    let app = XCUIApplication(bundleIdentifier: "com.txiong.tau.inklab")
    app.activate()
    XCTAssertTrue(app.wait(for: .runningForeground, timeout: 15))
    XCTAssertFalse(pageAnchors.isEmpty)
    for anchor in pageAnchors {
      app.coordinate(withNormalizedOffset: anchor).tap()
    }
  }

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

  func testConsecutive() {
    continueAfterFailure = false
    let app = XCUIApplication(bundleIdentifier: "com.txiong.tau.inklab")
    app.activate()
    XCTAssertTrue(app.wait(for: .runningForeground, timeout: 15))
    for i in 0..<6 {
      let point = app.coordinate(
        withNormalizedOffset: CGVector(dx: 0.2 + Double(i) * 0.1, dy: 0.45))
      point.doubleTap()
    }
  }

  func testConcurrentTouches() {
    continueAfterFailure = false
    let app = XCUIApplication(bundleIdentifier: "com.txiong.tau.inklab")
    app.activate()
    XCTAssertTrue(app.wait(for: .runningForeground, timeout: 15))
    app.pinch(withScale: 1.6, velocity: 1)
    app.coordinate(withNormalizedOffset: CGVector(dx: 0.25, dy: 0.4)).tap()
  }

  func testEraserGesture() {
    eraseGesture(checkBoundary: false)
  }

  func testEraserReentry() {
    continueAfterFailure = false
    let app = XCUIApplication(bundleIdentifier: "com.txiong.tau.inklab")
    app.activate()
    XCTAssertTrue(app.wait(for: .runningForeground, timeout: 15))
    let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.435, dy: 0.5))
    let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.565, dy: 0.5))
    start.press(forDuration: 0.035, thenDragTo: end, withVelocity: .slow, thenHoldForDuration: 0)
    app.coordinate(withNormalizedOffset: toolPosition).tap()
    app.rotate(2 * .pi, withVelocity: 3)
  }

  func testEraserBoundary() {
    eraseGesture(checkBoundary: true)
  }

  private func eraseGesture(checkBoundary: Bool) {
    continueAfterFailure = false
    let app = XCUIApplication(bundleIdentifier: "com.txiong.tau.inklab")
    app.activate()
    XCTAssertTrue(app.wait(for: .runningForeground, timeout: 15))
    func drag(_ x: Double, _ y: Double, _ dx: Double, _ dy: Double) {
      let start = app.coordinate(withNormalizedOffset: CGVector(dx: x, dy: y))
      let end = app.coordinate(withNormalizedOffset: CGVector(dx: dx, dy: dy))
      start.press(
        forDuration: 0.035, thenDragTo: end, withVelocity: .default, thenHoldForDuration: 0)
    }
    drag(0.22, 0.45, 0.78, 0.45)
    app.coordinate(withNormalizedOffset: toolPosition).tap()
    drag(0.50, 0.37, 0.50, 0.53)
    if checkBoundary {
      drag(0.32, 0.45, 0.01, 0.45)
      app.coordinate(withNormalizedOffset: CGVector(dx: 0.69, dy: 0.45)).tap()
    }
  }
}
