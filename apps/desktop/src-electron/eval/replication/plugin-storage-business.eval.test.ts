// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
vi.mock("electron");
vi.mock("../../main/modules/video-note-index-queue");
import { replicaResourceFactSql } from "@tau/database-replication/resource-facts";
import {
  canonicalJson,
  decodeReplicaEvent,
  resourceValueReference,
} from "@tau/db-schema/replication";
import {
  pluginCreateInputStorage,
  preparePluginStorageValue,
  readPluginStorageDeclaration,
} from "@tau/db-schema/plugin-storage";
import { prepareContentContract } from "@tau/db-schema/content-contracts";
import { randomUUID, createHash } from "node:crypto";
import { resolve, join } from "node:path";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import Database from "better-sqlite3";
import { ensureMainSchema } from "../../main/modules/main-schema";
import { ContentIdentityTable } from "@tau/database-replication/main/entity-identities";
import type { ReplicaObjectProvider } from "@tau/database-replication/transport";
import { ReplicaResourceFiles } from "../../main/modules/database-replication/resource-files";
import {
  startLocalReplicaRelay,
  LoopbackReplicaProvider,
} from "../../main/modules/database-replication/local-relay";
import { RecoveryRowStore } from "@tau/database-replication/recovery-rows";
import {
  confirmPluginStorageReadOnly,
  readPluginStorageReadiness,
  assertPluginStorageReady,
} from "@tau/database-replication/main/plugin-storage-values";
import { mainReplicaBootstrapPreparation } from "@tau/database-replication/main/preparation";
import {
  mainReplicaCaptureTables,
  mainReplicaStoreOptions,
} from "@tau/database-replication/main/storage";
import {
  CapturedSourcePlanner,
  type CapturedSourceAccess,
} from "@tau/database-replication/captured-source";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { ReplicaStore } from "@tau/database-replication/store";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { mobileReplicaCodecs } from "../../../../mobile/src/services/replica-codecs";
import { mobileContentReplicaProjection } from "../../../../mobile/src/services/replica-content-projection";
import { desktopReplicaCodecs } from "../../main/modules/database-replication/codecs";
import { nativeResourcePort, nativeCaptureTail } from "./native-resource-port";
import {
  recoverMainReplicaProfile,
  rememberMainReplicaProfile,
} from "@tau/database-replication/main/profile-material";
import { contentReplicaProjection } from "../../main/modules/database-replication/content-projection";
import { CollaborationLocalStore } from "../../main/modules/collaboration/local-store";
import { captureLibraryHistory } from "../../main/modules/content-runtime/library-history";
import { HistoryResourceSets } from "../../main/modules/content-runtime/history-resources";
import type { PluginStorageDefinition } from "@tau/plugins";
import type { PluginHost } from "@tau/plugins/host";
import { createPluginRecordSdkHost } from "./plugin-record-sdk";
import pluginDeclarations, {
  pluginEntityReplicationPolicy,
  pluginRecordReplicationPolicy,
  pluginLinkReplicationPolicy,
} from "@tau/db-schema/schema/main/60_plugin.replication";
import { managedReplicaDatabase } from "../../main/modules/database-replication/managed";
import PluginEntityTable from "../../main/modules/tables/plugin-entity";
import PluginKvTable from "../../main/modules/tables/plugin-kv";
import PluginDataTable from "../../main/modules/tables/plugin-data";
import PluginRecordTable from "../../main/modules/tables/plugin-records";
import PluginLinkTable from "../../main/modules/tables/plugin-links";
import PluginRefsTable from "../../main/modules/tables/plugin-refs";
import PluginStorageTable, { pluginStorageSource } from "../../main/modules/tables/plugin-storage";
import databaseModule from "../../main/modules/database";
import ContentTable from "../../main/modules/tables/content";
import CardTable from "../../main/modules/tables/card";
import DataTableTable from "../../main/modules/tables/data-table";
import DataTableViewTable from "../../main/modules/tables/data-table-view";
import WhiteboardTable, {
  emptyWhiteboardPage,
} from "../../main/modules/tables/white-board-content";
import CalendarTable from "../../main/modules/tables/calendar";
import CalendarEventTable from "../../main/modules/tables/calendar-event";
import PluginCreateReceiptTable from "../../main/modules/tables/plugin-create-receipts";
import { writePluginDirectory } from "../../main/modules/plugin-directories";
import { replayPluginCreate } from "../../main/modules/task-assistant/create-receipts";
import { TaskAssistantEngine, readTask } from "../../main/modules/task-assistant/engine";
import type { AssistantTask, AssistantCalendarEvent, TaskRef } from "@tau/shared/task-assistant";
import { exchange } from "./fixture";
import {
  peer,
  ordinary,
  createBody,
  establishCreatedBody,
  establishBodyCheckpoint,
  closeTableReferencePeers,
  assertHealthy,
  policies,
  namespace,
} from "./table-reference-fixture";

const caches: CollaborationLocalStore[] = [];
const hosts: PluginHost[] = [];
const closeResources: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closeResources.splice(0)) await close();
  for (const host of hosts.splice(0)) await host.dispose();
  for (const cache of caches.splice(0)) cache.db.close();
  await closeTableReferencePeers();
});

// 更新时间与值属于同一原子组，桌面启动时重存旧值曾在并发合并中覆盖手机的真实编辑。
it.each(["a-phone", "z-phone"])("重存相同插件设置不参与与 %s 的离线编辑竞争", async actor => {
  const extra = { plugin_kv: pluginDeclarations.plugin_kv.policy };
  const desktop = await peer(
    "desktop",
    undefined,
    ":memory:",
    { fail: false },
    false,
    extra,
    namespace,
    db => {
      db.prepare("INSERT INTO plugin_kv VALUES('example','settings',?,1)").run(
        '{"a":1e-6,"z":[1,true,null]}'
      );
    }
  );
  const phone = await peer(actor, desktop.checkpoint(), ":memory:", { fail: false }, false, extra);
  const request = { databaseName: ":memory:", pluginId: "example", key: "settings" };
  const local = managedReplicaDatabase(desktop);
  const remote = managedReplicaDatabase(phone);
  const edit = JSON.stringify({ enabled: true });
  PluginKvTable.set(remote, { ...request, value: edit });
  PluginKvTable.set(local, {
    ...request,
    value: JSON.stringify({ z: [1, true, null], a: 0.000001 }),
  });
  await exchange(desktop, phone);
  await exchange(phone, desktop);
  expect(PluginKvTable.get(local, request)).toBe(edit);
  expect(PluginKvTable.get(remote, request)).toBe(edit);
  expect(
    desktop.driver.db.prepare("SELECT id FROM replica_events WHERE actor='desktop'").all()
  ).toEqual([]);
});

it("跨端创建回执沿目标出生映射，日程投影刷新不退役，真正删除后重试不会重建", async () => {
  const extra = {
    plugin_entities: pluginEntityReplicationPolicy,
    plugin_records: pluginRecordReplicationPolicy,
    plugin_links: pluginLinkReplicationPolicy,
  };
  const left = await peer("receipt-left", undefined, ":memory:", { fail: false }, false, extra);
  const right = await peer(
    "receipt-right",
    left.checkpoint(),
    ":memory:",
    { fail: false },
    false,
    extra
  );
  const a = ordinary(managedReplicaDatabase(left)),
    b = ordinary(managedReplicaDatabase(right));
  const plugin = "declared-values",
    request = {
      entity: "calendar",
      action: "create",
      requestId: "one-calendar",
      input: { title: "同一个日历", color: "blue" },
    } as const;
  writePluginDirectory(b, plugin, {
    ...request,
    requestId: "another-calendar",
    input: { title: "本机已有日历", color: "blue" },
  });
  const created = writePluginDirectory(a, plugin, request);
  const event = CalendarEventTable.createEvent(a, {
    calendarId: Number(created.id),
    title: "原日程",
    detailContentId: 0,
    startDate: Date.UTC(2026, 11, 4),
    endDate: Date.UTC(2026, 11, 5),
    startTime: null,
    endTime: null,
    color: null,
    allDay: true,
  });
  CardTable.buildCardFromContent(b, await createBody(right, "接收端既有正文"));
  const copied = await createBody(left, "复制正文的请求来源");
  CardTable.buildCardFromContent(a, copied);
  const cache = new CollaborationLocalStore(
    resolve("../../output/replica-business/plugin-storage-contract", randomUUID())
  );
  caches.push(cache);
  for (const db of [a, b])
    for (const row of db
      .prepare(
        "SELECT content_id,document_id,state_hash FROM content_documents JOIN content_document_states USING(content_id)"
      )
      .all() as { content_id: number; document_id: string; state_hash: string }[]) {
      captureLibraryHistory(db, cache, row.document_id, false, undefined, {
        contentId: row.content_id,
        stateHash: row.state_hash,
      });
      expect(new HistoryResourceSets(db).prepare(row.document_id)).toBe(true);
    }
  const copiedBorn = (
    a.prepare("SELECT create_time FROM contents WHERE id=?").get(copied) as { create_time: number }
  ).create_time;
  const requestValue = {
    calendarId: created.id,
    title: "原日程",
    start: "2026-12-04",
    end: "2026-12-05",
    notes: { copyOf: `${copied}:${copiedBorn}` },
  };
  PluginCreateReceiptTable.save(a, plugin, "one-event", {
    input_hash: "original-input",
    entity: "event",
    entity_id: event.id,
    created_at: event.createTime,
    operation_id: "source-operation",
    ...pluginCreateInputStorage("event", requestValue),
  });
  left.reconcile();
  right.reconcile();
  await exchange(left, right, true);
  await exchange(right, left, true);
  expect(right.outcomes().filter(outcome => outcome.status !== "applied")).toEqual([]);
  const replay = writePluginDirectory(b, plugin, request);
  expect(replay.id).not.toBe(created.id);
  expect(replay.title).toBe(created.title);
  expect(() =>
    writePluginDirectory(b, plugin, {
      ...request,
      input: { ...request.input, title: "另一组参数" },
    })
  ).toThrow("不能更换参数");
  const receipt = PluginCreateReceiptTable.read(b, plugin, "one-event")!;
  const receiverBody = (
    b.prepare("SELECT id FROM contents WHERE create_time=?").all(copiedBorn) as { id: number }[]
  ).find(row => row.id !== copied)?.id;
  expect(receiverBody).toBeGreaterThan(0);
  const receiverInput = {
    ...requestValue,
    calendarId: replay.id,
    notes: { copyOf: `${receiverBody}:${copiedBorn}` },
  };
  expect(JSON.parse(receipt.input_value!).input).toEqual(receiverInput);
  expect(
    replayPluginCreate(b, plugin, "one-event", "different-local-id-hash", receiverInput)?.status
  ).toBe("succeeded");
  expect(() =>
    replayPluginCreate(b, plugin, "one-event", "different-local-id-hash", {
      ...receiverInput,
      title: "真的修改参数",
    })
  ).toThrow("不能更换参数");
  expect(PluginCreateReceiptTable.exists(b, receipt)).toBe(true);
  const frames = right.frames().length;
  writePluginDirectory(b, plugin, request);
  right.reconcile();
  expect(right.frames()).toHaveLength(frames);
  CalendarEventTable.updateEvent(a, { ...event, title: "修改日程" });
  left.reconcile();
  await exchange(left, right, true);
  const updated = PluginCreateReceiptTable.read(b, plugin, "one-event")!;
  expect(updated.retired).toBe(0);
  expect(PluginCreateReceiptTable.exists(b, updated)).toBe(true);
  expect(CalendarEventTable.getEventById(b, updated.entity_id).title).toBe("修改日程");
  CalendarEventTable.deleteEvent(a, event.id);
  left.reconcile();
  await exchange(left, right, true);
  expect(PluginCreateReceiptTable.read(b, plugin, "one-event")?.retired).toBe(1);
  expect(
    PluginCreateReceiptTable.exists(b, PluginCreateReceiptTable.read(b, plugin, "one-event")!)
  ).toBe(false);
  CalendarTable.deleteCalendar(a, Number(created.id));
  left.reconcile();
  await exchange(left, right, true);
  expect(() => writePluginDirectory(b, plugin, request)).toThrow("原创建结果已删除");
  for (const store of [left, right]) assertHealthy(store);
});

