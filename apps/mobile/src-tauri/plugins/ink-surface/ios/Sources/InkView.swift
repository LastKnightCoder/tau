import InkABI
import Tauri
import UIKit
import WebKit

struct InkLayout: Decodable {
  let epoch, turn: Int
  let cos, sin: CGFloat
  let pdfPage: Bool
  let passFingers: Bool?
  let occlusion: [CGFloat]?
  let x, y, width, height, originX, originY, units: CGFloat
  let mode, curve: UInt32
  let size, response, beta: Float
  let rgb: Int
  let alpha: CGFloat
  let refine, checkShortLine: Bool
  let viewPreview: Bool
  let enabled, penOnly, erasing, pagePreview, tiledPreview, directPreview, releaseGeometry: Bool
}

private final class Trace {
  let id: Int
  let spec: InkLayout
  let source: String
  let start: TimeInterval
  private var path = CGMutablePath()
  private var tail: CGMutablePath?
  private var points: [Float] = []
  var raw: [Float] = []
  var cooked: [Float] = []
  var capacityBytes: Int { (raw.capacity + cooked.capacity + points.capacity) * MemoryLayout<Float>.stride }
  var previewOffset = 0
  var batches = 0
  var filterUs = 0.0
  var estimatedForce = 0
  var estimatedLocation = 0
  var peakPressure: Float = -1
  var maxStepSquared: Float = 0
  var maxReturnSquared: Float = 0
  private var previousStep: SIMD2<Float>?

  func noteStep(_ step: SIMD2<Float>) {
    let length = step.x * step.x + step.y * step.y
    maxStepSquared = max(maxStepSquared, length)
    if let previousStep {
      let residual = step + previousStep
      if residual.x * residual.x + residual.y * residual.y <= 1 {
        maxReturnSquared = max(maxReturnSquared, length)
      }
    }
    previousStep = step
  }

  init(id: Int, layout: InkLayout, source: String, start: TimeInterval) {
    self.id = id
    self.spec = layout
    self.source = source
    self.start = start
  }

