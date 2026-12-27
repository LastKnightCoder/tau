import type Database from "better-sqlite3";
import { perfBuildId } from "../../../../shared/perf-build";
import { replicaImageScope, type ReplicaImageEvidence } from "@tau/database-replication/driver";
import { createHash, randomUUID } from "node:crypto";
import {
  type BigIntStats,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  openSync,
  statSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { App } from "electron";
import { CommitPages, indexPages, pageIndex, rewindPages, type OpeningPages } from "./commit-pages";

import { nativeCommand } from "./native-connection";

export type VerificationHost = Pick<App, "getPath">;

// 核验语义或摘要格式与旧回执不兼容时递增。
const VERIFICATION_VERSION = 4;
const PAGED_VERSION = 5;
const chunkSize = 1024 * 1024;

const eventSchemas = new WeakMap<Database.Database, { schema: string; sql: string }>();

function temporarySchema(db: Database.Database): string {
  return JSON.stringify(
    db
      // 提交后回调队列不参与事实写入。只略过完整匹配的私有定义及其自动索引。
      .prepare(`SELECT type,name,tbl_name,sql FROM temp.sqlite_schema WHERE NOT (
        tbl_name='tau_commit_effects' AND (
          (type='table' AND name='tau_commit_effects' AND sql IS 'CREATE TABLE tau_commit_effects(token TEXT PRIMARY KEY NOT NULL)') OR
          (type='index' AND name='sqlite_autoindex_tau_commit_effects_1' AND sql IS NULL)
        )
      ) ORDER BY type,name`)
      .raw()
      .all()
  );
}

// 只认可从空临时库安装的本机事件队列，不能按名称放行同名表或触发器。
export function installEventSchema(db: Database.Database, sql: string): void {
  const empty = temporarySchema(db) === "[]";
  db.exec(sql);
  if (empty) eventSchemas.set(db, { schema: temporarySchema(db), sql });
}

/** 只转交本机安装过且未被替换的声明，不执行从库文件读到的 SQL。 */
export function replicaEventSchema(db: Database.Database) {
  const registered = eventSchemas.get(db);
  if (temporarySchema(db) !== (registered?.schema ?? "[]")) return;
  return registered?.sql ?? "";
}

export interface ImageContinuation {
  commits: CommitPages;
  valid(): boolean;
  matches(hashes: Uint8Array): boolean;
}

// 只接受两棵单页的本机元数据树。溢出页、共享结构变化及复制控制键变化都要重新规划。
function localMetadata(db: Database.Database) {
  const roots = db
    .prepare(`SELECT s.name,s.rootpage,p.pageno,p.pagetype FROM main.sqlite_schema s
    CROSS JOIN dbstat('main') p ON p.name=s.name
    WHERE s.tbl_name='schema_meta' AND s.type IN ('table','index')
    LIMIT 3`)
    .all() as { name: string; rootpage: bigint; pageno: bigint; pagetype: string }[];
  roots.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  if (
    roots.length !== 2 ||
    roots.some(row => row.pageno !== row.rootpage || row.pagetype !== "leaf") ||
    roots[0].name !== "schema_meta" ||
    roots[1].name !== "sqlite_autoindex_schema_meta_1"
  )
    return;
  const pages = roots.map(row => Number(row.rootpage));
  if (pages.some(page => !Number.isSafeInteger(page) || page <= 1) || pages[0] === pages[1]) return;
  const controls = db
    .prepare(`SELECT hex(key),typeof(value),hex(value),typeof(updated_at),hex(updated_at)
    FROM main.schema_meta NOT INDEXED
    WHERE key <> 'replica:commit-pages' AND
      (key GLOB 'replica*' OR key GLOB 'main_schema_*' OR key GLOB 'operation_daily_*'
       OR key IN ('local_generation','calendar_records_storage'))
    ORDER BY key`)
    .raw()
    .all();
  return { pages, context: JSON.stringify([pages, controls]) };
}

interface ImageReceipt {
  day: string;
  digest: string;
  tail?: string;
  reads?: unknown[];
  legacy?: boolean;
  paged?: boolean;
}

const checkpoints = 3;
function readReceipt(file: string): ImageReceipt | undefined {
  try {
    if (statSync(file).size > chunkSize) return;
    const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!Array.isArray(raw)) return;
    const paged = raw[0] === PAGED_VERSION;
    const legacy = !paged && raw[0] !== VERIFICATION_VERSION;
    const values = legacy ? raw : raw.slice(1);
    const [day, digest, tail, reads] = values;
    if (
      values.length < 2 ||
      values.length > 4 ||
      typeof day !== "string" ||
      !day ||
      typeof digest !== "string" ||
      !/^[a-f0-9]{64}$/.test(digest) ||
      (tail != null && typeof tail !== "string") ||
      (values.length === 4 &&
        (!Array.isArray(reads) || Buffer.byteLength(JSON.stringify(reads)) > 256 * 1024))
    )
      return;
    return { day, digest, tail: tail ?? undefined, reads, legacy, paged };
  } catch {
    return;
  }
}

