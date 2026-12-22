import { VideoDownloads } from "@tau/shared/src/components/MediaPlayer/videoDownloads";
import { createDashUrl, dashManifest, dashRefresh, revokeDashUrl } from "@tau/shared/video-stream";
import type { VideoPlaybackSource } from "@tau/plugins";
import { openMediaStream, prepareMediaCache, type MediaCacheIdentity } from "./mediaNotes";
import { closeBeforeLibraryReplacement } from "./database-runtime";
import { assertContentWriteContext, type ContentWriteContext } from "./content-write-context";

export const mobileVideoDownloads = new VideoDownloads();

/** 原生缓存只接受 MP4，签名直链没有后缀时交由原生层检查文件头。 */
export function supportsVideoCache(url: string, mimeType?: string) {
  if (mimeType?.startsWith("video/") && !/^video\/mp4(?:;|$)/i.test(mimeType)) return false;
  return !/\.(?:webm|mkv|og[vga]|avi|flv|m3u8|ts|wmv)(?:$|[?#])/i.test(url);
}

export async function saveVideo(
  identity: MediaCacheIdentity,
  context: ContentWriteContext,
  resolve: (signal: AbortSignal) => Promise<VideoPlaybackSource>,
  signal: AbortSignal,
  progress: (percent: number) => void
) {
  assertContentWriteContext(context);
  const source = await resolve(signal);
  signal.throwIfAborted();
  assertContentWriteContext(context);
  if (
    source.canDownload === false ||
    source.kind === "hls" ||
    source.kind === "extract" ||
    (source.kind === "file" && !supportsVideoCache(source.stream.url)) ||
    (source.kind === "stream" && !supportsVideoCache(source.stream.url, source.mimeType)) ||
    ((source.kind === "stream" || source.kind === "dash") && !source.canDownload)
  )
    throw new Error("MEDIA_DOWNLOAD_UNAVAILABLE");
  const payload =
    source.kind === "split" || source.kind === "dash"
      ? { ...identity, kind: "split" as const, video: source.video, audio: source.audio }
      : { ...identity, kind: "file" as const, stream: source.stream };
  const release = closeBeforeLibraryReplacement(context.database, async () => {
    mobileVideoDownloads.stop(false);
  });
  try {
    await prepareMediaCache(payload, context, signal, p => progress(p.percent));
  } finally {
    release();
  }
}

export async function openMobileDash(
  source: Extract<VideoPlaybackSource, { kind: "dash" }>,
  context: ContentWriteContext,
  signal: AbortSignal,
  resolve: (signal: AbortSignal) => Promise<VideoPlaybackSource>
) {
  const refresh = dashRefresh(source, async signal => {
    const next = await resolve(signal);
    if (next.kind !== "dash" || next.candidate !== source.candidate)
      throw new Error("MEDIA_STREAM_KIND_CHANGED");
    return next;
  });
  const tracks = new AbortController();
  const scoped = AbortSignal.any([signal, tracks.signal]);
  const open = (kind: "video" | "audio") => {
    const stream = (item: typeof source) => ({
      ...item[kind],
      kind: "stream" as const,
      mimeType: kind + "/mp4",
      expiresAt: item.expiresAt,
    });
    return openMediaStream(stream(source), context, scoped, async next =>
      stream(await refresh(kind, next))
    );
  };
  try {
    const [video, audio] = await Promise.all([open("video"), open("audio")]);
    scoped.throwIfAborted();
    const src = createDashUrl(dashManifest(source, video.url, audio.url));
    signal.addEventListener("abort", () => revokeDashUrl(src), { once: true });
    return { src, sessionId: video.sessionId, audioSessionId: audio.sessionId };
  } catch (error) {
    tracks.abort();
    throw error;
  }
}
