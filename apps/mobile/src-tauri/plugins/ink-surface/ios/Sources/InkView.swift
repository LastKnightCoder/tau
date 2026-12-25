import Tauri
import UIKit
import WebKit

struct InkLayout: Decodable {
  let epoch: Int
  let occlusion: [CGFloat]?
  let x, y, width, height, units: CGFloat
  let mode, curve: UInt32
  let size, response, beta: Float
  let rgb: Int
  let alpha: CGFloat
  let refine, checkShortLine: Bool
  let enabled: Bool
}

private extension InkTrace {
  func draw(_ ctx: CGContext, width: CGFloat) {
    ctx.saveGState()
    let ratio = width / spec.units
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
  private var current: InkTrace?
  private var pending: [InkTrace] = []

  override init(frame: CGRect) {
    super.init(frame: frame)
    isMultipleTouchEnabled = true
    isExclusiveTouch = true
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
    cancel()
    pending.removeAll()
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
    if superview !== parent { parent.insertSubview(self, aboveSubview: web) }
    if spec?.epoch != layout.epoch { cancel() }
    let bounds = web.bounds
    let area = CGRect(
      x: layout.x * bounds.width, y: layout.y * bounds.height,
      width: layout.width * bounds.width, height: layout.height * bounds.height)
    frame = web.convert(area, to: parent)
    spec = layout
    isUserInteractionEnabled = false
    isHidden = !layout.enabled && pending.isEmpty
    setNeedsDisplay()
  }

  private var controls: [CGRect] {
    guard let boxes = spec?.occlusion, boxes.count.isMultiple(of: 4) else { return [] }
    return stride(from: 0, to: boxes.count, by: 4).map { i in
      CGRect(x: boxes[i] * bounds.width, y: boxes[i+1] * bounds.height,
             width: boxes[i+2] * bounds.width, height: boxes[i+3] * bounds.height)
    }
  }

  func acceptsPencil(_ touch: UITouch) -> Bool {
    let point = touch.preciseLocation(in: self)
    return spec?.enabled == true && touch.type == .pencil && bounds.contains(point)
      && !controls.contains { $0.contains(point) }
  }

  override func draw(_ rect: CGRect) {
    guard let ctx = UIGraphicsGetCurrentContext() else { return }
    for control in controls {
      ctx.addRect(bounds)
      ctx.addRect(control)
      ctx.clip(using: .evenOdd)
    }
    for stroke in pending { stroke.draw(ctx, width: bounds.width) }
    current?.draw(ctx, width: bounds.width)
  }

  @objc private func background() { cancel() }

  private func cancel() {
    guard let trace = current else { return }
    channel?.send(["kind": "cancel", "epoch": trace.spec.epoch, "id": trace.id] as JsonObject)
    current = nil
    owner = nil
    setNeedsDisplay()
  }

  private func append(_ rows: [Float]) -> Bool {
    guard let trace = current else { return false }
    let offset = trace.cooked.count
    guard trace.append(rows) else {
      cancel()
      channel?.send(["kind": "error", "id": trace.id, "epoch": trace.spec.epoch] as JsonObject)
      return false
    }
    if trace.spec.alpha < 1 && !trace.spec.refine && trace.cooked.count > offset {
      setNeedsDisplay(trace.markerBounds(from: offset, width: bounds.width))
    } else {
      setNeedsDisplay()
    }
    return true
  }

  private func finish() {
    guard let trace = current, !trace.raw.isEmpty else {
      cancel()
      return
    }
    trace.finishLine()
    owner = nil
    current = nil
    pending.append(trace)
    setNeedsDisplay()
    channel?.send([
      "kind": "stroke", "epoch": trace.spec.epoch, "id": trace.id, "raw": trace.raw
    ] as JsonObject)
  }

  func acknowledge(id: Int) {
    guard let index = pending.firstIndex(where: { $0.id == id }) else { return }
    pending.remove(at: index)
    if spec?.enabled == false && pending.isEmpty { isHidden = true }
    setNeedsDisplay()
  }

  private func sample(_ touch: UITouch, event: UIEvent?) {
    guard let trace = current, bounds.width > 0 else { return }
    let ratio = trace.spec.units / bounds.width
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

  override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
    guard owner == nil, let spec, spec.enabled, let channel,
          let touch = touches.first(where: acceptsPencil) else { return }
    sequence += 1
    owner = touch
    current = InkTrace(id: sequence, layout: spec, start: touch.timestamp)
    channel.send(["kind": "begin", "epoch": spec.epoch, "id": sequence] as JsonObject)
    sample(touch, event: event)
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
    if let touch = owner, touches.contains(touch) { cancel() }
  }
}
