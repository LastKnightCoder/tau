import { VideoCacheFailure } from "../../../shared/video-cache-failure";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { desktopLocaleSource } from "@/app/i18n/runtime";
import type { OnlineVideoCacheProgress } from "../../../shared/video-renderer";
import { useOnlineVideo } from "../useOnlineVideo";
import { VideoSourceLoader } from "@/components/VideoSourceLoader";
const wire = vi.hoisted(() => ({
  available: true,
  qualities: vi.fn(
    async () => [] as { ref: { id: string; level: number }; label: string; current?: boolean }[]
  ),
  ensure: vi.fn(),
  close: vi.fn(async () => undefined),
  convert: vi.fn(async (src: string) => src),
}));
vi.mock("@/commands/plugin-video", () => ({ callPluginVideo: wire.qualities }));
vi.mock("@/commands", () => ({ convertFileSrc: wire.convert }));
vi.mock("@/commands/online-video-cache", () => ({
  openOnlineVideoPlayback: wire.ensure,
  closeOnlineVideoStream: wire.close,
}));
vi.mock("@/hooks/useVideoProviders", () => ({
  useVideoProviders: () => ({ ready: true, providers: wire.available ? [{ id: "bilibili" }] : [] }),
}));
let root: Root | undefined;
let host: HTMLDivElement | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  desktopLocaleSource.setLocale("zh-CN");
  wire.available = true;
  vi.clearAllMocks();
});
it("画质只随当前播放器切换，当前缓存按所选引用读取，重新打开恢复原始引用", async () => {
  const meta = { type: "bilibili", id: "episode-1", level: 1 };
  const items = [
    { label: "HD", ref: { id: meta.id, level: 1 }, current: true },
    { label: "SD", ref: { id: meta.id, level: 2 } },
  ];
  wire.qualities.mockResolvedValueOnce(items).mockResolvedValueOnce(items);
  wire.ensure.mockImplementation(async target => ({
    mode: "local",
    localPath: "cached-" + target.ref.level,
  }));
  let state!: ReturnType<typeof useOnlineVideo>;
  function View() {
    state = useOnlineVideo(meta);
    return null;
  }
  host = document.createElement("div");
  root = createRoot(host);
  await act(async () => root?.render(<View />));
  const video = document.createElement("video");
  video.currentTime = 67.25;
  video.pause = vi.fn();
  if (!state.videoQuality) throw new Error("missing choices");
  await act(async () => state.videoQuality?.select(1, video));
  expect(state.videoUrl).toEqual("cached-2");
  expect(state.playbackRef).toEqual({ id: meta.id, level: 2 });
  const next = document.createElement("video");
  Object.defineProperty(next, "readyState", { value: 4 });
  await act(async () => {
    state.videoQuality?.restore(next);
    state.videoQuality?.ready(next);
  });
  expect(next.currentTime).toEqual(67.25);
  expect(state.videoQuality?.current).toBe(1);
  await act(async () => root?.render(null));
  await act(async () => root?.render(<View />));
  expect(state.videoUrl).toEqual("cached-1");
  expect(meta.level).toBe(1);
});
it("原画质无权限时允许直接改选唯一可用档位，失败的第一条线路先在同档重试", async () => {
  const meta = { type: "bilibili", id: "episode-1", level: 3 };
  wire.qualities.mockResolvedValueOnce([{ label: "SD", ref: { id: meta.id, level: 1 } }]);
  wire.ensure.mockImplementation(async target => {
    if (target.ref.level === 3) throw new Error("unavailable");
    const line = target.playback.failed.includes("first") ? "backup" : "first";
    return { mode: "stream", sessionId: line, url: "https://video.test/" + line, candidate: line };
  });
  let state!: ReturnType<typeof useOnlineVideo>;
  function View() {
    state = useOnlineVideo(meta);
    return null;
  }
  host = document.createElement("div");
  root = createRoot(host);
  await act(async () => root?.render(<View />));
  expect(state.error).not.toBeNull();
  await act(async () => state.videoQuality?.select(0));
  expect(state.videoUrl).toBe("https://video.test/first");
  const video = document.createElement("video");
  video.currentTime = 32;
  Object.defineProperty(video, "readyState", { value: 4 });
  const original = state.videoQuality;
  if (!original) throw new Error("missing quality control");
  await act(async () => original.failed(video));
  expect(state.videoUrl).toBe("https://video.test/backup");
  video.currentTime = 0;
  await act(async () => {
    original.failed(video);
    state.videoQuality?.restore(video);
    state.videoQuality?.ready(video);
  });
  expect(video.currentTime).toBe(32);
  expect(state.videoQuality?.current).toBe(0);
  expect(state.playback).toMatchObject({ failed: ["first"], refresh: "backup" });
});
it("原进度元数据透传并清除后续未知消息前的旧code，换语不重新取源", async () => {
  let report!: (value: OnlineVideoCacheProgress) => void;
  let finish!: (value: {
    mode: "local";
    localPath: string;
    fileSize: number;
    cached: boolean;
  }) => void;
  let signal!: AbortSignal;
  wire.ensure.mockImplementation((_target, options) => {
    report = options.onProgress;
    signal = options.signal;
    return new Promise(resolve => {
      finish = resolve;
    });
  });
  const meta = { type: "bilibili", bvid: "raw-bvid", cid: "raw-cid", title: "用户来源名" };
  let source!: ReturnType<typeof useOnlineVideo>;
  function View() {
    source = useOnlineVideo(meta);
    return (
      <VideoSourceLoader
        loading={source.loading}
        error={source.error}
        streamProgress={source.streamProgress}
        tips={[]}
      />
    );
  }
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(<View />));
  const packet: OnlineVideoCacheProgress = {
    requestId: "raw-request",
    stage: "downloading",
    message: "原始主进程文本",
    percent: 50,
    code: "video.tracks.downloading",
    params: { retained: true },
    videoDownloaded: 5,
    videoTotal: 10,
    audioDownloaded: 2,
    audioTotal: 4,
  };
  await act(async () => report(packet));
  expect(source.streamProgress).toMatchObject(packet);
  const original = host.textContent;
  const bars = [...host.querySelectorAll('[role="progressbar"]')];
  await act(async () => desktopLocaleSource.setLocale("en-US"));
  expect(host.textContent).not.toBe(original);
  expect([...host.querySelectorAll('[role="progressbar"]')]).toEqual(bars);
  expect(wire.ensure).toHaveBeenCalledTimes(1);
  expect(signal.aborted).toBe(false);
  const unknown = {
    requestId: "raw-request",
    stage: "downloading" as const,
    message: "提供方自定义进度",
    percent: 60,
  };
  await act(async () => report(unknown));
  expect(source.streamProgress?.code).toBeUndefined();
  expect(source.streamProgress?.params).toBeUndefined();
  expect(host.textContent).toContain(unknown.message);
  await act(async () => desktopLocaleSource.setLocale("zh-TW"));
  expect(host.textContent).toContain(unknown.message);
  expect(wire.ensure).toHaveBeenCalledTimes(1);
  await act(async () =>
    finish({ mode: "local", localPath: "/raw/video.mp4", fileSize: 10, cached: false })
  );
  expect(source.videoUrl).toBe("/raw/video.mp4");
  expect(source.mode).toBe("local");
  expect(wire.convert).toHaveBeenCalledTimes(1);
});

