import {
  decodeWhiteboardSamples,
  isManagedResource,
  isSafeResource,
  type WhiteboardData,
  type WhiteboardModelCommand,
  type InkDrafts,
  type InkRow as Row,
  INK_PACK_BYTES as limit,
  INK_PACK_ENTRIES as maxEntries,
  inkDigest as digest,
  encodeInkRows as packRows,
} from "@tau/collaboration";
import type { WhiteboardCanvasType } from "../collaboration/types";
import { InkPackIndex } from "./pack-index";
import { checkSampleRows } from "./stroke-data";
import type { WhiteboardBindingOptions } from "../collaboration/binding";

export const packType = "host.whiteboard.ink-pack";
export const blockType = "host.whiteboard.ink-block";

// 只给最近离开视口的原件保留有限空间，当前显示的原件不参与淘汰。
const recentBudget = 1024 * 1024;
const smallFile = 16 * 1024;
const invalid = () => new Error("手写原件无法核对，已保留原文档");
const encoder = new TextEncoder();
type Create = Extract<WhiteboardModelCommand, { type: "create" }>;

type ReadFile = NonNullable<WhiteboardBindingOptions["readResource"]>;
type Upload = (bytes: Uint8Array<ArrayBuffer>, hash: string) => Promise<string>;

export interface InkPack {
  reference: string;
  hash?: string;
  size?: number;
  id: string;
}

export function inkPack(data: WhiteboardData): InkPack {
  const { source, hash, size } = data;
  if (typeof source !== "string" || !isManagedResource(source) || !isSafeResource(source))
    throw invalid();
  if (data.byFile === true && hash === undefined && size === undefined)
    return { reference: source, id: source };
  if (
    data.byFile !== undefined ||
    typeof hash !== "string" ||
    !/^[a-f0-9]{64}$/.test(hash) ||
    typeof size !== "number" ||
    !Number.isSafeInteger(size) ||
    size <= 0 ||
    size > limit
  )
    throw invalid();
  return { reference: source, hash, size, id: JSON.stringify([source, hash, size]) };
}

// 只封装尚未提交的完整原笔块。全部原件登记成功后才交还同一批白板命令，输入始终可重试。
export async function sealInkBlocks(
  types: Readonly<Record<string, WhiteboardCanvasType>>,
  blocks: readonly Create[],
  upload: Upload,
  signal?: AbortSignal
) {
  signal?.throwIfAborted();
  const result: Create[] = [];
  let staged: Create[] = [];
  let payload: Row[] = [];
  let length = 6;
  async function flush() {
    if (!staged.length) return;
    const bytes = packRows(payload);
    const hash = await digest(bytes);
    signal?.throwIfAborted();
    const source = await upload(bytes, hash);
    signal?.throwIfAborted();
    const meta = { source, hash, size: bytes.length };
    inkPack(meta);
    for (const block of staged) {
      result.push({
        ...block,
        contractId: types[packType].contractId,
        data: { ...meta, ...block.data },
      });
    }
    staged = [];
    payload = [];
    length = 6;
  }
  const ids = new Set<string>();
  for (const block of blocks) {
    if (!block.id || ids.has(block.id)) throw invalid();
    ids.add(block.id);
    if (block.contractId !== types[blockType].contractId || block.parent.kind !== "page")
      throw invalid();
    const rows: Row[] = [];
    const headers: [string, unknown[]][] = [];
    let bytes = 0;
    for (const [field, raw] of Object.entries(block.data)) {
      if (!/^s\/[A-Za-z0-9_-]{1,80}$/.test(field) || typeof raw !== "string") throw invalid();
      const tuple = JSON.parse(raw);
      if (
        !Array.isArray(tuple) ||
        tuple.length !== 9 ||
        !Number.isSafeInteger(tuple[0]) ||
        tuple[0] < 0 ||
        (tuple[7] !== null && tuple[7]?.count !== tuple[5])
      )
        throw invalid();
      const samples = tuple.pop();
      if (typeof samples !== "string") throw invalid();
      decodeWhiteboardSamples(samples, tuple[5], tuple[7] === null ? 3 : 4);
      const row: Row = [field.slice(2), samples];
      rows.push(row);
      bytes += encoder.encode(JSON.stringify(row)).length + 1;
      headers.push([field, tuple]);
    }
    if (!rows.length || rows.length > maxEntries || bytes + 6 > limit) throw invalid();
    const first = staged[0];
    if (
      first &&
      (first.parent.id !== block.parent.id ||
        first.geometry.x !== block.geometry.x ||
        first.geometry.y !== block.geometry.y ||
        length + bytes > limit ||
        payload.length + rows.length > maxEntries)
    )
      await flush();
    const data: Record<string, string> = {};
    const index = new InkPackIndex();
    headers.forEach(([field, tuple], offset) => {
      data[field] = index.encode([...tuple, payload.length + offset]);
    });
    data.profile = index.profile;
    staged.push({ ...block, data });
    payload.push(...rows);
    length += bytes;
  }
  await flush();
  signal?.throwIfAborted();
  return result;
}

