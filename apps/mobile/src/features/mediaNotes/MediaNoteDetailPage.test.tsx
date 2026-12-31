import { webcrypto } from "node:crypto";
import { transferableAbortController } from "node:util";
import { definePlugin } from "@tau/plugins";
import { createMemoryStorage } from "@tau/plugins/host";
import { createPluginEnvironmentStore } from "@tau/plugins/environment-host";
import { MobilePluginRuntime } from "../../app/plugins/runtime";
import { MobilePluginsContext } from "../../app/plugins/context";
import { version as appVersion } from "../../../package.json";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, it, expect, vi } from "vitest";
import { setActiveDatabase, replaceLocalLibrary } from "../../services/database-runtime";
import { mobileTranslator } from "../../services/i18n";
import {
  getMediaNoteDetail,
  openMediaStream,
  type PlaybackStream,
} from "../../services/mediaNotes";
import { MediaTranscriptView } from "./components/MediaTranscriptView";
import { mediaT } from "./i18n";
import { MediaNoteDetailPage } from "./MediaNoteDetailPage";

const ipc = vi.hoisted(() =>
  vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>()
);
vi.mock("@tauri-apps/api/core", async importOriginal => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  invoke: ipc,
}));
vi.mock("./components/MediaNoteEditor", () => ({ MediaNoteEditor: () => null }));
vi.mock("./components/MediaMetaSheet", () => ({
  MediaMetaSheet: () => null,
  MediaDetailMetaPill: () => null,
}));

type RefreshEvent = { payload: { sessionId: string; requestId: string } };
const events = vi.hoisted(() => new Set<(event: RefreshEvent) => void>());
vi.mock("@tauri-apps/api/event", async importOriginal => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/event")>()),
  listen: async (name: string, fn: (event: RefreshEvent) => void) => {
    if (name === "media_stream_refresh_requested") events.add(fn);
    return () => events.delete(fn);
  },
}));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  setActiveDatabase("");
  ipc.mockReset();
});

it("转录普通滚动不进入选段，长按后反向扩选提问取首句时间且不跳播", async () => {
  vi.useFakeTimers();
  const rootNode = document.createElement("div");
  const root = createRoot(rootNode);
  const seek = vi.fn(),
    ask = vi.fn();
  const segments = [
    { start: 1500, end: 4000, text: "第一句" },
    { start: 4000, end: 7000, text: "第二句" },
    { start: 7000, end: 8000, text: "第三句" },
  ];
  const pointer = (element: HTMLElement, type: string, y = 10) =>
    element.dispatchEvent(new MouseEvent(type, { bubbles: true, clientY: y }));
  try {
    await act(async () =>
      root.render(
        <MediaTranscriptView
          transcript=""
          hasTranscript
          segments={segments}
          speakers={{}}
          currentTimeMs={0}
          canFetchCaptions={false}
          onImportTranscript={async () => undefined}
          onSeek={seek}
          onAsk={ask}
        />
      )
    );
    const [first, , last] = Array.from(rootNode.querySelectorAll("p"));
    act(() => {
      pointer(first, "pointerdown");
      pointer(first, "pointermove", 60);
      vi.runOnlyPendingTimers();
      pointer(first, "pointercancel");
      last.click();
    });
    expect(seek).toHaveBeenCalledWith(7);
    seek.mockClear();
    act(() => {
      pointer(last, "pointerdown");
      vi.runOnlyPendingTimers();
    });
    act(() => {
      pointer(last, "pointerup");
      last.click();
    });
    act(() => first.click());
    const action = Array.from(rootNode.querySelectorAll("button")).find(
      button => button.textContent === mediaT("ai.ask")
    );
    if (!action) throw new Error("选段未出现提问操作");
    act(() => action.click());
    expect(ask).toHaveBeenCalledWith("第一句\n第二句\n第三句", 1.5);
    expect(seek).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
  }
});

