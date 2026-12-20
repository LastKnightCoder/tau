package app.tauri.ink_surface

import android.os.Build
import android.view.MotionEvent
import android.webkit.WebView

internal fun MotionEvent.isPen(index: Int): Boolean {
    val tool = getToolType(index)
    return tool == MotionEvent.TOOL_TYPE_STYLUS || tool == MotionEvent.TOOL_TYPE_ERASER
}

internal fun MotionEvent.cancelledUp(): Boolean =
    Build.VERSION.SDK_INT >= 33 && (flags and MotionEvent.FLAG_CANCELED) != 0

// WebView 会忽略其他指针按下和抬起时的笔尖位移。混合接触时只把笔尖送到页面。
internal class WebPen {
    private var owner = -1
    private var firstFinger = -1
    private var start = 0L
    private var split = false

    fun reset() {
        owner = -1
        firstFinger = -1
        split = false
    }

    fun dispatch(web: WebView, event: MotionEvent, onPaper: (Int) -> Boolean): Boolean {
        val action = event.actionMasked
        val index = event.actionIndex
        if (action == MotionEvent.ACTION_DOWN) {
            reset()
            if (event.getToolType(index) == MotionEvent.TOOL_TYPE_FINGER && onPaper(index)) {
                firstFinger = event.getPointerId(index)
            }
        }
        val down = action == MotionEvent.ACTION_DOWN || action == MotionEvent.ACTION_POINTER_DOWN
        val up = action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_POINTER_UP
        if (owner < 0) {
            // 部分 WebView 将已取消的主手指当成正常抬起，导致单独存下一个点。
            if (!split && up && event.getPointerId(index) == firstFinger && event.cancelledUp()) {
                split = true
                cancelFingers(web, event, -1)
                return true
            }
            if (!down || !event.isPen(index) || !onPaper(index)) return split
            owner = event.getPointerId(index)
            start = event.eventTime
            web.requestUnbufferedDispatch(event)
            if (action == MotionEvent.ACTION_DOWN) return false
            if (!split) cancelFingers(web, event, index)
            split = true
            return forward(web, event, index, MotionEvent.ACTION_DOWN)
        }

        val held = event.findPointerIndex(owner)
        if (held < 0) return false
        val lifted = up && index == held
        val cancelled = action == MotionEvent.ACTION_CANCEL || (lifted && event.cancelledUp())
        if (lifted || cancelled) owner = -1
        if (event.pointerCount > 1) split = true
        if (!split && !cancelled) return false
        val change = when {
            cancelled -> MotionEvent.ACTION_CANCEL
            lifted -> MotionEvent.ACTION_UP
            else -> MotionEvent.ACTION_MOVE
        }
        return forward(web, event, held, change)
    }

    // 取消旧触摸时不能包括刚落下的笔，否则下一次短点可能收不到抬笔事件。
    private fun cancelFingers(web: WebView, event: MotionEvent, newPen: Int) {
        val count = if (newPen < 0) event.pointerCount else event.pointerCount - 1
        fun previous(i: Int) = if (newPen >= 0 && i >= newPen) i + 1 else i
        val pointers = Array(count) { i ->
            MotionEvent.PointerProperties().also { event.getPointerProperties(previous(i), it) }
        }
        val coords = Array(count) { i ->
            MotionEvent.PointerCoords().also { event.getPointerCoords(previous(i), it) }
        }
        val cancel = MotionEvent.obtain(
            event.downTime, event.eventTime, MotionEvent.ACTION_CANCEL, count, pointers, coords,
            event.metaState, event.buttonState, event.xPrecision, event.yPrecision,
            event.deviceId, event.edgeFlags, event.source, event.flags
        )
        try {
            web.onTouchEvent(cancel)
        } finally {
            cancel.recycle()
        }
    }

    private fun forward(web: WebView, event: MotionEvent, index: Int, action: Int): Boolean {
        val pointer = MotionEvent.PointerProperties()
        event.getPointerProperties(index, pointer)
        val coords = arrayOf(MotionEvent.PointerCoords())
        val history = if (action == MotionEvent.ACTION_MOVE) event.historySize else 0
        fun sample(i: Int): Long {
            if (i < history) {
                event.getHistoricalPointerCoords(index, i, coords[0])
                return event.getHistoricalEventTime(i)
            }
            event.getPointerCoords(index, coords[0])
            return event.eventTime
        }
        // 其他手指的取消标记不能附在笔尖移动上。
        val flags = if (action == MotionEvent.ACTION_MOVE && event.cancelledUp())
            event.flags and MotionEvent.FLAG_CANCELED.inv() else event.flags
        val copy = MotionEvent.obtain(
            start, sample(0), action, 1, arrayOf(pointer), coords,
            event.metaState, event.buttonState, event.xPrecision, event.yPrecision,
            event.deviceId, event.edgeFlags, event.source, flags
        )
        try {
            for (i in 1..history) copy.addBatch(sample(i), coords, event.metaState)
            web.onTouchEvent(copy)
            return true
        } finally {
            copy.recycle()
        }
    }
}
