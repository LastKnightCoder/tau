import { closeSync, openSync, readSync, unlinkSync, writeSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import type {
  ReplicaChangesetSource,
  ReplicaChangesetSpool,
} from "@tau/database-replication/changeset";

/** 文件由宿主的私有规划目录持有；失败、重规划和提交完成后统一释放。 */
export function createReplicaChangesetFile(
  directory: string,
  filename = join(directory, randomUUID() + ".changeset"),
  keepForParent = false
): ReplicaChangesetSpool {
  const fd = openSync(filename, "wx+", 0o600);
  const hash = createHash("sha256");
  let length = 0,
    closed = false,
    source: ReplicaChangesetSource | undefined;
  const check = () => {
    if (closed) throw new Error("变化流临时文件已关闭");
  };
  return {
    write(bytes) {
      check();
      if (source || !bytes.length || !Number.isSafeInteger(length + bytes.length))
        throw new Error("变化流临时文件不可继续写入");
      let offset = 0;
      while (offset < bytes.length) {
        const written = writeSync(fd, bytes, offset, bytes.length - offset, length + offset);
        if (!written) throw new Error("变化流临时文件写入不完整");
        offset += written;
      }
      hash.update(bytes);
      length += bytes.length;
    },
    seal() {
      check();
      return (source ??= {
        byteLength: length,
        sha256: hash.digest("hex"),
        read(offset, capacity, scratch) {
          check();
          if (
            !Number.isSafeInteger(offset) ||
            offset < 0 ||
            offset > length ||
            !Number.isSafeInteger(capacity) ||
            capacity <= 0
          )
            throw new Error("变化流临时文件读取范围无效");
          const count = Math.min(capacity, length - offset);
          const bytes = scratch ? scratch.subarray(0, count) : Buffer.allocUnsafe(count);
          const size = readSync(fd, bytes, 0, bytes.length, offset);
          return bytes.subarray(0, size);
        },
      });
    },
    close() {
      if (closed) return;
      closed = true;
      try {
        closeSync(fd);
      } finally {
        if (!keepForParent) unlinkSync(filename);
      }
    },
  };
}

export function openCaptureStream(
  file: string,
  stream: Pick<ReplicaChangesetSource, "byteLength" | "sha256">
) {
  const fd = openSync(file + ".changes", "r");
  return {
    ...stream,
    read(offset: number, capacity: number, buffer: Uint8Array = Buffer.allocUnsafe(capacity)) {
      return buffer.subarray(0, readSync(fd, buffer, 0, capacity, offset));
    },
    close: () => closeSync(fd),
  };
}