it.each(["todo", "event", "recurring-todo"] as const)(
  "%s 删除在另一端手动恢复并回传新生命期，原来源日志不被执行或覆写",
  async kind => {
    const extra = {
      plugin_entities: pluginEntityReplicationPolicy,
      plugin_records: pluginRecordReplicationPolicy,
      plugin_links: pluginLinkReplicationPolicy,
    };
    const left = await peer(
      "task-snapshot-left",
      undefined,
      ":memory:",
      { fail: false },
      false,
      extra
    );
    const right = await peer(
      "task-snapshot-right",
      left.checkpoint(),
      ":memory:",
      { fail: false },
      false,
      extra
    );
    const a = ordinary(managedReplicaDatabase(left)),
      b = ordinary(managedReplicaDatabase(right)),
      plugin = "public-tasks";
    const directory = (db: typeof a, title: string) =>
      writePluginDirectory(db, plugin, {
        entity: "todo-list",
        action: "create",
        requestId: title,
        input: { title },
      });
    const local = directory(b, "receiver"),
      group = directory(a, "source");
    const engine = new TaskAssistantEngine(a),
      receiver = new TaskAssistantEngine(b);
    const create = (service: TaskAssistantEngine, id: string, groupId: number) => {
      const receipt = service.execute(
        "create_todo",
        {
          requestId: id,
          title: id,
          groupId,
          ...(kind === "recurring-todo"
            ? { recurrence: { type: "daily" as const, interval: 1, startDate: "2026-12-04" } }
            : {}),
        },
        "batch",
        `plugin:${plugin}`
      );
      expect(receipt.status).toBe("succeeded");
      return receipt.result as AssistantTask;
    };
    create(receiver, "receiver-own", Number(local.id));
    const task = create(engine, "source-task", Number(group.id));
    if (task.taskRef.kind !== "todo") throw new Error("需要独立待办");
    if (kind === "recurring-todo") {
      const series = task.recurrence?.[0];
      if (!series) throw new Error("周期待办缺少规则");
      expect(
        engine.execute(
          "update_todo_occurrence",
          {
            requestId: "move-occurrence",
            taskRef: task.taskRef,
            revision: readTask(a, task.taskRef).revision,
            occurrence: { seriesId: series.seriesId, occurrenceDate: "2026-12-06" },
            action: "reschedule",
            scheduledAt: "2026-12-08",
          },
          "batch",
          `plugin:${plugin}`
        )
      ).toMatchObject({ status: "succeeded" });
    }
    const target = (() => {
      if (kind !== "event")
        return {
          table: "todo_item",
          snapshot: "todo_item",
          directory: "todo_group",
          column: "group_id",
          id: task.taskRef.todoId,
          born: task.taskRef.createdAt,
          address: `todo:${task.taskRef.todoId}:${task.taskRef.createdAt}`,
          title: task.title,
          parent: Number(group.id),
          remove: () =>
            engine.execute(
              "delete_todo",
              {
                requestId: "delete-source",
                taskRef: task.taskRef,
                revision: readTask(a, task.taskRef).revision,
              },
              "batch",
              `plugin:${plugin}`
            ),
        };
      const calendar = (db: typeof a, title: string) =>
        writePluginDirectory(db, plugin, {
          entity: "calendar",
          action: "create",
          requestId: title,
          input: { title, color: "blue" },
        });
      const own = calendar(b, "own-events"),
        source = calendar(a, "source-events");
      CalendarEventTable.createEvent(b, {
        calendarId: Number(own.id),
        title: "own-event",
        detailContentId: 0,
        startDate: Date.UTC(2026, 11, 4),
        endDate: Date.UTC(2026, 11, 5),
        startTime: null,
        endTime: null,
        color: null,
        allDay: true,
      });
      const created = engine.execute(
        "create_calendar_event",
        {
          requestId: "create-event",
          calendarId: Number(source.id),
          title: "source-event",
          start: "2026-12-04",
          end: "2026-12-05",
          allDay: true,
        },
        "batch",
        `plugin:${plugin}`
      );
      expect(created.status).toBe("succeeded");
      const event = created.result as AssistantCalendarEvent;
      return {
        table: "calendar_event_records",
        snapshot: "calendar_event",
        directory: "calendar",
        column: "calendar_id",
        id: event.eventId,
        born: event.createdAt,
        address: `${event.eventId}:${event.createdAt}`,
        title: event.title,
        parent: Number(source.id),
        remove: () =>
          engine.execute(
            "delete_calendar_event",
            {
              requestId: "delete-source",
              eventId: event.eventId,
              createdAt: event.createdAt,
              revision: event.revision,
            },
            "batch",
            `plugin:${plugin}`
          ),
      };
    })();
    await exchange(left, right, true);
    await exchange(right, left, true);
    const mapped = b
      .prepare(`SELECT id,${target.column} AS group_id FROM ${target.table} WHERE title=?`)
      .get(target.title) as {
      id: number;
      group_id: number;
    };
    expect(mapped.id).not.toBe(target.id);
    expect(mapped.group_id).not.toBe(target.parent);
    const removed = target.remove();
    expect(removed.status).toBe("succeeded");
    if (!removed.operationId) throw new Error("删除操作缺少持久凭据");
    PluginDataTable.recordOperation(a, {
      databaseName: a.name,
      pluginId: plugin,
      entity: kind === "event" ? "event" : "todo",
      entityId: target.address,
      title: target.title,
      operationId: removed.operationId,
    });
    const raw = a
      .prepare(
        "SELECT before_json,after_json,request_json,execution_origin FROM task_assistant_operation WHERE id=?"
      )
      .get(removed.operationId);
    await exchange(left, right, true);
    const payload = JSON.parse(
      b
        .prepare("SELECT payload FROM plugin_operations WHERE plugin_id=?")
        .pluck()
        .get(plugin) as string
    );
    expect(payload.history.before.rows[target.snapshot]).toEqual([
      expect.objectContaining({
        id: mapped.id,
        [target.column]: mapped.group_id,
        title: target.title,
      }),
    ]);
    expect(payload.history.before.rows[target.directory]).toEqual([
      expect.objectContaining({ id: mapped.group_id }),
    ]);
    expect(payload.history.after.rows[target.snapshot]).toEqual([]);
    if (kind === "recurring-todo")
      expect(payload.history.before.rows.todo_occurrence_override).toEqual([
        expect.objectContaining({ todo_item_id: mapped.id, todo_created_at: target.born }),
      ]);
    expect(b.prepare(`SELECT id FROM ${target.table} WHERE id=?`).get(mapped.id)).toBeUndefined();
    expect(
      b
        .prepare(
          "SELECT before_json,after_json,request_json,execution_origin FROM task_assistant_operation WHERE id=?"
        )
        .get(removed.operationId)
    ).toEqual(raw);
    expect(
      receiver.execute(
        "undo_task_operation",
        { requestId: "foreign-raw-undo", operationId: removed.operationId },
        "manual"
      )
    ).toMatchObject({ status: "failed", error: { code: "NOT_UNDOABLE" } });
    expect(
      b
        .prepare(
          "SELECT before_json,after_json,request_json,execution_origin FROM task_assistant_operation WHERE id=?"
        )
        .get(removed.operationId)
    ).toEqual(raw);
    const operation = b
      .prepare("SELECT id FROM plugin_operations WHERE plugin_id=?")
      .pluck()
      .get(plugin) as number;
    const ready = PluginDataTable.getListenEvents()["plugin-data:restore"](b, {
      databaseName: b.name,
      id: operation,
    });
    if (!("operationId" in ready)) throw new Error("待办手动恢复没有进入本机操作入口");
    expect(ready.operationId).not.toBe(removed.operationId);
    const restoredResult = receiver.execute(
      "undo_task_operation",
      { requestId: "manual-portable-undo", operationId: ready.operationId },
      "manual"
    );
    expect(restoredResult, JSON.stringify(restoredResult.error)).toMatchObject({
      status: "succeeded",
    });
    const restored = b
      .prepare(`SELECT id,${target.column} AS group_id FROM ${target.table} WHERE title=?`)
      .get(target.title) as { id: number; group_id: number };
    expect(restored.id).not.toBe(mapped.id);
    expect(restored.group_id).toBe(mapped.group_id);
    if (kind === "recurring-todo")
      expect(
        readTask(b, { kind: "todo", todoId: restored.id, createdAt: target.born }).recurrence
      ).toMatchObject([
        {
          effectiveDate: "2026-12-04",
          rule: { type: "daily", interval: 1, startDate: "2026-12-04" },
        },
      ]);
    if (kind === "recurring-todo") {
      const row = b
        .prepare(
          "SELECT o.todo_item_id,o.series_id,o.state_json,h.series_id AS history_id FROM todo_occurrence_override o JOIN todo_recurrence_history h ON h.series_id=o.series_id AND h.todo_item_id=o.todo_item_id AND h.todo_created_at=o.todo_created_at WHERE o.todo_item_id=?"
        )
        .get(restored.id) as {
        todo_item_id: number;
        series_id: string;
        history_id: string;
        state_json: string;
      };
      expect(row).toMatchObject({ todo_item_id: restored.id, series_id: row.history_id });
      expect(row.series_id).not.toBe(
        payload.history.before.rows.todo_recurrence_history[0].series_id
      );
      expect(JSON.parse(row.state_json)).toMatchObject({ scheduledAt: "2026-12-08" });
    }
    expect(
      b.prepare("SELECT restored_time FROM plugin_operations WHERE id=?").pluck().get(operation)
    ).toEqual(expect.any(Number));
    expect(
      b
        .prepare(
          "SELECT before_json,after_json,request_json,execution_origin FROM task_assistant_operation WHERE id=?"
        )
        .get(removed.operationId)
    ).toEqual(raw);
    await exchange(right, left, true);
    const remote = a.prepare(`SELECT id FROM ${target.table} WHERE title=?`).get(target.title) as {
      id: number;
    };
    expect(remote.id).not.toBe(target.id);
    const restoreMutation = (
      b.prepare("SELECT payload FROM replica_events").all() as { payload: Buffer }[]
    )
      .map(row => decodeReplicaEvent(row.payload, right.profile, right.limits))
      .flatMap(event => event.mutations)
      .find(mutation => mutation.row.table === target.table && mutation.kind === "restore");
    expect(restoreMutation).toMatchObject({
      kind: "restore",
      previous: { table: target.table },
      deletedBy: expect.any(String),
    });
    const activeRows = a.prepare(`SELECT * FROM ${target.table}`).all();
    expect(
      engine.execute(
        "undo_task_operation",
        { requestId: "source-after-manual-restore", operationId: removed.operationId },
        "manual",
        `plugin:${plugin}`
      ).status
    ).toBe("failed");
    expect(a.prepare(`SELECT * FROM ${target.table}`).all()).toEqual(activeRows);
    expect(
      a
        .prepare(
          "SELECT before_json,after_json,request_json,execution_origin FROM task_assistant_operation WHERE id=?"
        )
        .get(removed.operationId)
    ).toEqual(raw);
    await exchange(left, right, true);
    const counts = [left.frames().length, right.frames().length];
    await exchange(left, right, true);
    await exchange(right, left, true);
    expect([left.frames().length, right.frames().length]).toEqual(counts);
    for (const store of [left, right]) assertHealthy(store);
  }
);

