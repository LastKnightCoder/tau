import Tauri
import UIKit
import WebKit

struct InkLayout: Decodable {
  let epoch: Int
  let occlusion: [CGFloat]?
  let regions: [CGFloat]?
  let pageIds: [String]?
  let viewportWidth, viewportHeight: CGFloat
  let x, y, width, height, units: CGFloat
  let mode, curve: UInt32
  let size, response, beta: Float
  let rgb: Int
  let alpha: CGFloat
  let refine, checkShortLine: Bool
  let holdToShape: Bool
  let enabled: Bool
}

private extension InkTrace {
  func belongs(to layout: InkLayout) -> Bool {
    guard let pageId else { return layout.regions == nil }
    return layout.pageIds?.contains(pageId) == true
  }

  func displayRect(width: CGFloat) -> CGRect {
    let box = strokeArea
    guard !box.isNull else { return .null }
    let scale = width / units
    return box.applying(CGAffineTransform(scaleX: scale, y: scale))
      .insetBy(dx: -2, dy: -2).integral
  }

  func draw(_ ctx: CGContext, width: CGFloat) {
    ctx.saveGState()
    if let pageClip { ctx.clip(to: pageClip) }
    let ratio = width / units
    ctx.scaleBy(x: ratio, y: ratio)
    fill(ctx)
    ctx.restoreGState()
  }
}

final class InkView: UIView {
  private var channel: Channel?
  private var lastEpoch = -1
  private var spec: InkLayout?
  private var owner: UITouch?
  private var sequence = 0
  private var fingers: [UITouch: Int] = [:]
  private var fingerSequence = 0
  private let maxFingerRadius: CGFloat = 40
  private let metrics = InkInputMetrics()
  private var preparedFill = false
  private var current: InkTrace?
  private var candidate: InkTrace?
  private var holdAnchor: CGPoint?
  private var holdWork: DispatchWorkItem?
  private var pending: [InkTrace] = []

  override init(frame: CGRect) {
    super.init(frame: frame)
    isMultipleTouchEnabled = true
    isOpaque = false
    backgroundColor = .clear
    clipsToBounds = true
    NotificationCenter.default.addObserver(
      self, selector: #selector(background),
      name: UIApplication.willResignActiveNotification, object: nil)
  }

  required init?(coder: NSCoder) { nil }

  deinit { NotificationCenter.default.removeObserver(self) }

  func connect(_ next: Channel) -> JsonObject {
    let retired = pending.count
    channel = nil
    cancelFingers()
    cancel()
    pending.removeAll()
    spec = nil
    isHidden = true
    isUserInteractionEnabled = false
    channel = next
    metrics.start()
    return ["epoch": lastEpoch, "retired": retired]
  }

  func configure(_ layout: InkLayout, in web: WKWebView) {
    guard layout.epoch > lastEpoch else { return }
    lastEpoch = layout.epoch
    guard let parent = web.superview, layout.units > 0, layout.width > 0, layout.height > 0,
          layout.viewportWidth > 0, layout.viewportHeight > 0 else {
      cancelFingers()
      cancel()
      isUserInteractionEnabled = false
      isHidden = true
      return
    }
    if superview !== parent { parent.insertSubview(self, aboveSubview: web) }
    // WKWebView 的外框可能大于网页视口。用归一化时的视口还原触点与纸面的对应位置。
    let scale = web.scrollView.zoomScale
    let width = layout.viewportWidth * scale
    let height = layout.viewportHeight * scale
    let area = CGRect(
      x: layout.x * width, y: layout.y * height,
      width: layout.width * width, height: layout.height * height)
    let next = web.convert(area, to: parent)
    if !layout.enabled || frame != next || current?.belongs(to: layout) == false {
      cancelFingers()
      interrupt()
    }
    frame = next
    spec = layout
    // 由 UIKit 在落笔时确定唯一接收视图，WKWebView 的手势不能中途截走移动和抬笔。
    isUserInteractionEnabled = layout.enabled && channel != nil && !next.isEmpty
    isHidden = !layout.enabled && pending.isEmpty
    if isUserInteractionEnabled { metrics.count(.layouts) }
    setNeedsDisplay()
  }

  private var controls: [CGRect] {
    guard let boxes = spec?.occlusion, boxes.count.isMultiple(of: 4) else { return [] }
    return stride(from: 0, to: boxes.count, by: 4).map { i in
      CGRect(x: boxes[i] * bounds.width, y: boxes[i+1] * bounds.height,
             width: boxes[i+2] * bounds.width, height: boxes[i+3] * bounds.height)
    }
  }

  override func point(inside point: CGPoint, with event: UIEvent?) -> Bool {
    super.point(inside: point, with: event) && !controls.contains { $0.contains(point) }
  }