it("空闲挂载和详情刷新不写进度，暂停只提交实际播放的位置", async () => {
  setActiveDatabase("library");
  vi.useFakeTimers();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  const root = createRoot(container);
  const writes: unknown[] = [];
  const reads: unknown[] = [];
  ipc.mockImplementation(async (cmd, args) => {
    if (cmd === "database_generation") return "generation";
    if (cmd === "media_note_get") {
      reads.push(JSON.parse(JSON.stringify(args?.context)));
      return {
        revision: { sourceHash: "x" },
        entry: {
          id: 1,
          kind: "audio",
          key: "audio:1",
          createTime: 1,
          title: "episode",
          sourceKind: "remote",
          sourcePath: "https://example.org/a.mp3",
          lastPositionMs: 0,
          durationMs: 60000,
          tags: [],
        },
        noteItems: [{ id: 2, contentId: 3 }],
      };
    }
    if (cmd === "prepare_content_entity_reference")
      return { sourceId: "library", kind: "audio-note", entityId: "episode" };
    if (cmd === "media_note_record_progress") {
      writes.push(args?.payload);
      return { watchStatus: "watching", lastPositionMs: 12345, autoCompleted: false };
    }
  });
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <MediaNoteDetailPage kind="audio" id={1} onBack={() => {}} onOpenProject={() => {}} />
        </QueryClientProvider>
      )
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(container.querySelector("audio")).not.toBeNull();
    await act(async () => {
      await client.invalidateQueries();
    });
    expect(reads[0]).toEqual({ database: "library", generation: "generation" });
    expect(writes).toEqual([]);
    const player = container.querySelector("audio")!;
    Object.defineProperty(player, "paused", { value: false });
    player.currentTime = 12.345;
    await act(async () => {
      player.dispatchEvent(new Event("timeupdate"));
      player.dispatchEvent(new Event("pause"));
    });
  } finally {
    await act(async () => root.unmount());
    client.clear();
    vi.useRealTimers();
  }
  expect(writes).toEqual([expect.objectContaining({ positionMs: 12345, autoComplete: true })]);
});

