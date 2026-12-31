import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { mediaNoteT } from "../binding";
import { rememberDatabaseConnection, updateDatabaseConnection } from "@/services/command-context";

vi.mock("@/stores/useSettingStore", async () => {
  const { create } = await import("zustand");
  return { default: create(() => ({ setting: { database: { active: "links.db" } } })) };
});

let Relink: (typeof import("../RemoteMediaRelink"))["RemoteMediaRelink"];
let host: HTMLDivElement;
let root: Root;
const connection = { databaseName: "links.db", connectionId: "original" };
const target = { id: 7, createTime: 21, url: "https://example.com/old" };
const candidate = "https://example.com/New?sign=a%2Bb";
const sessions = new Set<string>();
const writes: unknown[] = [];
const probes: unknown[] = [];
let pending: Promise<void> | undefined;

beforeAll(async () => {
  vi.stubGlobal("electron", {
    platform: "darwin",
    on: () => undefined,
    invoke: async (channel: string, payload: unknown) => {
      if (channel === "module-init:init-module") return { success: true };
      if (channel === "remote-video-stream:open") {
        probes.push(payload);
        await pending;
        const sessionId = crypto.randomUUID();
        sessions.add(sessionId);
        const url = `http://127.0.0.1:24678/video-stream/${sessionId}`;
        return { ok: true, value: { mode: "stream", url, sessionId } };
      }
      if (channel === "online-video-stream:close") sessions.delete(String(payload));
      if (channel === "media-note:relink-remote") writes.push(payload);
    },
  });
  Relink = (await import("../RemoteMediaRelink")).RemoteMediaRelink;
});
beforeEach(() => {
  rememberDatabaseConnection(connection);
  writes.length = 0;
  probes.length = 0;
  sessions.clear();
  pending = undefined;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
});
afterAll(() => {
  vi.unstubAllGlobals();
});

async function press(key: Parameters<typeof mediaNoteT>[0]) {
  const button = [...document.querySelectorAll("button")].find(
    item => item.textContent?.trim() === mediaNoteT(key)
  );
  if (!button) throw new Error(`Missing dialog action: ${key}`);
  await act(async () => button.click());
}
async function begin(kind: "video" | "audio") {
  await act(async () => root.render(<Relink target={{ ...target, kind }} />));
  await press("library.relink.action");
  const input = document.querySelector("input");
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  if (!input || !setValue) throw new Error("Missing media URL field");
  await act(async () => {
    setValue.call(input, "HTTPS://example.com/New?sign=a%2Bb");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await press("library.relink.confirm");
  expect(probes).toEqual([candidate]);
}

function media(kind: "video" | "audio") {
  const element = document.querySelector(kind);
  if (!element) throw new Error("Missing media probe");
  return element;
}

it("音频验证失败可以重试，只有新会话可播放后才提交原条目的新链接", async () => {
  await begin("audio");
  const first = media("audio");
  await act(async () => first.dispatchEvent(new Event("error")));
  expect(sessions.size).toBe(0);
  await press("library.relink.confirm");
  const second = media("audio");
  await act(async () => {
    first.dispatchEvent(new Event("canplay"));
    second.dispatchEvent(new Event("loadedmetadata"));
  });
  expect(writes).toEqual([]);
  await act(async () => second.dispatchEvent(new Event("canplay")));
  expect(writes).toEqual([
    {
      ref: { kind: "audio", id: target.id },
      createTime: target.createTime,
      expectedUrl: target.url,
      url: candidate,
    },
  ]);
  expect(sessions.size).toBe(0);
});

it("视频直链只有声音没有画面时不能替换原视频", async () => {
  await begin("video");
  await act(async () => media("video").dispatchEvent(new Event("canplay")));
  expect(writes).toEqual([]);
  expect(sessions.size).toBe(0);
});

it.each([false, true])("视频可播放时只向原连接提交（替换同名库 %s）", async replaced => {
  await begin("video");
  const video = media("video");
  Object.defineProperty(video, "videoWidth", { value: 640 });
  if (replaced)
    await act(async () => updateDatabaseConnection({ ...connection, connectionId: "replacement" }));
  await act(async () => video.dispatchEvent(new Event("canplay")));
  if (replaced) expect(writes).toEqual([]);
  else expect(writes).toMatchObject([{ ref: { kind: "video", id: target.id }, url: candidate }]);
  expect(sessions.size).toBe(0);
});

it("验证超时后释放流式会话，迟到的可播放事件不写入", async () => {
  vi.useFakeTimers();
  await begin("audio");
  const audio = media("audio");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(31000);
  });
  expect(sessions.size).toBe(0);
  await act(async () => audio.dispatchEvent(new Event("canplay")));
  expect(writes).toEqual([]);
});

it("取消后代理才返回的会话也会释放，不会更换来源", async () => {
  let complete!: () => void;
  pending = new Promise(resolve => {
    complete = resolve;
  });
  await begin("audio");
  await press("library.cancel");
  await act(async () => complete());
  expect(sessions.size).toBe(0);
  expect(writes).toEqual([]);
});
