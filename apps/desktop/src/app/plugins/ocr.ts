import type {
  OCRInstance,
  OCRProviderDefinition,
  PluginContext,
  PluginDefinition,
  OCRResult,
  OCRImage,
} from "@tau/plugins";
import { withModule } from "@/commands/module-init";
import { isElectron, on } from "@/electron";
import type { OCRPreferences, OCRBatch, OCRReply } from "../../../shared/ocr";

const storageKey = "tau:ocr:v1";
const nativeRequests = new WeakMap<readonly OCRImage[], string>();
export const paddlePlugin: PluginDefinition = {
  id: "tau-ocr-paddle",
  name: "PaddleOCR",
  version: "1.0.0",
  apiVersion: 1,
  create: () => ({
    activate(context) {
      context.ocr.register({
        id: context.pluginId,
        name: "PaddleOCR · PP-OCRv6 Tiny",
        processing: "local",
        create: () => ({
          recognize: async images =>
            window.electron.invoke(
              "plugin-local:ocr-native",
              nativeRequests.get(images)
            ) as Promise<OCRResult[]>,
        }),
      });
    },
  }),
};
const defaults: OCRPreferences = {
  provider: paddlePlugin.id,
  performance: "auto",
  quality: "standard",
};
function readSettings(): OCRPreferences {
  try {
    const { provider, performance, quality } = {
      ...defaults,
      ...JSON.parse(localStorage.getItem(storageKey) ?? "{}"),
    };
    return { provider, performance, quality };
  } catch {
    return defaults;
  }
}
let settings = readSettings();
const registrations = new Map<string, { definition: OCRProviderDefinition; signal: AbortSignal }>();
const listeners = new Set<() => void>();
let snapshot = { settings, providers: [] as OCRProviderDefinition[] };
function publish() {
  snapshot = { settings, providers: Array.from(registrations.values(), entry => entry.definition) };
  listeners.forEach(fn => fn());
}
export const rendererOCRRegistry = {
  register(context: PluginContext, definition: OCRProviderDefinition) {
    if (registrations.has(context.pluginId)) throw new Error("文字识别提供方已注册");
    const entry = { definition, signal: context.signal };
    registrations.set(context.pluginId, entry);
    publish();
    return {
      dispose: () => {
        if (registrations.get(context.pluginId) === entry) {
          registrations.delete(context.pluginId);
          publish();
        }
      },
    };
  },
  subscribe(fn: () => void) {
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  },
  getSnapshot: () => snapshot,
  update(next: OCRPreferences) {
    localStorage.setItem(storageKey, JSON.stringify(next));
    settings = next;
    publish();
  },
};

export function connectOCRRenderer() {
  if (!isElectron) return;
  const session = crypto.randomUUID();
  const jobs = new Map<
    string,
    { instance: OCRInstance; controller: AbortController; signal: AbortSignal }
  >();
  let disposed = false;
  const finish = (_: unknown, job: string) => {
    const active = jobs.get(job);
    if (!active) return;
    jobs.delete(job);
    active.controller.abort();
    void Promise.resolve()
      .then(() => active.instance.dispose?.())
      .catch(() => console.warn("释放 OCR 插件失败"));
  };
  const receive = async (_: unknown, batch: OCRBatch) => {
    if (disposed || session !== batch.session) return;
    const reply: OCRReply = { id: batch.id };
    try {
      let active = jobs.get(batch.job);
      if (!active) {
        const entry = registrations.get(batch.provider);
        if (!entry || entry.signal.aborted)
          throw new Error("所选文字识别插件不可用，请检查插件或切换引擎");
        active = {
          instance: entry.definition.create(),
          controller: new AbortController(),
          signal: entry.signal,
        };
        jobs.set(batch.job, active);
      }
      const signal = AbortSignal.any([active.controller.signal, active.signal]);
      signal.throwIfAborted();
      nativeRequests.set(batch.images, batch.id);
      reply.results = await active.instance.recognize(batch.images, { signal });
      signal.throwIfAborted();
    } catch (error) {
      delete reply.results;
      reply.error = error instanceof Error ? error.message : "文字识别失败";
    }
    if (!disposed) await window.electron.invoke("plugin-local:ocr-reply", reply);
  };
  const stopReceiving = on("plugin-ocr:request", receive);
  const stopFinishing = on("plugin-ocr:finish", finish);
  const sync = () => {
    if (!disposed) void window.electron.invoke("plugin-local:ocr-connect", session, settings);
  };
  let stop: (() => void) | undefined;
  void withModule("plugin-local", async () => {
    if (!disposed) {
      sync();
      stop = rendererOCRRegistry.subscribe(sync);
    }
  });
  return () => {
    disposed = true;
    stop?.();
    stopReceiving?.();
    stopFinishing?.();
    for (const job of jobs.keys()) finish(null, job);
    if (stop) void window.electron.invoke("plugin-local:ocr-release", session);
  };
}
