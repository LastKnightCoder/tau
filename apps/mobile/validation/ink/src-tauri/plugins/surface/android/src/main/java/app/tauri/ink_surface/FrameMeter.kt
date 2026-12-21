package app.tauri.ink_surface

import android.content.Context
import android.os.Build
import android.os.Debug
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.os.PowerManager
import android.view.Choreographer
import android.view.FrameMetrics
import android.view.Window
import java.util.TreeMap
import kotlin.math.roundToInt

// 只在调度对照中记录到期后仍未执行的区间。与显示时间分开，不依赖 Choreographer。
private class Pulse(private val handler: Handler) : Runnable {
    private val late = mutableListOf<List<Double>>()
    private var due = 0L
    private var ticks = 0
    private var dropped = 0
    private var running = true

    init { schedule() }

    private fun schedule() {
        due = System.nanoTime() + 16_000_000L
        handler.postDelayed(this, 16)
    }

    @Synchronized
    override fun run() {
        if (!running) return
        val dt = System.nanoTime() - due
        ticks++
        if (dt >= 16_000_000L) {
            if (late.size < 128) late.add(listOf(due/1000000.0, dt/1000000.0))
            else dropped++
        }
        schedule()
    }

    @Synchronized
    fun snapshot() = mapOf("ticks" to ticks, "dropped" to dropped, "late" to late.toList())

    @Synchronized
    fun stop() {
        running = false
        handler.removeCallbacks(this)
    }
}

// FrameMetrics 供系统重复使用。只在回调内读取数值，独立统计被系统丢弃的通知。
private class WindowFrames : Window.OnFrameMetricsAvailableListener {
    private var count = 0
    private var dropped = 0
    private val fields = linkedMapOf(
        "total" to FrameMetrics.TOTAL_DURATION,
        "delay" to FrameMetrics.UNKNOWN_DELAY_DURATION,
        "input" to FrameMetrics.INPUT_HANDLING_DURATION,
        "animation" to FrameMetrics.ANIMATION_DURATION,
        "layout" to FrameMetrics.LAYOUT_MEASURE_DURATION,
        "draw" to FrameMetrics.DRAW_DURATION,
        "sync" to FrameMetrics.SYNC_DURATION,
        "commands" to FrameMetrics.COMMAND_ISSUE_DURATION,
        "swap" to FrameMetrics.SWAP_BUFFERS_DURATION
    ).apply {
        if (Build.VERSION.SDK_INT >= 31) put("gpu", FrameMetrics.GPU_DURATION)
    }
    private val costs = fields.mapValues { LongArray(4) }
    private var worst = emptyMap<String,Double>()
    // 后台仅保留一轮，回传长间隔起点及其上一张窗口帧，区分跨帧等待。
    private class Sample(val intended: Long, val stages: LongArray)
    private val byVsync = TreeMap<Long, Sample>()
    private val ambiguous = mutableSetOf<Long>()
    private var repeated = 0
    private var conflicting = 0
    private var untimed = 0
    private var overflow = 0

    private fun index(frame: FrameMetrics) {
        if (Build.VERSION.SDK_INT < 26) {
            untimed++
            return
        }
        val vsync = frame.getMetric(FrameMetrics.VSYNC_TIMESTAMP)
        val intended = frame.getMetric(FrameMetrics.INTENDED_VSYNC_TIMESTAMP)
        val prior = byVsync[vsync]
        when {
            vsync <= 0 -> untimed++
            prior != null -> {
                var same = prior.intended == intended
                fields.values.forEachIndexed { i, metric ->
                    if (prior.stages[i] != frame.getMetric(metric)) same = false
                }
                if (same) repeated++ else {
                    // 相同帧时间的阶段数据相互矛盾时，保留全量统计，放弃该时刻的配对。
                    conflicting++
                    ambiguous.add(vsync)
                }
            }
            byVsync.size >= 2048 -> overflow++
            else -> {
                val stages = LongArray(fields.size)
                fields.values.forEachIndexed { i, metric -> stages[i] = frame.getMetric(metric) }
                byVsync[vsync] = Sample(intended, stages)
            }
        }
    }

    @Synchronized
    override fun onFrameMetricsAvailable(window: Window, frame: FrameMetrics, missed: Int) {
        count++
        dropped += missed
        val peak = frame.getMetric(FrameMetrics.TOTAL_DURATION) > costs.getValue("total")[3]
        val sample = if (peak) mutableMapOf<String,Double>() else null
        index(frame)
        for ((key,metric) in fields) {
            val ns = frame.getMetric(metric)
            if (ns < 0) continue
            val row = costs.getValue(key)
            row[0]++
            if (ns >= 16_666_667L) row[1]++
            if (ns >= 49_900_000L) row[2]++
            row[3] = maxOf(row[3], ns)
            sample?.put(key, ns/1000000.0)
        }
        if (sample != null) {
            if (Build.VERSION.SDK_INT >= 26) {
                sample["intended"] = frame.getMetric(FrameMetrics.INTENDED_VSYNC_TIMESTAMP)/1000000.0
                sample["vsync"] = frame.getMetric(FrameMetrics.VSYNC_TIMESTAMP)/1000000.0
            }
            worst = sample
        }
    }

