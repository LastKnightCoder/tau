import type { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import {
  replicaDiagnosticId,
  type ReplicaDiagnostics,
} from "@tau/database-replication/diagnostics";
import { Buffer } from "@tau/database-replication/bytes";
import type { ReplicaDriver } from "@tau/database-replication/driver";
import type {
  ReplicaResourceGcTransition,
  ReplicaResourceGcTransitionResult,
} from "@tau/database-replication/resource-gc-participant";
import type { MobileCaptureScope, ReplicaInvoke } from "./replica-capture";
import { trackLibraryRequest } from "./ipc-requests";

export const replicaPlanningDirectory = (scope: MobileCaptureScope, archiveOnly = false) =>
  `tau-replica-plan-${replicaDiagnosticId(JSON.stringify([scope.database, scope.configuration.generation]))}${archiveOnly ? "ac" : ""}`;

type ReceiptPort = (
  expected: string,
  context: string,
  save?: string,
  partial?: boolean,
  blocked?: boolean
) => Promise<{
  reason?: string;
  status: "saved" | "hit" | "miss" | "stale";
  material?: string;
  bytes?: number;
  fullScan?: boolean;
  rootPages?: number;
  checkpointSteps?: number;
}>;
const receiptPorts = new WeakMap<object, ReceiptPort>();
const commitReceipts = new WeakMap<
  object,
  (material: string) => { id: string; material: string }
>();
export async function mobileHistoryFailure(
  driver: ReplicaDriver,
  token: string,
  context: string,
  save?: string
) {
  const port = receiptPorts.get(driver.pages?.lease ?? driver);
  if (!port) return;
  const result = await port(token, context, save, false, true);
  if (result.status === "hit") return result.material;
  // 过期记录只做一次完整映像比对，后续协调不再重复读取旧文件。
  if (result.status === "miss" && result.reason !== "receipt-absent") return "";
}

const reads = new WeakMap<object, { count: number; bytes: number; durationMs: number }>();
export function pageReads(driver: ReplicaDriver) {
  const stats = reads.get(driver.pages?.lease ?? driver);
  return stats && { ...stats };
}

type StagePages = (bytes: Uint8Array) => () => Uint8Array;
type ReadPages = (first: number, count: number) => Uint8Array;
const pageStaging = new WeakMap<object, (stage: StagePages) => { check(): void; close(): void }>();

export function stageMobileReplayPages(driver: ReplicaDriver, stage: StagePages) {
  return pageStaging.get(driver.pages?.lease ?? driver)?.(stage);
}

// 完整回放会反复扫描同一批原页。按租约暂存读到的块，避免旧 WebView 累积每次请求的响应。
function stagedPageReader(pageSize: number, pages: number, read: ReadPages, stage: StagePages) {
  const width = (64 * 1024) / pageSize;
  const blocks = new Map<number, () => Uint8Array>();
  let recent: { start: number; bytes: Uint8Array } | undefined;
  return (first: number, count: number) => {
    const result = new Uint8Array(count * pageSize);
    for (let offset = 0; offset < count;) {
      const page = first - 1 + offset;
      const start = page - (page % width);
      if (recent?.start !== start) {
        const load = blocks.get(start);
        const bytes = load ? load() : read(start + 1, Math.min(width, pages - start));
        if (!load) blocks.set(start, stage(bytes));
        recent = { start, bytes };
      }
      const from = page - start;
      const take = Math.min(count - offset, width - from);
      result.set(
        recent.bytes.subarray(from * pageSize, (from + take) * pageSize),
        offset * pageSize
      );
      offset += take;
    }
    return result;
  };
}

const pageHints = new WeakMap<WasmReplicaRuntime, { scope: string; numbers: Set<number> }>();

// 只记页号，历史租约的任何字节都不能进入新快照。命中提示后按历史访问顺序合并离散读取。
function pageReadAhead(
  runtime: WasmReplicaRuntime,
  scope: MobileCaptureScope,
  pageSize: number,
  pages: number
) {
  const key = JSON.stringify([scope, pageSize]);
  let history = pageHints.get(runtime);
  if (history?.scope !== key) {
    history = { scope: key, numbers: new Set() };
    pageHints.set(runtime, history);
  }
  const { numbers } = history;
  const width = Math.min(128, (256 * 1024) / pageSize);
  const limit = 8192;
  const blocks = new Map<number, readonly number[]>();
  const siblings = new Map<number, readonly number[]>();
  const visited = new Set<number>();
  const span = Math.max(1, (16 * 1024) / pageSize);
  let lastMiss = 0,
    stride = 0,
    repeated = 0,
    predicted = 0,
    contiguous = 0;
  const plan = () => {
    blocks.clear();
    const prior = [...numbers].filter(n => n <= pages);
    for (let i = 0; i < prior.length; i += width) {
      const group = prior.slice(i, i + width);
      for (const n of group) blocks.set(n, group);
    }
  };
  plan();
  const remember = (number: number) => {
    if (number * pageSize <= 256 * 1024) return;
    numbers.delete(number);
    numbers.add(number);
    if (numbers.size > limit) {
      const first = numbers.keys().next();
      if (!first.done) numbers.delete(first.value);
    }
  };
  return {
    accessed(number: number, bytes: Uint8Array) {
      if (number === lastMiss + contiguous) contiguous++;
      remember(number);
      // 首次访问还没有提示。内部页只提供相邻子页号，所有数据仍由原租约按页返回。
      if ((bytes[0] !== 2 && bytes[0] !== 5) || visited.has(number) || visited.size >= 512) return;
      visited.add(number);
      const page = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
      const count = page.getUint16(3);
      const end = 12 + 2 * count;
      if (count < 3 || end > pageSize || siblings.size + count + 1 > limit) return;
      const children: number[] = [];
      for (let i = 0; i <= count; i++) {
        const offset = i === count ? 8 : page.getUint16(12 + i * 2);
        if (offset + 4 > pageSize || (i < count && offset < end)) return;
        const child = page.getUint32(offset);
        if (child < 2 || child > pages || child === number) return;
        if (child * pageSize > 256 * 1024 && !blocks.has(child)) children.push(child);
      }
      const batch = Math.min(32, width);
      for (let i = 0; i < children.length; i += batch) {
        const group = children.slice(i, i + batch);
        if (group.length < 2 || group.every((n, j) => n === group[0] + j)) continue;
        for (const n of group) siblings.set(n, group);
      }
    },
    take(number: number, cached: (page: number) => boolean) {
      const hints = blocks.has(number) ? blocks : siblings;
      const block = hints.get(number);
      // 不同表的短记录和长原件交错落页。只对反复出现的短跨度缺页合并散读。
      // 命中预读的中间页不会再进入 take，下一批应从已预测的末端继续计算间隔。
      const step =
        predicted && number >= predicted && number - predicted < span ? stride : number - lastMiss;
      predicted = 0;
      repeated =
        !block && lastMiss && step > span * 2 && contiguous <= span
          ? step === stride
            ? repeated + 1
            : 1
          : 0;
      stride = step;
      lastMiss = number;
      contiguous = 0;
      if (!block) {
        if (repeated < 2) return;
        const group: number[] = [];
        for (let i = 0; i < 8 && group.length + span <= width; i++) {
          const first = number + i * step;
          if (first > pages) break;
          predicted = first + step;
          for (let n = first; n < first + span && n <= pages; n++)
            if (n === number || !cached(n)) group.push(n);
        }
        if (group.length > span) return group;
        return;
      }
      for (const n of block) hints.delete(n);
      return [number, ...block.filter(n => n !== number && !cached(n))];
    },
    restore(material: string) {
      try {
        const prior: unknown = JSON.parse(material)?.readAhead;
        if (!Array.isArray(prior) || prior.length > limit) return;
        for (const n of prior)
          if (Number.isSafeInteger(n) && n > (256 * 1024) / pageSize && n <= pages) remember(n);
        plan();
      } catch {
        // 回执正文仍由事实核验方独立校验。
      }
    },
    include(material: string) {
      if (!numbers.size || material.length > 448 * 1024) return material;
      const data = JSON.parse(material);
      if (!data || typeof data !== "object" || Array.isArray(data)) return material;
      const next = JSON.stringify({ ...data, readAhead: [...numbers] });
      return new TextEncoder().encode(next).length <= 512 * 1024 ? next : material;
    },
  };
}

// 同一会话只保留最新的已确认提交，大库无法续算时限制自动签发频率。
export function createPageReceipts(diagnostics?: ReplicaDiagnostics) {
  const report = (reason: string, started: number, reply?: Awaited<ReturnType<ReceiptPort>>) =>
    diagnostics?.emit("plan", "summary", {
      step: "fact-receipt",
      role: "source",
      reason,
      bytes: reply?.bytes,
      count: reply?.checkpointSteps ?? reply?.rootPages,
      durationMs: Date.now() - started,
    });
  let queuedAt: number | undefined;
  type Watermark = { token: string; settled: boolean; context: string };
  let saved: Watermark | undefined;
  let pending: (Watermark & { retried?: boolean; run: () => Promise<void> }) | undefined;
  const covers = (prior: Watermark | undefined, next: Watermark) =>
    prior?.token === next.token &&
    prior.context === next.context &&
    (prior.settled || !next.settled);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let writing: Promise<void> | undefined;
  let lastStarted: number | undefined;
  let automaticAfter = 0;
  const limitFullScans = (bytes = 0) => {
    if (bytes >= 64 * 1024 * 1024) automaticAfter = Date.now() + 60000;
  };
  let requested: "idle" | "suspend" | undefined;
  const arm = () => {
    clearTimeout(timer);
    if (pending && covers(saved, pending)) pending = undefined;
    if (!pending) {
      queuedAt = undefined;
      requested = undefined;
      return;
    }
    if (writing) return;
    if (requested === "suspend" || (requested === "idle" && Date.now() >= automaticAfter)) {
      void saveLatest();
      return;
    }
    timer = setTimeout(
      saveLatest,
      Math.max(
        automaticAfter - Date.now(),
        Math.min(saved ? 10000 : 1500, Math.max(0, 30000 - (Date.now() - (queuedAt ?? Date.now()))))
      )
    );
  };
  function saveLatest() {
    const task = pending;
    if (!task || writing) return;
    pending = undefined;
    queuedAt = undefined;
    requested = undefined;
    const started = Date.now();
    lastStarted = started;
    writing = task
      .run()
      .catch(error => {
        const code = error instanceof Error ? error.message : error;
        if (code === "REPLICA_PAGES_STALE") return report("receipt-stale", started);
        automaticAfter = Date.now() + 10000;
        if (!pending && !task.retried) {
          pending = { ...task, retried: true };
          queuedAt = Date.now();
        }
        report("receipt-error", started);
      })
      .finally(() => {
        writing = undefined;
        arm();
      });
  }
  return {
    async flush(suspending: boolean) {
      if (suspending && writing) await writing;
      // 连续推送不逐轮扫描主库，进入后台时优先提交最后一份已确认水位。
      if (
        !pending ||
        (!suspending &&
          (Date.now() < automaticAfter ||
            (lastStarted !== undefined && Date.now() - lastStarted < 10000)))
      )
        return;
      if (requested !== "suspend") requested = suspending ? "suspend" : "idle";
      arm();
      if (suspending) await writing;
    },
    async checkpoint(driver: ReplicaDriver, token: string, context: string, prefix?: string) {
      const port = receiptPorts.get(driver);
      if (!port) return;
      const started = Date.now();
      try {
        const reply = await port(token, context, prefix, true);
        if (reply.status === "hit") return reply.material;
        if (reply.status === "saved") report("receipt-prefix", started, reply);
        else if (reply.reason && reply.reason !== "receipt-absent")
          report(reply.reason, started, reply);
      } catch (error) {
        if ((error instanceof Error ? error.message : error) === "REPLICA_PAGES_STALE") {
          report("receipt-stale", started);
          // 保存进度的水位过期不代表原快照失效，已固定的捕获仍可按连续尾段提交。
          if (!prefix) throw error;
        } else report("receipt-error", started);
      }
    },
    async read(driver: ReplicaDriver, token: string, context: string) {
      const port = receiptPorts.get(driver);
      if (!port) return;
      const started = Date.now();
      const reply = await port(token, context).catch(error => {
        // 取证期间原库已变，不能把过期观察当作回执缺失再扫描整库。
        if ((error instanceof Error ? error.message : error) === "REPLICA_PAGES_STALE") {
          report("receipt-stale", started);
          throw new Error("REPLICA_PAGES_STALE");
        }
        report("receipt-error", started);
        return undefined;
      });
      if (reply?.status === "miss" && reply.reason) report(reply.reason, started, reply);
      if (reply?.status === "hit" && typeof reply.material === "string") {
        if (reply.checkpointSteps !== undefined) report("receipt-checkpoint", started, reply);
        return reply.material;
      }
    },
    atCommit(driver: ReplicaDriver, context: string, encode: () => string | undefined) {
      // 大库扫描的退避只约束空闲补签，不能让下一笔提交失去恢复材料。
      const prepare = commitReceipts.get(driver.pages?.lease ?? driver);
      if (!prepare) return;
      const material = encode();
      if (material) return { context, ...prepare(material) };
    },
    accepted(token: string, settled: boolean, context: string, fullScanBytes?: number) {
      limitFullScans(fullScanBytes);
      saved = { token, settled, context };
    },
    schedule(
      driver: ReplicaDriver,
      token: string,
      context: string,
      encode: () => string | undefined,
      settled: boolean
    ) {
      // CAS 重试或捕获使用的写前分支也可能提交最后一笔。只有签发端口可共享，读取限原始租约。
      const port = receiptPorts.get(driver.pages?.lease ?? driver);
      const next = { token, settled, context };
      if (!port || covers(saved, next)) return;
      if (pending?.token === token && pending.context === context && pending.settled && !settled)
        return;
      const refresh = pending?.token !== token || pending.context !== context;
      queuedAt ??= Date.now();
      pending = {
        ...next,
        async run() {
          const started = Date.now();
          const material = encode();
          if (!material) return report("receipt-skipped", started);
          const reply = await port(token, context, material);
          // 无法续算且实际扫描过大库时降低自动频率，挂起仍可立即签发最后一个水位。
          if (reply.fullScan) limitFullScans(reply.bytes);
          if (reply.status === "saved") {
            saved = next;
            report("receipt-saved", started, reply);
          } else report("receipt-stale", started, reply);
        },
      };
      if (refresh) arm();
    },
  };
}

export type OpenReplicaOverlay = (
  purpose: "capture" | "receive"
) => Promise<Parameters<WasmReplicaRuntime["openPages"]>[1]>;

async function openPageLease(
  frozen: MobileCaptureScope,
  purpose: "capture" | "receive",
  transport: ReplicaInvoke
) {
  const lease = await trackLibraryRequest(
    transport<{
      status: string;
      id: string;
      url: string;
      pageSize: number;
      pages: number;
      receipt?: boolean;
      scatter?: boolean;
      stamp: string;
    }>("replica_snapshot_open", { payload: { scope: frozen, purpose } }),
    "replica_snapshot_open"
  );
  if (lease?.status !== "pages" || !/^[a-f0-9-]{36}$/.test(lease.id))
    throw new Error("REPLICA_PAGES_INVALID");
  return lease;
}

export async function openMobileReplicaFileSnapshot(
  scope: MobileCaptureScope,
  purpose: "capture" | "receive",
  runtime: WasmReplicaRuntime,
  check: () => void,
  transport: ReplicaInvoke,
  overlay: OpenReplicaOverlay,
  backlog = false
): Promise<{ stamp: string; driver: ReplicaDriver }> {
  check();
  const frozen = structuredClone(scope);
  const lease = await openPageLease(frozen, purpose, transport);
  const { id, url, pageSize, pages, stamp } = lease;
  let closed = false;
  let file: Awaited<ReturnType<OpenReplicaOverlay>> | undefined;
  const close = () => {
    if (closed) return;
    closed = true;
    void trackLibraryRequest(
      transport("replica_snapshot_release", { payload: { scope: frozen, id } }),
      "replica_snapshot_release"
    ).catch(error => console.warn("复制页租约释放失败", error));
  };
  try {
    check();
    if (
      typeof stamp !== "string" ||
      !stamp ||
      stamp.length > 1024 ||
      !Number.isInteger(pageSize) ||
      pageSize < 512 ||
      pageSize > 65536 ||
      pageSize & (pageSize - 1) ||
      !Number.isInteger(pages) ||
      pages < 1 ||
      pages > 0xfffffffe ||
      typeof url !== "string" ||
      !url
    )
      throw new Error("REPLICA_PAGES_INVALID");
    const length = Math.min(256 * 1024, pages * pageSize);
    file = await overlay(purpose);
    check();
    let stale = false;
    const usage = { count: 0, bytes: 0, durationMs: 0 };
    const hints = lease.scatter ? pageReadAhead(runtime, frozen, pageSize, pages) : undefined;
    // 同一租约串行读取，复用请求以便 WebView 在下次 open 时释放上个响应。
    const xhr = new XMLHttpRequest();
    let lastRead = performance.now();
    const read = (first: number, count: number, scatter?: readonly number[]) => {
      if (stale || closed) throw new Error("REPLICA_PAGES_STALE");
      xhr.open("GET", url, false);
      xhr.responseType = "arraybuffer";
      xhr.timeout = 15000;
      xhr.setRequestHeader(
        "x-tau-pages",
        JSON.stringify(scatter ? [id, scatter] : [id, first, count])
      );
      const started = performance.now();
      try {
        xhr.send();
        usage.bytes += xhr.response?.byteLength ?? 0;
      } catch (cause) {
        throw new Error("REPLICA_PAGES_IO", { cause });
      } finally {
        usage.count++;
        usage.durationMs += performance.now() - started;
      }
      if (xhr.status === 409) stale = true;
      if (xhr.status === 200) lastRead = performance.now();
      if (xhr.status === 400) throw new Error("REPLICA_PAGES_INVALID");
      if (xhr.status === 500 && xhr.response instanceof ArrayBuffer) {
        const reason = new TextDecoder().decode(xhr.response);
        if (/^REPLICA_PAGES_IO:[0-9]{1,10}$/.test(reason)) throw new Error(reason);
      }
      if (xhr.status === 200 && !count && !xhr.response) return new Uint8Array();
      if (
        xhr.status !== 200 ||
        !(xhr.response instanceof ArrayBuffer) ||
        xhr.response.byteLength !== pageSize * count
      )
        throw new Error(stale ? "REPLICA_PAGES_STALE" : "REPLICA_PAGES_IO");
      return new Uint8Array(xhr.response);
    };
    const initial = read(1, length / pageSize);
    const captureBacklog = purpose === "capture" && backlog;
    // 连续命中原页缓存时也要维持同一份原生快照。
    const keepAlive = () => {
      if (performance.now() - lastRead >= 30000) read(1, 0);
    };
    let staged: ReadPages | undefined;
    const driver = runtime.openPages(
      {
        compactCache: purpose === "capture",
        captureBacklog,
        pageSize,
        pages,
        read(first, count) {
          if (count && (first + count - 1) * pageSize <= length)
            return initial.slice((first - 1) * pageSize, (first + count - 1) * pageSize);
          return (staged ?? read)(first, count);
        },
        accessed: captureBacklog
          ? (number, bytes) => {
              keepAlive();
              hints?.accessed(number, bytes);
            }
          : hints?.accessed,
        readAhead(number, cached) {
          if (staged) return;
          const numbers = hints?.take(number, cached);
          if (numbers) return { numbers, bytes: read(number, numbers.length, numbers) };
        },
        close,
        valid() {
          if (stale || closed) return false;
          try {
            read(1, 0);
            return true;
          } catch (error) {
            if (stale) return false;
            throw error;
          }
        },
      },
      file
    );
    reads.set(driver.pages?.lease ?? driver, usage);
    if (purpose === "receive")
      pageStaging.set(driver.pages?.lease ?? driver, stage => {
        const cached = stagedPageReader(pageSize, pages, read, stage);
        staged = (first, count) => {
          keepAlive();
          return cached(first, count);
        };
        return {
          check: keepAlive,
          close() {
            staged = undefined;
          },
        };
      });
    if (lease.receipt) {
      const port: ReceiptPort = async (expected, context, save, partial, blocked) => {
        check();
        const run = (id: string) => {
          const command = "replica_snapshot_receipt";
          return trackLibraryRequest(
            transport<Awaited<ReturnType<ReceiptPort>>>(command, {
              payload: {
                scope: frozen,
                id,
                expected,
                context,
                partial,
                blocked,
                save: save && hints && !partial && !blocked ? hints.include(save) : save,
              },
            }),
            command
          );
        };
        if (partial || save === undefined || (purpose === "receive" && !closed)) {
          if (closed) throw new Error("REPLICA_PAGES_STALE");
          const reply = await run(id);
          if (!blocked && !partial && reply.status === "hit" && typeof reply.material === "string")
            hints?.restore(reply.material);
          return reply;
        }
        // 捕获租约只证明写前状态。签发时重新核实队列已空、主库身份与提交水位。
        const current = await openPageLease(frozen, "receive", transport);
        try {
          check();
          if (!current.receipt || current.stamp !== expected) return { status: "stale" };
          return await run(current.id);
        } finally {
          const command = "replica_snapshot_release";
          await trackLibraryRequest(
            transport(command, { payload: { scope: frozen, id: current.id } }),
            command
          );
        }
      };
      receiptPorts.set(driver, port);
      if (driver.pages?.lease) receiptPorts.set(driver.pages.lease, port);
      if (purpose === "receive" || purpose === "capture")
        commitReceipts.set(driver.pages?.lease ?? driver, material => ({
          id,
          material: hints?.include(material) ?? material,
        }));
    }
    return { stamp, driver };
  } catch (error) {
    if (!closed) {
      try {
        file?.close();
      } finally {
        close();
      }
    }
    throw error;
  }
}

function readUpgradeChunk(
  xhr: XMLHttpRequest,
  url: string,
  id: string,
  offset: number,
  length: number
) {
  return new Promise<Uint8Array | undefined>((resolve, reject) => {
    xhr.open("GET", url);
    xhr.responseType = "arraybuffer";
    xhr.timeout = 15000;
    xhr.setRequestHeader("x-tau-pages", JSON.stringify({ id, offset, length, consume: true }));
    // 部分 WebView 无法访问页桥。仅传输不可用时才从同一快照沿原端口续读。
    xhr.onerror = xhr.ontimeout = () => resolve(undefined);
    xhr.onabort = () => reject(new Error("REPLICA_SNAPSHOT_CANCELLED"));
    xhr.onload = () => {
      if (xhr.status === 507) reject(new Error("REPLICA_STORAGE_FULL"));
      else if (xhr.status !== 200 || !(xhr.response instanceof ArrayBuffer))
        reject(new Error("REPLICA_SNAPSHOT_INVALID: 升级快照不可用"));
      else resolve(new Uint8Array(xhr.response));
    };
    xhr.send();
  });
}

/** 原生只交付所属作用域的不可变字节；WASM副本通过原CAS水位提交。 */
export async function observeMobileReplicaFileSnapshot(
  scope: MobileCaptureScope,
  purpose: "bootstrap" | "upgrade" | "upgradeCapture" | "retention" | "archive",
  runtime: WasmReplicaRuntime,
  check: () => void,
  transport: ReplicaInvoke,
  onCopy?: (received: number, total: number) => void,
  waitForForeground?: () => Promise<void>
): Promise<
  | { status: "ready" }
  | {
      status: "snapshot";
      stamp: string;
      sha256: string;
      driver: ReplicaDriver;
      retention?: {
        mainStamp: string;
        valid(): Promise<boolean>;
        release(): Promise<unknown>;
        transition(
          input: ReplicaResourceGcTransition,
          pins: string
        ): Promise<ReplicaResourceGcTransitionResult>;
      };
    }
> {
  const frozen = structuredClone(scope);
  const request = async <T>(command: string, payload: unknown) => {
    check();
    const value = await trackLibraryRequest(transport<T>(command, { payload }), command);
    check();
    return value;
  };
  check();
  const result = await trackLibraryRequest(
    transport<{
      status: string;
      id: string;
      stamp: string;
      bytes: number;
      sha256: string;
      mainStamp?: string;
      url?: string;
    }>("replica_snapshot_open", { payload: { scope: frozen, purpose } }),
    "replica_snapshot_open"
  );
  if (purpose === "bootstrap" && result?.status === "ready") {
    check();
    return { status: "ready" };
  }
  if (
    !result ||
    result.status !== "snapshot" ||
    typeof result.id !== "string" ||
    !/^[a-f0-9-]{36}$/.test(result.id)
  )
    throw new Error("REPLICA_SNAPSHOT_INVALID: 原生快照身份无效");
  const release = () =>
    trackLibraryRequest(
      transport("replica_snapshot_release", { payload: { scope: frozen, id: result.id } }),
      "replica_snapshot_release"
    );
  let driver: ReplicaDriver | undefined;
  let failed = false;
  let failure: unknown;
  try {
    check();
    if (purpose === "archive" && ("receipt" in result || "url" in result || "scatter" in result))
      throw new Error("REPLICA_SNAPSHOT_INVALID: 归档只接受独立文件副本");
    if (
      typeof result.stamp !== "string" ||
      !result.stamp ||
      result.stamp.length > 1024 ||
      !Number.isSafeInteger(result.bytes) ||
      result.bytes < 512 ||
      result.bytes % 512 ||
      typeof result.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(result.sha256)
    )
      throw new Error("REPLICA_SNAPSHOT_INVALID: 原生快照描述无效");
    if (
      purpose === "retention" &&
      (typeof result.mainStamp !== "string" || !result.mainStamp || result.mainStamp.length > 1024)
    )
      throw new Error("REPLICA_SNAPSHOT_INVALID: 原主库见证无效");
    onCopy?.(0, result.bytes);
    const chunks = async function* () {
      const nativeCopy = purpose !== "archive" && !!runtime.storage?.importSnapshot;
      const consume = !nativeCopy && (purpose === "upgrade" || purpose === "upgradeCapture");
      let bridge =
        consume && result.url ? { url: result.url, xhr: new XMLHttpRequest() } : undefined;
      const sizeAt = (offset: number) =>
        Math.min(nativeCopy ? 100 : 512 * 1024, result.bytes - offset);
      const readPart = async (offset: number) => {
        const length = sizeAt(offset);
        if (purpose === "archive") await waitForForeground?.();
        if (bridge) {
          await waitForForeground?.();
          check();
          const bytes = await readUpgradeChunk(bridge.xhr, bridge.url, result.id, offset, length);
          check();
          if (bytes) return bytes;
          bridge = undefined;
        }
        const part = await request<{ offset: number; bytes: string }>("replica_snapshot_read", {
          scope: frozen,
          id: result.id,
          offset,
          length,
          consume,
        });
        if (
          !part ||
          part.offset !== offset ||
          typeof part.bytes !== "string" ||
          part.bytes.length > Math.ceil(length / 3) * 4
        )
          throw new Error("REPLICA_SNAPSHOT_INVALID: 原生分片超出读取范围");
        return Buffer.from(part.bytes, "base64");
      };
      // 只预读一片，让跨端读取与当前片的摘要计算和写盘重叠。
      let pending: Promise<Uint8Array> | undefined;
      try {
        for (let offset = 0; offset < result.bytes;) {
          const bytes = await (pending ?? readPart(offset));
          if (bytes.length !== sizeAt(offset))
            throw new Error("REPLICA_SNAPSHOT_INVALID: 原生分片不完整");
          offset += bytes.length;
          pending = consume && offset < result.bytes ? readPart(offset) : undefined;
          void pending?.catch(() => undefined);
          yield bytes;
          if (offset < result.bytes) onCopy?.(offset, result.bytes);
        }
      } finally {
        await pending?.catch(() => undefined);
      }
    };
    // 归档不复用整文件同步导入，避免原生存储锁跨越整份副本；逐片让给前台收发。
    driver = await runtime.openFile(
      chunks(),
      purpose === "archive" ? { bytes: result.bytes, sha256: result.sha256 } : result
    );
    check();
    onCopy?.(result.bytes, result.bytes);
  } catch (error) {
    driver?.close();
    failed = true;
    failure = error;
  }
  try {
    if (purpose !== "retention" || failed) await release();
  } catch (error) {
    driver?.close();
    if (!failed) {
      failed = true;
      failure = error;
    }
  }
  if (failed) throw failure;
  if (!driver) throw new Error("REPLICA_SNAPSHOT_INVALID: 规划快照未打开");
  try {
    check();
    return {
      status: "snapshot",
      stamp: result.stamp,
      sha256: result.sha256,
      driver,
      ...(purpose === "retention"
        ? {
            retention: {
              mainStamp: result.mainStamp!,
              release,
              async transition(input: ReplicaResourceGcTransition, pins: string) {
                const reply = await request<ReplicaResourceGcTransitionResult>(
                  "replica_resource_gc",
                  {
                    witness: {
                      scope: frozen,
                      id: result.id,
                      stamp: result.stamp,
                      mainStamp: result.mainStamp,
                    },
                    action: input.action,
                    plan: Buffer.from(input.plan).toString("base64"),
                    roots: input.roots,
                    pins,
                  }
                );
                if (
                  !reply ||
                  typeof reply.applied !== "boolean" ||
                  (reply.applied &&
                    (!["observed", "held", "released"].includes(reply.phase) ||
                      typeof reply.held !== "boolean" ||
                      typeof reply.token !== "string" ||
                      !reply.token))
                )
                  throw new Error("REPLICA_RESOURCE_GC_INVALID: 原生参与回执无效");
                return reply;
              },
              async valid() {
                return (
                  (
                    await request<{ valid: boolean }>("replica_snapshot_check", {
                      scope: frozen,
                      id: result.id,
                      stamp: result.stamp,
                      mainStamp: result.mainStamp,
                    })
                  ).valid === true
                );
              },
            },
          }
        : {}),
    };
  } catch (error) {
    driver.close();
    if (purpose === "retention") await release();
    throw error;
  }
}
