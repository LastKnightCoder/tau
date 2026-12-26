import { isLocalAssetReference, LOCAL_ASSET_PREFIX } from "./protocol";
import type { WhiteboardModel } from "./whiteboard-model";
import { decodeWhiteboardSamples } from "./whiteboard-samples";

export type InkRow = [key: string, samples: string];
export interface InkDraft {
  source: string;
  index: number;
  row: InkRow;
}
export interface InkOriginal {
  source: string;
  bytes: Uint8Array<ArrayBuffer>;
  hash: string;
}

export const INK_PACK_BYTES = 192 * 1024;
export const INK_PACK_ENTRIES = 512;
const invalid = () => new Error("白板手写草稿不完整，已保留原始输入");

export async function inkDigest(bytes: Uint8Array) {
  const value = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)));
  return Array.from(value, b => b.toString(16).padStart(2, "0")).join("");
}

export function encodeInkRows(rows: InkRow[]) {
  if (!rows.length || rows.length > INK_PACK_ENTRIES) throw invalid();
  const bytes = new TextEncoder().encode(JSON.stringify([1, rows]));
  if (bytes.length > INK_PACK_BYTES) throw invalid();
  return bytes;
}

function check(draft: InkDraft) {
  if (
    !isLocalAssetReference(draft.source) ||
    !Number.isSafeInteger(draft.index) ||
    draft.index < 0 ||
    draft.index >= INK_PACK_ENTRIES ||
    !Array.isArray(draft.row) ||
    draft.row.length !== 2 ||
    typeof draft.row[0] !== "string" ||
    !/^[A-Za-z0-9_-]{1,80}$/.test(draft.row[0]) ||
    typeof draft.row[1] !== "string" ||
    !draft.row[1].length ||
    draft.row[1].length > 48 * 1024
  )
    throw invalid();
}

// 原笔与创建它的本地更新共享同一条草稿。提交边界一旦截取，后续输入必须另起原件。
export class InkDrafts {
  private readonly files = new Map<string, InkRow[]>();
  private readonly open = new Set<string>();
  private current?: InkDraft;
  rows(source: string) {
    return this.files.get(source);
  }
  appending(source: string, count?: number) {
    return (
      this.open.has(source) && (count === undefined || this.files.get(source)?.length === count)
    );
  }
  submit(draft: InkDraft, write: () => void) {
    check(draft);
    const { source, index, row } = draft;
    const rows = this.files.get(source) ?? [];
    if (this.current || index !== rows.length || (index > 0 && !this.open.has(source)))
      throw invalid();
    rows.push(row);
    this.files.set(source, rows);
    this.open.add(source);
    this.current = draft;
    try {
      write();
      if (this.current) throw invalid();
    } finally {
      if (this.current) {
        this.current = undefined;
        rows.pop();
        if (!rows.length) this.release([source]);
      }
    }
  }
  take() {
    const draft = this.current;
    this.current = undefined;
    return draft;
  }
  restore(drafts: InkDraft[], model: WhiteboardModel) {
    for (const draft of drafts) {
      check(draft);
      const rows = this.files.get(draft.source) ?? [];
      if (rows[draft.index]) throw invalid();
      rows[draft.index] = draft.row;
      this.files.set(draft.source, rows);
    }
    // IndexedDB 按批次 ID 返回记录。按行号还原后再对账，撤销过的笔可能已没有可见字段。
    for (const [source, rows] of this.files) {
      for (const row of rows) if (!row) throw invalid();
      const node = model.readElementData(source.slice(LOCAL_ASSET_PREFIX.length));
      if (!node) continue;
      if (node.data.source !== source || node.data.byFile !== true) throw invalid();
      for (const [key, raw] of Object.entries(node.data)) {
        if (!key.startsWith("s/")) continue;
        if (typeof raw !== "string") throw invalid();
        const tuple = JSON.parse(raw);
        if (!Array.isArray(tuple) || tuple.length !== 9 || !Number.isSafeInteger(tuple[8]))
          throw invalid();
        const row = rows[tuple[8]];
        if (!row || row[0] !== key.slice(2)) throw invalid();
        decodeWhiteboardSamples(row[1], tuple[5], tuple[7] === null ? 3 : 4);
      }
    }
  }
  freeze(drafts: InkDraft[]) {
    const sources = new Map<string, number>();
    for (const draft of drafts) {
      const { source } = draft;
      sources.set(source, (sources.get(source) ?? 0) + 1);
      this.open.delete(source);
    }
    for (const [source, count] of sources)
      if (this.files.get(source)?.length !== count) throw invalid();
    return [...sources.keys()];
  }
  async original(source: string): Promise<InkOriginal> {
    const rows = this.files.get(source);
    if (!rows || this.open.has(source)) throw invalid();
    const bytes = encodeInkRows(rows);
    return { source, bytes, hash: await inkDigest(bytes) };
  }
  release(sources: readonly string[]) {
    for (const source of sources) {
      this.files.delete(source);
      this.open.delete(source);
    }
  }
}
