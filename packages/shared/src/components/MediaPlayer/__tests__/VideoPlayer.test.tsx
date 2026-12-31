import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { createI18nRuntime, createLocaleStore } from "@tau/i18n";
import { mediaPlayerMessages } from "../i18n";
import { VideoPlaybackSession } from "../useVideoPlaybackSession";
import VideoPlayer from "../VideoPlayer";
import { registerVideoSession } from "../videoSession";
import { VideoDownloads, useVideoCachePresence } from "../videoDownloads";
import { VIDEO_POSITION_PREFIX } from "../usePlaybackResume";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const runtime = createI18nRuntime({ localeSource: createLocaleStore("zh-CN") });
const { t } = runtime.get(mediaPlayerMessages);
afterAll(() => runtime.dispose());

let root: Root | null = null;
let container: HTMLElement | null = null;

const mount = async (node: React.ReactNode) => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(node);
  });
  return container;
};

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  localStorage.clear();
});

/** jsdom 的 video 没有真实时长，按需补上元数据并派发 loadedmetadata */
const loadMetadata = async (video: HTMLVideoElement, duration: number) => {
  Object.defineProperty(video, "duration", { configurable: true, value: duration });
  Object.defineProperty(video, "readyState", { configurable: true, value: 1 });
  await act(async () => {
    video.dispatchEvent(new Event("loadedmetadata"));
    video.dispatchEvent(new Event("durationchange"));
  });
};

const press = async (target: HTMLElement, key: string) => {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  await act(async () => {
    target.dispatchEvent(event);
  });
  return event;
};

const wheel = async (target: EventTarget, init: WheelEventInit, prePrevent = false) => {
  const event = new WheelEvent("wheel", { bubbles: true, cancelable: true, ...init });
  if (prePrevent) event.preventDefault();
  await act(async () => {
    target.dispatchEvent(event);
  });
  return event;
};

const mountWithVolume = async (volume: number) => {
  const el = await mount(<VideoPlayer src="a.mp4" />);
  const video = el.querySelector("video");
  if (!video) throw new Error("未渲染 video 元素");
  await act(async () => {
    video.volume = volume;
  });
  return { el, video, player: el.firstElementChild as HTMLElement };
};

const inFullscreen = async (player: HTMLElement, run: () => Promise<void>) => {
  Object.defineProperty(document, "fullscreenElement", { configurable: true, value: player });
  try {
    await act(async () => {
      document.dispatchEvent(new Event("fullscreenchange"));
    });
    await run();
  } finally {
    Reflect.deleteProperty(document, "fullscreenElement");
    await act(async () => {
      document.dispatchEvent(new Event("fullscreenchange"));
    });
  }
};