it("流式播放源直接返回本机代理地址不经 convertFileSrc，卸载时释放会话", async () => {
  wire.ensure.mockResolvedValueOnce({
    mode: "hls",
    url: "http://127.0.0.1:24678/video-stream/tok/index.m3u8",
    sessionId: "stream-session-1",
  });
  const meta = { type: "bilibili", bvid: "raw-stream", cid: "1" };
  let source!: ReturnType<typeof useOnlineVideo>;
  function View() {
    source = useOnlineVideo(meta);
    return null;
  }
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(<View />));
  expect(source.videoUrl).toBe("http://127.0.0.1:24678/video-stream/tok/index.m3u8");
  expect(source.mode).toBe("hls");
  expect(source.loading).toBe(false);
  expect(wire.convert).not.toHaveBeenCalled();
  await act(async () => root?.unmount());
  root = undefined;
  expect(wire.close).toHaveBeenCalledWith("stream-session-1");
});

it("缺少提供方事实随语言投影，启用后的未知同文字服务错误保原诊断且不重试", async () => {
  wire.available = false;
  const meta = { type: "bilibili", bvid: "raw-id", cid: "raw-cid" };
  let state!: ReturnType<typeof useOnlineVideo>;
  function View() {
    state = useOnlineVideo(meta);
    return <span>{state.error}</span>;
  }
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(<View />));
  const initial = state.error;
  expect(state.loading).toBe(false);
  expect(wire.ensure).not.toHaveBeenCalled();
  await act(async () => desktopLocaleSource.setLocale("en-US"));
  expect(state.error).not.toBe(initial);
  expect(state.error).toContain("bilibili");
  expect(wire.ensure).not.toHaveBeenCalled();
  const unknown = new Error(initial ?? "provider diagnostic");
  wire.available = true;
  wire.ensure.mockRejectedValueOnce(unknown);
  await act(async () => root?.render(<View />));
  expect(state.error).toBe(unknown.message);
  expect(wire.ensure).toHaveBeenCalledTimes(1);
  await act(async () => desktopLocaleSource.setLocale("zh-TW"));
  expect(state.error).toBe(unknown.message);
  expect(wire.ensure).toHaveBeenCalledTimes(1);
});

it("已知native下载失败换语仅投影现有错误，不重取源或改变原诊断", async () => {
  const failure = new VideoCacheFailure("http", { status: 503 });
  const original = failure.message;
  wire.ensure.mockRejectedValueOnce(failure);
  const meta = { type: "bilibili", bvid: "raw-native", cid: "raw-cid" };
  let state!: ReturnType<typeof useOnlineVideo>;
  function View() {
    state = useOnlineVideo(meta);
    return <span>{state.error}</span>;
  }
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(<View />));
  await act(async () => desktopLocaleSource.setLocale("en-US"));
  expect(state.error).not.toBe(original);
  expect(state.error).toContain("503");
  const english = state.error;
  await act(async () => desktopLocaleSource.setLocale("zh-TW"));
  expect(state.error).not.toBe(english);
  expect(wire.ensure).toHaveBeenCalledTimes(1);
  expect(failure.message).toBe(original);
  expect(failure.params.status).toBe(503);
  expect(wire.convert).not.toHaveBeenCalled();
});
