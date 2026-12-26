import {
  canonicalJson,
  readObject,
  readReference,
  referenceKey,
  type LogicalRow,
} from "@tau/db-schema/replication";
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
  retired?: ReadonlySet<string>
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
            .update(canonicalJson(value ?? row))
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

// 早期独立归档没有单独的边界摘要。按正式根恢复当前行，再逐条还原边界差异。
export async function downloadArchiveBasis(
  store: ReplicaStore,
  reader: ReturnType<typeof archivePageReader>,
  count: number,
  check: () => void,
  candidates?: Set<string>
) {
  const scratch = store.driver.scratch();
  try {
    const fields = createReplicaRollupFields(scratch.db);
    await reader.fields(fields);
    const rows = new Map<string, string>();
    const hash = (bytes: Uint8Array) =>
      createHash("sha256").update(inflateReplicaFields(bytes, fields.get)).digest("hex");
    for await (const page of reader.pages("current")) {
      check();
      for (const bytes of page) {
        const key = referenceKey(readReference(readObject(JSON.parse(decodeUtf8(bytes))).ref));
        if (rows.has(key)) invalidArchive();
        rows.set(key, hash(bytes));
      }
    }
    for await (const page of reader.pages("origins")) {
      check();
      for (const bytes of page) {
        const item = readObject(JSON.parse(decodeUtf8(bytes)));
        const key = referenceKey(readReference(item.ref));
        if (!rows.delete(key)) invalidArchive();
        if (item.baseline !== null) rows.set(key, hash(encodeUtf8(canonicalJson(item.baseline))));
      }
    }
    if (rows.size !== count) invalidArchive();
    if (candidates) for (const key of rows.keys()) candidates.delete(key);
    return finish([...rows.values()]);
  } finally {
    scratch.close();
  }
}
