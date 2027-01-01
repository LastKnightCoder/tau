package com.txiong.tau_mobile

import android.content.ContentResolver
import android.content.Intent
import android.content.pm.ActivityInfo
import android.graphics.Bitmap
import android.net.Uri
import android.os.Bundle
import android.provider.OpenableColumns
import android.provider.Settings
import android.view.WindowManager
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.webkit.ServiceWorkerClientCompat
import androidx.webkit.ServiceWorkerControllerCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.io.File
import java.io.FilterInputStream
import java.io.InputStream
import java.io.OutputStream
import java.lang.ref.WeakReference
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.UUID
import kotlin.math.max
import org.json.JSONArray
import org.json.JSONObject

// 与 Rust 侧 incoming_file::MAX_BYTES 一致：复制到略超上限即停，超限由 Rust 统一报错
private const val INCOMING_MAX_BYTES = 5L * 1024 * 1024
// 与 Rust 侧 incoming_share::MAX_SHARE_FILE_BYTES 一致
private const val SHARE_MAX_FILE_BYTES = 50L * 1024 * 1024
private const val SHARE_MAX_STREAMS = 14

private class AssetRangeWebViewClient(
  private val delegate: RustWebViewClient,
  private val documentReady: (WebView) -> Unit
) : WebViewClient() {
  override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
    val response = delegate.shouldInterceptRequest(view, request) ?: return null
    if (request.url.host != "asset.localhost" || response.statusCode != 206) return response
    val range = response.responseHeaders?.entries
      ?.firstOrNull { it.key.equals("Content-Range", ignoreCase = true) }?.value ?: return response
    val start = range.removePrefix("bytes ").substringBefore('-').toLongOrNull() ?: return response
    val data = response.data ?: return response
    if (start > 0) {
      // WebView 先用 available 校验起点，再执行 skip。Tauri 的 206 流已从 start 开始。
      response.data = object : FilterInputStream(data) {
        private var prefix = start

        override fun available(): Int =
          (prefix + super.available()).coerceAtMost(Int.MAX_VALUE.toLong()).toInt()

        override fun skip(count: Long): Long {
          if (prefix == 0L || count <= 0) return super.skip(count)
          val skipped = minOf(prefix, count)
          prefix -= skipped
          return skipped
        }
      }
    }
    return response
  }

  override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) =
    delegate.shouldOverrideUrlLoading(view, request)

  override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) =
    delegate.onPageStarted(view, url, favicon)

  override fun onPageFinished(view: WebView, url: String) {
    delegate.onPageFinished(view, url)
    documentReady(view)
  }

  override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) =
    delegate.onReceivedError(view, request, error)
}

// Android WebView 对独立 Worker 的子请求不调用页面的 WebViewClient。
// 只把本窗口的两个复制端口交还 Wry，租约、范围和字节上限仍由原生协议校验。
private class ReplicaWorkerClient(webView: WebView, client: RustWebViewClient) : ServiceWorkerClientCompat() {
  private val view = WeakReference(webView)
  private val delegate = WeakReference(client)

  override fun shouldInterceptRequest(request: WebResourceRequest): WebResourceResponse? {
    val url = request.url
    val method = when (url.host) {
      "taupages.localhost" -> "GET"
      "tauplan.localhost" -> "POST"
      else -> return null
    }
    fun reject() = WebResourceResponse("text/plain", "utf-8", 403, "Forbidden", emptyMap(), null)
    val origin = request.requestHeaders.entries.firstOrNull { it.key.equals("Origin", true) }?.value
    if (url.path != "/io" || url.encodedAuthority != url.host || url.query != null ||
        (url.scheme != "http" && url.scheme != "https") ||
        (request.method != method && request.method != "OPTIONS") ||
        (origin != "http://tauri.localhost" && origin != "https://tauri.localhost" &&
         !(BuildConfig.DEBUG && origin == "http://localhost:2420"))) return reject()
    val web = view.get() ?: return reject()
    return delegate.get()?.shouldInterceptRequest(web, request) ?: reject()
  }

  fun close() {
    view.clear()
    delegate.clear()
  }
}

class MainActivity : TauriActivity() {
  private var replicaWorker: ReplicaWorkerClient? = null
  private var appWebView: WebView? = null
  private data class VideoWindowState(val policy: Int, val barsBehavior: Int)
  private var beforeVideoFullscreen: VideoWindowState? = null

