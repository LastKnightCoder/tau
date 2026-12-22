import { useEffect, useRef, type MouseEvent, type PointerEvent } from "react";

const LONG_PRESS_MS = 450;
const LONG_PRESS_SLOP_PX = 10;

/** 长按：按住不动达到时长触发；移动（滚动）或松手取消。系统长按菜单一并拦掉 */
export function useLongPress(onLongPress: (target: HTMLElement) => void) {
  const timer = useRef<number | null>(null);
  const origin = useRef<{ x: number; y: number } | null>(null);
  const clear = () => {
    if (timer.current != null) window.clearTimeout(timer.current);
    timer.current = null;
    origin.current = null;
  };
  useEffect(() => clear, []);
  return {
    onPointerDown: (event: PointerEvent) => {
      clear();
      if (event.isPrimary === false || event.button !== 0) return;
      const target = event.target as HTMLElement;
      // 链接、按钮、展开行等可点元素保持原有点按
      if (target.closest("a, button, input, textarea, pre")) return;
      origin.current = { x: event.clientX, y: event.clientY };
      timer.current = window.setTimeout(() => {
        clear();
        navigator.vibrate?.(10);
        onLongPress(target);
      }, LONG_PRESS_MS);
    },
    onPointerMove: (event: PointerEvent) => {
      const start = origin.current;
      if (
        start &&
        Math.hypot(event.clientX - start.x, event.clientY - start.y) > LONG_PRESS_SLOP_PX
      )
        clear();
    },
    onPointerUp: clear,
    onPointerCancel: clear,
    onContextMenu: (event: MouseEvent) => event.preventDefault(),
  };
}