it("正文待办可在另一端手动恢复原节点与格式，正文拥有者及接收端已有资料保持", async () => {
  const extra = {
    plugin_entities: pluginEntityReplicationPolicy,
    plugin_records: pluginRecordReplicationPolicy,
    plugin_links: pluginLinkReplicationPolicy,
  };
  const left = await peer(
    "document-task-left",
    undefined,
    ":memory:",
    { fail: false },
    false,
    extra
  );
  const right = await peer(
    "document-task-right",
    left.checkpoint(),
    ":memory:",
    { fail: false },
    false,
    extra
  );
  const a = ordinary(managedReplicaDatabase(left)),
    b = ordinary(managedReplicaDatabase(right)),
    plugin = "document-tasks";
  const cache = new CollaborationLocalStore(
    resolve("../../output/replica-business/plugin-storage-contract", randomUUID())
  );
  caches.push(cache);
  const prepareHistory = (db: typeof a) => {
    for (const row of db
      .prepare(
        "SELECT content_id,document_id,state_hash FROM content_documents JOIN content_document_states USING(content_id)"
      )
      .all() as { content_id: number; document_id: string; state_hash: string }[]) {
      captureLibraryHistory(db, cache, row.document_id, false, undefined, {
        contentId: row.content_id,
        stateHash: row.state_hash,
      });
      expect(new HistoryResourceSets(db).prepare(row.document_id)).toBe(true);
    }
  };
  const own = await createBody(right, "接收端自己的正文");
  CardTable.buildCardFromContent(b, own);
  const contracts: Record<string, Awaited<ReturnType<typeof prepareContentContract>>["contract"]> =
      {},
    ids = new Map<string, string>();
  for (const type of ["paragraph", "check-list", "check-list-item"]) {
    const declaration = await prepareContentContract(`tau.${type}`, {
      type,
      dataVersion: 1,
      kind: "block",
    });
    contracts[declaration.id] = declaration.contract;
    ids.set(type, declaration.id);
  }
  const paragraph = (text: string) => ({
    type: "paragraph" as const,
    tauContract: ids.get("paragraph"),
    children: [{ type: "formatted", text, bold: true }],
  });
  const content = await createBody(left, {
    content: [
      paragraph("保留这段"),
      {
        type: "check-list",
        tauContract: ids.get("check-list"),
        children: [
          {
            type: "check-list-item",
            tauContract: ids.get("check-list-item"),
            taskId: "portable-task",
            checked: false,
            children: [paragraph("恢复任务")],
          },
        ],
      },
    ] as never,
    contracts,
  });
  CardTable.buildCardFromContent(a, content);
  const born = a
    .prepare("SELECT create_time FROM contents WHERE id=?")
    .pluck()
    .get(content) as number;
  const original = a
    .prepare("SELECT content FROM contents WHERE id=?")
    .pluck()
    .get(content) as string;
  const document = a
    .prepare("SELECT document_id FROM content_documents WHERE content_id=?")
    .pluck()
    .get(content) as string;
  const ref: TaskRef = {
    kind: "document",
    contentId: content,
    createdAt: born,
    taskId: "portable-task",
  };
  const engine = new TaskAssistantEngine(a),
    receiver = new TaskAssistantEngine(b),
    current = readTask(a, ref);
  prepareHistory(a);
  prepareHistory(b);
  await exchange(left, right, true);
  await exchange(right, left, true);
  const mapped = b
    .prepare("SELECT content_id FROM content_documents WHERE document_id=?")
    .pluck()
    .get(document) as number;
  expect(mapped).not.toBe(content);
  expect(
    JSON.parse(b.prepare("SELECT content FROM contents WHERE id=?").pluck().get(mapped) as string)
  ).toEqual(JSON.parse(original));
  const removed = engine.execute(
    "delete_todo",
    { requestId: "delete-body", taskRef: ref, revision: current.revision },
    "batch",
    `plugin:${plugin}`
  );
  expect(removed.status).toBe("succeeded");
  if (!removed.operationId) throw new Error("缺少正文删除凭据");
  PluginDataTable.recordOperation(a, {
    databaseName: a.name,
    pluginId: plugin,
    entity: "todo",
    entityId: `document:${content}:${born}:portable-task`,
    title: current.title,
    operationId: removed.operationId,
  });
  prepareHistory(a);
  await exchange(left, right, true);
  const operation = b
    .prepare("SELECT id FROM plugin_operations WHERE plugin_id=?")
    .pluck()
    .get(plugin) as number;
  const payload = JSON.parse(
    b.prepare("SELECT payload FROM plugin_operations WHERE id=?").pluck().get(operation) as string
  );
  expect(payload.history.before.document.ref).toEqual({ ...ref, contentId: mapped });
  expect(payload.history.before.document.node.children[0].children).toEqual([
    { type: "formatted", text: "恢复任务", bold: true },
  ]);
  const ready = PluginDataTable.getListenEvents()["plugin-data:restore"](b, {
    databaseName: b.name,
    id: operation,
  });
  if (!("operationId" in ready)) throw new Error("正文待办缺少本机恢复凭据");
  const result = receiver.execute(
    "undo_task_operation",
    { requestId: "restore-body", operationId: ready.operationId },
    "manual"
  );
  expect(result, JSON.stringify(result.error)).toMatchObject({ status: "succeeded" });
  expect(readTask(b, { ...ref, contentId: mapped }).title).toBe(current.title);
  expect(
    JSON.parse(b.prepare("SELECT content FROM contents WHERE id=?").pluck().get(mapped) as string)
  ).toEqual(JSON.parse(original));
  prepareHistory(b);
  await exchange(right, left, true);
  expect(readTask(a, ref).title).toBe(current.title);
  expect(
    JSON.parse(a.prepare("SELECT content FROM contents WHERE id=?").pluck().get(content) as string)
  ).toEqual(JSON.parse(original));
  expect(b.prepare("SELECT content FROM contents WHERE id=?").pluck().get(own)).toContain(
    "接收端自己的正文"
  );
  for (const store of [left, right]) assertHealthy(store);
});

it("明确保留的旧插件值原位只读，坏文本逐字节留底并通过完整规则基线，迁移后接入增量", async () => {
  const extra = {
    plugin_entities: pluginEntityReplicationPolicy,
    plugin_records: pluginRecordReplicationPolicy,
    plugin_links: pluginLinkReplicationPolicy,
  };
  let source = "";
  const left = await peer(
    "legacy-local-left",
    undefined,
    ":memory:",
    { fail: false },
    false,
    extra,
    namespace,
    async db => {
      db.prepare(
        "INSERT INTO plugin_records(id,plugin_id,collection,data,create_time,update_time) VALUES('legacy','opaque.extension','values',?,1,1)"
      ).run(' {"old":"still readable"} ');
      db.exec(
        "INSERT INTO plugin_records(id,plugin_id,collection,data,create_time,update_time) VALUES('bad','opaque.extension','damaged',CAST(X'80FF' AS TEXT),1,1)"
      );
      expect(() => assertPluginStorageReady(readPluginStorageReadiness(db))).toThrow(
        "PLUGIN_STORAGE_PREPARATION_REQUIRED"
      );
      confirmPluginStorageReadOnly(db, ["opaque.extension"]);
      source = pluginStorageSource(db);
      const driver = new ReplicaDriver({}, db);
      try {
        await mainReplicaBootstrapPreparation(source, policies(db, extra))!.run(
          db,
          () => {},
          driver
        );
      } finally {
        driver.stop();
      }
    }
  );
  const right = await peer(
    "legacy-local-right",
    left.checkpoint(),
    ":memory:",
    { fail: false },
    false,
    extra
  );
  const a = ordinary(managedReplicaDatabase(left)),
    b = ordinary(managedReplicaDatabase(right));
  const row = {
    databaseName: ":memory:",
    pluginId: "opaque.extension",
    collection: "values",
    id: "legacy",
  };
  expect(PluginRecordTable.get(a, row)?.data).toEqual({ old: "still readable" });
  expect(PluginRecordTable.get(b, row)).toBeNull();
  expect(
    a.prepare("SELECT hex(CAST(data AS BLOB)) FROM plugin_records WHERE id='bad'").pluck().get()
  ).toBe("80FF");
  const archive = new RecoveryRowStore(a, source, new Set(["plugin_records"]), "local");
  const ids = a
    .prepare("SELECT id FROM local_recovery_records WHERE reason_code='local-storage-undeclared'")
    .pluck()
    .all() as string[];
  const raw = ids
    .map(id => archive.read(id))
    .find(packet =>
      packet.values.some(
        (value, index) =>
          packet.header.columns[index]?.name === "id" &&
          value.type === "text" &&
          new TextDecoder().decode(value.bytes) === "bad"
      )
    )!;
  const saved = raw.values[raw.header.columns.findIndex(column => column.name === "data")];
  if (saved?.type !== "text") throw new Error("坏文本未按原类型保全");
  expect(Buffer.from(saved.bytes)).toEqual(Buffer.from([0x80, 0xff]));
  PluginRecordTable.insert(b, {
    ...row,
    id: "remote",
    data: { declared: true },
    storage: { version: 1 },
  });
  await exchange(right, left, true);
  expect(
    a.prepare("SELECT hex(CAST(data AS BLOB)) FROM plugin_records WHERE id='bad'").pluck().get()
  ).toBe("80FF");
  const candidates = PluginStorageTable.pending(a, {
    ...row,
    scope: { type: "record", name: "values" },
    version: 1,
  });
  await PluginStorageTable.commit(a, {
    ...row,
    scope: { type: "record", name: "values" },
    declaration: { version: 1 },
    updates: candidates.map(original => ({
      original,
      migrated: { value: { renamed: JSON.parse(original.raw).old } },
    })),
  });
  await exchange(left, right, true);
  expect(PluginRecordTable.get(b, row)?.data).toEqual({ renamed: "still readable" });
  expect(() =>
    PluginStorageTable.pending(a, {
      ...row,
      scope: { type: "record", name: "damaged" },
      version: 1,
    })
  ).toThrow();
  expect(
    a.prepare("SELECT hex(CAST(data AS BLOB)) FROM plugin_records WHERE id='bad'").pluck().get()
  ).toBe("80FF");
  expect(b.prepare("SELECT * FROM plugin_records WHERE id='bad'").get()).toBeUndefined();
  for (const store of [left, right]) assertHealthy(store);
});

// 旧插件迁移曾把已上传的外链重新下载并纳入附件同步。
it("插件迁移与编辑保留外链和预览，只有本地或临时输入需要准备原件", async () => {
  const declaration = readPluginStorageDeclaration({
    version: 1,
    resources: [{ path: "tracks[].url", preview: "poster", kind: "audio" }],
  });
  const remote = "https://media.example.org/track%20one.mp3";
  const poster = "https://assets.example.org/cover.png?x-oss-process=image/resize,w_100";
  const needsOriginal = [
    remote + "?X-Amz-Signature=temporary",
    remote + "?x-oss-process=image/resize,w_100&Expires=123&Signature=temporary",
    "http://localhost:24678/resources/local.mp3",
    "http://192.168.1.2/audio.mp3",
    "http://100.81.0.1/temp.wav",
    "https://cdn.example.org/token/path/exp/1700000000/audio.mp3",
    "https://bucket.oss-cn-beijing-internal.aliyuncs.com/audio.mp3",
    remote + "?download=" + encodeURIComponent("https://cdn.example.org/audio?expires=123"),
  ];
  // 插件业务字段与网页块重名时，声明的音频仍须单独托管。
  const input = {
    type: "webview",
    url: remote,
    tracks: [
      { url: remote, poster },
      { url: "~/.editor/resources/recording.mp3", poster },
      ...needsOriginal.map(url => ({ url })),
    ],
  };
  const managed = "tau-resource:" + "a".repeat(64);
  const result = await preparePluginStorageValue(input, declaration, async value => {
    if (value === remote || value === poster) throw new Error("外链不应进入原件读取");
    return managed;
  });
  await expect(
    preparePluginStorageValue({ ...input, tracks: [{ url: 42 }] }, declaration, async () => managed)
  ).rejects.toThrow("插件声明资源必须是地址文本");
  expect(result.tracks).toEqual([
    { url: remote, poster },
    { url: managed, poster },
    ...needsOriginal.map(() => ({ url: managed })),
  ]);
  await expect(
    preparePluginStorageValue(result, declaration, async () => {
      throw new Error("已有托管地址也必须核对清单");
    })
  ).rejects.toThrow("已有托管地址也必须核对清单");
});

