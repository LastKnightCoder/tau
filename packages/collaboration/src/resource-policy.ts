import { ASSET_PREFIX, isLocalAssetReference, isCollaborationResource } from "./protocol";
import { isPersistentResourceUrl } from "@tau/db-schema/content-resources";
import { RESOURCE_REFERENCE_PREFIX } from "@tau/db-schema/replication";

export const isManagedResource = (value: string | undefined): value is string =>
  Boolean(value && (value.startsWith(RESOURCE_REFERENCE_PREFIX) || isCollaborationResource(value)));

export function isVideoResource(name: string, mime: string): boolean {
  return mime.toLowerCase().startsWith("video/") || /\.(mp4|webm|mov|m4v|mkv|avi|ogv)$/i.test(name);
}

/** 为缺少 MIME 的历史附件识别图片文件头，不按文件名猜测内容类型。 */
export function imageMimeFromBytes(bytes: Uint8Array): string | undefined {
  const matches = (offset: number, value: number[] | string) => {
    const expected = typeof value === "string" ? [...value].map(char => char.charCodeAt(0)) : value;
    return expected.every((byte, index) => bytes[offset + index] === byte);
  };
  if (matches(0, [137, 80, 78, 71, 13, 10, 26, 10])) return "image/png";
  if (matches(0, [255, 216, 255])) return "image/jpeg";
  if (matches(0, "GIF87a") || matches(0, "GIF89a")) return "image/gif";
  if (matches(0, "RIFF") && matches(8, "WEBP")) return "image/webp";
  if (bytes.length >= 26 && matches(0, "BM")) return "image/bmp";
  if (matches(4, "ftyp") && (matches(8, "avif") || matches(8, "avis"))) return "image/avif";
  return undefined;
}

/** 托管缓存没有扩展名，展示时从原文件头补齐内容类型。 */
export function resourceMimeFromBytes(bytes: Uint8Array): string | undefined {
  if (String.fromCharCode(...bytes.subarray(4, 12)) === "ftypM4A ") return "audio/mp4";
  return imageMimeFromBytes(bytes);
}

export function collaborationAssetMime(declared: string, header: Uint8Array): string {
  const mime = declared
    .split(";")[0]
    .trim()
    .toLowerCase()
    .replace(/^image\/x-ms-bmp$/, "image/bmp");
  return /^(image\/(png|jpeg|gif|webp|avif|svg\+xml|bmp)|audio\/[a-z0-9.+-]+|video\/[a-z0-9.+-]+|application\/pdf)$/.test(
    mime
  )
    ? mime
    : (imageMimeFromBytes(header) ?? "application/octet-stream");
}

const httpUrl = (value: string): boolean => {
  try {
    const url = new URL(value);
    return (
      (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password
    );
  } catch {
    return false;
  }
};

export function isSafeResource(value: string, field = ""): boolean {
  if (value.startsWith(RESOURCE_REFERENCE_PREFIX)) {
    return false;
  }
  if (!value || value.startsWith(ASSET_PREFIX) || isLocalAssetReference(value)) return true;
  // bannerBg 可以是颜色或 CSS 渐变；带协议头的值（file:、https: 等）必须是 http(s)，
  // 其余情况只校验其中 url(...) 引用的地址。
  if (field === "bannerBg") {
    if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return httpUrl(value);
    const references = (value.match(/url\(\s*['"]?[^'")]+['"]?\s*\)/g) || []) as string[];
    return references.every(reference =>
      httpUrl(reference.replace(/url\(\s*['"]?/, "").replace(/['"]?\s*\)$/, ""))
    );
  }
  return httpUrl(value);
}

/** 表格可保留外观值和长期外链，托管地址仍要核对清单。 */
export function canKeepTableResource(reference: string, field: string, local: boolean): boolean {
  if (local) return false;
  if (/^https?:/i.test(reference)) return isPersistentResourceUrl(reference);
  return !reference.startsWith("tau-collab") && isSafeResource(reference, field);
}

/** 已发布历史仍按原协议读取。新正文只保留长期地址，网页导航由节点契约排除。 */
export function isTransientContentUrl(reference: string, field = ""): boolean {
  if (/^https?:/i.test(reference) || (/[\p{Cc}\s]/u.test(reference) && httpUrl(reference)))
    return !isPersistentResourceUrl(reference);
  if (field !== "bannerBg" || !/url\(/i.test(reference)) return false;
  const urls = [...reference.matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/gi)];
  return (
    urls.length !== (reference.match(/url\(/gi)?.length ?? 0) ||
    urls.some(match => !isPersistentResourceUrl(match[1].trim()))
  );
}

export function assertContentResourceUrl(
  reference: string,
  field = "",
  retained?: (reference: string) => boolean
) {
  if (
    isTransientContentUrl(reference, field) &&
    !(isSafeResource(reference, field) && retained?.(reference))
  )
    throw new Error("正文资源地址无法跨设备长期读取，请先保存为本地附件，原正文保留");
}
