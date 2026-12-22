import { RemoteVideoFailure, type RemoteVideoResponse } from "../../../shared/remote-video-failure";
import type { MediaProgressSemantic } from "../../../shared/media-progress";
import { ipcMain, WebContents } from "electron";
import path from "node:path";
import fs from "node:fs/promises";
import crypto from "node:crypto";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import log from "electron-log";
import { fetchMediaStream } from "../services/online-video-stream-request";
import { writeJsonAtomically } from "../services/library-storage/files";
import PathUtil from "../utils/PathUtil";
import { libraryExecution, libraryRemoteMap } from "../services/library-storage/host";
import { resourceContextForLocation } from "../services/library-storage/resource-context";
import { libraryRequestHandler } from "../services/library-storage/request";
import { resolveLibraryResourcePath } from "@tau/shared/resource-path";
const registerLibraryHandler: typeof ipcMain.handle = (channel, handler) =>
  ipcMain.handle(channel, libraryRequestHandler(handler));

interface RemoteVideoCacheEntry {
  id: string;
  url: string;
  localPath: string;
  fileName: string;
  fileSize: number;
  title?: string;
  createdAt: string;
  lastAccessed: string;
}

interface RemoteVideoCacheConfig {
  entries: Record<string, RemoteVideoCacheEntry>;
}

interface RemoteVideoProgressEvent extends MediaProgressSemantic {
  requestId: number;
  stage: "downloading" | "completed" | "error";
  progress: number;
  message: string;
  downloaded?: number;
  total?: number;
}

let requestCounter = 0;
interface RemoteFlight {
  controller: AbortController;
  clients: Map<string, WebContents>;
  requestId: number;
  result: ReturnType<typeof cacheRemoteVideo>;
}
const remoteFlights = new Map<string, RemoteFlight>();
const activeSenders = new Map<number, RemoteFlight>();

const CACHE_FILE = "remote-video-cache.json";
const REMOTE_VIDEO_CACHE_DIR = "remote-video-cache";

const getCacheFilePath = () => path.join(libraryExecution.paths().location.root, CACHE_FILE);

const pendingWrites = new Map<string, Promise<void>>();
async function serializeCacheWrite<T>(update: () => Promise<T>) {
  const path = getCacheFilePath();
  const next = (pendingWrites.get(path) ?? Promise.resolve()).then(update);
  const settled = next.then(
    () => undefined,
    () => undefined
  );
  pendingWrites.set(path, settled);
  try {
    return await next;
  } finally {
    if (pendingWrites.get(path) === settled) pendingWrites.delete(path);
  }
}

async function readCacheConfig(): Promise<RemoteVideoCacheConfig> {
  const filePath = getCacheFilePath();
  try {
    const text = await fs.readFile(filePath, "utf-8");
    const data = JSON.parse(text) as RemoteVideoCacheConfig;
    if (!data.entries) {
      return { entries: {} };
    }
    return data;
  } catch {
    return { entries: {} };
  }
}

async function writeCacheConfig(config: RemoteVideoCacheConfig) {
  const filePath = getCacheFilePath();
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await writeJsonAtomically(filePath, config);
}

const resolveLocalPath = (target: string) => {
  const location = libraryExecution.paths().location;
  return resolveLibraryResourcePath(target, {
    directory: location.root,
    home: PathUtil.getHomeDir(),
    locationId: location.locationId,
    historicalDirectories: location.historicalRoots,
  });
};

const keyOf = (url: string) => crypto.createHash("md5").update(url).digest("hex");

const removeRemoteResourceMapping = (url: string, filename: string) =>
  libraryRemoteMap.forget(
    resourceContextForLocation(libraryExecution.paths().location),
    url,
    filename,
    () => {
      libraryExecution.paths();
    }
  );

async function ensureEntry(entry: RemoteVideoCacheEntry): Promise<RemoteVideoCacheEntry | null> {
  try {
    entry.localPath = path.resolve(resolveLocalPath(entry.localPath));
    await assertVideoFile(entry.localPath);
    return entry;
  } catch (error) {
    if (error instanceof RemoteVideoFailure)
      log.warn("[RemoteVideoCache] 忽略无效的视频缓存", { id: entry.id });
    return null;
  }
}

