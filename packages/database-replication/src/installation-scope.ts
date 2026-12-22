import {
  canonicalJson,
  referenceKey,
  replicationTable,
  sqlValue,
  valueReferences,
  type LogicalRow,
  type ReplicationProfile,
  type RowReference,
  type SqlValue,
} from "@tau/db-schema/replication";
import type { CapturedRow } from "./driver";
import { localKey, type IdentityBinding } from "./physical";

// 输入已通过逻辑行校验。对象键无序、数组有序，大原件直接比较原值。
export function sameLogicalRow(left: LogicalRow, right: LogicalRow) {
  return sameValue(left, right);
}
function sameValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left))
    return (
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => sameValue(value, right[index]))
    );
  if (Array.isArray(right)) return false;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every(
      key =>
        Object.hasOwn(right, key) &&
        sameValue((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key])
    )
  );
}

/** 只裁剪已核验候选交给原连接的安装数据，完整重放与事件窗口仍使用原集合。 */
export function installationScope(
  profile: ReplicationProfile,
  current:
    | readonly LogicalRow[]
    | {
        keys: ReadonlySet<string>;
        read(ref: RowReference): LogicalRow | undefined;
      },
  rows: readonly LogicalRow[],
  previous: readonly IdentityBinding[],
  bindings: readonly IdentityBinding[],
  physicalChanges?: () => readonly CapturedRow[]
) {
  const prior = new Map<string, LogicalRow | undefined>();
  if ("read" in current) {
    for (const key of current.keys) prior.set(key, undefined);
  } else {
    for (const row of current) prior.set(referenceKey(row.ref), row);
  }
  const changes = new Set<string>();
  for (const row of rows) {
    const key = referenceKey(row.ref);
    const old = "read" in current && prior.has(key) ? current.read(row.ref) : prior.get(key);
    if (!old || !sameLogicalRow(old, row)) changes.add(key);
    prior.delete(key);
  }
  for (const key of prior.keys()) changes.add(key);
  const rowsChanged = !!changes.size;
  const full = () => ({
    rows,
    bindings,
    rowsChanged,
    scope: new Set([...prior.keys(), ...rows.map(row => referenceKey(row.ref))]),
  });
  if (!physicalChanges || changes.size >= rows.length) return full();

  // 逻辑值相同仍可能需要改写物理编码、保留墓碑或为弱引用分配地址。
  const addresses = new Set<string>();
  for (const change of physicalChanges()) {
    const table = replicationTable(profile, change.table);
    const key: SqlValue[] = [];
    for (const column of table.primaryKey) {
      const i = table.columns.findIndex(item => item.name === column);
      const value = change.newValues[i] === undefined ? change.oldValues[i] : change.newValues[i];
      if (
        value === undefined ||
        (change.operation === "update" &&
          change.newValues[i] !== undefined &&
          canonicalJson(sqlValue(value)) !== canonicalJson(sqlValue(change.oldValues[i] ?? null)))
      )
        return full();
      key.push(sqlValue(value));
    }
    addresses.add(localKey(change.table, key));
  }
  const known = new Set(previous);
  for (const binding of bindings) {
    if (
      !known.has(binding) ||
      (addresses.size && addresses.has(localKey(binding.ref.table, binding.local)))
    )
      changes.add(referenceKey(binding.ref));
  }
  if (addresses.size) {
    for (const binding of bindings)
      if (changes.has(referenceKey(binding.ref)))
        addresses.delete(localKey(binding.ref.table, binding.local));
    if (addresses.size) return full();
  }
  const byKey = new Map(rows.map(row => [referenceKey(row.ref), row]));
  // 依赖按最终视图展开，不能借用将被当前安装覆盖的旧值。
  for (const key of changes) {
    const row = byKey.get(key);
    if (!row) continue;
    for (const field of Object.values(row.fields))
      for (const ref of valueReferences(field.value)) changes.add(referenceKey(ref.target));
  }
  const scope = new Set(prior.keys());
  for (const row of rows) {
    const key = referenceKey(row.ref);
    if (changes.has(key)) scope.add(key);
  }
  return {
    rows: rows.filter(row => scope.has(referenceKey(row.ref))),
    bindings: bindings.filter(binding => changes.has(referenceKey(binding.ref))),
    rowsChanged,
    scope,
  };
}