function replaceFile(folder: string, file: string, bytes: string) {
  if (Buffer.byteLength(bytes) > chunkSize) throw new Error("REPLICA_RECEIPT_INVALID");
  const temp = join(folder, randomUUID());
  try {
    writeFileSync(temp, bytes, { flag: "wx", mode: 0o600, flush: true });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

// 已刷盘的备用槽可就地更新。仅复用本轮创建且仍由本文件独占的 inode。
function commitWriter(folder: string, file: string) {
  const slots = new Map<number, BigIntStats>();
  return (slot: number, bytes: string) => {
    const path = file + ".commits-" + slot;
    const known = slots.get(slot);
    if (known && existsSync(path)) {
      const fd = openSync(path, constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const current = fstatSync(fd, { bigint: true });
        if (
          current.isFile() &&
          current.nlink === 1n &&
          current.dev === known.dev &&
          current.ino === known.ino
        ) {
          writeFileSync(fd, bytes);
          ftruncateSync(fd, Buffer.byteLength(bytes));
          fsyncSync(fd);
          return;
        }
      } finally {
        closeSync(fd);
      }
    }
    slots.delete(slot);
    replaceFile(folder, path, bytes);
    if (process.platform === "win32") return;
    const fd = openSync(folder, "r");
    try {
      fsyncSync(fd);
      slots.set(slot, statSync(path, { bigint: true }));
    } finally {
      closeSync(fd);
    }
  };
}

function replaceReceipt(folder: string, file: string, value: ImageReceipt) {
  const parts: unknown[] = [value.day, value.digest];
  if (!value.legacy) parts.unshift(value.paged ? PAGED_VERSION : VERIFICATION_VERSION);
  if (value.tail !== undefined || value.reads) parts.push(value.tail ?? null);
  if (value.reads) parts.push(value.reads);
  replaceFile(folder, file, JSON.stringify(parts));
}

// 桌面端签发时已合并到完整映像。先保存可独立核对的提交证明，再替换日常读取的回执。
function publishReceipt(folder: string, file: string, next: ImageReceipt) {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const current = readReceipt(file);
  if (current?.digest !== next.digest) {
    if (current && !current.legacy) {
      for (let index = checkpoints - 1; index > 0; index--) {
        try {
          renameSync(`${file}.checkpoint-${index - 1}`, `${file}.checkpoint-${index}`);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
      replaceReceipt(folder, file + ".checkpoint-0", current);
    }
    replaceReceipt(folder, file + ".advance", next);
    replaceReceipt(folder, file, next);
  }
}

function seal(image: string, receipt: ImageReceipt) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        receipt.paged ? PAGED_VERSION : VERIFICATION_VERSION,
        image,
        receipt.day,
        receipt.tail,
        receipt.reads,
      ])
    )
    .digest("hex");
}

export function matchesImageFile(
  db: Database.Database,
  identity: { device: bigint; inode: bigint }
) {
  const info = statSync(db.name, { bigint: true, throwIfNoEntry: false });
  return (
    !!info &&
    info.dev === identity.device &&
    info.ino === identity.inode &&
    nativeCommand(db, "sameFile") === true
  );
}

