import { createDashUrl, dashCodecs, revokeDashUrl } from "@tau/shared/video-stream";
import { registerVideoSession } from "@tau/shared/src/components/MediaPlayer/videoSession";
import { toast } from "@tau/ui";
import type { VideoRef, VideoPlaybackOptions } from "@tau/plugins";
import {
  useVideoPlaybackSession,
  type VideoQualityControl,
} from "@tau/shared/src/components/MediaPlayer/useVideoPlaybackSession";
import { callPluginVideo } from "@/commands/plugin-video";
import { cancelAutomaticVideoDownload, downloadVideo } from "@/services/video-downloads";
import { videoSurfaceT } from "@/services/video-surface.binding";
import { useVideoSurfaceI18n } from "@/services/video-surface.i18n";
import { videoSourceFailureText } from "@/services/video-surface.binding";
import { VideoProviderMissing } from "@/services/video-source-error";
import { useEffect, useMemo, useRef, useState } from "react";
import { convertFileSrc } from "@/commands";
import { closeOnlineVideoStream, openOnlineVideoPlayback } from "@/commands/online-video-cache";
import { isOnlineVideoType, onlineVideoRef } from "@/types/online-video";
import type { VideoLoaderStreamProgress } from "@/editor-providers/types";
import { useVideoProviders } from "./useVideoProviders";

export type OnlineVideoPlaybackMode = "local" | "stream" | "hls";

export interface UseOnlineVideoResult {
  videoUrl: string | null;
  videoQuality?: VideoQualityControl;
  playbackRef?: VideoRef;
  playback?: VideoPlaybackOptions;
  canDownload?: boolean;
  mode: OnlineVideoPlaybackMode | null;
  loading: boolean;
  error: string | null;
  streamProgress: VideoLoaderStreamProgress | null;
  retry: () => void;
}

/**
 * 在线视频优先读已有缓存，否则经本机代理播放。播放失败时由插件选择下一个候选。
 * meta 不是在线视频（本地 / 远程 / 缺省）时不做任何事。
 */