it.each([
  ["video", "继续播放"],
  ["audio", "继续播放"],
  ["audio", "切换资料库"],
] as const)(
  "%s 失效后更换直链，只有原资料库的可播放候选能提交并续播（%s）",
  async (kind, scenario) => {
    setActiveDatabase("library");
    vi.useFakeTimers();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    const original = "https://example.org/old";
    const candidate =
      kind === "audio"
        ? "http://192.168.1.9/Lesson.mp3?sig=a%2Bb&part=2"
        : "https://example.org/Lesson?sig=a%2Bb&part=2";
    let sourcePath = original;
    const writes: unknown[] = [];
    const positions: unknown[] = [];
    const sessions = new Map<string, string>();
    let counter = 0;
    ipc.mockImplementation(async (cmd, args) => {
      if (cmd === "database_generation") return "generation";
      if (cmd === "prepare_content_entity_reference")
        return { sourceId: "library", kind: kind + "-note", entityId: "lesson" };
      if (cmd === "media_note_get")
        return {
          revision: { sourceHash: sourcePath === original ? "old" : "new" },
          entry: {
            id: 7,
            kind,
            key: kind + ":7",
            createTime: 34,
            title: "lesson",
            sourceKind: "remote",
            sourcePath,
            lastPositionMs: 18000,
            durationMs: 60000,
            tags: [],
          },
          metaInfo: { type: "remote", url: sourcePath },
          noteItems: [{ id: 2, contentId: 3 }],
        };
      if (cmd === "media_stream_open") {
        const sessionId = String(++counter);
        sessions.set(sessionId, (args as { payload: { url: string } }).payload.url);
        return {
          sessionId,
          mode: "stream",
          url: "http://127.0.0.1:3000/video-stream/" + sessionId + "/media",
        };
      }
      if (cmd === "media_stream_close") sessions.delete(String(args?.sessionId));
      if (cmd === "media_note_record_progress") {
        positions.push(args?.payload);
        return { watchStatus: "watching", lastPositionMs: 24000, durationMs: 60000 };
      }
      if (cmd === "media_note_relink_remote") {
        writes.push(args);
        sourcePath = (args as { payload: { url: string } }).payload.url;
      }
    });
    const click = async (label: string) => {
      const button = [...document.querySelectorAll("button")].find(
        b => b.textContent?.trim() === label
      );
      if (!button) throw new Error("缺少操作 " + label);
      await act(async () => button.click());
    };
    const getMedia = (parent: ParentNode) => {
      const element = parent.querySelector<HTMLMediaElement>(kind);
      if (!element) throw new Error("未找到播放元素");
      return element;
    };
    const open = async () => {
      await click(mediaT("relink.action"));
      const input = document.querySelector<HTMLInputElement>('input[type="url"]');
      if (!input) throw new Error("未找到媒体直链输入框");
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
          input,
          candidate
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await click(mediaT("relink.confirm"));
      const probe = getMedia(document);
      if (kind === "audio") {
        expect(probe.src).toBe(candidate);
        expect(counter).toBe(0);
      } else expect([...sessions.values()]).toContain(candidate);
      return probe;
    };
    const load = vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => undefined);
    try {
      await act(async () =>
        root.render(
          <QueryClientProvider client={client}>
            <MediaNoteDetailPage kind={kind} id={7} onBack={vi.fn()} onOpenProject={vi.fn()} />
          </QueryClientProvider>
        )
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      const player = getMedia(container);
      if (kind === "video") {
        await act(async () => player.dispatchEvent(new Event("loadedmetadata")));
        Object.defineProperty(player, "paused", { value: false });
        player.currentTime = 24;
        await act(async () => player.dispatchEvent(new Event("timeupdate")));
      }
      await act(async () => player.dispatchEvent(new Event("error")));
      const before = positions.slice();
      const abandoned = await open();
      await click(mobileTranslator.t("common.cancel"));
      if (kind === "audio") expect(abandoned.src).toBe("");
      await act(async () => {
        abandoned.dispatchEvent(new Event("canplay"));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(sessions.size).toBe(0);
      const failed = await open();
      await act(async () =>
        failed.dispatchEvent(new Event(kind === "video" ? "canplay" : "error"))
      );
      expect(sessions.size).toBe(0);
      expect(writes).toEqual([]);
      if (kind === "audio") {
        await click(mediaT("relink.confirm"));
        const timedOut = getMedia(document);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(31000);
        });
        expect(timedOut.src).toBe("");
        await act(async () => timedOut.dispatchEvent(new Event("canplay")));
        expect(writes).toEqual([]);
        expect(sourcePath).toBe(original);
      }
      await click(mediaT("relink.confirm"));
      const probe = getMedia(document);
      await act(async () => probe.dispatchEvent(new Event("loadedmetadata")));
      expect(writes).toEqual([]);
      if (kind === "video") Object.defineProperty(probe, "videoWidth", { value: 640 });
      if (scenario === "切换资料库") setActiveDatabase("other");
      await act(async () => probe.dispatchEvent(new Event("canplay")));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(positions).toEqual(before);
      if (kind === "audio") expect(counter).toBe(0);
      if (scenario === "切换资料库") {
        expect(writes).toEqual([]);
        return;
      }
      expect(writes).toEqual([
        {
          context: { database: "library", generation: "generation" },
          payload: { kind, id: 7, createTime: 34, expectedUrl: original, url: candidate },
        },
      ]);
      const next = getMedia(container);
      await act(async () => next.dispatchEvent(new Event("loadedmetadata")));
      expect(next.currentTime).toBe(kind === "video" ? 24 : 18);
      if (kind === "audio") expect(next.src).toBe(candidate);
      else expect([...sessions.values()]).toEqual([candidate]);
    } finally {
      await act(async () => root.unmount());
      load.mockRestore();
      container.remove();
      client.clear();
      expect(sessions.size).toBe(0);
    }
  }
);

it("切库等待在途 IPC 并拒绝原库的迟到详情", async () => {
  setActiveDatabase("old");
  let resolve!: () => void;
  const ready = new Promise<void>(done => {
    resolve = done;
  });
  let started!: () => void;
  const entered = new Promise<void>(done => {
    started = done;
  });
  ipc.mockImplementation(async cmd => {
    if (cmd === "database_generation") return "generation";
    started();
    await ready;
    return {};
  });
  const reading = getMediaNoteDetail({ kind: "video", id: 1 });
  await entered;
  let replaced = false;
  const replacement = replaceLocalLibrary("old", async () => {
    replaced = true;
    setActiveDatabase("new");
  });
  expect(replaced).toBe(false);
  const stale = expect(reading).rejects.toThrow("DATABASE_REPLACED");
  resolve();
  await Promise.all([stale, replacement]);
  expect(replaced).toBe(true);
});

