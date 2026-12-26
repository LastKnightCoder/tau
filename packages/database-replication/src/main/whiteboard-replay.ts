import * as Y from "yjs";
import {
  compareStamp,
  nativeValue,
  referenceKey,
  type FieldValue,
} from "@tau/db-schema/replication";
import type { TailReader } from "../event-window";

const stateField = '$codec:["state","epoch","creation_hash"]';

function documentState(field?: FieldValue) {
  if (field?.kind !== "values" || field.references?.length || field.values.length !== 3) return;
  const [state, epoch, hash] = field.values;
  if (state?.kind !== "blob" || epoch?.kind !== "integer" || hash?.kind !== "text") return;
  return { state, epoch: epoch.value, hash: hash.value };
}

// changed 只报告可见字段，隐藏结构的新增和删除也必须属于同一个几何字段。
function geometryOnly(tx: Y.Transaction, elements: Y.Map<unknown>) {
  if (!tx.changed.size) return false;
  const changed = new Set<Y.Map<unknown>>();
  for (const [type, fields] of tx.changed) {
    if (
      !(type instanceof Y.Map) ||
      type.parent !== elements ||
      !type._item?.parentSub ||
      elements.get(type._item.parentSub) !== type ||
      fields.size !== 1 ||
      !fields.has("geometry") ||
      !type.has("geometry")
    )
      return false;
    changed.add(type);
  }
  const matches = (client: number, start: number, end: number) => {
    for (let clock = start; clock < end;) {
      const item = Y.getItem(tx.doc.store, Y.createID(client, clock));
      if (
        !(item.parent instanceof Y.Map) ||
        !changed.has(item.parent) ||
        item.parentSub !== "geometry" ||
        !(item.content instanceof Y.ContentAny)
      )
        return false;
      clock = item.id.clock + item.length;
    }
    return true;
  };
  for (const [client, end] of tx.afterState)
    if (!matches(client, tx.beforeState.get(client) ?? 0, end)) return false;
  for (const [client, ranges] of tx.deleteSet.clients)
    for (const range of ranges)
      if (!matches(client, range.clock, range.clock + range.len)) return false;
  return true;
}

// 几何和正文共享同一个字段。按原时钟把增量接到私有文档上，不能只看列名或最后的投影。
export const replayWhiteboardGeometry: NonNullable<TailReader["disjoint"]> = (
  events,
  current,
  maxBytes
) => {
  let key: string | undefined;
  let base: ReturnType<typeof documentState>;
  const updates: Uint8Array[] = [];
  for (const event of [...events].sort(compareStamp)) {
    for (const change of event.mutations) {
      if (change.kind !== "update") return false;
      const table = change.row.table;
      if (
        table !== "whiteboard_documents" &&
        table !== "white_boards" &&
        table !== "white_board_contents"
      )
        return false;
      for (const [name, value] of Object.entries(change.fields)) {
        if (name === "update_time") continue;
        if (table !== "whiteboard_documents" || name !== stateField) return false;
        const next = documentState(value);
        if (!key) {
          key = referenceKey(change.row);
          const row = current(change.row);
          if (!row || row.deleted) return false;
          base = documentState(row.fields[name]?.value);
          if (!base) return false;
          maxBytes -= base.state.value.length;
        }
        if (
          !next ||
          key !== referenceKey(change.row) ||
          next.epoch !== base?.epoch ||
          next.hash !== base.hash
        )
          return false;
        maxBytes -= next.state.value.length;
        if (maxBytes < 0) return false;
        const bytes = nativeValue(next.state);
        if (!(bytes instanceof Uint8Array)) return false;
        updates.push(bytes);
      }
    }
  }
  if (!base) return false;
  const bytes = nativeValue(base.state);
  if (!(bytes instanceof Uint8Array)) return false;
  const doc = new Y.Doc({ gc: false });
  try {
    const elements = doc.getMap("whiteboard:elements");
    Y.applyUpdate(doc, bytes);
    const roots = doc.share.size;
    let valid = true;
    doc.on("afterTransaction", tx => {
      valid &&= geometryOnly(tx, elements);
    });
    for (const update of updates) {
      Y.applyUpdate(doc, update);
      if (!valid || doc.share.size !== roots || doc.store.pendingDs || doc.store.pendingStructs)
        return false;
    }
    return true;
  } catch {
    // 无法独立解释的增量交由完整重放裁决。
    return false;
  } finally {
    doc.destroy();
  }
};
