import BackgroundTasks
import Foundation
import Network
import Tauri
import UIKit

@_silgen_name("tau_replica_network")
private func updateNetwork(_ event: UnsafePointer<CChar>, _ id: UnsafePointer<CChar>, _ millis: Int64)

private func network(_ event: String, _ id: String = "", _ millis: Int64 = 0) {
  event.withCString { action in id.withCString { key in updateNetwork(action, key, millis) } }
}

private let refreshIdentifier = "com.txiong.tau-mobile.replica.refresh"

private struct Configuration: Decodable {
  let owner: String
  let enabled: Bool
  let drain: String?
  let realtime: Bool?
}

private struct Claim: Decodable { let id: String }
private struct Finish: Decodable {
  let id: String
  let outcome: String
}

final class ReplicaWorkPlugin: Plugin {
  static let shared = ReplicaWorkPlugin()
  private var configuration: Configuration?
  private var registered = false
  private var scheduled = false
  private var background = false
  private var grace = UIBackgroundTaskIdentifier.invalid
  private var graceToken: String?
  private var graceActive = false
  private var drainUntil = DispatchTime(uptimeNanoseconds: 0)
  private var refresh: ReplicaRefresh?
  private var pathMonitor: NWPathMonitor?

  private override init() {
    super.init()
    // Tauri 初始化插件时注册，不能等 WebView 准备好才登记系统唤醒入口。
    registered = BGTaskScheduler.shared.register(
      forTaskWithIdentifier: refreshIdentifier, using: .main
    ) { [weak self] task in
      guard let self = self else { task.setTaskCompleted(success: false); return }
      self.startRefresh(task)
    }
    let center = NotificationCenter.default
    center.addObserver(self, selector: #selector(enterBackground),
                       name: UIApplication.didEnterBackgroundNotification, object: nil)
    center.addObserver(self, selector: #selector(enterForeground),
                       name: UIApplication.willEnterForegroundNotification, object: nil)
    center.addObserver(self, selector: #selector(refreshConditionsChanged),
                       name: UIApplication.backgroundRefreshStatusDidChangeNotification, object: nil)
    center.addObserver(self, selector: #selector(refreshConditionsChanged),
                       name: .NSProcessInfoPowerStateDidChange, object: nil)
    center.addObserver(self, selector: #selector(protectionChanged),
                       name: UIApplication.protectedDataWillBecomeUnavailableNotification, object: nil)
  }

  @objc func configure(_ invoke: Invoke) throws {
    let next = try invoke.parseArgs(Configuration.self)
    DispatchQueue.main.async {
      if !next.enabled && next.drain == nil {
        if self.configuration?.owner == next.owner {
          self.configuration = nil
          self.stop()
        }
      } else {
        if self.configuration?.owner != next.owner { self.stop() }
        self.configuration = next
        if !next.enabled { self.cancelRefresh() }
        if self.background { self.schedule() }
        if next.drain == nil { self.endGrace() }
      }
      invoke.resolve()
    }
  }

  @objc private func enterBackground() {
    guard !background else { return }
    drainUntil = .now() + 60
    network("background")
    background = true
    schedule()
  }

  @objc private func enterForeground() {
    if let request = refresh, let owner = configuration?.owner,
       let path = pathMonitor?.currentPath, canTransfer(path),
       request.handoff(owner: owner, now: Date()) {
      network("foreground", request.id)
      trigger("handoff", data: ["owner": owner, "id": request.id] as JSObject)
    } else {
      network("foreground")
    }
    background = false
    stop()
  }

  @objc private func protectionChanged() {
    refresh?.cancel()
    if background { expireGrace() }
  }

  private var refreshAllowed: Bool {
    background && configuration?.enabled == true &&
      UIApplication.shared.backgroundRefreshStatus == .available &&
      !ProcessInfo.processInfo.isLowPowerModeEnabled
  }

  private func canTransfer(_ path: NWPath) -> Bool {
    refreshAllowed && UIApplication.shared.isProtectedDataAvailable &&
      path.status == .satisfied && !path.isExpensive && !path.isConstrained &&
      !path.usesInterfaceType(.cellular)
  }

  @objc private func refreshConditionsChanged() {
    DispatchQueue.main.async {
      if self.refreshAllowed { self.schedule() }
      else { self.cancelRefresh() }
    }
  }

  private func stop() {
    endGrace()
    graceToken = nil
    cancelRefresh()
  }

