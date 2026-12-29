import { boundedSize } from "@tau/database-replication/event-window";
import { dirname } from "node:path";
import {
  applyVerifiedChanges,
  readCapturedChanges,
  visitCapturePages,
  type ReplicaChangesetSpool,
} from "@tau/database-replication/changeset";
import type { ReplicaDriver, CapturedRow, NativeScalar } from "@tau/database-replication/driver";
import type { ReplicaStreamedInstall } from "@tau/database-replication/store";
import { createReplicaChangesetFile } from "./changeset-file";
import type { FieldValue, LogicalRow, ReplicaEvent } from "@tau/db-schema/replication";
import { closeSync, openSync, readSync, unlinkSync, writeSync } from "node:fs";
import { hash } from "node:crypto";

// 仅供一次隔离规划使用。大值按摘要写入私有临时文件，避免同时驻留旧行、事件与合并结果。
export class ReplayFields {
  private fd?: number;
  private scratch?: Buffer;
  private length = 0;
  private eventBudget = 64 * 1024 * 1024;
  private failure?: unknown;
  private readonly spools: ReplicaChangesetSpool[] = [];
  private readonly positions = new Map<string, number>();
  private readonly stagedScalars = new WeakSet<object>();

  constructor(private readonly file: string) {}

  private reader(offset: number, length: number, key: string, encoding?: "utf8" | "hex") {
    return () => {
      try {
        if (this.fd === undefined) throw new Error("REPLICA_PLAN_CANCELLED");
        // 只有转为不可变字符串的读取可以共享缓冲区，返回给 SQLite 的二进制值独立持有。
        const bytes =
          encoding && length <= 512 * 1024
            ? (this.scratch ??= Buffer.allocUnsafe(512 * 1024)).subarray(0, length)
            : Buffer.allocUnsafe(length);
        let at = 0;
        while (at < length) {
          const n = readSync(this.fd, bytes, at, length - at, offset + at);
          if (!n) throw new Error("REPLICA_CHANGESET_DAMAGED: 临时字段不完整");
          at += n;
        }
        if (hash("sha256", bytes) !== key)
          throw new Error("REPLICA_CHANGESET_DAMAGED: 临时字段摘要不符");
        return encoding ? bytes.toString(encoding) : bytes;
      } catch (error) {
        // codec 可能把读取失败报告成业务冲突，这次规划必须整体撤销。
        this.failure = error;
        throw error;
      }
    };
  }

  private store(value: string | Uint8Array, encoding: "utf8" | "hex" = "utf8") {
    this.fd ??= openSync(this.file, "wx+", 0o600);
    const bytes = typeof value === "string" ? Buffer.from(value, encoding) : value;
    if (typeof value === "string" && encoding === "hex" && bytes.toString("hex") !== value)
      throw new Error("REPLICA_CHANGESET_DAMAGED: 二进制字段编码无效");
    const key = hash("sha256", bytes);
    const length = bytes.length;
    let offset = this.positions.get(key);
    if (offset === undefined) {
      offset = this.length;
      let at = 0;
      while (at < length) {
        const n = writeSync(this.fd, bytes, at, length - at, offset + at);
        if (!n) throw new Error("临时字段未完整写入");
        at += n;
      }
      this.length += length;
      this.positions.set(key, offset);
    }
    return this.reader(offset, length, key, typeof value === "string" ? encoding : undefined);
  }

  private retain(field: FieldValue) {
    if (field.kind !== "values") return;
    for (const [index, scalar] of field.values.entries()) {
      if (
        (scalar.kind !== "text" && scalar.kind !== "blob") ||
        this.stagedScalars.has(scalar) ||
        scalar.value.length < 32768
      )
        continue;
      // 原标量仍是二进制校验缓存的键，原地改写 getter 会让缓存一直保留正文。
      const staged = Object.defineProperty({ kind: scalar.kind }, "value", {
        enumerable: true,
        configurable: true,
        get: this.store(scalar.value, scalar.kind === "blob" ? "hex" : "utf8"),
      });
      this.stagedScalars.add(staged);
      Object.defineProperty(field.values, index, { value: staged });
    }
  }

  private stageValues(values: readonly (NativeScalar | undefined)[]) {
    for (const [index, value] of values.entries())
      if ((typeof value === "string" || value instanceof Uint8Array) && value.length >= 32768)
        Object.defineProperty(values, index, {
          enumerable: true,
          configurable: true,
          get: this.store(value),
        });
    return values;
  }

  stageRow({
    table,
    operation,
    indirect,
    primaryKey,
    oldValues,
    newValues,
  }: CapturedRow): CapturedRow {
    return {
      table,
      operation,
      indirect,
      primaryKey,
      oldValues: this.stageValues(oldValues),
      newValues: this.stageValues(newValues),
    };
  }

  install(driver: ReplicaDriver, path: string): Buffer | ReplicaStreamedInstall {
    const create = () => createReplicaChangesetFile(dirname(path));
    const input = readCapturedChanges(driver, () => {
      const file = create();
      this.spools.push(file);
      return file;
    });
    if (Buffer.isBuffer(input)) return input;
    const rows: CapturedRow[] = [];
    visitCapturePages(driver, input, page => {
      for (const row of page) rows.push(this.stageRow(row));
    });
    return {
      rows,
      byteLength: input.byteLength,
      apply: (writer, tables) => {
        const allowed = new Set(tables);
        applyVerifiedChanges(writer, input, tables, create, row => {
          if (!allowed.has(row.table)) throw new Error("REPLICA_PLAN_INVALID");
        });
        this.check();
      },
    };
  }
  // 冻结副本中的事件已核对分片并转换到当前规则。后续扫描只从本次私有文件回读该结果。
  stageEvent(event: ReplicaEvent) {
    if (!this.eventBudget) return;
    const limit = Math.min(this.eventBudget, 256 * 1024);
    const size = boundedSize(event, limit);
    if (size > limit) return;
    this.eventBudget -= size;
    const read = this.store(JSON.stringify(event));
    return () => {
      const material = read();
      if (typeof material !== "string") throw new Error("REPLICA_PLAN_INVALID");
      const restored = JSON.parse(material) as ReplicaEvent;
      this.stage(restored);
      return restored;
    };
  }
  stage(input: ReplicaEvent | LogicalRow) {
    try {
      if ("mutations" in input) {
        for (const mutation of input.mutations)
          if (mutation.kind !== "delete")
            for (const field of Object.values(mutation.fields)) this.retain(field);
      } else for (const field of Object.values(input.fields)) this.retain(field.value);
    } catch (error) {
      this.failure = error;
      throw error;
    }
  }
  check() {
    if (this.failure) throw this.failure;
  }
  close() {
    if (this.fd !== undefined) {
      closeSync(this.fd);
      this.fd = undefined;
      unlinkSync(this.file);
    }
    for (const file of this.spools) file.close();
  }
}