  fun setVideoFullscreen(enabled: Boolean, landscape: Boolean) {
    val controller = WindowCompat.getInsetsController(window, window.decorView)
    if (enabled) {
      if (beforeVideoFullscreen == null) {
        beforeVideoFullscreen = VideoWindowState(requestedOrientation, controller.systemBarsBehavior)
      }
      controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
      controller.hide(WindowInsetsCompat.Type.systemBars())
      // 强制竖屏会让部分系统重置用户锁定的横屏方向，锁定时仅在播放器内转向。
      val rotationLocked = Settings.System.getInt(contentResolver, Settings.System.ACCELEROMETER_ROTATION, 1) == 0
      if (!rotationLocked && !isInMultiWindowMode) {
        requestedOrientation = if (landscape) {
          ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
        } else {
          ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
        }
      }
    } else {
      val previous = beforeVideoFullscreen ?: return
      beforeVideoFullscreen = null
      controller.systemBarsBehavior = previous.barsBehavior
      controller.show(WindowInsetsCompat.Type.systemBars())
      requestedOrientation = previous.policy
    }
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    appWebView = webView
    // Wry 在 onWebViewCreate 返回后才安装负责导航与 IPC 的客户端。
    webView.post {
      if (WebViewFeature.isFeatureSupported(WebViewFeature.GET_WEB_VIEW_CLIENT)) {
        val client = WebViewCompat.getWebViewClient(webView)
        if (client is RustWebViewClient) {
          webView.webViewClient = AssetRangeWebViewClient(client, ::replayInsets)
          if (WebViewFeature.isFeatureSupported(WebViewFeature.SERVICE_WORKER_BASIC_USAGE) &&
              WebViewFeature.isFeatureSupported(WebViewFeature.SERVICE_WORKER_SHOULD_INTERCEPT_REQUEST)) {
            replicaWorker?.close()
            replicaWorker = ReplicaWorkerClient(webView, client)
            ServiceWorkerControllerCompat.getInstance().setServiceWorkerClient(replicaWorker)
          }
        }
      }
      replayInsets(webView)
    }
    // 页面内滚动由前端容器承担，禁止 IME 再平移整个 WebView，避免固定层与触点错位。
    webView.setOnScrollChangeListener { view, scrollX, scrollY, _, _ ->
      if (scrollX != 0 || scrollY != 0) view.scrollTo(0, 0)
    }
  }

  private fun replayInsets(webView: WebView) {
    if (webView !== appWebView) return
    // 系统栏可能早于文档就绪，同样的值也必须写入新页面。
    lastSafeInsets = ""
    lastKeyboardBounds = null
    ViewCompat.requestApplyInsets(window.decorView)
  }

  override fun onDestroy() {
    replicaWorker?.close()
    replicaWorker = null
    super.onDestroy()
  }

  override fun onResume() {
    super.onResume()
    appWebView?.postInvalidateOnAnimation()
  }

  override fun onWindowFocusChanged(hasFocus: Boolean) {
    super.onWindowFocusChanged(hasFocus)
    if (!hasFocus) return
    if (beforeVideoFullscreen != null) {
      WindowCompat.getInsetsController(window, window.decorView).hide(WindowInsetsCompat.Type.systemBars())
    }
    val webView = appWebView ?: return
    // 解锁时窗口恢复可能早于网页首帧就绪，等 WebView 可绘制后再补一帧。
    webView.postVisualStateCallback(0L, object : WebView.VisualStateCallback() {
      override fun onComplete(requestId: Long) {
        if (webView.isAttachedToWindow && webView.hasWindowFocus()) webView.postInvalidateOnAnimation()
      }
    })
  }

