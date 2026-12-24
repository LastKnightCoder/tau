package app.tauri.ink_surface

import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.RectF
import android.graphics.Paint
import android.graphics.Path
import android.util.Base64
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import app.tauri.annotation.InvokeArg
import app.tauri.plugin.Channel
import java.lang.ref.WeakReference
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.abs
import kotlin.math.hypot
import kotlin.math.roundToInt
import kotlin.math.sqrt

@InvokeArg
class InkLayout {
    var epoch = 0
    var turn=0
    var cos=1f
    var sin=0f
    var pdfPage=false
    var occlusion: FloatArray? = null
    var x = 0f
    var y = 0f
    var width = 0f
    var height = 0f
    var originX = 0f
    var originY = 0f
    var units = 0f
    var mode = 0
    var curve = 1
    var size = 0f
    var response = 0f
    var beta = 0f
    var rgb = 0
    var alpha = 1f
    var erasing = false
    var pagePreview = false
    var tiledPreview = false
    var directPreview = false
    var releaseGeometry = false
    var refine = false
    var checkShortLine = false
    var viewPreview = false
    var webInput = false
    var enabled = false
    var penOnly = false
    var passFingers = false
}

private object InkNative {
    external fun shortenedLine(input: FloatArray, len: Int, x: Float, y: Float, diameter: Float): Boolean
    external fun envelope(input: FloatArray, offset: Int, len: Int, previous: Int, mode: Int,
                          out: FloatArray, stable: IntArray): Int
    external fun filter(rows: FloatArray, start: Boolean, mode: Int,
                        width: Float, response: Float, beta: Float, curve:Int): Boolean
}