  override func draw(_ rect: CGRect) {
    guard let ctx = UIGraphicsGetCurrentContext() else { return }
    if !preparedFill {
      preparedFill = true
      // 首次路径填充会触发图形后端初始化，利用工具切换时的空帧完成。
      if current == nil && pending.isEmpty {
        let box = CGRect(x: 1, y: 1, width: 2, height: 2)
        ctx.addEllipse(in: box)
        ctx.fillPath()
        ctx.clear(box.insetBy(dx: -1, dy: -1))
        return
      }
    }
    for control in controls where control.intersects(rect) {
      ctx.addRect(bounds)
      ctx.addRect(control)
      ctx.clip(using: .evenOdd)
    }
    if let spec {
      for stroke in pending where stroke.belongs(to: spec) && stroke.displayRect(width: bounds.width).intersects(rect) {
        stroke.draw(ctx, width: bounds.width)
      }
    }
    if let visible = candidate ?? current, visible.displayRect(width: bounds.width).intersects(rect) {
      visible.draw(ctx, width: bounds.width)
    }
  }

  private func invalidate(_ trace: InkTrace) {
    var rect = trace.displayRect(width: bounds.width).intersection(bounds)
    guard !rect.isEmpty else { return }
    // 在笔画中间裁切会改变边缘抗锯齿，重画与脏区相交的完整笔画。
    var previous: CGRect
    repeat {
      previous = rect
      if let visible = candidate ?? current {
        let box = visible.displayRect(width: bounds.width)
        if rect.intersects(box) { rect = rect.union(box) }
      }
      for stroke in pending {
        let box = stroke.displayRect(width: bounds.width)
        if rect.intersects(box) { rect = rect.union(box) }
      }
      rect = rect.intersection(bounds)
    } while rect != previous
    setNeedsDisplay(rect)
  }

  @objc private func background() {
    cancelFingers()
    interrupt()
  }

  private func interrupt() {
    if current?.pageClip != nil { finish(interrupted: true) } else { cancel() }
  }

  private func clearHold() {
    holdWork?.cancel()
    holdWork = nil
    holdAnchor = nil
    if let shape = candidate {
      candidate = nil
      invalidate(shape)
    }
  }

