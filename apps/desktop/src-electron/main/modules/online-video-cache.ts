import { validateAudioExtractSource } from "../../../shared/audio-extract";
import { VideoHostFailure } from "../../../shared/video-host-failure";
import { VideoCacheFailure, type VideoCacheResponse } from "../../../shared/video-cache-failure";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ipcMain, type WebContents } from "electron";
import ffmpeg from "fluent-ffmpeg";
import log from "electron-log";
import { dashManifest, dashRefresh } from "@tau/shared/video-stream";
import { extractedPlayback } from "../services/extracted-video";
import type { VideoPlaybackOptions, VideoPlaybackSource, VideoRef } from "@tau/plugins";
import { libraryExecution } from "../services/library-storage/host";
import { libraryRequestHandler } from "../services/library-storage/request";
import { resourceContextForLocation } from "../services/library-storage/resource-context";
import { resolveLibraryResourcePath } from "@tau/shared/resource-path";
import { containsPath, writeJsonAtomically } from "../services/library-storage/files";
import { isMissingFile } from "../services/library-storage/error";
import FfmpegService from "../utils/FfmpegService";
import MediaUtil from "../utils/MediaUtil";
import YtDlpService, { createYtDlpDownloadFailure } from "../utils/YtDlpService";
import { pluginVideoRelay } from "../services/plugin-video";
import {
  isHttpVideoUrl,
  onlineVideoStreamService,
  type StreamRefreshFn,
  type OpenVideoStreamOptions,
} from "../services/online-video-stream";
import {
  download,
  downloadAudioTrack,
  downloadFailureReason,
  isAudioTrack,
  type AudioTrack,
} from "../services/online-video-download";
import { isHlsVideoUrl } from "../services/online-video-hls";
import type {
  OnlineVideoCacheProgress,
  OnlineVideoCacheResult,
  OnlineVideoMediaResult,
  OnlineVideoPlaybackResult,
  RemoteVideoStreamResult,
} from "../../../shared/video-renderer";

const CACHE_DIR = "online-video-cache";
const INDEX_FILE = "online-video-cache.json";
const PROGRESS_INTERVAL = 150;

export interface OnlineVideoTarget {
  providerId: string;
  ref: VideoRef;
  title?: string;
  playback?: VideoPlaybackOptions;
  automatic?: boolean;
}

interface CacheEntry {
  providerId: string;
  ref?: VideoRef;
  title: string;
  localPath: string;
  fileSize: number;
  createdAt: string;
  lastAccessed: string;
}

type CacheIndex = Record<string, CacheEntry>;
type Progress = Omit<OnlineVideoCacheProgress, "requestId">;

const appDir = () => libraryExecution.paths().location.root;
const cacheDir = () => path.join(appDir(), CACHE_DIR);
const registerLibraryHandler: typeof ipcMain.handle = (channel, handler) =>
  ipcMain.handle(channel, libraryRequestHandler(handler));

const indexChains = new Map<string, Promise<unknown>>();
/** 索引读改写串行执行，避免并发缓存互相覆盖。 */
function withIndex<T>(update: (index: CacheIndex) => T | Promise<T>): Promise<T> {
  const root = appDir();
  const indexPath = path.join(root, INDEX_FILE);
  const run = (indexChains.get(root) ?? Promise.resolve()).then(async () => {
    if (appDir() !== root) throw new Error("视频缓存所属库位置已经改变");
    let index: CacheIndex = {};
    try {
      const raw: unknown = JSON.parse(await fs.readFile(indexPath, "utf-8"));
      if (!raw || typeof raw !== "object" || Array.isArray(raw))
        throw new Error("视频缓存索引损坏，已保留原文件");
      index = raw as CacheIndex;
    } catch (error) {
      if (!isMissingFile(error)) throw error;
    }
    const before = JSON.stringify(index);
    const result = await update(index);
    if (JSON.stringify(index) !== before) {
      if (appDir() !== root) throw new Error("视频缓存所属库位置已经改变");
      await writeJsonAtomically(indexPath, index);
    }
    return result;
  });
  const settled = run.catch(() => undefined);
  indexChains.set(root, settled);
  void settled.finally(() => {
    if (indexChains.get(root) === settled) indexChains.delete(root);
  });
  return run;
}

