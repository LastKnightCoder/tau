import { VideoHostFailure } from "../../../../shared/video-host-failure";
// @vitest-environment node
import log from "electron-log";
import { EventEmitter } from "node:events";
import { AsyncLocalStorage } from "node:async_hooks";
import { VideoCacheFailure } from "../../../../shared/video-cache-failure";
import { mkdtemp, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { must } from "../../test-support";

const state = vi.hoisted(() => ({
  dir: "",
  historicalRoots: [] as string[],
  call: vi.fn(),
  providerListeners: new Set<(state: { ready: boolean; providers: { id: string }[] }) => void>(),
  providerIds: [] as string[],
  extractAudio: vi.fn(),
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  listeners: new Set<(event: unknown, data: unknown) => void>(),
  sender: null as unknown,
  readRoot: (): string => "",
}));
vi.mock("../../services/online-video-stream-request", async importOriginal => ({
  ...(await importOriginal<typeof import("../../services/online-video-stream-request")>()),
  fetchMediaStream: (
    stream: { url: string; headers?: Record<string, string> },
    options: { signal: AbortSignal }
  ) => fetch(stream.url, { headers: stream.headers, signal: options.signal }),
}));
vi.mock("electron", () => ({
  ipcMain: {
    handle: (name: string, handler: (...args: unknown[]) => unknown) =>
      state.handlers.set(name, handler),
  },
}));
vi.mock("@/commands/module-init", () => ({
  withModule: (_name: string, run: () => unknown) => run(),
}));
vi.mock("@/electron", () => ({
  invoke: async (name: string, ...args: unknown[]) => {
    const handler = state.handlers.get(name);
    if (!handler) throw new Error("missing handler " + name);
    return structuredClone(await handler({ sender: state.sender }, ...args));
  },
  on: (_name: string, listener: (event: unknown, data: unknown) => void) =>
    state.listeners.add(listener),
  off: (_name: string, listener: (event: unknown, data: unknown) => void) =>
    state.listeners.delete(listener),
}));
vi.mock("electron-log", () => ({ default: { warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../utils/PathUtil", () => ({ default: { getAppDir: () => state.dir } }));
vi.mock("../../services/library-storage/host", () => ({
  libraryExecution: {
    paths: () => ({
      location: {
        root: state.readRoot(),
        locationId: "fixture",
        historicalRoots: state.historicalRoots,
      },
    }),
  },
}));
vi.mock("../../services/library-storage/request", () => ({
  libraryRequestHandler: (handler: unknown) => handler,
}));
vi.mock("../../utils/FfmpegService", () => ({ default: {} }));
vi.mock("../../utils/MediaUtil", () => ({
  default: { extractAudioForTranscription: state.extractAudio },
}));
vi.mock("../../utils/YtDlpService", () => ({
  default: {},
  createYtDlpDownloadFailure: (message: string) => new Error(message),
}));
vi.mock("../../services/plugin-video", () => ({
  pluginVideoRelay: {
    call: state.call,
    providers: () => ({ ready: true, providers: state.providerIds.map(id => ({ id })) }),
    subscribeProviders: (
      listener: (value: { ready: boolean; providers: { id: string }[] }) => void
    ) => {
      state.providerListeners.add(listener);
      return () => state.providerListeners.delete(listener);
    },
  },
}));

const cache = await import("../online-video-cache");

const target = { providerId: "test.video", ref: { id: "1" }, title: "视频" };
const bytes = new Uint8Array([1, 2, 3, 4]);
const libraryScope = new AsyncLocalStorage<string>();

function respond(request: { kind: string }) {
  if (request.kind === "cacheKey") return Promise.resolve("video-1");
  if (request.kind === "playback")
    return Promise.resolve({
      kind: "file",
      stream: { url: "https://cdn.test/a.mp4", headers: { Referer: "https://site.test/" } },
    });
  throw new Error(`unexpected ${request.kind}`);
}

beforeEach(async () => {
  state.dir = await realpath(await mkdtemp(join(tmpdir(), "tau-online-video-")));
  state.readRoot = () => libraryScope.getStore() ?? state.dir;
  state.historicalRoots = [];
  state.handlers.clear();
  state.listeners.clear();
  state.sender = Object.assign(new EventEmitter(), {
    id: 73,
    isDestroyed: () => false,
    send: (_name: string, value: unknown) => {
      for (const listener of state.listeners) listener({}, structuredClone(value));
    },
  });
  state.call.mockReset();
  state.call.mockImplementation(respond);
  state.providerIds = [];
  state.providerListeners.clear();
  state.extractAudio.mockReset();
  state.extractAudio.mockImplementation(async (_input: string, output: string) => {
    await writeFile(output, new Uint8Array([9, 8, 7]));
    return { success: true, audioPath: output };
  });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(state.dir, { recursive: true, force: true });
});

it("下载时携带插件给出的请求头，缓存命中后不再向插件取流", async () => {
  const fetcher = vi.fn(async () => new Response(bytes, { headers: { "content-length": "4" } }));
  vi.stubGlobal("fetch", fetcher);
  const progress = vi.fn();
  const playback = { dashCodecs: ["avc1"], failed: ["primary"], refresh: "backup" };
  const first = await cache.ensureOnlineVideo({ ...target, playback }, { onProgress: progress });
  expect(
    state.call.mock.calls.find(([request]) => request.kind === "playback")?.[0].options
  ).toEqual({
    ...playback,
    purpose: "download",
  });
  expect(first).toMatchObject({ cached: false, fileSize: 4 });
  expect(new Uint8Array(await readFile(first.localPath))).toEqual(bytes);
  expect(fetcher.mock.calls[0]).toMatchObject([
    "https://cdn.test/a.mp4",
    { headers: { Referer: "https://site.test/" } },
  ]);
  expect(progress).toHaveBeenLastCalledWith(
    expect.objectContaining({ stage: "completed", code: "video.ready", message: "视频已就绪" })
  );
  expect(progress.mock.calls[0][0]).toMatchObject({
    code: "video.downloading",
    stage: "downloading",
    downloaded: 4,
    total: 4,
    percent: 100,
  });
  const index = JSON.parse(await readFile(join(state.dir, "online-video-cache.json"), "utf8"));
  expect(JSON.stringify(index)).not.toContain("Referer");
  expect(JSON.stringify(index)).not.toContain("backup");

  state.call.mockClear();
  const second = await cache.ensureOnlineVideo(target);
  expect(second).toEqual({ ...first, cached: true });
  expect(state.call.mock.calls.map(([request]) => request.kind)).toEqual(["cacheKey"]);
  expect(await cache.getOnlineVideoCacheStatus(target)).toMatchObject({ cached: true });
});

it("同一视频的并发请求共用一次下载；只有全部调用方取消才中止", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  const fetcher = vi.fn(async (_url: string, init?: RequestInit) => {
    await gate;
    init?.signal?.throwIfAborted();
    return new Response(bytes);
  });
  vi.stubGlobal("fetch", fetcher);
  const left = new AbortController();
  const a = cache.ensureOnlineVideo(target, { signal: left.signal });
  const b = cache.ensureOnlineVideo(target);
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
  left.abort();
  await expect(a).rejects.toMatchObject({ name: "AbortError" });
  release();
  await expect(b).resolves.toMatchObject({ cached: false, fileSize: 4 });
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it("不同库缓存同一视频时不共用下载和路径，A等待期间B独立完成", async () => {
  const first = state.dir,
    second = join(state.dir, "separate-library");
  await mkdir(second);
  let release!: () => void;
  const paused = new Promise<void>(resolve => {
    release = resolve;
  });
  let firstStarted!: () => void;
  const started = new Promise<void>(resolve => {
    firstStarted = resolve;
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      if (libraryScope.getStore() === first) {
        firstStarted();
        await paused;
      }
      return new Response(bytes);
    })
  );
  const pendingA = libraryScope.run(first, () => cache.ensureOnlineVideo(target));
  await started;
  const resultB = await libraryScope.run(second, () => cache.ensureOnlineVideo(target));
  release();
  const resultA = await pendingA;
  expect(resultA.localPath).not.toBe(resultB.localPath);
  expect(resultA.localPath.startsWith(join(first, "online-video-cache"))).toBe(true);
  expect(resultB.localPath.startsWith(join(second, "online-video-cache"))).toBe(true);
  expect(new Uint8Array(await readFile(resultA.localPath))).toEqual(bytes);
  expect(new Uint8Array(await readFile(resultB.localPath))).toEqual(bytes);
  expect(
    await libraryScope.run(first, () => cache.getOnlineVideoCacheStatus(target))
  ).toMatchObject({ cached: true });
  expect(
    await libraryScope.run(second, () => cache.getOnlineVideoCacheStatus(target))
  ).toMatchObject({ cached: true });
});

it("损坏索引不会被新缓存覆盖，越出库目录的索引路径不能读取或删除", async () => {
  const indexPath = join(state.dir, "online-video-cache.json");
  await writeFile(indexPath, "{damaged");
  await expect(cache.ensureOnlineVideo(target)).rejects.toThrow();
  expect(await readFile(indexPath, "utf8")).toBe("{damaged");
  const external = join(state.dir, "user-original.mp4");
  await writeFile(external, bytes);
  const id = await cache.onlineVideoCacheId(target);
  const raw = JSON.stringify({ [id]: { providerId: target.providerId, localPath: external } });
  await writeFile(indexPath, raw);
  await expect(cache.getOnlineVideoCacheStatus(target)).rejects.toThrow(/不属于/);
  await cache.init();
  const handler = state.handlers.get("online-video-cache:delete");
  if (!handler) throw new Error("missing delete handler");
  await expect(handler({ sender: state.sender }, id)).rejects.toThrow(/不属于/);
  expect(new Uint8Array(await readFile(external))).toEqual(bytes);
  expect(await readFile(indexPath, "utf8")).toBe(raw);
});

it("唯一的调用方取消时中止下载，不留下缓存文件与索引", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) =>
          init?.signal?.addEventListener(
            "abort",
            () => reject(must(init.signal, "init.signal").reason),
            {
              once: true,
            }
          )
        )
    )
  );
  const controller = new AbortController();
  const pending = cache.ensureOnlineVideo(target, { signal: controller.signal });
  await vi.waitFor(() => expect(state.call).toHaveBeenCalledTimes(2));
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(await cache.getOnlineVideoCacheStatus(target)).toBeNull();
  expect(existsSync(join(state.dir, "online-video-cache"))).toBe(true);
});