export type InkSampleIndex = { key: string; index: number; count: number; columns: 3 | 4 };

function decodeRow(
  rows: readonly Row[],
  key: string,
  index: number,
  count: number,
  columns: 3 | 4
) {
  const row = rows[index];
  if (!row || row[0] !== key) throw invalid();
  return decodeWhiteboardSamples(row[1], count, columns);
}

async function readPack(source: InkPack, read: ReadFile) {
  const expected =
    source.hash && source.size ? { size: source.size, hash: source.hash } : undefined;
  const file = await read(source.reference, expected, "ink");
  const size = expected?.size ?? file.size;
  const hash = expected?.hash ?? /^([a-f0-9]{64})\.ink$/.exec(file.name)?.[1];
  if (!hash || file.size !== size || !Number.isSafeInteger(size) || size <= 0 || size > limit)
    throw invalid();
  const bytes = await file.read(0, size);
  if (bytes.byteLength !== size || (await digest(bytes)) !== hash) throw invalid();
  const decoded = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (!Array.isArray(decoded) || decoded.length !== 2 || decoded[0] !== 1) throw invalid();
  const rows = decoded[1];
  if (!Array.isArray(rows) || !rows.length || rows.length > maxEntries) throw invalid();
  for (const row of rows) {
    if (
      !Array.isArray(row) ||
      row.length !== 2 ||
      typeof row[0] !== "string" ||
      !/^[A-Za-z0-9_-]{1,80}$/.test(row[0]) ||
      typeof row[1] !== "string" ||
      !row[1].length ||
      row[1].length > 48 * 1024
    )
      throw invalid();
  }
  return rows as Row[];
}

