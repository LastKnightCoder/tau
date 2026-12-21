package app.tauri.ink_surface

import android.app.Activity
import android.content.Intent
import androidx.activity.result.ActivityResult
import app.tauri.annotation.ActivityCallback
import android.webkit.WebView
import android.view.WindowInsets
import android.os.Build
import android.os.Debug
import android.os.Looper
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.plugin.Channel
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.util.concurrent.ForkJoinPool

@InvokeArg
class Action {
    lateinit var action: String
    var packet: String? = null
    var pdf = ""
    var number = 0
    var onEvent: Channel? = null
    var layout: InkLayout? = null
    var id = 0
    var accepted = false
    var observe = false
    var startup = false
    var catchUp = false
    var rows = floatArrayOf()
    var batch = 16
    var phase = "complete"
    var source = "synthetic"
}

@TauriPlugin
class InkSurfacePlugin(private val host: Activity) : Plugin(host) {
    private var web: WebView? = null
    private val ink by lazy { InkView(host) }
    private val meter by lazy { FrameMeter(ink, host.window) }

    @ActivityCallback
    fun saveExchange(invoke: Invoke, result: ActivityResult) {
        val uri = result.data?.data
        if (result.resultCode != Activity.RESULT_OK || uri == null) return invoke.reject("已取消保存")
        kotlin.concurrent.thread {
            try {
                val packet = requireNotNull(invoke.parseArgs(Action::class.java).packet)
                requireNotNull(host.contentResolver.openOutputStream(uri, "wt")).use {
                    it.write(packet.toByteArray(Charsets.UTF_8))
                }
                invoke.resolveObject(mapOf("saved" to true))
            } catch (_: Exception) {
                invoke.reject("交换稿保存失败")
            }
        }
    }

    private fun sendMeasurements(invoke: Invoke) {
        val snapshot = meter.snapshot()
        ForkJoinPool.commonPool().execute {
            try {
                val start = System.nanoTime()
                snapshot["memoryKiB"] = Debug.getPss()
                snapshot["pss"] = mapOf(
                    "start" to start/1000000.0, "end" to System.nanoTime()/1000000.0,
                    "main" to (Looper.myLooper() == Looper.getMainLooper())
                )
                invoke.resolveObject(snapshot)
            } catch (_: Exception) {
                invoke.reject("显示和内存采样失败")
            }
        }
    }

    override fun load(webView: WebView) {
        web = webView
        webView.setOnTouchListener { _, event -> ink.onWebTouch(webView, event) }
    }

    @Command
    fun update(invoke: Invoke) {
        val entered = System.nanoTime()
        val args = try { invoke.parseArgs(Action::class.java) } catch (_: Exception) {
            invoke.reject("无效输入")
            return
        }
        if (args.action == "pdf") {
            kotlin.concurrent.thread {
                try {
                    invoke.resolveObject(renderWorksheet(host,args.pdf,args.number))
                } catch (_: Exception) {
                    invoke.reject("练习纸无法读取")
                }
            }
            return
        }
        host.runOnUiThread {
            val page = web ?: return@runOnUiThread invoke.reject("页面不可用")
            try {
                when (args.action) {
                    "exportInk" -> {
                        val data = args.packet ?: return@runOnUiThread invoke.reject("缺少交换稿")
                        if (data.length > 34 * 1024 * 1024 || !data.startsWith("tauink1."))
                            return@runOnUiThread invoke.reject("交换稿无效")
                        val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
                            addCategory(Intent.CATEGORY_OPENABLE)
                            type = "application/octet-stream"
                            putExtra(Intent.EXTRA_TITLE, "ink-lab.tauink")
                        }
                        startActivityForResult(invoke, intent, "saveExchange")
                        return@runOnUiThread
                    }
                    "connect" -> return@runOnUiThread invoke.resolveObject(ink.connect(requireNotNull(args.onEvent)))
                    "layout" -> ink.configure(requireNotNull(args.layout), page)
                    "ack" -> {
                        val applied = System.nanoTime()
                        ink.acknowledge(args.id, args.accepted)
                        return@runOnUiThread invoke.resolveObject(mapOf(
                            "entered" to entered/1000000.0,
                            "applied" to applied/1000000.0,
                            "finished" to System.nanoTime()/1000000.0
                        ))
                    }
                    "snapshot" -> return@runOnUiThread capturePage(host,page,invoke)
                    "watch" -> {
                        meter.start(args.observe, args.catchUp, args.startup)
                        return@runOnUiThread sendMeasurements(invoke)
                    }
                    "frames" -> return@runOnUiThread sendMeasurements(invoke)
                    "unwatch" -> {
                        meter.stop()
                        return@runOnUiThread sendMeasurements(invoke)
                    }
                    "metrics" -> return@runOnUiThread invoke.resolveObject(ink.metrics())
                    "simulate" -> {
                        val id = ink.simulate(args.rows, args.batch, args.phase, args.source)
                            ?: return@runOnUiThread invoke.reject("未接收样本")
                        return@runOnUiThread invoke.resolveObject(mapOf("id" to id))
                    }
                    "probe" -> Unit
                    else -> return@runOnUiThread invoke.reject("未知动作")
                }
            } catch (_: Exception) {
                return@runOnUiThread invoke.reject("原生操作失败")
            }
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
                if (args.action == "probe") put("clockMs", System.nanoTime()/1000000.0)
                put("platform", "android")
                put("view", web != null)
            })
        }
    }
}
