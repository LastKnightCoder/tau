import type { VideoPlaybackSource, VideoStream } from "@tau/plugins";
import { VideoCacheFailure } from "../../../shared/video-cache-failure";
import { createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  fetchMediaStream,
  PROACTIVE_REFRESH_MARGIN_MS,
  VideoStreamRequestError,
} from "./online-video-stream-request";

export async function download(
  stream: VideoStream,
  file: string,
  signal: AbortSignal,
  onBytes: (done: number, total: number) => void,
  options?: { proxy?: string; onStatus?: (status: number) => void }
) {
  const response = await fetchMediaStream(stream, { signal, proxy: options?.proxy });
  options?.onStatus?.(response.status);
  if (
    response.status !== 200 ||
    !response.body ||
    /mpegurl|^(?:text\/html|application\/(?:json|xhtml\+xml))/i.test(
      response.headers.get("content-type") ?? ""
    )
  ) {
    await response.body?.cancel().catch(() => undefined);
    throw new VideoCacheFailure("http", { status: response.status });
  }
  const total = Number(response.headers.get("content-length")) || 0;
  let done = 0;
  const source = Readable.fromWeb(response.body as import("node:stream/web").ReadableStream);
  source.on("data", (chunk: Buffer) => {
    done += chunk.length;
    onBytes(done, total);
  });
  await pipeline(source, createWriteStream(file, { mode: 0o600 }), { signal });
  if (!done || (total && done !== total))
    throw new VideoCacheFailure("http", { status: response.status });
}

export type AudioTrack = Extract<VideoPlaybackSource, { kind: "stream" }> & {
  upstreamProxy?: string;
};

export function isAudioTrack(source: VideoPlaybackSource): source is AudioTrack {
  return (
    source.kind === "stream" &&
    /^audio\//i.test(source.mimeType ?? "") &&
    !/mpegurl/i.test(source.mimeType ?? "")
  );
}

export function downloadFailureReason(error: unknown) {
  if (error instanceof VideoStreamRequestError) return error.diagnostic;
  if (error instanceof VideoCacheFailure)
    return error.params.status === 200 ? "invalid-data" : "http";
  if (error instanceof Error && "code" in error) {
    if (error.code === "ENOSPC") return "disk-full";
    if (error.code === "EACCES" || error.code === "EROFS" || error.code === "EPERM") return "disk";
  }
  return "unknown";
}

export async function downloadAudioTrack(
  initial: AudioTrack,
  file: string,
  options: {
    signal: AbortSignal;
    onBytes: (done: number, total: number) => void;
    onStatus: (status: number) => void;
    resolve: (failed: readonly string[], refresh?: string) => Promise<VideoPlaybackSource>;
  }
) {
  const { signal, onBytes, onStatus, resolve } = options;
  const failed: string[] = [];
  let track = initial;
  const refresh = async () => {
    try {
      const next = await resolve([...failed], track.candidate);
      if (isAudioTrack(next) && next.candidate === track.candidate) return next;
    } catch {
      signal.throwIfAborted();
    }
  };

  // 和播放一致，限制插件可连续提供的新候选数，每条线路最多续签一次。
  let refreshed = false;
  for (;;) {
    signal.throwIfAborted();
    if (
      !refreshed &&
      track.expiresAt !== undefined &&
      Date.now() >= track.expiresAt - PROACTIVE_REFRESH_MARGIN_MS
    ) {
      refreshed = true;
      track = (await refresh()) ?? track;
    }
    try {
      await download(track.stream, file, signal, onBytes, { proxy: track.upstreamProxy, onStatus });
      return;
    } catch (error) {
      signal.throwIfAborted();
      const status = error instanceof VideoCacheFailure ? error.params.status : undefined;
      if (!refreshed && (status === 401 || status === 403)) {
        const renewed = await refresh();
        if (renewed) {
          track = renewed;
          refreshed = true;
          continue;
        }
      }
      const reason = downloadFailureReason(error);
      if (!track.candidate || failed.length >= 8 || reason === "disk" || reason === "disk-full")
        throw error;
      failed.push(track.candidate);
      const next = await resolve([...failed]).catch(() => {
        signal.throwIfAborted();
        throw error;
      });
      if (!isAudioTrack(next) || !next.candidate || failed.includes(next.candidate)) throw error;
      track = next;
      refreshed = false;
    }
  }
}
