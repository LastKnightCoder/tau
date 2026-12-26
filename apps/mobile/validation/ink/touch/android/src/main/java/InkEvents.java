package com.txiong.tau.inklab.touch;

import android.app.Activity;
import android.app.Instrumentation;
import android.app.UiAutomation;
import android.os.Bundle;
import android.os.SystemClock;
import android.view.InputDevice;
import android.view.MotionEvent;
import android.view.accessibility.AccessibilityNodeInfo;

// 独立的模拟器测试包。只向前台 Ink Lab 的合成画板发送已知触点。
public final class InkEvents extends Instrumentation {
    private static final int SECOND = 1 << MotionEvent.ACTION_POINTER_INDEX_SHIFT;
    private UiAutomation input;
    private Bundle options;
    private float left, top, width, height;
    private long down, time;
    private boolean fingerFirst;
    private boolean fingersOnly;

    @Override public void onCreate(Bundle args) {
        super.onCreate(args);
        options = args;
        start();
    }

    @Override public void onStart() {
        Bundle result = new Bundle();
        try {
            input = getUiAutomation();
            input.waitForIdle(100, 5000);
            AccessibilityNodeInfo root = input.getRootInActiveWindow();
            if (root == null) throw new IllegalStateException("没有活动窗口");
            if (!"com.txiong.tau.inklab".contentEquals(root.getPackageName()))
                throw new IllegalStateException("Ink Lab 未在前台");
            left = Float.parseFloat(options.getString("left"));
            top = Float.parseFloat(options.getString("top"));
            width = Float.parseFloat(options.getString("width"));
            height = Float.parseFloat(options.getString("height"));
            time = SystemClock.uptimeMillis() - 150;
            switch (options.getString("phase")) {
                case "write":
                    cancelledFinger();
                    palmFirst();
                    stroke();
                    cancellation();
                    break;
                case "erase":
                    reentry();
                    break;
                default:
                    throw new IllegalArgumentException("缺少输入场景");
            }
            result.putString("status", "sent");
            finish(Activity.RESULT_OK, result);
        } catch (Exception error) {
            result.putString("error", error.toString());
            finish(Activity.RESULT_CANCELED, result);
        }
    }

    private MotionEvent.PointerCoords point(float x, float y, float pressure) {
        MotionEvent.PointerCoords p = new MotionEvent.PointerCoords();
        p.x = left + x * width;
        p.y = top + y * height;
        p.pressure = pressure;
        p.size = 0.1f;
        return p;
    }

    private void send(int action, int flags, MotionEvent.PointerCoords pen,
                      MotionEvent.PointerCoords finger) {
        if (action == MotionEvent.ACTION_DOWN) down = time;
        MotionEvent.PointerCoords[] coords = pen == null ? new MotionEvent.PointerCoords[]{finger}
                : finger == null ? new MotionEvent.PointerCoords[]{pen}
                : fingerFirst ? new MotionEvent.PointerCoords[]{finger, pen}
                : new MotionEvent.PointerCoords[]{pen, finger};
        MotionEvent.PointerProperties[] pointers = new MotionEvent.PointerProperties[coords.length];
        for (int i = 0; i < coords.length; i++) {
            pointers[i] = new MotionEvent.PointerProperties();
            boolean writing = coords[i] == pen;
            pointers[i].id = writing ? 7 : 3;
            pointers[i].toolType = writing && !fingersOnly
                    ? MotionEvent.TOOL_TYPE_STYLUS : MotionEvent.TOOL_TYPE_FINGER;
        }
        MotionEvent event = MotionEvent.obtain(down, time, action, coords.length, pointers, coords,
                0, 0, 1, 1, 0, 0, fingersOnly ? InputDevice.SOURCE_TOUCHSCREEN : InputDevice.SOURCE_STYLUS, flags);
        try {
            if (!input.injectInputEvent(event, true)) throw new IllegalStateException("事件未送达");
        } finally {
            event.recycle();
        }
        time += 4;
    }