export function useOnlineVideo(meta: object | null | undefined): UseOnlineVideoResult {
  useVideoSurfaceI18n();
  const [state, setState] = useState<
    Omit<UseOnlineVideoResult, "retry" | "error" | "videoQuality"> & {
      error: unknown | null;
      events?: Pick<VideoQualityControl, "restore" | "ready" | "failed">;
    }
  >({
    videoUrl: null,
    mode: null,
    loading: false,
    error: null,
    streamProgress: null,
  });
  const cancel = useRef<AbortController | undefined>(undefined);
  const fields = meta as Record<string, unknown> | null | undefined;
  const providerId = isOnlineVideoType(fields?.type) ? fields.type : undefined;
  const originalKey = useMemo(
    () => (fields ? JSON.stringify(onlineVideoRef(fields)) : ""),
    [fields]
  );
  const title = typeof fields?.title === "string" ? fields.title : undefined;
  const { ready, providers } = useVideoProviders();
  const available = !!providerId && providers.some(provider => provider.id === providerId);

  const quality = useVideoPlaybackSession<VideoRef>(
    available ? JSON.stringify([providerId, originalKey]) : undefined,
    async signal =>
      providerId
        ? callPluginVideo<"qualities">(
            {
              kind: "qualities",
              pluginId: providerId,
              ref: JSON.parse(originalKey),
              dashCodecs: dashCodecs(),
            },
            signal
          )
        : [],
    () => toast.error(videoSurfaceT("quality.failed")),
    () => {
      cancel.current?.abort();
      setState(previous => ({
        ...previous,
        videoUrl: null,
        mode: null,
        loading: false,
        error: new Error(videoSurfaceT("source.failed")),
        streamProgress: null,
      }));
    }
  );
  const refKey = quality.target.choice ? JSON.stringify(quality.target.choice.ref) : originalKey;
  const { failed: handleFailure, restore, ready: mediaReady, firstPlay } = quality;
  const previousQuality = useRef<
    { providerId: string; ref: VideoRef; original: string } | undefined
  >(undefined);
  useEffect(() => {
    if (!providerId) {
      setState({ videoUrl: null, mode: null, loading: false, error: null, streamProgress: null });
      return;
    }
    // 插件随应用启动异步激活：就绪前等待，启用后自动重新取源。
    if (!available) {
      setState({
        videoUrl: null,
        mode: null,
        loading: !ready,
        error: ready ? new VideoProviderMissing(providerId) : null,
        streamProgress: ready
          ? null
          : { stage: "preparing", message: "正在准备…", code: "video.source.preparing" },
      });
      return;
    }
    const controller = new AbortController();
    let release: (() => void) | undefined;
    cancel.current = controller;
    const playback: VideoPlaybackOptions = {
      dashCodecs: dashCodecs(),
      failed: [...quality.target.failed],
    };
    let canDownload = false;
    const target = { providerId, ref: JSON.parse(refKey) as VideoRef, title, playback };
    controller.signal.addEventListener("abort", () => release?.(), { once: true });
    const fail = (error: unknown, video?: HTMLVideoElement) => {
      if (controller.signal.aborted || handleFailure(video, playback.refresh)) return;
      controller.abort();
      setState({
        videoUrl: null,
        mode: null,
        loading: false,
        error,
        playbackRef: target.ref,
        canDownload,
        streamProgress: null,
      });
    };
    const events = {
      restore,
      ready: mediaReady,
      failed: (video: HTMLVideoElement) => fail(new Error(videoSurfaceT("source.failed")), video),
    };
    setState(previous =>
      quality.target.switching && previous.videoUrl
        ? previous
        : {
            videoUrl: null,
            mode: null,
            loading: true,
            error: null,
            streamProgress: {
              stage: "preparing",
              message: "正在获取视频信息…",
              code: "video.source.info",
            },
          }
    );
    openOnlineVideoPlayback(target, {
      signal: controller.signal,
      onProgress: progress =>
        setState(current => ({
          ...current,
          streamProgress: {
            ...current.streamProgress,
            ...progress,
            code: progress.code,
            params: progress.params,
          },
        })),
    })
      .then(async result => {
        if (result.mode === "local") {
          const videoUrl = await convertFileSrc(result.localPath);
          if (!controller.signal.aborted)
            setState({
              videoUrl,
              events,
              playbackRef: target.ref,
              mode: "local",
              loading: false,
              error: null,
              streamProgress: null,
            });
          return;
        }
        if (result.mode === "download") {
          if (!controller.signal.aborted && handleFailure()) return;
          if (!controller.signal.aborted)
            setState({
              videoUrl: null,
              mode: null,
              loading: false,
              playbackRef: target.ref,
              error: new Error(videoSurfaceT("source.downloadOnly")),
              streamProgress: null,
              canDownload: true,
            });
          return;
        }
        const close = () => {
          void closeOnlineVideoStream(result.sessionId);
          if (result.audioSessionId) void closeOnlineVideoStream(result.audioSessionId);
        };
        if (controller.signal.aborted) {
          close();
          return;
        }
        const url = result.manifest ? createDashUrl(result.manifest) : result.url;
        canDownload = !!result.canDownload;
        playback.refresh = result.candidate;
        const unregister = registerVideoSession(url, {
          playing: () => {
            if (controller.signal.aborted || !firstPlay()) return;
            if (result.canDownload && !result.manualOnly) {
              downloadVideo(target, true);
            }
          },
        });
        release = () => {
          unregister();
          revokeDashUrl(url);
          close();
        };
        setState({
          videoUrl: url,
          events,
          playback,
          playbackRef: target.ref,
          canDownload,
          mode: result.mode,
          loading: false,
          error: null,
          streamProgress: null,
        });
      })
      .catch(error => fail(error));
    return () => {
      controller.abort();
    };
  }, [
    providerId,
    available,
    ready,
    refKey,
    originalKey,
    title,
    restore,
    mediaReady,
    firstPlay,
    quality.target,
    handleFailure,
  ]);
  useEffect(() => {
    if (quality.menu?.pending || !providerId || !state.playbackRef) return;
    const previous = previousQuality.current;
    if (
      previous &&
      previous.providerId === providerId &&
      previous.original === originalKey &&
      JSON.stringify(previous.ref) !== JSON.stringify(state.playbackRef)
    ) {
      cancelAutomaticVideoDownload(previous);
    }
    previousQuality.current = { providerId, ref: state.playbackRef, original: originalKey };
  }, [providerId, originalKey, state.playbackRef, quality.menu?.pending]);

  const { events, ...result } = state;
  return {
    ...result,
    videoQuality: available
      ? { ...quality.menu, ...(events ?? { restore, ready: mediaReady, failed: handleFailure }) }
      : undefined,
    error: state.error === null ? null : videoSourceFailureText(state.error),
    retry: quality.retry,
  };
}
