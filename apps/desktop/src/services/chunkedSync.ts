import { invoke } from "@/electron";
import { withModule } from "@/commands/module-init";
import { bindDatabaseCommands } from "@/services/command-context";
import type { LibraryFileContext } from "@/commands/contracts/library-storage";
function fileCall<T>(channel: string, ...args: unknown[]): Promise<T> {
  return withModule("file", () => invoke<T>(channel, ...args));
}
import {
  CHUNK_BYTES,
  uploadChunkedFile,
  downloadChunkedFile,
  type ChunkDownloadOptions,
  type ChunkManifest,
  type ObjectStorage,
} from "@tau/db-schema/sync-protocol";
export const chunkDigest = async (bytes: Uint8Array) => {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)));
  return [...hash].map(byte => byte.toString(16).padStart(2, "0")).join("");
};
export async function uploadChunkedPath(
  store: ObjectStorage,
  object: string,
  filePath: string,
  name: string,
  onChunk?: (bytes: number) => void,
  previousManifest?: ChunkManifest
) {
  const size = await fileCall<number>("sync:file-size", filePath);
  return uploadChunkedFile(
    store,
    object,
    name,
    {
      size,
      read: (offset, length) => fileCall<Uint8Array>("sync:file-read", filePath, offset, length),
      assertUnchanged: async () => {
        if ((await fileCall<number>("sync:file-size", filePath)) !== size)
          throw new Error("同步期间本地文件已变化");
      },
    },
    chunkDigest,
    undefined,
    onChunk,
    previousManifest
  );
}
export async function downloadChunkedPath(
  store: Pick<ObjectStorage, "downloadFile">,
  object: string,
  target: string,
  options: Pick<ChunkDownloadOptions, "expectedName" | "onProgress" | "manifest"> & {
    localPath?: string;
  } = {}
) {
  await fileCall("sync:file-write", target, 0, new Uint8Array());
  return downloadChunkedFile(
    store,
    object,
    (bytes, offset) => fileCall<void>("sync:file-write", target, offset, bytes),
    chunkDigest,
    undefined,
    {
      expectedName: options.expectedName,
      manifest: options.manifest,
      onProgress: options.onProgress,
      readLocalChunk: options.localPath
        ? (offset, length) =>
            fileCall<Uint8Array | null>("sync:file-read-local", options.localPath, offset, length)
        : undefined,
    }
  );
}

export const syncFileSize = (filePath: string) => fileCall<number>("sync:file-size", filePath);

/** 本地分块读取会拒绝文件或其父目录为链接的情况。 */
export async function readLocalFileBlob(
  path: string,
  type: string,
  context: LibraryFileContext,
  signal: AbortSignal
) {
  const call = bindDatabaseCommands({ invoke }, { ...context, signal }).invoke;
  return withModule("file", async () => {
    // 满屏图片同时取源时，避免为每张小图预分配完整同步分块。
    const length = Math.min(CHUNK_BYTES, 512 * 1024);
    const parts: Uint8Array<ArrayBuffer>[] = [];
    for (let offset = 0; ; offset += length) {
      const bytes = await call<Uint8Array<ArrayBuffer> | null>(
        "sync:file-read-local",
        path,
        offset,
        length
      );
      if (!bytes) return null;
      parts.push(bytes);
      if (bytes.byteLength < length) return new Blob(parts, { type });
    }
  });
}

export async function writeBlobToLocalFile(
  target: string,
  blob: Blob,
  context: LibraryFileContext,
  signal?: AbortSignal
) {
  const call = bindDatabaseCommands({ invoke }, context).invoke;
  await withModule("file", async () => {
    try {
      signal?.throwIfAborted();
      await call("sync:file-write", target, 0, new Uint8Array());
      for (let offset = 0; offset < blob.size; offset += CHUNK_BYTES) {
        signal?.throwIfAborted();
        const bytes = new Uint8Array(await blob.slice(offset, offset + CHUNK_BYTES).arrayBuffer());
        signal?.throwIfAborted();
        await call("sync:file-write", target, offset, bytes);
      }
    } catch (error) {
      await call("remove-file", target).catch(cleanup =>
        console.warn("资源暂存文件清理失败", cleanup)
      );
      throw error;
    }
  });
}
