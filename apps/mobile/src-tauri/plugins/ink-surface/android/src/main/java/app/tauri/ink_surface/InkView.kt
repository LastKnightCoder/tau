package app.tauri.ink_surface

import android.content.Context
import android.graphics.Canvas
import android.graphics.RectF
import android.util.Base64
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import app.tauri.annotation.InvokeArg
import app.tauri.plugin.Channel
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.hypot
import kotlin.math.roundToInt

@InvokeArg
class InkLayout {
    var epoch = 0
    var occlusion: FloatArray? = null
    var regions: FloatArray? = null
    var pageIds: Array<String>? = null
    var viewportWidth = 0f
    var x = 0f
    var y = 0f
    var width = 0f
    var height = 0f
    var units = 0f
    var mode = 0
    var curve = 1
    var size = 0f
    var response = 0f
    var beta = 0f
    var rgb = 0
    var alpha = 1f
    var refine = false
    var checkShortLine = false
    var holdToShape = false
    var enabled = false
}

private fun InkTrace.belongsTo(layout: InkLayout): Boolean {
    val page = pageId ?: return layout.regions == null
    return layout.pageIds?.contains(page) == true
}

class InkView(context: Context) : View(context) {
    private var channel: Channel? = null
    private var lastEpoch = -1
    private var spec: InkLayout? = null
    private var owner = -1
    private var sequence = 0
    private var current: InkTrace? = null
    private var candidate: InkTrace? = null
    private var holdX = Float.NaN
    private var holdY = Float.NaN
    private var holdWork: Runnable? = null
    private val pending = mutableListOf<InkTrace>()
    private val controls = mutableListOf<RectF>()

    fun connect(next: Channel): Map<String, Any> {
        val retired = pending.size
        channel = null
        cancel()
        pending.clear()
        spec = null
        visibility = INVISIBLE
        channel = next
        return mapOf("epoch" to lastEpoch, "retired" to retired, "packedStroke" to true)
    }

    fun configure(layout: InkLayout, web: WebView) {
        val parent = web.parent as? ViewGroup ?: error("页面没有宿主")
        require(layout.units > 0 && layout.width > 0 && layout.height > 0)
        if (layout.epoch <= lastEpoch) return
        lastEpoch = layout.epoch
        val nextWidth = (web.width * layout.width).roundToInt()
        val nextHeight = (web.height * layout.height).roundToInt()
        val nextX = web.x + web.width * layout.x
        val nextY = web.y + web.height * layout.y
        // 缩放回执可能晚于落笔。画布区域不变时，当前笔继续使用落笔时的采样单位。
        if (!layout.enabled || this.parent !== parent || width != nextWidth || height != nextHeight ||
            x != nextX || y != nextY || current?.belongsTo(layout) == false) interrupt()
        if (this.parent !== parent) {
            (this.parent as? ViewGroup)?.removeView(this)
            parent.addView(this)
        }
        layoutParams = layoutParams.apply {
            width = nextWidth
            height = nextHeight
        }
        x = nextX
        y = nextY
        spec = layout
        updateControls()
        visibility = if (layout.enabled || pending.isNotEmpty()) VISIBLE else INVISIBLE
        invalidate()
    }

    private fun updateControls() {
        controls.clear()
        val boxes = spec?.occlusion ?: return
        for (i in 0 until boxes.size - 3 step 4) {
            controls.add(RectF(boxes[i] * width, boxes[i + 1] * height,
                (boxes[i] + boxes[i + 2]) * width, (boxes[i + 1] + boxes[i + 3]) * height))
        }
    }

