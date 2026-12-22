import {
  canonicalParts,
  readLogicalRows,
  referenceKey,
  type LogicalRow,
  type ReplicaEvent,
  type ReplicationProfile,
  type RowReference,
} from "@tau/db-schema/replication";
import { createHash } from "./crypto";
import { sameLogicalRow } from "./installation-scope";

export interface ReplayCheckpoint {
  prefix?: string;
  save(value: string): void;
  invalidate(): void;
}

// 已核验的当前行由冻结原件还原，只有被后续事件改写的中间值需要另存。
// 地址顺序和内容都绑定到原映像。无法完整表示的前缀不推进水位。
export function replayJournal(
  cache: ReplayCheckpoint,
  profile: ReplicationProfile,
  bindings: readonly { ref: RowReference }[],
  current: (ref: RowReference) => LogicalRow | undefined,
  stage: (row: LogicalRow) => void,
  report: (count: number) => void
) {
  const index = new Map<string, number>();
  const hash = createHash("sha256");
  for (const { ref } of bindings) {
    const key = referenceKey(ref);
    hash.update(key).update("\n");
    index.set(key, index.size);
  }
  const addresses = hash.digest("hex");
  const at = new Map<number, string | null>();
  const oversize = new Set<number>();
  const limit = 1024 * 1024;
  const encode = (row: LogicalRow, remaining: number) => {
    let text = "";
    for (const part of canonicalParts(row)) {
      if (part.length > remaining - text.length) return;
      text += part;
    }
    return text;
  };
  const dirty = new Map<number, LogicalRow>();
  const units: string[][] = [];
  let resumed: LogicalRow[] | undefined;
  let count = 0;
  if (cache.prefix) {
    try {
      const saved = JSON.parse(cache.prefix);
      if (
        saved.addresses !== addresses ||
        !Array.isArray(saved.rows) ||
        !Array.isArray(saved.units)
      )
        throw new Error();
      const restored: LogicalRow[] = [];
      for (const [id, text] of saved.rows) {
        const binding = bindings[id];
        if (!Number.isSafeInteger(id) || !binding || at.has(id)) throw new Error();
        const row =
          text === null ? current(binding.ref) : readLogicalRows([JSON.parse(text)], profile)[0];
        if (!row || referenceKey(row.ref) !== referenceKey(binding.ref)) throw new Error();
        stage(row);
        restored.push(row);
        at.set(id, text);
      }
      const seen = new Set<string>();
      for (const unit of saved.units) {
        if (!Array.isArray(unit) || !unit.length) throw new Error();
        for (const id of unit) {
          if (typeof id !== "string" || !id || seen.has(id)) throw new Error();
          seen.add(id);
        }
        units.push(unit);
      }
      count = seen.size;
      if (!count) throw new Error();
      resumed = restored;
      report(count);
    } catch {
      cache.invalidate();
      at.clear();
      units.length = 0;
      count = 0;
    }
  }
  let saved = count,
    last = Date.now(),
    stopped = false;
  let retained = 0;
  for (const text of at.values()) retained += text?.length ?? 0;
  const flush = () => {
    if (stopped || saved === count) return;
    try {
      for (const id of dirty.keys()) {
        retained -= at.get(id)?.length ?? 0;
        at.delete(id);
      }
      for (const [id, row] of dirty) {
        const actual = current(row.ref);
        const text = actual && sameLogicalRow(row, actual) ? null : encode(row, limit - retained);
        if (text === undefined) {
          oversize.add(id);
          continue;
        }
        oversize.delete(id);
        retained += text?.length ?? 0;
        at.set(id, text);
      }
      dirty.clear();
      saved = count;
      last = Date.now();
      // 过大的中间态不能覆盖上个完整保存点，此行再次更新后仍可继续推进。
      if (oversize.size) return;
      const value = JSON.stringify({ addresses, units, rows: [...at] });
      if (value.length > 2 * 1024 * 1024) throw new Error();
      cache.save(value);
    } catch {
      // 缓存容量和可用性不决定原始事务能否继续。
      stopped = true;
      dirty.clear();
    }
  };
  return {
    resume: resumed ? { rows: resumed, units: units.slice() } : undefined,
    count,
    record(events: readonly ReplicaEvent[], changes: readonly LogicalRow[]) {
      if (stopped) return;
      for (const row of changes) {
        const id = index.get(referenceKey(row.ref));
        if (id === undefined) {
          stopped = true;
          return;
        }
        dirty.set(id, row);
      }
      units.push(events.map(e => e.id));
      count += events.length;
      if (count - saved >= 512 || Date.now() - last >= 3000) flush();
    },
    flush,
  };
}
