import { validDash } from "@tau/shared/video-stream";
import type {
  AudioInstance,
  AudioPlayback,
  AudioProviderDefinition,
  AudioRef,
  Disposable,
  JsonValue,
  PluginContext,
  AudioPickerSelection,
  VideoPickerSelection,
  VideoCaptions,
  VideoInstance,
  VideoPlaybackSource,
  VideoPlaybackOptions,
  VideoProviderDefinition,
  VideoRef,
} from "@tau/plugins";
import { copyJson, readVideoQualities } from "@tau/plugins/host";
import { getMobileSettingSnapshot } from "../../services/mobileSettingsBridge";
import { savePluginProviderConfig } from "../../services/tauri";
import { enqueueProviderConfigWrite, mergeProviderSettings } from "../../services/provider-config";
import type { SettingCompat } from "../../types";

function checkUrl(raw: string) {
  if (typeof raw !== "string" || !/^https?:\/\//i.test(raw)) throw new Error("MEDIA_INVALID_URL");
  const url = new URL(raw);
  if (!/^https?:$/.test(url.protocol) || url.username || url.password)
    throw new Error("MEDIA_INVALID_URL");
}

export function validateMediaSelection<T extends VideoPickerSelection | AudioPickerSelection>(
  selection: T
): T {
  if (!Array.isArray(selection?.items) || !selection.items.length || selection.items.length > 500)
    throw new Error("MEDIA_INVALID_SELECTION");
  for (const item of selection.items) {
    if (
      !item ||
      typeof item.title !== "string" ||
      !item.title.trim() ||
      !item.ref ||
      typeof item.ref !== "object" ||
      Array.isArray(item.ref) ||
      ("author" in item && item.author !== undefined && typeof item.author !== "string")
    )
      throw new Error("MEDIA_INVALID_ITEM");
    if (item.url !== undefined) checkUrl(item.url);
    if (
      item.cover !== undefined &&
      item.cover !== "" &&
      !/^tau-resource:[0-9a-f]{64}$/.test(item.cover)
    )
      checkUrl(item.cover);
  }
  return structuredClone({
    ...selection,
    items: selection.items.map(item => ({
      ...item,
      title: item.title.trim(),
      ref: copyJson(item.ref),
    })),
  });
}

function validateMediaPlayback<T extends AudioPlayback | VideoPlaybackSource>(
  kind: "audio" | "video",
  value: T
): T {
  if (!value || typeof value !== "object") throw new Error("MEDIA_INVALID_PLAYBACK");
  if (
    kind === "audio" &&
    ((value.kind && !["stream", "extract"].includes(value.kind)) || !("url" in value))
  )
    throw new Error("MEDIA_INVALID_AUDIO");
  if (
    kind === "video" &&
    (!value.kind ||
      (value.kind !== "split" &&
        value.kind !== "dash" &&
        value.kind !== "extract" &&
        !("stream" in value)))
  )
    throw new Error("MEDIA_INVALID_VIDEO");
  if (
    !value ||
    ![undefined, "stream", "file", "split", "dash", "hls", "extract"].includes(value.kind)
  )
    throw new Error("MEDIA_INVALID_PLAYBACK");
  if (
    "expiresAt" in value &&
    value.expiresAt !== undefined &&
    (!Number.isFinite(value.expiresAt) || value.expiresAt <= 0)
  )
    throw new Error("MEDIA_INVALID_EXPIRY");
  if (
    "canDownload" in value &&
    value.canDownload !== undefined &&
    typeof value.canDownload !== "boolean"
  )
    throw new Error("MEDIA_INVALID_PLAYBACK");
  if (
    "candidate" in value &&
    value.candidate !== undefined &&
    (typeof value.candidate !== "string" || !value.candidate || value.candidate.length > 128)
  )
    throw new Error("MEDIA_INVALID_PLAYBACK");
  if (value.kind === "dash" && !validDash(value)) throw new Error("MEDIA_INVALID_DASH");
  const streams =
    value.kind === "split" || value.kind === "dash"
      ? [value.video, value.audio]
      : "stream" in value
        ? [value.stream]
        : [value];
  for (const stream of streams) {
    if (!stream || !("url" in stream) || typeof stream.url !== "string")
      throw new Error("MEDIA_INVALID_STREAM");
    checkUrl(stream.url);
    if (
      "headers" in stream &&
      stream.headers !== undefined &&
      (!stream.headers ||
        typeof stream.headers !== "object" ||
        Array.isArray(stream.headers) ||
        Object.values(stream.headers).some(v => typeof v !== "string"))
    )
      throw new Error("MEDIA_INVALID_HEADERS");
  }
  return structuredClone(value);
}

function validateCaptions(value: VideoCaptions | null) {
  if (value === null) return null;
  if (
    !Array.isArray(value?.segments) ||
    value.segments.some(
      s =>
        !s ||
        !Number.isSafeInteger(s.start) ||
        !Number.isSafeInteger(s.end) ||
        s.start < 0 ||
        s.end <= s.start ||
        typeof s.text !== "string" ||
        !s.text.trim()
    )
  )
    throw new Error("MEDIA_INVALID_CAPTIONS");
  return structuredClone(value);
}

export interface MobileMediaProviderRegistration<Definition> {
  pluginId: string;
  context: PluginContext;
  definition: Definition;
}

class MobileMediaProviderRegistry<
  Definition extends { id: string; name: string; pickerSize?: "md" | "lg" },
  Instance,
> {
  protected readonly registrations = new Map<string, MobileMediaProviderRegistration<Definition>>();
  private readonly listeners = new Set<() => void>();
  private snapshot: readonly MobileMediaProviderRegistration<Definition>[] = [];

  constructor(
    private readonly createInstance: (pluginId: string, definition: Definition) => Instance
  ) {}

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify() {
    this.snapshot = [...this.registrations.values()];
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (error) {
        console.error("[mobile-media-providers] listener failed", error);
      }
    }
  }

  listRegistrations(): readonly MobileMediaProviderRegistration<Definition>[] {
    return this.snapshot;
  }

  getRegistration(pluginId: string): MobileMediaProviderRegistration<Definition> | undefined {
    const reg = this.registrations.get(pluginId);
    if (!reg || reg.context.signal.aborted) return undefined;
    return reg;
  }

  register(context: PluginContext, definition: Definition): Disposable {
    const registration: MobileMediaProviderRegistration<Definition> = {
      pluginId: context.pluginId,
      context,
      definition,
    };
    this.registrations.set(context.pluginId, registration);
    this.notify();
    return {
      dispose: () => {
        if (this.registrations.get(context.pluginId) !== registration) return;
        this.registrations.delete(context.pluginId);
        this.notify();
      },
    };
  }

  protected async run<T>(
    pluginId: string,
    callSignal: AbortSignal | undefined,
    execute: (instance: Instance, signal: AbortSignal) => T | Promise<T>
  ): Promise<T> {
    const reg = this.getRegistration(pluginId);
    if (!reg) {
      throw new Error(`未启用或未找到媒体插件：${pluginId}`);
    }
    const instance = this.createInstance(pluginId, reg.definition);
    const signal = callSignal
      ? AbortSignal.any([reg.context.signal, callSignal])
      : reg.context.signal;
    signal.throwIfAborted();
    const result = await execute(instance, signal);
    signal.throwIfAborted();
    if (this.getRegistration(pluginId) !== reg) throw new Error("MEDIA_PROVIDER_GONE");
    return result;
  }
}