it("HTTP 失败时报告状态码；注册能力不会删除未确认归属的旧缓存", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("no", { status: 403 }))
  );
  await expect(cache.ensureOnlineVideo(target)).rejects.toThrow("HTTP 403");
  await mkdir(join(state.dir, "bilibili-cache"));
  await writeFile(join(state.dir, "youtube-cache-config.json"), "{}");
  await cache.init();
  expect((await stat(join(state.dir, "bilibili-cache"))).isDirectory()).toBe(true);
  expect(await readFile(join(state.dir, "youtube-cache-config.json"), "utf8")).toBe("{}");
});

it("已知缓存身份/HTTP失败经真实IPC结构化传输，未知provider仍拒绝且监听清理", async () => {
  await cache.init();
  const commands = await import("@/commands/online-video-cache");
  state.call.mockResolvedValue(null);
  await expect(commands.getOnlineVideoCacheStatus(target)).rejects.toMatchObject({
    code: "identity",
    message: "插件未返回缓存身份",
  });
  state.call.mockImplementation(respond);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(null, { status: 503 }))
  );
  let error: unknown;
  try {
    await commands.ensureOnlineVideo(target);
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(VideoCacheFailure);
  expect(error).toMatchObject({
    code: "http",
    message: "视频下载失败：HTTP 503",
    params: { status: 503 },
  });
  expect((error as Error).cause).toBeUndefined();
  expect(state.listeners.size).toBe(0);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(bytes, { headers: { "content-length": "4" } }))
  );
  const downloaded = await commands.ensureOnlineVideo(target);
  expect(downloaded.fileSize).toBe(4);
  expect(new Uint8Array(await readFile(downloaded.localPath))).toEqual(bytes);
  await expect(commands.getOnlineVideoCacheStatus(target)).resolves.toMatchObject({
    localPath: downloaded.localPath,
    fileSize: 4,
    cached: true,
  });
  const privateCause = new Error("private stderr with request credentials");
  state.call.mockRejectedValueOnce(new VideoCacheFailure("runtime", {}, { cause: privateCause }));
  try {
    await commands.getOnlineVideoCacheStatus(target);
  } catch (caught) {
    error = caught;
  }
  expect(error).toMatchObject({ code: "runtime" });
  expect((error as Error).cause).toBeUndefined();
  expect((error as Error).message).not.toContain(privateCause.message);
  const hostFailure = new VideoHostFailure("playback");
  state.call.mockRejectedValueOnce(hostFailure);
  await expect(commands.ensureOnlineVideo(target)).rejects.toMatchObject({
    code: "playback",
    name: hostFailure.name,
    message: hostFailure.message,
  });
  const unknown = new Error("raw provider diagnostic");
  state.call.mockRejectedValue(unknown);
  await expect(commands.ensureOnlineVideo(target)).rejects.toBe(unknown);
  expect(state.listeners.size).toBe(0);
  expect((state.sender as EventEmitter).listenerCount("destroyed")).toBe(0);
});

