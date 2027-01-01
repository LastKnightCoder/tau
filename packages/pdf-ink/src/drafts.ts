import type { PdfInkSource } from "./contract";

interface Draft {
  sequence: number;
  book: string;
  scope: string;
  packet: string;
}

let opening: Promise<IDBDatabase> | undefined;
function database() {
  return (opening ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("tau-pdf-ink-outbox", 1);
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore("operations", {
        keyPath: "sequence",
        autoIncrement: true,
      });
      store.createIndex("book", "book");
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      db.onclose = db.onversionchange = () => {
        opening = undefined;
        db.close();
      };
      resolve(db);
    };
  }).catch(error => {
    opening = undefined;
    throw error;
  }));
}

async function transaction<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("operations", mode, { durability: "strict" });
    const request = run(tx.objectStore("operations"));
    // 等不到事务完成时释放队列，不能让已由主库确认的书写卡在草稿清理上。
    const limit = setTimeout(() => {
      try {
        tx.abort();
      } catch {
        // 已结束的事务仍以随后送达的完成事件为准。
      }
    }, 8_000);
    tx.oncomplete = () => {
      clearTimeout(limit);
      resolve(request.result);
    };
    tx.onabort = () => {
      clearTimeout(limit);
      reject(tx.error ?? new Error("PDF_INK_DRAFT_FAILED"));
    };
  });
}

function bookKey(library: string, generation: string, pdfId: number) {
  if (!library || !generation) throw new Error("PDF_INK_SOURCE_CHANGED");
  return JSON.stringify([library, generation, pdfId]);
}

const deleting = new Set<string>();
const inputs = new Map<string, Set<string | symbol>>();

// 先于宿主排队，主库确认暂存后才回收。序号由同一设备的事务分配，不依赖墙钟。
export class PdfInkDrafts {
  private readonly book: string;
  private readonly scope: string;
  private readonly initialScope?: string;

  constructor(library: string, generation: string, source: PdfInkSource) {
    this.book = bookKey(library, generation, source.pdfId);
    this.scope = JSON.stringify([source.sourceId, source.createdAt, source.revision]);
    if (source.sourceId)
      this.initialScope = JSON.stringify([null, source.createdAt, source.revision]);
  }

  get deleting() {
    return deleting.has(this.book);
  }

  hold(identity: string | symbol) {
    const held = inputs.get(this.book) ?? new Set<string | symbol>();
    held.add(identity);
    inputs.set(this.book, held);
  }

  release(identity: string | symbol) {
    const held = inputs.get(this.book);
    if (held?.delete(identity) && !held.size) inputs.delete(this.book);
  }

  async read(verifySource?: () => Promise<void>) {
    const read = (store: IDBObjectStore): IDBRequest<Draft[]> =>
      store.index("book").getAll(this.book);
    const entries = await transaction("readonly", read);
    if (entries.every(entry => entry.scope === this.scope)) return entries;
    // 旧库可在首笔暂存前初次建立来源。仅在同物理库、同书同原件且宿主确认后单向认领。
    const initial = this.initialScope;
    if (
      !initial ||
      !verifySource ||
      entries.some(entry => entry.scope !== initial && entry.scope !== this.scope)
    )
      throw new Error("PDF_INK_SOURCE_CHANGED");
    await verifySource();
    return transaction("readwrite", store => {
      const current = read(store);
      current.onsuccess = () => {
        for (const entry of current.result) {
          if (entry.scope === this.scope) continue;
          if (entry.scope !== initial) {
            store.transaction.abort();
            return;
          }
          entry.scope = this.scope;
          store.put(entry);
        }
      };
      return current;
    });
  }

  add(packet: string) {
    return transaction("readwrite", store =>
      store.add({ book: this.book, scope: this.scope, packet })
    );
  }

  remove(sequence: IDBValidKey) {
    return transaction("readwrite", store => store.delete(sequence));
  }
}

export async function checkPdfInkDrafts(library: string, generation: string, ids: number[]) {
  if (!ids.length) return;
  const targets = new Set(ids.map(id => bookKey(library, generation, id)));
  if ([...targets].some(key => inputs.has(key))) throw new Error("PDF_INK_PENDING");
  const counts = await Promise.all(
    [...targets].map(book => transaction("readonly", store => store.index("book").count(book)))
  );
  if (counts.some(Boolean)) throw new Error("PDF_INK_PENDING");
}

/** 移动端同一 WebView 的删除检查与原生提交之间不再开始新的手势。 */
export async function withPdfInkDeletion<T>(
  library: string,
  generation: string,
  ids: number[],
  remove: () => Promise<T>
) {
  const targets = new Set(ids.map(id => bookKey(library, generation, id)));
  if ([...targets].some(key => deleting.has(key))) throw new Error("PDF_INK_PENDING");
  for (const key of targets) deleting.add(key);
  try {
    await checkPdfInkDrafts(library, generation, ids);
    return await remove();
  } finally {
    for (const key of targets) deleting.delete(key);
  }
}