it("同名网页业务记录沿旧事件格式重放，两端仅在声明持有时发布和保护原件", async () => {
  const extra = { plugin_records: pluginRecordReplicationPolicy };
  const left = await peer("plugin-origin", undefined, ":memory:", { fail: false }, false, extra);
  const right = await peer(
    "plugin-receiver",
    left.checkpoint(),
    ":memory:",
    { fail: false },
    true,
    extra
  );
  const directory = resolve("../../output/replica-business/webview-storage", randomUUID());
  mkdirSync(directory, { recursive: true });
  const original = join(directory, "source.mp3");
  writeFileSync(original, "test audio");
  const files = new ReplicaResourceFiles(left, directory);
  const file = await files.importFile(original);
  const target = resourceValueReference(file).target;
  const declaration = { version: 1, resources: [{ path: "file", kind: "audio" }] };
  const raw = { type: "webview", url: "https://example.org", file };
  left.write(db =>
    db
      .prepare(
        "INSERT INTO plugin_records(id,plugin_id,collection,data,storage_contract,create_time,update_time) VALUES('owner','test','audio',?,?,1,1)"
      )
      .run(JSON.stringify(raw), JSON.stringify(declaration))
  );
  const check = async (held: boolean) => {
    await exchange(left, right, true);
    for (const side of [left, right]) {
      await side.prepareReferenceTarget("resource_blobs");
      const db = side.driver.db;
      const eligible = db
        .prepare("SELECT 1 WHERE " + replicaResourceFactSql(db, "?", { requireReference: true }))
        .get(file.slice("tau-resource:".length));
      expect(Boolean(eligible)).toBe(held);
      const proof = side.retentionRoots("resource_blobs", {
        read: () => ({ complete: true, roots: [] }),
      });
      expect(proof.complete).toBe(true);
      expect(proof.roots.some(root => root.key === target.key)).toBe(held);
      assertHealthy(side);
    }
  };
  await check(true);
  // 升级前的索引见证与线上 profile 相同，但网页同名记录的附件边尚不存在。
  const prior = right.driver.db;
  prior.exec("DELETE FROM replica_reference_index");
  prior.prepare("UPDATE replica_reference_index_state SET profile_hash=?").run(right.profile.hash);
  prior.prepare("UPDATE replica_reference_targets SET profile_hash=?").run(right.profile.hash);
  await check(true);
  left.write(db => db.prepare("DELETE FROM plugin_records WHERE id='owner'").run());
  await check(false);
});

it("未安装和旧版插件无损接收，SDK插件迁移失败保全并重试后恢复双向增量", async () => {
  const extra = {
    plugin_entities: pluginEntityReplicationPolicy,
    plugin_records: pluginRecordReplicationPolicy,
    plugin_links: pluginLinkReplicationPolicy,
  };
  const left = await peer("migration-left", undefined, ":memory:", { fail: false }, false, extra);
  const right = await peer(
    "migration-right",
    left.checkpoint(),
    ":memory:",
    { fail: false },
    false,
    extra
  );
  const a = ordinary(managedReplicaDatabase(left)),
    b = ordinary(managedReplicaDatabase(right));
  const scope = { databaseName: ":memory:", pluginId: "arbitrary.storage" };
  const collection = "private-values";
  const directory = resolve("../../output/replica-business/plugin-storage-version", randomUUID());
  mkdirSync(directory, { recursive: true });
  await left.driver.db.backup(join(directory, "before.db"));
  const openPlugin = (db: Database.Database, storage?: PluginStorageDefinition) => {
    const plugin = createPluginRecordSdkHost(db, scope, collection, storage);
    hosts.push(plugin.host);
    return plugin;
  };
  const sourcePlugin = openPlugin(a, { version: 1 });
  await sourcePlugin.host.enable(scope.pluginId);
  const record = await sourcePlugin
    .context()
    .records.insert(collection, { opaqueOld: "preserved" });
  const recordScope = { ...scope, collection, id: record.id };
  await exchange(left, right, true);
  expect(PluginRecordTable.get(b, recordScope)?.data).toEqual({ opaqueOld: "preserved" });
  const legacy = openPlugin(b);
  await legacy.host.enable(scope.pluginId);
  const legacyRecord = (await legacy.context().records.get(collection, record.id))!;
  const beforeRejected = b.prepare("SELECT id,payload FROM replica_events ORDER BY id").all();
  await expect(legacy.context().records.insert(collection, { unwanted: true })).rejects.toThrow(
    "PLUGIN_STORAGE_DECLARATION_REQUIRED"
  );
  await expect(
    legacy
      .context()
      .records.update(
        collection,
        record.id,
        { unwanted: true },
        { expectedRevision: legacyRecord.revision }
      )
  ).rejects.toThrow("PLUGIN_STORAGE_DECLARATION_REQUIRED");
  await expect(
    legacy
      .context()
      .records.delete(collection, record.id, { expectedRevision: legacyRecord.revision })
  ).rejects.toThrow("PLUGIN_STORAGE_DECLARATION_REQUIRED");
  expect(b.prepare("SELECT id,payload FROM replica_events ORDER BY id").all()).toEqual(
    beforeRejected
  );
  await legacy.host.disable(scope.pluginId);
  const changed = await sourcePlugin
    .context()
    .records.update(
      collection,
      record.id,
      { opaqueOld: "preserved while disabled" },
      { expectedRevision: record.revision }
    );
  await exchange(left, right, true);
  expect(PluginRecordTable.get(b, recordScope)?.data).toEqual(changed.data);
  const storageScope = { type: "record", name: "private-values" } as const;
  const source = pluginStorageSource(b);
  const originals = PluginStorageTable.pending(b, { ...scope, scope: storageScope, version: 2 });
  expect(originals).toHaveLength(1);
  const link = "https://media.example.org/archive.mp3";
  const resources = [{ path: "recording", kind: "audio" as const }];
  const upgraded = openPlugin(b, {
    version: 2,
    resources,
    migrate(original) {
      return { value: { renamed: JSON.parse(original.raw).opaqueOld, recording: link } };
    },
  });
  b.exec(
    "CREATE TEMP TRIGGER fail_plugin_migration BEFORE INSERT ON replica_events BEGIN SELECT RAISE(ABORT,'plugin migration commit fault');END"
  );
  await expect(upgraded.host.enable(scope.pluginId)).rejects.toThrow(
    "plugin migration commit fault"
  );
  expect(PluginStorageTable.pending(b, { ...scope, scope: storageScope, version: 2 })).toEqual(
    originals
  );
  expect(b.prepare("SELECT id FROM local_recovery_records").all()).toEqual([]);
  b.exec("DROP TRIGGER fail_plugin_migration");
  await upgraded.host.enable(scope.pluginId);
  expect(PluginStorageTable.pending(b, { ...scope, scope: storageScope, version: 2 })).toEqual([]);
  const archive = new RecoveryRowStore(b, source, new Set(["plugin_records"]), "local");
  const ids = b.prepare("SELECT id FROM local_recovery_records").pluck().all() as string[];
  expect(ids).toHaveLength(1);
  const saved = archive.read(ids[0]!);
  const oldData = saved.values[saved.header.columns.findIndex(column => column.name === "data")];
  if (oldData?.type !== "text") throw new Error("原插件值没有保全");
  expect(new TextDecoder().decode(oldData.bytes)).toBe(originals[0]!.raw);
  await exchange(right, left, true);
  expect((await sourcePlugin.context().records.get(collection, record.id))?.data).toEqual({
    renamed: "preserved while disabled",
    recording: link,
  });
  expect(a.prepare("SELECT id FROM local_recovery_records").all()).toEqual([]);
  const events = b.prepare("SELECT payload FROM replica_events").all() as { payload: Buffer }[];
  for (const event of events.map(row =>
    decodeReplicaEvent(row.payload, right.profile, right.limits)
  )) {
    expect(event.mutations.some(mutation => mutation.row.table.startsWith("local_recovery_"))).toBe(
      false
    );
  }
  const migrated = (await upgraded.context().records.get(collection, record.id))!;
  await upgraded
    .context()
    .records.update(
      collection,
      record.id,
      { renamed: "remote-upgraded" },
      { expectedRevision: migrated.revision }
    );
  await exchange(right, left, true);
  const received = (await sourcePlugin.context().records.get(collection, record.id))!;
  expect(received.data).toEqual({ renamed: "remote-upgraded" });
  await expect(
    sourcePlugin
      .context()
      .records.update(
        collection,
        record.id,
        { opaqueOld: "downgrade" },
        { expectedRevision: received.revision }
      )
  ).rejects.toThrow("插件存储声明已变化");
  await sourcePlugin.host.disable(scope.pluginId);
  const current = openPlugin(a, { version: 2, resources });
  await current.host.enable(scope.pluginId);
  await current
    .context()
    .records.update(
      collection,
      record.id,
      { renamed: "source-upgraded" },
      { expectedRevision: received.revision }
    );
  await exchange(left, right, true);
  expect((await upgraded.context().records.get(collection, record.id))?.data).toEqual({
    renamed: "source-upgraded",
  });
  for (const store of [left, right]) assertHealthy(store);
  await left.driver.db.backup(join(directory, "left.db"));
  await right.driver.db.backup(join(directory, "right.db"));
  writeFileSync(
    join(directory, "inputs.json"),
    JSON.stringify({
      plugin: scope.pluginId,
      collection,
      recordId: record.id,
      inputs: [
        record.data,
        changed.data,
        { renamed: "preserved while disabled", recording: link },
        { renamed: "remote-upgraded" },
        { renamed: "source-upgraded" },
      ],
    })
  );
  console.info("[plugin-storage-version]", directory);
});