it("重复请求返回已知失败后仍保留原任务，原owner可以取消且abort不包装", async () => {
  await cache.init();
  let sourceSignal!: AbortSignal;
  const fetcher = vi.fn(
    (_url: string, options: { signal: AbortSignal }) =>
      new Promise<Response>((_resolve, reject) => {
        sourceSignal = options.signal;
        sourceSignal.addEventListener("abort", () => reject(sourceSignal.reason), { once: true });
      })
  );
  vi.stubGlobal("fetch", fetcher);
  const run = state.handlers.get("online-video-cache:ensure");
  const cancel = state.handlers.get("online-video-cache:cancel");
  if (!run || !cancel) throw new Error("missing cache handlers");
  const first = Promise.resolve(run({ sender: state.sender }, "same-request", target));
  const aborted = expect(first).rejects.toHaveProperty("name", "AbortError");
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
  const duplicate = structuredClone(await run({ sender: state.sender }, "same-request", target));
  expect(duplicate).toMatchObject({
    ok: false,
    failure: { code: "duplicate", message: "视频缓存请求已存在" },
  });
  expect(sourceSignal.aborted).toBe(false);
  cancel({ sender: state.sender }, "same-request");
  await aborted;
  expect(sourceSignal.aborted).toBe(true);
  expect((state.sender as EventEmitter).listenerCount("destroyed")).toBe(0);
});