  fun exportRecovery(path: String, name: String): String {
    val source = File(path).canonicalFile
    require(source.path.startsWith(filesDir.canonicalPath + File.separator)) { "恢复文件不在应用目录" }
    require(name.matches(Regex("tau-recovery-[a-f0-9-]+\\.zip"))) { "恢复文件名无效" }
    if (android.os.Build.VERSION.SDK_INT < 29) {
      val directory = getExternalFilesDir(android.os.Environment.DIRECTORY_DOCUMENTS)
        ?: throw IllegalStateException("系统文件目录不可用")
      val target = File(directory, name)
      source.copyTo(target, overwrite = false)
      return target.absolutePath
    }
    val values = android.content.ContentValues().apply {
      put(android.provider.MediaStore.Downloads.DISPLAY_NAME, name)
      put(android.provider.MediaStore.Downloads.MIME_TYPE, "application/zip")
      put(android.provider.MediaStore.Downloads.IS_PENDING, 1)
    }
    val uri = contentResolver.insert(android.provider.MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
      ?: throw IllegalStateException("无法创建下载文件")
    try {
      contentResolver.openOutputStream(uri)?.use { output -> source.inputStream().use { it.copyTo(output) } }
        ?: throw IllegalStateException("无法保存恢复文件")
      contentResolver.update(uri, android.content.ContentValues().apply { put(android.provider.MediaStore.Downloads.IS_PENDING, 0) }, null, null)
      return "下载/$name"
    } catch (failure: Throwable) {
      contentResolver.delete(uri, null, null)
      throw failure
    }
  }

  private var lastKeyboardBounds: Pair<Int, Int>? = null
  private var lastSafeInsets = ""
  private var pendingIncomingPath: String? = null
  companion object {
    private val shareExecutor = Executors.newSingleThreadExecutor()
    private val claimedShareDirs = ConcurrentHashMap.newKeySet<String>()
    private val pendingQuickActions = ArrayDeque<String>()
    private var shareReceiver = WeakReference<MainActivity>(null)
  }

  private fun publishKeyboardHeight(height: Int) {
    val webView = appWebView ?: return
    webView.post {
      val location = IntArray(2)
      webView.getLocationInWindow(location)
      // adjustResize 可能已缩短 WebView；键盘上沿始终以整个窗口为参照。
      val keyboardTop = max(0, window.decorView.height - height - location[1])
      val bounds = height to keyboardTop
      if (bounds == lastKeyboardBounds) return@post
      lastKeyboardBounds = bounds
      val js = """
        (function () {
          var dpr = Math.max(1, Number(window.devicePixelRatio || 1));
          var cssHeight = Math.round($height / dpr);
          window.__TAU_NATIVE_KB_HEIGHT_RAW = $height;
          window.__TAU_NATIVE_KB_HEIGHT = cssHeight;
          window.__TAU_NATIVE_KB_TOP = Math.round($keyboardTop / dpr);
          window.dispatchEvent(new CustomEvent('tau:native-kb-height', { detail: { height: cssHeight, rawHeight: $height, dpr: dpr } }));
        })();
      """.trimIndent()
      webView.evaluateJavascript(js, null)
    }
  }

  // 系统栏占位写入 --native-safe-*，供不支持 env(safe-area-inset-*) 的 WebView 兜底；--kb-* 由前端 Provider 统一写入
  private fun publishSafeInsets(top: Int, bottom: Int) {
    val webView = appWebView ?: return
    val key = "$top:$bottom"
    if (key == lastSafeInsets) {
      return
    }
    lastSafeInsets = key
    val js = """
      (function () {
        try {
          var dpr = Math.max(1, Number(window.devicePixelRatio || 1));
          var root = document.documentElement;
          root.style.setProperty('--native-safe-top', Math.round($top / dpr) + 'px');
          root.style.setProperty('--native-safe-bottom', Math.round($bottom / dpr) + 'px');
        } catch (_) {}
      })();
    """.trimIndent()
    webView.post {
      if (webView === appWebView) webView.evaluateJavascript(js, null)
    }
  }

  // 外部「用其他应用打开」的文件：content:// 授权只在本次 intent 内有效，先复制进缓存目录，
  // 路径由 Rust 经 JNI 调 takeIncomingFile 取走后读取并删除
  private fun receiveIncomingFile(intent: Intent?) {
    if (intent?.action != Intent.ACTION_VIEW) {
      return
    }
    val uri = intent.data ?: return
    if (uri.scheme.equals("tau", ignoreCase = true)) {
      return
    }
    try {
      val dir = File(cacheDir, "incoming").apply { mkdirs() }
      dir.listFiles()?.forEach { it.delete() }
      val target = File(dir, incomingFileName(uri, intent.type))
      contentResolver.openInputStream(uri)?.use { input ->
        target.outputStream().use { output -> copyLimited(input, output) }
      } ?: return
      pendingIncomingPath = target.absolutePath
      notifyIncomingFile()
    } catch (_: Throwable) {
      pendingIncomingPath = null
    }
  }

  private fun incomingFileName(uri: Uri, mimeType: String?): String {
    val displayName = try {
      contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
        if (cursor.moveToFirst()) cursor.getString(0) else null
      }
    } catch (_: Throwable) {
      null
    } ?: uri.lastPathSegment
    val safeName = displayName
      ?.substringAfterLast('/')
      ?.replace(Regex("[\\\\:*?\"<>|]"), "_")
      ?.takeIf { it.isNotBlank() }
      ?: "未命名"
    val isMarkdownMime = mimeType == "text/markdown" || mimeType == "text/x-markdown"
    return if (isMarkdownMime && !safeName.contains('.')) "$safeName.md" else safeName
  }

