package app.tauri.replica_work

import android.app.ActivityManager
import android.app.ApplicationExitInfo
import android.os.Looper
import android.os.Process
import android.webkit.WebView
import androidx.activity.ComponentActivity
import androidx.work.Configuration
import androidx.work.WorkManager
import androidx.work.testing.SynchronousExecutor
import androidx.work.testing.WorkManagerTestInitHelper
import app.tauri.plugin.Invoke
import com.fasterxml.jackson.databind.ObjectMapper
import com.google.protobuf.CodedOutputStream
import java.io.ByteArrayOutputStream
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.shadows.ShadowActivityManager.ApplicationExitInfoBuilder
import org.robolectric.shadows.ShadowProcess
import org.robolectric.annotation.Config
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class ReplicaWorkTest {
  @Test
  fun `原生崩溃只保留匹配线程的模块分类和相对偏移，拒绝错配和截断记录`() {
    fun proto(write: CodedOutputStream.() -> Unit): ByteArray {
      val bytes = ByteArrayOutputStream()
      CodedOutputStream.newInstance(bytes).apply { write(); flush() }
      return bytes.toByteArray()
    }
    fun thread(id: Int, path: String) = proto {
      writeUInt32(1, id)
      writeByteArray(2, proto {
        writeString(2, "private-thread")
        writeByteArray(4, proto {
          writeUInt64(1, 123)
          writeUInt64(2, 987654)
          writeString(4, "private-function")
          writeString(6, path)
        })
      })
    }
    val trace = proto {
      writeUInt32(5, 7)
      writeByteArray(16, thread(7, "/private/libc.so"))
      writeUInt32(6, 8)
      writeByteArray(10, proto { writeInt32(1, 5); writeInt32(3, -6) })
      writeString(14, "private-abort")
      writeByteArray(16, thread(8, "/private/libmobile_lib.so"))
    }
    val result = nativeCrashSummary(trace.inputStream(), 7)
    assertFalse(result.getBoolean("mainThread"))
    assertEquals(5, result.getInt("signal"))
    assertEquals(-6, result.getInt("code"))
    val frame = result.getJSONArray("frames").getJSONObject(0)
    assertEquals("tau", frame.getString("module"))
    assertEquals(123L, frame.getLong("relPc"))
    assertFalse(result.toString().contains("private"))
    assertFalse(result.toString().contains("987654"))
    assertTrue(runCatching { nativeCrashSummary(trace.inputStream(), 8) }.isFailure)
    assertTrue(runCatching { nativeCrashSummary(trace.dropLast(1).toByteArray().inputStream(), 7) }.isFailure)
  }

  @Test
  fun `退出摘要记录上次的系统原因并丢弃描述和缺失的内存采样`() {
    val app = org.robolectric.RuntimeEnvironment.getApplication()
    val manager = app.getSystemService(ActivityManager::class.java)
    val record = ApplicationExitInfoBuilder.newBuilder()
      .setPid(7).setTimestamp(150).setProcessName(app.packageName)
      .setReason(ApplicationExitInfo.REASON_ANR).setProcessStateSummary("previous".toByteArray())
      .setDescription("private").setRss(2048).build()
    shadowOf(manager).addApplicationExitInfo(record)
    val result = ReplicaExit.previousExit(app, 7, 100, 200, "previous")
    assertEquals(ApplicationExitInfo.REASON_ANR, result.getInt("reason"))
    assertEquals(2048L, result.getLong("rssKiB"))
    assertFalse(result.has("pssKiB"))
    assertFalse(result.toString().contains("private"))
    assertEquals(ApplicationExitInfo.REASON_UNKNOWN, ReplicaExit.previousExit(app, 7, 160, 200, "previous").getInt("reason"))
  }

  @Test
  fun `冷启动摘要保留同一升级阶段的最新进度，回到普通同步后清除样本`() {
    val app = org.robolectric.RuntimeEnvironment.getApplication()
    val pid = Process.myPid()
    ShadowProcess.setPid(17)
    fun record(stage: String, sample: JSONObject? = null): JSONObject {
      val saved = CompletableFuture<Long?>()
      ReplicaExit.record(app, stage, "local", sample) { saved.complete(it) }
      val pss = saved.get(10, TimeUnit.SECONDS)
      val report = requireNotNull(ReplicaExit.previousReport(app, System.currentTimeMillis()))
      if (pss == null) assertFalse(report.has("samplePssKiB"))
      else assertEquals(pss.toLong(), report.getLong("samplePssKiB"))
      return report
    }
    try {
      fun progress(count: Int) = JSONObject().put("task", "replay").put("completed", count)
        .put("total", 61).put("database", "private.db").put("samplePssKiB", 9999999)
      val stage = "upgrade-verifying"
      assertEquals(1, record(stage, progress(1)).getInt("completed"))
      val latest = record(stage, progress(31).put("elapsedMs", 92000))
      assertEquals("replay", latest.getString("task"))
      assertEquals(31, latest.getInt("completed"))
      assertEquals(61, latest.getInt("total"))
      assertEquals(92000, latest.getInt("elapsedMs"))
      assertFalse(latest.toString().contains("private"))
      val ordinary = record("idle")
      assertEquals("idle", ordinary.getString("stage"))
      for (field in listOf("task", "completed", "total", "elapsedMs")) assertFalse(ordinary.has(field))
    } finally {
      app.deleteSharedPreferences("replica-exit")
      ShadowProcess.setPid(pid)
    }
  }

  @Test
  fun `只认回上次应用进程，排除同 PID 旧记录、其他进程和启动身份冲突`() {
    fun matches(time: Long, name: String = "tau", session: String? = null) =
      ReplicaExit.matchesExit("tau", 7, 100, 200, "previous", name, 7, time, session?.toByteArray())
    assertTrue(matches(150, session = "previous"))
    assertTrue(matches(150))
    assertFalse(matches(99))
    assertFalse(matches(201))
    assertFalse(matches(150, "tau:worker"))
    assertFalse(matches(150, session = "another"))
  }

  @Test
  fun `任务结束必须先撤销原生网络且不能被迟到的领取复活`() {
    val events = mutableListOf<Pair<String, String>>()
    val request = ReplicaRequest("period", true) { action, id, _ -> events.add(action to id) }
    assertTrue(request.claim() > 0)
    request.complete("stopped")
    assertEquals(0L, request.claim())
    request.complete("done")
    assertEquals("stopped", request.await())
    assertEquals(listOf("claim" to request.id, "finish" to request.id), events)
  }

  @Test
  fun `主线程恢复时已过期的任务不再接纳成功或撤销下轮排期`() {
    val delayed = ReplicaRequest("background", false)
    val completed = ReplicaRequest("background", false)
    completed.complete("done")
    org.robolectric.shadows.ShadowSystemClock.advanceBy(java.time.Duration.ofMinutes(3))
    delayed.complete("done")
    assertEquals("timeout", delayed.await())
    assertEquals("done", completed.await())
  }

  @Test
  fun `自动开库可保留本机核验，不能领取系统任务或取得实时网络，完成后归还服务`() {
    val activity = Robolectric.buildActivity(ComponentActivity::class.java).setup()
    val context = activity.get().applicationContext
    WorkManagerTestInitHelper.initializeTestWorkManager(
      context, Configuration.Builder().setExecutor(SynchronousExecutor()).build()
    )
    val plugin = ReplicaWorkPlugin(activity.get())
    val network = mutableListOf<String>()
    plugin.network = { event, _, _ -> network.add(event) }
    plugin.load(WebView(activity.get()))
    val main = shadowOf(Looper.getMainLooper())
    val app = shadowOf(activity.get().application)
    fun configure(opening: Boolean, drain: String? = null, turn: Long = 1L) {
      val args = JSONObject().put("owner", "cold").put("enabled", !opening).put("opening", opening)
        .put("pending", true).put("drain", drain).put("turn", turn).toString()
      plugin.configure(Invoke(0, "configure", 1, 2, { _, _ -> }, args, ObjectMapper()))
      main.idle()
    }
    fun begin(): String {
      activity.pause().stop()
      main.idle()
      val service = generateSequence { app.nextStartedService }.firstOrNull {
        it.component?.className == ReplicaSyncService::class.java.name
      }
      val period = requireNotNull(service?.getStringExtra("period"))
      assertTrue(plugin.startServicePeriod(period))
      return period
    }
    fun stopped() = generateSequence { app.nextStoppedService }.any {
      it.component?.className == ReplicaSyncService::class.java.name
    }
    fun scheduled() = WorkManager.getInstance(context).getWorkInfosByTag(ReplicaWorker::class.java.name)
      .get().any { !it.state.isFinished }
    try {
      configure(true)
      begin()
      configure(true, "wrong-turn", turn = 2)
      main.idleFor(65, TimeUnit.SECONDS)
      assertTrue(stopped())
      activity.restart().start().resume()
      stopped()
      val period = begin()
      configure(true, "cold-hidden", turn = 2)
      val request = ReplicaRequest(period, true) { event, _, _ -> network.add(event) }
      plugin.begin(request)
      assertEquals(0L, request.claim())
      main.idleFor(65, TimeUnit.SECONDS)
      assertFalse(stopped())
      assertFalse(scheduled())
      assertFalse(network.contains("realtime"))
      configure(false, turn = 2)
      assertTrue(stopped())
      assertFalse(plugin.startServicePeriod(period))
      assertTrue(scheduled())
      assertFalse(network.contains("release"))
    } finally {
      activity.destroy()
      WorkManagerTestInitHelper.closeWorkDatabase()
    }
  }

  @Test
  fun `切库后旧宿主不能撤销新任务，回到前台和关闭同步都释放调度`() {
    val activity = Robolectric.buildActivity(ComponentActivity::class.java).setup()
    val context = activity.get().applicationContext
    WorkManagerTestInitHelper.initializeTestWorkManager(
      context, Configuration.Builder().setExecutor(SynchronousExecutor()).build()
    )
    val work = WorkManager.getInstance(context)
    val plugin = ReplicaWorkPlugin(activity.get())
    val network = mutableListOf<Pair<String, String>>()
    plugin.network = { event, id, _ -> network.add(event to id) }
    plugin.load(WebView(activity.get()))
    fun configure(owner: String, enabled: Boolean, pending: Boolean = true, drain: String? = null, turn: Long = 0L) {
      val args = JSONObject().put("owner", owner).put("enabled", enabled)
        .put("pending", pending).put("drain", drain).put("turn", turn).toString()
      plugin.configure(Invoke(0, "configure", 1, 2, { _, _ -> }, args, ObjectMapper()))
      shadowOf(Looper.getMainLooper()).idle()
    }
    fun scheduled() = work.getWorkInfosByTag(ReplicaWorker::class.java.name)
      .get().filterNot { it.state.isFinished }.map { it.id }.toSet()

    try {
      configure("first", true, pending = false)
      assertTrue(scheduled().isEmpty())
      activity.pause().stop()
      shadowOf(Looper.getMainLooper()).idle()
      val previous = scheduled()
      assertTrue(previous.isNotEmpty())
      // 首次检查前收到电脑推送，收发状态翻转不能给同一时段再排一轮。
      configure("first", true)
      assertEquals(previous, scheduled())
      val firstPeriod = requireNotNull(plugin.period)
      plugin.startServicePeriod(firstPeriod)
      assertFalse(network.contains("realtime" to firstPeriod))
      configure("first", true, drain = "hidden-first", turn = 1)
      assertTrue(network.contains("realtime" to firstPeriod))
      val check = ReplicaRequest(firstPeriod, false) { _, _, _ -> }
      plugin.begin(check)
      assertTrue(check.claim() > 0)
      val result = """{"id":"${check.id}","outcome":"done"}"""
      plugin.finish(Invoke(0, "finish", 1, 2, { _, _ -> }, result, ObjectMapper()))
      shadowOf(Looper.getMainLooper()).idleFor(65, TimeUnit.SECONDS)
      assertEquals("done", check.await())
      // 定期检查完成不能通过 stopService 间接停掉仍在监听的前台服务。
      val app = shadowOf(activity.get().application)
      assertFalse(generateSequence { app.nextStoppedService }.any {
        it.component?.className == ReplicaSyncService::class.java.name
      })
      assertFalse(network.contains("release" to firstPeriod))
      val draining = ReplicaRequest(firstPeriod, true) { _, _, _ -> }
      plugin.begin(draining)
      plugin.endService(firstPeriod, expired = true)
      assertEquals("retry", draining.await())
      assertTrue(network.contains("release" to firstPeriod))
      configure("next", true)
      val next = scheduled()
      assertTrue(next.isNotEmpty())
      assertTrue(previous.intersect(next).isEmpty())
      configure("first", false)
      configure("next", true)
      assertEquals(next, scheduled())
      activity.restart().start().resume()
      assertTrue(scheduled().isEmpty())
      activity.pause().stop()
      shadowOf(Looper.getMainLooper()).idle()
      assertTrue(scheduled().isNotEmpty())
      val lastPeriod = requireNotNull(plugin.period)
      // 页面可能始终隐藏，前一时段的确认不能保护新服务，也不能撤销新时段的授权。
      configure("next", true, drain = "before-service", turn = 2)
      plugin.startServicePeriod(lastPeriod)
      configure("next", true, drain = "hidden-stale", turn = 1)
      assertFalse(network.contains("realtime" to lastPeriod))
      configure("next", true, drain = "hidden-next", turn = 2)
      assertTrue(network.contains("realtime" to lastPeriod))
      configure("next", true, drain = "hidden-stale", turn = 1)
      plugin.endService(firstPeriod, expired = true)
      assertFalse(network.contains("release" to lastPeriod))
      val cancelled = ReplicaRequest(lastPeriod, true) { _, _, _ -> }
      plugin.begin(cancelled)
      configure("next", false)
      assertEquals("stopped", cancelled.await())
      assertTrue(network.contains("release" to lastPeriod))
      assertTrue(scheduled().isEmpty())
    } finally {
      activity.destroy()
      WorkManagerTestInitHelper.closeWorkDatabase()
    }
  }
}