// 只接续从未接收、没有跨设备排序和未决裁决的旧本机历史。旧尾段不能证明切点前的生命期。
function localReceipt(db: Database.Database, scope: string, folder: string) {
  if (!scope.endsWith(',"row-replay-v2"]')) return;
  const [source, epoch, actor, profile, protocol] = JSON.parse(scope);
  const configuration = { source, epoch, actor };
  if (replicaImageScope(configuration, profile, protocol, true) !== scope) return;
  const original = replicaImageScope(configuration, profile, protocol, false);
  const receipt = readReceipt(join(folder, createHash("sha256").update(original).digest("hex")));
  if (!receipt?.legacy) return;
  if (
    !db
      .prepare(`SELECT 1 FROM main.replica_state WHERE id='main'
    AND actor_id=? AND source_id=? AND epoch=? AND profile_hash=?
    AND NOT EXISTS(SELECT 1 FROM main.replica_events WHERE actor<? OR actor>?)
    AND NOT EXISTS(SELECT 1 FROM main.replica_events WHERE equivocated=1)
    AND NOT EXISTS(SELECT 1 FROM main.replica_applications WHERE status IN ('waiting','conflict'))
    AND NOT EXISTS(SELECT 1 FROM main.replica_events e WHERE NOT EXISTS(
      SELECT 1 FROM main.replica_applications a WHERE a.event_id=e.id AND a.status='applied'))
    AND NOT EXISTS(SELECT 1 FROM main.replica_publication_members m
      LEFT JOIN main.replica_events e ON e.id=m.event_id GROUP BY m.publication_id
      HAVING count(e.id)<>count(*) OR max(e.sequence)-min(e.sequence)+1<>count(*))
    AND NOT EXISTS(SELECT 1 FROM main.replica_inbox)
    AND NOT EXISTS(SELECT 1 FROM main.replica_publication_disputes)
    AND NOT EXISTS(SELECT 1 FROM main.replica_publication_pending)
    AND NOT EXISTS(SELECT 1 FROM main.replica_rollup_state)
    AND NOT EXISTS(SELECT 1 FROM main.replica_unknown_state)`)
      .get(actor, source, epoch, profile, actor, actor)
  )
    return;
  return { original, receipt };
}

// 前缀只能恢复同一冻结副本上的逐行核验，不能作为完整回执使用。
export function desktopAuditCheckpoint(
  directory: string,
  source: string,
  scope: string,
  image: string
) {
  const folder = join(directory, "replica-verification");
  const file = join(folder, createHash("sha256").update(source).digest("hex") + ".audit");
  const stamp = JSON.stringify([
    "fact-audit-v1",
    perfBuildId,
    scope,
    image,
    Intl.DateTimeFormat().resolvedOptions().timeZone,
    new Date().getTimezoneOffset(),
    new Date().toDateString(),
  ]);
  const sealPrefix = (prefix: string) =>
    createHash("sha256").update(stamp).update(prefix).digest("hex");
  let prefix: string | undefined;
  try {
    if (statSync(file).size <= 128 * 1024) {
      const [value, digest] = JSON.parse(readFileSync(file, "utf8"));
      if (typeof value === "string" && sealPrefix(value) === digest) prefix = value;
    }
  } catch {
    // 缺失或损坏时从头核验。
  }
  return {
    prefix,
    save(value: string) {
      try {
        const bytes = JSON.stringify([value, sealPrefix(value)]);
        if (Buffer.byteLength(bytes) > 128 * 1024) return;
        mkdirSync(folder, { recursive: true, mode: 0o700 });
        replaceFile(folder, file, bytes);
      } catch {
        // 空间不足时继续使用本轮核验结果。
      }
    },
  };
}

