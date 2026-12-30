import { mkdir, lstat, open, rm } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { RESOURCE_REFERENCE_PREFIX, resourceReferenceId } from "@tau/db-schema/replication";
import type { ReplicaResourceFiles } from "./resource-files";
import { isLocalAssetReference, ASSET_PREFIX } from "@tau/collaboration";

export async function prepareReplicaBytes(
  bytes: Uint8Array,
  input: Pick<Parameters<typeof prepareReplicaFileSource>[1], "directory" | "files" | "check">
): Promise<string> {
  input.check();
  await mkdir(input.directory, { recursive: true });
  const info = await lstat(input.directory);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("资源暂存目录不是普通目录");
  const path = join(input.directory, `.resource-input-${randomUUID()}.tmp`);
  const file = await open(path, "wx", 0o600);
  try {
    input.check();
    await file.writeFile(bytes);
    await file.sync();
    await file.close();
    input.check();
    return await input.files.importFile(path, input.check);
  } finally {
    await file.close().catch(() => undefined);
    await rm(path, { force: true });
  }
}

/** 文件来源先保全原字节，再交业务事务保存规范引用。 */
export async function prepareReplicaFileSource(
  reference: string,
  input: {
    readonly files: Pick<ReplicaResourceFiles, "importFile">;
    readonly directory: string;
    readonly localPath: (reference: string) => string | null;
    readonly download: (
      url: string
    ) => Promise<Pick<Response, "ok" | "status" | "headers" | "body">>;
    readonly check: () => void;
    readonly unavailable?: (reference: string) => string;
    readonly unresolved?: (reference: string, check: () => void) => string;
  }
): Promise<string> {
  input.check();
  if (reference.startsWith(RESOURCE_REFERENCE_PREFIX)) {
    resourceReferenceId(reference);
    return reference;
  }
  const local = input.localPath(reference);
  if (local) {
    try {
      return await input.files.importFile(local, input.check);
    } catch (error) {
      input.check();
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || !input.unavailable) throw error;
      try {
        await lstat(local);
      } catch (missing) {
        if ((missing as NodeJS.ErrnoException).code === "ENOENT")
          return input.unavailable(reference);
        throw missing;
      }
      throw error;
    }
  }
  if (!/^https?:\/\//i.test(reference)) {
    if (input.unresolved) return input.unresolved(reference, input.check);
    if (
      input.unavailable &&
      (isLocalAssetReference(reference) || reference.startsWith(ASSET_PREFIX))
    )
      return input.unavailable(reference);
    throw new Error("文件来源不可用，原资料保留");
  }
  const response = await input.download(reference);
  try {
    input.check();
    // 只有旧会话保留了展示原行，可把失效的附件地址登记为缺件。
    if (response.status === 404 && input.unresolved)
      return input.unresolved(reference, input.check);
    if (!response.ok) throw new Error(`文件来源下载失败: ${response.status}`);
    // 这里请求整份原件，分段的 Content-Length 只能证明本段完整。
    if (response.status !== 200 || response.headers.has("content-range"))
      throw new Error("文件来源未返回完整原件，原资料保留");
    const length = response.headers.get("content-length");
    if (length !== null && !/^\d+$/.test(length)) throw new Error("文件来源长度无效，原资料保留");
    const encoding = response.headers.get("content-encoding")?.toLowerCase();
    const expected =
      (!encoding || encoding === "identity") && length !== null ? Number(length) : undefined;
    if (!response.body && expected !== 0) throw new Error("文件来源缺少响应体，原资料保留");
    if (expected !== undefined && !Number.isSafeInteger(expected))
      throw new Error("文件来源长度超过容量，原资料保留");
    await mkdir(input.directory, { recursive: true });
    input.check();
    const info = await lstat(input.directory);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("资源暂存目录不是普通目录");
    const temporary = join(input.directory, `.resource-input-${randomUUID()}.tmp`);
    const file = await open(temporary, "wx", 0o600);
    try {
      const reader = response.body?.getReader();
      let received = 0;
      try {
        while (reader) {
          input.check();
          const next = await reader.read();
          input.check();
          if (next.done) break;
          received += next.value.byteLength;
          if (!Number.isSafeInteger(received) || (expected !== undefined && received > expected))
            throw new Error("文件来源长度不一致，原资料保留");
          await file.writeFile(next.value);
        }
      } finally {
        await reader?.cancel().catch(() => undefined);
        reader?.releaseLock();
      }
      if (expected !== undefined && received !== expected)
        throw new Error("文件来源未完整下载，原资料保留");
      await file.sync();
      await file.close();
      input.check();
      return await input.files.importFile(temporary, input.check);
    } finally {
      await file.close().catch(() => undefined);
      await rm(temporary, { force: true });
    }
  } finally {
    if (response.body && !response.body.locked) await response.body.cancel().catch(() => undefined);
  }
}