  func append(_ input: [Float]) -> Bool {
    if input.isEmpty { return true }
    guard input.count % 4 == 0, raw.count + input.count <= 800_000 else { return false }
    var geometry = input
    let before = CACurrentMediaTime()
    let ok = geometry.withUnsafeMutableBufferPointer { buffer in
      tau_ink_filter(
        buffer.baseAddress, UInt32(buffer.count), raw.isEmpty ? 1 : 0, spec.mode,
        spec.size, spec.response, spec.beta, spec.curve)
    }
    filterUs += (CACurrentMediaTime() - before) * 1_000_000
    guard ok == 1 else { return false }
    batches += 1
    raw.append(contentsOf: input)
    let offset = cooked.count
    cooked.append(contentsOf: geometry)
    if spec.tiledPreview || spec.erasing { return true }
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

  func finishLine() {
    guard spec.checkShortLine, source == "pen", raw.count >= 8, raw[raw.count - 2] == 0 else {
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
    for index in stride(from: offset, to: end, by: 4) {
      let x = CGFloat(rows[index])
      let y = CGFloat(rows[index + 1])
      let r = CGFloat(rows[index + 2]) / 2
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

  func preview(_ channel: Channel?, in web: WKWebView? = nil) {
    if let channel, raw.count > previewOffset {
      let field = spec.tiledPreview ? "cooked" : "raw"
      let rows = Array((spec.tiledPreview ? cooked : raw)[previewOffset...])
      let offset = previewOffset
      previewOffset = raw.count
      if #available(iOS 14.0, *), let web, source == "synthetic", spec.viewPreview,
        spec.tiledPreview
      {
        web.callAsyncJavaScript(
          "window.tauInkPreview?.(epoch,id,sentMs,offset,rows)",
          arguments: [
            "epoch": spec.epoch, "id": id, "sentMs": CACurrentMediaTime() * 1000,
            "offset": offset, "rows": rows,
          ], in: nil, in: .page, completionHandler: nil)
        return
      }
      channel.send(
        [
          "kind": "preview", "epoch": spec.epoch, "id": id, "sentMs": CACurrentMediaTime() * 1000,
          "offset": offset, field: rows,
        ]
          as JsonObject)
    }
  }

  // 荧光笔宽度固定，新增区域包括与前一批衔接的线段。旋转与 PDF 裁切沿用绘制变换。
  func markerBounds(from offset: Int, width: CGFloat) -> CGRect {
    let scale = width / spec.units
    var area = CGRect.null
    for i in stride(from: max(0, offset - 4), to: cooked.count, by: 4) {
      let x = CGFloat(cooked[i]) - spec.originX
      let y = CGFloat(cooked[i + 1]) - spec.originY
      let r = CGFloat(cooked[i + 2]) * scale / 2 + 2
      area = area.union(CGRect(
        x: (x * spec.cos - y * spec.sin) * scale - r,
        y: (x * spec.sin + y * spec.cos) * scale - r, width: 2 * r, height: 2 * r))
    }
    return area.integral
  }

  func draw(_ ctx: CGContext, width: CGFloat, channel: Channel? = nil) {
    if spec.pagePreview {
      if !spec.directPreview { preview(channel) }
      return
    }
    ctx.saveGState()
    let ratio = width / spec.units
    ctx.scaleBy(x: ratio, y: ratio)
    ctx.rotate(by: CGFloat(spec.turn) * .pi / 2)
    ctx.translateBy(x: -spec.originX, y: -spec.originY)
    if spec.erasing {
      defer { ctx.restoreGState() }
      guard let channel, raw.count >= 4 else { return }
      let x = CGFloat(raw[raw.count - 4])
      let y = CGFloat(raw[raw.count - 3])
      let r = CGFloat(spec.size) / 2
      ctx.setStrokeColor(UIColor(red: 0.57, green: 0.27, blue: 0.16, alpha: 0.85).cgColor)
      ctx.setLineWidth(1.3 / ratio)
      ctx.strokeEllipse(in: CGRect(x: x - r, y: y - r, width: 2 * r, height: 2 * r))
      if raw.count > previewOffset {
        let rows = Array(raw[max(0, previewOffset - 4)...])
        previewOffset = raw.count
        channel.send(["kind": "erase", "epoch": spec.epoch, "id": id, "raw": rows] as JsonObject)
      }
      return
    }
    ctx.setFillColor(
      red: CGFloat((spec.rgb >> 16) & 255) / 255, green: CGFloat((spec.rgb >> 8) & 255) / 255,
      blue: CGFloat(spec.rgb & 255) / 255, alpha: spec.alpha)
    ctx.addPath(path)
    if let tail { ctx.addPath(tail) }
    ctx.fillPath()
    ctx.restoreGState()
  }
}

final class InkView: UIView {
  private var channel: Channel?
  private var lastEpoch = -1
  private weak var webView: WKWebView?
  private var spec: InkLayout?
  private var owner: UITouch?
  private var lastPencil = -TimeInterval.infinity
  private var fingerOverlap = false
  private var ignoredFingers = 0
  private var outside = false
  private var exits = 0
  private var returns = 0
  private var lastEnd: TimeInterval?
  private var contacts: [JsonObject] = []
  private var sequence = 0
  private var current: Trace?
  private var playback: [Float]?
  private struct Pending {
    let id: Int
    let overlay: Trace?
  }
  private var pending: [Pending] = []
  private var heldBytes = 0
  private var counters: [String: Int] = [:]

  override init(frame: CGRect) {
    super.init(frame: frame)
    isMultipleTouchEnabled = true
    isExclusiveTouch = true
    isOpaque = false
    backgroundColor = .clear
    clipsToBounds = true
    layer.cornerRadius = 18
    NotificationCenter.default.addObserver(
      self, selector: #selector(background),
      name: UIApplication.willResignActiveNotification, object: nil)
  }

  required init?(coder: NSCoder) { nil }

  var metrics: JsonObject {
    [
      "counters": counters, "pending": pending.count, "heldBytes": heldBytes,
      "active": current != nil, "contacts": contacts,
      "epoch": lastEpoch,
      "rect": [frame.minX, frame.minY, frame.width, frame.height],
    ]
  }

  // 重载后旧页面不会再撤帧。只清理待显示的内容，不补发写入或伪造确认。
  func connect(_ next: Channel) -> JsonObject {
    let retired = pending.count
    channel = nil
    cancel("reloaded")
    if retired > 0 { count("retiredPreviews", retired) }
    pending.removeAll()
    heldBytes = 0
    spec = nil
    isHidden = true
    isUserInteractionEnabled = false
    channel = next
    return ["epoch": lastEpoch, "retired": retired]
  }

  func configure(_ layout: InkLayout, in web: WKWebView) {
    guard let parent = web.superview, layout.units > 0, layout.width > 0, layout.height > 0 else {
      return
    }
    guard layout.epoch > lastEpoch else { return }
    lastEpoch = layout.epoch
    webView = web
    if superview !== parent { parent.insertSubview(self, aboveSubview: web) }
    if spec?.epoch != layout.epoch { cancel("changed") }
    let bounds = web.bounds
    let area = CGRect(
      x: layout.x * bounds.width, y: layout.y * bounds.height,
      width: layout.width * bounds.width, height: layout.height * bounds.height)
    frame = web.convert(area, to: parent)
    layer.cornerRadius = layout.pdfPage || layout.passFingers == true ? 0 : 18
    spec = layout
    isUserInteractionEnabled = layout.enabled && layout.passFingers != true
    isHidden = !layout.enabled && pending.isEmpty
    setNeedsDisplay()
  }

  private var cover: UIBezierPath? {
    guard let box = spec?.occlusion, box.count == 4 else { return nil }
    return UIBezierPath(
      roundedRect: CGRect(
        x: box[0] * bounds.width, y: box[1] * bounds.height,
        width: box[2] * bounds.width, height: box[3] * bounds.height), cornerRadius: 12)
  }

  func acceptsPencil(_ touch: UITouch) -> Bool {
    let point = touch.preciseLocation(in: self)
    return spec?.enabled == true && touch.type == .pencil && bounds.contains(point) && cover?.contains(point) != true
  }

  override func point(inside point: CGPoint, with event: UIEvent?) -> Bool {
    super.point(inside: point, with: event) && cover?.contains(point) != true
  }

  override func draw(_ rect: CGRect) {
    guard let ctx = UIGraphicsGetCurrentContext() else { return }
    if let cover {
      ctx.addRect(bounds)
      ctx.addPath(cover.cgPath)
      ctx.clip(using: .evenOdd)
    }
    for stroke in pending { stroke.overlay?.draw(ctx, width: bounds.width) }
    current?.draw(ctx, width: bounds.width, channel: channel)
    if current != nil || !pending.isEmpty { count("draw") }
  }

  private func count(_ name: String, _ n: Int = 1) { counters[name, default: 0] += n }

  // 只留最近一小段真实触点的时序与计数，诊断不包含坐标或原始笔迹。
  private func endContact(_ reason: String) {
    guard let trace = current, let touch = owner, trace.spec.passFingers != true else { return }
    let elapsed = max(0, touch.timestamp - trace.start)
    let gap = lastEnd.map { (trace.start - $0) * 1000 } ?? -1
    if trace.source == "pen" { lastPencil = touch.timestamp }
    contacts.append([
      "id": trace.id, "source": trace.source, "eraser": trace.spec.erasing,
      "end": reason, "gapMs": gap, "durationMs": elapsed * 1000,
      "points": trace.raw.count / 4, "exits": exits, "returns": returns,
      "fingerOverlap": fingerOverlap, "ignoredFingers": ignoredFingers,
      "maxStep": trace.maxStepSquared.squareRoot(),
      "maxReturn": trace.maxReturnSquared.squareRoot(),
      "peakPressure": trace.peakPressure, "estimatedForce": trace.estimatedForce,
      "estimatedLocation": trace.estimatedLocation,
      "endedOutside": outside, "previewPoints": trace.previewOffset / 4,
    ])
    if contacts.count > 32 { contacts.removeFirst() }
    ignoredFingers = 0
    lastEnd = touch.timestamp
  }

  @objc private func background() { cancel("background") }

  func cancel(_ reason: String) {
    guard current != nil else { return }
    endContact(reason)
    count(reason)
    if let trace = current { count(trace.source + "Interrupted") }
    if playback != nil, let trace = current {
      playback = nil
      channel?.send(["kind": "interrupted", "id": trace.id, "reason": reason] as JsonObject)
    }
    if let trace = current, owner != nil || trace.spec.erasing || trace.spec.pagePreview {
      channel?.send(["kind": "cancel", "epoch": trace.spec.epoch, "id": trace.id] as JsonObject)
    }
    current = nil
    owner = nil
    setNeedsDisplay()
  }

  private func begin(_ source: String, _ time: TimeInterval) -> Bool {
    guard let spec, spec.enabled, channel != nil else { return false }
    if (source == "touch" && (spec.penOnly || current != nil || time - lastPencil < 0.35))
      || (source == "pen" && current?.source == "pen")
    {
      count("ignored")
      return false
    }
    if current != nil { cancel("preempted") }
    if source == "pen" { lastPencil = time }
    sequence += 1
    current = Trace(id: sequence, layout: spec, source: source, start: time)
    if spec.passFingers == true {
      channel?.send(["kind":"begin","epoch":spec.epoch,"id":sequence] as JsonObject)
    }
    outside = false
    exits = 0
    returns = 0
    count(source + "Down")
    count("down")
    return true
  }

  private func append(_ rows: [Float]) -> Bool {
    guard let trace = current else { return false }
    let offset = trace.cooked.count
    guard trace.append(rows) else {
      cancel("invalid")
      channel?.send(["kind": "error", "id": trace.id, "epoch": trace.spec.epoch] as JsonObject)
      return false
    }
    if trace.spec.directPreview {
      trace.preview(channel, in: webView)
    } else if trace.spec.alpha < 1 && !trace.spec.pagePreview && trace.cooked.count > offset {
      setNeedsDisplay(trace.markerBounds(from: offset, width: bounds.width))
    } else {
      setNeedsDisplay()
    }
    return true
  }

  private func finish() {
    guard let trace = current, !trace.raw.isEmpty else {
      cancel("empty")
      return
    }
    trace.finishLine()
    endContact("up")
    if trace.source == "pen" && owner == nil { lastPencil = CACurrentMediaTime() }
    owner = nil
    current = nil
    // 原生不再绘制这一笔时，等待回执只需要笔号。消息仍携带用于校验的完整数据。
    let overlay = trace.spec.directPreview && trace.spec.releaseGeometry ? nil : trace
    pending.append(Pending(id: trace.id, overlay: overlay))
    heldBytes += overlay?.capacityBytes ?? 0
    counters["pendingBytesPeak"] = max(counters["pendingBytesPeak"] ?? 0, heldBytes)
    counters["strokeBytesPeak"] = max(counters["strokeBytesPeak"] ?? 0, trace.capacityBytes)
    count(trace.source + "Up")
    count("up")
    counters["maxPending"] = max(counters["maxPending"] ?? 0, pending.count)
    if !trace.spec.directPreview { setNeedsDisplay() }
    channel?.send(
      [
        "kind": "stroke", "epoch": trace.spec.epoch, "id": trace.id,
        "source": trace.source, "raw": trace.raw, "cooked": trace.cooked,
        "startMs": trace.start * 1000, "upMs": CACurrentMediaTime() * 1000,
        "batches": trace.batches, "filterUs": trace.filterUs,
      ] as JsonObject)
  }

  func acknowledge(id: Int, accepted: Bool) {
    guard let index = pending.firstIndex(where: { $0.id == id }) else {
      count("staleAck")
      return
    }
    let acknowledged = pending.remove(at: index)
    heldBytes -= acknowledged.overlay?.capacityBytes ?? 0
    count(accepted ? "ack" : "rejected")
    if spec?.enabled == false && pending.isEmpty { isHidden = true }
    if let overlay = acknowledged.overlay, !overlay.spec.pagePreview { setNeedsDisplay() }
  }

  private func sample(_ touch: UITouch, event: UIEvent?) {
    guard let trace = current, bounds.width > 0 else { return }
    let ratio = trace.spec.units / bounds.width
    if touch.type == .pencil { lastPencil = touch.timestamp }
    let batch = event?.coalescedTouches(for: touch) ?? []
    var rows: [Float] = []
    func collect(_ sample: UITouch) {
      let point = sample.preciseLocation(in: self)
      let beyond = !bounds.contains(point)
      if outside != beyond {
        if beyond { exits += 1 } else { returns += 1 }
        count(beyond ? "exit" : "reentry")
        outside = beyond
      }
      let p =
        sample.type == .pencil && sample.maximumPossibleForce > 0
        ? min(1, max(0, Float(sample.force / sample.maximumPossibleForce))) : -1
      let elapsed = max(0, Float((sample.timestamp - trace.start) * 1000))
      let x = Float(
        (point.x * trace.spec.cos + point.y * trace.spec.sin) * ratio + trace.spec.originX)
      let y = Float(
        (point.y * trace.spec.cos - point.x * trace.spec.sin) * ratio + trace.spec.originY)
      let last = rows.isEmpty ? trace.raw : rows
      if let time = last.last {
        if elapsed < time {
          count("late")
          return
        }
        if time == elapsed && last[last.count - 4] == x && last[last.count - 3] == y
          && last[last.count - 2] == p
        {
          return
        }
        trace.noteStep(SIMD2(x - last[last.count - 4], y - last[last.count - 3]))
      }
      if sample.type == .pencil {
        trace.peakPressure = max(trace.peakPressure, p)
        let estimated = sample.estimatedProperties
        if estimated.contains(.force) { trace.estimatedForce += 1 }
        if estimated.contains(.location) { trace.estimatedLocation += 1 }
      }
      rows.append(contentsOf: [x, y, p, elapsed])
    }
    for item in batch { collect(item) }
    collect(touch)
    count("coalesced", max(0, rows.count / 4 - 1))
    _ = append(rows)
  }

  override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
    let candidates = touches.sorted { $0.type == .pencil && $1.type != .pencil }
    for touch in candidates {
      let source = touch.type == .pencil ? "pen" : "touch"
      if begin(source, touch.timestamp) {
        owner = touch
        fingerOverlap =
          source == "pen"
          && event?.allTouches?.contains {
            $0.type == .direct && $0.phase != .ended && $0.phase != .cancelled
          } == true
        sample(touch, event: event)
      } else if source == "touch" {
        ignoredFingers += 1
        if current?.source == "pen" { fingerOverlap = true }
      }
    }
  }

  override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent?) {
    guard let touch = owner, touches.contains(touch) else { return }
    sample(touch, event: event)
  }

  override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent?) {
    guard let touch = owner, touches.contains(touch) else { return }
    sample(touch, event: event)
    finish()
  }

  override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent?) {
    if let touch = owner, touches.contains(touch) { cancel("cancelled") }
  }