private class Trace(val id: Int, val spec: InkLayout, val source: String, val start: Long) {
    val path = Path()
    private val tail = if (spec.refine) Path() else null
    val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = spec.rgb or Color.BLACK
        alpha = (255 * spec.alpha).roundToInt()
    }
    var size = 0
    var raw = FloatArray(256)
    var cooked = FloatArray(256)
    private var points = FloatArray(0)
    private val stable = IntArray(1)
    val capacityBytes get() = (raw.size + cooked.size + points.size)*Float.SIZE_BYTES
    var previewOffset = 0
    var batches = 0
    var filterUs = 0.0
    var previewEncodeUs = 0.0

    fun append(input: FloatArray): Boolean {
        if (input.isEmpty()) return true
        if (input.size % 4 != 0 || size + input.size > 800000) return false
        val geometry = input.copyOf()
        val before = System.nanoTime()
        if (!InkNative.filter(geometry, size == 0, spec.mode, spec.size, spec.response, spec.beta,spec.curve)) {
            return false
        }
        filterUs += (System.nanoTime() - before) / 1000.0
        batches++
        if (size + input.size > raw.size) {
            val capacity = maxOf(raw.size * 2, size + input.size)
            raw = raw.copyOf(capacity)
            cooked = cooked.copyOf(capacity)
        }
        input.copyInto(raw, size)
        geometry.copyInto(cooked, size)
        if (spec.tiledPreview || spec.erasing) {
            size += input.size
            return true
        }
        if (tail == null) {
            appendPath(cooked, size, size + input.size, path)
        } else {
            val previous = minOf(4, size / 4)
            val begin = size - previous * 4
            val count = size + input.size - begin
            // 与核心每段最多八个绘制点的上限一致，接触期间复用。
            if (points.size < count * 8) points = FloatArray(maxOf(256, count * 8))
            val end = InkNative.envelope(cooked,begin,count,previous,spec.mode,points,stable)
            if (end <= 0 || stable[0] !in 4..end) return false
            appendPath(points, if (previous == 0) 0 else 4, stable[0], path)
            tail.rewind()
            appendPath(points, stable[0], end, tail)
        }
        size += input.size
        return true
    }

    fun finishLine() {
        if (!spec.checkShortLine || source != "pen" || size < 8 || raw[size-2] != 0f) return
        if (!InkNative.shortenedLine(raw, size, cooked[size-4], cooked[size-3], cooked[size-2])) return
        for (index in 0 until size step 4) {
            cooked[index] = raw[index]
            cooked[index+1] = raw[index+1]
        }
        path.rewind()
        tail?.rewind()
        appendPath(cooked, 0, size, path)
    }

    private fun appendPath(rows: FloatArray, offset: Int, end: Int, path: Path) {
        for (index in offset until end step 4) {
            val x = rows[index]
            val y = rows[index+1]
            val r = rows[index+2] / 2
            path.addCircle(x, y, r, Path.Direction.CW)
            if (index == 0) continue
            val px = rows[index-4]
            val py = rows[index-3]
            val old = rows[index-2] / 2
            val dx = x - px
            val dy = y - py
            val length = hypot(dx, dy)
            if (length <= abs(old-r)) continue
            val s = (old-r) / length
            val c = sqrt(1-s*s)
            val ax = (dx*s + dy*c) / length
            val ay = (dy*s - dx*c) / length
            val bx = (dx*s - dy*c) / length
            val by = (dy*s + dx*c) / length
            path.moveTo(px+ax*old, py+ay*old)
            path.lineTo(x+ax*r, y+ay*r)
            path.lineTo(x+bx*r, y+by*r)
            path.lineTo(px+bx*old, py+by*old)
            path.close()
        }
    }

    fun preview(channel: Channel?, web: WebView? = null) {
        if (channel != null && size > previewOffset) {
            val encodeStart = System.nanoTime()
            val offset = previewOffset
            previewOffset = size
            if (web != null && source == "synthetic" && spec.viewPreview && spec.tiledPreview) {
                // 只发送合成预览的数字参数，提交和确认仍走原通道。
                val sent = System.nanoTime()/1000000.0
                val script = buildString(80 + (size-offset)*12) {
                    append("window.tauInkPreview?.(").append(spec.epoch).append(',')
                    append(id).append(',').append(sent).append(',').append(offset).append(",[")
                    for (index in offset until size) {
                        if (index != offset) append(',')
                        append(cooked[index])
                    }
                    append("])")
                }
                previewEncodeUs += (System.nanoTime()-encodeStart)/1000.0
                web.evaluateJavascript(script,null)
                return
            }
            val field = if (spec.tiledPreview) "cooked" else "raw"
            val rows = (if (spec.tiledPreview) cooked else raw).copyOfRange(offset, size)
            channel.sendObject(mapOf("kind" to "preview", "epoch" to spec.epoch, "id" to id,
                                      "sentMs" to System.nanoTime()/1000000.0, "offset" to offset, field to rows))
        }
    }

    fun draw(canvas: Canvas, width: Int, channel: Channel? = null) {
        if (spec.pagePreview) {
            if (!spec.directPreview) preview(channel)
            return
        }
        canvas.save()
        val ratio = width / spec.units
        canvas.scale(ratio, ratio)
        canvas.rotate(90f * spec.turn)
        canvas.translate(-spec.originX, -spec.originY)
        if (spec.erasing) {
            if (channel != null && size >= 4) {
                paint.style = Paint.Style.STROKE
                paint.strokeWidth = 2.6f / ratio
                paint.color = 0xd9924529.toInt()
                canvas.drawCircle(raw[size-4], raw[size-3], spec.size/2, paint)
                if (size > previewOffset) {
                    val rows = raw.copyOfRange(maxOf(0,previewOffset-4),size)
                    previewOffset = size
                    channel.sendObject(mapOf("kind" to "erase","epoch" to spec.epoch,
                                              "id" to id,"raw" to rows))
                }
            }
        } else {
            canvas.drawPath(path, paint)
            if (tail != null) canvas.drawPath(tail, paint)
        }
        canvas.restore()
    }
}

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

class InkView(context: Context) : View(context) {
    private var channel: Channel? = null
    private var lastEpoch = -1
    private var spec: InkLayout? = null
    private var owner = -1
    private val webPen = WebPen()
    private var lastPenNs: Long? = null
    private var sequence = 0
    private var webView: WeakReference<WebView>? = null
    private var current: Trace? = null
    private var playback: FloatArray? = null
    private var interruptedPlayback = false
    internal var firstInk: FirstInk? = null
    private class Pending(val id: Int, val overlay: Trace?)
    private val pending = mutableListOf<Pending>()
    private var heldBytes = 0
    private val counters = mutableMapOf<String, Int>()

