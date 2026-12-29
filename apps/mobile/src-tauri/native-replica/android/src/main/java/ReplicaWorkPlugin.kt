package app.tauri.replica_work

import android.app.Activity
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.webkit.WebView
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.work.Constraints
import androidx.work.Data
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequest
import androidx.work.PeriodicWorkRequest
import androidx.work.WorkManager
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.lang.ref.WeakReference
import java.util.UUID
import java.util.concurrent.TimeUnit

private const val PERIODIC = "tau.replica.periodic"
private const val UPLOAD = "tau.replica.upload"
private const val FIRST_CHECK_SECONDS = 35L

@TauriPlugin
class ReplicaWorkPlugin(private val activity: Activity) : Plugin(activity), DefaultLifecycleObserver {
  companion object {
    internal var current = WeakReference<ReplicaWorkPlugin>(null)
  }

  internal var network: (String, String, Long) -> Unit = ReplicaNetwork::update
  private val main = Handler(Looper.getMainLooper())
  private val work by lazy { WorkManager.getInstance(activity.applicationContext) }
  private var stopped = false
  private var owner: String? = null
  private var pending = false
  internal var period: String? = null
    private set
  private var active: ReplicaRequest? = null
  private var runtime = WeakReference<WebView>(null)
  private var servicePeriod: String? = null

  override fun load(webView: WebView) {
    current.get()?.cancel()
    current = WeakReference(this)
    runtime = WeakReference(webView)
    ReplicaExit.record(activity, "start", "local")
    (activity as LifecycleOwner).lifecycle.addObserver(this)
  }

  override fun onStop(owner: LifecycleOwner) {
    if (current.get() !== this) return
    network("background", "", 0L)
    stopped = true
    schedule()
    if (!activity.isFinishing && !activity.isChangingConfigurations)
      period?.let { ReplicaSyncService.start(activity, it) }
  }

  override fun onStart(owner: LifecycleOwner) {
    if (current.get() !== this) return
    network("foreground", "", 0L)
    stopped = false
    cancel()
  }

  override fun onDestroy(owner: LifecycleOwner) {
    owner.lifecycle.removeObserver(this)
    if (current.get() === this) {
      cancel()
      current.clear()
    }
  }

  @Command
  fun diagnose(invoke: Invoke) {
    val args = invoke.getArgs()
    if (current.get() !== this) return invoke.resolve()
    ReplicaExit.record(activity, args.optString("stage"), args.optString("round"), args.optJSONObject("sample")) { pss ->
      if (pss == null) invoke.resolve() else invoke.resolveObject(pss)
    }
  }

  @Command
  fun configure(invoke: Invoke) {
    val args = invoke.getArgs()
    val key = args.getString("owner")
    main.post {
      if (current.get() !== this) return@post invoke.resolve()
      if (args.optBoolean("enabled")) {
        if (owner != key) cancel()
        owner = key
        pending = args.optBoolean("pending")
        schedule()
      } else if (owner == key) {
        owner = null
        cancel()
      }
      invoke.resolve()
    }
  }

  private fun schedule() {
    // 本轮的推送也会更新 pending，不能再给同一轮排第二次检查。
    if (!stopped || owner == null || current.get() !== this || period != null) return
    val tag = UUID.randomUUID().toString()
    val data = Data.Builder().putString("period", tag)
    val constraints = Constraints.Builder()
      .setRequiredNetworkType(NetworkType.UNMETERED)
      .setRequiresBatteryNotLow(true)
      .build()
    period = tag
    // WebView 隐藏约一分钟后可能冻结，首次检查需留出合并时间。
    val check = PeriodicWorkRequest.Builder(ReplicaWorker::class.java, 15, TimeUnit.MINUTES)
      .setInitialDelay(if (pending) 900L else FIRST_CHECK_SECONDS, TimeUnit.SECONDS)
      .setConstraints(constraints).setInputData(data.build()).build()
    work.enqueueUniquePeriodicWork(PERIODIC, ExistingPeriodicWorkPolicy.CANCEL_AND_REENQUEUE, check)
    if (pending) {
      val upload = OneTimeWorkRequest.Builder(ReplicaWorker::class.java)
        .setInitialDelay(FIRST_CHECK_SECONDS, TimeUnit.SECONDS)
        .setConstraints(constraints).setInputData(data.putBoolean("upload", true).build()).build()
      work.enqueueUniqueWork(UPLOAD, ExistingWorkPolicy.REPLACE, upload)
    }
  }

  private fun cancel() {
    val tag = period ?: return
    endService(tag)
    ReplicaSyncService.stop(activity)
    period = null
    active?.let { stop(it) }
    work.cancelUniqueWork(UPLOAD)
    work.cancelUniqueWork(PERIODIC)
  }

  internal fun owns(tag: String) =
    stopped && owner != null && current.get() === this && period == tag

  // Activity 暂停了 WebView。只有同步服务或系统任务在途时才恢复宿主执行，页面仍不可见。
  internal fun startServicePeriod(tag: String) {
    if (!owns(tag)) return
    servicePeriod = tag
    runtime.get()?.onResume()
  }

  internal fun endService(tag: String, expired: Boolean = false) {
    if (servicePeriod != tag) return
    servicePeriod = null
    val request = active
    // 首次补传可能只剩几十秒。只给同一后台时段仍有待办的上传保留系统重试。
    if (request != null) stop(request, expired && owns(tag) && pending && request.upload)
    else if (stopped) runtime.get()?.onPause()
  }

  internal fun begin(request: ReplicaRequest) {
    val key = owner
    if (!request.live()) {
      request.complete("timeout")
      return
    }
    if (!stopped || key == null || request.period != period) {
      request.complete("orphan")
      return
    }
    if (active != null) {
      request.complete("busy")
      return
    }
    active = request
    if (servicePeriod == null) runtime.get()?.onResume()
    Log.i("TauReplica", "work dispatched")
    trigger("run", JSObject().put("owner", key).put("id", request.id).put("upload", request.upload))
  }

  internal fun stop(request: ReplicaRequest, retry: Boolean = false) {
    if (active !== request) return
    releaseWork()
    request.complete(if (retry) "retry" else "stopped")
    trigger("cancel", JSObject().put("id", request.id))
  }

  private fun releaseWork() {
    active = null
    if (stopped && servicePeriod == null) runtime.get()?.onPause()
    ReplicaSyncService.stop(activity)
  }

  @Command
  fun claim(invoke: Invoke) {
    val id = invoke.getArgs().getString("id")
    main.post {
      val request = active
      val deadline = if (request?.id == id) request.claim() else 0L
      if (deadline > 0) Log.i("TauReplica", "work claimed")
      invoke.resolveObject(deadline)
    }
  }

  @Command
  fun finish(invoke: Invoke) {
    val args = invoke.getArgs()
    main.post {
      val request = active
      if (request != null && request.id == args.getString("id") && request.claimed) {
        if (request.live()) {
          releaseWork()
          request.complete(args.getString("outcome"))
        } else stop(request)
      }
      invoke.resolve()
    }
  }
}
