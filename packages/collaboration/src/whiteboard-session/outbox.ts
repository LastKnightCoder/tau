import type { DraftCommand, DraftResponse } from "./outbox.worker";
import type { PendingWhiteboardUpdate, WhiteboardOutbox } from "./client";

type DraftReceipt = Exclude<DraftResponse, { error: string }>;

/** 每个窗口共用一个草稿写入线程，避免输入、排版和重绘延迟耐久事务。 */
export class IndexedWhiteboardOutbox implements WhiteboardOutbox {
  constructor(private readonly measure = false) {}
  private writer?: Worker;
  private sequence = 0;
  private pending = new Map<
    number,
    {
      method: DraftCommand["method"];
      resolve(reply: DraftReceipt): void;
      reject(error: Error): void;
    }
  >();

  private start() {
    const writer = new Worker(new URL("./outbox.worker.ts", import.meta.url), { type: "module" });
    // Chromium 会把普通 Worker 回信排在输入后的绘制之后。每个窗口单独接收无内容的落盘回执。
    const receive = (data: DraftResponse) => {
      const request = this.pending.get(data.id);
      if (!request) return;
      this.pending.delete(data.id);
      if ("error" in data) request.reject(new Error(data.error));
      else request.resolve(data);
    };
    writer.onmessage = ({ data }: MessageEvent<DraftResponse>) => receive(data);
    let receipts: BroadcastChannel | undefined;
    try {
      receipts = new BroadcastChannel(crypto.randomUUID());
      receipts.onmessage = ({ data }: MessageEvent<DraftReceipt>) => {
        const request = this.pending.get(data?.id);
        if (request && request.method !== "list" && Number.isFinite(data.durableAt)) receive(data);
      };
      writer.postMessage({ receiptChannel: receipts.name });
    } catch {
      receipts?.close();
    }
    writer.onmessageerror = writer.onerror = () => {
      if (writer !== this.writer) return;
      receipts?.close();
      writer.terminate();
      this.writer = undefined;
      for (const request of this.pending.values()) request.reject(new Error("白板草稿线程已中断"));
      this.pending.clear();
    };
    return writer;
  }
  prepare() {
    if (this.writer || typeof Worker === "undefined") return;
    try {
      this.writer = this.start();
      this.writer.postMessage({ prepare: true });
    } catch {
      // 预热失败时由实际读取重新创建线程，不能把异常当作没有草稿。
      this.writer?.terminate();
      this.writer = undefined;
    }
  }
  private send(command: DraftCommand) {
    return new Promise<DraftReceipt>((resolve, reject) => {
      const writer = (this.writer ??= this.start());
      const id = ++this.sequence;
      writer.postMessage({ id, command });
      this.pending.set(id, { method: command.method, resolve, reject });
    });
  }
  async list(...args: Parameters<WhiteboardOutbox["list"]>) {
    const { records } = await this.send({ method: "list", args });
    if (!records) throw new Error("白板草稿读取失败");
    return records;
  }
  async put(record: PendingWhiteboardUpdate) {
    const start = performance.now();
    const { durableAt } = await this.send({ method: "put", record });
    if (durableAt == null) throw new Error("白板草稿写入未确认");
    if (this.measure)
      performance.measure("whiteboard-draft", {
        start,
        end: performance.now(),
        detail: {
          bytes: record.update.byteLength,
          elapsedMs: durableAt - performance.timeOrigin - start,
        },
      });
  }
  async removeUnchanged(records: readonly PendingWhiteboardUpdate[]) {
    if (records.length) await this.send({ method: "removeUnchanged", records });
  }
  async remove(ids: readonly string[]) {
    await this.send({ method: "remove", ids });
  }
}