// 摘要只留在本机应用目录，不能由外来的资料库自行提供核验依据。
export function prepareReplicaImage(
  app: VerificationHost,
  db: Database.Database,
  scope: string,
  context: string,
  operation: "read" | "save",
  evidence?: ReplicaImageEvidence
) {
  const skip = (reason: NonNullable<ReplicaImageEvidence["skipReason"]>) => {
    if (evidence) evidence.skipReason = reason;
    return undefined;
  };
  if (db.memory || !db.name) return skip("receipt-unavailable");
  const info = statSync(db.name, { bigint: true, throwIfNoEntry: false });
  if (!info?.isFile()) return skip("receipt-unavailable");
  const identity = { device: info.dev, inode: info.ino };
  if (!matchesImageFile(db, identity)) return skip("receipt-unavailable");
  const schema = temporarySchema(db);
  if (schema !== (eventSchemas.get(db)?.schema ?? "[]")) return skip("receipt-temporary-schema");
  const folder = join(app.getPath("userData"), "replica-verification");
  const file = join(folder, createHash("sha256").update(scope).digest("hex"));
  let previous = operation === "read" ? readReceipt(file) : undefined;
  const backups = [
    ".advance",
    ...Array.from({ length: checkpoints }, (_, i) => ".checkpoint-" + i),
  ];
  let previousScope = scope;
  if (operation === "read" && !previous && !backups.some(suffix => existsSync(file + suffix))) {
    if (existsSync(file)) return skip("receipt-rejected");
    const compatible = localReceipt(db, scope, folder);
    if (!compatible) return skip("receipt-miss");
    previousScope = compatible.original;
    previous = compatible.receipt;
  }
  const pages = Number(db.pragma("main.page_count", { simple: true }));
  const pageSize = Number(db.pragma("main.page_size", { simple: true }));
  if (pages * pageSize < chunkSize) return skip("receipt-small-database");
  // 映像只读一遍。业务日期和各代的读取提示绑定在外层摘要，旧回执沿用原来的字节顺序。
  const zone = new Date().getTimezoneOffset();
  let header = JSON.stringify([VERIFICATION_VERSION, scope, zone, schema, pages, pageSize]);
  const legacy = previous?.legacy && !existsSync(file + ".advance");
  if (legacy && previous) {
    header = JSON.stringify([3, previousScope, previous.day, zone, schema]);
    if (previous.tail !== undefined) header += JSON.stringify(["publication-tail", previous.tail]);
    if (previous.reads) header += JSON.stringify(["admission-reads", previous.reads]);
  }
  const hashes = pageIndex(pages);
  const root = (index: Uint8Array) =>
    createHash("sha256")
      .update(JSON.stringify([PAGED_VERSION, scope, zone, schema, pageSize]))
      .update(index)
      .digest("hex");
  function resumeCommits(actual: Uint8Array, candidates: readonly ImageReceipt[]) {
    const restored = rewindPages(db, file, actual);
    if (!restored) return;
    const base = candidates.find(
      c => c.paged && c.digest === restored.base && c.digest === seal(root(restored.previous), c)
    );
    if (base) return { day: base.day, commits: restored.commits };
  }
  let anchor: string | undefined;
  function save(value: ImageReceipt, digest: string) {
    const next: ImageReceipt = { ...value, legacy: false, paged: !!hashes };
    next.digest = seal(hashes ? root(hashes) : digest, next);
    publishReceipt(folder, file, next);
    anchor = next.digest;
  }
  return {
    identity,
    header,
    pages,
    pageSize,
    hashes,
    matchesOpening(changes: OpeningPages) {
      if (
        operation !== "read" ||
        previousScope !== scope ||
        legacy ||
        !hashes ||
        !matchesImageFile(db, identity) ||
        schema !== temporarySchema(db) ||
        zone !== new Date().getTimezoneOffset()
      )
        return false;
      const before = changes.rewind(hashes, pageSize);
      if (!before) return false;
      // 先撤回开库后的受管小笔写入，再验证上次退出前已提交的页变化。
      const digest = root(before);
      const matches = (receipt: ImageReceipt) =>
        receipt.paged && receipt.day === context && receipt.digest === seal(digest, receipt);
      if (previous && matches(previous)) return true;
      const candidates = previous ? [previous] : [];
      for (const suffix of backups) {
        const candidate = readReceipt(file + suffix);
        if (!candidate?.paged) continue;
        if (matches(candidate)) return true;
        candidates.push(candidate);
      }
      return resumeCommits(before, candidates)?.day === context;
    },
    track(memoryOnly = false): ImageContinuation | undefined {
      if (
        !hashes ||
        (!anchor && !memoryOnly) ||
        !matchesImageFile(db, identity) ||
        !db
          .prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='schema_meta'")
          .get()
      )
        return;
      const commits = new CommitPages(
        db,
        pageSize,
        hashes,
        anchor ?? "",
        memoryOnly ? undefined : commitWriter(folder, file)
      );
      let metadata: ReturnType<typeof localMetadata>;
      try {
        metadata = localMetadata(db);
      } catch {
        // 未编入 dbstat 的宿主仍可使用原来的持久回执。
      }
      return {
        commits,
        valid: () => temporarySchema(db) === schema && new Date().getTimezoneOffset() === zone,
        matches(actual) {
          if (
            !metadata ||
            !matchesImageFile(db, identity) ||
            Number(db.pragma("main.page_size", { simple: true })) !== pageSize ||
            metadata.context !== localMetadata(db)?.context ||
            !commits.matches(actual, new Set(metadata.pages))
          )
            return false;
          const checks = db.pragma("main.integrity_check('schema_meta')") as {
            integrity_check: string;
          }[];
          return checks.length === 1 && checks[0]?.integrity_check === "ok";
        },
      };
    },
    finish(digest: string): boolean | "day-changed" {
      if (!matchesImageFile(db, identity)) {
        skip("receipt-unavailable");
        return false;
      }
      if (temporarySchema(db) !== schema) {
        skip("receipt-temporary-schema");
        return false;
      }
      if (operation === "read") {
        const current = hashes && root(hashes);
        const matches = (candidate: ImageReceipt) => {
          if (candidate.legacy) return legacy && candidate.digest === digest;
          const image = candidate.paged ? current : digest;
          return !!image && candidate.digest === seal(image, candidate);
        };
        let accepted = previous && matches(previous) ? previous : undefined;
        if (!accepted && !legacy) {
          const candidates = previous ? [previous] : [];
          for (const suffix of backups) {
            const candidate = readReceipt(file + suffix);
            if (!candidate || candidate.legacy) continue;
            if (matches(candidate)) {
              accepted = candidate;
              break;
            }
            candidates.push(candidate);
          }
          if (!accepted && hashes) {
            const restored = resumeCommits(hashes, candidates);
            if (restored) {
              // 上一代的引用索引和迟到事件提示可能已失效，只接续核验结果与派生日期。
              accepted = { day: restored.day, digest: "" };
              if (evidence) evidence.resumedCommits = restored.commits;
            }
          }
        }
        if (!accepted) return false;
        if (previousScope !== scope) {
          // 原回执只核对旧映像，新回执必须用当前作用域的页摘要签发。
          if (!hashes) return false;
          accepted = { day: accepted.day, digest: "" };
        }
        if (evidence) {
          evidence.tail = accepted.tail;
          evidence.previousDay = accepted.day;
          evidence.admissionReads = accepted.reads;
        }
        try {
          if (hashes && !accepted.paged) save(accepted, digest);
          else {
            if (accepted !== previous) replaceReceipt(folder, file, accepted);
            anchor = accepted.digest;
          }
        } catch {
          // 回执只用于加速，不能改变已核实的开库结果。
        }
        return accepted.day === context ? true : "day-changed";
      }
      const reads = evidence?.admissionReads;
      save(
        {
          day: context,
          digest: "",
          tail: evidence?.tail,
          reads:
            Array.isArray(reads) && Buffer.byteLength(JSON.stringify(reads)) <= 256 * 1024
              ? reads
              : undefined,
        },
        digest
      );
      return true;
    },
  };
}