it("整库重新定位后离线命中原有视频缓存，不重新取流", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(bytes))
  );
  const first = await cache.ensureOnlineVideo(target);
  const previous = state.dir;
  const moved = previous + "-relocated";
  await rename(previous, moved);
  state.dir = moved;
  state.historicalRoots = [previous];
  const fetcher = vi.fn(async () => {
    throw new Error("offline");
  });
  vi.stubGlobal("fetch", fetcher);
  const cached = await cache.ensureOnlineVideo(target);
  expect(cached.cached).toBe(true);
  expect(cached.localPath).toBe(moved + first.localPath.slice(previous.length));
  expect(new Uint8Array(await readFile(cached.localPath))).toEqual(bytes);
  await expect(cache.ensureOnlineVideoMedia(target)).resolves.toMatchObject({
    mediaKind: "video",
    localPath: cached.localPath,
  });
  expect(fetcher).not.toHaveBeenCalled();
});

it("openOnlineVideoPlayback 对 stream/hls 打开本机代理且不写缓存，对 file 仅在主动下载后入库", async () => {
  const { onlineVideoStreamService } = await import("../../services/online-video-stream");
  state.call.mockImplementation((request: { kind: string }) => {
    if (request.kind === "cacheKey") return Promise.resolve("stream-1");
    if (request.kind === "playback")
      return Promise.resolve({
        kind: "hls",
        stream: { url: "https://cdn.test/live/index.m3u8", headers: { Cookie: "s=1" } },
      });
    throw new Error(`unexpected ${request.kind}`);
  });
  const opened = await cache.openOnlineVideoPlayback(state.sender as never, target);
  expect(opened.mode).toBe("hls");
  if (opened.mode !== "hls") throw new Error("expected hls");
  expect(opened.url).toMatch(/^http:\/\/127\.0\.0\.1:24678\/video-stream\/.+\/master\.m3u8$/);
  expect(await cache.getOnlineVideoCacheStatus(target)).toBeNull();
  onlineVideoStreamService.close(opened.sessionId);

  // 旧插件的 file 地址也能直接播放，离线副本只由下载请求创建。
  state.call.mockReset();
  state.call.mockImplementation(respond);
  const fetcher = vi.fn(async () => new Response(bytes, { headers: { "content-length": "4" } }));
  vi.stubGlobal("fetch", fetcher);
  const online = await cache.openOnlineVideoPlayback(state.sender as never, target);
  if (online.mode !== "stream") throw new Error("expected stream");
  expect(await cache.getOnlineVideoCacheStatus(target)).toBeNull();
  expect(fetcher).not.toHaveBeenCalled();
  onlineVideoStreamService.close(online.sessionId);
  expect(state.call.mock.calls.filter(([req]) => req.kind === "playback")).toHaveLength(1);

  const downloaded = await cache.ensureOnlineVideo(target);
  expect(downloaded.fileSize).toBe(4);
  state.call.mockClear();
  const localSecond = await cache.openOnlineVideoPlayback(state.sender as never, target);
  expect(localSecond).toMatchObject({ mode: "local", cached: true, fileSize: 4 });
  expect(state.call.mock.calls.map(([req]) => req.kind)).toEqual(["cacheKey"]);
});

