import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { CollaborationError } from "@tau/collaboration";
import type { prepareBlocks, prepareSnapshot } from "./prepare-blocks";
import type {
  initializeDocument,
  inspectDocument,
  prepareReconciliation,
} from "./prepare-node-document";

type Operations = {
  initialize: typeof initializeDocument;
  inspect: typeof inspectDocument;
  reconcile: typeof prepareReconciliation;
  blocks: typeof prepareBlocks;
  snapshot: typeof prepareSnapshot;
};
type Kind = keyof Operations;
type Outputs = { [K in Kind]: Awaited<ReturnType<Operations[K]>> };
export type ContentJob = { [K in Kind]: { kind: K; input: Parameters<Operations[K]>[0] } }[Kind];
export type ContentReply<K extends Kind = Kind> =
  | { result: Outputs[K] }
  | { error: string; code?: string; status?: number };

const entryPath = join(__dirname, "content-preparation-worker.js");
let active: { worker: Worker; entry: string } | undefined;
let idle: ReturnType<typeof setTimeout> | undefined;
let queue = Promise.resolve();

// 从 IPC 或工作线程回调进入时，第一次 immediate 仍可能在本轮执行。
export async function yieldContentTask() {
  await setImmediate();
  await setImmediate();
}

function retire(worker: Worker) {
  if (active?.worker !== worker) return;
  active = undefined;
  void worker.terminate();
}

function acquire(entry: string) {
  clearTimeout(idle);
  if (active?.entry === entry) return active.worker;
  if (active) retire(active.worker);
  const worker = new Worker(entry);
  active = { worker, entry };
  worker.once("error", () => retire(worker));
  worker.once("exit", () => {
    if (active?.worker === worker) active = undefined;
  });
  return worker;
}

async function execute<K extends Kind>(
  kind: K,
  input: Parameters<Operations[K]>[0],
  entry: string
): Promise<Outputs[K]> {
  const worker = acquire(entry);
  worker.ref();
  try {
    const reply = await new Promise<ContentReply<K>>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timeout);
        worker.off("message", message);
        worker.off("error", fail);
        worker.off("exit", exit);
        worker.off("messageerror", fail);
      };
      const message = (value: ContentReply<K>) => {
        cleanup();
        resolve(value);
      };
      const fail = (error: unknown) => {
        cleanup();
        retire(worker);
        reject(error);
      };
      const exit = () => fail(new Error("正文准备线程已退出"));
      const timeout = setTimeout(() => fail(new Error("正文准备超时")), 60_000);
      worker.once("message", message);
      worker.once("error", fail);
      worker.once("exit", exit);
      worker.once("messageerror", fail);
      try {
        worker.postMessage({ kind, input });
      } catch (error) {
        fail(error);
      }
    });
    if ("error" in reply) {
      if (reply.code) throw new CollaborationError(reply.code, reply.error, reply.status);
      throw new Error(reply.error);
    }
    return reply.result;
  } finally {
    if (active?.worker === worker) {
      idle = setTimeout(() => retire(worker), 5000);
      idle.unref();
      worker.unref();
    }
  }
}

// 串行展开整篇正文，上一份输入失败不能阻塞后续文档。
export function runContentJob<K extends Kind>(
  kind: K,
  input: Parameters<Operations[K]>[0],
  entry = (import.meta.env?.MODE === "test" && process.env.TAU_TEST_CONTENT_WORKER) || entryPath
): Promise<Outputs[K]> {
  const task = queue.then(() => execute<K>(kind, input, entry));
  queue = task.then(
    () => undefined,
    () => undefined
  );
  return task;
}