describe("VideoPlayer", () => {
  it("切换新档失败时恢复上一个成功的画质和位置，忽略迟到的就绪事件", async () => {
    const session = new VideoPlaybackSession<number>();
    session.list([
      { label: "A", ref: 1, current: true },
      { label: "B", ref: 2 },
      { label: "C", ref: 3 },
    ]);
    const video = document.createElement("video");
    const play = vi.spyOn(video, "play").mockResolvedValue();
    vi.spyOn(video, "pause").mockImplementation(() => undefined);
    Object.defineProperties(video, {
      paused: { value: false, configurable: true },
      readyState: { value: 4 },
    });
    video.currentTime = 41.75;
    video.playbackRate = 1.5;
    session.select(1, video);
    const first = session.actions(session.get().target, vi.fn());
    video.currentTime = 0;
    video.playbackRate = 1;
    first.restore(video);
    expect([video.currentTime, video.playbackRate]).toEqual([41.75, 1.5]);
    expect(play).toHaveBeenCalledTimes(1);
    first.ready(video);
    expect(session.get().pending).toBe(true);
    await Promise.resolve();
    Object.defineProperty(video, "paused", { value: true });
    video.currentTime = 88.5;
    session.select(2, video);
    const failed = session.actions(session.get().target, vi.fn());
    expect(failed.failed()).toBe(true);
    const restore = session.actions(session.get().target, vi.fn());
    video.currentTime = 0;
    expect(failed.restore(video)).toBe(false);
    failed.ready(video);
    expect(session.get().pending).toBe(true);
    restore.restore(video);
    restore.ready(video);
    expect(session.get().target.choice?.ref).toBe(2);
    expect(video.currentTime).toBe(88.5);
    expect(play).toHaveBeenCalledTimes(1);
    expect(session.get().pending).toBe(false);
  });
  it("先重试同档候选，恢复播放被拒绝时只回退一次并保留原播放点", async () => {
    const session = new VideoPlaybackSession<number>();
    session.list([
      { label: "HD", ref: 1, current: true },
      { label: "SD", ref: 2 },
    ]);
    const video = document.createElement("video");
    Object.defineProperties(video, { paused: { value: false }, readyState: { value: 4 } });
    video.pause = vi.fn();
    video.play = vi.fn().mockRejectedValue(new Error("denied"));
    video.currentTime = 67.25;
    session.select(1, video);
    const notify = vi.fn();
    const first = session.actions(session.get().target, notify);
    video.currentTime = 0;
    first.failed(video, "line1");
    first.failed();
    expect(session.get().target.failed).toEqual(["line1"]);
    expect(session.get().target.choice?.ref).toBe(2);
    const second = session.actions(session.get().target, notify);
    second.restore(video);
    second.ready(video);
    await Promise.resolve();
    expect(session.get().target.choice).toBeUndefined();
    expect(session.get().target.point?.time).toBe(67.25);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(session.actions(session.get().target, notify).failed()).toBe(false);
    expect(session.get().pending).toBe(false);
  });
  it("加载元数据不触发整片缓存，首次起播后同一会话只启动一次", async () => {
    const src = "http://127.0.0.1:24678/video-stream/test/media";
    const save = vi.fn();
    const unregister = registerVideoSession(src, { playing: save });
    try {
      const el = await mount(<VideoPlayer src={src} />);
      const video = el.querySelector("video");
      if (!video) throw Error("missing media");
      await loadMetadata(video, 120);
      expect(save).not.toHaveBeenCalled();
      await act(async () => {
        video.dispatchEvent(new Event("playing"));
        video.dispatchEvent(new Event("waiting"));
        video.dispatchEvent(new Event("playing"));
      });
      expect(save).toHaveBeenCalledTimes(1);
    } finally {
      unregister();
    }
  });
  it("关闭开关只中止自动任务，手动加入的任务继续且不会重复下载", async () => {
    const tasks = new VideoDownloads();
    const unwatch = tasks.subscribe("two", vi.fn());
    let finishDownload!: () => void;
    const pending = new Promise<void>(resolve => {
      finishDownload = resolve;
    });
    const signals: AbortSignal[] = [];
    const start = async (signal: AbortSignal) => {
      signals.push(signal);
      await pending;
    };
    tasks.start("one", true, start);
    tasks.start("two", true, start);
    tasks.start("two", false, start);
    tasks.stop(true);
    expect(signals.map(s => s.aborted)).toEqual([true, false]);
    finishDownload();
    await vi.waitFor(() => expect(tasks.get("two")?.state).toBe("done"));
    expect(tasks.get("one")).toBeUndefined();
    unwatch();
    expect(tasks.get("two")).toBeUndefined();
  });
  it("下载完成后在其他窗口清除缓存，再次打开菜单以磁盘状态为准", async () => {
    let present = true;
    const task = { state: "done" as const };
    function Check({ open }: { open: boolean }) {
      const cached = useVideoCachePresence("same", open, task, async () => present);
      return <output>{String(cached)}</output>;
    }
    const el = await mount(<Check open />);
    expect(el.textContent).toBe("true");
    await act(async () => root?.render(<Check open={false} />));
    present = false;
    await act(async () => root?.render(<Check open />));
    expect(el.textContent).toBe("false");
  });
  it("聚焦后方向键快进 5 秒并弹出 OSD", async () => {
    const el = await mount(<VideoPlayer src="a.mp4" />);
    const video = el.querySelector("video")!;
    await loadMetadata(video, 600);
    video.currentTime = 100;

    const player = el.firstElementChild as HTMLElement;
    const event = await press(player, "ArrowRight");

    expect(event.defaultPrevented).toBe(true);
    expect(video.currentTime).toBe(105);
    expect(el.textContent).toContain("+5 秒");
  });

  it("组合键不拦截，交给应用级快捷键", async () => {
    const el = await mount(<VideoPlayer src="a.mp4" />);
    const player = el.firstElementChild as HTMLElement;
    const event = new KeyboardEvent("keydown", {
      key: "ArrowLeft",
      altKey: true,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      player.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(false);
  });

  it("快捷键改倍速时回调宿主", async () => {
    const onPlaybackRateChange = vi.fn();
    const el = await mount(
      <VideoPlayer src="a.mp4" playbackRate={1} onPlaybackRateChange={onPlaybackRateChange} />
    );
    await press(el.firstElementChild as HTMLElement, ">");
    expect(onPlaybackRateChange).toHaveBeenCalledWith(1.25);
    expect(el.textContent).toContain("1.25× 速度");
  });

  it("有保存的播放位置时续播并提示，可从头播放", async () => {
    localStorage.setItem(`${VIDEO_POSITION_PREFIX}note.mp4`, "252");
    const el = await mount(<VideoPlayer src="blob:x" persistKey="note.mp4" />);
    const video = el.querySelector("video")!;
    await loadMetadata(video, 728);

    expect(video.currentTime).toBe(252);
    expect(el.textContent).toContain("已从上次的 4:12 继续");

    const restart = Array.from(el.querySelectorAll("button")).find(
      button => button.textContent === "从头播放"
    )!;
    await act(async () => restart.click());
    expect(video.currentTime).toBe(0);
    expect(el.textContent).not.toContain("已从上次");
  });

  it("调用方的 block 等显示类不破坏内部纵向布局", async () => {
    const el = await mount(<VideoPlayer src="a.mp4" className="block w-full" />);
    const player = el.firstElementChild as HTMLElement;
    expect(player.className).toContain("block");
    expect((player.firstElementChild as HTMLElement).className).toContain("flex-col");
  });

  it("点击章节分割点附近时精确跳到该章起点并切换当前章节名", async () => {
    // 29 / 49 * 49 在 IEEE-754 浮点下小于 29，回归验证不会误落到上一章
    const chapters = [
      { start: 0, title: "引言" },
      { start: 29, title: "核心方法" },
    ];
    const el = await mount(<VideoPlayer src="a.mp4" chapters={chapters} framePreview={false} />);
    const video = el.querySelector("video");
    if (!video) throw new Error("未渲染 video 元素");
    await loadMetadata(video, 49);

    const slider = el.querySelector("[data-media-progress]") as HTMLElement;
    expect(slider).not.toBeNull();
    vi.spyOn(slider, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      right: 490,
      bottom: 16,
      width: 490,
      height: 16,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    slider.setPointerCapture = vi.fn();
    slider.hasPointerCapture = vi.fn(() => true);
    slider.releasePointerCapture = vi.fn();

    // 29 / 49 对应 290px，在 285px 处点击应吸附到精确的 29 秒
    await act(async () => {
      slider.dispatchEvent(
        new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 285 })
      );
      slider.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, button: 0, clientX: 285 }));
    });
    await act(async () => {
      video.dispatchEvent(new Event("timeupdate"));
    });

    expect(video.currentTime).toBe(29);
    expect(el.textContent).toContain("核心方法");
  });

  it("点击画面中央播放按钮后焦点留在播放器，紧接着按空格可立即暂停", async () => {
    // 回归：中央播放覆盖按钮点击后随 playing=true 卸载，若未先归位焦点到容器，焦点掉回 body 导致空格/K 失效
    const el = await mount(<VideoPlayer src="a.mp4" />);
    const player = el.firstElementChild as HTMLElement;
    const video = el.querySelector("video");
    if (!video) throw new Error("未渲染 video 元素");
    let paused = true;
    Object.defineProperty(video, "paused", { configurable: true, get: () => paused });
    const play = vi.spyOn(video, "play").mockImplementation(() => {
      paused = false;
      video.dispatchEvent(new Event("play"));
      return Promise.resolve();
    });
    const pause = vi.spyOn(video, "pause").mockImplementation(() => {
      paused = true;
      video.dispatchEvent(new Event("pause"));
    });

    const overlayPlay = el.querySelector<HTMLButtonElement>('button.absolute[aria-label="播放"]');
    if (!overlayPlay) throw new Error("未找到中央播放按钮");
    await act(async () => {
      overlayPlay.focus();
      overlayPlay.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    });
    expect(play).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(player);

    const spaceEvent = await press(document.activeElement as HTMLElement, " ");
    expect(spaceEvent.defaultPrevented).toBe(true);
    expect(pause).toHaveBeenCalledTimes(1);
  });

  it("鼠标点击静音等控件后焦点归位播放器，按空格切换播放而非重复点击原按钮", async () => {
    const el = await mount(<VideoPlayer src="a.mp4" />);
    const player = el.firstElementChild as HTMLElement;
    const video = el.querySelector("video");
    if (!video) throw new Error("未渲染 video 元素");
    const play = vi.spyOn(video, "play").mockResolvedValue(undefined);
    const muteBtn = el.querySelector<HTMLButtonElement>(`button[aria-label="${t("mute")}"]`);
    if (!muteBtn) throw new Error("未找到静音按钮");

    await act(async () => {
      muteBtn.focus();
      muteBtn.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    });
    expect(document.activeElement).toBe(player);

    const spaceEvent = await press(document.activeElement as HTMLElement, " ");
    expect(spaceEvent.defaultPrevented).toBe(true);
    expect(play).toHaveBeenCalledTimes(1);
  });

  it("未播首帧保留中央播放钮，中途暂停仅短暂反馈后清空画面，换源后恢复首帧按钮", async () => {
    vi.useFakeTimers();
    try {
      const el = await mount(<VideoPlayer src="a.mp4" />);
      const video = el.querySelector("video");
      if (!video) throw new Error("未渲染 video 元素");
      let paused = true;
      let ended = false;
      Object.defineProperty(video, "paused", { configurable: true, get: () => paused });
      Object.defineProperty(video, "ended", { configurable: true, get: () => ended });
      const play = vi.spyOn(video, "play").mockImplementation(() => {
        paused = false;
        ended = false;
        video.dispatchEvent(new Event("play"));
        return Promise.resolve();
      });
      const pause = vi.spyOn(video, "pause").mockImplementation(() => {
        paused = true;
        video.dispatchEvent(new Event("pause"));
      });

      const initialOverlay = el.querySelector<HTMLButtonElement>(
        'button.absolute[aria-label="播放"]'
      );
      if (!initialOverlay) throw new Error("未找到首帧中央播放按钮");

      // 首次播放：首帧覆盖按钮消失，不重复闪现播放反馈
      await act(async () => initialOverlay.click());
      expect(play).toHaveBeenCalledTimes(1);
      expect(el.querySelector('button.absolute[aria-label="播放"]')).toBeNull();
      expect(el.querySelector("[data-play-flash]")).toBeNull();

      // 中途暂停：不再恢复常驻中央按钮，短暂闪现暂停图标后彻底清空
      await act(async () => {
        video.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
      });
      expect(pause).toHaveBeenCalledTimes(1);
      expect(el.querySelector('button.absolute[aria-label="播放"]')).toBeNull();
      expect(el.querySelector('[data-play-flash="pause"]')).not.toBeNull();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });
      expect(el.querySelector("[data-play-flash]")).toBeNull();

      // 中途暂停后直接点击画面恢复播放，闪现播放图标后清空
      await act(async () => {
        video.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
      });
      expect(play).toHaveBeenCalledTimes(2);
      expect(el.querySelector('[data-play-flash="play"]')).not.toBeNull();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300);
      });
      expect(el.querySelector("[data-play-flash]")).toBeNull();

      // 播放自然结束时不闪现暂停图标，也不遮挡结尾画面
      await act(async () => {
        paused = true;
        ended = true;
        video.dispatchEvent(new Event("ended"));
      });
      expect(el.querySelector('button.absolute[aria-label="播放"]')).toBeNull();
      expect(el.querySelector("[data-play-flash]")).toBeNull();

      // 切换到新视频源时恢复首帧居中播放按钮
      await act(async () => {
        root?.render(<VideoPlayer src="b.mp4" />);
      });
      expect(el.querySelector('button.absolute[aria-label="播放"]')).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("画面上滚轮按 5% 步进调音并显示 OSD，降至 0 进入静音且上滚可解除静音", async () => {
    const { el, video, player } = await mountWithVolume(0.05);
    const downToMute = await wheel(video, { deltaY: 100 });
    expect(downToMute.defaultPrevented).toBe(true);
    expect(video.volume).toBe(0);
    expect(video.muted).toBe(true);
    expect(el.textContent).toContain(t("osd.muted"));

    const upFromMute = await wheel(video, { deltaY: -100 });
    expect(upFromMute.defaultPrevented).toBe(true);
    expect(video.muted).toBe(false);
    expect(video.volume).toBe(0.05);
    expect(el.textContent).toContain(t("osd.volume", { amount: 5 }));

    await wheel(video, { deltaY: -100 });
    expect(video.volume).toBe(0.1);
    expect(el.textContent).toContain(t("osd.volume", { amount: 10 }));

    await press(player, "ArrowDown");
    expect(video.volume).toBe(0);
    expect(video.muted).toBe(true);
  });

  it("触控板连续小增量按阈值平滑步进，反向滑动重置累积方向", async () => {
    vi.useFakeTimers();
    try {
      const { el, video } = await mountWithVolume(0.5);
      expect((await wheel(video, { deltaY: 15 })).defaultPrevented).toBe(true);
      expect((await wheel(video, { deltaY: 15 })).defaultPrevented).toBe(true);
      expect(video.volume).toBe(0.5);

      await wheel(video, { deltaY: -15 });
      expect(video.volume).toBe(0.5);
      await wheel(video, { deltaY: -30 });
      expect(video.volume).toBe(0.55);
      expect(el.textContent).toContain(t("osd.volume", { amount: 55 }));
    } finally {
      vi.useRealTimers();
    }
  });

  it("修饰键、横向主导滚动、已阻止事件与全屏下拉菜单内的滚动不被音量接管", async () => {
    const { el, player, video } = await mountWithVolume(0.5);
    for (const modifier of ["ctrlKey", "metaKey", "altKey", "shiftKey"]) {
      const event = await wheel(video, { deltaY: -100, [modifier]: true });
      expect(event.defaultPrevented, modifier).toBe(false);
    }
    expect((await wheel(video, { deltaX: 80, deltaY: -40 })).defaultPrevented).toBe(false);
    await wheel(video, { deltaY: -100 }, true);
    expect(video.volume).toBe(0.5);

    await inFullscreen(player, async () => {
      const rateBtn = el.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]');
      if (!rateBtn) throw new Error("未找到全屏倍速菜单按钮");
      await act(async () => rateBtn.click());
      const listbox = el.querySelector<HTMLElement>('[role="listbox"]');
      if (!listbox) throw new Error("未找到全屏倍速菜单列表");
      expect((await wheel(listbox, { deltaY: 100 })).defaultPrevented).toBe(false);
      expect(video.volume).toBe(0.5);
    });
  });

  it("全屏音量控件收到不可取消的滚轮事件时也只调节一次", async () => {
    const { el, player, video } = await mountWithVolume(0.5);
    await inFullscreen(player, async () => {
      const muteBtn = el.querySelector<HTMLButtonElement>(`button[aria-label="${t("mute")}"]`);
      if (!muteBtn) throw new Error("未找到全屏音量按钮");
      expect((await wheel(muteBtn, { deltaY: 100 })).defaultPrevented).toBe(true);
      expect(video.volume).toBe(0.45);
      await wheel(muteBtn, { deltaY: 100, cancelable: false });
      expect(video.volume).toBe(0.4);
    });
  });
});