    private void cancelledFinger() {
        fingersOnly = true;
        MotionEvent.PointerCoords first = point(0.3f, 0.5f, 0.9f);
        MotionEvent.PointerCoords second = point(0.46f, 0.53f, 0.9f);
        send(MotionEvent.ACTION_DOWN, 0, first, null);
        send(MotionEvent.ACTION_POINTER_DOWN | SECOND, 0, first, second);
        send(MotionEvent.ACTION_POINTER_UP, MotionEvent.FLAG_CANCELED, first, second);
        send(MotionEvent.ACTION_UP, 0, null, second);
        fingersOnly = false;
    }

    private void palmFirst() {
        fingerFirst = true;
        MotionEvent.PointerCoords palm = point(0.25f, 0.75f, 0.9f);
        send(MotionEvent.ACTION_DOWN, 0, null, palm);
        send(MotionEvent.ACTION_POINTER_DOWN | SECOND, 0, point(0.32f, 0.35f, 0.5f), palm);
        send(MotionEvent.ACTION_POINTER_UP | SECOND, 0, point(0.32f, 0.35f, 0), palm);
        // 手掌仍在，笔用相同编号再次落下。手掌被取消时笔尖正好转折。
        send(MotionEvent.ACTION_POINTER_DOWN | SECOND, 0, point(0.35f, 0.35f, 0.3f), palm);
        send(MotionEvent.ACTION_POINTER_UP, MotionEvent.FLAG_CANCELED, point(0.4f, 0.6f, 0.6f), palm);
        send(MotionEvent.ACTION_UP, 0, point(0.45f, 0.35f, 0), null);
        fingerFirst = false;
    }

    private void stroke() {
        MotionEvent.PointerCoords palm = point(0.72f, 0.80f, 0.9f);
        send(MotionEvent.ACTION_DOWN, 0, point(0.3f, 0.5f, 0.25f), null);
        send(MotionEvent.ACTION_POINTER_DOWN | SECOND, 0, point(0.4f, 0.3f, 0.5f), palm);
        send(MotionEvent.ACTION_MOVE, 0, point(0.43f, 0.42f, 0.625f), palm);
        send(MotionEvent.ACTION_MOVE, 0, point(0.47f, 0.58f, 0.7f), palm);
        send(MotionEvent.ACTION_POINTER_UP | SECOND, 0, point(0.5f, 0.7f, 0.75f), palm);
        send(MotionEvent.ACTION_UP, 0, point(0.6f, 0.5f, 0), null);
    }

    private void cancellation() {
        MotionEvent.PointerCoords palm = point(0.72f, 0.80f, 0.9f);
        send(MotionEvent.ACTION_DOWN, 0, point(0.3f, 0.6f, 0.5f), null);
        send(MotionEvent.ACTION_CANCEL, 0, point(0.4f, 0.5f, 0), null);
        send(MotionEvent.ACTION_DOWN, 0, point(0.4f, 0.7f, 0.2f), null);
        send(MotionEvent.ACTION_POINTER_DOWN | SECOND, 0, point(0.5f, 0.8f, 0.4f), palm);
        send(MotionEvent.ACTION_POINTER_UP, MotionEvent.FLAG_CANCELED, point(0.6f, 0.7f, 0), palm);
        fingerFirst = true;
        send(MotionEvent.ACTION_POINTER_DOWN | SECOND, 0, point(0.55f, 0.4f, 0.75f), palm);
        send(MotionEvent.ACTION_POINTER_UP | SECOND, 0, point(0.55f, 0.4f, 0), palm);
        send(MotionEvent.ACTION_UP, 0, null, palm);
        fingerFirst = false;
        send(MotionEvent.ACTION_DOWN, 0, point(0.6f, 0.4f, 0.5f), null);
        send(MotionEvent.ACTION_UP, 0, point(0.61f, 0.4f, 0), null);
    }

    private void reentry() {
        MotionEvent.PointerCoords palm = point(0.54f, 0.8f, 0.8f);
        send(MotionEvent.ACTION_DOWN, 0, point(0.25f, 0.5f, 0.5f), null);
        send(MotionEvent.ACTION_POINTER_DOWN | SECOND, 0, point(-left / (2 * width), 0.5f, 0.6f), palm);
        send(MotionEvent.ACTION_POINTER_UP | SECOND, 0, point(0.75f, 0.5f, 0.5f), palm);
        send(MotionEvent.ACTION_UP, 0, point(0.75f, 0.5f, 0), null);
    }
}
