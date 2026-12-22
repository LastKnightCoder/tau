import type { ResourceService } from "@tau/shared/host-services";
import React, { useEffect, useRef, useState, memo, forwardRef, useCallback } from "react";
import { useMemoizedFn } from "ahooks";
import { isManagedResource } from "@tau/collaboration";
import { isRemoteAttachmentUrl } from "@tau/shared/file-attachment";
import {
  isDirectMediaUrl,
  resolveLocalMediaPath,
  toLocalMediaPreviewUrl,
} from "@/utils/localMediaPath";
import { resolveMediaSource } from "@/utils/mediaSource";
import { useRemoteVideoStream } from "@/hooks/useRemoteVideoStream";
import { VideoPlayer, type VideoPlayerProps } from "@tau/shared";
import {
  MissingSyncedResourceCard,
  useMissingSyncedResource,
} from "@/components/MissingSyncedResourceCard";

type LocalVideoProps = VideoPlayerProps & {
  src: string;
  autoCacheRemote?: boolean;
  resolveLibraryReference?: ResourceService["resolveLibraryReference"];
  resolveResource?: (url: string) => Promise<string>;
  onLoadError?: (error: unknown) => void;
};

const LocalVideo = memo(
  forwardRef<HTMLVideoElement, LocalVideoProps>((props, ref) => {
    const {
      src,
      children,
      autoCacheRemote,
      resolveResource,
      resolveLibraryReference,
      onError,
      onLoadError,
      ...rest
    } = props;
    const autoCacheRemoteVideo = autoCacheRemote ?? false;
    const loadError = useRef(onLoadError);
    loadError.current = onLoadError;
    const sourceVersion = useRef(0);
    const ownedUrl = useRef<string | undefined>(undefined);
    const cancelSource = useCallback(() => {
      sourceVersion.current++;
      if (ownedUrl.current) URL.revokeObjectURL(ownedUrl.current);
      ownedUrl.current = undefined;
    }, []);

    const [previewUrl, setPreviewUrl] = useState<string>("");
    const [diagnosticSource, setDiagnosticSource] = useState<string>();
    const [reloadNonce, setReloadNonce] = useState(0);
    const needsProxy = /^https?:\/\//i.test(previewUrl) && !isDirectMediaUrl(previewUrl);
    const stream = useRemoteVideoStream(
      needsProxy ? previewUrl : undefined,
      autoCacheRemote !== false
    );
    const playbackUrl = needsProxy ? stream.streamUrl : previewUrl;
    useEffect(() => {
      if (stream.error) loadError.current?.(new Error(stream.error));
    }, [stream.error]);
    const missing = useMissingSyncedResource(src, {
      resolveLibraryReference,
      onDownloaded: () => setReloadNonce(n => n + 1),
    });
    const { inspect } = missing;
    const videoTitle = typeof rest?.title === "string" ? (rest.title as string) : undefined;
    // 标题只写进缓存条目，变化时不重新解析
    const videoTitleRef = useRef(videoTitle);
    videoTitleRef.current = videoTitle;

    const innerRef = useRef<HTMLVideoElement>(null);
    const currentTime = useRef(0);
    const playStatus = useRef(false);
    const currentMethod = useRef("default");

    const setVideoRef = useCallback(
      (element: HTMLVideoElement | null) => {
        innerRef.current = element;
        if (typeof ref === "function") {
          ref(element);
        } else if (ref) {
          ref.current = element;
        }
      },
      [ref]
    );

    const getVideoElement = useMemoizedFn(() => {
      if (ref && typeof ref !== "function" && ref.current) {
        return ref.current;
      }
      return innerRef.current;
    });

    useEffect(() => {
      const version = ++sourceVersion.current;
      void (async () => {
        try {
          const resolved = await resolveMediaSource(src, {
            kind: "video",
            resolveCollaborationResource: resolveResource,
            autoCacheRemote: autoCacheRemoteVideo,
            title: videoTitleRef.current,
          });
          if (version !== sourceVersion.current) {
            if (resolved?.method === "blob") URL.revokeObjectURL(resolved.url);
            return;
          }
          if (resolved?.method === "blob") ownedUrl.current = resolved.url;
          if (!resolved) {
            setPreviewUrl("");
            currentMethod.current = "default";
            return;
          }
          currentMethod.current =
            resolved.method === "localhost"
              ? "localhost"
              : resolved.method === "blob"
                ? "read-file"
                : "default";

          const videoElement = getVideoElement();
          if (videoElement && currentMethod.current !== "default") {
            currentTime.current = videoElement.currentTime;
            playStatus.current = !videoElement.paused;
          }
          setDiagnosticSource(resolved.localPath);
          setPreviewUrl(resolved.url);
        } catch (error) {
          if (version !== sourceVersion.current) return;
          console.error("[video] 视频取源失败", error);
          setPreviewUrl("");
          const found = await inspect();
          if (!found && version === sourceVersion.current) loadError.current?.(error);
        }
      })();
      return cancelSource;
    }, [
      src,
      autoCacheRemoteVideo,
      resolveResource,
      getVideoElement,
      cancelSource,
      reloadNonce,
      inspect,
    ]);

    useEffect(() => {
      const videoElement = getVideoElement();
      if (videoElement && playbackUrl) {
        videoElement.currentTime = currentTime.current;
        if (playStatus.current) {
          void videoElement.play().catch(error => console.warn("[video] 无法恢复播放", error));
        }
      }
    }, [playbackUrl, getVideoElement]);

    const handleOnError = useMemoizedFn(
      async (e: React.SyntheticEvent<HTMLVideoElement, Event>) => {
        const version = sourceVersion.current;
        const errorCode = String(e.currentTarget.error?.code ?? "");
        const errorMessage: string =
          {
            "1": "MEDIA_ERR_ABORTED - 用户取消加载",
            "2": "MEDIA_ERR_NETWORK - 网络错误",
            "3": "MEDIA_ERR_DECODE - 解码错误",
            "4": "MEDIA_ERR_SRC_NOT_SUPPORTED - 格式不支持",
          }[errorCode] || "未知错误";

        console.error("视频错误:", errorMessage);

        try {
          if (currentMethod.current !== "default" && isRemoteAttachmentUrl(src)) {
            currentMethod.current = "default";
            setPreviewUrl(src);
            return;
          }
          if (currentMethod.current === "localhost") {
            currentMethod.current = "default";
            const source =
              resolveResource && isManagedResource(src) ? await resolveResource(src) : src;
            if (version !== sourceVersion.current) return;
            const path = await resolveLocalMediaPath(source);
            if (version !== sourceVersion.current) return;
            const preview = await toLocalMediaPreviewUrl(path);
            if (version !== sourceVersion.current) {
              if (preview.method === "blob") URL.revokeObjectURL(preview.url);
              return;
            }
            if (preview.method === "blob") ownedUrl.current = preview.url;
            if (preview.url !== previewUrl) {
              setPreviewUrl(preview.url);
              return;
            }
          }
          const found = await inspect();
          if (!found && version === sourceVersion.current) onError?.(e);
        } catch (error) {
          if (version !== sourceVersion.current) return;
          console.error("[video] 视频备用取源失败", error);
          const found = await inspect();
          if (!found && version === sourceVersion.current) loadError.current?.(error);
        }
      }
    );

    if (missing.info) {
      return (
        <MissingSyncedResourceCard
          info={missing.info}
          kind="video"
          displayName={videoTitle}
          downloading={missing.downloading}
          error={missing.error}
          onDownload={() => void missing.download()}
        />
      );
    }

    if (!playbackUrl) {
      return null;
    }

    return (
      <VideoPlayer
        ref={setVideoRef}
        onError={handleOnError}
        src={playbackUrl}
        diagnosticSource={diagnosticSource}
        crossOrigin="anonymous"
        persistKey={src}
        {...rest}
      >
        {children}
      </VideoPlayer>
    );
  })
);

export default LocalVideo;
