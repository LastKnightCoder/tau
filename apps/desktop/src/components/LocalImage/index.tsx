import { IResourceService, type ResourceService } from "@tau/shared/host-services";
import React, { forwardRef, useEffect, useRef, useState } from "react";
import { RESOURCE_REFERENCE_PREFIX } from "@tau/db-schema/replication";
import { useMemoizedFn } from "ahooks";
import { remoteResourceToLocal } from "@/utils";
import { isRemoteAttachmentUrl } from "@tau/shared/file-attachment";
import { isOriginalUnavailable, readLegacyImagePreview } from "@/utils/localMediaPath";
import { logThrottled } from "@/utils/throttled-log";
import useSettingStore from "@/stores/useSettingStore";
import { useOptionalService } from "@tau/editor";
import {
  imagePreviewCache as previewCache,
  imagePreviewCacheKey,
  resolveMediaSource,
} from "@/utils/mediaSource";
import {
  MissingSyncedResourceCard,
  useMissingSyncedResource,
} from "@/components/MissingSyncedResourceCard";

interface ILocalImageProps {
  url: string;
  resolveLibraryReference?: ResourceService["resolveLibraryReference"];
  resolveResource?: (url: string) => Promise<string>;
  alt?: string;
  className?: string;
  style?: React.CSSProperties;
  onClick?: () => void;
  /** 回退地址也加载失败时回调（调用方据此换兜底展示，避免裂图） */
  onLoadError?: () => void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- 任意属性透传给 <img>；索引签名不能改成 unknown（forwardRef 的 Omit<P,"ref"> 会吞掉具名属性）
  [key: string]: any;
}

const LocalImage = forwardRef<HTMLImageElement, ILocalImageProps>((props, ref) => {
  const {
    url,
    alt,
    className,
    style,
    onClick,
    onLoadError,
    resolveResource,
    resolveLibraryReference,
    ...restProps
  } = props;
  // 本组件既在编辑器内当图片插槽，也被大量宿主界面直接使用。
  // 编辑器内要尊重注册表的覆盖（共享模式下资源经 binding 解析），编辑器外回落默认实现。
  const resourceService = useOptionalService(IResourceService);
  const remoteResourceToLocalService =
    resolveResource ?? resourceService?.remoteResourceToLocal ?? remoteResourceToLocal;
  const autoCacheRemoteImage = useSettingStore(state => state.setting.misc.image.autoCacheRemote);
  const cacheKey = imagePreviewCacheKey(url, autoCacheRemoteImage);

  const [previewUrl, setPreviewUrl] = useState<string | undefined>(() =>
    previewCache.get(cacheKey)
  );
  const [isConverting, setIsConverting] = useState(() => !previewCache.has(cacheKey));
  const [attempt, setAttempt] = useState(0);
  const [waiting, setWaiting] = useState(false);
  useEffect(() => {
    if (!waiting || !url.startsWith(RESOURCE_REFERENCE_PREFIX)) return;
    const timer = setTimeout(() => setAttempt(value => value + 1), 1000);
    return () => clearTimeout(timer);
  }, [waiting, url, attempt]);
  const [reloadNonce, setReloadNonce] = useState(0);
  const recovery = useRef<AbortController | null>(null);

  const missing = useMissingSyncedResource(url, {
    resolveLibraryReference: resolveLibraryReference ?? resourceService?.resolveLibraryReference,
    onDownloaded: () => {
      previewCache.delete(cacheKey);
      setReloadNonce(n => n + 1);
    },
  });
  const { inspect } = missing;

  const reportMissing = useMemoizedFn(() => {
    const current = recovery.current;
    if (missing.canInspect) {
      void inspect().then(found => {
        if (!found && !current?.signal.aborted) onLoadError?.();
      });
      return;
    }
    onLoadError?.();
  });
  useEffect(() => {
    let active = true;
    const prepare = async () => {
      const cached = previewCache.get(cacheKey);
      if (cached) {
        setPreviewUrl(cached);
        setIsConverting(false);
        return;
      }
      setIsConverting(true);
      setWaiting(false);
      try {
        const resolved = await resolveMediaSource(url, {
          kind: "image",
          autoCacheRemote: autoCacheRemoteImage,
          title: alt,
          resolveCollaborationResource: remoteResourceToLocalService,
        });
        if (!active) return;
        if (!resolved) {
          setPreviewUrl(undefined);
          return;
        }
        if (!resolved.failed) previewCache.set(cacheKey, resolved.url);
        setPreviewUrl(resolved.url);
      } catch (e) {
        if (!active) return;
        if (url.startsWith(RESOURCE_REFERENCE_PREFIX)) {
          setPreviewUrl(undefined);
          const placeholder = !isOriginalUnavailable(e) && (await inspect());
          if (active) setWaiting(!isOriginalUnavailable(e) && !placeholder);
        } else {
          console.error(e);
          setPreviewUrl(undefined);
          reportMissing();
        }
      } finally {
        if (active) setIsConverting(false);
      }
    };
    void prepare();
    return () => {
      active = false;
      recovery.current?.abort();
      recovery.current = null;
    };
  }, [
    cacheKey,
    url,
    autoCacheRemoteImage,
    alt,
    remoteResourceToLocalService,
    attempt,
    reloadNonce,
    reportMissing,
    inspect,
  ]);

  const onError = useMemoizedFn(async () => {
    // 缓存的地址失效了（本地缓存文件被清等）就作废，下次挂载重新解析
    previewCache.delete(cacheKey);
    // 只有公网图片可以在缓存失效后直接重试原网址。
    if (previewUrl !== url && isRemoteAttachmentUrl(url)) {
      setPreviewUrl(url);
      return;
    }
    if (previewUrl?.startsWith("http:") && url.trim().startsWith("~")) {
      if (recovery.current) return;
      const controller = new AbortController();
      recovery.current = controller;
      const { signal } = controller;
      try {
        const blob = await readLegacyImagePreview(url, previewUrl, signal);
        if (signal.aborted) return;
        if (blob?.size) {
          const local = URL.createObjectURL(blob);
          signal.addEventListener("abort", () => URL.revokeObjectURL(local), { once: true });
          logThrottled("image:local-read", "warn", "[image] 本机预览失败，已读取旧图片原件");
          setPreviewUrl(local);
          return;
        }
        if (blob !== undefined)
          logThrottled("image:unavailable", "warn", "[image] 本机预览失败，旧图片不可读或为空");
      } catch {
        if (signal.aborted) return;
        logThrottled("image:read-error", "warn", "[image] 旧图片读取失败");
      }
    } else if (recovery.current && previewUrl?.startsWith("blob:")) {
      logThrottled("image:decode", "warn", "[image] 旧图片原件解码失败");
    }
    reportMissing();
  });

  if (missing.info) {
    return (
      <MissingSyncedResourceCard
        info={missing.info}
        kind="image"
        displayName={alt}
        downloading={missing.downloading}
        error={missing.error}
        onDownload={() => void missing.download()}
      />
    );
  }

  if (isConverting || !previewUrl) return null;

  return (
    <img
      ref={ref}
      src={previewUrl}
      alt={alt}
      className={className}
      style={style}
      onClick={onClick}
      onError={onError}
      loading="lazy"
      {...restProps}
    />
  );
});

export default LocalImage;