it("ensureOnlineVideoMedia 对流式视频仅抽临时音频且不污染 online-video-cache.json", async () => {
  state.call.mockImplementation((request: { kind: string }) => {
    if (request.kind === "cacheKey") return Promise.resolve("stream-audio-1");
    if (request.kind === "playback")
      return Promise.resolve({
        kind: "stream",
        stream: { url: "https://cdn.test/movie.mp4", headers: { Cookie: "secret=1" } },
      });
    throw new Error(`unexpected ${request.kind}`);
  });
  const media = await cache.ensureOnlineVideoMedia(target);
  try {
    expect(media.mediaKind).toBe("audio");
    expect(media.temporary).toBe(true);
    expect(state.extractAudio).toHaveBeenCalledTimes(1);
    expect(state.extractAudio.mock.calls[0][0]).toMatch(
      /^http:\/\/127\.0\.0\.1:24678\/video-stream\/.+\/media$/
    );
    expect(await cache.getOnlineVideoCacheStatus(target)).toBeNull();
    expect(existsSync(join(state.dir, "online-video-cache.json"))).toBe(false);
  } finally {
    if (media.temporary) await cache.releaseOnlineVideoMedia(media.temporaryId);
  }
});

it("临时音频只能由原窗口凭句柄释放，释放命令不接受文件路径", async () => {
  await cache.init();
  const media = await cache.extractRemoteVideoAudio("https://cdn.test/remote.mp4", {
    owner: state.sender as never,
  });
  if (!media.temporary) throw new Error("缺少临时音频句柄");
  const release = state.handlers.get("online-video-stream:release-media");
  if (!release) throw new Error("缺少释放入口");
  await release({ sender: { id: 99 } }, media.temporaryId);
  expect(existsSync(media.localPath)).toBe(true);
  const retained = join(state.dir, "retain.mp3");
  await writeFile(retained, bytes);
  await release({ sender: state.sender }, retained);
  expect(new Uint8Array(await readFile(retained))).toEqual(bytes);
  await release({ sender: state.sender }, media.temporaryId);
  expect(existsSync(media.localPath)).toBe(false);
  await release({ sender: state.sender }, media.temporaryId);
});