// 读取绑定在单个画布会话。滚动时按最新视口排队，过期回包不得使新视口变为可写。
export class InkPacks {
  private visible = new Map<string, InkPack>();
  private required = this.visible;
  private readonly files = new Map<string, Row[]>();
  private readonly retained = new Map<string, number>();
  private ahead = new Map<string, InkPack>();
  private readonly recent = new Map<string, number>();
  private readonly loading = new Map<string, Promise<void>>();
  private preparing = 0;
  private readonly errors = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private revision = 0;
  private frame?: number;
  private closed = false;
  constructor(
    private readonly read?: ReadFile,
    private readonly drafts?: InkDrafts,
    private readonly prepare?: (source: InkPack, rows: readonly Row[]) => Promise<void> | undefined
  ) {}
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  snapshot = () => this.revision;
  private changed() {
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
    this.frame = undefined;
    this.revision++;
    for (const fn of this.listeners) fn();
  }
  get active() {
    return this.visible.size > 0 || this.ahead.size > 0;
  }
  get status() {
    if (this.closed) return "failed";
    for (const id of this.errors) if (this.required.has(id)) return "failed";
    for (const id of this.required.keys()) if (!this.files.has(id)) return "loading";
    return "ready";
  }
  has(source: InkPack) {
    return this.files.has(source.id) || (!source.hash && !!this.drafts?.rows(source.reference));
  }
  // 导入逐件核对，不让尚未提交的文件进入当前画布缓存。
  async verify(source: InkPack, samples: readonly InkSampleIndex[]) {
    if (this.closed) throw invalid();
    const rows =
      (!source.hash && this.drafts?.rows(source.reference)) ||
      (this.read && (await readPack(source, this.read)));
    if (!rows || this.closed) throw invalid();
    for (const { key, index, count, columns } of samples)
      checkSampleRows(decodeRow(rows, key, index, count, columns), columns);
  }
  samples(source: InkPack, key: string, index: number, count: number, columns: 3 | 4) {
    const rows =
      this.files.get(source.id) ?? (!source.hash ? this.drafts?.rows(source.reference) : undefined);
    if (!rows) throw invalid();
    try {
      return decodeRow(rows, key, index, count, columns);
    } catch {
      // 文件完整也可能与文档中的行号或点数不匹配。不能用相邻笔迹代替。
      this.files.delete(source.id);
      this.recent.delete(source.id);
      if (this.visible.has(source.id)) {
        this.errors.add(source.id);
        queueMicrotask(() => {
          if (!this.closed) this.changed();
        });
      }
      throw invalid();
    }
  }
  // 导出可与当前视口读取并行，不能改写可编辑范围或挤掉另一份导出仍在使用的原件。
  async retainForExport(sources: Iterable<InkPack>, check: () => void) {
    const held = new Set<string>();
    const release = () => {
      for (const id of held) {
        const remaining = (this.retained.get(id) ?? 1) - 1;
        if (remaining) this.retained.set(id, remaining);
        else {
          this.retained.delete(id);
          if (!this.visible.has(id) && !this.ahead.has(id) && !this.recent.has(id))
            this.files.delete(id);
        }
      }
      held.clear();
    };
    try {
      for (const source of sources) {
        check();
        if (this.closed) throw invalid();
        const id = source.id;
        if (held.has(id)) continue;
        held.add(id);
        this.retained.set(id, (this.retained.get(id) ?? 0) + 1);
        if (this.files.has(id)) continue;
        const draft = !source.hash && this.drafts?.rows(source.reference);
        if (draft) this.files.set(id, draft);
        else await this.request(source);
      }
      check();
      return release;
    } catch (error) {
      release();
      throw error;
    }
  }
  async load(source: InkPack) {
    if (!this.read || this.closed) throw invalid();
    if (this.has(source)) return;
    const rows = await readPack(source, this.read);
    if (!this.closed && this.required.has(source.id)) {
      const work = this.prepare?.(source, rows);
      if (work) {
        // 已校验的原件不占用读取槽。只为正在准备的批次补发下一批请求。
        this.preparing++;
        try {
          this.schedule();
          await work;
        } finally {
          this.preparing--;
        }
      }
    }
    if (this.closed) throw invalid();
    this.files.set(source.id, rows);
  }
  show(visible: Map<string, InkPack>, ahead = new Map<string, InkPack>(), required = visible) {
    if (this.closed) return;
    const previous = this.status;
    for (const previous of [this.visible, this.ahead])
      for (const [id, source] of previous) {
        const rows = this.files.get(id);
        if (!visible.has(id) && !ahead.has(id) && rows) {
          // 实时原件在合批时才知道长度。小文件按一个内存页起算，限制缓存条目数量。
          const size = source.size ?? encoder.encode(JSON.stringify([1, rows])).byteLength;
          this.recent.set(id, Math.max(4096, size));
        }
      }
    for (const [id, source] of visible) {
      if (source.hash) continue;
      const rows = this.drafts?.rows(source.reference);
      if (rows) this.files.set(id, rows);
    }
    this.ahead = ahead;
    this.visible = visible;
    this.required = required;
    for (const id of visible.keys()) this.recent.delete(id);
    for (const id of ahead.keys()) this.recent.delete(id);
    let bytes = 0,
      small = 0;
    for (const size of this.recent.values()) {
      bytes += size;
      if (size <= smallFile) small += size;
    }
    // 在总预算内为最近的小文件保留最多四分之一，长距离折返不必重新请求刚写完的原笔。
    for (const [id, size] of this.recent) {
      if (visible.size) {
        if (bytes <= recentBudget) break;
        if (size <= smallFile && small <= recentBudget / 4) continue;
      }
      if (size <= smallFile) small -= size;
      bytes -= size;
      if (!this.retained.has(id)) this.files.delete(id);
      this.recent.delete(id);
    }
    for (const id of this.errors) if (!visible.has(id)) this.errors.delete(id);
    this.schedule();
    if (previous !== this.status) this.changed();
  }
  retry = () => {
    this.errors.clear();
    this.schedule();
    this.changed();
  };
  private schedule() {
    // 当前操作区最多八份在途。大文件同时读取最多三份，已读完的后台计算另留三个位置。
    this.enqueue(this.required, 8);
    // 画布为平移多挂载了屏外笔迹，预留一个并发槽给实际可操作的区域。
    if (this.required !== this.visible) this.enqueue(this.visible, 2);
    this.enqueue(this.ahead, 2);
  }
  private enqueue(queue: Map<string, InkPack>, concurrency: number) {
    for (const [id, source] of queue) {
      if (this.loading.size >= concurrency || this.closed) return;
      if (this.has(source) || this.errors.has(id) || this.loading.has(id)) continue;
      if (source.hash && this.loading.size >= 3 + Math.min(3, this.preparing)) return;
      this.request(source);
    }
  }
  // 屏幕和导出等待同一次核验。导出重试成功也需要解除当前视口的缺件状态。
  private request(source: InkPack) {
    const id = source.id;
    const running = this.loading.get(id);
    if (running) return running;
    const task = this.load(source);
    this.loading.set(id, task);
    void task
      .then(
        () => this.errors.delete(id),
        () => {
          if (this.visible.has(id)) this.errors.add(id);
          this.ahead.delete(id);
        }
      )
      .finally(() => {
        this.loading.delete(id);
        if (!this.visible.has(id) && !this.ahead.has(id) && !this.retained.has(id))
          this.files.delete(id);
        if (this.closed) return;
        this.schedule();
        if (!this.visible.has(id)) return;
        if (this.status !== "loading" || typeof requestAnimationFrame === "undefined")
          this.changed();
        else this.frame ??= requestAnimationFrame(() => this.changed());
      });
    return task;
  }
  close() {
    this.closed = true;
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
    this.files.clear();
    this.retained.clear();
    this.recent.clear();
    this.visible.clear();
    this.required.clear();
    this.ahead.clear();
    this.errors.clear();
    this.listeners.clear();
  }
}