  private fun copyLimited(input: InputStream, output: OutputStream) {
    val buffer = ByteArray(8192)
    var total = 0L
    while (total <= INCOMING_MAX_BYTES) {
      val read = input.read(buffer)
      if (read < 0) {
        break
      }
      output.write(buffer, 0, read)
      total += read
    }
  }

  // 冷启动时 WebView 尚未加载，事件会丢失，由前端启动时主动 take 兜底
  private fun notifyIncomingFile() {
    val webView = appWebView ?: return
    webView.post {
      webView.evaluateJavascript("window.dispatchEvent(new Event('tau:incoming-file'))", null)
    }
  }

  fun takeIncomingFile(): String? {
    val path = pendingIncomingPath
    pendingIncomingPath = null
    return path
  }

  private fun readSingleStreamUri(intent: Intent): Uri? {
    return if (android.os.Build.VERSION.SDK_INT >= 33) {
      intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
    } else {
      @Suppress("DEPRECATION")
      intent.getParcelableExtra(Intent.EXTRA_STREAM)
    }
  }

  private fun readMultipleStreamUris(intent: Intent): List<Uri> {
    val list = if (android.os.Build.VERSION.SDK_INT >= 33) {
      intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java)
    } else {
      @Suppress("DEPRECATION")
      intent.getParcelableArrayListExtra<Uri>(Intent.EXTRA_STREAM)
    }
    return list?.filterNotNull().orEmpty()
  }

  private fun queryUriSize(uri: Uri): Long? {
    return try {
      contentResolver.query(uri, arrayOf(OpenableColumns.SIZE), null, null, null)?.use { cursor ->
        if (cursor.moveToFirst() && !cursor.isNull(0)) cursor.getLong(0) else null
      }
    } catch (_: Throwable) {
      null
    }
  }

  private fun copyLimitedTo(input: InputStream, output: OutputStream, maxBytes: Long): Long {
    val buffer = ByteArray(16384)
    var total = 0L
    while (total < maxBytes) {
      val read = input.read(buffer, 0, minOf(buffer.size.toLong(), maxBytes - total).toInt())
      if (read < 0) return total
      output.write(buffer, 0, read)
      total += read
    }
    return total + if (input.read() >= 0) 1 else 0
  }

  private fun validateShareUri(uri: Uri) {
    require(uri.scheme == ContentResolver.SCHEME_CONTENT) { "分享来源必须是 content URI" }
    @Suppress("DEPRECATION")
    val provider = packageManager.resolveContentProvider(uri.authority ?: "", 0)
    require(provider != null && provider.applicationInfo.uid != applicationInfo.uid) {
      "不能通过外部分享读取 Tau 私有文件"
    }
  }

  private fun pruneIncomingShares(root: File) {
    claimedShareDirs.removeIf { !File(it).exists() }
    val cutoff = System.currentTimeMillis() - 60L * 60L * 1000L
    root.listFiles()?.forEach { child ->
      if (!claimedShareDirs.contains(child.absolutePath) && child.lastModified() < cutoff) {
        child.deleteRecursively()
      }
    }
  }

  private fun receiveIncomingShare(intent: Intent?) {
    if (intent?.action != Intent.ACTION_SEND && intent?.action != Intent.ACTION_SEND_MULTIPLE) return
    val incoming = intent
    shareExecutor.execute {
      var batchDir: File? = null
      try {
        val subject = incoming.getStringExtra(Intent.EXTRA_SUBJECT)?.trim()?.takeIf { it.isNotEmpty() }
        val text = incoming.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()?.trim()?.takeIf { it.isNotEmpty() }
        val uris = if (incoming.action == Intent.ACTION_SEND) {
          listOfNotNull(readSingleStreamUri(incoming))
        } else {
          readMultipleStreamUris(incoming)
        }
        if (subject == null && text == null && uris.isEmpty()) return@execute
        val root = File(cacheDir, "incoming-share").apply { mkdirs() }
        pruneIncomingShares(root)
        val directory = File(root, UUID.randomUUID().toString()).apply { mkdirs() }
        batchDir = directory
        val files = JSONArray()
        var failedCount = 0
        for ((index, uri) in uris.take(SHARE_MAX_STREAMS).withIndex()) {
          var target: File? = null
          try {
            validateShareUri(uri)
            val mime = contentResolver.getType(uri) ?: incoming.type ?: ""
            val name = incomingFileName(uri, mime)
            val file = File(directory, "${index}_${name}")
            target = file
            val reported = queryUriSize(uri) ?: 0L
            val limit = if (name.endsWith(".pdf", ignoreCase = true)) 2L * 1024 * 1024 * 1024 else SHARE_MAX_FILE_BYTES
            val size = if (reported > limit) {
              file.writeBytes(ByteArray(0))
              reported
            } else {
              val copied = contentResolver.openInputStream(uri)?.use { input ->
                file.outputStream().use { output -> copyLimitedTo(input, output, limit) }
              } ?: throw IllegalStateException("无法读取分享附件")
              if (copied > limit) file.writeBytes(ByteArray(0))
              max(reported, copied)
            }
            files.put(JSONObject().apply {
              put("fileName", name)
              put("mimeType", mime)
              put("localPath", file.name)
              put("size", size)
            })
          } catch (failure: Exception) {
            target?.delete()
            failedCount += 1
            android.util.Log.w("TauShare", "分享附件读取失败: ${failure.javaClass.simpleName}")
          }
        }
        val manifest = JSONObject().apply {
          if (subject != null) put("subject", subject)
          if (text != null) put("text", text)
          put("files", files)
          put("failedCount", failedCount)
          put("truncatedCount", max(0, uris.size - SHARE_MAX_STREAMS))
        }
        val temporary = File(directory, "manifest.tmp")
        temporary.writeText(manifest.toString(), Charsets.UTF_8)
        check(temporary.renameTo(File(directory, "manifest.json"))) { "无法提交分享清单" }
        runOnUiThread { shareReceiver.get()?.notifyIncomingShare() }
      } catch (failure: Exception) {
        batchDir?.deleteRecursively()
        android.util.Log.w("TauShare", "分享接收失败: ${failure.javaClass.simpleName}")
        runOnUiThread {
          shareReceiver.get()?.appWebView?.evaluateJavascript(
            "window.dispatchEvent(new Event('tau:incoming-share-error'))", null
          )
        }
      }
    }
  }

  private fun notifyIncomingShare() {
    val webView = appWebView ?: return
    webView.post {
      webView.evaluateJavascript("window.dispatchEvent(new Event('tau:incoming-share'))", null)
    }
  }

  fun takeIncomingShare(): String? {
    val manifest = File(cacheDir, "incoming-share").listFiles()
      ?.filter { !claimedShareDirs.contains(it.absolutePath) && File(it, "manifest.json").isFile }
      ?.minWithOrNull(compareBy<File> { it.lastModified() }.thenBy { it.name })
      ?: return null
    claimedShareDirs.add(manifest.absolutePath)
    return File(manifest, "manifest.json").absolutePath
  }

  private fun receiveQuickAction(intent: Intent?) {
    if (intent?.action != Intent.ACTION_VIEW) return
    val uri = intent.data ?: return
    if (!uri.scheme.equals("tau", ignoreCase = true) || !uri.host.equals("action", ignoreCase = true)) {
      return
    }
    val raw = uri.toString()
    synchronized(pendingQuickActions) {
      if (pendingQuickActions.lastOrNull() != raw) {
        while (pendingQuickActions.size >= 8) pendingQuickActions.removeFirst()
        pendingQuickActions.addLast(raw)
      }
    }
    intent.data = null
    notifyQuickAction()
  }

  private fun notifyQuickAction() {
    val webView = appWebView ?: return
    webView.post {
      webView.evaluateJavascript("window.dispatchEvent(new Event('tau:quick-action'))", null)
    }
  }

  fun takeQuickAction(): String? {
    return synchronized(pendingQuickActions) {
      if (pendingQuickActions.isEmpty()) null else pendingQuickActions.removeFirst()
    }
  }

  fun refreshWidgets() {
    TauWidgetUpdater.refreshAll(applicationContext)
  }

  // 由 Rust 经 JNI 调用；返回值含义见 AppUpdateInstaller
  fun installAppUpdate(path: String): Int = AppUpdateInstaller.install(this, path)

  // 由 Rust 经 JNI 调用：通过 FileProvider 拉起系统分享面板分享缓存区导出文件
  fun shareExportFile(path: String, mimeType: String, title: String): Int {
    return try {
      val source = File(path).canonicalFile
      if (!source.isFile || !source.path.startsWith(cacheDir.canonicalPath + File.separator)) {
        return -1
      }
      val uri = androidx.core.content.FileProvider.getUriForFile(
        this,
        "${packageName}.fileprovider",
        source
      )
      val sendIntent = Intent(Intent.ACTION_SEND).apply {
        type = mimeType
        putExtra(Intent.EXTRA_STREAM, uri)
        putExtra(Intent.EXTRA_SUBJECT, title)
        clipData = android.content.ClipData.newRawUri(title, uri)
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      }
      val chooser = Intent.createChooser(sendIntent, title).apply {
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      }
      startActivity(chooser)
      0
    } catch (_: Throwable) {
      -1
    }
  }

  // 由 Rust 经 JNI 调用：把缓存区 PNG 长图写入系统相册（Pictures/Tau）
  fun saveImageToGallery(path: String, fileName: String): String {
    val source = File(path).canonicalFile
    require(source.isFile && source.path.startsWith(cacheDir.canonicalPath + File.separator)) {
      "导出图片不在缓存目录"
    }
    require(fileName.endsWith(".png", ignoreCase = true) && !fileName.contains("/") && !fileName.contains("\\")) {
      "图片文件名无效"
    }
    if (android.os.Build.VERSION.SDK_INT < 29) {
      check(shareExportFile(path, "image/png", fileName) == 0) { "无法打开图片保存分享面板" }
      return "shared"
    }
    val values = android.content.ContentValues().apply {
      put(android.provider.MediaStore.Images.Media.DISPLAY_NAME, fileName)
      put(android.provider.MediaStore.Images.Media.MIME_TYPE, "image/png")
      put(
        android.provider.MediaStore.Images.Media.RELATIVE_PATH,
        "${android.os.Environment.DIRECTORY_PICTURES}/Tau"
      )
      put(android.provider.MediaStore.Images.Media.IS_PENDING, 1)
    }
    val uri = contentResolver.insert(android.provider.MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values)
      ?: throw IllegalStateException("无法创建相册图片")
    try {
      contentResolver.openOutputStream(uri)?.use { output ->
        source.inputStream().use { it.copyTo(output) }
      } ?: throw IllegalStateException("无法写入相册图片")
      contentResolver.update(
        uri,
        android.content.ContentValues().apply {
          put(android.provider.MediaStore.Images.Media.IS_PENDING, 0)
        },
        null,
        null
      )
      return "Pictures/Tau/$fileName"
    } catch (failure: Throwable) {
      contentResolver.delete(uri, null, null)
      throw failure
    }
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    receiveQuickAction(intent)
    receiveIncomingFile(intent)
    receiveIncomingShare(intent)
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    shareReceiver = WeakReference(this)
    shareExecutor.execute { pruneIncomingShares(File(cacheDir, "incoming-share")) }
    window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
    val rootView = window.decorView
    ViewCompat.setOnApplyWindowInsetsListener(rootView) { _, insets ->
      val imeVisible = insets.isVisible(WindowInsetsCompat.Type.ime())
      val imeBottom = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom

      // 边缘到边缘下 WebView 铺到屏幕底缘，ime inset 已含导航栏区域，即键盘对页面底部的完整遮挡
      val keyboardHeight = if (imeVisible) max(0, imeBottom) else 0
      publishKeyboardHeight(keyboardHeight)
      val bars = insets.getInsets(
        WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
      )
      publishSafeInsets(bars.top, bars.bottom)
      insets
    }
    rootView.addOnLayoutChangeListener { _, _, top, _, bottom, _, oldTop, _, oldBottom ->
      if (bottom - top != oldBottom - oldTop) ViewCompat.requestApplyInsets(rootView)
    }
    rootView.post { ViewCompat.requestApplyInsets(rootView) }
    // 配置变更重建时 intent 不变，只在首次创建时接收，避免同一文件重复弹出导入页
    receiveQuickAction(intent)
    if (savedInstanceState == null) {
      receiveIncomingFile(intent)
      receiveIncomingShare(intent)
    }
  }
}