it("声明资料在同号碰撞、离线整值竞争和重复投递后保留正文、类型化关系与未变事实", async () => {
  const kinds = new Map<string, PluginStorageDefinition>([
    ["note", { references: [{ path: ["category"], kind: "record" }] }],
    [
      "reply",
      {
        references: [
          { path: ["parent"], kind: "plugin-entity" },
          { path: ["targets", "*"], kind: "entity" },
        ],
      },
    ],
  ]);
  const collections = new Map<string, PluginStorageDefinition>([
    ["categories", {}],
    [
      "trail",
      {
        references: [
          { path: ["parent"], kind: "plugin-entity" },
          { path: ["object"], kind: "entity" },
        ],
      },
    ],
  ]);
  const extra = {
    plugin_entities: pluginEntityReplicationPolicy,
    plugin_records: pluginRecordReplicationPolicy,
    plugin_links: pluginLinkReplicationPolicy,
  };
  const left = await peer("plugin-left", undefined, ":memory:", { fail: false }, false, extra);
  const right = await peer(
    "plugin-right",
    left.checkpoint(),
    ":memory:",
    { fail: false },
    false,
    extra
  );
  const leftDb = ordinary(managedReplicaDatabase(left)),
    rightDb = ordinary(managedReplicaDatabase(right));
  const scope = { databaseName: ":memory:", pluginId: "declared-values" };
  const cache = new CollaborationLocalStore(
    resolve("../../output/replica-business/plugin-storage-contract", randomUUID())
  );
  caches.push(cache);
  const paragraph = await prepareContentContract("host.paragraph", {
    type: "paragraph",
    dataVersion: 1,
    kind: "block",
    isVoid: false,
  });
  const body = {
    content: [
      {
        type: "paragraph" as const,
        tauContract: paragraph.id,
        children: [{ type: "formatted" as const, text: "保留的插件正文" }],
      },
    ],
    contracts: { [paragraph.id]: paragraph.contract },
  };
  const create = async (
    store: typeof left,
    db: typeof leftDb,
    kind: string,
    key: string,
    meta: Record<string, unknown>
  ) => {
    const id = PluginEntityTable.reserveId(db, scope);
    const entity = db.transaction(() => {
      PluginEntityTable.consumeReservation(db, scope.pluginId, id);
      return PluginEntityTable.insertResolved(
        db,
        scope.pluginId,
        { kind, key, title: key, meta, storage: readPluginStorageDeclaration(kinds.get(kind)) },
        body,
        id
      );
    })();
    await establishCreatedBody(store, entity.contentId);
    const state = db
      .prepare(
        "SELECT document_id,state_hash FROM content_documents JOIN content_document_states USING(content_id) WHERE content_id=?"
      )
      .get(entity.contentId) as { document_id: string; state_hash: string };
    captureLibraryHistory(db, cache, state.document_id, false, undefined, {
      contentId: entity.contentId,
      stateHash: state.state_hash,
    });
    expect(new HistoryResourceSets(db).prepare(state.document_id)).toBe(true);
    store.reconcile();
    return entity;
  };
  const foreign = await create(right, rightDb, "note", "right-own", {});
  const question = await create(left, leftDb, "note", "left-own", {
    category: "group-a",
    plainNumber: 17,
  });
  expect(question.id).toBe(foreign.id);
  const card = CardTable.buildCardFromContent(leftDb, question.contentId);
  CardTable.buildCardFromContent(rightDb, foreign.contentId);
  const originalDescription = PluginRefsTable.describe(leftDb, {
    ...scope,
    refs: [{ kind: "card", id: String(card.id) }],
    readable: ["card"],
  })[0];
  expect(originalDescription).toMatchObject({
    status: "ok",
    identity: expect.stringMatching(/^tau-object:/),
  });
  const answer = await create(left, leftDb, "reply", "left-answer", {
    parent: String(question.id),
    targets: [{ kind: "plugin-entity", id: String(question.id) }],
  });
  PluginLinkTable.add(leftDb, {
    ...scope,
    id: "reply-source",
    storage: { reply: readPluginStorageDeclaration(kinds.get("reply")) },
    from: answer.id,
    to: { kind: "plugin-entity", id: String(question.id) },
    role: "source",
    data: {},
    readable: true,
  });
  PluginRecordTable.insert(leftDb, {
    ...scope,
    collection: "categories",
    id: "group-a",
    data: { title: "研究" },
    storage: readPluginStorageDeclaration(collections.get("categories")),
  });
  PluginRecordTable.insert(leftDb, {
    ...scope,
    collection: "trail",
    id: "event-a",
    data: {
      parent: String(question.id),
      object: { kind: "plugin-entity", id: String(answer.id) },
      ordinary: { id: question.id },
    },
    storage: readPluginStorageDeclaration(collections.get("trail")),
  });
  PluginLinkTable.add(leftDb, {
    ...scope,
    id: "link-a",
    storage: { note: readPluginStorageDeclaration(kinds.get("note")) },
    from: question.id,
    to: { kind: "plugin-entity", id: String(answer.id) },
    role: "reply",
    data: { uninterpreted: question.id },
    readable: false,
  });
  left.reconcile();
  right.reconcile();
  await exchange(left, right, true);
  await exchange(right, left, true);
  const localQuestion = PluginEntityTable.find(rightDb, {
    ...scope,
    kind: "note",
    key: "left-own",
  })!;
  const localAnswer = PluginEntityTable.find(rightDb, {
    ...scope,
    kind: "reply",
    key: "left-answer",
  })!;
  expect(localQuestion.id).not.toBe(question.id);
  const mappedCard = rightDb
    .prepare("SELECT id FROM cards WHERE content_id=?")
    .pluck()
    .get(localQuestion.contentId);
  expect(String(mappedCard)).not.toBe(String(card.id));
  const mappedDescription = PluginRefsTable.describe(rightDb, {
    ...scope,
    refs: [{ kind: "card", id: String(mappedCard) }],
    readable: ["card"],
  })[0];
  expect(mappedDescription).toEqual(originalDescription);
  expect(localAnswer.meta).toEqual({
    parent: String(localQuestion.id),
    targets: [{ kind: "plugin-entity", id: String(localQuestion.id) }],
  });
  expect(
    PluginRecordTable.get(rightDb, { ...scope, collection: "trail", id: "event-a" })?.data
  ).toEqual({
    parent: String(localQuestion.id),
    object: { kind: "plugin-entity", id: String(localAnswer.id) },
    ordinary: { id: question.id },
  });
  expect(PluginLinkTable.list(rightDb, { ...scope, from: localQuestion.id })).toEqual([
    expect.objectContaining({
      from: String(localQuestion.id),
      to: { kind: "plugin-entity", id: String(localAnswer.id) },
      data: { uninterpreted: question.id },
    }),
  ]);
  const clock = vi
    .spyOn(Date, "now")
    .mockReturnValue(Math.max(answer.updatedAt, localAnswer.updatedAt) + 1);
  const ownUpdate = PluginEntityTable.update(leftDb, {
    ...scope,
    id: answer.id,
    patch: { title: "左端改标题" },
    expectedRevision: answer.revision,
    storage: { reply: readPluginStorageDeclaration(kinds.get("reply")) },
  });
  PluginEntityTable.update(rightDb, {
    ...scope,
    id: localAnswer.id,
    patch: { meta: { ...localAnswer.meta, annotation: "右端改元数据" } },
    expectedRevision: localAnswer.revision,
    storage: { reply: readPluginStorageDeclaration(kinds.get("reply")) },
  });
  clock.mockRestore();
  left.reconcile();
  right.reconcile();
  await exchange(left, right, true);
  await exchange(right, left, true);
  expect(() =>
    PluginEntityTable.update(leftDb, {
      ...scope,
      id: answer.id,
      patch: { meta: {} },
      expectedRevision: ownUpdate.revision,
      storage: { reply: readPluginStorageDeclaration(kinds.get("reply")) },
    })
  ).toThrow("PLUGIN_CONFLICT:");
  expect(() =>
    PluginEntityTable.remove(leftDb, {
      ...scope,
      id: answer.id,
      expectedRevision: ownUpdate.revision,
      storage: { reply: readPluginStorageDeclaration(kinds.get("reply")) },
    })
  ).toThrow("PLUGIN_CONFLICT:");
  for (const db of [leftDb, rightDb]) {
    const current = PluginEntityTable.find(db, { ...scope, kind: "reply", key: "left-answer" })!;
    expect(current.title).toBe("左端改标题");
    expect(current.meta.annotation).toBe("右端改元数据");
    const content = current.contentId;
    expect(
      db.prepare("SELECT ref_count FROM content_snapshots WHERE id=?").pluck().get(content)
    ).toBeGreaterThan(0);
  }
  const frames = left.frames().length;
  expect(
    PluginRefsTable.describe(leftDb, {
      ...scope,
      refs: [{ kind: "card", id: String(card.id) }],
      readable: ["card"],
    })[0]
  ).toEqual(originalDescription);
  left.reconcile();
  await exchange(right, left, true);
  left.reconcile();
  expect(left.frames()).toHaveLength(frames);
  // 两处事实独立查询；不能仅以双方共享的 codec 投影相同作为成功。
  expect(canonicalJson(left.logicalRows())).toBe(canonicalJson(right.logicalRows()));
  const deleting = PluginEntityTable.find(leftDb, { ...scope, kind: "reply", key: "left-answer" })!;
  PluginEntityTable.remove(leftDb, {
    ...scope,
    id: deleting.id,
    expectedRevision: deleting.revision,
    storage: { reply: readPluginStorageDeclaration(kinds.get("reply")) },
  });
  left.reconcile();
  await exchange(left, right, true);
  const deletion = (
    leftDb.prepare("SELECT payload FROM replica_events").all() as { payload: Buffer }[]
  )
    .map(row => decodeReplicaEvent(row.payload, left.profile, left.limits))
    .find(event =>
      event.mutations.some(
        mutation => mutation.row.table === "plugin_entities" && mutation.kind === "delete"
      )
    )!;
  expect(
    PluginEntityTable.find(rightDb, { ...scope, kind: "reply", key: "left-answer" })
  ).toBeNull();
  const operation = rightDb
    .prepare(
      "SELECT id,payload FROM plugin_operations WHERE plugin_id=? AND entity='plugin-entity' ORDER BY id DESC LIMIT 1"
    )
    .get(scope.pluginId) as { id: number; payload: string };
  expect(JSON.parse(operation.payload).row).toMatchObject({
    id: localAnswer.id,
    content_id: localAnswer.contentId,
  });
  const restored = PluginDataTable.getListenEvents()["plugin-data:restore"](rightDb, {
    databaseName: ":memory:",
    id: operation.id,
  });
  expect(restored).toEqual({ entity: "plugin-entity", id: localAnswer.id });
  const restoration = (
    rightDb.prepare("SELECT payload FROM replica_events").all() as { payload: Buffer }[]
  )
    .map(row => decodeReplicaEvent(row.payload, right.profile, right.limits))
    .find(event => event.dependencies.includes(deletion.id));
  expect(
    restoration?.mutations.filter(mutation => mutation.row.table === "plugin_entities")
  ).toEqual([
    expect.objectContaining({ kind: "create", row: expect.objectContaining({ birth: "keyed" }) }),
  ]);
  right.reconcile();
  await exchange(right, left, true);
  for (const db of [leftDb, rightDb]) {
    const answer = PluginEntityTable.find(db, { ...scope, kind: "reply", key: "left-answer" })!;
    const question = PluginEntityTable.find(db, { ...scope, kind: "note", key: "left-own" })!;
    expect(answer).toMatchObject({
      title: "左端改标题",
      meta: { annotation: "右端改元数据", parent: String(question.id) },
    });
    expect(PluginLinkTable.list(db, { ...scope, from: answer.id })).toEqual([
      expect.objectContaining({
        from: String(answer.id),
        to: { kind: "plugin-entity", id: String(question.id) },
        role: "source",
      }),
    ]);
  }
  expect(canonicalJson(left.logicalRows())).toBe(canonicalJson(right.logicalRows()));
  const deletingCard = PluginDataTable.get(leftDb, { ...scope, entity: "card", id: card.id })!;
  leftDb.transaction(() =>
    PluginDataTable.remove(leftDb, {
      ...scope,
      entity: "card",
      id: card.id,
      expectedRevision: deletingCard.revision,
    })
  )();
  left.reconcile();
  await exchange(left, right, true);
  const cardOperation = rightDb
    .prepare(
      "SELECT id FROM plugin_operations WHERE plugin_id=? AND entity='card' ORDER BY id DESC LIMIT 1"
    )
    .get(scope.pluginId) as { id: number };
  const beforeRestore = rightDb.prepare("SELECT id,content_id FROM cards ORDER BY id").all(),
    beforeRestoreFrames = right.frames().length;
  rightDb.exec(
    "CREATE TEMP TRIGGER fail_restore_commit BEFORE INSERT ON replica_events BEGIN SELECT RAISE(ABORT,'restore commit fault');END"
  );
  expect(() =>
    PluginDataTable.getListenEvents()["plugin-data:restore"](rightDb, {
      databaseName: ":memory:",
      id: cardOperation.id,
    })
  ).toThrow("restore commit fault");
  expect(rightDb.prepare("SELECT id,content_id FROM cards ORDER BY id").all()).toEqual(
    beforeRestore
  );
  expect(
    rightDb
      .prepare("SELECT restored_time FROM plugin_operations WHERE id=?")
      .pluck()
      .get(cardOperation.id)
  ).toBeNull();
  expect(right.frames()).toHaveLength(beforeRestoreFrames);
  rightDb.exec("DROP TRIGGER fail_restore_commit");
  const restoredCard = PluginDataTable.getListenEvents()["plugin-data:restore"](rightDb, {
    databaseName: ":memory:",
    id: cardOperation.id,
  });
  expect(restoredCard.entity).toBe("card");
  if (!("id" in restoredCard)) throw new Error("卡片恢复缺少结果地址");
  expect(restoredCard.id).not.toBe(Number(mappedCard));
  const restores = (
    rightDb.prepare("SELECT payload FROM replica_events").all() as { payload: Buffer }[]
  )
    .flatMap(row => decodeReplicaEvent(row.payload, right.profile, right.limits).mutations)
    .filter(mutation => mutation.row.table === "cards" && mutation.kind === "restore");
  expect(restores).toEqual([
    expect.objectContaining({
      previous: expect.objectContaining({ table: "cards" }),
      deletedBy: expect.any(String),
    }),
  ]);
  right.reconcile();
  await exchange(right, left, true);
  for (const db of [leftDb, rightDb]) {
    const question = PluginEntityTable.find(db, { ...scope, kind: "note", key: "left-own" })!;
    expect(
      db.prepare("SELECT count(*) FROM cards WHERE content_id=?").pluck().get(question.contentId)
    ).toBe(1);
  }
  expect(canonicalJson(left.logicalRows())).toBe(canonicalJson(right.logicalRows()));
  const settled = [left.frames().length, right.frames().length];
  await exchange(left, right, true);
  await exchange(right, left, true);
  left.reconcile();
  right.reconcile();
  expect([left.frames().length, right.frames().length]).toEqual(settled);
  for (const store of [left, right]) assertHealthy(store);
});