async function availableCacheFile(filename: string): Promise<string> {
  const base = cacheDir();
  filename = path.resolve(
    resolveLibraryResourcePath(
      filename,
      resourceContextForLocation(libraryExecution.paths().location)
    )
  );
  if (!containsPath(base, filename)) throw new Error("视频缓存文件不属于当前资料库");
  const [actual, directory] = await Promise.all([fs.realpath(filename), fs.realpath(base)]);
  if (!containsPath(directory, actual) || !(await fs.stat(actual)).isFile())
    throw new Error("视频缓存文件越出当前资料库或不是普通文件");
  return actual;
}

async function removeCacheFile(filename: string): Promise<void> {
  try {
    await fs.rm(await availableCacheFile(filename), { force: true });
  } catch (error) {
    if (!isMissingFile(error)) throw error;
  }
}

export async function onlineVideoCacheId(target: OnlineVideoTarget, signal?: AbortSignal) {
  const key = await pluginVideoRelay.call(
    { kind: "cacheKey", pluginId: target.providerId, ref: target.ref },
    signal
  );
  if (typeof key !== "string" || !key) throw new VideoCacheFailure("identity");
  return createHash("sha256").update(`${target.providerId}\0${key}`).digest("hex");
}

async function readCached(id: string): Promise<OnlineVideoCacheResult | null> {
  return withIndex(async index => {
    const entry = index[id];
    if (!entry) return null;
    try {
      const filename = await availableCacheFile(entry.localPath);
      const stat = await fs.stat(filename);
      entry.localPath = filename;
      entry.lastAccessed = new Date().toISOString();
      return { id, localPath: filename, fileSize: stat.size, cached: true };
    } catch (error) {
      if (!isMissingFile(error)) throw error;
      delete index[id];
      return null;
    }
  });
}

export async function getOnlineVideoCacheStatus(target: OnlineVideoTarget, signal?: AbortSignal) {
  return readCached(await onlineVideoCacheId(target, signal));
}

function throttle(report: (progress: Progress) => void) {
  let last = 0;
  return (progress: Progress, force = false) => {
    const now = Date.now();
    if (!force && now - last < PROGRESS_INTERVAL) return;
    last = now;
    report(progress);
  };
}

async function merge(
  video: string,
  audio: string,
  output: string,
  signal: AbortSignal,
  onPercent: (percent: number) => void
) {
  await FfmpegService.ensureFluentFfmpegPath();
  await new Promise<void>((resolve, reject) => {
    const command = ffmpeg(video)
      .input(audio)
      .outputOptions(["-c:v copy", "-c:a copy", "-shortest"])
      .on("progress", progress => onPercent(progress.percent || 0))
      .on("end", () => resolve())
      .on("error", error =>
        reject(
          signal.aborted
            ? new DOMException("视频下载已取消", "AbortError")
            : new Error(`合并音视频失败：${error.message}`)
        )
      );
    signal.addEventListener("abort", () => command.kill("SIGKILL"), { once: true });
    command.save(output);
  });
}

