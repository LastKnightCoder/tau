const WHEEL_VOLUME_STEP = 0.05;
const WHEEL_PIXEL_THRESHOLD = 40;
const WHEEL_IDLE_RESET_MS = 180;

function shouldHandleVolumeWheel(event: WheelEvent, root: HTMLElement): boolean {
  if (
    event.defaultPrevented ||
    event.ctrlKey ||
    event.metaKey ||
    event.altKey ||
    event.shiftKey ||
    event.deltaY === 0 ||
    Math.abs(event.deltaX) > Math.abs(event.deltaY)
  ) {
    return false;
  }
  // 全屏时控件嵌在画面内，不可取消的事件无法通过 defaultPrevented 去重。
  const owner =
    event.target instanceof Element
      ? event.target.closest('[role="listbox"], [data-media-volume-control]')
      : null;
  return !owner || owner === root;
}

export function listenForVolumeWheel(root: HTMLElement, onStep: (delta: number) => void) {
  let accumulated = 0;
  let lastAt = -Infinity;

  const onWheel = (event: WheelEvent) => {
    if (!shouldHandleVolumeWheel(event, root)) return;
    event.preventDefault();

    const now = performance.now();
    const { deltaY, deltaMode } = event;
    if (now - lastAt > WHEEL_IDLE_RESET_MS || accumulated * deltaY < 0) {
      accumulated = 0;
    }
    lastAt = now;

    // 鼠标滚轮的单次大增量只走一步，触控板的小增量累计到阈值再调节。
    if (deltaMode !== 0 || Math.abs(deltaY) >= WHEEL_PIXEL_THRESHOLD) {
      accumulated = 0;
    } else {
      accumulated += deltaY;
      if (Math.abs(accumulated) < WHEEL_PIXEL_THRESHOLD) return;
      accumulated -= Math.sign(deltaY) * WHEEL_PIXEL_THRESHOLD;
    }
    onStep(-Math.sign(deltaY) * WHEEL_VOLUME_STEP);
  };

  // React 的 wheel 监听是 passive 的，拦截页面滚动需要原生非 passive 监听。
  root.addEventListener("wheel", onWheel, { passive: false });
  return () => root.removeEventListener("wheel", onWheel);
}

export function applyVolumeDelta(current: number, delta: number): number {
  return Math.min(1, Math.max(0, Math.round((current + delta) * 100) / 100));
}
