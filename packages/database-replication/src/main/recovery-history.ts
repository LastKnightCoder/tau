import type * as Y from "yjs";
import {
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
  readonly codec: string;
  readonly load: () => unknown;
}

function invalid(): never {
  throw new Error("REPLICA_ROOTS_INVALID: 恢复历史不完整或归属不符");
}

function material(row: RecoveryVersion, source?: string): HistoryResourceVersion {
  const key = (version: string | null) =>
    version === null ? null : canonicalJson([row.document, version]);
  const bytes = row.load();
  if (!isReplicaBytes(bytes)) return invalid();
  const state = decodeReplicaHistoryPayload(row.codec, bytes);
  const metadata = readObject(JSON.parse(row.metadata));
  const mobile = isMobileHistoryBaseline(row.key);
  if (mobile || row.key.startsWith("base:") || row.key.startsWith("observed-base:")) {
    const digest = bytesHash(state);
    if (
      !row.checkpoint ||
      metadata.kind !== "baseline" ||
      row.previous !== null ||
      row.target !== null ||
      (metadata.stateHash !== undefined && metadata.stateHash !== digest)
    )
      invalid();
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
    retired: 0,
  };
}

/** 本机序号按收件顺序分配。先索引版本身份，再按前驱核验每个版本，不能只保留分支末尾。 */
export function visitRecoveryHistory(
  versions: Iterable<RecoveryVersion>,
  visit: (doc: Y.Doc) => void,
  source?: string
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
      ![0, 1, 0n, 1n].includes(row.checkpoint) ||
      [row.previous, row.target].some(
        key => key !== null && (typeof key !== "string" || !key || key === row.key)
      )
    )
      invalid();
    records.set(id, row);
  }
  const load = (id: string) => {
    const row = records.get(id);
    return row && material(row, source);
  };
  for (const row of records.values()) {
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
      visit(doc);
    } finally {
      doc.destroy();
    }
  }
}
