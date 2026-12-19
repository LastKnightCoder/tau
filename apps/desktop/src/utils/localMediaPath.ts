import {
  convertFileSrc,
  getDirectoryName,
  getFileExtension,
  getHomeDir,
  readBinaryFile,
} from "@/commands/file";
import { resolvePath } from "@/commands/extra";
import {
  libraryResourceUrl,
  normalizeLocalResourcePath,
  resolveLibraryResourcePath,
  isLegacyResourceUrl,
  storedFilePath,
} from "@tau/shared/resource-path";
import { readLibraryFileContext, resolveLibraryResource } from "@/commands/library-storage";
import { RESOURCE_REFERENCE_PREFIX } from "@tau/db-schema/replication";
import type { LibraryFileContext } from "@/commands/contracts/library-storage";
import { bindDatabaseCommands } from "@/services/command-context";
import { readLocalFileBlob } from "@/services/chunkedSync";

const fileDirCache = new Map<string, string>();

// Electron 会在跨进程错误前附加通道信息。历史缺件没有可供轮询下载的原件。
export const isOriginalUnavailable = (error: unknown) =>
  String(error).includes("RESOURCE_ORIGINAL_UNAVAILABLE");

const tryDecodeURIComponent = (value: string) => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

const isHttpUrl = (value: string) => /^https?:\/\//i.test(value);

const isWindowsAbsolutePath = (value: string) =>
  /^[a-zA-Z]:[\\/]/.test(value) || /^\\\\/.test(value);

const isAbsoluteFilePath = (value: string) => value.startsWith("/") || isWindowsAbsolutePath(value);

export const isLocalMediaPath = (value: string) =>
  value.startsWith(RESOURCE_REFERENCE_PREFIX) ||
  isAbsoluteFilePath(value) ||
  /^file:/i.test(value) ||
  isLegacyResourceUrl(value) ||
  !/^[a-z][a-z\d+.-]*:/i.test(value);

const normalizeSlash = (value: string) => value.replace(/\\/g, "/");

const isSubPath = (value: string, basePath: string) => {
  const normalizedValue = normalizeSlash(value);
  const normalizedBase = normalizeSlash(basePath).replace(/\/+$/, "");
  if (!normalizedBase) {
    return false;
  }
  return normalizedValue === normalizedBase || normalizedValue.startsWith(`${normalizedBase}/`);
};

export const getMediaMimeType = (ext: string): string => {
  const mimeTypes: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".bmp": "image/bmp",
    ".svg": "image/svg+xml",
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".ogg": "audio/ogg",
    ".opus": "audio/ogg",
    ".m4a": "audio/mp4",
    ".aac": "audio/aac",
    ".flac": "audio/flac",
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".mov": "video/quicktime",
    ".mkv": "video/x-matroska",
  };
  return mimeTypes[ext.toLowerCase()] || "application/octet-stream";
};

export type LocalMediaPreviewMethod = "localhost" | "blob";

/** 旧图片只允许从原挂载对应的 resources 直属文件恢复，切库后不按同名文件重找。 */
export async function readLegacyImagePreview(source: string, preview: string, signal: AbortSignal) {
  const reference = normalizeLocalResourcePath(source.trim());
  const match = /^~\/\.editor\/resources\/[^./:][^/:]*(\.[a-zA-Z\d]+)$/.exec(reference);
  if (!match) return;
  const type = getMediaMimeType(match[1]);
  if (!type.startsWith("image/")) return;
  const context = await readLibraryFileContext();
  signal.throwIfAborted();
  if (libraryResourceUrl(reference, context) !== preview) return;
  return readLocalFileBlob(resolveLibraryResourcePath(reference, context), type, context, signal);
}