async function fetchSource(
  source: VideoPlaybackSource,
  id: string,
  signal: AbortSignal,
  report: ReturnType<typeof throttle>
): Promise<string> {
  const dir = cacheDir();
  await fs.mkdir(dir, { recursive: true });
  const output = path.join(dir, `${id}.mp4`);
  const temporary = [`${id}.video.tmp`, `${id}.audio.tmp`, `${id}.tmp.mp4`].map(name =>
    path.join(dir, name)
  );
  try {
    if (source.kind === "file" || source.kind === "stream") {
      await download(source.stream, temporary[2], signal, (downloaded, total) =>
        report({
          stage: "downloading",
          code: "video.downloading",
          downloaded,
          total,
          percent: total ? (downloaded / total) * 100 : undefined,
        })
      );
      await fs.rename(temporary[2], output);
    } else if (source.kind === "hls") {
      throw new VideoHostFailure("playback");
    } else if (source.kind === "split" || source.kind === "dash") {
      const progress: Progress = {
        stage: "downloading",
        message: "正在下载视频与音频…",
        code: "video.tracks.downloading",
      };
      const tracks = new AbortController();
      const scoped = AbortSignal.any([signal, tracks.signal]);
      const pending = (["video", "audio"] as const).map((track, position) =>
        download(source[track], temporary[position], scoped, (downloaded, total) => {
          progress[`${track}Downloaded`] = downloaded;
          progress[`${track}Total`] = total;
          report({ ...progress });
        })
      );
      try {
        await Promise.all(pending);
      } catch (error) {
        tracks.abort();
        await Promise.allSettled(pending);
        throw error;
      }
      report(
        { stage: "merging", percent: 0, message: "正在合并音视频…", code: "video.merge" },
        true
      );
      await merge(temporary[0], temporary[1], temporary[2], signal, percent =>
        report({ stage: "merging", percent, message: "正在合并音视频…", code: "video.merge" })
      );
      await fs.rename(temporary[2], output);
    } else {
      const result = await YtDlpService.downloadVideo({
        url: source.url,
        videoFormatId: source.videoFormat ?? "",
        audioFormatId: source.audioFormat ?? "",
        outputDir: dir,
        basename: id,
        targetExt: "mp4",
        proxy: source.proxy,
        signal,
        onProgress: progress =>
          report(
            progress.stage === "merging"
              ? {
                  stage: "merging",
                  percent: progress.percent,
                  message: progress.message,
                  code: progress.code,
                  params: progress.params,
                }
              : {
                  stage: "downloading",
                  code: progress.code,
                  params: progress.params,
                  message: progress.message,
                  percent: progress.percent,
                  ...(progress.type
                    ? {
                        [`${progress.type}Downloaded`]: progress.downloadedBytes,
                        [`${progress.type}Total`]: progress.totalBytes,
                      }
                    : { downloaded: progress.downloadedBytes, total: progress.totalBytes }),
                }
          ),
      }).catch(error => {
        if (signal.aborted) throw error;
        const raw = error instanceof Error ? error.message : String(error);
        log.error("[OnlineVideoCache] yt-dlp 下载失败");
        throw createYtDlpDownloadFailure(raw, error);
      });
      if (result.outputPath !== output) await fs.rename(result.outputPath, output);
    }
    return output;
  } catch (error) {
    await fs.rm(output, { force: true }).catch(() => undefined);
    throw error;
  } finally {
    await Promise.all(temporary.map(file => fs.rm(file, { force: true }).catch(() => undefined)));
  }
}

interface Flight {
  promise: Promise<OnlineVideoCacheResult>;
  listeners: Set<(progress: Progress) => void>;
  controller: AbortController;
  waiters: number;
}
const flights = new Map<string, Flight>();

async function resolvePlayback(
  target: OnlineVideoTarget,
  signal?: AbortSignal,
  {
    refresh,
    audioOnly = false,
    failed,
  }: { refresh?: string; audioOnly?: boolean; failed?: readonly string[] } = {}
): Promise<
  VideoPlaybackSource & {
    manualOnly?: boolean;
    upstreamProxy?: string;
    originalKind?: VideoPlaybackSource["kind"];
  }
> {
  const options: VideoPlaybackOptions = {
    dashCodecs: target.playback?.dashCodecs ?? [],
    failed: failed ?? target.playback?.failed,
    refresh,
    purpose: audioOnly ? "audio" : "play",
  };
  const source = await pluginVideoRelay.call(
    { kind: "playback", pluginId: target.providerId, ref: target.ref, options },
    signal
  );
  signal?.throwIfAborted();
  if (source.kind === "file")
    return {
      ...source,
      kind: "stream",
      canDownload: source.canDownload ?? true,
      originalKind: source.kind,
      manualOnly: source.canDownload === undefined,
    };
  if (source.kind === "extract") {
    try {
      const proxy = source.proxy ? validateAudioExtractSource(source).proxy : undefined;
      const info = await YtDlpService.fetchRawInfo(source.url, proxy, signal);
      const resolved = await extractedPlayback(
        { ...source, proxy },
        info,
        options.dashCodecs,
        signal ?? new AbortController().signal,
        audioOnly
      );
      if (resolved) return { ...resolved, upstreamProxy: proxy, originalKind: source.kind };
    } catch {
      signal?.throwIfAborted();
    }
  }
  if (audioOnly && (source.kind === "dash" || source.kind === "split"))
    return {
      kind: "stream",
      originalKind: source.kind,
      candidate: source.candidate,
      expiresAt: source.kind === "dash" ? source.expiresAt : undefined,
      stream: source.audio,
      mimeType: "audio/mp4",
    };
  return source;
}