it("提取刚完成时取消仍会删除音频并关闭代理，错误不泄露代理令牌", async () => {
  vi.mocked(log.warn).mockClear();
  const controller = new AbortController();
  let extracted = "";
  state.extractAudio.mockImplementationOnce(async (_input, output) => {
    extracted = output;
    await writeFile(output, bytes);
    controller.abort();
  });
  await expect(
    cache.extractRemoteVideoAudio("https://cdn.test/v.mp4", { signal: controller.signal })
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(existsSync(extracted)).toBe(false);
  const { onlineVideoStreamService } = await import("../../services/online-video-stream");
  expect(onlineVideoStreamService.size).toBe(0);
  expect(log.warn).not.toHaveBeenCalled();
  state.extractAudio.mockRejectedValueOnce(
    new Error("http://127.0.0.1:24678/video-stream/secret/media")
  );
  await expect(cache.extractRemoteVideoAudio("https://cdn.test/v.mp4")).rejects.toMatchObject({
    code: "audioExtraction",
  });
  expect(vi.mocked(log.warn).mock.calls.flat()).toContainEqual(
    expect.objectContaining({ source: "remote" })
  );
  expect(JSON.stringify(vi.mocked(log.warn).mock.calls)).not.toContain("secret");
});

it("独立音轨下载截断后换线，备用线路续签后只将完整文件交给转码", async () => {
  state.call.mockImplementation(async ({ kind, options }) => {
    if (kind === "cacheKey") return "audio-only";
    if (options.purpose !== "audio") throw Error("unexpected video request");
    const candidate =
      options.refresh ?? (options.failed?.includes("primary") ? "backup" : "primary");
    const path = options.refresh === "backup" ? "renewed" : candidate;
    return {
      kind: "split",
      candidate,
      video: { url: "https://cdn.test/video" },
      audio: { url: "https://cdn.test/" + path, headers: { Referer: "https://site.test/" } },
    };
  });
  const requested: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    requested.push(path);
    if (path === "/primary")
      return new Response("partial", { headers: { "content-length": "20" } });
    if (path === "/backup") return new Response(null, { status: 403 });
    if (path !== "/renewed" || new Headers(init.headers).get("Referer") !== "https://site.test/")
      throw Error("unexpected media request");
    return new Response(bytes);
  });
  let raw = "";
  let downloaded: Uint8Array | undefined;
  state.extractAudio.mockImplementationOnce(async (input, output) => {
    raw = input;
    downloaded = new Uint8Array(await readFile(input));
    await writeFile(output, "transcoded");
  });
  const media = await cache.ensureOnlineVideoMedia(target);
  if (!media.temporary) throw Error("missing temporary audio");
  try {
    expect(requested).toEqual(["/primary", "/backup", "/renewed"]);
    expect(downloaded).toEqual(bytes);
    expect(await readFile(media.localPath, "utf8")).toBe("transcoded");
    expect(existsSync(raw)).toBe(false);
    expect(await cache.getOnlineVideoCacheStatus(target)).toBeNull();
  } finally {
    await cache.releaseOnlineVideoMedia(media.temporaryId);
  }
  expect(existsSync(media.localPath)).toBe(false);
});

it.each([false, true])(
  "音轨下载遇到重复候选或取消时停止，保留失败类型（取消 %s）",
  async cancelled => {
    const controller = new AbortController();
    vi.mocked(log.warn).mockClear();
    state.call.mockImplementation(async ({ kind }) =>
      kind === "cacheKey"
        ? "unavailable"
        : {
            kind: "stream",
            candidate: "only",
            mimeType: "audio/mp4",
            stream: { url: "https://cdn.test/audio?sign=secret" },
          }
    );
    const fetcher = vi.fn(async () => {
      if (cancelled) controller.abort();
      controller.signal.throwIfAborted();
      throw Error("network failure: secret");
    });
    vi.stubGlobal("fetch", fetcher);
    await expect(
      cache.ensureOnlineVideoMedia(target, { signal: controller.signal })
    ).rejects.toMatchObject(cancelled ? { name: "AbortError" } : { code: "audioDownload" });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(state.extractAudio).not.toHaveBeenCalled();
    if (cancelled) expect(log.warn).not.toHaveBeenCalled();
    expect(JSON.stringify(vi.mocked(log.warn).mock.calls)).not.toContain("secret");
  }
);

