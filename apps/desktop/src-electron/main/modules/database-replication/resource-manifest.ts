import { open } from "node:fs/promises";
import { createHash } from "node:crypto";
import { readResourceManifest } from "@tau/db-schema/replication";
import {
  CHUNK_BYTES,
  MANIFEST_BYTES,
  STORAGE_PROTOCOL,
  rootPayload,
  type ChunkManifest,
} from "@tau/db-schema/sync-protocol";

const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export async function resourceFileManifest(
  path: string,
  check: () => void,
  saveChunk?: (hash: string, bytes: Buffer) => Promise<void>
) {
  const file = await open(path, "r");
  try {
    const before = await file.stat();
    if (!before.isFile() || !Number.isSafeInteger(before.size))
      throw new Error("资源来源不是普通文件");
    const manifest: ChunkManifest = {
      format: STORAGE_PROTOCOL.format,
      version: STORAGE_PROTOCOL.version,
      name: "resource",
      size: before.size,
      rootHash: "",
      chunks: [],
    };
    for (let offset = 0; offset < before.size; offset += CHUNK_BYTES) {
      check();
      const bytes = Buffer.alloc(Math.min(CHUNK_BYTES, before.size - offset));
      let total = 0;
      while (total < bytes.length) {
        const read = await file.read(bytes, total, bytes.length - total, offset + total);
        if (!read.bytesRead) throw new Error("资源导入期间文件缩短，原资料保留");
        total += read.bytesRead;
      }
      const hash = digest(bytes);
      await saveChunk?.(hash, bytes);
      manifest.chunks.push({ size: bytes.length, sha256: hash });
      if (manifest.chunks.length * 100 > MANIFEST_BYTES)
        throw new Error("资源清单超过容量，原文件保留");
    }
    manifest.rootHash = digest(rootPayload(manifest));
    readResourceManifest(manifest, digest);
    const after = await file.stat();
    if (
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs
    )
      throw new Error("资源导入期间来源已变化，原资料保留");
    return manifest;
  } finally {
    await file.close();
  }
}
