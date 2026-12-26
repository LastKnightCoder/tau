import Foundation

// 开发设备按次启用，只存聚合计数，不采集位置、压力、笔迹或文档标识。
final class InkInputMetrics {
  enum Event: String {
    case layouts, began, moved, ended, cancelled, samples, accepted, rejected
  }

  private var counts: [String: Int] = [:]
  private var destination: URL?
  private var scheduled = false
  private let writer = DispatchQueue(label: "tau.whiteboard.input.metrics", qos: .utility)

  func start() {
    let files = FileManager.default
    guard let cache = files.urls(for: .cachesDirectory, in: .userDomainMask).first else { return }
    let flag = cache.appendingPathComponent("whiteboard-input.once")
    guard (try? files.removeItem(at: flag)) != nil else { return }
    destination = cache.appendingPathComponent("whiteboard-input.json")
    counts = [:]
  }

  func count(_ event: Event, by amount: Int = 1) {
    guard let url = destination else { return }
    counts[event.rawValue, default: 0] += amount
    guard !scheduled else { return }
    scheduled = true
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in
      guard let self else { return }
      self.scheduled = false
      let snapshot = self.counts
      if snapshot[Event.began.rawValue, default: 0] >= 64 { self.destination = nil }
      self.writer.async {
        try? JSONEncoder().encode(snapshot).write(to: url, options: .atomic)
      }
    }
  }
}
