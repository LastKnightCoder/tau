import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useSheetBackDismiss } from "../../router/useSheetBackDismiss";
import { setVideoFullscreen } from "../../services/mediaNotes";

// 系统没有转向时仅旋转播放器，保留多任务布局和用户的方向锁定。
function usePlayerRotation(direction: "landscape" | "portrait" | null) {
  const [rotation, setRotation] = useState<0 | 90 | -90>(0);
  useEffect(() => {
    if (!direction) return;
    const update = () => {
      const { innerWidth: width, innerHeight: height, screen } = window;
      // iPadOS 的系统栏会占用视口高度，按窗口横向是否铺满区分左右分屏。
      const fillsScreen = width >= screen.width;
      if (!fillsScreen || width > height === (direction === "landscape")) setRotation(0);
      else setRotation(direction === "landscape" ? 90 : -90);
    };
    // 先让系统完成转向，避免旋转动画过程中重复调整画面。
    const timer = window.setTimeout(update, 500);
    window.addEventListener("resize", update);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("resize", update);
      setRotation(0);
    };
  }, [direction]);
  return direction ? rotation : 0;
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

  const direction =
    !fullscreen || ratio === undefined ? null : ratio > 1 ? "landscape" : "portrait";
  const rotation = usePlayerRotation(direction);
  useEffect(() => {
    if (!direction) return;
    setVideoFullscreen(direction);
    return () => setVideoFullscreen(null);
  }, [direction]);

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
