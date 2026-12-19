import * as Y from "yjs";
import type Database from "better-sqlite3";
import { historyGraphComplete } from "./history-graph";
import {
  checkHistoryResourceBudget,
  historyResourceChain,
  isMobileHistoryBaseline,
  readDocumentIdentity,
  replayHistoryResourceChain,
  type HistoryResourceVersion,
} from "@tau/collaboration";
import { decodeReplicaHistoryPayload } from "@tau/collaboration/replication";
import { canonicalJson, readObject } from "@tau/db-schema/replication";
import { isReplicaBytes } from "../bytes";
import { bytesHash } from "../objects";

export interface RecoveryVersion {
  readonly document: string;
  readonly key: string;
  readonly previous: string | null;
  readonly target: string | null;
  readonly metadata: string;
  readonly checkpoint: number | bigint;
  readonly retired?: number | bigint;
  readonly pruned?: boolean;
  readonly codec: string;
  readonly load: () => unknown;
}

function invalid(): never {
  throw new Error("REPLICA_ROOTS_INVALID: 恢复历史不完整或归属不符");
}

export function duplicateRecoveryKeys(db: Database.Database) {
  return db.prepare(
    "SELECT 1 FROM json_tree(?) WHERE typeof(key)='text' GROUP BY parent,key HAVING count(*)>1 LIMIT 1"
  );
}

function material(row: RecoveryVersion, source?: string): HistoryResourceVersion {
  const key = (version: string | null) =>
    version === null ? null : canonicalJson([row.document, version]);
  const bytes = row.load();
  if (!isReplicaBytes(bytes)) return invalid();
  const state = decodeReplicaHistoryPayload(row.codec, bytes);
  const metadata = readObject(JSON.parse(row.metadata));
  if (
    typeof metadata.kind !== "string" ||
    !["baseline", "edit", "restore", "undo"].includes(metadata.kind) ||
    (metadata.kind === "baseline"
      ? !row.checkpoint || row.previous !== null || row.target !== null
      : row.previous === null) ||
    (metadata.stateHash !== undefined && metadata.stateHash !== bytesHash(state))
  )
    invalid();
  const mobile = isMobileHistoryBaseline(row.key);
  if (mobile || row.key.startsWith("base:") || row.key.startsWith("observed-base:")) {
    const digest = bytesHash(state);
    if (metadata.kind !== "baseline") invalid();
    const owners = [row.document];
    if (source) owners.push(canonicalJson([source, row.document]));
    if (
      !mobile &&
      row.key !== "base:" + digest &&
      !owners.some(
        owner => row.key === "observed-base:" + canonicalJson([owner, digest, row.metadata])
      )
    )
      invalid();
  }
  return {
    id: canonicalJson([row.document, row.key]),
    document_id: row.document,
    version_key: row.key,
    previous_id: key(row.previous),
    target_id: key(row.target),
    metadata: row.metadata,
    checkpoint: Number(row.checkpoint),
    state,
    retired: Number(row.retired ?? 0),
  };
}

