import Tauri
import UIKit
import WebKit

private struct Action: Decodable {
  let action: String
}

final class InkSurfacePlugin: Plugin {
  private weak var web: WKWebView?

  override func load(webview: WKWebView) {
    self.web = webview
  }

  @objc public func update(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(Action.self)
    DispatchQueue.main.async {
      guard let web = self.web else { return invoke.reject("WebView 不可用") }
      if args.action == "snapshot" {
        do {
          let url = try FileManager.default.url(
            for: .documentDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
          let data = UIGraphicsImageRenderer(bounds: web.bounds).pngData { _ in
            web.drawHierarchy(in: web.bounds, afterScreenUpdates: true)
          }
          try data.write(to: url.appendingPathComponent("evidence.png"), options: .atomic)
        } catch { return invoke.reject("无法回收测试画面") }
      }
      invoke.resolve(["platform": "ios", "view": true] as JsonObject)
    }
  }
}

@_cdecl("init_plugin_ink_surface")
func initPlugin() -> Plugin {
  InkSurfacePlugin()
}