function createStreamRefresh(
  target: OnlineVideoTarget,
  source: Extract<VideoPlaybackSource, { kind: "stream" | "hls" }>,
  audioOnly = false
): StreamRefreshFn {
  return async signal => {
    const next = await resolvePlayback(target, signal, { refresh: source.candidate, audioOnly });
    if (next.kind !== source.kind || next.candidate !== source.candidate) return null;
    return {
      stream: next.stream,
      mimeType: next.kind === "stream" ? next.mimeType : undefined,
      expiresAt: next.expiresAt,
    };
  };
}
const temporaryMedia = new Map<string, { localPath: string; ownerId?: number }>();
const temporaryOwners = new WeakSet<WebContents>();

export async function releaseOnlineVideoMedia(
  temporaryId: string,
  ownerId?: number
): Promise<void> {
  const entry = temporaryMedia.get(temporaryId);
  if (!entry || (ownerId !== undefined && entry.ownerId !== ownerId)) return;
  try {
    await fs.rm(entry.localPath, { force: true });
    temporaryMedia.delete(temporaryId);
  } catch {
    log.warn("[online-video-stream] 临时音频清理失败");
  }
}

function rememberTemporaryMedia(localPath: string, owner?: WebContents): OnlineVideoMediaResult {
  const temporaryId = randomUUID();
  temporaryMedia.set(temporaryId, { localPath, ownerId: owner?.id });
  if (owner && !temporaryOwners.has(owner)) {
    temporaryOwners.add(owner);
    const ownerId = owner.id;
    const release = () => {
      for (const [id, entry] of temporaryMedia)
        if (entry.ownerId === ownerId) void releaseOnlineVideoMedia(id, ownerId);
    };
    owner.once("destroyed", release);
    owner.on("did-navigate", release);
    owner.on("render-process-gone", release);
  }
  return { localPath, mediaKind: "audio", temporary: true, temporaryId };
}

function audioFailureReason(stderr: string) {
  if (/does not contain any stream|matches no streams/i.test(stderr)) return "no-audio";
  if (/HTTP error|Server returned [45]\d\d/i.test(stderr)) return "http";
  if (/timed out/i.test(stderr)) return "timeout";
  if (/Invalid data found/i.test(stderr)) return "invalid-data";
  if (/Error while decoding|Decoder .*not found/i.test(stderr)) return "decode";
  if (/No space left on device/i.test(stderr)) return "disk-full";
  return "unknown";
}

async function downloadPluginAudio(
  track: { target: OnlineVideoTarget; initial: AudioTrack },
  file: string,
  signal: AbortSignal | undefined,
  onStatus: (status: number) => void,
  report?: ReturnType<typeof throttle>
) {
  const { target, initial } = track;
  const stopped = new AbortController();
  const active = signal ? AbortSignal.any([signal, stopped.signal]) : stopped.signal;
  const unsubscribe = pluginVideoRelay.subscribeProviders(({ providers }) => {
    if (!providers.some(provider => provider.id === target.providerId))
      stopped.abort(new VideoHostFailure("providerStopped"));
  });
  try {
    await downloadAudioTrack(initial, file, {
      signal: active,
      onStatus,
      onBytes: (downloaded, total) =>
        report?.({
          stage: "downloading",
          code: "video.track.downloading",
          params: { track: "audio" },
          downloaded,
          total,
          percent: total ? (downloaded / total) * 100 : undefined,
        }),
      resolve: (failed, refresh) =>
        resolvePlayback(target, active, { audioOnly: true, failed, refresh }),
    });
    active.throwIfAborted();
  } finally {
    unsubscribe();
  }
}