    override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
        super.onSizeChanged(w, h, oldw, oldh)
        updateControls()
    }

    override fun onDraw(canvas: Canvas) {
        for (box in controls) {
            if (android.os.Build.VERSION.SDK_INT >= 26) canvas.clipOutRect(box)
            else {
                @Suppress("DEPRECATION")
                canvas.clipRect(box, android.graphics.Region.Op.DIFFERENCE)
            }
        }
        val layout = spec ?: return
        for (trace in pending) if (trace.belongsTo(layout)) drawStroke(canvas, trace)
        (candidate ?: current)?.let { drawStroke(canvas, it) }
    }

    private fun drawStroke(canvas: Canvas, trace: InkTrace) {
        canvas.save()
        trace.pageClip?.let { canvas.clipRect(it) }
        val ratio = width / trace.units
        canvas.scale(ratio, ratio)
        trace.fill(canvas)
        canvas.restore()
    }

    override fun onWindowFocusChanged(focus: Boolean) {
        super.onWindowFocusChanged(focus)
        if (!focus) interrupt()
    }

    private fun interrupt() {
        if (current?.pageClip != null) finish(interrupted = true) else cancel()
    }

    private fun clearHold() {
        holdWork?.let { removeCallbacks(it) }
        holdWork = null
        holdX = Float.NaN
        holdY = Float.NaN
        candidate = null
    }

    private fun updateHold(trace: InkTrace, rows: FloatArray, used: Int) {
        if (!trace.spec.holdToShape) return
        val zoom = trace.spec.viewportWidth * trace.spec.width / trace.units
        var moved = false
        for (i in 0 until used step 4) {
            if (hypot(rows[i] - holdX, rows[i + 1] - holdY) * zoom <= 3f) continue
            holdX = rows[i]
            holdY = rows[i + 1]
            moved = true
        }
        if (!moved) return
        holdWork?.let { removeCallbacks(it) }
        candidate = null
        if (trace.size !in 8..4096 * 4) return
        val work = Runnable {
            if (current !== trace) return@Runnable
            candidate = trace.fittedShape(zoom) ?: return@Runnable
            invalidate()
        }
        holdWork = work
        postDelayed(work, 300L)
    }

    private fun cancel() {
        val trace = current ?: return
        clearHold()
        current = null
        owner = -1
        channel?.sendObject(mapOf("kind" to "cancel", "epoch" to trace.spec.epoch, "id" to trace.id))
        invalidate()
    }

    private fun finish(interrupted: Boolean = false) {
        val original = current ?: return
        val shape = if (interrupted) null else candidate
        val trace = shape ?: original
        clearHold()
        if (trace.size == 0) return cancel()
        if (shape == null) trace.finishLine()
        owner = -1
        current = null
        pending.add(trace)
        invalidate()
        val bytes = ByteArray(trace.size * Float.SIZE_BYTES)
        ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN).asFloatBuffer().put(trace.raw, 0, trace.size)
        channel?.sendObject(mapOf(
            "kind" to "stroke", "epoch" to trace.spec.epoch, "id" to trace.id,
            "rawBytes" to Base64.encodeToString(bytes, Base64.NO_WRAP), "fitted" to (shape != null)
        ))
    }

    fun acknowledge(id: Int) {
        if (!pending.removeAll { it.id == id }) return
        if (spec?.enabled == false && pending.isEmpty()) visibility = INVISIBLE
        invalidate()
    }

    private fun sample(event: MotionEvent, index: Int) {
        val trace = current ?: return
        if (width == 0 || index < 0) return
        val ratio = trace.units / width
        val rows = FloatArray((event.historySize + 1) * 4)
        var used = 0
        fun collect(localX: Float, localY: Float, pressure: Float, tick: Long) {
            val px = localX * ratio
            val py = localY * ratio
            val p = pressure.coerceIn(0f, 1f)
            val elapsed = maxOf(0, tick - trace.start / 1_000_000L).toFloat()
            val last = if (used == 0) trace.raw else rows
            val n = if (used == 0) trace.size else used
            if (n > 0) {
                if (elapsed < last[n-1]) return
                if (elapsed == last[n-1] && last[n-4] == px && last[n-3] == py && last[n-2] == p) return
            }
            rows[used++] = px
            rows[used++] = py
            rows[used++] = p
            rows[used++] = elapsed
        }
        for (i in 0 until event.historySize) {
            collect(event.getHistoricalX(index, i), event.getHistoricalY(index, i),
                    event.getHistoricalPressure(index, i), event.getHistoricalEventTime(i))
        }
        collect(event.getX(index), event.getY(index), event.getPressure(index), event.eventTime)
        if (!trace.append(if (used == rows.size) rows else rows.copyOf(used))) cancel()
        else {
            updateHold(trace, rows, used)
            invalidate()
        }
    }

    // 多指按下和抬起时，事件也携带当前笔的位置。指针下标会变，按落笔时的编号取样。
    private fun sampleOwner(event: MotionEvent) {
        if (owner >= 0) sample(event, event.findPointerIndex(owner))
    }

    private fun acceptsPenAt(localX: Float, localY: Float): Boolean =
        localX in 0f..width.toFloat() &&
            localY in 0f..height.toFloat() &&
            controls.none { it.contains(localX, localY) }

    // 由父容器分发各指针，笔层不接管 WebView 已开始的触摸序列。
    override fun onTouchEvent(event: MotionEvent): Boolean {
        val layout = spec ?: return false
        if (!layout.enabled || channel == null) return false
        val index = event.actionIndex
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN, MotionEvent.ACTION_POINTER_DOWN -> {
                if (event.actionMasked == MotionEvent.ACTION_DOWN) cancel()
                if (owner >= 0) {
                    sampleOwner(event)
                } else {
                    if (!event.isPen(index) || !acceptsPenAt(event.getX(index), event.getY(index))) return false
                    val trace = InkTrace(sequence + 1, layout, event.eventTime * 1_000_000L)
                    var region = -1
                    layout.regions?.let { pages ->
                        val ids = layout.pageIds ?: return false
                        if (pages.size != ids.size * 5) return false
                        for (i in pages.indices step 5) {
                            val page = RectF(
                                pages[i] * width, pages[i + 1] * height,
                                (pages[i] + pages[i + 2]) * width, (pages[i + 1] + pages[i + 3]) * height
                            )
                            if (page.contains(event.getX(index), event.getY(index)) && pages[i + 4] > 0) {
                                region = i / 5
                                trace.pageId = ids[region]
                                trace.pageClip = page
                                trace.units = pages[i + 4]
                                break
                            }
                        }
                        if (region < 0) return false
                    }
                    requestUnbufferedDispatch(event)
                    parent.requestDisallowInterceptTouchEvent(true)
                    owner = event.getPointerId(index)
                    sequence++
                    current = trace
                    channel?.sendObject(mapOf("kind" to "begin", "epoch" to layout.epoch, "id" to sequence, "region" to region))
                    sample(event, index)
                }
            }
            MotionEvent.ACTION_MOVE -> sampleOwner(event)
            MotionEvent.ACTION_UP, MotionEvent.ACTION_POINTER_UP -> {
                if (event.getPointerId(index) != owner) sampleOwner(event)
                else if (event.cancelledUp()) cancel()
                else {
                    sample(event, index)
                    finish()
                }
            }
            MotionEvent.ACTION_CANCEL -> cancel()
        }
        return true
    }
}
