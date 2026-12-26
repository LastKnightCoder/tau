import * as Y from "yjs";
import {
  canonicalJson,
  compareStamp,
  nativeValue,
  referenceKey,
  type FieldValue,
} from "@tau/db-schema/replication";
import type { TailReader } from "../event-window";

const stateField = '$codec:["state","epoch","creation_hash"]';

function documentState(field?: FieldValue) {
  if (field?.kind !== "values" || field.values.length !== 3) return;
  const [state, epoch, hash] = field.values;
  if (state?.kind !== "blob" || epoch?.kind !== "integer" || hash?.kind !== "text") return;
  return {
    state,
    epoch: epoch.value,
    hash: hash.value,
    references: canonicalJson(field.references ?? []),
  };
}

// 逻辑擦除只增加标记，原记录仍参与规范合并。既有元素须无子项、无正文和实体槽。
function erasable(doc: Y.Doc, marker: Y.Item, added: Set<Y.Item>) {
  const record = marker.parent;
  if (!(record instanceof Y.Map) || !record._item) return false;
  if (added.has(record._item)) return true;
  const { parent, parentSub } = record._item;
  if (parent !== doc.share.get("whiteboard:elements") || !parentSub || record.has("entity"))
    return false;
  const bindings = record.get("fieldBindings");
  const order = doc.getMap("whiteboard:orders").get("element:" + parentSub);
  return (
    !!bindings?.data &&
    !bindings.body &&
    Object.values(bindings.data).every(root => {
      if (typeof root !== "string") return false;
      const text = doc.getMap("whiteboard:strings").get(root);
      return text instanceof Y.Text && text.length === 0;
    }) &&
    order instanceof Y.Array &&
    order.length === 0
  );
}

// 普通画笔追加和属性替换可伴随旧标量失效。正文删除、结构移除和无法归属的删除交给完整重放。
function ordinaryEdit(tx: Y.Transaction, added: Set<Y.Item>) {
  // 节点移除通过添加删除标记表达，可能没有 Yjs 删除区间。
  for (const [client, end] of tx.afterState) {
    for (let clock = tx.beforeState.get(client) ?? 0; clock < end;) {
      const item = Y.getItem(tx.doc.store, Y.createID(client, clock));
      // 多个元素可以引用同一实体，仅比较去重后的引用清单看不出单个槽位的变更。
      if (
        !(item instanceof Y.Item) ||
        !(item.parent instanceof Y.AbstractType) ||
        item.parentSub === "entity"
      )
        return false;
      if (
        item.parent === tx.doc.share.get("whiteboard:elements") &&
        item.content instanceof Y.ContentType
      )
        added.add(item);
      const marker = item.parent._item;
      if (marker?.parentSub === "deletions") {
        if (
          !erasable(tx.doc, marker, added) ||
          !(item.content instanceof Y.ContentAny) ||
          item.content.getContent()[0] !== true
        )
          return false;
      }
      clock = item.id.clock + item.length;
    }
  }
  for (const [client, ranges] of tx.deleteSet.clients)
    for (const range of ranges)
      for (let clock = range.clock; clock < range.clock + range.len;) {
        const item = Y.getItem(tx.doc.store, Y.createID(client, clock));
        if (
          !(item.content instanceof Y.ContentAny) ||
          !(item.parent instanceof Y.AbstractType) ||
          item.parentSub === "entity" ||
          item.parent._item?.parentSub === "deletions" ||
          (!item.parent._item && Y.findRootTypeKey(item.parent).endsWith(":creations"))
        )
          return false;
        clock = item.id.clock + item.length;
      }
  return true;
}

type Board = {
  base: NonNullable<ReturnType<typeof documentState>>;
  updates: Uint8Array[];
};

function continuous(board: Board) {
  const bytes = nativeValue(board.base.state);
  if (!(bytes instanceof Uint8Array)) return false;
  const doc = new Y.Doc({ gc: false });
  try {
    Y.applyUpdate(doc, bytes);
    if (doc.store.pendingDs || doc.store.pendingStructs) return false;
    const added = new Set<Y.Item>();
    let valid = true;
    doc.on("afterTransaction", tx => {
      valid &&= ordinaryEdit(tx, added);
    });
    for (const update of board.updates) {
      Y.applyUpdate(doc, update);
      if (!valid || doc.store.pendingDs || doc.store.pendingStructs) return false;
    }
    return true;
  } catch {
    return false;
  } finally {
    doc.destroy();
  }
}

// 这里只证明可跨过独立后缀。每个发布组仍通过规范合并、白板契约、引用和资源校验。
export const replayWhiteboardEdits: NonNullable<TailReader["disjoint"]> = (
  events,
  current,
  maxBytes
) => {
  const boards = new Map<string, Board>();
  for (const event of [...events].sort(compareStamp)) {
    for (const change of event.mutations) {
      const table = change.row.table;
      if (
        table === "walk_visits" &&
        (change.kind === "update" || (change.kind === "create" && change.row.birth === "keyed"))
      )
        continue;
      if (
        change.kind !== "update" ||
        (table !== "whiteboard_documents" &&
          table !== "white_boards" &&
          table !== "white_board_contents")
      )
        return false;
      for (const [name, value] of Object.entries(change.fields)) {
        if (name === "update_time") continue;
        if (table !== "whiteboard_documents" || name !== stateField) return false;
        const key = referenceKey(change.row);
        let board = boards.get(key);
        if (!board) {
          const row = current(change.row);
          if (!row || row.deleted) return false;
          const base = documentState(row.fields[name]?.value);
          if (!base) return false;
          maxBytes -= base.state.value.length;
          board = { base, updates: [] };
          boards.set(key, board);
        }
        const next = documentState(value);
        if (
          !next ||
          next.epoch !== board.base.epoch ||
          next.hash !== board.base.hash ||
          next.references !== board.base.references
        )
          return false;
        maxBytes -= next.state.value.length;
        if (maxBytes < 0) return false;
        const bytes = nativeValue(next.state);
        if (!(bytes instanceof Uint8Array)) return false;
        board.updates.push(bytes);
      }
    }
  }
  if (!boards.size) return false;
  for (const board of boards.values()) if (!continuous(board)) return false;
  return true;
};
