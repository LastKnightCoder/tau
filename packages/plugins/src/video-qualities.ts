import { copyJson } from "./values";
import type { VideoInstance, VideoQuality, VideoRef } from "./video";

/** 两端共用的提供方边界。旧提供方和没有第二种可选画质的来源不显示菜单。 */
export async function readVideoQualities(
  instance: VideoInstance,
  ref: VideoRef,
  signal: AbortSignal,
  dashCodecs: readonly string[]
): Promise<VideoQuality[]> {
  if (!instance.getQualities) return [];
  const options = await instance.getQualities(copyJson(ref) as VideoRef, signal, {
    dashCodecs: [...dashCodecs],
  });
  signal.throwIfAborted();
  if (!Array.isArray(options) || options.length > 64) throw new Error("MEDIA_INVALID_QUALITIES");
  const seen = new Set<string>();
  const items: VideoQuality[] = [];
  for (const option of options) {
    if (
      typeof option?.label !== "string" ||
      !option.label.trim() ||
      option.label.length > 64 ||
      typeof option.ref !== "object" ||
      !option.ref ||
      Array.isArray(option.ref)
    )
      throw new Error("MEDIA_INVALID_QUALITIES");
    const selected = copyJson(option.ref) as VideoRef;
    const key = instance.cacheKey(selected);
    if (typeof key !== "string" || !key) throw new Error("MEDIA_INVALID_KEY");
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({ label: option.label.trim(), ref: selected, current: option.current === true });
  }
  return items.length === 1 && items[0].current ? [] : items;
}
