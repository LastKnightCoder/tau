/// <reference lib="webworker" />
import { alternateWhiteboardDatabaseName } from "./types";
import type { PendingWhiteboardUpdate, WhiteboardOutbox } from "./client";
class DraftDatabase implements WhiteboardOutbox {
  private opening?: Promise<IDBDatabase>;
  private database(): Promise<IDBDatabase> {
    return (this.opening ??= new Promise((resolve, reject) => {
      const request = indexedDB.open("tau-whiteboard-outbox", 1);
      request.onupgradeneeded = () =>
        request.result.createObjectStore("updates", { keyPath: "batchId" });
      request.onerror = () => {
        this.opening = undefined;
        reject(request.error);
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onclose = db.onversionchange = () => {
          this.opening = undefined;
          db.close();
        };
        resolve(db);
      };
    }));
  }
  prepare() {
    return this.database();
  }
  private async transaction<T>(
    mode: IDBTransactionMode,
    run: (store: IDBObjectStore) => IDBRequest<T>
  ): Promise<T> {
    const db = await this.database();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction("updates", mode, { durability: "strict" });
      let request: IDBRequest<T>;
      try {
        request = run(transaction.objectStore("updates"));
      } catch (error) {
        transaction.abort();
        reject(error);
        return;
      }
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () =>
        reject(transaction.error ?? request.error ?? new Error("白板草稿写入中止"));
      transaction.onerror = () => reject(transaction.error ?? request.error);
    });
  }
  async list(
    databaseName: string,
    documentId: string,
    includeDatabaseAlias = false
  ): Promise<PendingWhiteboardUpdate[]> {
    const records = await this.transaction("readonly", store => store.getAll());
    return records.filter(
      (record: PendingWhiteboardUpdate) =>
        record.documentId === documentId &&
        (record.databaseName === databaseName ||
          (includeDatabaseAlias &&
            record.databaseName === alternateWhiteboardDatabaseName(databaseName)))
    );
  }
  async put(record: PendingWhiteboardUpdate): Promise<void> {
    await this.transaction("readwrite", store => store.put(record));
  }
  // 恢复确认和实际清理之间可能有另一视图补写。只删除仍与已核验快照相同的普通增量。
  async removeUnchanged(records: readonly PendingWhiteboardUpdate[]) {
    if (!records.length) return;
    await this.transaction("readwrite", store => {
      const remove = (expected: PendingWhiteboardUpdate) => {
        const request = store.get(expected.batchId);
        request.onsuccess = () => {
          const row: PendingWhiteboardUpdate | undefined = request.result;
          if (!row) return;
          if (
            row.databaseName !== expected.databaseName ||
            row.draftGeneration !== expected.draftGeneration ||
            row.documentId !== expected.documentId ||
            row.scope !== expected.scope ||
            row.clientId !== expected.clientId ||
            row.sequence !== expected.sequence ||
            row.ink ||
            expected.ink ||
            row.update.length !== expected.update.length ||
            !row.update.every((byte, i) => byte === expected.update[i])
          ) {
            store.transaction.abort();
            return;
          }
          store.delete(expected.batchId);
        };
        return request;
      };
      const first = remove(records[0]);
      for (let i = 1; i < records.length; i++) remove(records[i]);
      return first;
    });
  }
  async remove(batchIds: readonly string[]): Promise<void> {
    if (!batchIds.length) return;
    // 同一耐久回执的草稿一并删除，中断时保留完整的重试批次。
    await this.transaction("readwrite", store => {
      let request = store.delete(batchIds[0]);
      for (let i = 1; i < batchIds.length; i++) request = store.delete(batchIds[i]);
      return request;
    });
  }
}

export type DraftCommand =
  | { method: "list"; args: Parameters<WhiteboardOutbox["list"]> }
  | { method: "put"; record: PendingWhiteboardUpdate }
  | { method: "removeUnchanged"; records: readonly PendingWhiteboardUpdate[] }
  | { method: "remove"; ids: readonly string[] };
export type DraftResponse =
  | { id: number; records?: PendingWhiteboardUpdate[]; durableAt?: number }
  | { id: number; error: string };

const drafts = new DraftDatabase();

let receipts: BroadcastChannel | undefined;
self.onmessage = async ({
  data,
}: MessageEvent<
  { prepare: true } | { receiptChannel: string } | { id: number; command: DraftCommand }
>) => {
  if ("prepare" in data) {
    void drafts.prepare().catch(() => undefined);
    return;
  }
  if ("receiptChannel" in data) {
    try {
      receipts = new BroadcastChannel(data.receiptChannel);
    } catch {
      receipts = undefined;
    }
    return;
  }
  const { id, command } = data;
  try {
    if (command.method === "list") {
      self.postMessage({ id, records: await drafts.list(...command.args) } satisfies DraftResponse);
      return;
    }
    if (command.method === "put") await drafts.put(command.record);
    else if (command.method === "removeUnchanged") await drafts.removeUnchanged(command.records);
    else await drafts.remove(command.ids);
    const receipt = {
      id,
      durableAt: performance.timeOrigin + performance.now(),
    } satisfies DraftResponse;
    try {
      receipts?.postMessage(receipt);
    } catch {
      receipts?.close();
      receipts = undefined;
    }
    // 上下文冻结可能丢弃广播，专用端口始终返回同一份事务回执。
    self.postMessage(receipt);
  } catch (error) {
    self.postMessage({
      id,
      error: error instanceof Error ? error.message : String(error),
    } satisfies DraftResponse);
  }
};
