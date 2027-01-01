package app.tauri.ink_surface

import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import kotlin.math.abs
import kotlin.math.hypot
import kotlin.math.roundToInt
import kotlin.math.sqrt

private object InkNative {
    external fun fitShape(input: FloatArray, len: Int, zoom: Float, out: FloatArray): Int
    external fun shortenedLine(input: FloatArray, len: Int, x: Float, y: Float, diameter: Float): Boolean
    external fun envelope(input: FloatArray, offset: Int, len: Int, previous: Int, mode: Int,
                          out: FloatArray, stable: IntArray): Int
    external fun filter(rows: FloatArray, start: Boolean, mode: Int,
                        width: Float, response: Float, beta: Float, curve:Int): Boolean
}

internal open class InkTrace(val id: Int, val spec: InkLayout, val start: Long) {
    var units = spec.units
    var pageClip: RectF? = null
    var pageId: String? = null
    val path = Path()
    private val tail = if (spec.refine) Path() else null
    val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = spec.rgb or Color.BLACK
        alpha = (255 * spec.alpha).roundToInt()
    }
    var size = 0
    var raw = FloatArray(256)
    var cooked = FloatArray(256)
    protected var points = FloatArray(0)
    private val stable = IntArray(1)
    private val joined = if (tail != null && paint.alpha < 255) Path() else null

    protected open fun filter(geometry: FloatArray) =
        InkNative.filter(geometry, size == 0, spec.mode, spec.size, spec.response, spec.beta, spec.curve)

    fun append(input: FloatArray, buildPath: Boolean = true): Boolean {
        if (input.isEmpty()) return true
        if (input.size % 4 != 0 || size + input.size > 800000) return false
        val geometry = input.copyOf()
        if (!filter(geometry)) return false
        if (size + input.size > raw.size) {
            val capacity = maxOf(raw.size * 2, size + input.size)
            raw = raw.copyOf(capacity)
            cooked = cooked.copyOf(capacity)
        }
        input.copyInto(raw, size)
        geometry.copyInto(cooked, size)
        if (!buildPath) {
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

    // 原笔仍占用本线程的增量滤波器。候选直接用拟合中心线描边。
    fun fittedShape(zoom: Float): InkTrace? {
        val result = FloatArray(257 * 4)
        val count = InkNative.fitShape(raw, size, zoom, result)
        if (count <= 0) return null
        val shape = InkTrace(id, spec, start)
        shape.units = units
        shape.pageClip = pageClip
        shape.pageId = pageId
        shape.raw = result.copyOf(count)
        shape.size = count
        for (i in 2 until count step 4) result[i] = spec.size
        shape.appendPath(result, 0, count, shape.path)
        return shape
    }

    fun finishLine() {
        if (!spec.checkShortLine || size < 8 || raw[size-2] != 0f) return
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

    fun fill(canvas: Canvas) {
        // 半透明笔的稳定轮廓和预测尾部共用一次填充，避免交界重复叠色。
        if (joined != null && tail != null) {
            joined.set(path)
            joined.addPath(tail)
            canvas.drawPath(joined, paint)
        } else {
            canvas.drawPath(path, paint)
            if (tail != null) canvas.drawPath(tail, paint)
        }
    }
}
