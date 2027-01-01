import InkABI
import UIKit

class InkTrace {
  let id: Int
  let spec: InkLayout
  let start: TimeInterval
  var units: CGFloat
  var pageClip: CGRect?
  var pageId: String?
  private var path = CGMutablePath()
  private var tail: CGMutablePath?
  private(set) var strokeArea = CGRect.null
  private(set) var points: [Float] = []
  var raw: [Float] = []
  var cooked: [Float] = []
  init(id: Int, layout: InkLayout, start: TimeInterval) {
    self.id = id
    self.spec = layout
    self.start = start
    self.units = layout.units
  }

  func filter(_ geometry: inout [Float]) -> Bool {
    geometry.withUnsafeMutableBufferPointer { buffer in
      tau_ink_filter(
        buffer.baseAddress, UInt32(buffer.count), raw.isEmpty ? 1 : 0, spec.mode,
        spec.size, spec.response, spec.beta, spec.curve)
    } == 1
  }

  func append(_ input: [Float], buildPath: Bool = true) -> Bool {
    if input.isEmpty { return true }
    guard input.count % 4 == 0, raw.count + input.count <= 800_000 else { return false }
    var geometry = input
    guard filter(&geometry) else { return false }
    raw.append(contentsOf: input)
    let offset = cooked.count
    cooked.append(contentsOf: geometry)
    if !buildPath { return true }
    if !spec.refine {
      appendPath(cooked, offset, cooked.count, path)
      return true
    }
    let previous = min(4, offset / 4)
    let begin = offset - previous * 4
    let count = cooked.count - begin
    // 与核心每段最多八个绘制点的上限一致，接触期间复用。
    if points.count < count * 8 {
      points = [Float](repeating: 0, count: max(256, count * 8))
    }
    var stable: UInt32 = 0
    let end = cooked.withUnsafeBufferPointer { source in
      points.withUnsafeMutableBufferPointer { dest in
        tau_ink_envelope(
          source.baseAddress?.advanced(by: begin), UInt32(count), UInt32(previous), spec.mode,
          dest.baseAddress, UInt32(dest.count), &stable)
      }
    }
    guard end > 0, stable >= 4, stable <= end else { return false }
    appendPath(points, previous == 0 ? 0 : 4, Int(stable), path)
    let last = CGMutablePath()
    appendPath(points, Int(stable), Int(end), last)
    tail = last
    return true
  }

  // 候选直接用拟合中心线描边，不改变原笔在本线程上的增量滤波状态。
  func fittedShape(zoom: Float) -> InkTrace? {
    var result = [Float](repeating: 0, count: 257 * 4)
    let count = result.withUnsafeMutableBufferPointer { output in
      tau_ink_fit_shape(raw, UInt32(raw.count), zoom, output.baseAddress, UInt32(output.count))
    }
    guard count > 0 else { return nil }
    let shape = InkTrace(id: id, layout: spec, start: start)
    shape.units = units
    shape.pageClip = pageClip
    shape.pageId = pageId
    shape.raw = Array(result.prefix(Int(count)))
    for i in stride(from: 2, to: Int(count), by: 4) { result[i] = spec.size }
    shape.appendPath(result, 0, Int(count), shape.path)
    return shape
  }

  func finishLine() {
    guard spec.checkShortLine, raw.count >= 8, raw[raw.count - 2] == 0 else {
      return
    }
    let end = cooked.count - 4
    guard
      tau_ink_shortened_line(raw, UInt32(raw.count), cooked[end], cooked[end + 1], cooked[end + 2])
        == 1
    else {
      return
    }
    for i in stride(from: 0, to: raw.count, by: 4) {
      cooked[i] = raw[i]
      cooked[i + 1] = raw[i + 1]
    }
    path = CGMutablePath()
    tail = nil
    appendPath(cooked, 0, cooked.count, path)
  }

  private func appendPath(_ rows: [Float], _ offset: Int, _ end: Int, _ path: CGMutablePath) {
    guard offset < end else { return }
    for index in stride(from: offset, to: end, by: 4) {
      let x = CGFloat(rows[index])
      let y = CGFloat(rows[index + 1])
      let r = CGFloat(rows[index + 2]) / 2
      // 切线在相邻两圆的外框内。保留旧笔锋的覆盖范围，收笔修正时一起清掉。
      strokeArea = strokeArea.union(CGRect(x: x - r, y: y - r, width: r * 2, height: r * 2))
      path.move(to: CGPoint(x: x + r, y: y))
      path.addArc(
        center: CGPoint(x: x, y: y), radius: r, startAngle: 0,
        endAngle: 2 * .pi, clockwise: false)
      if index == 0 { continue }
      let px = CGFloat(rows[index - 4])
      let py = CGFloat(rows[index - 3])
      let old = CGFloat(rows[index - 2]) / 2
      let dx = x - px
      let dy = y - py
      let length = hypot(dx, dy)
      guard length > abs(old - r) else { continue }
      let s = (old - r) / length
      let c = sqrt(1 - s * s)
      let ax = (dx * s + dy * c) / length
      let ay = (dy * s - dx * c) / length
      let bx = (dx * s - dy * c) / length
      let by = (dy * s + dx * c) / length
      path.move(to: CGPoint(x: px + ax * old, y: py + ay * old))
      path.addLine(to: CGPoint(x: x + ax * r, y: y + ay * r))
      path.addLine(to: CGPoint(x: x + bx * r, y: y + by * r))
      path.addLine(to: CGPoint(x: px + bx * old, y: py + by * old))
      path.closeSubpath()
    }
  }

  func markerBounds(from offset: Int, width: CGFloat) -> CGRect {
    let scale = width / units
    var area = CGRect.null
    for i in stride(from: max(0, offset - 4), to: cooked.count, by: 4) {
      let x = CGFloat(cooked[i])
      let y = CGFloat(cooked[i + 1])
      let r = CGFloat(cooked[i + 2]) * scale / 2 + 2
      area = area.union(CGRect(
        x: x * scale - r,
        y: y * scale - r, width: 2 * r, height: 2 * r))
    }
    return area.integral
  }

  func fill(_ ctx: CGContext) {
    ctx.setFillColor(
      red: CGFloat((spec.rgb >> 16) & 255) / 255, green: CGFloat((spec.rgb >> 8) & 255) / 255,
      blue: CGFloat(spec.rgb & 255) / 255, alpha: spec.alpha)
    ctx.addPath(path)
    if let tail { ctx.addPath(tail) }
    ctx.fillPath()
  }
}