it.runIf(process.env.TAU_PLUGIN_NATIVE_RESTORE === "1")(
  "真实原生端恢复外来重复任务，缓存、捕获和共同增量回传一致且来源日志不变",
  async () => {
    const directory = resolve("../../output/replica-business/plugin-native-restore", randomUUID());
    mkdirSync(directory, { recursive: true });
    const sourceFile = join(directory, "source.db"),
      file = join(directory, "main.db");
    const initial = new Database(sourceFile);
    ensureMainSchema(initial);
    ContentIdentityTable.establishBaseline(initial);
    const source = {
      source: initial
        .prepare("SELECT source_id FROM library_identity WHERE id=1")
        .pluck()
        .get() as string,
      epoch: "plugin-native-restore",
    };
    initial.close();
    const extra = {
      plugin_entities: pluginEntityReplicationPolicy,
      plugin_records: pluginRecordReplicationPolicy,
      plugin_links: pluginLinkReplicationPolicy,
    };
    const left = await peer(
      "desktop",
      undefined,
      sourceFile,
      { fail: false },
      false,
      extra,
      source
    );
    let right = await peer(
      "native",
      left.checkpoint(),
      file,
      { fail: false },
      false,
      extra,
      source
    );
    const a = ordinary(managedReplicaDatabase(left)),
      b = ordinary(managedReplicaDatabase(right)),
      plugin = "capture-business";
    const group = writePluginDirectory(a, plugin, {
      entity: "todo-list",
      action: "create",
      requestId: "source-list",
      input: { title: "source-list" },
    });
    const own = writePluginDirectory(b, plugin, {
      entity: "todo-list",
      action: "create",
      requestId: "own-list",
      input: { title: "own-list" },
    });
    const engine = new TaskAssistantEngine(a),
      receiver = new TaskAssistantEngine(b);
    const create = (service: TaskAssistantEngine, title: string, id: number, recurring = false) => {
      const receipt = service.execute(
        "create_todo",
        {
          requestId: title,
          title,
          groupId: id,
          ...(recurring
            ? { recurrence: { type: "daily" as const, interval: 1, startDate: "2026-12-04" } }
            : {}),
        },
        "batch",
        `plugin:${plugin}`
      );
      expect(receipt.status).toBe("succeeded");
      return receipt.result as AssistantTask;
    };
    create(receiver, "native-own", Number(own.id));
    const task = create(engine, "foreign-series", Number(group.id), true);
    if (task.taskRef.kind !== "todo" || !task.recurrence?.[0])
      throw new Error("fixture task missing");
    expect(
      engine.execute(
        "update_todo_occurrence",
        {
          requestId: "skip",
          taskRef: task.taskRef,
          revision: readTask(a, task.taskRef).revision,
          occurrence: { seriesId: task.recurrence[0].seriesId, occurrenceDate: "2026-12-06" },
          action: "skip",
        },
        "batch",
        `plugin:${plugin}`
      )
    ).toMatchObject({ status: "succeeded" });
    await exchange(left, right, true);
    await exchange(right, left, true);
    const removed = engine.execute(
      "delete_todo",
      { requestId: "delete", taskRef: task.taskRef, revision: readTask(a, task.taskRef).revision },
      "batch",
      `plugin:${plugin}`
    );
    expect(removed.status).toBe("succeeded");
    PluginDataTable.recordOperation(a, {
      databaseName: "source",
      pluginId: plugin,
      entity: "todo",
      entityId: `todo:${task.taskRef.todoId}:${task.taskRef.createdAt}`,
      title: task.title,
      operationId: removed.operationId!,
    });
    await exchange(left, right, true);
    const raw = b
      .prepare(
        "SELECT before_json,after_json,request_json,execution_origin FROM task_assistant_operation WHERE id=?"
      )
      .get(removed.operationId);
    const id = b
      .prepare("SELECT id FROM plugin_operations WHERE plugin_id=? AND action='delete'")
      .pluck()
      .get(plugin) as number;
    const currentPolicies = policies(b, extra),
      profile = right.profile;
    const configuration = {
      sourceId: source.source,
      generation: "generation",
      epoch: source.epoch,
      actor: "native",
      profileHash: profile.hash,
      tables: mainReplicaCaptureTables(currentPolicies),
    };
    // Only a synthetic fixture receives capture registration directly; existing queues are preserved.
    expect(b.prepare("SELECT count(*) FROM replica_capture_batches").pluck().get()).toBe(0);
    b.prepare(
      "INSERT OR REPLACE INTO schema_meta(key,value,updated_at)VALUES('local_generation','generation',0)"
    ).run();
    b.prepare(
      "INSERT INTO replica_capture_state(id,configuration,schema_cookie)VALUES('main',?,?)"
    ).run(JSON.stringify(configuration), b.pragma("schema_version", { simple: true }));
    right.close();
    const port = nativeResourcePort(directory, join(directory, "native.log"), {
      test: "database::capture::tests::native_capture_ports",
      environment: { TAU_NATIVE_CAPTURE_DB: file },
      marker: "TAU_NATIVE_CAPTURE_REPLY:",
    });
    const scope = { database: "library", configuration };
    let planner: CapturedSourcePlanner | undefined;
    try {
      await port.request({ action: "registration", scope, profile });
      await port.request({ action: "business", kind: "restore", id });
      const native = new Database(file, { readonly: true });
      expect((await recoverMainReplicaProfile(native, profile.hash)).tables).toEqual(
        profile.tables
      );
      expect(
        native.prepare("SELECT title FROM todo_item WHERE title='native-own'").pluck().get()
      ).toBe("native-own");
      const restored = native
        .prepare("SELECT id FROM todo_item WHERE title='foreign-series'")
        .pluck()
        .get() as number;
      expect(restored).toBeGreaterThan(2);
      expect(
        native
          .prepare(
            "SELECT before_json,after_json,request_json,execution_origin FROM task_assistant_operation WHERE id=?"
          )
          .get(removed.operationId)
      ).toEqual(raw);
      expect(
        native
          .prepare(
            "SELECT c.skipped FROM todo_recurrence_completion c JOIN todo_recurrence r ON r.id=c.recurrence_id WHERE r.todo_item_id=?"
          )
          .pluck()
          .get(restored)
      ).toBe(1);
      expect(
        native
          .prepare(
            "SELECT count(*) FROM todo_occurrence_override o JOIN todo_recurrence_history h ON h.todo_item_id=o.todo_item_id AND h.todo_created_at=o.todo_created_at AND h.series_id=o.series_id WHERE o.todo_item_id=?"
          )
          .pluck()
          .get(restored)
      ).toBe(1);
      native.close();
      const access: CapturedSourceAccess = {
        observe: () => port.request({ action: "observe", scope }),
        tail: input => nativeCaptureTail(port, configuration, input),
        async snapshot() {
          const value = await port.request<{ stamp: string; image: string }>({
            action: "snapshot",
          });
          return { stamp: value.stamp, image: Buffer.from(value.image, "base64") };
        },
        async inverse(receipt) {
          return Buffer.from(
            await port.request<string>({ action: "inverse", scope, receipt }),
            "base64"
          );
        },
        commit: input =>
          port.request({
            action: "convert",
            scope,
            ...input,
            bytes: Buffer.from(input.bytes).toString("base64"),
          }),
        check() {},
      };
      planner = new CapturedSourcePlanner(access, {
        configuration,
        policies: currentPolicies,
        codecs: desktopReplicaCodecs,
        createDriver: image => new ReplicaDriver({}, Buffer.from(image)),
        storeOptions: mainReplicaStoreOptions(currentPolicies, {
          content: contentReplicaProjection,
        }),
      });
      let converted = 0;
      for (let round = 0; round < 10; round++) {
        const result = await planner.convert();
        if (result.status === "idle") break;
        expect(result.status).toBe("committed");
        if (result.status === "committed") converted += result.converted;
      }
      expect(converted).toBeGreaterThan(0);
      await planner.close();
      planner = undefined;
      right = await peer("native", undefined, file, { fail: false }, false, extra, source);
      await exchange(right, left, true);
      expect(
        a.prepare("SELECT title FROM todo_item WHERE title='foreign-series'").pluck().get()
      ).toBe("foreign-series");
      expect(
        a
          .prepare(
            "SELECT count(*) FROM todo_occurrence_override o JOIN todo_item t ON t.id=o.todo_item_id AND t.create_time=o.todo_created_at WHERE t.title='foreign-series'"
          )
          .pluck()
          .get()
      ).toBe(1);
      const restore = (
        ordinary(right.driver.db).prepare("SELECT payload FROM replica_events").all() as {
          payload: Buffer;
        }[]
      )
        .flatMap(row => decodeReplicaEvent(row.payload, right.profile, right.limits).mutations)
        .find(mutation => mutation.row.table === "todo_item" && mutation.kind === "restore");
      expect(restore).toMatchObject({ kind: "restore", deletedBy: expect.any(String) });
      const counts = [left.frames().length, right.frames().length];
      await exchange(left, right, true);
      await exchange(right, left, true);
      expect([left.frames().length, right.frames().length]).toEqual(counts);
      for (const store of [left, right]) assertHealthy(store);
    } finally {
      await planner?.close();
      await port.close();
    }
  },
  120000
);