it.each([
  ["video", "hls", true],
  ["video", "stream", true],
  ["audio", "stream", true],
  ["video", "hls", false],
] as const)(
  "%s 的 %s 经本机代理逐跳校验，支持续签与前台恢复 (附带鉴权或有效期=%s)",
  async (kind, mode, protectedStream) => {
    const controller = transferableAbortController();
    vi.stubGlobal("AbortController", controller.constructor);
    vi.stubGlobal("AbortSignal", controller.signal.constructor);
    vi.stubGlobal("crypto", webcrypto);
    vi.useFakeTimers();
    setActiveDatabase("library");
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const container = document.createElement("div");
    const root = createRoot(container);
    const runtime = new MobilePluginRuntime(
      createPluginEnvironmentStore({
        platform: "ios",
        input: { coarsePointer: true, finePointer: false },
      }),
      createMemoryStorage(),
      "library",
      { push: vi.fn() },
      appVersion
    );
    const id = "fixture.stream";
    const suffix = mode === "hls" ? "master.m3u8" : "media";
    const upstream = "https://example.org/" + suffix;
    let revision = 0;
    const url = () => upstream + "?v=" + ++revision;
    runtime.host.registerTrusted(
      definePlugin({
        id,
        name: "Stream",
        version: "1.0.0",
        create: () => ({
          activate(context) {
            context.video.register({
              id,
              name: "Video",
              picker: () => null,
              create: () => ({
                cacheKey: ref => String(ref.level ?? 1),
                async getQualities(ref) {
                  return [
                    { label: "HD", current: true, ref: { ...ref, level: 1 } },
                    { label: "SD", ref: { ...ref, level: 2 } },
                  ];
                },
                async getPlayback(ref) {
                  if (ref.level === 2)
                    return { kind: "stream", stream: { url: "https://example.org/alternate.mp4" } };
                  const stream = {
                    url: url(),
                    headers: protectedStream ? { Referer: "https://example.org/" } : undefined,
                  };
                  return mode === "hls"
                    ? { kind: "hls", stream }
                    : { kind: "stream", stream, expiresAt: 123456789 };
                },
              }),
            });
            context.audio.register({
              id,
              name: "Audio",
              picker: () => null,
              create: () => ({
                async getPlayback() {
                  return { url: url(), mimeType: "audio/mpeg", expiresAt: 123456789 };
                },
              }),
            });
          },
        }),
      })
    );
    const closed: string[] = [];
    const replies: unknown[] = [];
    const opened: unknown[] = [];
    const proxy = (sessionId: string) =>
      "http://127.0.0.1:3000/video-stream/" + sessionId + "/" + suffix;
    ipc.mockImplementation(async (cmd, args) => {
      switch (cmd) {
        case "database_generation":
          return "generation";
        case "media_note_get":
          return {
            revision: { sourceHash: "original" },
            entry: {
              kind,
              key: kind + ":1",
              id: 1,
              title: "media",
              sourceKind: "plugin",
              sourcePath: "",
              lastPositionMs: 0,
              durationMs: 60000,
              tags: [],
            },
            metaInfo: { type: id, episode: "item" },
            noteItems: [{ id: 1, contentId: 5 }],
          };
        case "prepare_content_entity_reference":
          return { sourceId: "library", kind: kind + "-note", entityId: "media" };
        case "media_stream_open": {
          opened.push(args?.payload);
          const sessionId = "s" + opened.length;
          return { sessionId, mode, url: proxy(sessionId) };
        }
        case "media_stream_health":
          return false;
        case "media_stream_close":
          closed.push(String(args?.sessionId));
          break;
        case "media_stream_resolve_refresh":
          replies.push(args?.payload);
          break;
        case "media_cache_prepare":
          throw new Error("unexpected download");
      }
    });
    try {
      await runtime.host.enable(id);
      await act(async () =>
        root.render(
          <MobilePluginsContext.Provider value={runtime}>
            <QueryClientProvider client={client}>
              <MediaNoteDetailPage kind={kind} id={1} onBack={() => {}} onOpenProject={() => {}} />
            </QueryClientProvider>
          </MobilePluginsContext.Provider>
        )
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      const player = container.querySelector<HTMLMediaElement>(kind)!;
      expect(player.src).toBe(proxy("s1"));
      expect(opened[0]).toMatchObject({
        kind: mode,
        url: upstream + "?v=1",
        refreshable: true,
        ...(kind === "audio"
          ? { expiresAt: 123456789 }
          : { headers: protectedStream ? { Referer: "https://example.org/" } : undefined }),
      });
      await act(async () => {
        for (const deliver of events) deliver({ payload: { sessionId: "s1", requestId: "r" } });
      });
      expect(replies).toEqual([
        expect.objectContaining({
          sessionId: "s1",
          requestId: "r",
          ok: true,
          url: upstream + "?v=2",
        }),
      ]);
      await act(async () => {
        player.dispatchEvent(new Event("loadedmetadata"));
        player.currentTime = 18.25;
        window.dispatchEvent(new Event("pagehide"));
        window.dispatchEvent(new Event("pageshow"));
      });
      expect(closed).toEqual(["s1"]);
      const resumed = container.querySelector<HTMLMediaElement>(kind)!;
      expect(resumed.src).toBe(proxy("s2"));
      await act(async () => resumed.dispatchEvent(new Event("loadedmetadata")));
      expect(resumed.currentTime).toBe(18.25);
      if (kind === "video" && mode === "stream") {
        const trigger = container.querySelector<HTMLButtonElement>(
          'button[aria-haspopup="listbox"]'
        );
        if (!trigger) throw Error("missing quality selector");
        vi.spyOn(resumed, "pause").mockImplementation(() => undefined);
        const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
        try {
          await act(async () => trigger.click());
          const options = container.querySelectorAll<HTMLButtonElement>('button[role="option"]');
          await act(async () => options[1].click());
          expect(opened[2]).toMatchObject({ url: "https://example.org/alternate.mp4" });
          const alternate = container.querySelector("video");
          if (!alternate) throw Error("missing switched player");
          await act(async () => {
            alternate.dispatchEvent(new Event("loadedmetadata"));
          });
          expect(alternate.currentTime).toBe(18.25);
          expect(play).not.toHaveBeenCalled();
        } finally {
          play.mockRestore();
        }
      }
    } finally {
      await act(async () => root.unmount());
      client.clear();
      await runtime.dispose();
    }
    expect(closed).toEqual(
      kind === "video" && mode === "stream" ? ["s1", "s2", "s3"] : ["s1", "s2"]
    );
    expect(events.size).toBe(0);
  }
);

it("并行会话共用监听，取消时立即拒绝续签且迟到结果不覆盖其他会话", async () => {
  setActiveDatabase("library");
  const context = { database: "library", generation: "generation", version: 0 };
  const original: PlaybackStream = { kind: "stream", url: "https://example.org/original" };
  const first = new AbortController(),
    second = new AbortController();
  let resolve!: (value: PlaybackStream) => void;
  const pending = new Promise<PlaybackStream>(done => {
    resolve = done;
  });
  const replies: unknown[] = [];
  let counter = 0;
  ipc.mockImplementation(async (cmd, args) => {
    if (cmd === "media_stream_open")
      return {
        sessionId: String(++counter),
        mode: "stream",
        url: "http://127.0.0.1:4000/video-stream/" + counter + "/media",
      };
    if (cmd === "media_stream_resolve_refresh") replies.push(args?.payload);
  });
  try {
    const [a, b] = await Promise.all([
      openMediaStream(original, context, first.signal, () => pending),
      openMediaStream(original, context, second.signal, async () => ({
        ...original,
        url: "https://example.org/second",
      })),
    ]);
    expect(events.size).toBe(1);
    for (const deliver of events)
      deliver({ payload: { sessionId: a.sessionId, requestId: "first" } });
    first.abort();
    expect(replies).toEqual([{ sessionId: a.sessionId, requestId: "first", ok: false }]);
    resolve({ ...original, url: "https://example.org/late" });
    for (const deliver of events)
      deliver({ payload: { sessionId: b.sessionId, requestId: "second" } });
    await pending;
    expect(replies).toEqual([
      { sessionId: a.sessionId, requestId: "first", ok: false },
      expect.objectContaining({
        sessionId: b.sessionId,
        requestId: "second",
        ok: true,
        url: "https://example.org/second",
      }),
    ]);
  } finally {
    first.abort();
    second.abort();
  }
  expect(events.size).toBe(0);
});

it("视频手势区分长按、调音量和横滑定位，只有轻点切换播放", async () => {
  setActiveDatabase("library");
  vi.useFakeTimers();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement("div");
  const root = createRoot(container);
  ipc.mockImplementation(async cmd => {
    if (cmd === "database_generation") return "generation";
    if (cmd === "media_note_get") {
      return {
        revision: { sourceHash: "v" },
        entry: {
          id: 9,
          kind: "video",
          key: "video:9",
          createTime: 1,
          title: "fractal",
          sourceKind: "remote",
          sourcePath: "https://example.org/v.mp4",
          lastPositionMs: 0,
          durationMs: 20000,
          tags: [],
        },
        noteItems: [{ id: 1, contentId: 2, title: "课堂笔记" }],
      };
    }
    if (cmd === "media_stream_open")
      return {
        sessionId: "direct",
        mode: "stream",
        url: "http://127.0.0.1:3000/video-stream/direct/media",
      };
    if (cmd === "prepare_content_entity_reference")
      return { sourceId: "library", kind: "video-note", entityId: "fractal" };
    if (cmd === "media_note_record_progress")
      return { watchStatus: "watching", autoCompleted: false };
  });

  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <MediaNoteDetailPage kind="video" id={9} onBack={() => {}} onOpenProject={() => {}} />
        </QueryClientProvider>
      )
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    const video = container.querySelector("video")!;
    const stage = video.parentElement!;
    let paused = false;
    Object.defineProperty(video, "paused", { get: () => paused, configurable: true });
    const playSpy = vi.spyOn(video, "play").mockImplementation(async () => {
      paused = false;
    });
    const pauseSpy = vi.spyOn(video, "pause").mockImplementation(() => {
      paused = true;
    });
    vi.spyOn(stage, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 375,
      height: 200,
      right: 375,
      bottom: 200,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const firePointer = (type: string, init: Partial<PointerEventInit>) => {
      const event = new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        button: 0,
        clientX: init.clientX ?? 100,
        clientY: init.clientY ?? 100,
      });
      Object.defineProperty(event, "pointerId", { value: init.pointerId ?? 1 });
      Object.defineProperty(event, "isPrimary", { value: true });
      stage.dispatchEvent(event);
    };

    // 1. 长按触发 2x，松手后恢复 1x，即使紧跟 click 也不暂停
    await act(async () => {
      firePointer("pointerdown", { pointerId: 1, clientX: 120, clientY: 100 });
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(video.playbackRate).toBe(2);
    expect(container.textContent).toContain("2x");

    await act(async () => {
      firePointer("pointerup", { pointerId: 1, clientX: 120, clientY: 100 });
      video.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(video.playbackRate).toBe(1);
    expect(pauseSpy).not.toHaveBeenCalled();

    // 2. 向下滑动调低音量，松手不暂停
    await act(async () => {
      firePointer("pointerdown", { pointerId: 2, clientX: 120, clientY: 50 });
      firePointer("pointermove", { pointerId: 2, clientX: 120, clientY: 125 });
    });
    expect(video.volume).toBeCloseTo(0.5, 1);
    expect(container.textContent).toContain("50%");

    await act(async () => {
      firePointer("pointerup", { pointerId: 2, clientX: 120, clientY: 125 });
      video.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(pauseSpy).not.toHaveBeenCalled();

    // 3. 轻点画面正常切换暂停
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
      firePointer("pointerdown", { pointerId: 3, clientX: 120, clientY: 100 });
      firePointer("pointerup", { pointerId: 3, clientX: 120, clientY: 100 });
    });
    expect(pauseSpy).toHaveBeenCalledTimes(1);
    expect(playSpy).not.toHaveBeenCalled();

    // 横滑锁定方向后，即使手指偏离水平方向也不能切到音量或触发播放。
    Object.defineProperty(video, "readyState", { value: HTMLMediaElement.HAVE_CURRENT_DATA });
    video.currentTime = 10;
    const volume = video.volume;
    await act(async () => {
      firePointer("pointerdown", { clientX: 150 });
      firePointer("pointermove", { clientX: 200 });
      firePointer("pointermove", { clientX: 200, clientY: 175 });
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(video.currentTime).toBe(10);
    expect(video.volume).toBe(volume);
    await act(async () => {
      firePointer("pointerup", { clientX: 200, clientY: 175 });
      video.click();
    });
    const advanced = video.currentTime;
    expect(advanced).toBeGreaterThan(10);
    expect(advanced).toBeLessThan(20);
    expect(video.paused).toBe(true);

    // 进出全屏不能重建视频，否则会丢失横滑刚定位的帧和播放状态。
    const fullscreenButton = container.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    await act(async () => fullscreenButton.click());
    expect(fullscreenButton.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector("video")?.currentTime).toBe(advanced);
    expect(video.paused).toBe(true);

    paused = false;
    await act(async () => video.dispatchEvent(new Event("play")));
    await act(async () => vi.advanceTimersByTimeAsync(4000));
    expect(fullscreenButton.closest("[inert]")).not.toBeNull();
    await act(async () => {
      firePointer("pointerdown", {});
      firePointer("pointerup", {});
    });
    expect(fullscreenButton.closest("[inert]")).toBeNull();
    expect(video.paused).toBe(false);
    await act(async () => fullscreenButton.click());
    expect(fullscreenButton.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector("video")).toBe(video);
    expect(video.currentTime).toBe(advanced);

    await act(async () => {
      firePointer("pointerdown", { clientX: 350 });
      firePointer("pointermove", { clientX: 30 });
      firePointer("pointercancel", { clientX: 30 });
    });
    expect(video.currentTime).toBe(advanced);
    await act(async () => {
      firePointer("pointerdown", { clientX: 350 });
      firePointer("pointermove", { clientX: 30 });
      firePointer("pointerup", { clientX: 30 });
      video.click();
    });
    expect(video.currentTime).toBe(0);
    expect(video.paused).toBe(false);

    // 系统还没转向时，全屏首帧就要按横版画面的坐标处理手势。
    vi.stubGlobal("innerWidth", 375);
    vi.stubGlobal("innerHeight", 800);
    vi.stubGlobal("screen", { width: 375, height: 800 });
    Object.defineProperties(video, { videoWidth: { value: 640 }, videoHeight: { value: 360 } });
    await act(async () => video.dispatchEvent(new Event("loadedmetadata")));
    await act(async () => fullscreenButton.click());
    await act(async () => {
      firePointer("pointerdown", { clientY: 40 });
      firePointer("pointermove", { clientY: 130 });
      firePointer("pointerup", { clientY: 130 });
    });
    expect(video.currentTime).toBeGreaterThan(0);
    expect(video.volume).toBe(volume);

    // 系统接管横屏后，同一快进手势恢复沿窗口的横轴。
    const beforeResize = video.currentTime;
    vi.stubGlobal("innerWidth", 800);
    vi.stubGlobal("innerHeight", 375);
    vi.stubGlobal("screen", { width: 800, height: 375 });
    await act(async () => window.dispatchEvent(new Event("resize")));
    await act(async () => {
      firePointer("pointerdown", { clientX: 40 });
      firePointer("pointermove", { clientX: 130 });
      firePointer("pointerup", { clientX: 130 });
    });
    expect(video.currentTime).toBeGreaterThan(beforeResize);
    expect(video.volume).toBe(volume);
  } finally {
    await act(async () => root.unmount());
    client.clear();
    vi.useRealTimers();
  }
});
