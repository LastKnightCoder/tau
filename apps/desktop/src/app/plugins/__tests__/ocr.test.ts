import { afterEach, expect, it, vi } from "vitest";
import { PluginHost, createMemoryStorage } from "@tau/plugins/host";
import { definePlugin } from "@tau/plugins";
import { connectOCRRenderer, paddlePlugin, rendererOCRRegistry } from "../ocr";
import type { OCRBatch, OCRReply } from "../../../../shared/ocr";

const wire = vi.hoisted(
  () => new Map<string, (event: unknown, payload: unknown) => Promise<void>>()
);
vi.mock("@/electron", () => ({
  isElectron: true,
  on: (channel: string, listener: (event: unknown, payload: unknown) => Promise<void>) => {
    wire.set(channel, listener);
    return () => wire.delete(channel);
  },
}));
vi.mock("@/commands/module-init", () => ({
  withModule: (_name: string, run: () => Promise<void>) => run(),
}));
afterEach(() => {
  wire.clear();
  vi.unstubAllGlobals();
});

it("同一任务固定提供方，停用后丢弃迟到结果且不转交其他引擎", async () => {
  const host = new PluginHost({
    workspaceId: "ocr",
    storage: createMemoryStorage(),
    ocr: rendererOCRRegistry,
  });
  let session = "";
  let reply: OCRReply | undefined;
  vi.stubGlobal("electron", {
    invoke: async (channel: string, value: unknown) => {
      if (channel === "plugin-local:ocr-connect") session = String(value);
      if (channel === "plugin-local:ocr-reply") reply = value as OCRReply;
      if (channel === "plugin-local:ocr-native") return [{ blocks: [{ text: "local" }] }];
    },
  });
  const disconnect = connectOCRRenderer();
  let finish!: () => void;
  const pending = new Promise<void>(resolve => {
    finish = resolve;
  });
  const plugin = definePlugin({
    id: "test.ocr",
    name: "test",
    version: "1",
    create: () => ({
      activate(context) {
        context.ocr.register({
          id: context.pluginId,
          name: "test",
          processing: "remote",
          create: () => ({
            async recognize() {
              await pending;
              return [{ blocks: [{ text: "expired" }] }];
            },
          }),
        });
      },
    }),
  });
  try {
    host.registerTrusted(paddlePlugin);
    host.registerTrusted(plugin);
    await host.enable(paddlePlugin.id);
    await host.enable(plugin.id);
    const send = (provider: string): Promise<void> => {
      const msg: OCRBatch = {
        id: provider,
        job: provider,
        session,
        provider,
        images: [{ width: 1, height: 1, mimeType: "image/png", data: new Uint8Array() }],
      };
      const receive = wire.get("plugin-ocr:request");
      if (!receive) throw new Error("OCR 宿主未连接");
      return receive(null, msg);
    };
    await send(paddlePlugin.id);
    expect(reply?.results?.[0].blocks[0].text).toBe("local");
    const task = send(plugin.id);
    await host.disable(plugin.id);
    finish();
    await task;
    expect(reply?.id).toBe(plugin.id);
    expect(reply?.results).toBeUndefined();
    expect(reply?.error).toEqual(expect.any(String));
  } finally {
    disconnect?.();
    await host.dispose();
  }
});
