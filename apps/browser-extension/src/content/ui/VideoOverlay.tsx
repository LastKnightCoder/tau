import { useCallback, useEffect, useRef, useState } from "react";
import { Camera, Sparkles } from "lucide-react";
import { hostSupportsCapability } from "../../shared/compat";
import { useActionsI18n } from "../actions.i18n";
import { findPrimaryVideo } from "../page/media";
import { useCompanion } from "../state/store";
import { useController } from "./context";

const MIN_VIDEO_WIDTH = 260;
const MIN_VIDEO_HEIGHT = 160;
const SHOW_DELAY_MS = 260;
const HIDE_DELAY_MS = 220;

interface HoveredVideo {
  top: number;
  right: number;
}

function resolveHoveredVideo(
  clientX: number,
  clientY: number,
  target: EventTarget | null
): HTMLVideoElement | null {
  if (target instanceof Element && target.closest("tau-companion")) return null;
  const video = findPrimaryVideo(document);
  if (!video) return null;
  const rect = video.getBoundingClientRect();
  if (rect.width < MIN_VIDEO_WIDTH || rect.height < MIN_VIDEO_HEIGHT) return null;
  const visibleHeight = Math.min(innerHeight, rect.bottom) - Math.max(0, rect.top);
  const visibleWidth = Math.min(innerWidth, rect.right) - Math.max(0, rect.left);
  if (visibleHeight < 60 || visibleWidth < 160) return null;
  if (clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom) {
    return null;
  }
  return video;
}

/**
 * 视频播放器轻量悬停胶囊：鼠标在主视频画面内悬停 260ms 后出现在右上角（避开底部控制条），
 * 提供「问这帧」与「截帧记笔记」；遵循站点免打扰与阅读偏好开关。
 */
export function VideoOverlay() {
  const { t } = useActionsI18n();
  const controller = useController();
  const pageUrl = useCompanion(state => state.pageUrl);
  const enabled = useCompanion(
    state =>
      state.readingPrefs.imageHoverPill &&
      !state.hiddenOnSite &&
      !state.muteSelection &&
      !state.clip.picking
  );
  const [hovered, setHovered] = useState<HoveredVideo | null>(null);
  const pillHoveredRef = useRef(false);
  const activeVideoRef = useRef<HTMLVideoElement | null>(null);
  const pendingVideoRef = useRef<HTMLVideoElement | null>(null);
  const showTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const dismiss = useCallback(() => {
    clearTimeout(showTimerRef.current);
    clearTimeout(hideTimerRef.current);
    showTimerRef.current = undefined;
    hideTimerRef.current = undefined;
    pillHoveredRef.current = false;
    activeVideoRef.current = null;
    pendingVideoRef.current = null;
    setHovered(null);
  }, []);

  const scheduleHide = useCallback(() => {
    clearTimeout(showTimerRef.current);
    showTimerRef.current = undefined;
    pendingVideoRef.current = null;
    if (!activeVideoRef.current || hideTimerRef.current !== undefined) return;
    hideTimerRef.current = setTimeout(() => {
      hideTimerRef.current = undefined;
      if (!pillHoveredRef.current) dismiss();
    }, HIDE_DELAY_MS);
  }, [dismiss]);

  useEffect(() => {
    dismiss();
    if (!enabled) return;

    const onPointerMove = (event: PointerEvent) => {
      if (pillHoveredRef.current) return;
      const video = resolveHoveredVideo(event.clientX, event.clientY, event.target);
      if (!video) {
        scheduleHide();
        return;
      }
      if (video === activeVideoRef.current) {
        clearTimeout(hideTimerRef.current);
        hideTimerRef.current = undefined;
        return;
      }
      if (video === pendingVideoRef.current) return;
      clearTimeout(hideTimerRef.current);
      hideTimerRef.current = undefined;
      clearTimeout(showTimerRef.current);
      pendingVideoRef.current = video;
      showTimerRef.current = setTimeout(() => {
        showTimerRef.current = undefined;
        if (pendingVideoRef.current !== video || !video.isConnected) {
          dismiss();
          return;
        }
        const rect = video.getBoundingClientRect();
        if (rect.width < MIN_VIDEO_WIDTH || rect.height < MIN_VIDEO_HEIGHT) {
          dismiss();
          return;
        }
        activeVideoRef.current = video;
        pendingVideoRef.current = null;
        setHovered({
          top: Math.max(8, Math.min(innerHeight - 44, rect.top + 10)),
          right: Math.max(8, Math.min(innerWidth - 180, innerWidth - rect.right + 10)),
        });
      }, SHOW_DELAY_MS);
    };

    const onVisibilityChange = () => {
      if (document.hidden) dismiss();
    };
    document.addEventListener("pointermove", onPointerMove, { passive: true });
    document.addEventListener("visibilitychange", onVisibilityChange);
    addEventListener("blur", dismiss);
    addEventListener("scroll", dismiss, { passive: true, capture: true });
    addEventListener("resize", dismiss);
    return () => {
      dismiss();
      document.removeEventListener("pointermove", onPointerMove);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      removeEventListener("blur", dismiss);
      removeEventListener("scroll", dismiss, { capture: true });
      removeEventListener("resize", dismiss);
    };
  }, [enabled, pageUrl, dismiss, scheduleHide]);

  const status = useCompanion(state => state.status);
  const canAskImage = status.state !== "ready" || hostSupportsCapability(status, "chat.images");

  if (!enabled || !hovered) return null;

  return (
    <div
      role="toolbar"
      aria-label={t("video.frameActions")}
      onPointerEnter={() => {
        pillHoveredRef.current = true;
        clearTimeout(hideTimerRef.current);
        hideTimerRef.current = undefined;
      }}
      onPointerLeave={() => {
        pillHoveredRef.current = false;
        scheduleHide();
      }}
      className="bg-surface/92 shadow-float animate-tau-pop border-line-1 fixed z-[34] inline-flex items-center gap-0.5 rounded-full border p-0.5 backdrop-blur-sm"
      style={{ top: hovered.top, right: hovered.right }}
    >
      {canAskImage && (
        <>
          <button
            type="button"
            onClick={() => {
              dismiss();
              void controller.askVideoFrame();
            }}
            className="text-ink-1 hover:bg-hover text-tau-micro inline-flex h-[26px] items-center gap-1 rounded-full px-2 font-medium whitespace-nowrap"
          >
            <Sparkles size={13} strokeWidth={1.85} className="text-accent-text" />
            <span>{t("video.askFrame")}</span>
          </button>
          <span className="bg-line-1 h-3.5 w-px" />
        </>
      )}
      <button
        type="button"
        onClick={() => {
          dismiss();
          void controller.captureVideoFrameToNote();
        }}
        className="text-ink-2 hover:bg-hover hover:text-ink-1 text-tau-micro inline-flex h-[26px] items-center gap-1 rounded-full px-2 whitespace-nowrap"
      >
        <Camera size={13} strokeWidth={1.8} />
        <span>{t("video.noteFrame")}</span>
      </button>
    </div>
  );
}