it("转码失败不重下，丢弃原始音轨和半成品，只保留脱敏诊断", async () => {
  vi.mocked(log.warn).mockClear();
  const fetcher = vi.fn(async () => new Response(bytes));
  vi.stubGlobal("fetch", fetcher);
  state.call.mockImplementation(request =>
    request.kind === "cacheKey"
      ? "audio-failure"
      : {
          kind: "stream",
          candidate: "main",
          mimeType: "audio/mp4; token=secret",
          stream: {
            url: "https://secret.bilivideo.com/secret?sign=secret",
            headers: { Cookie: "secret" },
          },
        }
  );
  state.extractAudio.mockImplementationOnce(async (input, output, _progress, _signal, options) => {
    await readFile(input);
    await writeFile(output, "partial");
    options.onFailureStderr("Invalid data found when processing input /secret");
    throw new Error("ffmpeg exited with code 1: secret");
  });
  await expect(cache.ensureOnlineVideoMedia(target)).rejects.toMatchObject({
    code: "audioExtraction",
  });
  expect(fetcher).toHaveBeenCalledTimes(1);
  const [input, output] = state.extractAudio.mock.calls[0];
  expect(existsSync(input)).toBe(false);
  expect(existsSync(output)).toBe(false);
  expect(vi.mocked(log.warn).mock.calls.flat()).toContainEqual(
    expect.objectContaining({
      providerId: target.providerId,
      sourceKind: "stream",
      mimeType: "audio/mp4",
      domain: "bilivideo.com",
      ffmpegExitCode: 1,
      reason: "invalid-data",
    })
  );
  expect(JSON.stringify(vi.mocked(log.warn).mock.calls)).not.toContain("secret");
});

it("窗口销毁会释放尚未交还的临时音频句柄", async () => {
  const owner = Object.assign(new EventEmitter(), { id: 191 });
  const media = await cache.extractRemoteVideoAudio("https://cdn.test/video.mp4", {
    owner: owner as never,
  });
  expect(existsSync(media.localPath)).toBe(true);
  owner.emit("destroyed");
  await vi.waitFor(() => expect(existsSync(media.localPath)).toBe(false));
});

it("双轨保存有一轨失败时停止另一轨，未完成的文件不能命中", async () => {
  state.call.mockImplementation(async request =>
    request.kind === "cacheKey"
      ? "unfinished"
      : {
          kind: "split",
          video: { url: "https://cdn.test/v" },
          audio: { url: "https://cdn.test/a" },
        }
  );
  let stopped = false;
  vi.stubGlobal("fetch", (url: string, { signal }: { signal: AbortSignal }) =>
    url.endsWith("/a")
      ? Promise.resolve(new Response(null, { status: 503 }))
      : new Promise<Response>((_, reject) =>
          signal.addEventListener(
            "abort",
            () => {
              stopped = true;
              reject(signal.reason);
            },
            { once: true }
          )
        )
  );
  await expect(cache.ensureOnlineVideo(target)).rejects.toThrow();
  expect(stopped).toBe(true);
  expect(await cache.getOnlineVideoCacheStatus(target)).toBeNull();
});

it("双轨会话只暴露本机地址，下载在途时仍能起播且不等待合并", async () => {
  const { onlineVideoStreamService } = await import("../../services/online-video-stream");
  let finish!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => {
    finish = resolve;
  });
  const fetcher = vi.fn(() => pending);
  vi.stubGlobal("fetch", fetcher);
  const track = {
    headers: { Referer: "https://private.invalid" },
    initialization: "0-199",
    indexRange: "200-255",
    bandwidth: 32000,
  };
  state.call.mockImplementation(async request => {
    if (request.kind === "cacheKey") return "paired";
    if (request.options?.purpose === "download")
      return { kind: "file", stream: { url: "https://cdn.test/offline.mp4" } };
    return {
      kind: "dash",
      duration: 24,
      canDownload: true,
      video: { ...track, url: "https://cdn.test/v", codecs: "avc1.4d401f" },
      audio: { ...track, url: "https://cdn.test/a", codecs: "mp4a.40.2" },
    };
  });
  const saving = cache.ensureOnlineVideo(target);
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
  try {
    const playback = await cache.openOnlineVideoPlayback(state.sender as never, target);
    if (!("manifest" in playback) || !playback.manifest || !playback.audioSessionId)
      throw Error("missing local DASH");
    expect(playback.manifest).not.toMatch(/cdn\.test|private\.invalid/);
    expect(playback.manifest).toContain(playback.sessionId);
    expect(playback.manifest).toContain(playback.audioSessionId);
    expect(await cache.getOnlineVideoCacheStatus(target)).toBeNull();
    onlineVideoStreamService.close(playback.sessionId);
    onlineVideoStreamService.close(playback.audioSessionId);
  } finally {
    finish(new Response(bytes));
    await saving;
  }
  expect(await cache.openOnlineVideoPlayback(state.sender as never, target)).toMatchObject({
    mode: "local",
    fileSize: 4,
  });
});
