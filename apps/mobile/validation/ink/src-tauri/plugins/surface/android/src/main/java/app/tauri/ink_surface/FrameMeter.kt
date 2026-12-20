package app.tauri.ink_surface

import android.content.Context
import android.os.Build
import android.os.Debug
import android.os.PowerManager
import android.view.Choreographer
import kotlin.math.roundToInt

class FrameMeter(private val ink: InkView) : Choreographer.FrameCallback {
    private var active = false
    private val gaps = mutableListOf<List<Double>>()
    private var previous = 0L
    private var entered = 0L
    private var threadCpu = 0L
    private var work = 0L
    private var maxWork = 0L
    private val finishMs = mutableListOf<Double>()
    private val callbacks = mutableListOf<Map<String,Double>>()
    private val buckets = mutableMapOf<Int,Int>()
    private var longest = 0.0
    private var interruptions = 0
    private val expiry = Runnable { stop() }

    fun start() {
        stop()
        gaps.clear()
        callbacks.clear()
        finishMs.clear()
        maxWork = 0L
        buckets.clear()
        longest = 0.0
        previous = 0
        interruptions = 0
        active = true
        ink.keepScreenOn = true
        Choreographer.getInstance().postFrameCallback(this)
        renew()
    }

    private fun renew() {
        ink.removeCallbacks(expiry)
        ink.postDelayed(expiry,75000)
    }

    fun stop() {
        if (!active) return
        active = false
        ink.keepScreenOn = false
        ink.removeCallbacks(expiry)
        Choreographer.getInstance().removeFrameCallback(this)
    }

    override fun doFrame(frameTimeNanos: Long) {
        if (!active) return
        if (!ink.hasWindowFocus()) {
            if (previous != 0L) interruptions++
            previous = 0
        } else {
            val now = System.nanoTime()
            val cpu = Debug.threadCpuTimeNanos()
            if (previous != 0L && frameTimeNanos > previous) {
                val dt = (frameTimeNanos - previous) / 1000000.0
                longest = maxOf(dt,longest)
                val bucket = minOf(600000,(dt*10).roundToInt())
                if (bucket >= 499 && gaps.size < 64) {
                    gaps.add(listOf(previous/1000000.0,dt))
                    // 帧时间戳可能早于回调，线程 CPU 时间也不包括被挂起的时间。
                    callbacks.add(mapOf(
                        "interval" to (now-entered)/1000000.0,
                        "threadCpu" to (cpu-threadCpu)/1000000.0,
                        "previousWork" to work/1000000.0,
                        "previousLag" to (entered-previous)/1000000.0,
                        "lag" to (now-frameTimeNanos)/1000000.0
                    ))
                }
                buckets[bucket] = (buckets[bucket] ?: 0) + 1
            }
            previous = frameTimeNanos
            entered = now
            threadCpu = cpu
            val finished = ink.advance(frameTimeNanos)
            work = System.nanoTime()-now
            if (finished && finishMs.size < 64) finishMs.add(work/1000000.0)
            maxWork = maxOf(maxWork,work)
        }
        Choreographer.getInstance().postFrameCallback(this)
    }

    fun metrics(): Map<String,Any> {
        if (active) renew()
        val power = ink.context.getSystemService(Context.POWER_SERVICE) as PowerManager
        val thermal = if (Build.VERSION.SDK_INT >= 29) power.currentThermalStatus else -1
        return mapOf("clockMs" to System.nanoTime()/1000000.0, "gaps" to gaps,
                     "callbacks" to callbacks, "maxWorkMs" to maxWork/1000000.0, "finishMs" to finishMs,
                     "heapKiB" to Debug.getNativeHeapAllocatedSize()/1024, "reservedKiB" to Debug.getNativeHeapSize()/1024,
                     "managedKiB" to (Runtime.getRuntime().totalMemory()-Runtime.getRuntime().freeMemory())/1024,
                     "enabled" to active, "memoryKiB" to Debug.getPss(), "measurement" to "pss",
                     "thermal" to thermal, "maxHz" to (ink.display?.refreshRate ?: 0f),
                     "interruptions" to interruptions, "histogram" to buckets.map { listOf(it.key,it.value) },
                     "longest" to longest)
    }
}