it("只读旧拥有者的正文、历史专属附件留本机，已有全局正文共享资源与正文提升可重试并保留原队列", async () => {
  const extra = {
    plugin_entities: pluginEntityReplicationPolicy,
    plugin_records: pluginRecordReplicationPolicy,
    plugin_links: pluginLinkReplicationPolicy,
  };
  const root = resolve("../../output/replica-business/plugin-storage-contract", randomUUID());
  mkdirSync(root, { recursive: true });
  const cache = new CollaborationLocalStore(join(root, "history"));
  caches.push(cache);
  const paragraph = await prepareContentContract("host.paragraph", {
    type: "paragraph",
    dataVersion: 1,
    kind: "block",
    isVoid: false,
  });
  const image = await prepareContentContract("tau.image", {
    type: "image",
    dataVersion: 1,
    kind: "block",
    isVoid: true,
    resources: [{ path: "url", kind: "image" }],
  });
  const relay = await startLocalReplicaRelay({ database: join(root, "relay.db") });
  closeResources.push(() => relay.close());
  const baseProvider = new LoopbackReplicaProvider(relay.url, relay.token);
  const requests: { method: string; name: string }[] = [];
  const provider: ReplicaObjectProvider = {
    get: async name => {
      requests.push({ method: "GET", name });
      return baseProvider.get(name);
    },
    putImmutable: async (name, bytes) => {
      requests.push({ method: "PUT", name });
      return baseProvider.putImmutable(name, bytes);
    },
    list: baseProvider.list.bind(baseProvider),
  };
  const assets = new Map<string, { reference: string; bytes: Buffer; file: string }>();
  const paragraphNode = {
    type: "paragraph" as const,
    tauContract: paragraph.id,
    children: [{ type: "formatted" as const, text: "独占原始正文\ufeff" }],
  };
  const body: {
    content: (
      | typeof paragraphNode
      | {
          type: "image";
          tauContract: string;
          url: string;
          children: { type: "formatted"; text: string }[];
        }
    )[];
    contracts: Record<string, typeof paragraph.contract>;
  } = {
    content: [paragraphNode],
    contracts: { [paragraph.id]: paragraph.contract, [image.id]: image.contract },
  };
  const control = { fail: false };
  let contentId = 0,
    documentId = "",
    sharedBody = 0,
    sharedDocumentId = "";
  let left = await peer(
    "local-owned-left",
    undefined,
    join(root, "left.db"),
    control,
    false,
    extra,
    namespace,
    async db => {
      const connection = ordinary(db);
      const input = new ReplicaResourceFiles(
        { driver: { db }, write: run => db.transaction(() => run(db))() },
        join(root, "source-files")
      );
      for (const name of ["past", "current", "shared"]) {
        const bytes = Buffer.from([0, 128, 255, name.charCodeAt(0)]),
          file = join(root, `${name}.bin`);
        writeFileSync(file, bytes);
        assets.set(name, { reference: await input.importFile(file), bytes, file });
      }
      body.content.push(
        ...["past", "shared"].map(name => ({
          type: "image" as const,
          tauContract: image.id,
          url: assets.get(name)!.reference,
          children: [{ type: "formatted" as const, text: "" }],
        }))
      );
      const scope = { databaseName: "left", pluginId: "old-owner" };
      const id = PluginEntityTable.reserveId(connection, scope);
      const entity = connection.transaction(() => {
        PluginEntityTable.consumeReservation(connection, scope.pluginId, id);
        return PluginEntityTable.insertResolved(
          connection,
          scope.pluginId,
          {
            kind: "note",
            key: "private",
            title: "仅本机",
            meta: {},
          },
          body,
          id
        );
      })();
      contentId = entity.contentId;
      await establishBodyCheckpoint(connection, contentId, { allowLocalResources: true });
      const stored = ContentTable.getContentById(connection, contentId)!;
      const node = stored.content[0];
      if (!node || !("type" in node) || node.type !== "paragraph")
        throw new Error("初始正文缺少可编辑段落");
      await ContentTable.writeContent(connection, contentId, {
        contracts: stored.contracts,
        expectedRevision: stored.revision,
        content: [
          { ...node, children: [{ type: "formatted", text: "本机真实编辑后的正文" }] },
          ...stored.content
            .slice(1)
            .map(value =>
              "type" in value &&
              value.type === "image" &&
              value.url === assets.get("past")!.reference
                ? { ...value, url: assets.get("current")!.reference }
                : value
            ),
        ],
      });
      const state = connection
        .prepare(
          "SELECT document_id,state_hash FROM content_documents JOIN content_document_states USING(content_id) WHERE content_id=?"
        )
        .get(contentId) as { document_id: string; state_hash: string };
      documentId = state.document_id;
      captureLibraryHistory(connection, cache, documentId, false, undefined, {
        contentId,
        stateHash: state.state_hash,
      });
      expect(new HistoryResourceSets(connection).prepare(documentId)).toBe(true);
      const sharedNode = {
        type: "image" as const,
        tauContract: image.id,
        url: assets.get("shared")!.reference,
        children: [{ type: "formatted" as const, text: "" }],
      };
      const shared = ContentTable.createPendingContent(connection, {
        content: [sharedNode],
        contracts: body.contracts,
      });
      CardTable.buildCardFromContent(connection, shared);
      await establishBodyCheckpoint(connection, shared, { allowLocalResources: true });
      const sharedState = connection
        .prepare(
          "SELECT document_id,state_hash FROM content_documents JOIN content_document_states USING(content_id) WHERE content_id=?"
        )
        .get(shared) as { document_id: string; state_hash: string };
      sharedBody = shared;
      sharedDocumentId = sharedState.document_id;
      captureLibraryHistory(connection, cache, sharedDocumentId, false, undefined, {
        contentId: shared,
        stateHash: sharedState.state_hash,
      });
      expect(new HistoryResourceSets(connection).prepare(sharedDocumentId)).toBe(true);
      confirmPluginStorageReadOnly(connection, [scope.pluginId]);
      const driver = new ReplicaDriver({}, db);
      try {
        await mainReplicaBootstrapPreparation(pluginStorageSource(db), policies(db, extra))!.run(
          db,
          () => {},
          driver
        );
      } finally {
        driver.stop();
      }
    }
  );
  const right = await peer(
    "local-owned-right",
    left.checkpoint(),
    join(root, "right.db"),
    { fail: false },
    false,
    extra
  );
  const a = ordinary(managedReplicaDatabase(left)),
    b = ordinary(managedReplicaDatabase(right));
  const sourceFiles = new ReplicaResourceFiles(left, join(root, "source-files"), provider);
  const targetFiles = new ReplicaResourceFiles(right, join(root, "target-files"), provider);
  const libraryName = `typed-owned-${randomUUID()}`;
  databaseModule.databases.set(libraryName, a);
  const context = vi.spyOn(databaseModule, "replicaResourceContext").mockImplementation(name => {
    if (name !== libraryName) throw new Error("夹具不能访问其他资料库");
    return { directory: root, home: root, locationId: libraryName, historicalDirectories: [] };
  });
  closeResources.push(async () => {
    context.mockRestore();
    if (databaseModule.databases.get(libraryName) === a)
      databaseModule.databases.delete(libraryName);
  });
  const asset = (name: string) => assets.get(name)!;
  const id = (name: string) => asset(name).reference.slice("tau-resource:".length);
  const visibleResources = (store: typeof left) =>
    store
      .logicalRows()
      .filter(row => row.ref.table === "resource_blobs")
      .map(row => row.fields.id?.value)
      .map(value =>
        value?.kind === "values" && value.values[0]?.kind === "text" ? value.values[0].value : ""
      );
  expect(visibleResources(left)).toEqual([id("shared")]);
  expect(visibleResources(right)).toEqual([id("shared")]);
  expect(
    String(a.prepare("SELECT content FROM contents WHERE id=?").pluck().get(contentId))
  ).not.toContain(asset("past").reference);
  expect(
    String(
      a
        .prepare(
          "SELECT group_concat(data) FROM content_history_resources JOIN content_history_versions ON version_id=content_history_versions.id WHERE document_id=?"
        )
        .pluck()
        .get(documentId)
    )
  ).toContain(id("past"));
  expect((await sourceFiles.sync(() => undefined, 8)).pending).toBe(0);
  expect((await targetFiles.sync(() => undefined, 8)).pending).toBe(0);
  for (const name of ["past", "current"]) {
    expect(await sourceFiles.transfer(asset(name).reference)).toBe(false);
    expect(
      requests.some(request =>
        request.name.includes(createHash("sha256").update(asset(name).bytes).digest("hex"))
      )
    ).toBe(false);
  }
  await left.driver.db.backup(join(root, "private-left.db"));
  await right.driver.db.backup(join(root, "private-right.db"));
  writeFileSync(join(root, "private-requests.json"), JSON.stringify(requests, null, 2));
  const originalState = a
    .prepare("SELECT hex(state) FROM content_document_states WHERE content_id=?")
    .pluck()
    .get(contentId);
  const originalHistory = a
    .prepare(
      "SELECT id,document_id,version_key,metadata,hex(state) AS state,payload_codec FROM content_history_versions WHERE document_id=? ORDER BY id"
    )
    .all(documentId);
  expect(originalHistory.length).toBeGreaterThan(0);
  expect(JSON.stringify(left.logicalRows())).not.toContain(documentId);
  expect(
    b.prepare("SELECT 1 FROM content_documents WHERE document_id=?").get(documentId)
  ).toBeUndefined();
  expect(
    b.prepare("SELECT 1 FROM plugin_entities WHERE plugin_id='old-owner'").get()
  ).toBeUndefined();
  const queue = (db: Database.Database) =>
    db
      .prepare(
        "SELECT o.event_id,e.payload FROM replica_outbox o JOIN replica_events e ON e.id=o.event_id ORDER BY o.event_id"
      )
      .all();
  const sharedValue = ContentTable.getContentById(a, sharedBody)!;
  await ContentTable.writeContent(a, sharedBody, {
    expectedRevision: sharedValue.revision,
    contracts: sharedValue.contracts,
    content: sharedValue.content.map(value =>
      "type" in value && value.type === "image"
        ? { ...value, url: asset("current").reference }
        : value
    ),
  });
  const sharedState = a
    .prepare("SELECT state_hash FROM content_document_states WHERE content_id=?")
    .pluck()
    .get(sharedBody) as string;
  captureLibraryHistory(a, cache, sharedDocumentId, false, undefined, {
    contentId: sharedBody,
    stateHash: sharedState,
  });
  expect(new HistoryResourceSets(a).prepare(sharedDocumentId)).toBe(true);
  await exchange(left, right, true);
  expect(visibleResources(right).sort()).toEqual([id("current"), id("shared")].sort());
  expect(JSON.stringify(right.logicalRows())).not.toContain(documentId);
  expect(await sourceFiles.transfer(asset("current").reference)).toBe(true);
  for (let page = 0; page < assets.size; page++) await targetFiles.sync(() => undefined, 8);
  expect(readFileSync((await targetFiles.resolve(asset("current").reference))!)).toEqual(
    asset("current").bytes
  );
  expect(
    requests.some(request =>
      request.name.includes(createHash("sha256").update(asset("past").bytes).digest("hex"))
    )
  ).toBe(false);
  const before = queue(a);
  expect(before.length).toBeGreaterThan(0);
  await left.driver.db.backup(join(root, "before-rollback.db"));
  const events = () =>
    (
      a.prepare("SELECT payload FROM replica_events ORDER BY id").all() as { payload: Buffer }[]
    ).map(row => decodeReplicaEvent(row.payload, left.profile, left.limits));
  const oldEvents = new Set(events().map(event => event.id));
  control.fail = true;
  expect(() => CardTable.buildCardFromContent(a, contentId)).toThrow("projection interrupted");
  control.fail = false;
  expect(queue(a)).toEqual(before);
  expect(JSON.stringify(left.logicalRows())).not.toContain(documentId);
  CardTable.buildCardFromContent(a, contentId);
  const newResources = events()
    .filter(event => !oldEvents.has(event.id))
    .flatMap(event =>
      event.mutations
        .filter(mutation => mutation.row.table === "resource_blobs")
        .map(mutation => mutation.row.key)
    );
  expect(newResources).toHaveLength(1);
  expect(newResources[0]).toContain(id("past"));
  await exchange(left, right, true);
  expect(visibleResources(right).sort()).toEqual([...assets.keys()].map(id).sort());
  expect(await sourceFiles.transfer(asset("past").reference)).toBe(true);
  for (let page = 0; page < assets.size; page++) await targetFiles.sync(() => undefined, 8);
  for (const value of assets.values()) {
    expect(readFileSync(value.file)).toEqual(value.bytes);
    expect(readFileSync((await targetFiles.resolve(value.reference))!)).toEqual(value.bytes);
  }
  expect(
    b
      .prepare(
        "SELECT hex(state) FROM content_document_states JOIN content_documents USING(content_id) WHERE document_id=?"
      )
      .pluck()
      .get(documentId)
  ).toBe(originalState);
  expect(
    b
      .prepare(
        "SELECT id,document_id,version_key,metadata,hex(state) AS state,payload_codec FROM content_history_versions WHERE document_id=? ORDER BY id"
      )
      .all(documentId)
  ).toEqual(originalHistory);
  expect(
    b.prepare("SELECT 1 FROM plugin_entities WHERE plugin_id='old-owner'").get()
  ).toBeUndefined();
  left.write(db => db.prepare("DELETE FROM cards WHERE content_id=?").run(contentId));
  expect(
    a
      .prepare("SELECT hex(state) FROM content_document_states WHERE content_id=?")
      .pluck()
      .get(contentId)
  ).toBe(originalState);
  const pending = queue(a);
  expect(pending.length).toBeGreaterThan(0);
  left.close();
  left = await peer("local-owned-left", undefined, join(root, "left.db"), control, false, extra);
  const reopened = ordinary(managedReplicaDatabase(left));
  expect(queue(reopened)).toEqual(pending);
  expect(
    reopened
      .prepare("SELECT storage_contract FROM plugin_entities WHERE plugin_id='old-owner'")
      .pluck()
      .get()
  ).toBeNull();
  expect(JSON.stringify(left.logicalRows())).toContain(documentId);
  for (const store of [left, right]) assertHealthy(store);
  writeFileSync(
    join(root, "acceptance.json"),
    JSON.stringify(
      {
        passed: true,
        directory: root,
        documentId,
        contentId,
        sharedDocumentId,
        assets: [...assets].map(([name, value]) => ({
          name,
          reference: value.reference,
          bytesHex: value.bytes.toString("hex"),
          originalFile: value.file,
          receivedFile: join(
            root,
            "target-files",
            "blobs",
            `${value.reference.slice("tau-resource:".length)}.bin`
          ),
        })),
        originalQueueBeforeRollback: before.map(row => (row as { event_id: string }).event_id),
        reopenedQueue: pending.map(row => (row as { event_id: string }).event_id),
        fullTwelveRoundAcceptance: false,
      },
      null,
      2
    )
  );
  console.info("TAU_LOCAL_OWNED_RESOURCES", JSON.stringify({ directory: root }));
});