export const toLocalMediaPreviewUrl = async (
  absolutePath: string,
  input?: LibraryFileContext
): Promise<{ url: string; method: LocalMediaPreviewMethod }> => {
  const context = input ?? (await readLibraryFileContext().catch(() => undefined));
  let path = absolutePath;
  if (path.startsWith(RESOURCE_REFERENCE_PREFIX)) {
    if (!context) throw new Error("本库附件缺少资料库上下文");
    path = await resolveLibraryResource(path, context);
  }
  const editorDir = context?.directory;
  if (
    editorDir &&
    (isSubPath(path, editorDir) ||
      /\.(?:mp3|wav|ogg|opus|m4a|aac|flac|mp4|webm|mov|mkv|avi|ogv|m4v)$/i.test(path)) &&
    !["collaboration", "local-content", "whiteboard-documents"].some(folder =>
      isSubPath(path, `${normalizeSlash(editorDir)}/${folder}`)
    )
  ) {
    const url = await convertFileSrc(path, context);
    return { url, method: "localhost" };
  }

  const read = context
    ? bindDatabaseCommands({ readBinaryFile }, context).readBinaryFile
    : readBinaryFile;
  const data = (await read(path)) as Uint8Array<ArrayBuffer>;
  const ext = await getFileExtension(path);
  const blob = new Blob([data], { type: getMediaMimeType(ext) });
  return { url: URL.createObjectURL(blob), method: "blob" };
};

export const isDirectMediaUrl = (value: string) => {
  if (!value) {
    return false;
  }
  return /^(?:data:|blob:|http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?=[:/?#]|$))/i.test(value);
};

const getSearchParamsFromLocation = () => {
  if (typeof window === "undefined") {
    return new URLSearchParams();
  }

  if (window.location.search) {
    return new URLSearchParams(window.location.search);
  }

  const hash = window.location.hash || "";
  const queryIndex = hash.indexOf("?");
  if (queryIndex >= 0) {
    const queryString = hash.slice(queryIndex + 1);
    return new URLSearchParams(queryString);
  }

  return new URLSearchParams();
};

const getCurrentFilePathFromSearch = () => {
  if (typeof window === "undefined") {
    return "";
  }

  const params = getSearchParamsFromLocation();
  const encodedFilePath = params.get("filePath") || "";
  return tryDecodeURIComponent(encodedFilePath);
};

const expandHomeDir = async (value: string) => {
  if (!value.startsWith("~")) {
    return value;
  }
  const homeDir = normalizeSlash(await getHomeDir()).replace(/\/+$/, "");
  return `${homeDir}${value.slice(1)}`;
};

const normalizeAbsolutePath = async (value: string) => {
  try {
    return await resolvePath(value);
  } catch {
    return value;
  }
};

const resolveRelativePath = async (value: string) => {
  const currentFilePath = getCurrentFilePathFromSearch();
  if (!currentFilePath) {
    return value;
  }

  let currentDir = fileDirCache.get(currentFilePath);
  if (!currentDir) {
    try {
      currentDir = await getDirectoryName(currentFilePath);
      fileDirCache.set(currentFilePath, currentDir);
    } catch {
      return value;
    }
  }

  const baseDir = currentDir.replace(/[\\/]+$/, "");
  const joinedPath = `${baseDir}/${value}`;
  return normalizeAbsolutePath(joinedPath);
};

export const resolveLocalMediaPath = async (rawValue: string, input?: LibraryFileContext) => {
  const trimmedValue = (rawValue || "").trim();
  if (!trimmedValue) {
    return "";
  }

  const context = input ?? (await readLibraryFileContext().catch(() => undefined));
  if (trimmedValue.startsWith(RESOURCE_REFERENCE_PREFIX)) {
    if (!context) throw new Error("本库附件缺少资料库上下文");
    return resolveLibraryResource(trimmedValue, context);
  }
  if (context) {
    const resolved = resolveLibraryResourcePath(trimmedValue, context);
    if (resolved !== trimmedValue || isAbsoluteFilePath(resolved))
      return normalizeAbsolutePath(resolved);
  }
  if (
    !context &&
    /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):24678\/(?:libraries|resources)\//i.test(
      trimmedValue
    )
  )
    throw new Error("本库资源缺少资料库上下文");
  if (isDirectMediaUrl(trimmedValue) || isHttpUrl(trimmedValue)) {
    return trimmedValue;
  }

  const value = normalizeLocalResourcePath(storedFilePath(trimmedValue) ?? trimmedValue);
  if (value.startsWith("~/.editor/")) throw new Error("本库资源缺少资料库上下文");

  const homeExpandedPath = await expandHomeDir(value);

  if (isAbsoluteFilePath(homeExpandedPath)) {
    return normalizeAbsolutePath(homeExpandedPath);
  }

  return resolveRelativePath(homeExpandedPath);
};