async function extractAudioFromStream(
  source: OpenVideoStreamOptions,
  options: { signal?: AbortSignal; onProgress?: (progress: Progress) => void },
  originalKind?: VideoPlaybackSource["kind"],
  track?: { target: OnlineVideoTarget; initial: AudioTrack }
): Promise<OnlineVideoMediaResult> {
  const { signal } = options;
  const outputPath = path.join(os.tmpdir(), `tau-stream-audio-${randomUUID()}.mp3`);
  const report = options.onProgress ? throttle(options.onProgress) : undefined;
  const statuses = new Set<number>();
  const inputPath = track ? outputPath + ".input" : undefined;
  const onStatus = (status: number) => statuses.add(status);
  let opened: ReturnType<typeof onlineVideoStreamService.openStream> | undefined;
  let reason = "unknown";
  let downloading = !!track;
  try {
    try {
      let input: string;
      if (track && inputPath) {
        await downloadPluginAudio(track, inputPath, signal, onStatus, report);
        downloading = false;
        input = inputPath;
        report?.({ stage: "downloading", code: "transcription.audio.prepare" }, true);
      } else {
        opened = onlineVideoStreamService.openStream({ ...source, onUpstreamStatus: onStatus });
        input = opened.url;
      }
      await MediaUtil.extractAudioForTranscription(
        input,
        outputPath,
        track
          ? undefined
          : percent => report?.({ stage: "downloading", code: "video.downloading", percent }),
        signal,
        {
          localTrack: !!track,
          hls: opened?.mode === "hls",
          onFailureStderr: stderr => {
            reason = audioFailureReason(stderr);
          },
        }
      );
    } finally {
      if (opened) onlineVideoStreamService.close(opened.sessionId);
      if (inputPath)
        await fs
          .rm(inputPath, { force: true })
          .catch(() => log.warn("[online-video-stream] 临时音轨清理失败"));
    }
    signal?.throwIfAborted();
    return rememberTemporaryMedia(outputPath, source.owner ?? undefined);
  } catch (error) {
    await fs.rm(outputPath, { force: true }).catch(() => undefined);
    signal?.throwIfAborted();
    if (error instanceof VideoHostFailure && error.code === "providerStopped") throw error;
    if (downloading) reason = downloadFailureReason(error);
    // 子域名、媒体参数和 FFmpeg 原文都可能包含凭据，只记录可识别的类别。
    const hostname = new URL(source.stream.url).hostname;
    const domain = [
      "bilivideo.com",
      "bilivideo.cn",
      "bilibili.com",
      "quark.cn",
      "googlevideo.com",
    ].find(value => hostname === value || hostname.endsWith("." + value));
    const mime = source.mimeType?.split(";")[0].trim().toLowerCase();
    const exit =
      error instanceof Error && /^ffmpeg exited with code (-?\d{1,10})\b/.exec(error.message);
    log.warn(
      downloading ? "[online-video-stream] 音轨下载失败" : "[online-video-stream] 音频提取失败",
      {
        source: source.providerId ? "plugin" : "remote",
        providerId: source.providerId,
        sourceKind: originalKind ?? source.kind,
        streamKind: source.kind,
        domain: domain ?? "other",
        mimeType:
          mime && /^(audio|video)\/(mp4|mpeg|webm|ogg|aac|flac|wav|mp2t)$/.test(mime)
            ? mime
            : "unknown",
        upstreamStatuses: [...statuses],
        ffmpegExitCode: exit ? Number(exit[1]) : undefined,
        reason,
      }
    );
    throw new VideoHostFailure(downloading ? "audioDownload" : "audioExtraction");
  }
}

async function ensureOnlineVideoFlight(
  directory: string,
  id: string,
  target: OnlineVideoTarget,
  options: { signal?: AbortSignal; onProgress?: (progress: Progress) => void }
): Promise<OnlineVideoCacheResult> {
  const flightKey = directory + "\0" + id;
  let flight = flights.get(flightKey);
  if (flight?.controller.signal.aborted) {
    await flight.promise.catch(() => undefined);
    options.signal?.throwIfAborted();
    flight = flights.get(flightKey);
  }
  if (!flight) {
    const controller = new AbortController();
    const listeners = new Set<(progress: Progress) => void>();
    const report = throttle(progress => listeners.forEach(listener => listener(progress)));
    const promise = (async () => {
      const source = await pluginVideoRelay.call(
        {
          kind: "playback",
          pluginId: target.providerId,
          ref: target.ref,
          options: {
            ...target.playback,
            purpose: "download",
            dashCodecs: target.playback?.dashCodecs ?? [],
          },
        },
        controller.signal
      );
      if (
        source.canDownload === false ||
        (target.automatic && !source.canDownload) ||
        ((source.kind === "stream" || source.kind === "dash") && !source.canDownload)
      )
        throw new VideoHostFailure("playback");
      const localPath = await fetchSource(source, id, controller.signal, report);
      try {
        controller.signal.throwIfAborted();
        if ((await onlineVideoCacheId(target, controller.signal)) !== id)
          throw new VideoHostFailure("playback");
        const { size } = await fs.stat(localPath);
        const now = new Date().toISOString();
        await withIndex(index => {
          controller.signal.throwIfAborted();
          index[id] = {
            providerId: target.providerId,
            ref: target.ref,
            title: target.title ?? "",
            localPath,
            fileSize: size,
            createdAt: now,
            lastAccessed: now,
          };
        });
        report({ stage: "completed", message: "视频已就绪", code: "video.ready" }, true);
        return { id, localPath, fileSize: size, cached: false };
      } catch (error) {
        await fs.rm(localPath, { force: true }).catch(() => undefined);
        throw error;
      }
    })().finally(() => flights.delete(flightKey));
    // 全部等待方都已离开时下载被中止，失败不再有人接收。
    promise.catch(() => undefined);
    flight = { promise, listeners, controller, waiters: 0 };
    flights.set(flightKey, flight);
  }
  const current = flight;
  const listener = options.onProgress;
  if (listener) current.listeners.add(listener);
  current.waiters += 1;
  const signal = options.signal;
  try {
    if (!signal) return await current.promise;
    signal.throwIfAborted();
    return await Promise.race([
      current.promise,
      new Promise<never>((_resolve, reject) =>
        signal.addEventListener(
          "abort",
          () => reject(new DOMException("视频下载已取消", "AbortError")),
          { once: true }
        )
      ),
    ]);
  } finally {
    if (listener) current.listeners.delete(listener);
    current.waiters -= 1;
    // 所有等待方都取消后才中止下载，其他窗口仍在等待时继续。
    if (signal?.aborted && current.waiters === 0) current.controller.abort();
  }
}