it("旧本机正文与表格详情互相引用时，内嵌表格和独立白板留本机，共享后按原身份完整接管", async () => {
  const root = resolve("../../output/replica-business/plugin-storage-contract", randomUUID());
  mkdirSync(root, { recursive: true });
  const cache = new CollaborationLocalStore(join(root, "history"));
  caches.push(cache);
  const extra = {
    plugin_entities: pluginEntityReplicationPolicy,
    plugin_records: pluginRecordReplicationPolicy,
    plugin_links: pluginLinkReplicationPolicy,
  };
  let contentId = 0,
    originalViewId = 0,
    documentId = "",
    tableId = 0,
    pageId = 0,
    boardDocumentId = "";
  const left = await peer(
    "embedded-left",
    undefined,
    join(root, "left.db"),
    { fail: false },
    false,
    extra,
    namespace,
    async db => {
      const connection = ordinary(db),
        pluginId = "local-embedded-owner";
      const paragraph = await prepareContentContract("host.paragraph", {
        type: "paragraph",
        dataVersion: 1,
        kind: "block",
      });
      const tableContract = await prepareContentContract("host.database", {
        type: "database",
        dataVersion: 1,
        kind: "block",
        isVoid: true,
      });
      const boardContract = await prepareContentContract("host.whiteboard", {
        type: "whiteboard",
        dataVersion: 1,
        kind: "block",
        isVoid: true,
      });
      const node = {
        type: "paragraph" as const,
        tauContract: paragraph.id,
        children: [{ type: "formatted" as const, text: "本机互相持有的正文" }],
      };
      const scope = { databaseName: "left", pluginId },
        id = PluginEntityTable.reserveId(connection, scope);
      const entity = connection.transaction(() => {
        PluginEntityTable.consumeReservation(connection, pluginId, id);
        return PluginEntityTable.insertResolved(
          connection,
          pluginId,
          { kind: "note", key: "private", title: "本机正文", meta: {} },
          { content: [node], contracts: { [paragraph.id]: paragraph.contract } },
          id
        );
      })();
      contentId = entity.contentId;
      await establishBodyCheckpoint(connection, contentId);
      const table = DataTableTable.create(connection, {
        columns: [{ id: "name", title: "文本", type: "text" }],
        rows: [{ id: "one", name: "私有表格行", detailContentId: contentId }],
      });
      tableId = table.id;
      const firstView = DataTableViewTable.listByTableId(connection, tableId)[0]!;
      originalViewId = firstView.id;
      const secondView = DataTableViewTable.create(connection, {
        tableId,
        name: firstView.name,
        type: firstView.type,
        config: firstView.config,
        order: firstView.order,
      });
      connection
        .prepare(
          "UPDATE data_table_views SET create_time=(SELECT create_time FROM data_table_views WHERE id=?),update_time=(SELECT update_time FROM data_table_views WHERE id=?) WHERE id=?"
        )
        .run(firstView.id, firstView.id, secondView.id);
      const page = WhiteboardTable.createPending(connection, {
        ...emptyWhiteboardPage("私有画板"),
        imgUrl: "",
      });
      pageId = page.content.id;
      boardDocumentId = connection
        .prepare("SELECT document_id FROM whiteboard_document_pages WHERE content_id=?")
        .pluck()
        .get(pageId) as string;
      const tableNode = {
        collabId: randomUUID(),
        type: "database" as const,
        id: String(tableId),
        height: 300,
        tauContract: tableContract.id,
        entityRef: ContentIdentityTable.reference(connection, "data-table", tableId),
        children: [{ type: "formatted" as const, text: "" }],
      };
      const boardNode = {
        collabId: randomUUID(),
        type: "whiteboard" as const,
        id: String(pageId),
        height: 300,
        tauContract: boardContract.id,
        entityRef: page.reference,
        children: [{ type: "formatted" as const, text: "" }],
      };
      const stored = ContentTable.getContentById(connection, contentId)!;
      await ContentTable.writeContent(connection, contentId, {
        expectedRevision: stored.revision,
        content: [...stored.content, tableNode, boardNode],
        contracts: {
          [paragraph.id]: paragraph.contract,
          [tableContract.id]: tableContract.contract,
          [boardContract.id]: boardContract.contract,
        },
      });
      const state = connection
        .prepare(
          "SELECT document_id,state_hash FROM content_documents JOIN content_document_states USING(content_id) WHERE content_id=?"
        )
        .get(contentId) as { document_id: string; state_hash: string };
      documentId = state.document_id;
      captureLibraryHistory(connection, cache, documentId, false, undefined, {
        contentId,
        stateHash: state.state_hash,
      });
      expect(new HistoryResourceSets(connection).prepare(documentId)).toBe(true);
      connection.exec("UPDATE plugin_entities SET meta=CAST(X'FFFE' AS TEXT)");
      confirmPluginStorageReadOnly(connection, [pluginId]);
      const driver = new ReplicaDriver({}, db);
      try {
        await mainReplicaBootstrapPreparation(pluginStorageSource(db), policies(db, extra))!.run(
          db,
          () => {},
          driver,
          desktopReplicaCodecs
        );
      } finally {
        driver.stop();
      }
    }
  );
  const right = await peer(
    "embedded-right",
    left.checkpoint(),
    join(root, "right.db"),
    { fail: false },
    false,
    extra
  );
  const a = ordinary(managedReplicaDatabase(left)),
    b = ordinary(managedReplicaDatabase(right));
  left.write(db => rememberMainReplicaProfile(db, left.profile));
  expect(a.prepare("SELECT ref_count FROM contents WHERE id=?").pluck().get(contentId)).toBe(2);
  expect(
    left
      .logicalRows()
      .some(row =>
        ["data_tables", "white_board_contents", "whiteboard_documents"].includes(row.ref.table)
      )
  ).toBe(false);
  for (const name of ["data_tables", "white_board_contents", "whiteboard_documents"])
    expect(b.prepare(`SELECT count(*) FROM ${name}`).pluck().get()).toBe(0);
  const original = {
    table: a.prepare("SELECT columns,rows,create_time FROM data_tables WHERE id=?").get(tableId),
    page: a
      .prepare("SELECT name,data,create_time FROM white_board_contents WHERE id=?")
      .get(pageId),
    board: a
      .prepare("SELECT hex(state) FROM whiteboard_documents WHERE document_id=?")
      .pluck()
      .get(boardDocumentId),
  };
  await left.driver.db.backup(join(root, "private-left.db"));
  await right.driver.db.backup(join(root, "private-right.db"));
  const runtime = await WasmReplicaRuntime.create();
  const openMobile = (file: string, configuration: typeof left.configuration) => {
    const driver = runtime.open(readFileSync(file)),
      declaration = policies(driver.db, extra);
    return ReplicaStore.open(
      driver,
      configuration,
      declaration,
      undefined,
      undefined,
      mobileReplicaCodecs,
      mainReplicaStoreOptions(declaration, { content: mobileContentReplicaProjection })
    );
  };
  const cold = await openMobile(join(root, "private-left.db"), left.configuration);
  try {
    cold.reconcile();
    expect(canonicalJson(cold.logicalRows())).toBe(canonicalJson(left.logicalRows()));
    writeFileSync(join(root, "private-mobile.db"), cold.driver.db.serialize());
  } finally {
    cold.close();
  }
  const mobile = await openMobile(join(root, "private-right.db"), right.configuration);
  const restoredMobile = await openMobile(join(root, "private-left.db"), left.configuration);
  closeResources.push(async () => {
    mobile.close();
    restoredMobile.close();
  });
  mobile.reconcile();
  CalendarTable.createCalendar(a, {
    title: "保留旧队列",
    color: "blue",
    descriptionContentId: 0,
    archived: false,
    pinned: false,
    visible: true,
    orderIndex: 0,
  });
  const before = a
    .prepare(
      "SELECT o.event_id,e.payload FROM replica_outbox o JOIN replica_events e ON e.id=o.event_id ORDER BY event_id"
    )
    .all();
  expect(before.length).toBeGreaterThan(0);
  CardTable.buildCardFromContent(a, contentId);
  const editedView = DataTableViewTable.getById(a, originalViewId)!;
  DataTableViewTable.update(a, {
    id: originalViewId,
    tableId,
    name: "只修改原视图",
    type: editedView.type,
    config: editedView.config,
    order: editedView.order,
  });
  await exchange(left, right, true);
  await exchange(left, mobile, true);
  await exchange(left, restoredMobile, true);
  expect(canonicalJson(mobile.logicalRows())).toBe(canonicalJson(left.logicalRows()));
  expect(canonicalJson(restoredMobile.logicalRows())).toBe(canonicalJson(left.logicalRows()));
  expect(
    ordinary(restoredMobile.driver.db)
      .prepare("SELECT content_id FROM content_documents WHERE document_id=?")
      .pluck()
      .get(documentId)
  ).toBe(contentId);
  expect(restoredMobile.driver.db.prepare("SELECT count(*) FROM contents").pluck().get()).toBe(1n);
  expect(
    restoredMobile.driver.db
      .prepare("SELECT hex(CAST(meta AS BLOB)) FROM plugin_entities")
      .pluck()
      .get()
  ).toBe("FFFE");
  expect(
    ordinary(restoredMobile.driver.db)
      .prepare("SELECT id,name,create_time FROM data_table_views WHERE table_id=? ORDER BY id")
      .all(tableId)
  ).toEqual(
    a
      .prepare("SELECT id,name,create_time FROM data_table_views WHERE table_id=? ORDER BY id")
      .all(tableId)
  );
  writeFileSync(join(root, "mobile.db"), mobile.driver.db.serialize());
  writeFileSync(join(root, "restored-mobile.db"), restoredMobile.driver.db.serialize());
  const restoredCold = await openMobile(join(root, "restored-mobile.db"), left.configuration);
  try {
    restoredCold.reconcile();
    expect(canonicalJson(restoredCold.logicalRows())).toBe(canonicalJson(left.logicalRows()));
    writeFileSync(join(root, "restored-mobile-cold.db"), restoredCold.driver.db.serialize());
  } finally {
    restoredCold.close();
  }
  const readTable = (value: unknown) => {
    const row = value as { columns: string; rows: string; create_time: number };
    return { ...row, columns: JSON.parse(row.columns), rows: JSON.parse(row.rows) };
  };
  expect(readTable(b.prepare("SELECT columns,rows,create_time FROM data_tables").get())).toEqual(
    readTable(original.table)
  );
  const page = b.prepare("SELECT name,data,create_time FROM white_board_contents").get() as {
    name: string;
    data: string;
    create_time: number;
  };
  const originalPage = original.page as typeof page;
  const { revision: localRevision, ...pageData } = JSON.parse(page.data);
  const { revision: _originalRevision, ...originalData } = JSON.parse(originalPage.data);
  expect({ ...page, data: pageData }).toEqual({ ...originalPage, data: originalData });
  expect(localRevision).toBe(
    b
      .prepare("SELECT revision FROM whiteboard_documents WHERE document_id=?")
      .pluck()
      .get(boardDocumentId)
  );
  expect(
    b
      .prepare("SELECT hex(state) FROM whiteboard_documents WHERE document_id=?")
      .pluck()
      .get(boardDocumentId)
  ).toBe(original.board);
  expect(b.prepare("SELECT count(*) FROM plugin_entities").pluck().get()).toBe(0);
  const events = a
    .prepare(
      "SELECT o.event_id,e.payload FROM replica_outbox o JOIN replica_events e ON e.id=o.event_id ORDER BY event_id"
    )
    .all();
  for (const row of before) expect(events).toContainEqual(row);
  for (const store of [left, right]) assertHealthy(store);
  writeFileSync(
    join(root, "embedded-acceptance.json"),
    JSON.stringify(
      {
        passed: true,
        directory: root,
        contentId,
        documentId,
        tableId,
        pageId,
        boardDocumentId,
        originalOutbox: before.length,
        fullTwelveRoundAcceptance: false,
      },
      null,
      2
    )
  );
  console.info("TAU_LOCAL_EMBEDDED_RESOURCES", JSON.stringify({ directory: root }));
});
