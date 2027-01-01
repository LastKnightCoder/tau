package app.tauri.replica_work

import android.app.Activity
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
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
private const val DRAIN_MS = 60_000L

@TauriPlugin
class ReplicaWorkPlugin(private val activity: Activity) : Plugin(activity), DefaultLifecycleObserver {
  companion object {
    internal var current = WeakReference<ReplicaWorkPlugin>(null)
  }

  internal var network: (String, String, Long) -> Unit = ReplicaNetwork::update
  private val main = Handler(Looper.getMainLooper())
  private val work by lazy { WorkManager.getInstance(activity.applicationContext) }
  private var stopped = false
  private var turn = 0L
  private var owner: String? = null
  private var opening = false
  private var pending = false
  internal var period: String? = null
    private set
  private var active: ReplicaRequest? = null
  private var runtime = WeakReference<WebView>(null)
  private var servicePeriod: String? = null
  private var drain: String? = null
  private var drainUntil = 0L

  override fun load(webView: WebView) {
    current.get()?.cancel()
    current = WeakReference(this)
    runtime = WeakReference(webView)
    ReplicaExit.record(activity, "start", "local")
    (activity as LifecycleOwner).lifecycle.addObserver(this)
  }

  override fun onStop(owner: LifecycleOwner) {
    if (current.get() !== this || stopped) return
    turn++
    drainUntil = SystemClock.elapsedRealtime() + DRAIN_MS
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
      val localOnly = args.optBoolean("opening")
      if (localOnly || args.optBoolean("enabled")) {
        // 开库只保留 WebView 执行时间，转入正常调度时不能沿用它的服务授权。
        if (owner != key || opening != localOnly) cancel()
        owner = key
        opening = localOnly
        pending = args.optBoolean("pending")
        schedule()
        // Activity 可能在同一次页面隐藏期间多次停止，不能用上一轮的回执授权或撤销。
        val tag = servicePeriod
        if (stopped && tag != null && args.optLong("turn", 0L) == turn) {
          val next = args.optString("drain").takeIf { !args.isNull("drain") && it.isNotBlank() }
          if (drain != null && next != drain) {
            endService(tag)
            ReplicaSyncService.stop(activity)
          } else if (drain == null && next != null && owns(tag) && SystemClock.elapsedRealtime() < drainUntil) {
            drain = next
            if (!opening) network("realtime", tag, 0L)
            publishRealtime(true)
          }
        }
      } else if (owner == key) {
        cancel()
        owner = null
      }
      invoke.resolve()
    }
  }

  private fun schedule() {
    // 本轮的推送也会更新 pending，不能再给同一轮排第二次检查。
    if (!stopped || owner == null || current.get() !== this || period != null) return
    val tag = UUID.randomUUID().toString()
    period = tag
    trigger("realtime", JSObject().put("owner", owner).put("turn", turn).put("reset", true))
    if (opening) return
    val data = Data.Builder().putString("period", tag)
    val constraints = Constraints.Builder()
      .setRequiredNetworkType(NetworkType.UNMETERED)
      .setRequiresBatteryNotLow(true)
      .build()
    // 服务未能启动时，仍在短时收尾期间尝试首次检查。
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
    val tag = period
    if (tag != null) endService(tag)
    drainUntil = 0L
    if (tag == null) return
    ReplicaSyncService.stop(activity)
    period = null
    active?.let { stop(it) }
    if (!opening) {
      work.cancelUniqueWork(UPLOAD)
      work.cancelUniqueWork(PERIODIC)
    }
  }

  internal fun owns(tag: String) =
    stopped && owner != null && current.get() === this && period == tag

  // Activity 暂停了 WebView。只有同步服务或系统任务在途时才恢复宿主执行，页面仍不可见。
  internal fun startServicePeriod(tag: String): Boolean {
    if (!owns(tag)) return false
    if (servicePeriod == tag) return true
    val remaining = drainUntil - SystemClock.elapsedRealtime()
    if (remaining <= 0) return false
    servicePeriod = tag
    runtime.get()?.onResume()
    trigger("realtime", JSObject().put("owner", owner).put("turn", turn).put("request", true))
    // 只有当前宿主也确认了后台时段，才允许服务超过短时收尾期限。
    main.postDelayed({
      if (servicePeriod == tag && drain == null) {
        endService(tag, expired = true)
        ReplicaSyncService.stop(activity)
      }
    }, remaining)
    return true
  }

  private fun publishRealtime(enabled: Boolean) {
    trigger("realtime", JSObject().put("owner", owner).put("turn", turn).put("drain", drain).put("active", enabled))
  }

  internal fun endService(tag: String, expired: Boolean = false) {
    if (servicePeriod != tag) return
    servicePeriod = null
    drainUntil = 0L
    if (drain != null) {
      if (!opening) network("release", tag, 0L)
      if (stopped) publishRealtime(false)
      drain = null
    }
    val request = active
    // 被服务超时打断的首次补传仍可重试，独立系统检查按自己的期限结束。
    if (request != null && expired && owns(tag) && pending && request.upload) stop(request, retry = true)
    else if (request == null && stopped) runtime.get()?.onPause()
  }

  internal fun begin(request: ReplicaRequest) {
    val key = owner
    if (!request.live()) {
      request.complete("timeout")
      return
    }
    if (opening || !stopped || key == null || request.period != period) {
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
