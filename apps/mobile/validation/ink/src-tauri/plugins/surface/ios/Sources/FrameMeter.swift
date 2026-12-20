import Darwin
import Tauri
import UIKit

// 只采样本进程与本机显示回调。WebContent 进程、合成器和屏幕发光不在此口径内。
final class FrameMeter: NSObject {
  var onFrame: ((TimeInterval) -> Void)?
  private var link: CADisplayLink?
  private var previous = 0.0
  private var histogram = [Int: Int]()
  private var longest = 0.0
  private var gaps: [[Double]] = []
  private var interruptions = 0
  private var idleDisabled = false
  private var expiry: Timer?

  override init() {
    super.init()
    NotificationCenter.default.addObserver(
      self, selector: #selector(pause),
      name: UIApplication.willResignActiveNotification, object: nil)
  }

  func start() {
    stop()
    histogram.removeAll(keepingCapacity: true)
    gaps.removeAll(keepingCapacity: true)
    longest = 0
    interruptions = 0
    previous = 0
    let link = CADisplayLink(target: self, selector: #selector(tick(_:)))
    link.add(to: .main, forMode: .common)
    self.link = link
    idleDisabled = UIApplication.shared.isIdleTimerDisabled
    UIApplication.shared.isIdleTimerDisabled = true
    renew()
  }

  private func renew() {
    expiry?.invalidate()
    expiry = Timer.scheduledTimer(withTimeInterval: 75, repeats: false) { [weak self] _ in
      self?.stop()
    }
  }

  func stop() {
    expiry?.invalidate()
    expiry = nil
    guard let link else { return }
    link.invalidate()
    self.link = nil
    UIApplication.shared.isIdleTimerDisabled = idleDisabled
  }

  @objc private func pause() {
    previous = 0
    if link != nil { interruptions += 1 }
  }

  @objc private func tick(_ link: CADisplayLink) {
    let time = link.timestamp
    if previous > 0 && time > previous {
      let dt = (time - previous) * 1000
      longest = max(longest, dt)
      let bucket = min(600000, Int((dt * 10).rounded()))
      if bucket >= 499 && gaps.count < 64 { gaps.append([previous * 1000, dt]) }
      histogram[bucket, default: 0] += 1
    }
    previous = time
    onFrame?(time)
  }

  private func footprint() -> Int64 {
    var info = task_vm_info_data_t()
    var count = mach_msg_type_number_t(
      MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<integer_t>.size)
    let capacity = Int(count)
    let status = withUnsafeMutablePointer(to: &info) { pointer in
      pointer.withMemoryRebound(to: integer_t.self, capacity: capacity) { value in
        task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), value, &count)
      }
    }
    return status == KERN_SUCCESS ? Int64(info.phys_footprint / 1024) : -1
  }

  func metrics() -> JsonObject {
    if link != nil { renew() }
    var heap = malloc_statistics_t()
    malloc_zone_statistics(nil, &heap)
    return [
      "heapBlocks": Int(heap.blocks_in_use),
      "heapKiB": heap.size_in_use / 1024, "reservedKiB": heap.size_allocated / 1024,
      "clockMs": CACurrentMediaTime() * 1000, "gaps": gaps,
      "enabled": link != nil, "memoryKiB": footprint(), "measurement": "phys_footprint",
      "thermal": ProcessInfo.processInfo.thermalState.rawValue,
      "maxHz": UIScreen.main.maximumFramesPerSecond, "interruptions": interruptions,
      "histogram": histogram.map { [$0.key, $0.value] }, "longest": longest,
    ]
  }
}
