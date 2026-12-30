package app.tauri.replica_work

import android.app.ActivityManager
import android.app.ApplicationExitInfo
import android.content.Context
import android.os.Build
import android.os.Debug
import android.os.Process
import android.util.AtomicFile
import android.util.Log
import org.json.JSONObject
import java.io.File
import java.util.UUID
import java.util.concurrent.Executors

/** 原生进程可以比 WebView 活得久。只在冷启动时归因上次退出。 */
internal object ReplicaExit {
  private val io = Executors.newSingleThreadExecutor()
  private val session = UUID.randomUUID().toString()
  private var started = false
  private var last = ""
  private val stages = setOf("start", "transfer", "audit", "replay", "projection", "commit",
    "attachments", "idle", "waiting", "error", "stopped", "worker-error",
    "upgrade-checking", "upgrade-copying", "upgrade-verifying", "upgrade-preparing", "upgrade-installing")
  private val tasks = setOf("batches", "rewind", "copy", "records", "read", "replay", "index", "export", "save")
  private val counters = listOf("elapsedMs", "completed", "total", "samplePssKiB")
  private val roundId = Regex("[a-z0-9-]{1,64}")

  fun record(context: Context, stage: String, round: String, sample: JSONObject? = null,
             done: (Long?) -> Unit = {}) {
    if (stage !in stages || !roundId.matches(round)) return done(null)
    val upgrade = sample?.takeIf { stage.startsWith("upgrade-") }
    val app = context.applicationContext
    val time = System.currentTimeMillis()
    io.execute {
      var pss: Long? = null
      try {
        val prefs = app.getSharedPreferences("replica-exit", Context.MODE_PRIVATE)
        if (!started) {
          started = true
          previousReport(app, time)?.let { report ->
            val dir = File(app.dataDir, ".editor/logs")
            dir.mkdirs()
            val file = AtomicFile(File(dir, "replica-exit.json"))
            val stream = file.startWrite()
            try {
              stream.write(report.toString().toByteArray())
              file.finishWrite(stream)
            } catch (error: Exception) {
              file.failWrite(stream)
              throw error
            }
          }
          if (Build.VERSION.SDK_INT >= 30) {
            runCatching {
              app.getSystemService(ActivityManager::class.java).setProcessStateSummary(session.toByteArray())
            }.onFailure { Log.w("ReplicaExit", "Process summary unavailable") }
          }
        } else if (stage == "start") {
          Log.i("ReplicaExit", "WebView recreated in the same process")
          return@execute
        }
        if (upgrade == null && last == "$round/$stage") return@execute
        if (upgrade != null) pss = runCatching { Debug.getPss() }.getOrNull()?.takeIf { it > 0 }
        val edit = prefs.edit().putString("session", session).putInt("pid", Process.myPid())
          .putLong("time", time).putString("stage", stage).putString("round", round)
          .putString("task", upgrade?.optString("task")?.takeIf { it in tasks })
        for (key in counters) {
          val value = if (key == "samplePssKiB") pss else (upgrade?.opt(key) as? Number)?.toLong()
          if (value != null && value >= 0) edit.putLong(key, value) else edit.remove(key)
        }
        if (edit.commit()) {
          last = "$round/$stage"
        } else Log.w("ReplicaExit", "Could not persist sync stage")
      } catch (error: Exception) {
        Log.w("ReplicaExit", "Could not capture process state")
      } finally {
        done(pss)
      }
    }
  }

  internal fun previousReport(app: Context, time: Long): JSONObject? {
    val prefs = app.getSharedPreferences("replica-exit", Context.MODE_PRIVATE)
    val pid = prefs.getInt("pid", 0)
    val since = prefs.getLong("time", 0)
    if (pid <= 0 || since <= 0) return null
    val report = previousExit(app, pid, since, time, prefs.getString("session", null))
      .put("stage", prefs.getString("stage", null)?.takeIf { it in stages })
      .put("round", prefs.getString("round", null)?.takeIf { roundId.matches(it) })
    if (report.optString("stage").startsWith("upgrade-")) {
      report.put("task", prefs.getString("task", null)?.takeIf { it in tasks })
      for (key in counters) prefs.getLong(key, -1).takeIf { it >= 0 }?.let { report.put(key, it) }
    }
    return report
  }

  internal fun previousExit(app: Context, pid: Int, since: Long, time: Long, previous: String?): JSONObject {
    val report = JSONObject().put("pid", pid).put("stageTime", since)
      .put("reason", 0)
    if (Build.VERSION.SDK_INT >= 30 && previous != null) {
      runCatching {
        val service = app.getSystemService(ActivityManager::class.java)
        report.put("lowMemoryReporting", ActivityManager.isLowMemoryKillReportSupported())
        val record = service.getHistoricalProcessExitReasons(null, pid, 8).firstOrNull {
          matchesExit(app.packageName, pid, since, time, previous, it.processName,
            it.pid, it.timestamp, it.processStateSummary)
        }
        if (record != null) {
          report.put("reason", record.reason).put("status", record.status)
            .put("time", record.timestamp).put("importance", record.importance)
          if (record.pss > 0) report.put("pssKiB", record.pss)
          if (record.rss > 0) report.put("rssKiB", record.rss)
          if (Build.VERSION.SDK_INT >= 31 && record.reason == ApplicationExitInfo.REASON_CRASH_NATIVE) {
            val crash = runCatching {
              record.traceInputStream?.use { nativeCrashSummary(it, pid) }
            }.getOrElse { JSONObject().put("state", "unreadable") }
            report.put("crash", crash ?: JSONObject().put("state", "unavailable"))
          }
        }
      }.onFailure { Log.w("ReplicaExit", "Exit history unavailable") }
    }
    return report
  }

  internal fun matchesExit(app: String, pid: Int, since: Long, now: Long, session: String,
                          processName: String?, processId: Int, time: Long, summary: ByteArray?) =
    processName == app && processId == pid && time in since..now &&
      (summary == null || session.toByteArray().contentEquals(summary))
}
