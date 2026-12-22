import { join } from "node:path";
import { MessageChannel, Worker } from "node:worker_threads";
import { stat } from "node:fs/promises";
import type Database from "better-sqlite3";
import type { BoardWrite, BoardWriteInput, BoardWriteStep } from "./replica-write";
import {
  isolatedReplicaWrite,
  replicaDatabasePhysicalConnection,
} from "../database-replication/managed";
import { appendReplicaEvents } from "../database-replication/driver";
import { replicaEventSchema } from "../database-replication/verified-image";
import type { AppendInput, PreparedAppend } from "./prepare-append";

export type AppendWorkerResult =
  | { ok: true; value: PreparedAppend<Uint8Array> }
  | { ok: false; message: string };
export type BoardWriteReply = BoardWriteStep | { done: boolean } | { error: string };

/** 会话复用一个隔离线程，提交前以主进程本次确认的状态为准。 */
export class WhiteboardAppendWorker {
  private readonly worker: Worker;
  private pending?: {
    resolve(value: PreparedAppend<Uint8Array>): void;
    reject(error: Error): void;
  };
  private closed = false;

  constructor(workerPath = join(__dirname, "whiteboard-append-worker.js")) {
    this.worker = new Worker(workerPath);
    this.worker.on("message", (result: AppendWorkerResult) => {
      const pending = this.pending;
      this.pending = undefined;
      this.worker.unref();
      if (result.ok) pending?.resolve(result.value);
      else pending?.reject(new Error(result.message));
    });
    this.worker.once("error", error => this.fail(error));
    this.worker.once("exit", code => this.fail(new Error(`白板校验线程已退出（${code}）`)));
    this.worker.unref();
  }

  get isClosed() {
    return this.closed;
  }

  async project(
    database: Database.Database,
    input: BoardWriteInput,
    check: () => void,
    reserveWrite = false
  ) {
    const db = replicaDatabasePhysicalConnection(database);
    if (this.closed || db.memory || !db.name) return false;
    const eventSchema = replicaEventSchema(db);
    if (eventSchema === undefined) return false;
    const { dev: device, ino: inode } = await stat(db.name, { bigint: true });
    const target = { file: db.name, device, inode, eventSchema };
    return isolatedReplicaWrite(
      database,
      (snapshot, before, committed) =>
        new Promise<boolean>((resolve, reject) => {
          // 连续冲突时提前取得同一受管写入许可，规划仍在工作线程完成，不提前开启 SQLite 事务。
          if (reserveWrite) {
            check();
            before();
          }
          const { port1, port2 } = new MessageChannel();
          const close = () => {
            port1.removeAllListeners("close");
            port1.close();
            this.worker.unref();
          };
          port1.once("close", () => {
            this.worker.unref();
            reject(new Error("白板写入线程已断开"));
          });
          port1.on("message", (reply: BoardWriteReply) => {
            try {
              if ("done" in reply) {
                resolve(reply.done);
                return close();
              }
              if ("error" in reply) throw new Error(reply.error);
              if (reply.phase === "committed") committed(reply.commit);
              check();
              if (replicaEventSchema(db) !== eventSchema) throw new Error("REPLICA_PLAN_STALE");
              if (reply.phase === "before" && !reserveWrite) before();
              if (reply.phase === "events") appendReplicaEvents(db, reply.rows);
              port1.postMessage(true);
            } catch (error) {
              reject(error);
              close();
            }
          });
          this.worker.ref();
          try {
            this.worker.postMessage(
              { job: { ...input, target, snapshot } satisfies BoardWrite, port: port2 },
              [port2]
            );
          } catch (error) {
            close();
            reject(error);
          }
        })
    );
  }

  prepare(input: AppendInput): Promise<PreparedAppend<Uint8Array>> {
    if (this.closed) return Promise.reject(new Error("白板校验线程已关闭"));
    if (this.pending) return Promise.reject(new Error("白板校验必须串行执行"));
    return new Promise((resolve, reject) => {
      this.pending = { resolve, reject };
      this.worker.ref();
      try {
        this.worker.postMessage(input);
      } catch (error) {
        // 同步克隆失败时消息还没发出，线程仍可复用。
        this.pending = undefined;
        this.worker.unref();
        reject(error);
      }
    });
  }

  private fail(error: Error) {
    this.closed = true;
    const pending = this.pending;
    this.pending = undefined;
    pending?.reject(error);
    this.worker.unref();
  }

  dispose() {
    this.fail(new Error("白板会话已关闭"));
    return this.worker.terminate().then(
      () => undefined,
      error => {
        console.warn("[whiteboard-sync] 校验线程释放失败", error);
      }
    );
  }
}