async function assertVideoFile(filename: string): Promise<void> {
  const file = await fs.open(filename, "r");
  try {
    const buffer = Buffer.alloc(1024);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    const head = buffer.subarray(0, bytesRead).toString("utf8").trimStart();
    if (
      !bytesRead ||
      head.startsWith("#EXTM3U") ||
      /^(?:<!doctype\s+html\b|<(?:html|head|body)\b)/i.test(head)
    )
      throw new RemoteVideoFailure("not-video");
  } finally {
    await file.close();
  }
}

function sendProgressEvent(event: RemoteVideoProgressEvent): void {
  const flight = activeSenders.get(event.requestId);
  if (!flight) return;
  for (const [clientId, sender] of flight.clients) {
    if (!sender.isDestroyed()) sender.send("remote-video-cache-progress", { ...event, clientId });
  }
}

function getNextRequestId(): number {
  return ++requestCounter;
}

async function getCacheDir(): Promise<string> {
  const editorDir = libraryExecution.paths().location.root;
  const cacheDir = path.join(editorDir, REMOTE_VIDEO_CACHE_DIR);

  try {
    await fs.access(cacheDir);
  } catch {
    await fs.mkdir(cacheDir, { recursive: true });
  }

  return cacheDir;
}

function getFileExtension(url: string): string {
  let pathname = url;
  try {
    const urlObj = new URL(url);
    pathname = urlObj.pathname;
  } catch {
    // 不是合法 URL 时按普通路径处理
  }

  const normalized = pathname.replace(/\\/g, "/");
  const lastSegment = normalized.split("/").pop() || normalized;
  const dotIndex = lastSegment.lastIndexOf(".");
  if (dotIndex === -1 || dotIndex === lastSegment.length - 1) {
    return "";
  }
  return lastSegment.slice(dotIndex + 1);
}

async function downloadFileWithProgress(
  url: string,
  outputPath: string,
  requestId?: number,
  signal?: AbortSignal
): Promise<number> {
  const response = await fetchMediaStream(
    {
      url,
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36",
      },
    },
    { signal: signal ?? new AbortController().signal }
  );

  if (response.status !== 200) {
    await response.body?.cancel().catch(() => undefined);
    throw new RemoteVideoFailure("http", { status: response.status });
  }

  const contentType = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (
    !response.body ||
    /mpegurl/i.test(contentType ?? "") ||
    ["text/html", "application/xhtml+xml", "application/json"].includes(contentType ?? "")
  ) {
    await response.body?.cancel().catch(() => undefined);
    throw new RemoteVideoFailure("not-video");
  }

  const totalSize = parseInt(response.headers.get("content-length") || "0");
  let downloadedSize = 0;

  const fileHandle = await fs.open(outputPath, "w");
  await pipeline(
    Readable.fromWeb(response.body as import("node:stream/web").ReadableStream),
    new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        downloadedSize += chunk.length;
        if (requestId) {
          const percent = totalSize > 0 ? (downloadedSize / totalSize) * 100 : 0;
          sendProgressEvent({
            requestId,
            stage: "downloading",
            progress: percent,
            message: `Downloading video... ${percent.toFixed(1)}%`,
            code: "video.remote.downloading",
            params: { percent },
            downloaded: downloadedSize,
            total: totalSize,
          });
        }
        callback(null, chunk);
      },
    }),
    fileHandle.createWriteStream(),
    { signal }
  );
  if (!downloadedSize || (totalSize && downloadedSize !== totalSize))
    throw new RemoteVideoFailure("not-video");
  await assertVideoFile(outputPath);
  return downloadedSize;
}

