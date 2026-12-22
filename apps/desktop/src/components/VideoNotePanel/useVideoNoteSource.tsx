/**
 * 视频笔记取源：按 metaInfo 选视频插件（本地缓存 / 在线流）/ 远程（缓存或流式）/ 本地，
 * 给出可播放地址、加载与错误态、是否走 LocalVideo，以及对应来源的加载进度浮层。
 */

import { useMemo, type ReactElement } from "react";
import { useRemoteVideoWithContext } from "@tau/shared";
import OnlineVideoLoader from "@/components/OnlineVideoLoader";
import RemoteVideoLoader from "@/components/RemoteVideoLoader";
import { useOnlineVideo } from "@/hooks/useOnlineVideo";
import { useRemoteVideoStream } from "@/hooks/useRemoteVideoStream";
import { isHlsVideoUrl, shouldUseLocalVideoCache } from "@/utils/video";
import { isLocalVideoMeta, isRemoteVideoMeta, type VideoMetaInfo } from "@/types";
import type { OnlineVideoMetaInfo } from "@/types/online-video";

export function useVideoNoteSource(
  metaInfo: VideoMetaInfo | null | undefined,
  options: { autoDownload?: boolean } = {}
) {
  const local = metaInfo && isLocalVideoMeta(metaInfo) ? metaInfo : undefined;
  const remoteMeta = metaInfo && isRemoteVideoMeta(metaInfo) ? metaInfo : undefined;
  const onlineMeta =
    metaInfo && !local && !remoteMeta ? (metaInfo as OnlineVideoMetaInfo) : undefined;

  const remoteIsHls = !!remoteMeta && isHlsVideoUrl(remoteMeta.url);
  const explicitAutoDownload = options.autoDownload;
  const remoteCacheOptions = useMemo(() => {
    if (explicitAutoDownload !== undefined) return { autoDownload: explicitAutoDownload };
    return remoteMeta && !remoteIsHls ? { autoDownload: false } : {};
  }, [explicitAutoDownload, remoteMeta, remoteIsHls]);

  const online = useOnlineVideo(onlineMeta);
  const remote = useRemoteVideoWithContext(
    remoteMeta && !remoteIsHls ? remoteMeta.url : undefined,
    remoteCacheOptions
  );
  // 除右栏明确要求先选择的场景，未缓存的远程视频一律流式起播。
  const autoStreamRemote =
    !!remoteMeta && (remoteIsHls || (explicitAutoDownload === undefined && remote.needsDownload));
  const remoteStream = useRemoteVideoStream(autoStreamRemote ? remoteMeta?.url : undefined);

  const src = useMemo(() => {
    if (!metaInfo) return null;
    if (local) return local.filePath;
    if (onlineMeta) return online.videoUrl ?? null;
    if (remoteMeta) return autoStreamRemote ? remoteStream.streamUrl : (remote.videoUrl ?? null);
    return null;
  }, [
    metaInfo,
    local,
    onlineMeta,
    online.videoUrl,
    remoteMeta,
    autoStreamRemote,
    remoteStream.streamUrl,
    remote.videoUrl,
  ]);

  const streaming =
    (!!onlineMeta && (online.mode === "stream" || online.mode === "hls")) || autoStreamRemote;

  const useLocalVideo = useMemo(() => {
    if (local) return true;
    if (remoteMeta) {
      if (autoStreamRemote) return false;
      return remote.cached || shouldUseLocalVideoCache(remoteMeta.url, false);
    }
    return false;
  }, [local, remoteMeta, autoStreamRemote, remote.cached]);

  const loading = !metaInfo
    ? true
    : onlineMeta
      ? online.loading
      : remoteMeta
        ? autoStreamRemote
          ? remoteStream.loading
          : remote.loading
        : false;
  const error = onlineMeta
    ? online.error
    : remoteMeta
      ? autoStreamRemote
        ? remoteStream.error
        : remote.error
      : null;

  const loader = onlineMeta ? (
    <OnlineVideoLoader
      videoQuality={online.videoQuality}
      providerId={onlineMeta.type}
      cover={onlineMeta.thumbnail}
      coverKey={onlineMeta.title ?? onlineMeta.type}
      loading={online.loading}
      error={online.error}
      streamProgress={online.streamProgress}
      onRetry={online.retry}
    />
  ) : remoteMeta ? (
    <RemoteVideoLoader
      coverKey={remoteMeta.url}
      loading={autoStreamRemote ? remoteStream.loading : remote.loading}
      error={autoStreamRemote ? remoteStream.error : remote.error}
      streamProgress={autoStreamRemote ? null : remote.streamProgress}
      onRetry={autoStreamRemote ? remoteStream.retry : remote.retry}
    />
  ) : null;

  const result: {
    src: string | null;
    loading: boolean;
    error: string | null;
    useLocalVideo: boolean;
    streaming: boolean;
    ready: boolean;
    loader: ReactElement | null;
    retry?: () => void;
    cached: boolean;
    canDownload?: boolean;
    videoQuality?: typeof online.videoQuality;
    playbackRef?: typeof online.playbackRef;
    playback?: typeof online.playback;
    needsDownload: boolean;
    checking: boolean;
  } = {
    src,
    loading,
    error,
    useLocalVideo,
    streaming,
    /** 视频就绪（可渲染 video 元素） */
    ready: !loading && !error && !!src,
    /** 来源对应的下载 / 错误浮层，叠在视频容器上 */
    loader,
    /** 失败后重新取源 */
    retry: onlineMeta
      ? online.retry
      : remoteMeta
        ? autoStreamRemote
          ? remoteStream.retry
          : remote.retry
        : undefined,
    cached:
      !!local ||
      (remoteMeta ? !autoStreamRemote && remote.cached : !!onlineMeta && online.mode === "local"),
    videoQuality: online.videoQuality,
    playbackRef: online.playbackRef,
    playback: online.playback,
    canDownload: !!((onlineMeta && online.canDownload) || (remoteMeta && !remoteIsHls)),
    needsDownload: !!remoteMeta && !autoStreamRemote && remote.needsDownload,
    checking: !!metaInfo && loading && (!remoteMeta || autoStreamRemote || !remote.streamProgress),
  };
  return result;
}