    private fun details(time: Long?): Map<String, Double> {
        if (time == null || time in ambiguous) return emptyMap()
        val row = byVsync[time] ?: return emptyMap()
        val sample = mutableMapOf("vsync" to time/1000000.0)
        if (row.intended > 0) sample["intended"] = row.intended/1000000.0
        fields.keys.forEachIndexed { i, key ->
            if (row.stages[i] >= 0) sample[key] = row.stages[i]/1000000.0
        }
        return sample
    }

    @Synchronized
    fun snapshot(gapStarts: List<Long>, firstDraw: Long?) = mapOf(
        "count" to count, "dropped" to dropped, "worst" to worst,
        "omitted" to count - byVsync.size,
        "index" to mapOf("indexed" to byVsync.size, "repeated" to repeated,
                         "conflicting" to conflicting, "untimed" to untimed, "overflow" to overflow),
        "ambiguous" to ambiguous.size,
        "beforeGaps" to gapStarts.map { details(it) },
        "priorFrames" to gapStarts.map { details(byVsync.lowerKey(it)) },
        "firstDraw" to details(firstDraw),
        "stages" to costs.mapValues { (_, row) ->
            mapOf("n" to row[0], "over16" to row[1], "over49" to row[2], "max" to row[3]/1000000.0)
        }
    )
}

// 只跟踪短笔回放的第一笔，不保留轨迹。onDraw 返回、窗口完成和实际出光分开解释。
internal class FirstInk {
    var id = 0
    var started = 0L
    var batch = 0L
    var points = 0
    var drawn = 0L
    var vsync = 0L
    var firstCallback = 0L

    fun snapshot() = mapOf(
        "id" to id, "started" to started/1000000.0, "batch" to batch/1000000.0,
        "points" to points, "drawn" to drawn/1000000.0, "vsync" to vsync/1000000.0,
        "firstCallback" to firstCallback/1000000.0
    )
}

class FrameMeter(private val ink: InkView, private val window: Window) : Choreographer.FrameCallback {
    private var active = false
    private var catchUp = false
    private val gaps = mutableListOf<List<Double>>()
    private val gapStarts = mutableListOf<Long>()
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

    private var reference: HandlerThread? = null
    private var background: Pulse? = null
    private var main: Pulse? = null
    private var windowFrames: WindowFrames? = null

    fun start(observe: Boolean, catchUp: Boolean, startup: Boolean) {
        stop()
        ink.firstInk = if (startup) FirstInk() else null
        this.catchUp = catchUp
        if (observe) {
            val thread = HandlerThread("InkFrameProbe")
            thread.start()
            reference = thread
            val handler = Handler(thread.looper)
            background = Pulse(handler)
            windowFrames = WindowFrames().also {
                window.addOnFrameMetricsAvailableListener(it, handler)
            }
            main = Pulse(Handler(Looper.getMainLooper()))
        }
        gaps.clear()
        gapStarts.clear()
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
        ink.firstInk = null
        windowFrames?.let { window.removeOnFrameMetricsAvailableListener(it) }
        windowFrames = null
        main?.stop()
        background?.stop()
        reference?.quitSafely()
        main = null
        background = null
        reference = null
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
                    gapStarts.add(previous)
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
            // 刷新间隔仍按系统原始帧时间记录。回放可补上回调等待期间已到期的点。
            val finished = ink.advance(if (catchUp) now else frameTimeNanos)
            ink.firstInk?.let { first ->
                if (first.firstCallback == 0L) first.firstCallback = now
                if (first.batch != 0L && first.drawn == 0L) first.vsync = frameTimeNanos
            }
            work = System.nanoTime()-now
            if (finished && finishMs.size < 64) finishMs.add(work/1000000.0)
            maxWork = maxOf(maxWork,work)
        }
        Choreographer.getInstance().postFrameCallback(this)
    }

    fun snapshot(): MutableMap<String,Any> {
        if (active) renew()
        val power = ink.context.getSystemService(Context.POWER_SERVICE) as PowerManager
        val thermal = if (Build.VERSION.SDK_INT >= 29) power.currentThermalStatus else -1
        // 后台序列化时下一帧可能已经追加，所有列表必须对应同一个采样时刻。
        val result = mutableMapOf<String,Any>("clockMs" to System.nanoTime()/1000000.0, "gaps" to gaps.toList(),
                     "callbacks" to callbacks.toList(), "maxWorkMs" to maxWork/1000000.0, "finishMs" to finishMs.toList(),
                     "heapKiB" to Debug.getNativeHeapAllocatedSize()/1024, "reservedKiB" to Debug.getNativeHeapSize()/1024,
                     "managedKiB" to (Runtime.getRuntime().totalMemory()-Runtime.getRuntime().freeMemory())/1024,
                     "enabled" to active, "catchUp" to catchUp, "measurement" to "pss",
                     "thermal" to thermal, "maxHz" to (ink.display?.refreshRate ?: 0f),
                     "interruptions" to interruptions, "histogram" to buckets.map { listOf(it.key,it.value) },
                     "longest" to longest)
        main?.let { result["mainPulse"] = it.snapshot() }
        background?.let { result["workerPulse"] = it.snapshot() }
        val first = ink.firstInk
        if (first != null) result["firstInk"] = first.snapshot()
        windowFrames?.let { result["windowFrames"] = it.snapshot(gapStarts, first?.vsync) }
        return result
    }
}