/** 确保视频已缓存到本地：命中缓存不调用插件取流，同一视频并发请求共用一次下载。 */
export async function ensureOnlineVideo(
  target: OnlineVideoTarget,
  options: { signal?: AbortSignal; onProgress?: (progress: Progress) => void } = {}
): Promise<OnlineVideoCacheResult> {
  const directory = appDir();
  const id = await onlineVideoCacheId(target, options.signal);
  const cached = await readCached(id);
  if (cached) return cached;
  return ensureOnlineVideoFlight(directory, id, target, options);
}

/** 只查完整缓存。独立的下载任务不阻塞在线播放。 */
export async function openOnlineVideoPlayback(
  owner: WebContents | null,
  target: OnlineVideoTarget,
  options: { signal?: AbortSignal; onProgress?: (progress: Progress) => void } = {}
): Promise<OnlineVideoPlaybackResult> {
  const id = await onlineVideoCacheId(target, options.signal);
  const cached = await readCached(id);
  if (cached) return { mode: "local", ...cached };
  const source = await resolvePlayback(target, options.signal);
  const common = { owner, providerId: target.providerId, proxy: source.upstreamProxy };
  if (source.kind === "dash") {
    const refresh = dashRefresh(source, async signal => {
      const next = await resolvePlayback(target, signal, { refresh: source.candidate });
      if (next.kind !== "dash" || next.candidate !== source.candidate)
        throw new VideoHostFailure("playback");
      return next;
    });
    const open = (kind: "video" | "audio") =>
      onlineVideoStreamService.openStream({
        ...common,
        kind: "stream",
        stream: source[kind],
        mimeType: kind + "/mp4",
        expiresAt: source.expiresAt,
        refresh: async signal => {
          const next = await refresh(kind, signal);
          return { stream: next[kind], mimeType: kind + "/mp4", expiresAt: next.expiresAt };
        },
      });
    const video = open("video");
    let audio: ReturnType<typeof open> | undefined;
    try {
      audio = open("audio");
      return {
        ...video,
        audioSessionId: audio.sessionId,
        manifest: dashManifest(source, video.url, audio.url),
        candidate: source.candidate,
        canDownload: source.canDownload,
      };
    } catch (error) {
      onlineVideoStreamService.close(video.sessionId);
      if (audio) onlineVideoStreamService.close(audio.sessionId);
      throw error;
    }
  }
  if (source.kind !== "stream" && source.kind !== "hls") {
    if (source.canDownload === false) throw new VideoHostFailure("playback");
    return { mode: "download", canDownload: true };
  }
  const opened = onlineVideoStreamService.openStream({
    ...common,
    kind: source.kind,
    stream: source.stream,
    mimeType: source.kind === "stream" ? source.mimeType : undefined,
    expiresAt: source.expiresAt,
    refresh: createStreamRefresh(target, source),
  });
  return {
    ...opened,
    candidate: source.candidate,
    canDownload: source.kind !== "hls" && source.canDownload,
    manualOnly: source.manualOnly,
  };
}

