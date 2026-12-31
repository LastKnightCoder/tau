import Foundation

/// 一次系统唤醒只交给原宿主一次。超时、回前台和插件回执可能同时到达。
final class ReplicaRefresh {
  let id = UUID().uuidString
  let owner: String
  let deadline: Date
  private var sent = false
  private var claimed = false
  private(set) var handedOff = false
  private var completion: ((Bool) -> Void)?

  init(owner: String, deadline: Date, completion: @escaping (Bool) -> Void) {
    self.owner = owner
    self.deadline = deadline
    self.completion = completion
  }

  func dispatchIfNeeded() -> Bool {
    guard !sent, completion != nil else { return false }
    sent = true
    return true
  }

  func claim(_ key: String, now: Date) -> Double {
    guard sent, !claimed, completion != nil, id == key, now < deadline else { return 0 }
    claimed = true
    return deadline.timeIntervalSince1970 * 1000
  }

  func finish(_ key: String, outcome: String, now: Date) {
    guard claimed, id == key else { return }
    complete(now < deadline && (outcome == "done" || outcome == "idle"))
  }

  func handoff(owner: String, now: Date) -> Bool {
    guard claimed, completion != nil, self.owner == owner, now < deadline else { return false }
    // 系统任务到此结束，前台继续的收发还没有确认成功。
    handedOff = true
    complete(false)
    return true
  }

  func cancel() { complete(false) }

  private func complete(_ success: Bool) {
    let callback = completion
    completion = nil
    callback?(success)
  }
}