    fun metrics(): Map<String, Any> = mapOf(
        "counters" to counters, "pending" to pending.size, "heldBytes" to heldBytes, "active" to (current != null),
        "epoch" to lastEpoch, "rect" to listOf(x, y, width, height)
    )

    // 旧页面的临时预览不能混入重载后的稿件，撤下它们也不代表保存成功。
    fun connect(next: Channel): Map<String, Any> {
        val retired = pending.size
        channel = null
        cancel("reloaded")
        if (retired > 0) count("retiredPreviews", retired)
        pending.clear()
        heldBytes = 0
        spec = null
        webPen.reset()
        interruptedPlayback = false
        visibility = INVISIBLE
        channel = next
        return mapOf("epoch" to lastEpoch, "retired" to retired, "packedStroke" to true)
    }

    fun configure(layout: InkLayout, web: WebView) {
        val parent = web.parent as? ViewGroup ?: error("页面没有宿主")
        require(layout.units > 0 && layout.width > 0 && layout.height > 0)
        if (layout.epoch <= lastEpoch) return
        lastEpoch = layout.epoch
        if (!layout.webInput) webPen.reset()
        webView = WeakReference(web)
        if (spec?.epoch != layout.epoch) cancel("changed")
        if (this.parent !== parent) {
            (this.parent as? ViewGroup)?.removeView(this)
            parent.addView(this)
        }
        layoutParams = layoutParams.apply {
            width = (web.width * layout.width).roundToInt()
            height = (web.height * layout.height).roundToInt()
        }
        x = web.x + web.width * layout.x
        y = web.y + web.height * layout.y
        spec = layout
        visibility = if (layout.enabled || pending.isNotEmpty()) VISIBLE else INVISIBLE
        invalidate()
    }

    private fun cover(): RectF? {
        val box = spec?.occlusion ?: return null
        if (box.size != 4) return null
        return RectF(box[0]*width,box[1]*height,(box[0]+box[2])*width,(box[1]+box[3])*height)
    }

    override fun onDraw(canvas: Canvas) {
        cover()?.let { box ->
            val radius = 12f*resources.displayMetrics.density
            val outside = Path().apply {
                fillType = Path.FillType.EVEN_ODD
                addRect(0f,0f,width.toFloat(),height.toFloat(),Path.Direction.CW)
                addRoundRect(box,radius,radius,Path.Direction.CW)
            }
            canvas.clipPath(outside)
        }
        for (trace in pending) trace.overlay?.draw(canvas, width)
        current?.draw(canvas, width, channel)
        firstInk?.let { first ->
            if (first.drawn == 0L && first.batch != 0L && current?.id == first.id) {
                first.drawn = System.nanoTime()
            }
        }
        if (current != null || pending.isNotEmpty()) count("draw")
    }

    private fun count(name: String, n: Int = 1) {
        counters[name] = (counters[name] ?: 0) + n
    }

    override fun onWindowFocusChanged(focus: Boolean) {
        super.onWindowFocusChanged(focus)
        if (!focus) cancel("background")
    }

    private fun cancel(reason: String) {
        val trace = current ?: return
        count(trace.source + "Interrupted")
        count(reason)
        if (playback != null) {
            playback = null
            channel?.sendObject(mapOf("kind" to "interrupted","id" to trace.id,"reason" to reason))
        }
        if (owner >= 0 || trace.spec.erasing || trace.spec.pagePreview) {
            channel?.sendObject(mapOf("kind" to "cancel","epoch" to trace.spec.epoch,"id" to trace.id))
        }
        owner = -1
        current = null
        invalidate()
    }

