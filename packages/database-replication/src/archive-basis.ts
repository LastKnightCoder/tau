import {
  canonicalJson,
  readObject,
  readReference,
  referenceKey,
  type LogicalRow,
} from "@tau/db-schema/replication";
import { coveredEvent } from "./archive-boundary";
import { invalidArchive } from "./archive-pages";
import type { archivePageReader } from "./archive-transfer";
import { decodeUtf8, encodeUtf8 } from "./bytes";
import { inflateReplicaFields } from "./large-field";
import { createReplicaRollupFields } from "./rollup-state";
import { createHash } from "./crypto";
import type { ReplicaStore } from "./store";

// 物理编号和遍历顺序由设备各自分配。证明只覆盖边界处完整逻辑行，保留重复计数。
export async function archiveBasis(
  store: ReplicaStore,
  changes?: ReadonlyMap<string, LogicalRow | null>,
  retired?: ReadonlySet<string>,
  normalize?: (row: LogicalRow) => LogicalRow
) {
  const hashes: string[] = [];
  const pages = changes ? store.logicalRowPages() : store.publicationCheckpointSource().pages;

  for await (const page of pages)
    for (const row of page) {
      if (retired?.size && retired.has(referenceKey(row.ref))) continue;
      const value = changes?.get(referenceKey(row.ref));
      if (value !== null)
        hashes.push(
          createHash("sha256")
            .update(canonicalJson(normalize ? normalize(value ?? row) : (value ?? row)))
            .digest("hex")
        );
    }
  return finish(hashes);
}
function finish(hashes: string[]) {
  const digest = createHash("sha256");
  for (const hash of hashes.sort()) digest.update(hash);
  return digest.digest("hex");
}

type Boundary = {
  profile: string;
  checkpoint: string;
  basis?: string;
  covered: Readonly<Record<string, string>>;
  changes: ReadonlyMap<string, LogicalRow | null>;
};
type Field = LogicalRow["fields"][string];

// 原创建事件补列时沿用创建时钟，从旧基线补列时使用起点时钟。跳代可能使同一新增列
// 在两端走了不同路径。只校正已封存的默认值来源，值和其他字段仍由完整行摘要核对。
function archiveDefaults(store: ReplicaStore, boundary: Boundary) {
  const additions = new Map<string, Set<string>>();
  for (const profile of store.previousProfiles) {
    for (const table of profile.tables) {
      if (!additions.has(table.name))
        additions.set(table.name, new Set(table.fields.map(f => f.id)));
    }
  }
  const patches = new Map<string, Map<string, { from: string; to: Omit<Field, "value"> }>>();
  const seed = (f: Field) =>
    f.event === boundary.checkpoint &&
    f.stamp.clock === "0" &&
    f.stamp.actor === "seed" &&
    f.stamp.sequence === "0" &&
    !f.sources;
  const sealed = (f: Field) =>
    coveredEvent(boundary.covered, f.event) &&
    f.event === f.stamp.actor + "#" + f.stamp.sequence &&
    (!f.sources || f.sources.every(source => source === f.event));
  return {
    observe(key: string, remote: LogicalRow) {
      patches.delete(key);
      const original = additions.get(remote.ref.table);
      // 已删除的分配身份若全部字段都被改写，本机可能只剩出生事件编号。
      if (!original || !remote.deleted || remote.ref.birth === "keyed") return;
      const row = boundary.changes.has(key)
        ? boundary.changes.get(key)
        : store.logicalRow(remote.ref);
      if (!row) return;
      for (const [id, field] of Object.entries(remote.fields)) {
        const prior = row.fields[id];
        if (
          original.has(id) ||
          !prior ||
          prior.event === field.event ||
          (field.event !== remote.ref.birth && prior.event !== remote.ref.birth) ||
          !((seed(field) && sealed(prior)) || (seed(prior) && sealed(field)))
        )
          continue;
        const changes = patches.get(key) ?? new Map();
        changes.set(id, {
          from: prior.event,
          to: {
            event: field.event,
            stamp: field.stamp,
            ...(field.sources ? { sources: field.sources } : {}),
          },
        });
        patches.set(key, changes);
      }
    },
    normalize(row: LogicalRow) {
      const changes = patches.get(referenceKey(row.ref));
      if (!changes) return row;
      const fields = { ...row.fields };
      for (const [id, change] of changes) {
        const field = fields[id];
        if (field?.event === change.from && (seed(field) || sealed(field)))
          fields[id] = { ...change.to, value: field.value };
      }
      return { ...row, fields };
    },
    get changed() {
      return patches.size > 0;
    },
  };
}

// 早期独立归档没有单独的边界摘要。按正式根恢复当前行，再逐条还原边界差异。
export async function downloadArchiveBasis(
  store: ReplicaStore,
  reader: ReturnType<typeof archivePageReader>,
  count: number,
  check: () => void,
  candidates: Set<string>,
  boundary: Boundary
) {
  const scratch = store.driver.scratch();
  try {
    const fields = createReplicaRollupFields(scratch.db);
    await reader.fields(fields);
    const rows = new Map<string, string>();
    const source = new Map<string, string>();
    const defaults = archiveDefaults(store, boundary);
    const hash = (key: string, bytes: Uint8Array) => {
      const raw = inflateReplicaFields(bytes, fields.get);
      const digest = createHash("sha256").update(raw).digest("hex");
      if (!store.previousProfiles.length) return digest;
      source.set(key, digest);
      const row = store.upgradeArchiveRow(
        JSON.parse(decodeUtf8(raw)),
        boundary.profile,
        boundary.checkpoint
      );
      if (!row || referenceKey(row.ref) !== key) invalidArchive();
      defaults.observe(key, row);
      return createHash("sha256").update(canonicalJson(row)).digest("hex");
    };
    for await (const page of reader.pages("current")) {
      check();
      for (const bytes of page) {
        const key = referenceKey(readReference(readObject(JSON.parse(decodeUtf8(bytes))).ref));
        if (rows.has(key)) invalidArchive();
        rows.set(key, hash(key, bytes));
      }
    }
    for await (const page of reader.pages("origins")) {
      check();
      for (const bytes of page) {
        const item = readObject(JSON.parse(decodeUtf8(bytes)));
        const key = referenceKey(readReference(item.ref));
        if (!rows.delete(key)) invalidArchive();
        source.delete(key);
        if (item.baseline !== null)
          rows.set(key, hash(key, encodeUtf8(canonicalJson(item.baseline))));
      }
    }
    if (
      boundary.basis &&
      finish([...(store.previousProfiles.length ? source : rows).values()]) !== boundary.basis
    )
      invalidArchive();
    if (rows.size !== count) invalidArchive();
    for (const key of rows.keys()) candidates.delete(key);
    return {
      digest: finish([...rows.values()]),
      normalize: defaults.changed ? defaults.normalize : undefined,
    };
  } finally {
    scratch.close();
  }
}