export function replicaImageDigest(
  input: { header: string; pages: number; pageSize: number; hashes?: Uint8Array },
  readPages: (buffer: Buffer, firstPage: number) => void
) {
  const { header, pages, pageSize } = input;
  const hash = createHash("sha256").update(header);
  const buffer = Buffer.allocUnsafe(chunkSize);
  const batch = chunkSize / pageSize;
  for (let first = 1; first <= pages; first += batch) {
    const chunk = buffer.subarray(0, Math.min(batch, pages - first + 1) * pageSize);
    readPages(chunk, first);
    hash.update(chunk);
    if (input.hashes) indexPages(input.hashes, chunk, first, pageSize);
  }
  return hash.digest("hex");
}

export function verifiedReplicaImage(
  app: VerificationHost,
  db: Database.Database,
  scope: string,
  context: string,
  operation: "read" | "save",
  readPages: (buffer: Buffer, firstPage: number) => void,
  evidence?: ReplicaImageEvidence
): boolean | "day-changed" {
  if (db.memory || !db.name) return false;
  if (!db.inTransaction)
    return db.transaction(() =>
      verifiedReplicaImage(app, db, scope, context, operation, readPages, evidence)
    )();
  try {
    const plan = prepareReplicaImage(app, db, scope, context, operation, evidence);
    return plan ? plan.finish(replicaImageDigest(plan, readPages)) : false;
  } catch (error) {
    if (operation === "save") throw error;
    return false;
  }
}