export class MobileVideoRegistry extends MobileMediaProviderRegistry<
  VideoProviderDefinition,
  VideoInstance
> {
  constructor(readConfig: (pluginId: string) => JsonValue) {
    super((pluginId, definition) => definition.create(copyJson(readConfig(pluginId) ?? {})));
  }

  async getQualities(
    pluginId: string,
    ref: VideoRef,
    signal: AbortSignal,
    dashCodecs: readonly string[]
  ) {
    return this.run(pluginId, signal, (instance, scoped) =>
      readVideoQualities(instance, ref, scoped, dashCodecs)
    );
  }

  async cacheKey(pluginId: string, ref: VideoRef, signal?: AbortSignal): Promise<string> {
    const key = await this.run(pluginId, signal, instance =>
      instance.cacheKey(copyJson(ref as JsonValue) as VideoRef)
    );
    if (typeof key !== "string" || !key.trim()) throw new Error("MEDIA_INVALID_KEY");
    return key;
  }

  async getPlayback(
    pluginId: string,
    ref: VideoRef,
    signal?: AbortSignal,
    options?: VideoPlaybackOptions
  ): Promise<VideoPlaybackSource> {
    return validateMediaPlayback(
      "video",
      await this.run(pluginId, signal, async (instance, scoped) => {
        const input = copyJson(ref as JsonValue) as VideoRef;
        if (options?.purpose === "download" && instance.getDownload) {
          const download = await instance.getDownload(input, scoped, options);
          if (!download) throw new Error("MEDIA_DOWNLOAD_UNAVAILABLE");
          return { ...download, canDownload: true };
        }
        return instance.getPlayback(input, scoped, options);
      })
    );
  }

  async getCaptions(
    pluginId: string,
    ref: VideoRef,
    signal?: AbortSignal
  ): Promise<VideoCaptions | null> {
    return validateCaptions(
      await this.run(
        pluginId,
        signal,
        (instance, scoped) =>
          instance.getCaptions?.(copyJson(ref as JsonValue) as VideoRef, scoped) ?? null
      )
    );
  }
}

