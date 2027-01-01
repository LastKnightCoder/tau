import { usePresentationI18n } from "../../presentation-i18n";
/**
 * 放映模式外壳（画布 chrome 换皮）：
 * 底部居中一条 ChromeBar（上一帧 · 页码 · 下一帧 · 激光笔 · 退出），顶部墨底小提示；
 * 激光笔轨迹用 accent。只换外壳，翻页、激光笔轨迹计算、全屏保持原样。
 */

import React, { useState, useRef, useEffect } from "react";
import { useMemoizedFn } from "ahooks";
import { Button, cn } from "@tau/ui";
import { ChevronLeft, ChevronRight, Crosshair, X } from "lucide-react";
import { useBoard } from "../../hooks/useBoard";
import { ChromeBar, ChromeButton, ChromeGap } from "../../chrome";
import usePresentationState from "../../hooks/usePresentationState";
import { BOARD_TO_CONTAINER } from "../../constants";

import {
  type LaserPoint,
  LASER_TRAIL_LENGTH,
  LASER_TRAIL_DURATION,
  buildLaserRibbonPath,
  getLaserOpacity,
} from "@tau/ink/laser";

type PointerMode = "cursor" | "laser";

const PresentationMode: React.FC = () => {
  const { t } = usePresentationI18n();
  const [showTip, setShowTip] = useState(true);
  // 提示淡出阶段（原 CSS：2s 后用 1s 淡出，3s 时移除）
  const [tipFading, setTipFading] = useState(false);
  const [pointerMode, setPointerMode] = useState<PointerMode>("cursor");
  const [laserPoints, setLaserPoints] = useState<LaserPoint[]>([]);
  const didEnterRef = useRef(false);
  const laserPointIdRef = useRef(0);
  const board = useBoard();
  const { isPresentationMode, isCreatingSequence, currentSequence, currentFrameIndex } =
    usePresentationState();

  const totalFrames = currentSequence?.frames.length || 0;

  // 2 秒后开始淡出，3 秒后隐藏提示
  useEffect(() => {
    const fadeTimer = setTimeout(() => {
      setTipFading(true);
    }, 2000);
    const tipTimer = setTimeout(() => {
      setShowTip(false);
    }, 3000);

    return () => {
      clearTimeout(fadeTimer);
      clearTimeout(tipTimer);
    };
  }, []);

  const handleFullscreen = useMemoizedFn(async () => {
    if (document.fullscreenElement) {
      return;
    }
    const fullscreenTarget = BOARD_TO_CONTAINER.get(board);
    await fullscreenTarget?.requestFullscreen().catch(() => undefined);
  });

  const handleTogglePointerMode = useMemoizedFn(() => {
    setPointerMode(mode => (mode === "laser" ? "cursor" : "laser"));
    setLaserPoints([]);
  });

  const blockLaserBoardInteraction = useMemoizedFn((event: React.SyntheticEvent) => {
    event.preventDefault();
    event.stopPropagation();
  });

  const handleLaserWheel = useMemoizedFn((event: React.WheelEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    if (event.deltaY > 0) {
      board.presentationManager.nextFrame();
    } else if (event.deltaY < 0) {
      board.presentationManager.prevFrame();
    }
  });

  const handleNext = useMemoizedFn(() => {
    if (board) {
      board.presentationManager.nextFrame();
    }
  });

  const handlePrev = useMemoizedFn(() => {
    if (board) {
      board.presentationManager.prevFrame();
    }
  });

  const handleExit = useMemoizedFn(() => {
    if (board) {
      board.presentationManager.stopPresentationMode();
    }
  });

  useEffect(() => {
    const fullscreenTarget = BOARD_TO_CONTAINER.get(board);
    if (!isPresentationMode || pointerMode !== "laser" || !fullscreenTarget) {
      setLaserPoints([]);
      return;
    }

    const handlePointerMove = (event: PointerEvent) => {
      const now = Date.now();
      const nextPoint = {
        id: laserPointIdRef.current++,
        x: event.clientX,
        y: event.clientY,
        createdAt: now,
      };
      setLaserPoints(points => [
        ...points
          .filter(point => now - point.createdAt < LASER_TRAIL_DURATION)
          .slice(-(LASER_TRAIL_LENGTH - 1)),
        nextPoint,
      ]);
    };

    const handlePointerLeave = () => {
      setLaserPoints([]);
    };

    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("blur", handlePointerLeave);
    document.addEventListener("pointerleave", handlePointerLeave);

    let animationFrame = 0;
    const removeExpiredPoints = () => {
      const now = Date.now();
      setLaserPoints(points => {
        const nextPoints = points.filter(point => now - point.createdAt < LASER_TRAIL_DURATION);
        if (nextPoints.length === 0 && points.length === 0) {
          return points;
        }
        return nextPoints;
      });
      animationFrame = window.requestAnimationFrame(removeExpiredPoints);
    };
    animationFrame = window.requestAnimationFrame(removeExpiredPoints);

    return () => {
      window.cancelAnimationFrame(animationFrame);
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("blur", handlePointerLeave);
      document.removeEventListener("pointerleave", handlePointerLeave);
    };
  }, [board, isPresentationMode, pointerMode]);

  useEffect(() => {
    if (isPresentationMode) return;
    setPointerMode("cursor");
    setLaserPoints([]);
  }, [isPresentationMode]);

  useEffect(() => {
    if (!isPresentationMode || isCreatingSequence || !currentSequence) {
      return;
    }
    if (didEnterRef.current) {
      return;
    }
    didEnterRef.current = true;
    handleFullscreen();

    return () => {
      didEnterRef.current = false;
      const fullscreenTarget = BOARD_TO_CONTAINER.get(board);
      if (document.fullscreenElement === fullscreenTarget) {
        document.exitFullscreen().catch(() => undefined);
      }
    };
  }, [currentSequence, handleFullscreen, isCreatingSequence, isPresentationMode]);

  // 如果不在演示模式，不渲染组件
  if (!isPresentationMode || isCreatingSequence) {
    return null;
  }

  if (!currentSequence) {
    return null;
  }

  const laserNow = Date.now();
  const laserCorePath = buildLaserRibbonPath(laserPoints, laserNow);
  const laserOpacity = getLaserOpacity(laserPoints, laserNow);

  const displayIndex = currentFrameIndex !== null ? currentFrameIndex + 1 : 0;

  return (
    <div className="pointer-events-none absolute inset-0 z-[1000] overflow-hidden">
      {/* 放映控件：底部居中浮动条 */}
      <ChromeBar className="pointer-events-auto bottom-[22px] left-1/2 z-[1001] -translate-x-1/2 gap-0.5 text-[12.5px] select-none">
        <ChromeButton
          label={t("presentation.previous")}
          tooltipPlacement="top"
          onClick={handlePrev}
          disabled={displayIndex <= 1}
        >
          <ChevronLeft strokeWidth={1.75} />
        </ChromeButton>
        <span className="text-ink-2 min-w-[56px] text-center tabular-nums">
          <b className="text-ink-1 font-semibold">{displayIndex}</b> / {totalFrames}
        </span>
        <ChromeButton
          label={t("presentation.next")}
          tooltipPlacement="top"
          onClick={handleNext}
          disabled={displayIndex >= totalFrames}
        >
          <ChevronRight strokeWidth={1.75} />
        </ChromeButton>
        <ChromeGap />
        <ChromeButton
          label={pointerMode === "laser" ? t("presentation.cursor") : t("presentation.laser")}
          tooltipPlacement="top"
          active={pointerMode === "laser"}
          onClick={handleTogglePointerMode}
        >
          <Crosshair strokeWidth={1.75} />
        </ChromeButton>
        <Button variant="ghost" size="sm" icon={X} onClick={handleExit}>
          {t("presentation.exit")}
        </Button>
      </ChromeBar>

      {showTip && (
        <div
          className={cn(
            "bg-ink-1 text-ink-inverse shadow-float absolute left-1/2 top-[22px] z-[1001] -translate-x-1/2 whitespace-nowrap rounded-[10px] px-3.5 py-[7px] text-[12.5px]",
            "ease-tau-out transition-opacity duration-1000",
            tipFading && "opacity-0"
          )}
        >
          {t("presentation.navigationHint")}
        </div>
      )}

      {pointerMode === "laser" && (
        <div
          className="pointer-events-auto fixed inset-0 z-[1000] cursor-none overflow-hidden"
          onClick={blockLaserBoardInteraction}
          onDoubleClick={blockLaserBoardInteraction}
          onContextMenu={blockLaserBoardInteraction}
          onPointerDown={blockLaserBoardInteraction}
          onPointerUp={blockLaserBoardInteraction}
          onWheel={handleLaserWheel}
        >
          <svg className="pointer-events-none h-full w-full overflow-visible">
            {laserCorePath && (
              <path
                d={laserCorePath}
                opacity={laserOpacity}
                stroke="none"
                fill="var(--tau-accent)"
                style={{ willChange: "opacity" }}
              />
            )}
          </svg>
        </div>
      )}
    </div>
  );
};

export default PresentationMode;
