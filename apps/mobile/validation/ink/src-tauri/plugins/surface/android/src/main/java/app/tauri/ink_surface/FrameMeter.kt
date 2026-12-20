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
    private val buckets = mutableMapOf<Int,Int>()
    private var longest = 0.0
    private var interruptions = 0
    private val expiry = Runnable { stop() }

    fun start() {
        stop()
        gaps.clear()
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
            if (previous != 0L && frameTimeNanos > previous) {
                val dt = (frameTimeNanos - previous) / 1000000.0
                longest = maxOf(dt,longest)
                val bucket = minOf(600000,(dt*10).roundToInt())
                if (bucket >= 499 && gaps.size < 64) gaps.add(listOf(previous/1000000.0,dt))
                buckets[bucket] = (buckets[bucket] ?: 0) + 1
            }
            previous = frameTimeNanos
            ink.advance(frameTimeNanos)
        }
        Choreographer.getInstance().postFrameCallback(this)
    }

    fun metrics(): Map<String,Any> {
        if (active) renew()
        val power = ink.context.getSystemService(Context.POWER_SERVICE) as PowerManager
        val thermal = if (Build.VERSION.SDK_INT >= 29) power.currentThermalStatus else -1
        return mapOf("clockMs" to System.nanoTime()/1000000.0, "gaps" to gaps,
                     "heapKiB" to Debug.getNativeHeapAllocatedSize()/1024, "reservedKiB" to Debug.getNativeHeapSize()/1024,
                     "managedKiB" to (Runtime.getRuntime().totalMemory()-Runtime.getRuntime().freeMemory())/1024,
                     "enabled" to active, "memoryKiB" to Debug.getPss(), "measurement" to "pss",
                     "thermal" to thermal, "maxHz" to (ink.display?.refreshRate ?: 0f),
                     "interruptions" to interruptions, "histogram" to buckets.map { listOf(it.key,it.value) },
                     "longest" to longest)
    }
}