/**
 * 为转录 / 索引准备本地媒体：
 * 命中缓存时读取已有文件，否则只提取临时音频。
 */
export async function ensureOnlineVideoMedia(
  target: OnlineVideoTarget,
  options: {
    signal?: AbortSignal;
    onProgress?: (progress: Progress) => void;
    owner?: WebContents;
  } = {}
): Promise<OnlineVideoMediaResult> {
  const id = await onlineVideoCacheId(target, options.signal);
  const cached = await readCached(id);
  if (cached) return { localPath: cached.localPath, mediaKind: "video" };
  const source = await resolvePlayback(target, options.signal, { audioOnly: true });
  if (source.kind === "stream" || source.kind === "hls") {
    if (!isHttpVideoUrl(source.stream.url)) throw new VideoHostFailure("playback");
    return extractAudioFromStream(
      {
        owner: options.owner ?? null,
        providerId: target.providerId,
        proxy: source.upstreamProxy,
        kind: source.kind,
        stream: source.stream,
        ...(source.kind === "stream" && source.mimeType ? { mimeType: source.mimeType } : {}),
        ...(source.expiresAt !== undefined ? { expiresAt: source.expiresAt } : {}),
        refresh: createStreamRefresh(target, source, true),
      },
      options,
      source.originalKind,
      isAudioTrack(source) ? { target, initial: source } : undefined
    );
  }
  throw new VideoHostFailure("playback");
}

export function openRemoteVideoStream(
  owner: WebContents | null,
  url: string
): RemoteVideoStreamResult {
  if (!isHttpVideoUrl(url)) throw new VideoHostFailure("playback");
  const opened = onlineVideoStreamService.openStream({
    owner,
    kind: isHlsVideoUrl(url) ? "hls" : "stream",
    stream: { url },
  });
  return { mode: opened.mode, url: opened.url, sessionId: opened.sessionId };
}

export async function extractRemoteVideoAudio(
  url: string,
  options: {
    signal?: AbortSignal;
    onProgress?: (progress: Progress) => void;
    owner?: WebContents;
  } = {}
): Promise<OnlineVideoMediaResult> {
  if (!isHttpVideoUrl(url)) throw new VideoHostFailure("playback");
  return extractAudioFromStream(
    {
      owner: options.owner ?? null,
      kind: isHlsVideoUrl(url) ? "hls" : "stream",
      stream: { url },
    },
    options
  );
}

export interface OnlineVideoCacheEntry extends CacheEntry {
  id: string;
}

const listCache = () =>
  withIndex(index =>
    Object.entries(index).map(([id, entry]): OnlineVideoCacheEntry => ({ id, ...entry }))
  );

const deleteCache = (id: string) =>
  withIndex(async index => {
    const entry = index[id];
    if (!entry) return false;
    await removeCacheFile(entry.localPath);
    delete index[id];
    return true;
  });

async function clearCache() {
  await withIndex(async index => {
    for (const [id, entry] of Object.entries(index)) {
      await removeCacheFile(entry.localPath);
      delete index[id];
    }
  });
}

const requests = new Map<string, { owner: number; controller: AbortController }>();
const requestKey = (owner: number, requestId: string) => `${appDir()}\0${owner}\0${requestId}`;

function send(sender: WebContents, progress: OnlineVideoCacheProgress) {
  if (!sender.isDestroyed()) sender.send("online-video-cache:progress", progress);
}

let knownProviders = new Set<string>();
let unsubscribeProviders: (() => void) | null = null;

async function runCancellableRequest<Result>(
  event: { sender: WebContents },
  requestId: string,
  execute: (signal: AbortSignal, onProgress: (progress: Progress) => void) => Promise<Result>
): Promise<VideoCacheResponse<Result>> {
  const key = requestKey(event.sender.id, requestId);
  try {
    if (requests.has(key)) throw new VideoCacheFailure("duplicate");
    const controller = new AbortController();
    requests.set(key, { owner: event.sender.id, controller });
    const release = () => controller.abort();
    event.sender.once("destroyed", release);
    event.sender.once("did-navigate", release);
    event.sender.once("render-process-gone", release);
    try {
      return {
        ok: true,
        value: await execute(controller.signal, progress =>
          send(event.sender, { ...progress, requestId })
        ),
      };
    } finally {
      requests.delete(key);
      event.sender.off("destroyed", release);
      event.sender.off("did-navigate", release);
      event.sender.off("render-process-gone", release);
    }
  } catch (error) {
    if (error instanceof VideoCacheFailure || error instanceof VideoHostFailure)
      return { ok: false, failure: error.toData() };
    throw error;
  }
}

