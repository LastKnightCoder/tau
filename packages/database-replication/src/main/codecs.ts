import {
  createResourceSourceCodec,
  jsonValueReplicaCodec,
  standardReplicaCodecs,
  pluginValueReplicaCodec,
  pluginTargetReplicaCodec,
} from "@tau/collaboration/replication";
import { flashcardQuestionCodec } from "./flashcard-question";
import { readTaskRecurrenceRule } from "@tau/shared/task-assistant";
import { pluginCreateTargets } from "@tau/db-schema/plugin-storage";
import { CONTENT_ENTITY_TABLES } from "@tau/db-schema/content-identities";
import { pluginCreateInputCodec } from "./plugin-create-input";
import { sqlSnapshotReplicaCodec } from "../sql-snapshots";
import { pluginOperationCodec } from "./plugin-operations";
import {
  canonicalJson,
  readObject,
  resourceReferenceId,
  sqlValue,
  type ReplicaValueCodec,
  type ReplicaCodecs,
} from "@tau/db-schema/replication";

function validateScheduleDate(value: unknown) {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
    !Number.isFinite(Date.parse(value)) ||
    new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) !== value
  )
    throw new Error("日程原发生日期无效");
}
const scheduleDateRegister = jsonValueReplicaCodec(validateScheduleDate);
const documentTaskAddress = jsonValueReplicaCodec(value => {
  if (typeof value !== "string" || !value || value.includes("\0"))
    throw new Error("正文任务地址无效");
});
const taskScheduleCodec: ReplicaValueCodec = {
  fromSql(values, previous, context) {
    if (values.length !== 1 || values[0]?.kind !== "text")
      throw new Error("日程原发生日期要求文本");
    return scheduleDateRegister.fromSql(
      [sqlValue(JSON.stringify(values[0].value))],
      previous,
      context
    );
  },
  toSql(value) {
    const stored = scheduleDateRegister.toSql(value)[0];
    if (stored?.kind !== "text") throw new Error("日程原发生日期编码无效");
    return [sqlValue(JSON.parse(stored.value))];
  },
  merge: scheduleDateRegister.merge,
  rowValidation: {
    reads: ["calendar_event_records", "todo_recurrence_history", "todo_item"],
    requiresExistingReads: true,
    readColumns: ["todo_item_id", "create_time", "todo_created_at", "effective_date", "rule_json"],
    cacheable: true,
    validate(row, read) {
      const event =
        row.calendar_event_id && read("calendar_event_records", [row.calendar_event_id]);
      const history = row.series_id && read("todo_recurrence_history", [row.series_id]);
      const owner = history?.todo_item_id && read("todo_item", [history.todo_item_id]);
      if (
        !event ||
        !history ||
        !owner ||
        canonicalJson(event.todo_item_id) !== canonicalJson(history.todo_item_id) ||
        canonicalJson(owner.create_time) !== canonicalJson(history.todo_created_at)
      )
        throw new Error("日程发生身份与待办出生不符，原输入保留");
      if (
        row.occurrence_date?.kind !== "text" ||
        history.effective_date?.kind !== "text" ||
        row.occurrence_date.value < history.effective_date.value ||
        history.rule_json?.kind !== "text" ||
        !readTaskRecurrenceRule(JSON.parse(history.rule_json.value))
      )
        throw new Error("日程发生身份没有可用的原规则，原输入保留");
    },
  },
};