  private func cancelRefresh() {
    scheduled = false
    BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: refreshIdentifier)
    refresh?.cancel()
  }

  private func schedule() {
    guard let config = configuration else { return }
    updateGrace(config)
    guard refreshAllowed, registered, !scheduled else { return }
    let request = BGAppRefreshTaskRequest(identifier: refreshIdentifier)
    request.earliestBeginDate = Date(timeIntervalSinceNow: 15 * 60)
    do {
      try BGTaskScheduler.shared.submit(request)
      scheduled = true
    } catch {
      // 系统拒绝排期时仍由前台按耐久回执恢复。
      scheduled = false
    }
  }

  private func updateGrace(_ config: Configuration) {
    guard let token = config.drain, !token.isEmpty, refresh == nil else { return }
    if graceToken != token {
      endGrace()
      let deadline = drainUntil
      guard DispatchTime.now() < deadline else { return }
      graceToken = token
      grace = UIApplication.shared.beginBackgroundTask(withName: "TauReplica") { [weak self] in
        guard let self = self, self.graceToken == token, self.drainUntil == deadline,
              self.grace != .invalid else { return }
        self.expireGrace()
      }
      if grace == .invalid { return expireGrace() }
    }
    guard grace != .invalid else { return }
    guard UIApplication.shared.isProtectedDataAvailable else { return expireGrace() }
    guard config.enabled, config.realtime == true else { return releaseGraceNetwork() }
    guard !graceActive, DispatchTime.now() < drainUntil else { return }
    graceActive = true
    network("grace", token)
    trigger("grace", data: ["owner": config.owner, "drain": token] as JSObject)
  }

  private func expireGrace() {
    // 到期后，同一后台时段的迟到配置不能重新申请同步网络。
    drainUntil = DispatchTime(uptimeNanoseconds: 0)
    network("expire")
    if let owner = configuration?.owner, let token = graceToken, token == configuration?.drain {
      trigger("expire", data: ["owner": owner, "drain": token] as JSObject)
    }
    endGrace()
  }

  private func endGrace() {
    guard grace != .invalid else { return }
    releaseGraceNetwork()
    let previous = grace
    grace = .invalid
    UIApplication.shared.endBackgroundTask(previous)
  }

  private func releaseGraceNetwork() {
    if graceActive, let token = graceToken {
      network("ungrace", token)
      graceActive = false
    }
  }

  private func startRefresh(_ task: BGTask) {
    guard scheduled, refreshAllowed, let config = configuration, refresh == nil else {
      task.setTaskCompleted(success: false)
      return
    }
    scheduled = false
    let monitor = NWPathMonitor()
    pathMonitor = monitor
    let request = ReplicaRefresh(owner: config.owner, deadline: Date(timeIntervalSinceNow: 25)) {
      [weak self] success in
      monitor.cancel()
      self?.pathMonitor = nil
      task.expirationHandler = nil
      if let current = self?.refresh, !current.handedOff {
        network("finish", current.id)
        if !success { self?.trigger("cancel", data: ["id": current.id] as JSObject) }
      }
      self?.refresh = nil
      task.setTaskCompleted(success: success)
    }
    refresh = request
    schedule()
    task.expirationHandler = { [weak request] in
      if Thread.isMainThread { request?.cancel() }
      else { DispatchQueue.main.async { request?.cancel() } }
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + 25) { [weak request] in request?.cancel() }
    guard grace == .invalid, UIApplication.shared.isProtectedDataAvailable else {
      request.cancel()
      return
    }
    monitor.pathUpdateHandler = { [weak self, weak request] path in
      guard let self = self, let request = request, self.refresh === request else { return }
      guard self.canTransfer(path) else {
        request.cancel()
        return
      }
      if request.dispatchIfNeeded() {
        self.trigger("run", data: ["owner": request.owner, "id": request.id, "upload": false] as JSObject)
      }
    }
    monitor.start(queue: .main)
  }

  @objc func claim(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(Claim.self)
    DispatchQueue.main.async {
      guard let request = self.refresh, request.id == args.id else {
        invoke.resolve(0)
        return
      }
      guard let path = self.pathMonitor?.currentPath, self.canTransfer(path) else {
        request.cancel()
        invoke.resolve(0)
        return
      }
      let deadline = request.claim(args.id, now: Date())
      if deadline > 0 { network("claim", args.id, Int64(request.deadline.timeIntervalSinceNow * 1000)) }
      invoke.resolve(deadline)
    }
  }

  @objc func finish(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(Finish.self)
    DispatchQueue.main.async {
      self.refresh?.finish(args.id, outcome: args.outcome, now: Date())
      invoke.resolve()
    }
  }
}

@_cdecl("init_plugin_replica_work")
func initPlugin() -> Plugin {
  ReplicaWorkPlugin.shared
}
