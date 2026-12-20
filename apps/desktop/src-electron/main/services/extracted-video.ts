import type { VideoPlaybackSource, VideoDashTrack } from "@tau/plugins";
import { fetchMediaStream } from "./online-video-stream-request";

export interface ExtractedFormat {
  format_id: string;
  url?: string;
  protocol?: string;
  acodec?: string;
  vcodec?: string;
  ext?: string;
  tbr?: number;
  has_drm?: boolean;
  http_headers?: Record<string, string>;
}

function media(format: ExtractedFormat) {
  if (!format.url?.startsWith("https://") || format.has_drm || format.protocol !== "https") return;
  const headers = Object.fromEntries(
    Object.entries(format.http_headers ?? {}).filter(
      ([key, value]) =>
        /^(user-agent|referer|origin|accept)$/i.test(key) && typeof value === "string"
    )
  );
  return { url: format.url, headers };
}

/** 提取服务有时只返回轨道 URL，从文件头读取一层 MP4 索引。 */
async function indexedTrack(
  format: ExtractedFormat,
  codecs: string,
  signal: AbortSignal,
  proxy?: string
): Promise<VideoDashTrack | undefined> {
  const stream = media(format);
  if (!stream || !["mp4", "m4a"].includes(format.ext ?? "")) return;
  const response = await fetchMediaStream(stream, { range: "bytes=0-262143", signal, proxy });
  if (response.status !== 206 || !response.body) {
    await response.body?.cancel();
    return;
  }
  const reader = response.body.getReader();
  const bytes = Buffer.alloc(262144);
  let size = 0,
    offset = 0;
  try {
    while (size < bytes.length) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += Buffer.from(chunk.value).copy(bytes, size);
      while (offset + 8 <= size) {
        const length = bytes.readUInt32BE(offset);
        if (length < 8 || length > bytes.length - offset) return;
        if (offset + length > size) break;
        if (offset > 0 && bytes.toString("ascii", offset + 4, offset + 8) === "sidx") {
          return {
            ...stream,
            codecs,
            bandwidth: Math.max(1, Math.round((format.tbr ?? 128) * 1000)),
            initialization: `0-${offset - 1}`,
            indexRange: `${offset}-${offset + length - 1}`,
          };
        }
        offset += length;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

export async function extractedPlayback(
  source: Extract<VideoPlaybackSource, { kind: "extract" }>,
  info: { formats?: ExtractedFormat[]; duration?: number },
  codecs: readonly string[],
  signal: AbortSignal,
  audioOnly = false
): Promise<VideoPlaybackSource | undefined> {
  const formats = info.formats?.filter(f => media(f)) ?? [];
  const video = source.videoFormat
    ? formats.find(f => f.format_id === source.videoFormat)
    : formats
        .filter(f => f.vcodec && f.vcodec !== "none" && f.acodec && f.acodec !== "none")
        .at(-1);
  const audio = source.audioFormat
    ? formats.find(f => f.format_id === source.audioFormat)
    : formats.filter(f => f.acodec?.startsWith("mp4a") && f.vcodec === "none").at(-1);
  const audioStream = audio && media(audio);
  if (audioOnly && audioStream) return { kind: "stream", stream: audioStream };
  if (!video || !video.vcodec || video.vcodec === "none") return;
  const videoStream = media(video);
  if (videoStream && video.acodec && video.acodec !== "none")
    return { kind: "stream", stream: videoStream, canDownload: source.canDownload };
  if (!audio?.acodec || !info.duration || !codecs.includes(video.vcodec.split(".")[0])) return;
  const [picture, sound] = await Promise.all([
    indexedTrack(video, video.vcodec, signal, source.proxy),
    indexedTrack(audio, audio.acodec, signal, source.proxy),
  ]);
  if (picture && sound)
    return {
      kind: "dash",
      duration: info.duration,
      video: picture,
      audio: sound,
      canDownload: source.canDownload,
    };
}
