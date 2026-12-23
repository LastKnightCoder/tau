import { parentPort, type MessagePort } from "node:worker_threads";
import type { BoardWrite, BoardWriteStep } from "../modules/whiteboard-documents/replica-write";
import { WhiteboardAppendCandidate } from "../modules/whiteboard-documents/append-candidate";
import type { AppendInput } from "../modules/whiteboard-documents/prepare-append";
import type { AppendWorkerResult } from "../modules/whiteboard-documents/append-worker";

const candidate = new WhiteboardAppendCandidate();
// 主进程拒绝旧计划后可立即重试，而旧端口的关闭通知可能晚到。连接和候选必须等上一项彻底释放后才可复用。
let pending = Promise.resolve();
parentPort?.on("message", (input: AppendInput | { job: BoardWrite; port: MessagePort }) => {
  if ("job" in input) {
    const { job, port } = input;
    let cancelled = false;
    port.once("close", () => {
      cancelled = true;
    });
    const confirm = (step: BoardWriteStep) =>
      new Promise<void>((resolve, reject) => {
        const closed = () => reject(new Error("REPLICA_PLAN_CANCELLED"));
        if (cancelled) return closed();
        port.once("close", closed);
        port.once("message", () => {
          port.off("close", closed);
          resolve();
        });
        port.postMessage(step);
      });
    pending = pending
      .then(async () => {
        if (cancelled) return false;
        const { writeBoardReplica } = await import("../modules/whiteboard-documents/replica-write");
        return writeBoardReplica(job, confirm, candidate);
      })
      .then(
        done => port.postMessage({ done }),
        error => port.postMessage({ error: error instanceof Error ? error.message : String(error) })
      )
      .finally(() => port.close());
    return;
  }
  pending = pending
    .then(() => candidate.prepare(input))
    .then(
      value => {
        // 直接移交 UTF-8，避免大段 JSON 在主进程中再次反序列化和转码。
        const { projection } = value;
        const buffers = [projection.state.buffer as ArrayBuffer];
        const encoder = new TextEncoder();
        const encode = (text: string | Uint8Array) => {
          const bytes = typeof text === "string" ? encoder.encode(text) : text;
          buffers.push(bytes.buffer as ArrayBuffer);
          return bytes;
        };
        const result = {
          ...value,
          projection: {
            ...projection,
            snapshot: encode(projection.snapshot),
            pages: projection.pages.map(page => ({ ...page, data: encode(page.data) })),
          },
        };
        parentPort?.postMessage({ ok: true, value: result } satisfies AppendWorkerResult, buffers);
      },
      error => {
        parentPort?.postMessage({
          ok: false,
          message: error instanceof Error ? error.message : String(error),
        } satisfies AppendWorkerResult);
      }
    );
});
