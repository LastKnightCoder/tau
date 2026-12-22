import {
  defineI18n,
  definePlugin,
  useI18n,
  type PluginServices,
  type PluginContext,
} from "@tau/plugins";
import { PluginHost, createMemoryStorage, type DevelopmentPluginPackage } from "@tau/plugins/host";
import { evaluatePluginPackage } from "@tau/plugins/rendering";
import * as React from "react";
import * as jsx from "react/jsx-runtime";
import { Button, Input, Select } from "@tau/ui";
import useSettingStore from "../../src/stores/useSettingStore";
import {
  connectVideoRenderer,
  rendererAudioRegistry,
  rendererVideoRegistry,
} from "../../src/app/plugins/video-bridge";

const json = (data: unknown) =>
  new Response(JSON.stringify({ code: 0, message: "0", data }), {
    headers: { "content-type": "application/json" },
  });

async function start() {
  const artifacts =
    await window.electron.invoke<DevelopmentPluginPackage[]>("video-test:artifacts");
  const requests: { url: string; cookie: string | null }[] = [];
  let lastSignal: AbortSignal | undefined;
  let probeProxy: string | undefined;
  useSettingStore.setState(state => ({
    setting: {
      ...state.setting,
      onlineVideo: {
        configurations: {
          bilibili: { SESSDATA: "sess", user: { name: "u", avatar: "", vipStatus: 1 } },
          youtube: { proxy: "http://127.0.0.1:7890" },
        },
      },
    },
  }));
  const services = {
    videoExtractor: {
      probe: async (_url: string, options?: { proxy?: string }) => {
        probeProxy = options?.proxy;
        return {
          title: "演讲",
          duration: 120,
          formats: [
            {
              id: "299",
              videoOnly: true,
              audioOnly: false,
              ext: "mp4",
              stream: { videoCodec: "avc1.4d401f" },
              height: 1080,
              fps: 60,
            },
            {
              id: "136",
              videoOnly: true,
              audioOnly: false,
              ext: "mp4",
              stream: { videoCodec: "avc1.4d401f" },
              height: 720,
              fps: 30,
            },
            {
              id: "140",
              videoOnly: false,
              audioOnly: true,
              ext: "m4a",
              stream: { audioCodec: "mp4a.40.2" },
              bitrate: 128,
            },
          ],
        };
      },
    },
  } as unknown as PluginServices;
  const host = new PluginHost({
    workspaceId: "isolated",
    storage: createMemoryStorage(),
    video: rendererVideoRegistry,
    audio: rendererAudioRegistry,
    services,
    settings: {
      register: (_context, definition) => ({
        id: definition.id,
        open: async () => {},
        dispose() {},
      }),
    },
    fetch: async (input, init) => {
      const url = String(input);
      requests.push({ url, cookie: new Headers(init?.headers).get("Cookie") });
      lastSignal = init?.signal ?? undefined;
      if (url.includes("b23.tv/slow"))
        return new Promise((_resolve, reject) =>
          init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true })
        );
      if (init?.method === "HEAD") return new Response(null, { status: 200 });
      if (url.includes("/x/web-interface/view"))
        return json({
          bvid: "BV1xx411c7mD",
          cid: 100,
          title: "测试视频",
          pic: "https://i0.hdslb.com/a.jpg",
          rights: { download: 1 },
          pages: [
            { cid: 100, page: 1, part: "引言" },
            { cid: 200, page: 2, part: "第二讲" },
          ],
        });
      if (url.includes("/x/player/playurl?"))
        return json({
          quality: 112,
          format: "mp4",
          timelength: 50000,
          durl: [{ url: "https://cdn.test/v.mp4", length: 50000 }],
        });
      if (url.includes("/x/player/wbi/playurl"))
        return json({
          accept_quality: [32, 64, 80, 112],
          timelength: 50000,
          dash: {
            video: [
              {
                id: 32,
                baseUrl: "https://cdn.test/v32",
                codecs: "avc1.4d401e",
                bandwidth: 350000,
                SegmentBase: { Initialization: "0-770", indexRange: "771-950" },
              },
              {
                id: 112,
                baseUrl: "https://cdn.test/v112",
                codecs: "avc1.640028",
                bandwidth: 1234567,
                SegmentBase: { Initialization: "0-899", indexRange: "900-1119" },
              },
            ],
            audio: [
              {
                id: 30280,
                baseUrl: "https://cdn.test/a",
                codecs: "mp4a.40.2",
                bandwidth: 128000,
                SegmentBase: { Initialization: "0-511", indexRange: "512-711" },
              },
            ],
          },
        });
      throw new Error(`unexpected ${url}`);
    },
  });
  const modules = {
    "@tau/plugins": { definePlugin, defineI18n, useI18n },
    "@tau/ui": { Button, Input, Select },
    react: React,
    "react/jsx-runtime": jsx,
  };
  for (const artifact of artifacts) host.registerTrusted(evaluatePluginPackage(artifact, modules));
  const disconnect = connectVideoRenderer();
  for (const artifact of artifacts) await host.enable(artifact.manifest.id);
  rendererVideoRegistry.markReady();
  let faultMode: "host" | "plugin" = "host";
  let stopFault: (() => void) | undefined;
  const installFault = () => {
    const controller = new AbortController();
    const registration = rendererVideoRegistry.register(
      { pluginId: "video-test.fault", signal: controller.signal } as PluginContext,
      {
        id: "video-test.fault",
        name: "runtime fault fixture",
        picker: () => null,
        create: () => ({
          matches: () => false,
          resolveUrl: async () => {
            if (faultMode === "host") return { title: "raw provider title" } as never;
            throw Object.assign(new TypeError("opaque provider diagnostic"), {
              code: "providerMissing",
              params: { pluginId: "must-not-cross" },
              cause: new Error("private cause must-not-cross"),
              url: "https://private.invalid",
            });
          },
          cacheKey: () => "fixture-cache",
          getPlayback: async () => ({
            kind: "file",
            stream: { url: "https://fixture.invalid/media" },
          }),
        }),
      }
    );
    stopFault = () => {
      controller.abort();
      registration.dispose();
    };
  };
  Object.assign(window, {
    videoTest: {
      installFault,
      faultMode: (mode: "host" | "plugin") => {
        faultMode = mode;
      },
      removeFault: () => stopFault?.(),
      requests,
      hasPickers: () =>
        artifacts.every(
          artifact =>
            typeof rendererVideoRegistry.getRegistration(artifact.manifest.id)?.definition
              .picker === "function"
        ),
      lastAborted: () => lastSignal?.aborted,
      probeProxy: () => probeProxy,
      disable: () => host.disable("bilibili"),
      disconnect,
    },
  });
}
void start().catch(error => console.error(String(error)));