export const mainReplicaCodecs: ReplicaCodecs = {
  ...standardReplicaCodecs,
  "entity-birth@1": {
    forProfile(profile) {
      const targets = Object.fromEntries(
        Object.entries(CONTENT_ENTITY_TABLES).filter(([, table]) =>
          profile.tables.some(fact => fact.name === table)
        )
      );
      return {
        ...standardReplicaCodecs["max-integer@1"],
        rowValidation: {
          reads: [...new Set(Object.values(targets))],
          readColumns: ["create_time"],
          readVariants: {
            column: "entity_kind",
            targets,
            lookup: { key: "local_id", inactive: "retired_at" },
          },
          cacheable: true,
          validate(row, read) {
            if (!row.retired_at || !["null", "integer"].includes(row.retired_at.kind))
              throw new Error("实体名称退役状态无效，原资料保留");
            if (row.retired_at.kind !== "null") return;
            const kind = row.entity_kind;
            const table = kind?.kind === "text" && targets[kind.value];
            if (!table || !row.local_id || row.created_at?.kind !== "integer")
              throw new Error("实体名称缺少出生证明，原资料保留");
            const target = read(table, [row.local_id]);
            if (target && canonicalJson(target.create_time) !== canonicalJson(row.created_at))
              throw new Error("实体名称出生与当前同号目标不符，原资料保留");
          },
        },
      };
    },
    ...standardReplicaCodecs["max-integer@1"],
  },
  "task-execution-origin@1": {
    ...standardReplicaCodecs["execution-origin@1"],
    untrackedRestoreTables: [
      "todo_item",
      "item_reminder",
      "calendar_event_records",
      "todo_recurrence",
      "todo_recurrence_completion",
      "todo_calendar_mapping",
      "todo_note_link",
      "doc_task_calendar_link",
      "todo_schedule_occurrence",
      "todo_group",
      "calendar",
      "todo_recurrence_history",
      "todo_occurrence_override",
      "calendar_event_recurrence",
      "calendar_event_exception",
      "calendar_event_note_link",
    ],
    restoresSql(before, after) {
      if (
        after.result_json?.kind !== "text" ||
        (before.result_json?.kind === "text" &&
          before.result_json.value === after.result_json.value) ||
        after.status?.kind !== "text" ||
        !["succeeded", "undone"].includes(after.status.value)
      )
        return [];
      const rows = readObject(JSON.parse(after.result_json.value)).restoredRows;
      if (rows === undefined) return [];
      if (!Array.isArray(rows)) throw new Error("恢复结果引用无效");
      return rows.flatMap(value => {
        const row = readObject(value);
        if (row.identity === "keyed") return [];
        if (
          typeof row.table !== "string" ||
          typeof row.id !== "number" ||
          !Number.isSafeInteger(row.id) ||
          typeof row.previousId !== "number" ||
          !Number.isSafeInteger(row.previousId)
        )
          throw new Error("恢复结果编号无效");
        return [
          {
            table: row.table,
            key: [sqlValue(BigInt(row.id))],
            previousKey: [sqlValue(BigInt(row.previousId))],
          },
        ];
      });
    },
  },
  "plugin-operation-snapshot@1": pluginOperationCodec,
  "plugin-table-deletion@1": sqlSnapshotReplicaCodec(["title", "payload"], 1, (_, payload) => {
    const record = readObject(payload);
    const sources = ["data_tables", "database_item", "data_table_views"];
    return [
      { path: ["tableId"], table: "data_tables", kind: "reference", required: true },
      ...["before", "after"].flatMap(side =>
        Object.keys(readObject(record[side])).map(table => {
          if (!sources.includes(table)) throw new Error("表格恢复记录含未知数据源");
          return { path: [side, table, "*"], table };
        })
      ),
    ];
  }),
  "plugin-create-input@1": pluginCreateInputCodec,
  "plugin-create-retirement@1": {
    ...standardReplicaCodecs["max-integer@1"],
    rowValidation: {
      reads: Object.values(pluginCreateTargets),
      requiresExistingReads: true,
      readColumns: ["create_time"],
      cacheable: true,
      validate(row, read) {
        const kind = row.entity,
          id = row.entity_id,
          born = row.created_at,
          retired = row.retired;
        if (
          kind?.kind !== "text" ||
          !Object.hasOwn(pluginCreateTargets, kind.value) ||
          id?.kind !== "integer" ||
          born?.kind !== "integer" ||
          retired?.kind !== "integer" ||
          !["0", "1"].includes(retired.value)
        )
          throw new Error("插件创建回执的目标或退役状态无效");
        if (retired.value === "1") return;
        const target = read(pluginCreateTargets[kind.value as keyof typeof pluginCreateTargets], [
          id,
        ]);
        if (!target || canonicalJson(target.create_time) !== canonicalJson(born))
          throw new Error("插件创建回执缺少原目标出生依据，原记录保留");
      },
    },
  },
  "plugin-record-value@1": {
    ...pluginValueReplicaCodec(
      ["plugin_id", "collection", "data", "create_time", "update_time", "storage_contract"],
      2,
      5
    ),
    localSql: values => values[5]?.kind === "null",
  },
  "plugin-entity-meta@1": {
    ...pluginValueReplicaCodec(["meta", "storage_contract"], 0, 1),
    localSql: values => values[1]?.kind === "null",
  },
  "plugin-link-target@1": pluginTargetReplicaCodec(["to_kind", "to_id", "to_created_at"]),
  "learning-source@1": {
    ...createResourceSourceCodec(values => {
      const [path, type] = values;
      if (
        values.length !== 2 ||
        path?.kind !== "text" ||
        !type ||
        !["text", "null"].includes(type.kind)
      )
        throw new Error("学习来源字段无效");
      const source = type.kind === "text" ? type.value : "local";
      if (source === "note" || source === "material") {
        if (!path.value.startsWith(`${source}://`)) throw new Error("学习来源标签无效");
        return [];
      }
      if (source !== "local" && (path.value === "" || /^https?:\/\//i.test(path.value))) return [];
      resourceReferenceId(path.value);
      return [path.value];
    }),
    rowValidation: {
      reads: [],
      cacheable: true,
      validate(row) {
        if (
          (row.source_type?.kind === "text" && row.source_type.value === "note") !==
          (row.source_content_id?.kind === "integer")
        )
          throw new Error("学习来源正文持有与类型不一致");
      },
    },
  },
  "flashcard-question@1": flashcardQuestionCodec,
  "task-schedule@1": taskScheduleCodec,
  "pomodoro-history@1": {
    ...standardReplicaCodecs["pomodoro-plan@1"],
    rowValidation: {
      reads: [],
      cacheable: true,
      validate(row) {
        const start = row.start_time,
          end = row.end_time,
          status = row.status,
          pauses = row.pauses;
        if (
          start?.kind !== "integer" ||
          end?.kind !== "integer" ||
          BigInt(end.value) < BigInt(start.value) ||
          status?.kind !== "text" ||
          !["completed", "stopped"].includes(status.value) ||
          pauses?.kind !== "text"
        )
          throw new Error("番茄钟同步只接纳已结束历史，本机执行权不进入接收");
        const spans: unknown = JSON.parse(pauses.value);
        if (!Array.isArray(spans)) throw new Error("番茄钟暂停历史无效，原输入保留");
        for (const span of spans) {
          if (
            !span ||
            typeof span !== "object" ||
            !Number.isSafeInteger(span.start) ||
            !Number.isSafeInteger(span.end) ||
            span.end < span.start
          )
            throw new Error("番茄钟暂停历史无效，原输入保留");
        }
      },
    },
  },
  "document-task-link@1": {
    fromSql(values, previous, context) {
      if (values.length !== 1 || values[0]?.kind !== "text")
        throw new Error("正文任务地址要求文本");
      return documentTaskAddress.fromSql(
        [sqlValue(JSON.stringify(values[0].value))],
        previous,
        context
      );
    },
    toSql(value) {
      const stored = documentTaskAddress.toSql(value)[0];
      if (stored?.kind !== "text") throw new Error("正文任务地址编码无效");
      return [sqlValue(JSON.parse(stored.value))];
    },
    merge: documentTaskAddress.merge,
    rowValidation: {
      reads: ["calendar_event_records"],
      requiresExistingReads: true,
      readColumns: ["todo_item_id"],
      cacheable: true,
      validate(row, read) {
        const event =
          row.calendar_event_id && read("calendar_event_records", [row.calendar_event_id]);
        if (!event || event.todo_item_id?.kind !== "null")
          throw new Error("正文任务日程不能串绑独立待办");
        const series = row.series_id,
          date = row.occurrence_date;
        if (
          (series?.kind === "null") !== (date?.kind === "null") ||
          (series?.kind !== "null" &&
            (series?.kind !== "text" ||
              !series.value ||
              date?.kind !== "text" ||
              !/^\d{4}-\d{2}-\d{2}$/.test(date.value)))
        )
          throw new Error("正文任务系列与原发生日期不完整，原输入保留");
        if (date?.kind === "text") validateScheduleDate(date.value);
      },
    },
  },
  "task-recurrence@1": jsonValueReplicaCodec(value => {
    readTaskRecurrenceRule(value);
  }),
};
