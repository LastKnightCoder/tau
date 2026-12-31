package app.tauri.replica_work

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.util.Log

/** 自动同步期间保护已有宿主，资料库和插件凭据仍由该宿主管理。 */
class ReplicaSyncService : Service() {
  companion object {
    private const val CHANNEL = "tau-replica-sync"
    private const val NOTIFICATION = 0x73796e
    private const val TAG = "TauReplica"

    fun start(context: Context, period: String) {
      val intent = Intent(context, ReplicaSyncService::class.java).putExtra("period", period)
      try {
        if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(intent)
        else context.startService(intent)
      } catch (error: RuntimeException) {
        Log.w(TAG, "sync service unavailable: ${error.javaClass.simpleName}")
      }
    }

    fun stop(context: Context) {
      context.stopService(Intent(context, ReplicaSyncService::class.java))
    }
  }

  private var activePeriod: String? = null
  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val period = intent?.getStringExtra("period")
    val plugin = ReplicaWorkPlugin.current.get()
    if (period == null || plugin == null || !plugin.owns(period)) {
      if (activePeriod?.let { plugin?.owns(it) } != true) stopSelf(startId)
      return START_NOT_STICKY
    }
    try {
      val builder = if (Build.VERSION.SDK_INT >= 26) {
        getSystemService(NotificationManager::class.java).createNotificationChannel(
          NotificationChannel(CHANNEL, getString(R.string.replica_channel), NotificationManager.IMPORTANCE_LOW)
        )
        Notification.Builder(this, CHANNEL)
      } else {
        @Suppress("DEPRECATION")
        Notification.Builder(this)
      }
      builder.setSmallIcon(android.R.drawable.stat_notify_sync)
        .setContentTitle(getString(R.string.replica_notification))
        .setOngoing(true)
        .setOnlyAlertOnce(true)
      packageManager.getLaunchIntentForPackage(packageName)?.let {
        builder.setContentIntent(PendingIntent.getActivity(this, NOTIFICATION, it, PendingIntent.FLAG_IMMUTABLE))
      }
      if (Build.VERSION.SDK_INT >= 29) {
        startForeground(NOTIFICATION, builder.build(), ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
      } else {
        startForeground(NOTIFICATION, builder.build())
      }
      if (plugin.startServicePeriod(period)) activePeriod = period
      else stopSelf(startId)
    } catch (error: RuntimeException) {
      Log.w(TAG, "sync notification unavailable: ${error.javaClass.simpleName}")
      stopSelf(startId)
    }
    return START_NOT_STICKY
  }

  override fun onTimeout(startId: Int, fgsType: Int) {
    if (stopSelfResult(startId)) {
      activePeriod?.let { ReplicaWorkPlugin.current.get()?.endService(it, expired = true) }
    }
  }

  override fun onDestroy() {
    activePeriod?.let { ReplicaWorkPlugin.current.get()?.endService(it) }
    stopForeground(STOP_FOREGROUND_REMOVE)
    super.onDestroy()
  }
}
