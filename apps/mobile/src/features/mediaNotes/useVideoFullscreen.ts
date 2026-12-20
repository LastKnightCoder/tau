import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useSheetBackDismiss } from "../../router/useSheetBackDismiss";
import { setVideoFullscreen } from "../../services/mediaNotes";

// 全屏首帧就对齐画面和手势，系统转向后随视口变化撤掉播放器旋转。
function usePlayerRotation(direction: "landscape" | "portrait" | null) {
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (!direction) return () => undefined;
      window.addEventListener("resize", onChange);
      return () => window.removeEventListener("resize", onChange);
    },
    [direction]
  );
  return useSyncExternalStore(subscribe, () => {
    if (!direction) return 0;
    const { innerWidth: width, innerHeight: height, screen } = window;
    // iPadOS 的系统栏会占用视口高度，按窗口横向是否铺满区分左右分屏。
    if (width < screen.width) return 0;
    const orientation = width > height ? "landscape" : "portrait";
    if (orientation === direction) return 0;
    return direction === "landscape" ? 90 : -90;
  });
}

export function useVideoFullscreen(
  active: boolean,
  ratio: number | undefined,
  playing: boolean,
  scrubbing: boolean
) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [expanded, setExpanded] = useState(false);
  const fullscreen = active && expanded;
  const exit = () => setExpanded(false);
  useSheetBackDismiss(fullscreen, exit);

  useLayoutEffect(() => {
    if (!active) setExpanded(false);
  }, [active]);

  // 在原位置把播放器提升到浏览器顶层，避开页面宽度和侧栏限制，也不会重建视频。
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!fullscreen || !dialog?.showModal) return;
    dialog.close();
    dialog.showModal();
    return () => {
      dialog.close();
      dialog.open = true;
    };
  }, [fullscreen]);

  const direction = ratio === undefined ? null : ratio > 1 ? "landscape" : "portrait";
  // 元数据到达前沿用内嵌播放器的横版占位，确定比例后再请求系统转向。
  const rotation = usePlayerRotation(fullscreen ? (direction ?? "landscape") : null);
  useLayoutEffect(() => {
    if (!fullscreen || !direction) return;
    setVideoFullscreen(direction);
    return () => setVideoFullscreen(null);
  }, [fullscreen, direction]);

  const [hidden, setHidden] = useState(false);
  const hideTimer = useRef<number | undefined>(undefined);
  const autoHide = fullscreen && playing && !scrubbing;
  const showControls = useCallback(() => {
    window.clearTimeout(hideTimer.current);
    setHidden(false);
    if (autoHide) hideTimer.current = window.setTimeout(() => setHidden(true), 3000);
  }, [autoHide]);
  useEffect(() => {
    showControls();
    return () => window.clearTimeout(hideTimer.current);
  }, [showControls]);

  return {
    dialogRef,
    fullscreen,
    rotation,
    exit,
    toggle() {
      if (!fullscreen && document.activeElement instanceof HTMLElement)
        document.activeElement.blur();
      setExpanded(!fullscreen);
    },
    controlsHidden: autoHide && hidden,
    showControls,
    toggleControls() {
      if (hidden) showControls();
      else setHidden(true);
    },
  };
}