  private func updateHold(_ trace: InkTrace, _ rows: [Float]) {
    guard trace.spec.holdToShape else { return }
    let zoom = trace.spec.viewportWidth * trace.spec.width / trace.units
    var moved = false
    for i in stride(from: 0, to: rows.count, by: 4) {
      let p = CGPoint(x: CGFloat(rows[i]), y: CGFloat(rows[i + 1]))
      if let anchor = holdAnchor, hypot(p.x - anchor.x, p.y - anchor.y) * zoom <= 3 { continue }
      holdAnchor = p
      moved = true
    }
    guard moved else { return }
    holdWork?.cancel()
    if let shape = candidate {
      candidate = nil
      invalidate(shape)
    }
    guard trace.raw.count >= 8, trace.raw.count <= 4096 * 4 else { return }
    let work = DispatchWorkItem { [weak self, weak trace] in
      guard let self, let trace, self.current === trace,
            let shape = trace.fittedShape(zoom: Float(zoom)) else { return }
      self.candidate = shape
      self.invalidate(trace)
      self.invalidate(shape)
    }
    holdWork = work
    DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(300), execute: work)
  }

  private func cancel() {
    guard let trace = current else { return }
    clearHold()
    metrics.count(.cancelled)
    channel?.send(["kind": "cancel", "epoch": trace.spec.epoch, "id": trace.id] as JsonObject)
    current = nil
    owner = nil
    invalidate(trace)
  }

  private func append(_ rows: [Float]) -> Bool {
    guard let trace = current else { return false }
    guard trace.append(rows) else {
      cancel()
      channel?.send(["kind": "error", "id": trace.id, "epoch": trace.spec.epoch] as JsonObject)
      return false
    }
    updateHold(trace, rows)
    invalidate(trace)
    return true
  }

  private func finish(interrupted: Bool = false) {
    guard let original = current, !original.raw.isEmpty else {
      cancel()
      return
    }
    let shape = interrupted ? nil : candidate
    let trace = shape ?? original
    clearHold()
    if shape == nil { trace.finishLine() }
    owner = nil
    current = nil
    metrics.count(.ended)
    metrics.count(.samples, by: original.raw.count / 4)
    pending.append(trace)
    invalidate(trace)
    let bytes = trace.raw.withUnsafeBytes { Data($0).base64EncodedString() }
    channel?.send([
      "kind": "stroke", "epoch": trace.spec.epoch, "id": trace.id, "rawBytes": bytes,
      "fitted": shape != nil
    ] as JsonObject)
  }

  func acknowledge(id: Int, accepted: Bool) {
    guard let index = pending.firstIndex(where: { $0.id == id }) else { return }
    metrics.count(accepted ? .accepted : .rejected)
    let trace = pending.remove(at: index)
    if spec?.enabled == false && pending.isEmpty { isHidden = true }
    invalidate(trace)
  }

  private func sample(_ touch: UITouch, event: UIEvent?) {
    guard let trace = current, bounds.width > 0 else { return }
    let ratio = trace.units / bounds.width
    let batch = event?.coalescedTouches(for: touch) ?? []
    var rows: [Float] = []
    func collect(_ sample: UITouch) {
      let point = sample.preciseLocation(in: self)
      let p =
        sample.type == .pencil && sample.maximumPossibleForce > 0
        ? min(1, max(0, Float(sample.force / sample.maximumPossibleForce))) : -1
      let elapsed = max(0, Float((sample.timestamp - trace.start) * 1000))
      let x = Float(point.x * ratio)
      let y = Float(point.y * ratio)
      let last = rows.isEmpty ? trace.raw : rows
      if let time = last.last {
        if elapsed < time {
          return
        }
        if time == elapsed && last[last.count - 4] == x && last[last.count - 3] == y
          && last[last.count - 2] == p
        {
          return
        }
      }
      rows.append(contentsOf: [x, y, p, elapsed])
    }
    for item in batch { collect(item) }
    collect(touch)
    _ = append(rows)
  }

  // 手指回传给当前书写界面。按触点分配负编号，避开浏览器指针。
  private func forward(_ touch: UITouch, phase: String) {
    guard let spec, let id = fingers[touch], bounds.width > 0, bounds.height > 0 else { return }
    let p = touch.location(in: self)
    channel?.send([
      "kind": "finger", "epoch": spec.epoch, "id": id, "phase": phase,
      "x": p.x / bounds.width, "y": p.y / bounds.height,
      "diameter": touch.majorRadius * 2, "time": touch.timestamp * 1000,
    ] as JsonObject)
  }

  private func cancelFingers() {
    for touch in fingers.keys { forward(touch, phase: "cancel") }
    fingers.removeAll()
  }

  override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
    guard owner == nil, let spec, spec.enabled, let channel else { return }
    if let touch = touches.first(where: { $0.type == .pencil }) {
      let trace = InkTrace(id: sequence + 1, layout: spec, start: touch.timestamp)
      var region = -1
      if let pages = spec.regions {
        let start = touch.preciseLocation(in: self)
        guard let ids = spec.pageIds, pages.count == ids.count * 5 else { return }
        for i in stride(from: 0, to: pages.count, by: 5) {
          let page = CGRect(x: pages[i] * bounds.width, y: pages[i + 1] * bounds.height,
                            width: pages[i + 2] * bounds.width, height: pages[i + 3] * bounds.height)
          if page.contains(start) && pages[i + 4] > 0 {
            region = i / 5
            trace.pageId = ids[region]
            trace.pageClip = page
            trace.units = pages[i + 4]
            break
          }
        }
        guard region >= 0 else { return }
      }
      cancelFingers()
      sequence += 1
      owner = touch
      current = trace
      metrics.count(.began)
      channel.send(["kind": "begin", "epoch": spec.epoch, "id": sequence, "region": region] as JsonObject)
      sample(touch, event: event)
      return
    }
    for touch in touches where touch.type == .direct && fingers.count < 2 {
      guard touch.majorRadius <= maxFingerRadius else { continue }
      fingerSequence -= 1
      fingers[touch] = fingerSequence
      forward(touch, phase: "down")
    }
  }

  override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent?) {
    if let touch = owner, touches.contains(touch) {
      metrics.count(.moved)
      sample(touch, event: event)
      return
    }
    for touch in touches where fingers[touch] != nil {
      // 手掌边缘初次接触可能很小，识别后撤销预览并立即腾出手势名额。
      if touch.majorRadius > maxFingerRadius {
        forward(touch, phase: "cancel")
        fingers.removeValue(forKey: touch)
      } else {
        forward(touch, phase: "move")
      }
    }
  }

  override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent?) {
    if let touch = owner, touches.contains(touch) {
      sample(touch, event: event)
      finish()
    }
    for touch in touches where fingers[touch] != nil {
      forward(touch, phase: "up")
      fingers.removeValue(forKey: touch)
    }
  }

  override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent?) {
    if let touch = owner, touches.contains(touch) { cancel() }
    for touch in touches where fingers[touch] != nil {
      forward(touch, phase: "cancel")
      fingers.removeValue(forKey: touch)
    }
  }
}
