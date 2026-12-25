package app.tauri.ink_surface

import android.os.Build
import android.view.MotionEvent

internal fun MotionEvent.isPen(index: Int): Boolean {
    val tool = getToolType(index)
    return tool == MotionEvent.TOOL_TYPE_STYLUS || tool == MotionEvent.TOOL_TYPE_ERASER
}

internal fun MotionEvent.cancelledUp(): Boolean =
    Build.VERSION.SDK_INT >= 33 && (flags and MotionEvent.FLAG_CANCELED) != 0
