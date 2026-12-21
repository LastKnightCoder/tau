import Tauri
import UIKit
import WebKit

private struct Action: Decodable {
  let action: String
  let packet: String?
  let onEvent: Channel?
  let layout: InkLayout?
  let id: Int?
  let accepted: Bool?
  let rows: [Float]?
  let samples: Data?
  let batch: Int?
  let phase: String?
  let source: String?
  let pdf: String?
  let number: Int?
}

final class InkSurfacePlugin: Plugin {
  private weak var web: WKWebView?
  private lazy var meter = FrameMeter()
  private lazy var ink = InkView(frame: .zero)

  override func load(webview: WKWebView) {
    self.web = webview
  }

  @objc public func update(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(Action.self)
    let rows: [Float]
    if let samples = args.samples {
      guard args.rows == nil, !samples.isEmpty, samples.count <= 4096 * 16,
        samples.count % 16 == 0, args.source == nil,
        args.action == "simulate" || args.action == "probe"
      else { return invoke.reject("无效的合成输入") }
      // iOS 的 Float 为小端，先拷贝到已对齐的数组再交给采样入口。
      var decoded = [Float](repeating: 0, count: samples.count / MemoryLayout<Float>.size)
      _ = decoded.withUnsafeMutableBytes { samples.copyBytes(to: $0) }
      rows = decoded
    } else {
      rows = args.rows ?? []
    }
    if args.action == "exportInk" {
      guard let packet = args.packet, packet.hasPrefix("tauink1."), packet.utf8.count <= 34 * 1024 * 1024 else {
        return invoke.reject("交换稿无效")
      }
      DispatchQueue.global(qos: .userInitiated).async {
        let path = FileManager.default.temporaryDirectory
          .appendingPathComponent("ink-" + UUID().uuidString + ".tauink")
        do {
          try Data(packet.utf8).write(to: path, options: .atomic)
        } catch {
          return invoke.reject("交换稿保存失败")
        }
        DispatchQueue.main.async {
          guard let web = self.web, let root = web.window?.rootViewController,
            root.presentedViewController == nil else {
            try? FileManager.default.removeItem(at: path)
            return invoke.reject("页面不可用")
          }
          let share = UIActivityViewController(activityItems: [path], applicationActivities: nil)
          share.popoverPresentationController?.sourceView = web
          share.popoverPresentationController?.sourceRect = CGRect(
            x: web.bounds.midX, y: web.bounds.midY, width: 1, height: 1)
          share.completionWithItemsHandler = { _, done, _, _ in
            try? FileManager.default.removeItem(at: path)
            if done { invoke.resolve(["saved": true] as JsonObject) }
            else { invoke.reject("已取消保存") }
          }
          root.present(share, animated: true)
        }
      }
      return
    }
    if args.action == "pdf" {
      DispatchQueue.global(qos: .userInitiated).async {
        guard let result = renderWorksheet(args.pdf ?? "", number: args.number ?? 0) else {
          return invoke.reject("练习纸无法读取")
        }
        invoke.resolve(result)
      }
      return
    }
    DispatchQueue.main.async {
      guard let web = self.web else { return invoke.reject("WebView 不可用") }
      switch args.action {
      case "connect":
        guard let channel = args.onEvent else { return invoke.reject("缺少输入通道") }
        return invoke.resolve(self.ink.connect(channel))
      case "layout":
        guard let layout = args.layout else { return invoke.reject("缺少画布位置") }
        self.ink.configure(layout, in: web)
      case "ack":
        guard let id = args.id else { return invoke.reject("缺少笔迹编号") }
        self.ink.acknowledge(id: id, accepted: args.accepted == true)
      case "simulate":
        guard
          let id = self.ink.simulate(
            rows, batch: args.batch ?? 16, phase: args.phase ?? "complete",
            source: args.source ?? "synthetic")
        else {
          return invoke.reject("未接收样本")
        }
        return invoke.resolve(["id": id] as JsonObject)
      case "watch":
        self.meter.onFrame = { [weak self] time in self?.ink.advance(time) }
        self.meter.start()
        return invoke.resolve(self.meter.metrics())
      case "frames": return invoke.resolve(self.meter.metrics())
      case "unwatch":
        self.meter.stop()
        return invoke.resolve(self.meter.metrics())
      case "metrics": return invoke.resolve(self.ink.metrics)
      case "snapshot":
        do {
          let url = try FileManager.default.url(
            for: .documentDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
          let data = UIGraphicsImageRenderer(bounds: web.bounds).pngData { _ in
            web.drawHierarchy(in: web.bounds, afterScreenUpdates: true)
            if self.ink.superview != nil && !self.ink.isHidden {
              self.ink.drawHierarchy(
                in: self.ink.convert(self.ink.bounds, to: web), afterScreenUpdates: true)
            }
          }
          try data.write(to: url.appendingPathComponent("evidence.png"), options: .atomic)
        } catch { return invoke.reject("无法回收测试画面") }
      case "probe":
        return invoke.resolve(
          [
            "platform": "ios", "view": true, "received": rows.count,
            "clockMs": CACurrentMediaTime() * 1000,
          ] as JsonObject)
      default: return invoke.reject("未知动作")
      }
      invoke.resolve(["platform": "ios", "view": true] as JsonObject)
    }
  }
}

@_cdecl("init_plugin_ink_surface")
func initPlugin() -> Plugin {
  InkSurfacePlugin()
}