    private fun begin(source: String, start: Long): Boolean {
        val layout = spec ?: return false
        if (!layout.enabled || channel == null) return false
        val recentPen = lastPenNs?.let { start - it < 350_000_000L } == true
        if ((source == "touch" && (layout.penOnly || current != null || recentPen)) ||
            (source == "pen" && current?.source == "pen")) {
            count("ignored")
            return false
        }
        if (current != null) cancel("preempted")
        if (source == "pen") lastPenNs = start
        current = Trace(++sequence, layout, source, start)
        if (layout.passFingers) channel?.sendObject(mapOf("kind" to "begin", "epoch" to layout.epoch, "id" to sequence))
        count(source + "Down")
        count("down")
        return true
    }

    private fun append(input: FloatArray): Boolean {
        val stroke = current ?: return false
        if (!stroke.append(input)) {
            cancel("invalid")
            channel?.sendObject(mapOf("kind" to "error", "id" to stroke.id, "epoch" to stroke.spec.epoch))
            return false
        }
        if (stroke.spec.directPreview) stroke.preview(channel, webView?.get()) else invalidate()
        return true
    }

    private fun finish() {
        val trace = current ?: return
        if (trace.size == 0) return cancel("empty")
        trace.finishLine()
        if (trace.source == "pen" && owner < 0) lastPenNs = System.nanoTime()
        owner = -1
        current = null
        val overlay = if (trace.spec.directPreview && trace.spec.releaseGeometry) null else trace
        pending.add(Pending(trace.id, overlay))
        heldBytes += overlay?.capacityBytes ?: 0
        counters["pendingBytesPeak"] = maxOf(counters["pendingBytesPeak"] ?: 0, heldBytes)
        counters["strokeBytesPeak"] = maxOf(counters["strokeBytesPeak"] ?: 0, trace.capacityBytes)
        count(trace.source + "Up")
        count("up")
        counters["maxPending"] = maxOf(counters["maxPending"] ?: 0, pending.size)
        if (!trace.spec.directPreview) invalidate()
        val fields = mutableMapOf<String,Any>(
            "kind" to "stroke", "epoch" to trace.spec.epoch, "id" to trace.id,
            "source" to trace.source, "batches" to trace.batches,
            "startMs" to trace.start/1000000.0, "upMs" to System.nanoTime()/1000000.0,
            "filterUs" to trace.filterUs,
            "previewEncodeUs" to trace.previewEncodeUs
        )
        // 原始点和滤波点各保留一份完整 Float32，避免在主线程逐点转十进制。
        val bytes = ByteArray(trace.size * 8)
        val floats = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN).asFloatBuffer()
        floats.put(trace.raw, 0, trace.size)
        floats.put(trace.cooked, 0, trace.size)
        fields["samples"] = Base64.encodeToString(bytes, Base64.NO_WRAP)
        channel?.sendObject(fields)
    }

    fun acknowledge(id: Int, accepted: Boolean) {
        val index = pending.indexOfFirst { it.id == id }
        if (index < 0) {
            count("staleAck")
            return
        }
        val overlay = pending.removeAt(index).overlay
        heldBytes -= overlay?.capacityBytes ?: 0
        count(if (accepted) "ack" else "rejected")
        if (spec?.enabled == false && pending.isEmpty()) visibility = INVISIBLE
        if (overlay != null && !overlay.spec.pagePreview) invalidate()
    }

    private fun sample(event: MotionEvent, index: Int) {
        val trace = current ?: return
        if (width == 0 || index < 0) return
        if (trace.source == "pen") lastPenNs = event.eventTime * 1_000_000L
        val ratio = trace.spec.units / width
        val rows = FloatArray((event.historySize + 1) * 4)
        var used = 0
        fun collect(localX: Float, localY: Float, pressure: Float, tick: Long) {
            val px = (localX*trace.spec.cos+localY*trace.spec.sin) * ratio + trace.spec.originX
            val py = (localY*trace.spec.cos-localX*trace.spec.sin) * ratio + trace.spec.originY
            val p = if (trace.source == "pen") pressure.coerceIn(0f, 1f) else -1f
            val elapsed = maxOf(0, tick - trace.start / 1_000_000L).toFloat()
            val last = if (used == 0) trace.raw else rows
            val n = if (used == 0) trace.size else used
            if (n > 0) {
                if (elapsed < last[n-1]) { count("late"); return }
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
        count("coalesced", maxOf(0, used / 4 - 1))
        append(if (used == rows.size) rows else rows.copyOf(used))
    }

    // 多指按下和抬起时，事件也携带当前笔的位置。指针下标会变，按落笔时的编号取样。
    private fun sampleOwner(event: MotionEvent) {
        if (owner >= 0) sample(event, event.findPointerIndex(owner))
    }

    fun onWebTouch(web: WebView, event: MotionEvent): Boolean {
        val layout = spec?.takeIf { it.webInput } ?: return false
        return webPen.dispatch(web, event) { index ->
            val x = event.getX(index) - layout.x * web.width
            val y = event.getY(index) - layout.y * web.height
            x >= 0 && x < layout.width * web.width && y >= 0 && y < layout.height * web.height &&
                cover()?.contains(x, y) != true
        }
    }

    override fun onTouchEvent(event: MotionEvent): Boolean {
        if (spec?.enabled != true) return false
        if (event.actionMasked == MotionEvent.ACTION_DOWN &&
            (cover()?.contains(event.x,event.y)==true || (spec?.passFingers==true && !event.isPen(event.actionIndex)))) return false
        // 终止自动回放的接触及其后续触点不能成为合成稿里的新笔。
        if (event.actionMasked == MotionEvent.ACTION_DOWN && playback != null) {
            interruptedPlayback = true
            cancel("interrupted")
        }
        if (interruptedPlayback) return true
        val index = event.actionIndex
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN, MotionEvent.ACTION_POINTER_DOWN -> {
                if (event.actionMasked == MotionEvent.ACTION_DOWN) cancel("interrupted")
                val source = if (event.isPen(index)) "pen" else "touch"
                if (begin(source, event.eventTime * 1_000_000L)) {
                    // 同一批次的预测位置可能越过真实拐点，笔输入优先按到达顺序分发。
                    if (source == "pen") requestUnbufferedDispatch(event)
                    parent.requestDisallowInterceptTouchEvent(true)
                    owner = event.getPointerId(index)
                    sample(event, index)
                } else if (event.actionMasked == MotionEvent.ACTION_POINTER_DOWN) {
                    sampleOwner(event)
                }
            }
            MotionEvent.ACTION_MOVE -> sampleOwner(event)
            MotionEvent.ACTION_UP, MotionEvent.ACTION_POINTER_UP -> {
                if (event.getPointerId(index) != owner) {
                    sampleOwner(event)
                } else if (event.cancelledUp()) {
                    cancel("cancelled")
                } else {
                    sample(event, index)
                    finish()
                }
            }
            MotionEvent.ACTION_CANCEL -> cancel("cancelled")
        }
        return true
    }

    fun advance(time: Long): Boolean {
        val rows = playback ?: return false
        val trace = current ?: return false
        val elapsed = (time-trace.start) / 1000000.0
        val start = trace.size
        var end = start
        while (end < rows.size && rows[end+3] <= elapsed) end += 4
        if (end <= start || !append(rows.copyOfRange(start,end))) return false
        if (start == 0) firstInk?.let { first ->
            if (first.batch == 0L) {
                first.id = trace.id
                first.started = trace.start
                first.batch = System.nanoTime()
                first.points = end/4
            }
        }
        if (end != rows.size) return false
        playback = null
        finish()
        return true
    }

    fun simulate(rows: FloatArray, batch: Int, phase: String, source: String): Int? {
        if (phase == "cancel") { cancel("cancelled"); return sequence }
        if (phase != "more" && phase != "end" && !begin(source, System.nanoTime())) return null
        val trace = current ?: return null
        if (batch !in 1..4096 || rows.size % 4 != 0) return null
        if (phase == "paced") {
            if (rows.isEmpty() || rows.size > 16384) { cancel("invalid"); return null }
            playback = rows
            // 直送预览的首点与 ACTION_DOWN 一样在本次回调内交付。
            if (trace.spec.directPreview) advance(trace.start)
            return trace.id
        }
        for (i in rows.indices step batch * 4) {
            if (!append(rows.copyOfRange(i, minOf(i + batch * 4, rows.size)))) return null
        }
        if (phase == "end" || phase == "complete") finish()
        return trace.id
    }
}
