import { useMediaPlayerI18n } from "./i18n";
import { observeVideoPlayback } from "../../../media-diagnostics";
import React, { forwardRef, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { cn } from "@tau/ui";
import { AnimatePresence, motion } from "motion/react";
import { FastForward, LoaderCircle, Pause, Play } from "lucide-react";
import ProgressBar from "./ProgressBar";
import { formatTime } from "./formatTime";
import { useMediaController } from "./useMediaController";
import { useFramePreview } from "./useFramePreview";
import type { VideoQualityControl } from "./useVideoPlaybackSession";
import { bindVideoSession } from "./videoSession";
import { useDashSource } from "./useDashSource";
import { isHlsSource, isStreamingMediaUrl, useHlsSource } from "./useHlsSource";
import { usePlaybackResume } from "./usePlaybackResume";
import {
  adjustMediaVolume,
  shouldFocusMediaContainer,
  useMediaKeyDown,
  useOsd,
  useToggleMute,
} from "./useMediaKeyboard";
import { listenForVolumeWheel } from "./wheelVolume";
import { useCoarsePointer } from "./useCoarsePointer";
import {
  FullscreenToggle,
  MediaOsd,
  PipButton,
  PlayButton,
  RateMenu,
  VideoQualityMenu,
  ResumeNotice,
  TimeCode,
  VolumeControl,
} from "./MediaControls";

/** 章节：起点秒数 + 标题；进度条按章节分段，底栏信息位显示当前章节 */
export interface VideoChapter {
  start: number;
  title: string;
}

/** 进度条刻度：宿主在某个时间点留下的标记（如笔记时间戳），悬停显示 content，点击跳播 */
export interface VideoMarker {
  id: string;
  time: number;
  kind: "timestamp" | "quote" | "screenshot";
  content: React.ReactNode;
}

export interface VideoPlayerProps extends React.VideoHTMLAttributes<HTMLVideoElement> {
  /** 宿主已解析的本地源路径，仅供本机诊断探测。 */
  diagnosticSource?: string;
  videoQuality?: VideoQualityControl;
  /** 长按加速倍率，默认 2；设为 0 关闭长按加速 */
  longPressRate?: number;
  /** 基础播放速率。React 原生类型未收录该属性，这里显式支持并真正写入媒体元素 */
  playbackRate?: number;
  /** 用户经菜单或快捷键改了倍速时回调，宿主据此持久化（如写回编辑器节点） */
  onPlaybackRateChange?: (rate: number) => void;
  /** 底栏信息位（来源、标题等），窄宽度下收起 */
  info?: React.ReactNode;
  /** 播放位置持久化键，传入即启用续播（打开时跳回上次位置并提示） */
  persistKey?: string;
  /** 进度条悬停帧预览，默认开启 */
  framePreview?: boolean;
  /** 章节（按 start 升序） */
  chapters?: VideoChapter[];
  /** 进度条下方的刻度 */
  markers?: VideoMarker[];
  /** 点击刻度：缺省跳到刻度时间 */
  onMarkerClick?: (marker: VideoMarker) => void;
}

const LONG_PRESS_DELAY = 400;
/** 长按松开后的短暂时间窗内忽略 click，避免误触发播放/暂停 */
const SUPPRESS_CLICK_MS = 350;
/** 全屏时指针静置多久收起胶囊 */
const IDLE_HIDE_MS = 2000;
/** 触屏两次点按间隔不超过它算双击（左右半边快退 / 快进），单击要等它过去才生效 */
const DOUBLE_TAP_MS = 280;
/** 触屏双击快退 / 快进的秒数 */
const DOUBLE_TAP_SEEK_SECONDS = 10;
/** 中途暂停 / 恢复时中央图标反馈的停留时长 */
const PLAY_FLASH_DURATION_MS = 450;
const noop = () => undefined;

/**
 * 视频播放器：常态是纸面卡片 + 画面下方的底栏（控件不遮画面），
 * 全屏时底栏换成画面内的深色胶囊，静置后完全收起、只留底边进度细线。
 * 聚焦后支持键盘快捷键（见 mediaShortcuts），操作结果以画面中央的 OSD 反馈。
 * 粗指针（手指）设备：不出音量与画中画（交给系统），进度圆点常显；双击画面左 / 右半边快退 / 快进，
 * 全屏下点按先唤出控件；长按加速时屏蔽系统长按菜单；滚出视口自动暂停。
 */
const VideoPlayer = forwardRef<HTMLVideoElement, VideoPlayerProps>(
  (
    {
      src,
      diagnosticSource,
      videoQuality,
      onCanPlay,
      onError,
      onPlaying,
      onSeeked,
      className,
      style,
      // 自定义控件始终接管，忽略原生 controls；尺寸由容器布局决定
      controls: _controls,
      width: _width,
      height: _height,
      playbackRate,
      onPlaybackRateChange,
      longPressRate = 2,
      info,
      persistKey,
      framePreview = true,
      chapters,
      markers,
      onMarkerClick,
      onClick,
      onDoubleClick,
      onLoadedMetadata,
      onPointerDown,
      children,
      ...rest
    },
    ref
  ) => {
    const { t } = useMediaPlayerI18n();
    const containerRef = useRef<HTMLDivElement>(null);
    const pictureRef = useRef<HTMLDivElement>(null);
    const videoRef = useRef<HTMLVideoElement | null>(null);
    const [videoElement, setVideoElement] = useState<HTMLVideoElement | null>(null);
    const coarse = useCoarsePointer();
    const pointerTypeRef = useRef<string>("mouse");
    const tapTimerRef = useRef<number | undefined>(undefined);
    const lastTapAtRef = useRef(0);
    useEffect(() => () => window.clearTimeout(tapTimerRef.current), []);
    const setVideoRefs = useCallback(
      (element: HTMLVideoElement | null) => {
        videoRef.current = element;
        setVideoElement(element);
        if (typeof ref === "function") {
          ref(element);
        } else if (ref) {
          ref.current = element;
        }
      },
      [ref]
    );

    useEffect(() => {
      if (videoElement) return observeVideoPlayback(videoElement, src, diagnosticSource);
    }, [videoElement, src, diagnosticSource]);

    useEffect(() => {
      if (videoElement) return bindVideoSession(videoElement, src);
    }, [videoElement, src]);
    const isDash = useDashSource(videoElement, src);
    const isHls = isHlsSource(src);
    useHlsSource(videoElement, src, isHls);
    // DASH/HLS 销毁时可能清掉 React 刚设置的单文件地址，等旧会话释放后再核对。
    useEffect(() => {
      if (videoElement && src && !isDash && !isHls && videoElement.getAttribute("src") !== src)
        videoElement.src = src;
    }, [videoElement, src, isDash, isHls]);

    const {
      playing,
      currentTime,
      duration,
      bufferedEnd,
      volume,
      muted,
      waiting,
      togglePlay,
      seek,
      setVolume,
      setMuted,
    } = useMediaController(videoRef);

    const resume = usePlaybackResume(videoRef, persistKey, { restoring: videoQuality?.restoring });

    // ---- 宽高比：加载前 16:9 占位，元数据就绪后按视频真实比例钉住 ----
    const [aspectRatio, setAspectRatio] = useState("16 / 9");
    const [hasPicture, setHasPicture] = useState(false);

    // ---- 倍速：baseRate 为常规播放速率，长按加速在其基础上临时翻倍 ----
    const [baseRate, setBaseRate] = useState(playbackRate ?? 1);
    const baseRateRef = useRef(baseRate);
    useEffect(() => {
      baseRateRef.current = baseRate;
    }, [baseRate]);

    // 节点属性 playbackRate 受控同步（同时修复 React 直接写 attribute 不生效的问题）
    useEffect(() => {
      if (playbackRate != null && playbackRate > 0) {
        setBaseRate(playbackRate);
      }
    }, [playbackRate]);

    useEffect(() => {
      const video = videoRef.current;
      if (video && !speedUpRef.current) {
        video.playbackRate = baseRate;
      }
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [baseRate]);

    const changeRate = useCallback(
      (rate: number) => {
        setBaseRate(rate);
        onPlaybackRateChange?.(rate);
      },
      [onPlaybackRateChange]
    );

    const handleLoadedMetadata = useCallback(
      (event: React.SyntheticEvent<HTMLVideoElement, Event>) => {
        const video = event.currentTarget;
        const picture = !!(video.videoWidth && video.videoHeight);
        setHasPicture(picture);
        if (picture) {
          setAspectRatio(`${video.videoWidth} / ${video.videoHeight}`);
        }
        // 换源后 playbackRate 会被重置，元数据就绪时恢复
        video.playbackRate = baseRateRef.current;
        onLoadedMetadata?.(event);
        if (videoQuality?.restore(video)) setBaseRate(video.playbackRate);
      },
      [onLoadedMetadata, videoQuality]
    );

    // ---- 全屏 / 画中画 ----
    const [fullscreen, setFullscreen] = useState(false);
    useEffect(() => {
      const onChange = () => setFullscreen(document.fullscreenElement === containerRef.current);
      document.addEventListener("fullscreenchange", onChange);
      return () => document.removeEventListener("fullscreenchange", onChange);
    }, []);

    const focusContainer = useCallback(() => {
      containerRef.current?.focus({ preventScroll: true });
    }, []);

    const handleContainerClick = useCallback(
      (event: React.MouseEvent<HTMLDivElement>) => {
        if (event.detail > 0 && shouldFocusMediaContainer(event.target)) {
          focusContainer();
        }
      },
      [focusContainer]
    );

    const toggleFullscreen = useCallback(() => {
      const container = containerRef.current;
      if (!container) {
        return;
      }
      if (document.fullscreenElement) {
        void document.exitFullscreen().catch(noop);
      } else {
        focusContainer();
        void container.requestFullscreen?.().catch(noop);
      }
    }, [focusContainer]);

    const pipSupported = useMemo(
      () => typeof document !== "undefined" && !!document.pictureInPictureEnabled,
      []
    );
    const [pip, setPip] = useState(false);
    useEffect(() => {
      const video = videoRef.current;
      if (!video || !pipSupported) {
        return;
      }
      const onEnter = () => setPip(true);
      const onLeave = () => setPip(false);
      video.addEventListener("enterpictureinpicture", onEnter);
      video.addEventListener("leavepictureinpicture", onLeave);
      return () => {
        video.removeEventListener("enterpictureinpicture", onEnter);
        video.removeEventListener("leavepictureinpicture", onLeave);
      };
    }, [pipSupported]);

    const togglePip = useCallback(() => {
      const video = videoRef.current;
      if (!video || !pipSupported) {
        return;
      }
      if (document.pictureInPictureElement === video) {
        void document.exitPictureInPicture().catch(noop);
      } else {
        void video.requestPictureInPicture().catch(noop);
      }
    }, [pipSupported]);

    // ---- 静置检测（全屏胶囊的显隐依据） ----
    const [idle, setIdle] = useState(false);
    const idleTimerRef = useRef<number | undefined>(undefined);
    const poke = useCallback(() => {
      setIdle(false);
      window.clearTimeout(idleTimerRef.current);
      idleTimerRef.current = window.setTimeout(() => setIdle(true), IDLE_HIDE_MS);
    }, []);
    useEffect(() => () => window.clearTimeout(idleTimerRef.current), []);
    useEffect(() => {
      poke();
    }, [fullscreen, poke]);

    const { osd, showOsd, clearOsd } = useOsd();

    // ---- 区分未播首帧与中途暂停：首帧保留居中播放入口，播过后再暂停仅短暂闪现反馈即清空 ----
    const [hasStarted, setHasStarted] = useState(false);
    const hasStartedRef = useRef(false);
    const prevPlayingRef = useRef(false);
    const prevSrcRef = useRef(src);
    const [playFlash, setPlayFlash] = useState<{ kind: "play" | "pause"; id: number } | null>(null);
    const playFlashTimerRef = useRef<number | undefined>(undefined);

    const clearPlayFlash = useCallback(() => {
      window.clearTimeout(playFlashTimerRef.current);
      setPlayFlash(null);
    }, []);

    const showPlayFlash = useCallback(
      (kind: "play" | "pause") => {
        clearOsd();
        setPlayFlash(prev => ({ kind, id: (prev?.id ?? 0) + 1 }));
        window.clearTimeout(playFlashTimerRef.current);
        playFlashTimerRef.current = window.setTimeout(
          () => setPlayFlash(null),
          PLAY_FLASH_DURATION_MS
        );
      },
      [clearOsd]
    );

    useEffect(() => () => window.clearTimeout(playFlashTimerRef.current), []);

    useEffect(() => {
      if (osd) {
        clearPlayFlash();
      }
    }, [osd, clearPlayFlash]);

    useEffect(() => {
      if (prevSrcRef.current === src) {
        return;
      }
      prevSrcRef.current = src;
      clearPlayFlash();
      const stillPlaying = videoRef.current != null && !videoRef.current.paused;
      hasStartedRef.current = stillPlaying;
      setHasStarted(stillPlaying);
      prevPlayingRef.current = stillPlaying;
    }, [src, clearPlayFlash]);

    // ---- 长按加速 ----
    const [speedUp, setSpeedUp] = useState(false);
    const speedUpRef = useRef(false);
    const pressTimerRef = useRef<number | undefined>(undefined);
    const suppressClickUntilRef = useRef(0);

    useEffect(() => {
      const prevPlaying = prevPlayingRef.current;
      prevPlayingRef.current = playing;
      if (playing && !prevPlaying) {
        if (!hasStartedRef.current) {
          hasStartedRef.current = true;
          setHasStarted(true);
        } else if (!speedUpRef.current) {
          showPlayFlash("play");
        }
      } else if (!playing && prevPlaying && !videoRef.current?.ended) {
        showPlayFlash("pause");
      }
    }, [playing, showPlayFlash]);

    const activateSpeedUp = useCallback(() => {
      speedUpRef.current = true;
      setSpeedUp(true);
      const video = videoRef.current;
      if (!video) {
        return;
      }
      if (video.paused) {
        void video.play().catch(noop);
      }
      video.playbackRate = baseRateRef.current * longPressRate;
    }, [longPressRate]);

    const deactivateSpeedUp = useCallback(() => {
      if (!speedUpRef.current) {
        return;
      }
      speedUpRef.current = false;
      setSpeedUp(false);
      suppressClickUntilRef.current = performance.now() + SUPPRESS_CLICK_MS;
      const video = videoRef.current;
      if (video) {
        video.playbackRate = baseRateRef.current;
      }
    }, []);

    const clearLongPress = useCallback(() => {
      if (pressTimerRef.current) {
        window.clearTimeout(pressTimerRef.current);
        pressTimerRef.current = undefined;
      }
      deactivateSpeedUp();
    }, [deactivateSpeedUp]);

    useEffect(() => {
      return () => {
        if (pressTimerRef.current) {
          window.clearTimeout(pressTimerRef.current);
        }
      };
    }, []);

    const handlePicturePointerDown = useCallback(
      (event: React.PointerEvent<HTMLDivElement>) => {
        pointerTypeRef.current = event.pointerType;
        if (event.button === 0 && longPressRate > 0) {
          if (pressTimerRef.current) {
            window.clearTimeout(pressTimerRef.current);
          }
          pressTimerRef.current = window.setTimeout(activateSpeedUp, LONG_PRESS_DELAY);
        }
      },
      [activateSpeedUp, longPressRate]
    );

    // 全屏胶囊收起时，触屏点按先唤出控件而不是暂停
    const controlsHiddenRef = useRef(false);

    // 点击画面切换播放 / 暂停（未播首帧由中央覆盖按钮接管，中途暂停后由视频画面直接接管）
    const handleVideoClick = useCallback(
      (event: React.MouseEvent<HTMLVideoElement>) => {
        if (performance.now() < suppressClickUntilRef.current) {
          event.stopPropagation();
          return;
        }
        if (pointerTypeRef.current === "touch") {
          const now = performance.now();
          const rect = event.currentTarget.getBoundingClientRect();
          const forward = event.clientX > rect.left + rect.width / 2;
          if (tapTimerRef.current !== undefined && now - lastTapAtRef.current < DOUBLE_TAP_MS) {
            window.clearTimeout(tapTimerRef.current);
            tapTimerRef.current = undefined;
            const seconds = forward ? DOUBLE_TAP_SEEK_SECONDS : -DOUBLE_TAP_SEEK_SECONDS;
            seek((videoRef.current?.currentTime ?? 0) + seconds);
            showOsd({
              key: "osd.seek",
              values: { sign: seconds > 0 ? "+" : "−", count: Math.abs(seconds) },
            });
          } else {
            lastTapAtRef.current = now;
            window.clearTimeout(tapTimerRef.current);
            tapTimerRef.current = window.setTimeout(() => {
              tapTimerRef.current = undefined;
              if (controlsHiddenRef.current) poke();
              else togglePlay();
            }, DOUBLE_TAP_MS);
          }
          onClick?.(event);
          return;
        }
        togglePlay();
        onClick?.(event);
      },
      [onClick, poke, seek, showOsd, togglePlay]
    );

    // ---- 进度条两段式：拖动预览，松手定档 ----
    const [scrubTime, setScrubTime] = useState<number | null>(null);
    const displayTime = scrubTime ?? currentTime;
    const progress = duration > 0 ? displayTime / duration : 0;
    const buffered = duration > 0 ? bufferedEnd / duration : undefined;

    // 流式源（HLS / 本机流式代理）关闭离屏悬停帧预览，避免拖动时高频请求上游
    const showPreview =
      framePreview && !isDash && !isStreamingMediaUrl(src) && hasPicture && duration > 0;
    const preview = useFramePreview(showPreview ? src : undefined, rest.crossOrigin);

    // ---- 章节与刻度 ----
    const chapterBreaks = useMemo(
      () =>
        duration > 0 && chapters?.length
          ? chapters.filter(c => c.start > 0 && c.start < duration).map(c => c.start / duration)
          : undefined,
      [chapters, duration]
    );
    const timeForRatio = useCallback(
      (ratio: number) => {
        if (duration > 0 && chapters?.length) {
          for (const chapter of chapters) {
            if (
              chapter.start > 0 &&
              chapter.start < duration &&
              Math.abs(ratio - chapter.start / duration) < 1e-9
            ) {
              return chapter.start;
            }
          }
        }
        return ratio * duration;
      },
      [chapters, duration]
    );
    const chapterAt = useCallback(
      (time: number) => {
        if (!chapters?.length) return null;
        let found: VideoChapter | null = null;
        for (const chapter of chapters) {
          // 容忍极小浮点误差，避免 (start / duration) * duration 落到上一章
          if (chapter.start <= time + 1e-4) found = chapter;
          else break;
        }
        return found;
      },
      [chapters]
    );
    const currentChapter = chapterAt(displayTime);
    const [hoverMarkerId, setHoverMarkerId] = useState<string | null>(null);
    const hoverMarker = markers?.find(marker => marker.id === hoverMarkerId) ?? null;
    const visibleMarkers = duration > 0 ? markers : undefined;

    // ---- 音量 ----
    const { toggleMute, lastVolumeRef } = useToggleMute(volume, muted, setVolume, setMuted);
    const handleVolumeChange = useCallback(
      (next: number) => {
        setMuted(false);
        setVolume(next);
      },
      [setMuted, setVolume]
    );

    useEffect(() => {
      const picture = pictureRef.current;
      if (coarse || !picture) {
        return;
      }
      return listenForVolumeWheel(picture, delta => {
        const media = videoRef.current;
        if (!media) return;
        poke();
        adjustMediaVolume(media, delta, { setVolume, setMuted, showOsd });
      });
    }, [coarse, poke, setVolume, setMuted, showOsd]);

    // ---- 键盘快捷键 ----
    const handleKeyDown = useMediaKeyDown({
      mediaRef: videoRef,
      duration,
      volume,
      muted,
      setVolume,
      setMuted,
      togglePlay,
      seek,
      toggleMute,
      lastVolumeRef,
      rate: baseRate,
      changeRate,
      showOsd,
      onActivity: poke,
      toggleFullscreen,
      togglePip: pipSupported ? togglePip : undefined,
      frameStep: true,
    });

    // ---- 控件组装（底栏与全屏胶囊共用，只换色板） ----
    const [qualityOpen, setQualityOpen] = useState(false);
    const [rateOpen, setRateOpen] = useState(false);
    const [volumeActive, setVolumeActive] = useState(false);
    const floatVisible =
      !playing || scrubTime !== null || rateOpen || qualityOpen || volumeActive || !idle;
    controlsHiddenRef.current = fullscreen && !floatVisible;

    // 触屏：滚出视口自动暂停（全屏除外），避免看不见还在响
    useEffect(() => {
      const container = containerRef.current;
      if (!coarse || !container || typeof IntersectionObserver === "undefined") return;
      const observer = new IntersectionObserver(([entry]) => {
        if (entry && !entry.isIntersecting && !document.fullscreenElement) {
          videoRef.current?.pause();
        }
      });
      observer.observe(container);
      return () => observer.disconnect();
    }, [coarse]);

    const renderTooltip = (value: number) => {
      const targetTime = timeForRatio(value);
      return (
        <div className="flex flex-col items-center gap-1">
          {showPreview && (
            <canvas
              ref={preview.canvasRef}
              className="rounded-[6px] bg-black"
              style={{ width: preview.previewWidth, aspectRatio }}
            />
          )}
          <span className="font-tau-mono text-tau-micro px-1 leading-snug tabular-nums">
            {formatTime(targetTime)}
            {chapters?.length ? (
              <span className="font-tau ml-1.5">{chapterAt(targetTime)?.title}</span>
            ) : null}
          </span>
        </div>
      );
    };

    const renderProgress = (tone: "surface" | "float", progressClassName: string) => (
      <ProgressBar
        tone={tone}
        square={tone === "surface"}
        touch={coarse}
        className={progressClassName}
        value={progress}
        buffered={buffered}
        breaks={chapterBreaks}
        onScrub={next => setScrubTime(timeForRatio(next))}
        onCommit={next => {
          seek(timeForRatio(next));
          setScrubTime(null);
          resume.dismiss();
        }}
        onPointerValue={next => {
          if (showPreview && next != null) {
            preview.request(timeForRatio(next));
          }
        }}
        renderTooltip={renderTooltip}
      />
    );

    const renderTrailingControls = (tone: "surface" | "float") => (
      <>
        {!coarse && (
          <VolumeControl
            tone={tone}
            volume={volume}
            muted={muted}
            onVolumeChange={handleVolumeChange}
            onToggleMute={toggleMute}
            onActiveChange={setVolumeActive}
          />
        )}
        <VideoQualityMenu
          tone={tone}
          control={videoQuality}
          video={videoElement}
          onOpenChange={setQualityOpen}
        />
        <RateMenu
          tone={tone}
          rate={baseRate}
          onRateChange={changeRate}
          onOpenChange={setRateOpen}
          className="@max-2xs:hidden"
        />
        {pipSupported && !coarse && (
          <PipButton tone={tone} active={pip} onToggle={togglePip} className="@max-sm:hidden" />
        )}
        <FullscreenToggle tone={tone} fullscreen={fullscreen} onToggle={toggleFullscreen} />
      </>
    );

    const infoContent =
      resume.resumedAt != null ? (
        <ResumeNotice label={formatTime(resume.resumedAt)} onRestart={resume.restart} />
      ) : info ? (
        <span className="flex min-w-0 items-center gap-1.5 @max-sm:hidden">{info}</span>
      ) : currentChapter ? (
        <span className="min-w-0 truncate @max-sm:hidden" title={currentChapter.title}>
          {currentChapter.title}
        </span>
      ) : null;

    return (
      <div
        ref={containerRef}
        tabIndex={0}
        className={cn(
          "focus-visible:outline-accent rounded-tau-md bg-surface shadow-card relative select-none overflow-hidden outline-none focus-visible:outline-2 focus-visible:outline-offset-[3px]",
          className,
          fullscreen && "rounded-none bg-black shadow-none",
          fullscreen && playing && !floatVisible && "cursor-none"
        )}
        style={style}
        onClick={handleContainerClick}
        onKeyDown={handleKeyDown}
        onPointerMove={poke}
        onPointerDown={coarse ? poke : undefined}
      >
        <div className="flex h-full flex-col">
          <div
            ref={pictureRef}
            className={cn(
              "relative min-h-0 flex-1 bg-black",
              coarse && "[-webkit-touch-callout:none]"
            )}
            onPointerDown={handlePicturePointerDown}
            onPointerUp={clearLongPress}
            onPointerCancel={clearLongPress}
            onPointerLeave={clearLongPress}
            onContextMenu={event => {
              // 触屏长按是加速手势，不弹系统菜单
              if (speedUpRef.current || coarse) {
                event.preventDefault();
              }
            }}
          >
            <video
              ref={setVideoRefs}
              src={isHls || isDash ? undefined : src}
              playsInline
              preload="metadata"
              className={cn("block h-full w-full object-contain", !playing && "cursor-pointer")}
              style={{ aspectRatio }}
              onClick={handleVideoClick}
              onDoubleClick={event => {
                // 触屏双击已用于快退 / 快进
                if (pointerTypeRef.current !== "touch") toggleFullscreen();
                onDoubleClick?.(event);
              }}
              onLoadedMetadata={handleLoadedMetadata}
              onSeeked={event => {
                videoQuality?.ready(event.currentTarget);
                onSeeked?.(event);
              }}
              onPlaying={event => {
                videoQuality?.ready(event.currentTarget);
                onPlaying?.(event);
              }}
              onCanPlay={event => {
                videoQuality?.ready(event.currentTarget);
                onCanPlay?.(event);
              }}
              onError={event => {
                if (videoQuality) videoQuality.failed(event.currentTarget);
                else onError?.(event);
              }}
              onPointerDown={onPointerDown}
              {...rest}
            >
              {children}
            </video>

            {/* 未播首帧保留居中播放入口；播过后再暂停不常驻遮挡画面 */}
            {!playing && !hasStarted && (
              <button
                type="button"
                title={t("play.shortcut")}
                aria-label={t("play")}
                className="absolute inset-0 grid cursor-pointer place-items-center outline-none"
                onClick={() => {
                  // 播放后覆盖按钮会卸载，先归位焦点避免落回 body 导致空格 / K 失效
                  focusContainer();
                  togglePlay();
                }}
              >
                {waiting ? (
                  <LoaderCircle size={32} className="animate-spin text-white/90" />
                ) : (
                  <span
                    className={cn(
                      "shadow-float grid size-14 place-items-center rounded-full",
                      fullscreen ? "bg-ink-1 text-ink-inverse" : "bg-surface text-accent-text"
                    )}
                  >
                    <Play size={22} className="translate-x-0.5" fill="currentColor" />
                  </span>
                )}
              </button>
            )}

            {/* 播放中或中途暂停拖动时的加载指示 */}
            {(playing || hasStarted) && waiting && (
              <div className="pointer-events-none absolute inset-0 grid place-items-center">
                <LoaderCircle size={32} className="animate-spin text-white/90" />
              </div>
            )}

            {/* 中途暂停 / 恢复的短暂图标反馈，随即清空以免遮挡画面 */}
            <AnimatePresence>
              {playFlash && !waiting && !osd && (
                <motion.div
                  key={playFlash.id}
                  aria-hidden
                  data-play-flash={playFlash.kind}
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.12 }}
                  className="bg-ink-1 text-ink-inverse shadow-float pointer-events-none absolute top-1/2 left-1/2 z-30 grid size-12 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full"
                >
                  {playFlash.kind === "pause" ? (
                    <Pause size={18} fill="currentColor" />
                  ) : (
                    <Play size={18} className="translate-x-0.5" fill="currentColor" />
                  )}
                </motion.div>
              )}
            </AnimatePresence>

            {/* 长按加速徽标 */}
            <AnimatePresence>
              {speedUp && (
                <motion.div
                  initial={{ opacity: 0, scale: 0.8 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.8 }}
                  transition={{ duration: 0.15 }}
                  className="bg-ink-1 text-ink-inverse shadow-float text-tau-meta pointer-events-none absolute top-3.5 left-1/2 z-30 flex -translate-x-1/2 items-center gap-1.5 rounded-full px-3 py-1 font-semibold"
                >
                  {longPressRate}×
                  <FastForward size={13} fill="currentColor" />
                </motion.div>
              )}
            </AnimatePresence>

            {/* 键盘与滚轮操作反馈 */}
            <MediaOsd osd={osd} />

            {/* 全屏：画面内胶囊；收起时只留底边进度细线（压在画面上，固定白色不随主题） */}
            {fullscreen && (
              <>
                <div
                  aria-hidden
                  className={cn(
                    "pointer-events-none absolute inset-x-0 bottom-0 h-[3px] bg-white/20 transition-opacity duration-200",
                    floatVisible ? "opacity-0" : "opacity-100"
                  )}
                >
                  <div className="h-full bg-white" style={{ width: `${progress * 100}%` }} />
                </div>
                <div
                  className={cn(
                    "@container bg-ink-1 rounded-tau-md shadow-float absolute bottom-4 left-1/2 flex h-[42px] w-[min(960px,calc(100%-24px))] -translate-x-1/2 items-center gap-0.5 px-1.5 transition-opacity duration-200",
                    floatVisible ? "opacity-100" : "pointer-events-none opacity-0"
                  )}
                  onPointerDown={event => {
                    // 控件交互不触发长按加速
                    event.stopPropagation();
                  }}
                >
                  <PlayButton tone="float" playing={playing} onToggle={togglePlay} />
                  <TimeCode tone="float" className="ml-1">
                    {formatTime(displayTime)}
                  </TimeCode>
                  {renderProgress("float", "mx-2.5 flex-1")}
                  <TimeCode tone="float" className="mr-1 @max-sm:hidden">
                    {formatTime(duration)}
                  </TimeCode>
                  {renderTrailingControls("float")}
                </div>
              </>
            )}
          </div>

          {/* 常态底栏：进度条横贯画面与底栏的接缝 */}
          {!fullscreen && (
            <div
              className={cn(
                "@container relative flex shrink-0 items-center gap-0.5 px-2",
                visibleMarkers?.length ? "h-[54px] pt-3" : "h-12 pt-1"
              )}
            >
              {renderProgress(
                "surface",
                cn("absolute inset-x-0", coarse ? "-top-3.5" : "-top-1.5")
              )}
              {visibleMarkers?.map(marker => (
                <button
                  key={marker.id}
                  type="button"
                  aria-label={t("jump.time", { time: formatTime(marker.time) })}
                  className="group/marker absolute top-1.5 z-10 grid h-3 w-3.5 -translate-x-1/2 cursor-pointer place-items-center"
                  style={{ left: `${Math.min(1, marker.time / duration) * 100}%` }}
                  onPointerEnter={() => setHoverMarkerId(marker.id)}
                  onPointerLeave={() => setHoverMarkerId(id => (id === marker.id ? null : id))}
                  onClick={() => {
                    if (onMarkerClick) onMarkerClick(marker);
                    else seek(marker.time);
                    resume.dismiss();
                  }}
                >
                  <span
                    className={cn(
                      "size-[7px] shadow-[inset_0_0_0_1.5px_var(--tau-accent-text)] transition-colors",
                      marker.kind === "screenshot" ? "rounded-[2px]" : "rounded-full",
                      marker.kind === "quote"
                        ? "bg-accent-text group-hover/marker:bg-accent"
                        : "bg-surface group-hover/marker:bg-accent-soft"
                    )}
                  />
                </button>
              ))}
              {hoverMarker && (
                <div
                  className="bg-surface text-ink-1 shadow-float rounded-tau-sm text-tau-sm pointer-events-none absolute bottom-[calc(100%-4px)] z-30 w-[220px] -translate-x-1/2 px-2.5 py-2 leading-relaxed"
                  style={{
                    left: `clamp(110px, ${Math.min(1, hoverMarker.time / duration) * 100}%, calc(100% - 110px))`,
                  }}
                >
                  <span className="font-tau-mono text-accent-text mr-1.5">
                    {formatTime(hoverMarker.time)}
                  </span>
                  {hoverMarker.content}
                </div>
              )}
              <PlayButton tone="surface" playing={playing} onToggle={togglePlay} />
              <TimeCode tone="surface" className="ml-2">
                <span className="text-ink-1 font-medium">{formatTime(displayTime)}</span>
                {" / "}
                {formatTime(duration)}
              </TimeCode>
              <div className="text-ink-3 text-tau-sm ml-3.5 flex min-w-0 flex-1 items-center">
                {infoContent}
              </div>
              {renderTrailingControls("surface")}
            </div>
          )}
        </div>
      </div>
    );
  }
);

VideoPlayer.displayName = "VideoPlayer";

export default VideoPlayer;