export class MobileAudioRegistry extends MobileMediaProviderRegistry<
  AudioProviderDefinition,
  AudioInstance
> {
  constructor(readConfig: (pluginId: string) => JsonValue) {
    super((pluginId, definition) => definition.create(copyJson(readConfig(pluginId) ?? {})));
  }

  async getPlayback(pluginId: string, ref: AudioRef, signal?: AbortSignal): Promise<AudioPlayback> {
    return validateMediaPlayback(
      "audio",
      await this.run(pluginId, signal, (instance, scoped) =>
        instance.getPlayback(copyJson(ref as JsonValue) as AudioRef, scoped)
      )
    );
  }

  async getCaptions(
    pluginId: string,
    ref: AudioRef,
    signal?: AbortSignal
  ): Promise<VideoCaptions | null> {
    return validateCaptions(
      await this.run(
        pluginId,
        signal,
        (instance, scoped) =>
          instance.getCaptions?.(copyJson(ref as JsonValue) as AudioRef, scoped) ?? null
      )
    );
  }
}

export function readMobileMediaPluginConfig(
  pluginId: string,
  kind: "video" | "audio" = "video"
): JsonValue {
  const snapshot = getMobileSettingSnapshot();
  if (!snapshot) return {};
  if (kind === "audio") {
    return (
      snapshot.onlineAudio?.configurations?.[pluginId] ??
      snapshot.onlineVideo?.configurations?.[pluginId] ??
      {}
    );
  }
  return snapshot.onlineVideo?.configurations?.[pluginId] ?? {};
}

export async function saveMobileMediaPluginConfig(
  pluginId: string,
  next: JsonValue,
  kind: "video" | "audio" = "video",
  updateSetting?: (updater: (previous: SettingCompat) => SettingCompat) => void
): Promise<void> {
  const database = getMobileSettingSnapshot()?.database.active;
  if (!database) return;
  await enqueueProviderConfigWrite(async () => {
    const saved = await savePluginProviderConfig(database, kind, pluginId, next);
    if (getMobileSettingSnapshot()?.database.active !== database) return;
    updateSetting?.(previous =>
      previous.database.active === database ? mergeProviderSettings(previous, saved) : previous
    );
  });
}
