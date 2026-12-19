package app.tauri.ink_surface

import android.app.Activity
import android.graphics.Bitmap
import android.graphics.Rect
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.view.PixelCopy
import android.webkit.WebView
import app.tauri.plugin.Invoke
import java.io.File

// 只从验证 Activity 自己的 Window 取 WebView 对应区域，不请求系统录屏或外部存储权限。
fun capturePage(host: Activity, page: WebView, invoke: Invoke) {
    if (Build.VERSION.SDK_INT < 26 || !page.isShown || page.width <= 0 || page.height <= 0) {
        invoke.reject("当前窗口不支持应用内取证")
        return
    }
    val point = IntArray(2)
    page.getLocationInWindow(point)
    val area = Rect(point[0], point[1], point[0]+page.width, point[1]+page.height)
    val raster = Bitmap.createBitmap(page.width, page.height, Bitmap.Config.ARGB_8888)
    PixelCopy.request(host.window,area,raster,{ status ->
        if (status != PixelCopy.SUCCESS) {
            raster.recycle()
            invoke.reject("验证窗口尚无可用画面")
        } else {
            kotlin.concurrent.thread {
                try {
                    val output = File(host.filesDir,"evidence.png")
                    val temp = File(host.filesDir,"evidence.pending")
                    temp.outputStream().use { check(raster.compress(Bitmap.CompressFormat.PNG,100,it)) }
                    check(temp.renameTo(output))
                    invoke.resolveObject(mapOf("captured" to true))
                } catch (_: Exception) {
                    invoke.reject("无法写入应用内画面")
                } finally {
                    raster.recycle()
                }
            }
        }
    }, Handler(Looper.getMainLooper()))
}
