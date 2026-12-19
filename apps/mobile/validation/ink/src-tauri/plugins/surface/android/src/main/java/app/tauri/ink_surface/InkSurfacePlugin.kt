package app.tauri.ink_surface

import android.app.Activity
import android.webkit.WebView
import android.view.WindowInsets
import android.os.Build
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

@TauriPlugin
class InkSurfacePlugin(private val host: Activity) : Plugin(host) {
    private var web: WebView? = null

    override fun load(webView: WebView) {
        web = webView
    }

    @Command
    fun update(invoke: Invoke) {
        host.runOnUiThread {
            val insets = web?.rootWindowInsets
            val density = host.resources.displayMetrics.density
            val bars = if (Build.VERSION.SDK_INT >= 30)
                insets?.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout())
            else null
            invoke.resolve(JSObject().apply {
                put("top", (bars?.top ?: insets?.systemWindowInsetTop ?: 0) / density)
                put("bottom", (bars?.bottom ?: insets?.systemWindowInsetBottom ?: 0) / density)
                put("left", (bars?.left ?: 0) / density)
                put("right", (bars?.right ?: 0) / density)
                put("platform", "android")
                put("view", web != null)
            })
        }
    }
}
