import {
  PLUGIN_REFERENCE_TABLES,
  parsePluginStoredAddress,
  projectPluginStoredAddress,
  type PluginStoredReferenceKind,
} from "@tau/db-schema/plugin-storage";
import {
  canonicalJson,
  readObject,
  sqlValue,
  type ReplicaValueCodec,
  type ReplicaSqlRow,
} from "@tau/db-schema/replication";
import { sqlSnapshotReplicaCodec, type SqlSnapshotSelection } from "../sql-snapshots";
import { inlineDocumentReferences } from "@tau/collaboration/replication";

const tables = Object.fromEntries(
  ["card", "article", "document", "project", "whiteboard", "plugin-entity"].map(kind => [
    kind,
    PLUGIN_REFERENCE_TABLES[kind as keyof typeof PLUGIN_REFERENCE_TABLES],
  ])
);
const pomodoroTables = {
  "pomodoro-preset": "pomodoro_presets",
  "pomodoro-session": "pomodoro_sessions",
} as const;
Object.assign(tables, pomodoroTables);
const columns = ["entity", "entity_id", "payload"];
const target = (row: ReplicaSqlRow) => {
  if (
    row.entity?.kind !== "text" ||
    row.entity_id?.kind !== "text" ||
    !Object.hasOwn(
      { ...tables, todo: "todo_item", event: "calendar_event_records" },
      row.entity.value
    )
  )
    throw new Error("插件操作的公开类型无效，原材料保留");
  if (row.entity.value === "pomodoro-preset" || row.entity.value === "pomodoro-session") {
    const id = row.entity_id.value;
    if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id)))
      throw new Error("番茄操作目标无效");
    return { table: pomodoroTables[row.entity.value], id, prefix: "", suffix: "", number: false };
  }
  const address = parsePluginStoredAddress(
    row.entity_id.value,
    row.entity.value as PluginStoredReferenceKind
  );
  if (!address) throw new Error("插件操作目标缺失，原材料保留");
  return address;
};
const codec = sqlSnapshotReplicaCodec(columns, 2, (row, payload) => {
  const address = target(row),
    snapshot = readObject(readObject(payload).snapshot);
  const selections: SqlSnapshotSelection[] = [
    { path: ["targetId"], table: address.table, kind: "reference" },
  ];
  if (snapshot.row) selections.push({ path: ["snapshot", "row"], table: address.table });
  if (address.table === "pomodoro_sessions")
    selections.push({
      path: ["snapshot", "segments", "*", "record"],
      table: "calendar_event_records",
    });
  if (snapshot.links) selections.push({ path: ["snapshot", "links", "*"], table: "plugin_links" });
  if (snapshot.restoredRow)
    selections.push({
      path: ["snapshot", "restoredRow", "id"],
      table: address.table,
      kind: "reference",
    });
  if (Array.isArray(snapshot.restoredRows))
    snapshot.restoredRows.forEach((raw, index) => {
      const item = readObject(raw);
      if (typeof item.table !== "string") throw new Error("恢复结果表无效");
      for (const column of ["id", "previousId"])
        selections.push({
          path: ["snapshot", "restoredRows", String(index), column],
          table: item.table,
          kind: "reference",
        });
    });
  if (snapshot.history) {
    const history = readObject(snapshot.history);
    for (const side of ["before", "after"]) {
      const state = readObject(history[side]),
        prefix = ["snapshot", "history", side];
      for (const table of Object.keys(readObject(state.rows)))
        selections.push({
          path: [...prefix, "rows", table, "*"],
          table: table === "calendar_event" ? "calendar_event_records" : table,
          ...(["todo_group", "calendar"].includes(table) ? { kind: "identity" as const } : {}),
        });
      if (state.mobileTaskDependencies)
        selections.push({
          path: [...prefix, "mobileTaskDependencies", "*"],
          table: "todo_item",
          kind: "identity",
        });
      for (const path of [["taskRef"], ["document", "ref"]]) {
        const reference =
          path.length === 1 ? state.taskRef : state.document && readObject(state.document).ref;
        if (!reference) continue;
        const ref = readObject(reference);
        if (ref.kind !== "todo" && ref.kind !== "document") throw new Error("公开待办快照身份无效");
        selections.push({
          path: [...prefix, ...path, ref.kind === "todo" ? "todoId" : "contentId"],
          table: ref.kind === "todo" ? "todo_item" : "contents",
          kind: "reference",
        });
      }
    }
  }
  if (snapshot.documentTask) {
    selections.push({
      path: ["snapshot", "documentTask", "contentId"],
      table: "contents",
      kind: "reference",
    });
    const document = readObject(snapshot.documentTask);
    if (document.before && readObject(document.before).id !== undefined)
      selections.push({
        path: ["snapshot", "documentTask", "before", "id"],
        table: "contents",
        kind: "reference",
      });
  }
  if (Array.isArray(snapshot.placements))
    snapshot.placements.forEach((raw, index) => {
      const placement = readObject(raw);
      for (const [column, table] of [
        ["projectId", "project"],
        ["parentId", "project_item"],
      ] as const)
        if (placement[column] !== null)
          selections.push({
            path: ["snapshot", "placements", String(index), column],
            table,
            kind: "reference",
          });
    });
  return selections;
});
export const pluginOperationCodec: ReplicaValueCodec = {
  ...codec,
  forProfile(profile, codecs) {
    const configured = codec.forProfile!(profile, codecs);
    return {
      localSql(values, row) {
        if (
          row.entity?.kind !== "text" ||
          row.entity.value !== "plugin-entity" ||
          row.action?.kind !== "text" ||
          row.action.value !== "delete"
        )
          return false;
        if (values[2]?.kind !== "text") return true;
        try {
          const payload = JSON.parse(values[2].value);
          return payload?.row?.storage_contract == null;
        } catch {
          return true;
        }
      },
      ...configured,
      references(value) {
        const references = [...configured.references!(value)],
          stored = configured.toSql(value)[0];
        if (stored?.kind !== "text") throw new Error("插件操作快照无效");
        const payload = readObject(
          readObject(readObject(JSON.parse(stored.value)).payload).snapshot
        );
        if (payload.documentTask) {
          const doc = readObject(payload.documentTask),
            before = readObject(doc.before);
          references.push(
            ...inlineDocumentReferences({ content: before.content, contracts: before.contracts }),
            ...inlineDocumentReferences({ content: doc.afterNodes, contracts: doc.afterContracts })
          );
        }
        if (payload.history)
          for (const side of ["before", "after"]) {
            const state = readObject(readObject(payload.history)[side]);
            if (state.document) {
              const doc = readObject(state.document);
              references.push(
                ...inlineDocumentReferences({
                  content: doc.node ? [doc.node] : [],
                  contracts: doc.contracts,
                })
              );
            }
          }
        return references;
      },
      prepareSql(values, row) {
        const source =
          row ?? Object.fromEntries(columns.map((column, index) => [column, values[index]!]));
        if (values[2]?.kind !== "text") throw new Error("插件操作快照无效");
        const address = target(source),
          snapshot = readObject(JSON.parse(values[2].value));
        if (snapshot.row && String(readObject(snapshot.row).id) !== address.id)
          throw new Error("插件操作目标与快照不符");
        return configured.prepareSql!(
          [values[0]!, values[1]!, sqlValue(canonicalJson({ snapshot, targetId: address.id }))],
          row
        );
      },
      untrackedRestoreTables: [...Object.values(tables), "calendar_event_records", "plugin_links"],
      restoresSql(before, after) {
        if (
          before.restored_time?.kind !== "null" ||
          after.restored_time?.kind !== "integer" ||
          after.payload?.kind !== "text" ||
          after.entity?.kind !== "text"
        )
          return [];
        if (["todo", "event"].includes(after.entity.value)) return [];
        const payload = readObject(JSON.parse(after.payload.value)),
          row = readObject(payload.row),
          table = tables[after.entity.value];
        if (!table || !Number.isSafeInteger(row.id))
          throw new Error("手动恢复缺少明确的公开快照地址");
        // 逻辑删除恢复沿用原复制身份，没有需要重新分配的行。
        if (after.entity.value === "pomodoro-preset" && typeof payload.deletionKey === "string")
          return [];
        const current = payload.restoredRow ? readObject(payload.restoredRow).id : row.id;
        if (!Number.isSafeInteger(current)) throw new Error("手动恢复结果地址无效");
        return [
          {
            table,
            key: [sqlValue(BigInt(current as number))],
            previousKey: [sqlValue(BigInt(row.id as number))],
          },
          ...(after.entity.value === "pomodoro-session" && Array.isArray(payload.restoredRows)
            ? payload.restoredRows.map(value => {
                const item = readObject(value);
                if (
                  item.table !== "calendar_event_records" ||
                  !Number.isSafeInteger(item.id) ||
                  !Number.isSafeInteger(item.previousId)
                )
                  throw new Error("专注恢复结果无效");
                return {
                  table: "calendar_event_records",
                  key: [sqlValue(BigInt(item.id as number))],
                  previousKey: [sqlValue(BigInt(item.previousId as number))],
                };
              })
            : []),
          ...(Array.isArray(payload.links)
            ? payload.links.map(value => {
                const link = readObject(value);
                if (typeof link.id !== "string" || !link.id)
                  throw new Error("手动恢复缺少明确的关联身份");
                return { table: "plugin_links", key: [sqlValue(link.id)] };
              })
            : []),
        ];
      },
      projectSql(values) {
        const result = [...configured.projectSql!(values)];
        if (result[2]?.kind !== "text") throw new Error("插件操作快照无效");
        const envelope = readObject(JSON.parse(result[2].value));
        const address = target(
          Object.fromEntries(columns.map((column, index) => [column, result[index]!]))
        );
        const id = projectPluginStoredAddress(address, envelope.targetId);
        if (typeof id !== "string") throw new Error("插件操作目标不是公开地址文本");
        result[1] = sqlValue(id);
        result[2] = sqlValue(canonicalJson(envelope.snapshot));
        return result;
      },
    };
  },
};
