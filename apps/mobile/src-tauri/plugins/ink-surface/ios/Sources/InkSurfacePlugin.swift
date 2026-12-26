import Tauri
import UIKit
import WebKit

private struct BoardPenAction: Decodable {
  let action: String
  let onEvent: Channel?
  let layout: InkLayout?
  let id: Int?
  let accepted: Bool?
}

final class InkSurfacePlugin: Plugin {
  private weak var web: WKWebView?
  private lazy var ink = InkView(frame: .zero)

  override func load(webview: WKWebView) {
    self.web = webview
  }

  @objc public func update(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(BoardPenAction.self)
    DispatchQueue.main.async {
      guard let web = self.web else { return invoke.reject("画布不可用") }
      switch args.action {
      case "connect":
        guard let channel = args.onEvent else { return invoke.reject("缺少笔输入通道") }
        return invoke.resolve(self.ink.connect(channel))
      case "layout":
        guard let layout = args.layout else { return invoke.reject("缺少输入区域") }
        self.ink.configure(layout, in: web)
      case "ack":
        guard let id = args.id else { return invoke.reject("笔号无效") }
        self.ink.acknowledge(id: id, accepted: args.accepted == true)
      default: return invoke.reject("无效的笔输入操作")
      }
      invoke.resolve()
    }
  }
}

@_cdecl("init_plugin_ink_surface")
func initPlugin() -> Plugin { InkSurfacePlugin() }