  func advance(_ time: TimeInterval) {
    guard let rows = playback, let trace = current else { return }
    let elapsed = Float((time - trace.start) * 1000)
    let start = trace.raw.count
    var end = start
    while end < rows.count && rows[end + 3] <= elapsed + 0.05 { end += 4 }
    guard end > start, append(Array(rows[start..<end])) else { return }
    if end == rows.count {
      playback = nil
      finish()
    }
  }

  func simulate(_ rows: [Float], batch: Int, phase: String, source: String) -> Int? {
    if phase == "cancel" {
      cancel("cancelled")
      return sequence
    }
    if phase != "more" && phase != "end" {
      guard begin(source, CACurrentMediaTime()) else { return nil }
    }
    guard let trace = current, batch > 0, batch <= 4096, rows.count % 4 == 0 else { return nil }
    if phase == "paced" {
      guard !rows.isEmpty, rows.count <= 16384 else {
        cancel("invalid")
        return nil
      }
      playback = rows
      // 直送预览与触笔一样立即接收已到期的点，后续批次仍由显示回调驱动。
      if trace.spec.directPreview { advance(trace.start) }
      return trace.id
    }
    for i in stride(from: 0, to: rows.count, by: batch * 4) {
      if !append(Array(rows[i..<min(i + batch * 4, rows.count)])) { return nil }
    }
    if phase == "end" || phase == "complete" { finish() }
    return trace.id
  }
}