async function cacheRemoteVideo(
  url: string,
  fileName?: string,
  requestId?: number,
  signal?: AbortSignal
): Promise<{ localPath: string; fileSize: number; cached: boolean }> {
  const id = keyOf(url);
  const hit = await serializeCacheWrite(async () => {
    const config = await readCacheConfig();

    const existing = config.entries[id];
    if (existing) {
      const ensured = await ensureEntry(existing);
      if (ensured) {
        ensured.lastAccessed = new Date().toISOString();
        await writeCacheConfig(config);

        return {
          localPath: ensured.localPath,
          fileSize: ensured.fileSize,
          cached: true,
        };
      } else {
        // 本地文件已丢失，清掉失效条目
        delete config.entries[id];
        await writeCacheConfig(config);
      }
    }

    return null;
  });
  if (hit) return hit;
  const cacheDir = await getCacheDir();
  const suffix = getFileExtension(url);
  const ext = /^[a-z0-9]{1,8}$/i.test(suffix) ? suffix : "mp4";
  const outputFileName = `${id}.${ext}`;
  const outputPath = path.join(cacheDir, outputFileName);

  try {
    signal?.throwIfAborted();

    if (requestId) {
      sendProgressEvent({
        requestId,
        stage: "downloading",
        progress: 0,
        message: "Starting video download...",
        code: "video.remote.start",
        downloaded: 0,
        total: 0,
      });
    }

    const fileSize = await downloadFileWithProgress(url, outputPath, requestId, signal);
    signal?.throwIfAborted();

    const now = new Date().toISOString();
    const newEntry: RemoteVideoCacheEntry = {
      id,
      url,
      localPath: outputPath,
      fileName: fileName || outputFileName,
      fileSize,
      title: fileName,
      createdAt: now,
      lastAccessed: now,
    };

    await serializeCacheWrite(async () => {
      const latest = await readCacheConfig();
      latest.entries[id] = newEntry;
      signal?.throwIfAborted();
      await writeCacheConfig(latest);
    });

    log.info(`[RemoteVideoCache] Download completed: ${outputPath}`);

    if (requestId) {
      sendProgressEvent({
        requestId,
        stage: "completed",
        progress: 100,
        message: `Download completed (${(fileSize / 1024 / 1024).toFixed(2)}MB)`,
        code: "video.remote.completed",
        params: { fileSize },
        downloaded: fileSize,
        total: fileSize,
      });
    }

    return {
      localPath: outputPath,
      fileSize,
      cached: false,
    };
  } catch (error) {
    if (requestId) {
      sendProgressEvent({
        requestId,
        stage: "error",
        progress: 0,
        message: `Download failed: ${error instanceof Error ? error.message : String(error)}`,
        ...(error instanceof RemoteVideoFailure &&
        error.code === "http" &&
        typeof error.params.status === "number"
          ? {
              code: "video.remote.error.http",
              params: { status: error.params.status },
            }
          : error instanceof RemoteVideoFailure && error.code === "not-video"
            ? { code: "video.remote.error.not-video" }
            : {
                code: "video.remote.error",
                params: { error: error instanceof Error ? error.message : String(error) },
              }),
      });
    }

    // 清掉半成品文件
    try {
      await fs.unlink(outputPath);
    } catch {
      // 清理失败无需处理
    }

    throw error;
  }
}

// 只串行化同一资料库索引的读改写，网络下载在队列外执行。
const registerCacheHandler: typeof ipcMain.handle = (channel, handler) =>
  registerLibraryHandler(channel, (event, ...args) =>
    serializeCacheWrite(async () => handler(event, ...args))
  );