/** 本机序号按收件顺序分配。先索引版本身份，再按前驱核验每个版本，不能只保留分支末尾。 */
export function visitRecoveryHistory(
  duplicate: ReturnType<typeof duplicateRecoveryKeys>,
  versions: Iterable<RecoveryVersion>,
  visit: (doc: Y.Doc) => void,
  source: string,
  origin: "backup" | "recovery" = "backup"
): void {
  const records = new Map<string, RecoveryVersion>();
  for (const row of versions) {
    const id = canonicalJson([row.document, row.key]);
    if (
      typeof row.document !== "string" ||
      !row.document ||
      typeof row.key !== "string" ||
      !row.key ||
      records.has(id) ||
      typeof row.metadata !== "string" ||
      duplicate.get(row.metadata) ||
      ![0, 1, 0n, 1n].includes(row.checkpoint) ||
      (row.retired !== undefined && ![0, 1, 0n, 1n].includes(row.retired)) ||
      [row.previous, row.target].some(
        key => key !== null && (typeof key !== "string" || !key || key === row.key)
      )
    )
      invalid();
    const { targetVersion } = readObject(JSON.parse(row.metadata));
    if (
      targetVersion !== undefined &&
      (typeof targetVersion !== "string" || targetVersion !== row.target)
    )
      invalid();
    records.set(id, row);
  }
  // 与 required.sql 一致，比较和撤销需要直接前驱，即使当前版本是独立快照。
  const required = new Set<RecoveryVersion>();
  const previous = (row: RecoveryVersion) => {
    const parent = records.get(canonicalJson([row.document, row.previous]));
    if (!parent || parent.pruned) throw new Error("历史准入缺少前一版本");
    return parent;
  };
  for (const row of records.values()) {
    if (row.retired) {
      // 独立保全的旧原行仍有原件，但已退役版本自身不再需要撤销。
      if (origin === "recovery" && !row.pruned) required.add(row);
      continue;
    }
    required.add(row);
    if (row.previous !== null) required.add(previous(row));
  }

  // 已裁剪的旧行仍可证明版本存在，但不能冒充可用于撤销的载荷。
  if (
    !historyGraphComplete(records.values(), row => {
      const find = (key: string | null) =>
        key === null ? null : records.get(canonicalJson([row.document, key]));
      const parent = find(row.previous);
      return [
        row.retired && (row.pruned || row.checkpoint) ? (parent ?? null) : parent,
        find(row.target),
      ];
    })
  )
    invalid();

  const children = new Map<RecoveryVersion, RecoveryVersion[]>();
  const checkpoints: RecoveryVersion[] = [];
  // Set 迭代也会访问追加的前驱，直到每个增量都接上检查点。
  for (const row of required) {
    if (row.checkpoint) {
      checkpoints.push(row);
      continue;
    }
    const parent = previous(row);
    required.add(parent);
    const group = children.get(parent) ?? [];
    group.push(row);
    children.set(parent, group);
  }
  const load = (id: string) => {
    const row = records.get(id);
    return row && material(row, source);
  };
  for (const row of checkpoints) {
    const version = material(row, source);
    const chain = historyResourceChain(version, load);
    const doc = replayHistoryResourceChain(version, chain);
    try {
      if (isMobileHistoryBaseline(row.key)) {
        const { baselineId } = readDocumentIdentity(doc);
        if (
          row.key !== "mobile-base:" + baselineId &&
          (!source ||
            row.key !==
              "observed-mobile-base:" +
                canonicalJson([canonicalJson([source, row.document]), baselineId, row.metadata]))
        )
          invalid();
      }
      const bytes = chain.reduce((sum, part) => sum + (part.state?.byteLength ?? 0), 0);
      walkBranch(row, doc, chain.length, bytes, children, source, (version, current) => {
        if (!required.delete(version)) invalid();
        visit(current);
      });
    } finally {
      doc.destroy();
    }
  }
  if (required.size) invalid();
}

interface Fork {
  readonly state: Uint8Array;
  readonly remaining: RecoveryVersion[];
  readonly count: number;
  readonly bytes: number;
}

// 单链就地接续，只在遇到分叉时保存父状态，兄弟版本不能合并进同一份文档。
function walkBranch(
  row: RecoveryVersion,
  root: Y.Doc,
  count: number,
  bytes: number,
  children: Map<RecoveryVersion, RecoveryVersion[]>,
  source: string | undefined,
  visit: (row: RecoveryVersion, doc: Y.Doc) => void
) {
  const identity = canonicalJson(readDocumentIdentity(root));
  const forks: Fork[] = [];
  let savedBytes = 0;
  let doc = root;
  try {
    for (;;) {
      visit(row, doc);
      const group = children.get(row);
      let next = group?.pop();
      if (group?.length) {
        const state = Y.encodeStateAsUpdate(doc);
        savedBytes += state.byteLength;
        checkHistoryResourceBudget(forks.length + 1, savedBytes);
        forks.push({ state, remaining: group, count, bytes });
      }
      if (!next) {
        const fork = forks.at(-1);
        if (!fork) return;
        next = fork.remaining.pop() ?? invalid();
        if (!fork.remaining.length) {
          forks.pop();
          savedBytes -= fork.state.byteLength;
        }
        if (doc !== root) doc.destroy();
        doc = new Y.Doc({ gc: false });
        Y.applyUpdate(doc, fork.state);
        count = fork.count;
        bytes = fork.bytes;
      }
      const update = material(next, source).state ?? invalid();
      bytes += update.byteLength;
      checkHistoryResourceBudget(++count, bytes);
      Y.applyUpdate(doc, update);
      if (
        doc.store.pendingDs ||
        doc.store.pendingStructs ||
        canonicalJson(readDocumentIdentity(doc)) !== identity
      )
        invalid();
      row = next;
    }
  } finally {
    if (doc !== root) doc.destroy();
  }
}