export async function init() {
  unsubscribeProviders?.();
  knownProviders = new Set(pluginVideoRelay.providers().providers.map(provider => provider.id));
  unsubscribeProviders = pluginVideoRelay.subscribeProviders(state => {
    const active = new Set(state.providers.map(provider => provider.id));
    for (const previous of knownProviders) {
      if (!active.has(previous)) onlineVideoStreamService.closeProvider(previous);
    }
    knownProviders = active;
  });

  registerLibraryHandler(
    "online-video-cache:ensure",
    async (
      event,
      requestId: string,
      target: OnlineVideoTarget
    ): Promise<VideoCacheResponse<OnlineVideoCacheResult>> =>
      runCancellableRequest(event, requestId, (signal, onProgress) =>
        ensureOnlineVideo(target, { signal, onProgress })
      )
  );
  registerLibraryHandler(
    "online-video-cache:open",
    async (
      event,
      requestId: string,
      target: OnlineVideoTarget
    ): Promise<VideoCacheResponse<OnlineVideoPlaybackResult>> =>
      runCancellableRequest(event, requestId, (signal, onProgress) =>
        openOnlineVideoPlayback(event.sender, target, { signal, onProgress })
      )
  );
  registerLibraryHandler(
    "online-video-cache:ensure-media",
    async (
      event,
      requestId: string,
      target: OnlineVideoTarget
    ): Promise<VideoCacheResponse<OnlineVideoMediaResult>> =>
      runCancellableRequest(event, requestId, (signal, onProgress) =>
        ensureOnlineVideoMedia(target, { signal, onProgress, owner: event.sender })
      )
  );
  ipcMain.handle("online-video-stream:release-media", (event, temporaryId: string) => {
    if (typeof temporaryId === "string")
      return releaseOnlineVideoMedia(temporaryId, event.sender.id);
  });
  ipcMain.handle("online-video-stream:close", (event, sessionId: string) => {
    if (typeof sessionId === "string" && sessionId)
      onlineVideoStreamService.close(sessionId, event.sender.id);
  });
  ipcMain.handle(
    "remote-video-stream:open",
    (event, url: string): VideoCacheResponse<RemoteVideoStreamResult> => {
      try {
        return { ok: true, value: openRemoteVideoStream(event.sender, url) };
      } catch (error) {
        if (error instanceof VideoCacheFailure || error instanceof VideoHostFailure)
          return { ok: false, failure: error.toData() };
        throw error;
      }
    }
  );
  registerLibraryHandler(
    "remote-video-stream:extract-audio",
    async (
      event,
      requestId: string,
      url: string
    ): Promise<VideoCacheResponse<OnlineVideoMediaResult>> =>
      runCancellableRequest(event, requestId, (signal, onProgress) =>
        extractRemoteVideoAudio(url, { signal, onProgress, owner: event.sender })
      )
  );
  registerLibraryHandler("online-video-cache:cancel", (event, requestId: string) => {
    const request = requests.get(requestKey(event.sender.id, requestId));
    if (request?.owner === event.sender.id) request.controller.abort();
  });
  registerLibraryHandler(
    "online-video-cache:status",
    async (
      _event,
      target: OnlineVideoTarget
    ): Promise<VideoCacheResponse<OnlineVideoCacheResult | null>> => {
      try {
        return { ok: true, value: await getOnlineVideoCacheStatus(target) };
      } catch (error) {
        if (error instanceof VideoCacheFailure || error instanceof VideoHostFailure)
          return { ok: false, failure: error.toData() };
        throw error;
      }
    }
  );
  registerLibraryHandler("online-video-cache:list", () => listCache());
  registerLibraryHandler("online-video-cache:delete", (_event, id: string) => deleteCache(id));
  registerLibraryHandler("online-video-cache:clear", () => clearCache());
  ipcMain.handle("video-extractor:probe", (_event, url: string, proxy?: string) =>
    YtDlpService.probe(url, proxy)
  );
}

export default { init };