const init = async () => {
  registerCacheHandler(
    "remote-video-cache:add",
    async (
      _event,
      { url, localPath, title }: { url: string; localPath: string; title?: string }
    ): Promise<RemoteVideoResponse<RemoteVideoCacheEntry>> => {
      try {
        if (!url || !localPath) {
          throw new RemoteVideoFailure("arguments");
        }
        const resolvedPath = resolveLocalPath(localPath);
        const stat = await fs.stat(resolvedPath);
        const id = keyOf(url);
        const config = await readCacheConfig();
        const now = new Date().toISOString();
        const existing = config.entries[id];
        const nextEntry: RemoteVideoCacheEntry = {
          id,
          url,
          localPath: resolvedPath,
          fileName: path.basename(resolvedPath),
          fileSize: stat.size,
          title: title || existing?.title || path.basename(resolvedPath),
          createdAt: existing?.createdAt ?? now,
          lastAccessed: now,
        };
        config.entries[id] = nextEntry;
        await writeCacheConfig(config);
        return { ok: true, value: nextEntry };
      } catch (error) {
        if (error instanceof RemoteVideoFailure) return { ok: false, failure: error.toData() };
        throw error;
      }
    }
  );

  registerCacheHandler("remote-video-cache:list", async () => {
    const config = await readCacheConfig();
    const entries = Object.values(config.entries);
    const validEntries: RemoteVideoCacheEntry[] = [];
    let changed = false;
    for (const entry of entries) {
      const ensured = await ensureEntry(entry);
      if (ensured) {
        validEntries.push(ensured);
      } else {
        delete config.entries[entry.id];
        await removeRemoteResourceMapping(entry.url, entry.localPath);
        changed = true;
      }
    }
    if (changed) {
      await writeCacheConfig(config);
    }
    return validEntries.sort(
      (a, b) => new Date(b.lastAccessed).getTime() - new Date(a.lastAccessed).getTime()
    );
  });

  registerCacheHandler("remote-video-cache:delete", async (_event, { id }: { id: string }) => {
    const config = await readCacheConfig();
    const entry = config.entries[id];
    if (!entry) {
      return false;
    }
    try {
      await fs.unlink(resolveLocalPath(entry.localPath));
    } catch (error) {
      log.warn(
        "[RemoteVideoCache] delete file failed",
        error instanceof Error ? error.message : error
      );
    }
    delete config.entries[id];
    await writeCacheConfig(config);
    await removeRemoteResourceMapping(entry.url, entry.localPath);
    return true;
  });

  registerCacheHandler("remote-video-cache:clear", async () => {
    const config = await readCacheConfig();
    const entries = Object.values(config.entries);
    for (const entry of entries) {
      try {
        await fs.unlink(resolveLocalPath(entry.localPath));
      } catch (error) {
        log.warn(
          "[RemoteVideoCache] clear unlink failed",
          error instanceof Error ? error.message : error
        );
      }
      await removeRemoteResourceMapping(entry.url, entry.localPath);
    }
    await writeCacheConfig({ entries: {} });
  });

  registerLibraryHandler(
    "remote-video-cache:cancel",
    (event, { clientId }: { clientId: string }) => {
      for (const flight of remoteFlights.values()) {
        if (flight.clients.get(clientId) !== event.sender) continue;
        flight.clients.delete(clientId);
        if (!flight.clients.size) flight.controller.abort();
      }
    }
  );
  registerLibraryHandler(
    "remote-video-cache:download-with-progress",
    async (
      event,
      {
        url,
        fileName,
        clientId = crypto.randomUUID(),
      }: { url: string; fileName?: string; clientId?: string }
    ) => {
      const key = getCacheFilePath() + "\0" + keyOf(url);
      let flight = remoteFlights.get(key);
      if (flight?.controller.signal.aborted) {
        await flight.result.catch(() => undefined);
        flight = remoteFlights.get(key);
      }
      if (!flight) {
        const requestId = getNextRequestId();
        const controller = new AbortController();
        const result = cacheRemoteVideo(url, fileName, requestId, controller.signal).finally(() => {
          remoteFlights.delete(key);
          activeSenders.delete(requestId);
        });
        flight = { requestId, controller, result, clients: new Map() };
        remoteFlights.set(key, flight);
        activeSenders.set(requestId, flight);
      }
      const current = flight;
      current.clients.set(clientId, event.sender);
      const release = () => {
        current.clients.delete(clientId);
        if (!current.clients.size) current.controller.abort();
      };
      event.sender.once("destroyed", release);
      try {
        return { ok: true, value: { ...(await current.result), requestId: current.requestId } };
      } catch (error) {
        if (error instanceof RemoteVideoFailure) return { ok: false, failure: error.toData() };
        throw error;
      } finally {
        event.sender.off("destroyed", release);
        current.clients.delete(clientId);
      }
    }
  );

  registerCacheHandler(
    "remote-video-cache:get-status",
    async (_event, { url }: { url: string }) => {
      const id = keyOf(url);
      const config = await readCacheConfig();
      const entry = config.entries[id];

      if (!entry) {
        return null;
      }

      const ensured = await ensureEntry(entry);
      if (!ensured) {
        delete config.entries[id];
        await writeCacheConfig(config);
        return null;
      }

      return {
        id,
        cached: true,
        localPath: ensured.localPath,
        fileSize: ensured.fileSize,
      };
    }
  );
};

export default { init };
