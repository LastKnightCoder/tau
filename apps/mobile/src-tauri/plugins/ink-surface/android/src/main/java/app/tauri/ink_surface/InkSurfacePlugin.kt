package app.tauri.ink_surface

import android.app.Activity
import android.webkit.WebView
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Channel
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin

@InvokeArg
class BoardPenAction {
    lateinit var action: String
    var onEvent: Channel? = null
    var layout: InkLayout? = null
    var id = 0
    var accepted = false
}

@TauriPlugin
class InkSurfacePlugin(private val host: Activity) : Plugin(host) {
    private var web: WebView? = null
    private val ink by lazy { InkView(host) }

    override fun load(webView: WebView) {
        web = webView
    }

    @Command
    fun update(invoke: Invoke) {
        val args = try { invoke.parseArgs(BoardPenAction::class.java) } catch (_: Exception) {
            return invoke.reject("输入参数无效")
        }
        host.runOnUiThread {
            try {
                when (args.action) {
                    "connect" -> return@runOnUiThread invoke.resolveObject(ink.connect(requireNotNull(args.onEvent)))
                    "layout" -> ink.configure(requireNotNull(args.layout), requireNotNull(web))
                    "ack" -> ink.acknowledge(args.id, args.accepted)
                    else -> return@runOnUiThread invoke.reject("无效的笔输入操作")
                }
                invoke.resolve()
            } catch (_: Exception) {
                invoke.reject("笔输入视图不可用")
            }
        }
    }
}
