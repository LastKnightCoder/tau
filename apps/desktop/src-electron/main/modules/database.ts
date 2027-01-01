import { onContentWritten } from "./content-events";
import { onReplicaTablesChanged, replicaAccessOnly } from "./replica-derived-events";
import type { DatabaseConnection } from "@/types/database-connection";
import type { PdfInkActivity } from "@/types";
import { pdfInkActivity, retirePdfInkReaders } from "./pdf-ink-lifecycle";
import { ContentIdentityTable } from "@tau/database-replication/main/entity-identities";
import type {
  MainReplicaControlRequest,
  MainReplicaControlStatus,
} from "@tau/database-replication/main/registration";
import {
  mainReplicaMaterial,
  mainReplicaSource,
} from "@tau/database-replication/main/registration";
import type { ReplicaSyncConfiguration } from "@tau/database-replication/schedule";
import { TABLE_CONTENT_LINK_TARGETS } from "@tau/db-schema/content-identities";
import { ReplicaActivations } from "@tau/database-replication/main/activation";
import { assertDatabaseNotSyncing } from "@tau/db-schema/sync";
import { setCommandBroadcastSink, type CommandContext } from "@tau/rpc";
import Database from "better-sqlite3";
import { app, BrowserWindow, ipcMain, type IpcMainInvokeEvent } from "electron";
import log from "electron-log";
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { isTracedDatabaseCommand, parsePerfTrace } from "../../../shared/perf-diagnostics";
import { closeImportTables } from "../services/import-table-stage";
import {
  getLibraryCatalog,
  libraryExecution,
  libraryRegistry,
} from "../services/library-storage/host";
import { resourceContextForLocation } from "../services/library-storage/resource-context";
import { getPluginRegistry } from "../services/plugin-workspaces";
import { Module } from "../types/module";
import { SqliteRow, Table } from "../types/table";
import { loadSqliteVecExtension } from "../utils/sqlite-vec-loader";
import { bindContentWriteConnection } from "./content-events";
import { createContentAgentCommands } from "./content-runtime/agent/commands";
import {
  DATA_TABLE_REPLICA_CHANGED_EVENT,
  onLocalTableChanged,
  hasTableContent,
  invalidateTableContents,
} from "./data-table-events";
import {
  executeDatabaseCommand,
  executeDatabaseCommandWithReads,
  asynchronousDatabaseCommand,
  prepareDatabaseCommand,
  runDatabaseCommand,
} from "./database-command";
import { recoveryOwners } from "../services/library-storage/recovery-owner";
import { recoverLibraryDownload } from "../services/library-storage/sync-download";
import EbookTable from "./tables/ebook";
import { broadcastDatabaseChange } from "./database-notifications";
import {
  readDesktopReplicaControl,
  setDesktopReplicaControl,
} from "./database-replication/control";
import { ManualSpaceHost } from "./database-replication/manual-space-host";
import type { SpaceRequest } from "@tau/shared/space-optimization";
import { DesktopReplicaHost } from "./database-replication/host";
import { OperationCountsService } from "./operation-counts-service";
import { settleOperationDailyCounts } from "@tau/database-replication/main/operation-counts";
import { restoreDesktopReplicaRegistration } from "./database-replication/registration";
import { desktopReplicaRegistrations } from "./database-replication/registration-storage";
import {
  ReplicaResourceFiles,
  type LocalResourceRead,
} from "./database-replication/resource-files";
import { readReplicaValidation } from "./database-replication/validation";
import { prepareDurableDocuments, withDurableDocuments } from "./durable-document-lifecycle";
import mainContentIndexDBManager, {
  EnsureIndexReadyResult,
  IndexRebuildState,
  IndexRebuildTarget,
} from "./main-content-index-db";
import {
  assertCurrentMainSchema,
  ensureMainSchema,
  finishMainSchemaDataMigrations,
} from "./main-schema";
import { recordDatabaseCommand, recordIpcCall } from "./perf-monitor";
import { withPerfTrace } from "./perf-record";
import {
  STARTUP_PROGRESS_CHANNEL,
  type StartupProgressEvent,
} from "../../../shared/startup-progress";
import { broadcastScheduleChange, isScheduleWrite } from "./schedule-changes";
import { executeReadOnlySql, type SqlQueryInput } from "./sql-query";
import ArticleTable from "./tables/article";
import AudioNoteTable from "./tables/audio-note";
import AudioNoteItemTable from "./tables/audio-note-item";
import CalendarTable from "./tables/calendar";
import CalendarEventTable from "./tables/calendar-event";
import CalendarEventNoteLinkTable from "./tables/calendar-event-note-link";
import CalendarGroupTable from "./tables/calendar-group";
import CardTable from "./tables/card";
import CatalogSearchTable from "./tables/catalog-search";
import ChatGroupTable from "./tables/chat-group";
import ChatSessionTable from "./tables/chat-session";
import ComposeBoardTable from "./tables/compose-board";
import ContentTable, { CONTENT_RELEASE_GRACE_MS } from "./tables/content";
import ContentImportTable from "./tables/content-import";
import ContentLinkTable from "./tables/content-link";
import DailyNoteTable from "./tables/daily-note";
import DataTableTable from "./tables/data-table";
import DataTableQueryTable from "./tables/data-table-query";
import DataTableViewTable from "./tables/data-table-view";
import DatabaseItemTable from "./tables/database-item";
import DiaryTable from "./tables/diary";
import EntityLineageTable from "./tables/entity-lineage";
import EntitySearchTable from "./tables/entity-search";
import ExcerptTable from "./tables/excerpt";
import FlashcardTable from "./tables/flashcard";
import FtsTable from "./tables/fts";
import HomeLayoutTable from "./tables/home-layout";
import ItemReminderTable from "./tables/item-reminder";
import MaterialTable from "./tables/material";
import MediaNoteLibraryTable from "./tables/media-note-library";
import OperationTable from "./tables/operation";
import PdfTable from "./tables/pdf";
import PluginDataTable from "./tables/plugin-data";
import PluginReadonlyDataTable from "./tables/plugin-data-readonly";
import PluginElementResourcesTable from "./tables/plugin-element-resources";
import PluginEntityTable from "./tables/plugin-entity";
import PluginKvTable from "./tables/plugin-kv";
import PluginLinkTable from "./tables/plugin-links";
import PluginRecordTable from "./tables/plugin-records";
import PluginRefsTable from "./tables/plugin-refs";
import PluginStorageTable from "./tables/plugin-storage";
import PluginTransactionTable from "./tables/plugin-transaction";
import PomodoroCalendarMappingTable from "./tables/pomodoro-calendar-mapping";
import PomodoroPresetTable from "./tables/pomodoro-preset";
import PomodoroSessionTable from "./tables/pomodoro-session";
import ProjectTable from "./tables/project";
import PublishHistoryTable from "./tables/publish-history";
import PublishSelectionTable from "./tables/publish-selection";
import RandomWalkTable from "./tables/random-walk";
import ResourceSyncBlacklistTable from "./tables/resource-sync-blacklist";
import StatisticTable from "./tables/statistic";
import TodoCalendarMappingTable from "./tables/todo-calendar-mapping";
import TodoCalendarSyncTable from "./tables/todo-calendar-sync";
import TodoGroupTable from "./tables/todo-group";
import TodoItemTable from "./tables/todo-item";
import TodoNoteLinkTable from "./tables/todo-note-link";
import TodoRecurrenceTable from "./tables/todo-recurrence";
import TodoRecurrenceCompletionTable from "./tables/todo-recurrence-completion";
import TranscriptionTable from "./tables/transcription";
import VecDocumentTable from "./tables/vec-document";
import VibeLearningProjectTable from "./tables/vibe-learning-project";
import VibeLearningResourceTable from "./tables/vibe-learning-resource";
import VideoNoteTable from "./tables/video-note";
import VideoNoteItemTable from "./tables/video-note-item";
import VideoSourceTable from "./tables/video-source";
import VLNoteTable from "./tables/vl-note";
import VLQuizTable from "./tables/vl-quiz";
import WebClipTable from "./tables/web-clip";
import WebLinkTable from "./tables/web-link";
import WebNoteTable from "./tables/web-note";
import WebViewPreferenceTable from "./tables/web-view-preference";
import WhiteboardContentTable from "./tables/white-board-content";
import WhiteboardTable from "./tables/whiteboard";
import WorkspacePreferencesTable from "./tables/workspace-preferences";

export type DatabaseConnectMode = "normal" | "maintenance";
export type DatabaseReconnectSource = "sync_upload_reconnect" | "sync_download_reconnect";
export type DatabaseConnectReason = "connect" | "switch" | "reconnect" | DatabaseReconnectSource;

/** 构造以指定窗口为来源端的命令上下文（排除来源窗口广播） */
function createWindowCommandContext(win: BrowserWindow | null): CommandContext {
  return {
    broadcastOthers: (channel, ...args) => {
      for (const window of BrowserWindow.getAllWindows()) {
        if (window !== win && !window.isDestroyed()) {
          window.webContents.send(channel, ...args);
        }
      }
    },
    broadcastAll: (channel, ...args) => {
      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed()) {
          window.webContents.send(channel, ...args);
        }
      }
    },
  };
}

// 数据库调用是主要的 IPC 流量（一次启动上万次），逐条记开始与完成会占满 session 日志：
// 只在耗时超过 SLOW_CALL_MS、超过 HANG_CALL_MS 仍未完成、或失败时留痕，快的交给性能快照
const SLOW_CALL_MS = 1000;
const HANG_CALL_MS = 5000;

function trackDatabaseCall(kind: "调用" | "索引调用", db: string, event: string) {
  const startedAt = Date.now();
  // 界面卡在某个调用上时不必等它结束就能看到卡在哪；
  // 同步阻塞期间定时器走不动，那种情况由完成行补上耗时
  const hang = setTimeout(
    () =>
      log.warn(
        `[database] ${kind}仍在执行: db=${db}, event=${event}, elapsedMs=${Date.now() - startedAt}`
      ),
    HANG_CALL_MS
  );
  hang.unref?.();
  return {
    /** 成功结束：返回耗时，慢调用补一条完成行 */
    done: () => {
      clearTimeout(hang);
      const elapsedMs = Date.now() - startedAt;
      if (elapsedMs >= SLOW_CALL_MS)
        log.info(`[database] 慢${kind}完成: db=${db}, event=${event}, elapsedMs=${elapsedMs}`);
      return elapsedMs;
    },
    /** 失败结束：失败行自带耗时，这里只清理计时 */
    failed: () => {
      clearTimeout(hang);
      return Date.now() - startedAt;
    },
  };
}

interface DatabaseRegistries {
  tables: Table[];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- 异构事件注册表：any 参数位提供双向变体，具体 handler（含必选参数元组）才能赋入
  eventAndHandlers: Record<string, (db: Database.Database, ...args: any) => unknown>;
  indexEventAndHandlers: Record<
    string,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- 同 eventAndHandlers：异构索引事件注册表
    (mainDb: Database.Database, indexDb: Database.Database, ...args: any) => unknown
  >;
}

class DatabaseModule implements Module {
  name: string;

  databases: Map<string, Database.Database>;
  windowToDatabase: Map<number, string>;
  // 表与事件的注册表推迟到首次使用再汇总：表模块经索引队列回到本模块，存在静态循环，
  // 模块求值期从表一侧进入时尚未求值完的表是 undefined；首次使用发生在启动后，那时已全部就绪
  private registries: DatabaseRegistries | undefined;
  get tables(): Table[] {
    return this.loadRegistries().tables;
  }
  get eventAndHandlers(): DatabaseRegistries["eventAndHandlers"] {
    return this.loadRegistries().eventAndHandlers;
  }
  get indexEventAndHandlers(): DatabaseRegistries["indexEventAndHandlers"] {
    return this.loadRegistries().indexEventAndHandlers;
  }
  private currentDatabaseName = "";
  /** 普通关库与上传重连保留命令上下文，明确覆盖才使旧任务失效。 */
  private readonly connectionIds = new Map<string, string>();
  private readonly replacedWindows = new Map<number, string>();
  private readonly connectingOwners = new Map<number, { name: string }>();
  private validationDatabase: string | undefined;

  private async openReplicaProvider(
    name: string,
    registration: import("@tau/database-replication/registration").ReplicaRegistration,
    signal: AbortSignal
  ) {
    signal.throwIfAborted();
    const [
      { pluginSyncSessions, syncRendererWorkspace, waitForSyncRenderer },
      { default: settings },
    ] = await Promise.all([import("../services/plugin-sync"), import("./user-setting")]);
    const owns = (window: BrowserWindow) => {
      if (window.isDestroyed() || window.webContents.isDestroyed()) return false;
      const workspace = syncRendererWorkspace(window.webContents.id);
      const owner =
        this.connectingOwners.get(window.webContents.id)?.name ??
        this.windowToDatabase.get(window.id);
      return (
        workspace !== undefined &&
        owner !== undefined &&
        this.formatDatabaseName(workspace) === this.formatDatabaseName(name) &&
        this.formatDatabaseName(owner) === this.formatDatabaseName(name)
      );
    };
    const window = await waitForSyncRenderer(
      () => BrowserWindow.getAllWindows().find(owns),
      signal,
      check => this.onDatabaseConnected(check)
    );
    signal.throwIfAborted();
    const setting = (await settings.getSettingSnapshot()) as {
      sync?: {
        plugin?: { configurations?: Record<string, import("@tau/plugins/sync").JsonValue> };
      };
    };
    const configs = setting.sync?.plugin?.configurations;
    if (!configs || !Object.hasOwn(configs, registration.providerId))
      throw new Error("原同步提供方配置不可用，原队列保留");
    const config = configs[registration.providerId];
    if (config === undefined) throw new Error("原同步提供方配置不可用，原队列保留");
    signal.throwIfAborted();
    return pluginSyncSessions.openReplica(
      window.webContents.id,
      registration.providerId,
      config,
      { source: registration.sourceId, epoch: registration.epoch },
      () => !signal.aborted && owns(window)
    );
  }

  commandConnection(name: string): DatabaseConnection {
    const db = this.getDatabase(name);
    if (!db?.open) throw new Error("资料库尚未连接");
    const key = this.formatDatabaseName(name);
    let connectionId = this.connectionIds.get(key);
    if (!connectionId) {
      connectionId = randomUUID();
      this.connectionIds.set(key, connectionId);
    }
    return { databaseName: name, connectionId };
  }

  async ensureCommandConnection(name: string): Promise<DatabaseConnection> {
    const normalized = this.formatDatabaseName(name);
    const key =
      [...this.databases.keys()].find(
        candidate => this.formatDatabaseName(candidate) === normalized
      ) ?? this.addDbExtension(normalized);
    if (!this.getDatabase(key)?.open) await this.openDatabase(key, "normal");
    return this.commandConnection(this.registeredDatabaseName(key));
  }

  private registeredDatabaseName(name: string): string {
    const normalized = this.formatDatabaseName(name);
    return (
      [...this.databases.keys(), ...this.readyDatabaseTasks.keys()].find(
        candidate => this.formatDatabaseName(candidate) === normalized
      ) ?? name
    );
  }

  private assertCommandConnection(name: string, connectionId: unknown): void {
    if (connectionId !== this.commandConnection(name).connectionId)
      throw new Error("DATABASE_CONNECTION_CHANGED: 原资料库连接已失效，请重新打开后再操作");
  }
  private databaseChangeCallbacks: Array<(dbName: string) => void> = [];
  private databaseClosingCallbacks = new Set<(dbName: string) => void>();
  private hasConnectedDatabase = false;
  private databaseConnectedCallbacks: Array<
    (dbName: string, reason: DatabaseConnectReason) => void
  > = [];
  private readonly databasePreparedCallbacks = new Set<
    (dbName: string, db: Database.Database, joining: boolean) => void
  >();
  private indexEnsurePromises: Map<string, Promise<EnsureIndexReadyResult | null>> = new Map();
  private readonly syncReconnectTasks = new Map<string, Promise<void>>();
  private readonly openingControllers = new Map<string, AbortController>();
  private readyDatabaseTasks: Map<string, Promise<Database.Database>> = new Map();
  private databaseWriteCallbacks: Array<(dbName: string, eventName: string) => void> = [];
  private readonly operationCounts = new OperationCountsService(() => this.databases);
  private readonly replicaHost = new DesktopReplicaHost(
    (notice, localBlobId) => {
      broadcastDatabaseChange(
        "database:replica-committed",
        notice.databaseName,
        { ...notice },
        localBlobId
      );
      const database = this.databases.get(notice.databaseName);
      if (
        database &&
        notice.tables.some(
          table =>
            (notice.reset || !replicaAccessOnly(table, notice.updates)) &&
            [
              "data_tables",
              "data_table_views",
              "data_table_queries",
              "database_item",
              "project",
              "contents",
              "content_documents",
              "content_document_states",
              ...Object.values(TABLE_CONTENT_LINK_TARGETS),
            ].includes(table)
        )
      )
        this.notifyDatabaseWrite(notice.databaseName, DATA_TABLE_REPLICA_CHANGED_EVENT);
    },
    (name, progress, runtime) =>
      broadcastDatabaseChange("database:replica-progress", name, { progress, runtime })
  );

  private scheduleNotebookImages(name: string) {
    const db = this.databases.get(name);
    if (!db?.open || !this.replicaHost.includes(name, "vibe_learning_resources")) return;
    void import("./content-runtime/notebook-images")
      .then(({ recoverNotebookImages }) => {
        if (this.databases.get(name) === db && db.open) return recoverNotebookImages(name);
      })
      .catch(error => log.warn("[Notebook] 旧剪藏图片准备未完成", error));
  }

  private installReplicaDerivedSubscriptions() {
    onContentWritten(({ dbName, contentId, pluginId }) => {
      const db = this.getDatabase(dbName);
      if (!db?.open || !hasTableContent(db, new Set([contentId]))) return;
      broadcastDatabaseChange("plugin-tables:changed", dbName, {
        origin: pluginId ? { kind: "plugin", pluginId } : { kind: "app" },
      });
    });
    onLocalTableChanged(name => {
      if (this.getDatabase(name)?.open)
        broadcastDatabaseChange("plugin-tables:changed", name, { origin: { kind: "app" } });
    });
    onReplicaTablesChanged(
      [
        "data_tables",
        "data_table_views",
        "data_table_queries",
        "database_item",
        "plugin_table_deletions",
        "entity_identities",
        "contents",
        "content_documents",
        "content_document_states",
      ],
      (name, tables, ids) => {
        const db = this.getDatabase(name);
        if (!db?.open) return;
        if (
          [
            "data_tables",
            "data_table_views",
            "data_table_queries",
            "database_item",
            "plugin_table_deletions",
          ].some(key => tables.has(key))
        )
          invalidateTableContents(db);
        else {
          const aliasesChanged =
            tables.has("entity_identities") &&
            db
              .prepare(
                "SELECT 1 FROM entity_identities WHERE entity_kind='data-table' AND retired_at IS NULL GROUP BY local_id HAVING count(*)>1 LIMIT 1"
              )
              .get();
          if (!aliasesChanged && !hasTableContent(db, ids)) return;
        }
        broadcastDatabaseChange("plugin-tables:changed", name, { origin: { kind: "sync" } });
      }
    );
    this.onDatabaseConnected(name => this.scheduleNotebookImages(name));
    onReplicaTablesChanged(["pdfs", "resource_local_files"], async name => {
      const db = this.databases.get(name);
      if (!db?.open) return;
      const { default: index } = await import("./pdf-index-orchestrator");
      if (this.databases.get(name) === db && db.open) await index.reconcileReplica(name);
    });
    onReplicaTablesChanged(
      ["contents", "content_documents", "content_document_states", "content_document_blocks"],
      async (name, _tables, contentIds) => {
        const db = this.databases.get(name);
        if (!db?.open) return;
        const { getLocalContentRuntime } = await import("./content-runtime/composition");
        if (this.databases.get(name) === db && db.open)
          await getLocalContentRuntime(name).refreshReplicaContent({ db, name }, contentIds);
      },
      // 已打开的正文在下一轮事件循环合并通知，仍串行核对会话、检查点及投影版本。
      0
    );
    onReplicaTablesChanged(
      ["whiteboard_documents", "whiteboard_document_pages", "white_board_contents"],
      async (name, _tables, _ids, documents) => {
        const db = this.databases.get(name);
        if (!db?.open) return;
        const { default: host } = await import("./whiteboard-documents");
        if (this.databases.get(name) !== db || !db.open) return;
        const boards = await host.forLibrary(name);
        if (this.databases.get(name) !== db || !db.open || !boards.sessions) return;
        const failed = (await boards.sessions.refreshReplica(name, documents)).filter(
          result => result.status === "failed"
        );
        if (failed.length)
          log.warn("[database-replication] 白板会话保留待处理输入", { documents: failed.length });
      },
      200,
      "whiteboard_documents"
    );
  }

  replicaArchivePin(name: string) {
    return this.replicaHost.archivePin(name);
  }
  isReplicaSyncing(name: string): boolean {
    return this.replicaHost.status(name).phase === "syncing";
  }
  replicaIncludes(name: string, table: string): boolean {
    return this.replicaHost.includes(name, table);
  }
  private replicaControlContext(name: string, owner: () => void) {
    name = this.registeredDatabaseName(name);
    const database = this.getDatabase(name);
    if (!database?.open) throw new Error("DATABASE_REPLACED: 原资料库尚未连接");
    const location = libraryRegistry.location(name);
    const connection = this.commandConnection(name);
    const check = () => {
      owner();
      if (
        this.getDatabase(name) !== database ||
        !database.open ||
        this.commandConnection(name).connectionId !== connection.connectionId ||
        libraryRegistry.location(name).locationId !== location.locationId
      )
        throw new Error("DATABASE_REPLACED: 原资料库连接或位置已变化");
    };
    check();
    return {
      name,
      database,
      generation: location.id,
      locationId: location.locationId,
      connection,
      check,
      registrations: desktopReplicaRegistrations,
      host: this.replicaHost,
    };
  }
  async readReplicaDiagnostics(name: string, check: () => void) {
    const context = this.replicaControlContext(name, check);
    context.check();
    const result = await this.replicaHost.diagnosticSummary(name, context.database);
    context.check();
    return result;
  }
  async readReplicaSyncConfiguration(
    name: string,
    check: () => void
  ): Promise<ReplicaSyncConfiguration> {
    const context = this.replicaControlContext(name, check);
    const config = await context.registrations.readSyncConfiguration(context.generation);
    context.check();
    return config;
  }
  async writeReplicaSyncConfiguration(
    name: string,
    value: ReplicaSyncConfiguration,
    check: () => void
  ): Promise<ReplicaSyncConfiguration> {
    const context = this.replicaControlContext(name, check);
    const config = this.replicaHost.configured(name)
      ? await this.replicaHost.writeSyncConfiguration(name, value)
      : await context.registrations.writeSyncConfiguration(
          context.generation,
          value,
          context.check
        );
    context.check();
    return config;
  }
  async syncReplicaNow(
    name: string,
    check: () => void,
    approved?: readonly string[]
  ): Promise<MainReplicaControlStatus> {
    const context = this.replicaControlContext(name, check);
    await this.replicaHost.syncNow(name, approved, context.check);
    context.check();
    return this.readReplicaControl(name, check);
  }
  foregroundReplicaSync(): Promise<void> {
    return this.replicaHost.foreground();
  }
  readReplicaControl(name: string, check: () => void) {
    return readDesktopReplicaControl(this.replicaControlContext(name, check));
  }
  private readonly activations = new ReplicaActivations();
  setReplicaControl(name: string, request: MainReplicaControlRequest, check: () => void) {
    const context = this.replicaControlContext(name, check);
    return this.activations.control(context.name, context.connection.connectionId, request, {
      check: context.check,
      status: () => context.host.status(context.name),
      read: () => readDesktopReplicaControl(context),
      set: (next, signal) => this.changeReplicaControl(name, next, check, signal),
    });
  }
  private async changeReplicaControl(
    name: string,
    request: MainReplicaControlRequest,
    check: () => void,
    signal?: AbortSignal
  ) {
    const context = this.replicaControlContext(name, check);
    const result = await setDesktopReplicaControl({
      ...context,
      backgroundUpgradeDirectory: app.getPath("userData"),
      signal,
      request,
      resourceDirectory: libraryRegistry.paths(context.name).resources,
      assertCurrentSchema: () => assertCurrentMainSchema(context.database),
      provider: (registration, signal) =>
        this.openReplicaProvider(context.name, registration, signal),
      report: error =>
        log.warn("[database-replication] 自动同步暂未完成，原队列保留", {
          databaseName: context.name,
          errorName: error instanceof Error ? error.name : "Error",
        }),
    });
    if (request.enabled && request.activationId) this.scheduleNotebookImages(context.name);
    return result;
  }
  replicaResourceContext(name: string) {
    return resourceContextForLocation(libraryRegistry.location(name));
  }
  importReplicaResource(name: string, path: string, check: () => void, expectedId?: string) {
    if (this.replicaHost.includes(name, "resource_blobs")) {
      if (expectedId) throw new Error("已登记资料库不能重建旧附件清单");
      return this.replicaHost.importResource(name, path, check);
    }
    const local = this.localReplicaResources(name, check);
    return local.files.importFile(path, local.check, expectedId);
  }
  resolveReplicaResource(
    name: string,
    reference: string,
    check: () => void = () => undefined,
    foreground: boolean | LocalResourceRead = true
  ) {
    if (this.replicaHost.includes(name, "resource_blobs"))
      return this.replicaHost.resolveResource(name, reference, check, foreground);
    const local = this.localReplicaResources(name, check);
    return local.files.resolve(reference, local.check, foreground);
  }
  private localReplicaResources(name: string, check: () => void) {
    const db = this.getDatabase(name);
    if (!db?.open) throw new Error("附件所属资料库未连接");
    const context = this.replicaResourceContext(name);
    const files = new ReplicaResourceFiles(
      {
        driver: { db },
        write: body =>
          db.transaction(() => {
            current();
            return body(db);
          })(),
      },
      join(context.directory, "resources")
    );
    const current = () => {
      check();
      const current = this.replicaResourceContext(name);
      if (
        this.getDatabase(name) !== db ||
        current.locationId !== context.locationId ||
        current.directory !== context.directory
      )
        throw new Error("附件所属资料库已变化");
    };
    current();
    return { files, check: current };
  }

  /** 渲染进程发起的数据库写命令提交成功后回调（索引调度等据此感知内容变化） */
  onDatabaseWrite(callback: (dbName: string, eventName: string) => void): () => void {
    this.databaseWriteCallbacks.push(callback);
    return () => {
      this.databaseWriteCallbacks = this.databaseWriteCallbacks.filter(cb => cb !== callback);
    };
  }

  /** 不经 eventAndHandlers 的写入（如自有 IPC 的模块）提交后，补发写事件给订阅方 */
  notifyExternalWrite(eventName: string, dbName = this.getCurrentDatabaseName()): void {
    if (dbName) this.notifyDatabaseWrite(dbName, eventName);
  }

  private notifyDatabaseWrite(
    dbName: string,
    eventName: string,
    result?: unknown,
    connectionId?: string
  ): void {
    if (isScheduleWrite(eventName)) broadcastScheduleChange(dbName);
    if (/^vl-quiz:(create|update|delete)(-|$)/.test(eventName)) {
      broadcastDatabaseChange("vl-quiz:changed", dbName);
    }
    // PDF 元数据 / 标签 / 状态写入：保活页面与其他窗口按库失效列表与阅读页状态
    if (
      /^(create-pdf|update-pdf|delete-pdf|pdf:(import|recover|patch-meta|batch-update|rename-tag|delete-tag|record-open|record-page|save-thumbnail))$/.test(
        eventName
      )
    ) {
      const sourceChanged = /^(update-pdf|delete-pdf|pdf:(recover|patch-meta))$/.test(eventName);
      broadcastDatabaseChange("pdf:changed", dbName, sourceChanged ? { sourceChanged } : undefined);
    }
    if (
      /^(create-empty-video-note|update-video-note|delete-video-note|update-video-note-.*|import-video-note-captions|video-note-item:(create|update|delete)|create-audio-note|delete-audio-note|update-audio-note-.*|import-audio-note-captions|audio-note-item:(create|update|delete)|video-source:relink-local|create-project|update-project|delete-project|add-root-project-item|add-child-project-item|add-ref-root-project-item|add-ref-child-project-item|remove-root-project-item|remove-child-project-item|delete-project-item|delete-project-items-not-in-any-project|project:mutate-document|project:remove-batch|project:add-online-media|move-project-tree-item|update-project-item|project-item:update-metadata|audio-note:find-or-create|media-note:(patch-meta|batch-update|record-open|rename-tag|delete-tag|delete-batch|delete-selected|link-to-project|relink-local|relink-remote|create-item|import-folder-items|save-cover|save-transcript-if-empty))$/.test(
        eventName
      )
    ) {
      broadcastDatabaseChange("media-note:changed", dbName, {
        projectsChanged:
          eventName === "media-note:delete-batch" ||
          eventName === "media-note:delete-selected" ||
          eventName === "project:remove-batch" ||
          eventName === "media-note:link-to-project",
      });
    }
    if (eventName === "media-note:record-progress" && connectionId) {
      broadcastDatabaseChange("media-note:progress", dbName, {
        progress: result,
        connectionId,
      });
    }
    for (const cb of this.databaseWriteCallbacks) {
      try {
        cb(dbName, eventName);
      } catch (error) {
        log.warn(`[database] write callback failed: event=${eventName}`, error);
      }
    }
  }

  private openReadOnlyDatabase(name: string): Database.Database {
    const dbPath = libraryRegistry.databasePath(name);
    return new Database(dbPath, { readonly: true, fileMustExist: true });
  }

  async assertWholeDatabaseReplacement(name: string): Promise<void> {
    const refuse = () => {
      throw new Error(
        "REPLICA_BRANCH_RECOVERY_REQUIRED: 增量同步资料库需要显式分支恢复，不能整库覆盖原资料与队列"
      );
    };
    if (this.replicaHost.configured(name)) refuse();
    const location = libraryRegistry.location(name);
    const opened = this.getDatabase(name);
    const database = opened?.open
      ? opened
      : existsSync(libraryRegistry.databasePath(name))
        ? this.openReadOnlyDatabase(name)
        : undefined;
    let sourceId = location.sourceId;
    try {
      if (database) {
        if (mainReplicaMaterial(database)) refuse();
        const actualSource = mainReplicaSource(database);
        if (sourceId && actualSource !== sourceId)
          throw new Error("DATABASE_IDENTITY_CHANGED: 原位置的资料库身份已变化，不能覆盖");
        sourceId = actualSource ?? sourceId;
      }
    } finally {
      if (database && database !== opened) database.close();
    }
    if (sourceId && (await desktopReplicaRegistrations.read({ sourceId, generation: location.id })))
      refuse();
  }

  getDatabase(name: string): Database.Database | undefined {
    return this.databases.get(this.registeredDatabaseName(name));
  }

  getCurrentDatabase(): Database.Database | undefined {
    return this.getDatabase(this.currentDatabaseName);
  }

  getCurrentDatabaseName(): string {
    return this.currentDatabaseName;
  }

  getIndexDatabase(name: string): Database.Database | undefined {
    name = this.registeredDatabaseName(name);
    try {
      return mainContentIndexDBManager.getDatabase(name);
    } catch (error) {
      log.error("[database] getIndexDatabase failed:", error);
      return undefined;
    }
  }

  getCurrentIndexDatabase(): Database.Database | undefined {
    return this.getIndexDatabase(this.currentDatabaseName);
  }

  getIndexRebuildState(name: string, target: IndexRebuildTarget = "aggregate"): IndexRebuildState {
    return mainContentIndexDBManager.getRebuildState(name, target);
  }

  setIndexRebuildState(
    name: string,
    state: IndexRebuildState,
    target: IndexRebuildTarget = "aggregate"
  ) {
    mainContentIndexDBManager.setRebuildState(name, state, target);
  }

  onDatabaseChange(callback: (dbName: string) => void): () => void {
    this.databaseChangeCallbacks.push(callback);
    return () => {
      this.databaseChangeCallbacks = this.databaseChangeCallbacks.filter(cb => cb !== callback);
    };
  }

  onDatabaseClosing(callback: (dbName: string) => void): () => void {
    this.databaseClosingCallbacks.add(callback);
    return () => this.databaseClosingCallbacks.delete(callback);
  }

  private notifyDatabaseClosing(dbName: string): void {
    this.manualSpace.cancelRecovery();
    for (const callback of this.databaseClosingCallbacks) callback(dbName);
  }

  onDatabaseConnected(
    callback: (dbName: string, reason: DatabaseConnectReason) => void
  ): () => void {
    this.databaseConnectedCallbacks.push(callback);
    return () => {
      this.databaseConnectedCallbacks = this.databaseConnectedCallbacks.filter(
        cb => cb !== callback
      );
    };
  }

  onDatabasePrepared(
    callback: (dbName: string, db: Database.Database, joining: boolean) => void
  ): () => void {
    this.databasePreparedCallbacks.add(callback);
    return () => this.databasePreparedCallbacks.delete(callback);
  }

  private notifyDatabaseChange(dbName: string): void {
    this.databaseChangeCallbacks.forEach(cb => cb(dbName));
  }

  private notifyDatabaseConnected(dbName: string, reason: DatabaseConnectReason): void {
    if (reason === "sync_download_reconnect")
      for (const [id, name] of this.replacedWindows) {
        if (name !== dbName) continue;
        if (!this.windowToDatabase.has(id)) this.windowToDatabase.set(id, name);
      }
    for (const cb of this.databaseConnectedCallbacks) {
      try {
        cb(dbName, reason);
      } catch (error) {
        log.warn("[database] 连接通知失败", error);
      }
    }
    if (reason === "sync_download_reconnect")
      broadcastDatabaseChange("database:sync-reconnected", dbName, {
        connectionId: this.commandConnection(dbName).connectionId,
      });
  }

  constructor() {
    this.name = "database";
    this.databases = new Map();
    this.installReplicaDerivedSubscriptions();
    this.windowToDatabase = new Map();
  }

  private loadRegistries(): DatabaseRegistries {
    if (this.registries) return this.registries;
    const tables = [
      ContentTable,
      WhiteboardContentTable,
      WhiteboardTable,
      CardTable,
      ArticleTable,
      ProjectTable,
      PdfTable,
      EbookTable,
      DailyNoteTable,
      DiaryTable,
      ChatGroupTable,
      ChatSessionTable,
      OperationTable,
      StatisticTable,
      VideoNoteItemTable,
      VideoNoteTable,
      VideoSourceTable,
      AudioNoteItemTable,
      AudioNoteTable,
      MediaNoteLibraryTable,
      ContentLinkTable,
      ComposeBoardTable,
      EntitySearchTable,
      CatalogSearchTable,
      DataTableTable,
      DatabaseItemTable,
      ContentImportTable,
      DataTableQueryTable,
      DataTableViewTable,
      TodoGroupTable,
      TodoItemTable,
      TodoNoteLinkTable,
      TodoRecurrenceTable,
      TodoRecurrenceCompletionTable,
      TodoCalendarMappingTable,
      PomodoroPresetTable,
      PomodoroSessionTable,
      PomodoroCalendarMappingTable,
      CalendarGroupTable, // 必须在 TodoCalendarSyncTable 和 PomodoroSessionTable 之前
      CalendarTable,
      CalendarEventTable,
      CalendarEventNoteLinkTable,
      ItemReminderTable,
      TodoCalendarSyncTable, // 移到 CalendarGroupTable 之后
      WebLinkTable,
      WebClipTable,
      WebNoteTable,
      WebViewPreferenceTable,
      HomeLayoutTable,
      WorkspacePreferencesTable,
      EntityLineageTable,
      ExcerptTable,
      MaterialTable,
      FlashcardTable,
      RandomWalkTable,
      ResourceSyncBlacklistTable,
      PublishSelectionTable,
      PublishHistoryTable,
      TranscriptionTable,
      VibeLearningProjectTable,
      VibeLearningResourceTable,
      VLNoteTable,
      VLQuizTable,
      {
        getListenEvents: () => ({
          "plugin-data:pomodoro": asynchronousDatabaseCommand(
            async (
              db: Database.Database,
              input: import("@/types/pomodoro").PluginPomodoroRequest
            ) => {
              const { default: pomodoro } = await import("./pomodoro");
              return pomodoro.pluginCommand(db, input);
            }
          ),
        }),
      },
      PluginDataTable,
      PluginEntityTable,
      PluginKvTable,
      PluginRecordTable,
      PluginStorageTable,
      PluginLinkTable,
      PluginTransactionTable,
      PluginElementResourcesTable,
      PluginRefsTable,
      PluginReadonlyDataTable,
    ] as unknown as Table[];
    const eventAndHandlers = tables.reduce(
      (acc, table) => {
        const events = table.getListenEvents();
        return {
          ...acc,
          ...events,
        };
      },
      createContentAgentCommands(
        async () => (await import("./content-runtime/composition")).getLocalContentRuntime().agent
      ) as DatabaseRegistries["eventAndHandlers"]
    );
    return (this.registries = {
      tables,
      eventAndHandlers,
      indexEventAndHandlers: {
        ...FtsTable.getListenEvents(),
        ...VecDocumentTable.getListenEvents(),
      },
    });
  }

  formatDatabaseName(databaseName: string) {
    let newDatabaseName = databaseName;
    // 如果以 .db 结尾，则去掉
    if (databaseName.endsWith(".db")) {
      newDatabaseName = databaseName.slice(0, -3);
    }
    return newDatabaseName;
  }

  addDbExtension(databaseName: string) {
    let newDatabaseName = databaseName;
    // 如果没有 .db 结尾，则加上
    if (!databaseName.endsWith(".db")) {
      newDatabaseName = `${databaseName}.db`;
    }
    return newDatabaseName;
  }

  private async openRawDatabase(
    name: string,
    mode: DatabaseConnectMode,
    allowOwnedSync: boolean,
    signal: AbortSignal
  ) {
    const startedAt = Date.now();
    const dbPath = libraryRegistry.databasePath(name);
    assertDatabaseNotSyncing(dbPath, allowOwnedSync);
    log.info(`[database] openDatabase start: db=${name}, mode=${mode}, dbPath=${dbPath}`);

    const openStartAt = Date.now();
    const identity = statSync(dbPath, { bigint: true });
    const database = new Database(dbPath, { fileMustExist: true });
    // 失败时配合最后一条 done 日志定位卡在哪一步
    let step = "sqlite-open";
    try {
      if (!database) throw new Error("No database found");
      const location = libraryRegistry.location(name);
      if (location.sourceId) {
        const hasIdentity = database
          .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='library_identity'")
          .get();
        if (!hasIdentity || ContentIdentityTable.library(database)?.sourceId !== location.sourceId)
          throw new Error("DATABASE_IDENTITY_CHANGED: 原位置的资料库身份已变化，不能接管或覆盖");
      }
      log.info(
        `[database] openDatabase sqlite open done: db=${name}, elapsedMs=${Date.now() - openStartAt}`
      );

      const extensionStartAt = Date.now();
      step = "load-sqlite-vec";
      loadSqliteVecExtension(database);
      log.info(
        `[database] openDatabase load sqlite-vec done: db=${name}, elapsedMs=${Date.now() - extensionStartAt}`
      );

      const vecVersionStartAt = Date.now();
      const { vec_version } = database
        .prepare("select vec_version() as vec_version;")
        .get() as SqliteRow;

      log.info(
        `[database] openDatabase vec_version read: db=${name}, vec_version=${vec_version}, elapsedMs=${Date.now() - vecVersionStartAt}`
      );

      const schemaStartAt = Date.now();
      step = "main-schema";
      let upgrading = false;
      const reportPhase = (phase: "upgrading" | "opening") => {
        const payload: StartupProgressEvent = { kind: "database", databaseName: name, phase };
        for (const window of BrowserWindow.getAllWindows()) {
          if (window.isDestroyed() || window.webContents.isDestroyed()) continue;
          try {
            window.webContents.send(STARTUP_PROGRESS_CHANNEL, payload);
          } catch {
            /* 窗口关闭中忽略 */
          }
        }
      };
      const migrateSchema: typeof ensureMainSchema = (db, options) =>
        ensureMainSchema(db, {
          ...options,
          onUpgradeStart: () => {
            upgrading = true;
            reportPhase("upgrading");
          },
        });
      if (
        this.formatDatabaseName(this.validationDatabase ?? "") !== this.formatDatabaseName(name)
      ) {
        this.replicaHost.unregister(name);
        const location = libraryRegistry.location(name);
        await restoreDesktopReplicaRegistration({
          name,
          database,
          generation: location.id,
          registrations: desktopReplicaRegistrations,
          host: this.replicaHost,
          resourceDirectory: libraryRegistry.paths(name).resources,
          assertCurrentSchema: () => assertCurrentMainSchema(database),
          migrateSchema,
          backgroundUpgradeDirectory: app.getPath("userData"),
          historicalFiles: location.historicalRoots.map(root => join(root, location.name)),
          upgradeVerification: async () => ({
            directory: app.getPath("userData"),
            eventSchema: (await import("./domain-events")).domainEventSchema(database),
          }),
          signal,
          checkCurrent: () => {
            const current = statSync(dbPath, { bigint: true });
            if (
              !database.open ||
              current.dev !== identity.dev ||
              current.ino !== identity.ino ||
              libraryRegistry.location(name).id !== location.id ||
              libraryRegistry.databasePath(name) !== dbPath
            )
              throw new Error("REPLICA_UPGRADE_STALE: 资料库位置已变更");
          },
          onUpgradeProgress: progress => {
            upgrading = true;
            broadcastDatabaseChange("database:replica-progress", name, { progress });
          },
          diagnostics: {
            forward: event => log.info(`[replica:${event.phase}]`, JSON.stringify(event)),
          },
          provider: (registration, signal) => this.openReplicaProvider(name, registration, signal),
        });
      }
      if (mainReplicaMaterial(database)) assertCurrentMainSchema(database);
      else migrateSchema(database);
      if (upgrading) reportPhase("opening");
      log.info(
        `[database] openDatabase main schema done: db=${name}, elapsedMs=${Date.now() - schemaStartAt}`
      );

      log.info(
        `[database] openDatabase done: db=${name}, mode=${mode}, totalElapsedMs=${Date.now() - startedAt}`
      );

      return database;
    } catch (error) {
      log.error(
        `[database] openDatabase 失败: db=${name}, mode=${mode}, step=${step}, elapsedMs=${Date.now() - startedAt}`,
        error
      );
      database.close();
      throw error;
    }
  }

  private maintainDatabase(database: Database.Database, name: string) {
    const maintenanceStartAt = Date.now();
    settleOperationDailyCounts(database, { prune: true });
    TodoGroupTable.ensureSystemGroups(database);
    DiaryTable.ensureDefaultTagSettings(database);
    TodoCalendarSyncTable.ensureTodoCalendars(database);
    try {
      TodoCalendarSyncTable.cleanupOrphanedEvents(database);
    } catch (error) {
      log.error("[database] 清理孤立日历事件失败:", error);
    }
    try {
      const collectedTables = DataTableTable.collectPendingTables(database, {
        now: Date.now(),
        graceMs: CONTENT_RELEASE_GRACE_MS,
      });
      if (collectedTables > 0)
        log.info(`[database] 回收超宽限期数据表: db=${name}, count=${collectedTables}`);
    } catch (error) {
      log.error("[database] 回收待释放数据表失败:", error);
    }
    // 旧版本按本机安装清单留下的标记不能作为删除资料的依据。
    if (
      database
        .prepare(`SELECT 1 WHERE
      EXISTS(SELECT 1 FROM plugin_entities WHERE orphaned_time IS NOT NULL) OR
      EXISTS(SELECT 1 FROM plugin_records WHERE orphaned_time IS NOT NULL)`)
        .get()
    )
      database.transaction(() => {
        database
          .prepare("UPDATE plugin_entities SET orphaned_time=NULL WHERE orphaned_time IS NOT NULL")
          .run();
        database
          .prepare("UPDATE plugin_records SET orphaned_time=NULL WHERE orphaned_time IS NOT NULL")
          .run();
      })();
    try {
      const purgedPages = WhiteboardContentTable.collectPendingReleases(database, {
        now: Date.now(),
        graceMs: CONTENT_RELEASE_GRACE_MS,
      });
      if (purgedPages > 0)
        log.info(`[database] 回收超宽限期白板页: db=${name}, count=${purgedPages}`);
    } catch (error) {
      log.error("[database] 回收待释放白板页失败:", error);
    }
    StatisticTable.doStatistic(database);
    log.info(
      `[database] openDatabase maintenance done: db=${name}, tableCount=${this.tables.length}, elapsedMs=${Date.now() - maintenanceStartAt}`
    );
  }

  forceCheckpoint(name: string) {
    const db = this.getDatabase(name);
    if (!db) return false;
    const indexDb = mainContentIndexDBManager.getExistingDatabase(name);

    try {
      const {
        busy,
        log: frames,
        checkpointed,
      } = (
        db.pragma("wal_checkpoint(FULL)") as {
          busy: number;
          log: number;
          checkpointed: number;
        }[]
      )[0];
      if (busy !== 0) throw new Error("存在未释放的数据库锁");
      if (checkpointed < frames) throw new Error("WAL 文件未完全合并");
      if (indexDb) {
        const indexCheckpoint = (
          indexDb.pragma("wal_checkpoint(FULL)") as {
            busy: number;
            log: number;
            checkpointed: number;
          }[]
        )[0];
        if (indexCheckpoint?.busy !== 0) {
          throw new Error("索引数据库存在未释放的数据库锁");
        }
        if (indexCheckpoint?.checkpointed < indexCheckpoint?.log) {
          throw new Error("索引数据库 WAL 文件未完全合并");
        }
      }
      return true;
    } catch (err) {
      // @ts-ignore
      log.error("检查点执行失败:", err.message);
      return false;
    }
  }

  ensureIndexDatabaseReady(
    name: string,
    reason = "unspecified"
  ): Promise<EnsureIndexReadyResult | null> {
    name = this.registeredDatabaseName(name);
    const existing = this.indexEnsurePromises.get(name);
    if (existing) {
      log.info(`[database] index ensureReady reuse in-flight task: db=${name}, reason=${reason}`);
      return existing;
    }

    log.info(`[database] index ensureReady enqueue: db=${name}, reason=${reason}`);

    const task = new Promise<EnsureIndexReadyResult | null>((resolve, reject) => {
      setImmediate(() => {
        log.info(`[database] index ensureReady task start: db=${name}, reason=${reason}`);
        const database = this.getDatabase(name);
        if (!database) {
          log.warn(
            `[database] index ensure skipped: db=${name}, reason=${reason}, main database missing`
          );
          this.indexEnsurePromises.delete(name);
          resolve(null);
          return;
        }

        const ensureStartAt = Date.now();
        try {
          const ensureResult = mainContentIndexDBManager.ensureReady(name);
          log.info(
            `[database] index ensureReady done: db=${name}, reason=${reason}, rebuildState=${ensureResult.rebuildState}, elapsedMs=${Date.now() - ensureStartAt}`
          );
          resolve(ensureResult);
        } catch (error) {
          log.error(`[database] index ensureReady failed: db=${name}, reason=${reason}`, error);
          reject(error);
        } finally {
          this.indexEnsurePromises.delete(name);
        }
      });
    });

    this.indexEnsurePromises.set(name, task);
    return task;
  }

  warmIndexDatabaseInBackground(name: string, reason: string) {
    void this.ensureIndexDatabaseReady(name, reason).catch(() => {
      // 已在 ensureIndexDatabaseReady 内记录日志
    });
  }

  async closeAll(): Promise<void> {
    for (const controller of this.openingControllers.values()) controller.abort();
    await Promise.allSettled(this.readyDatabaseTasks.values());
    for (const [name, database] of this.databases) {
      this.notifyDatabaseClosing(name);
      closeImportTables(database);
      await this.replicaHost.close(name);
      if (database.open) database.close();
      this.databases.delete(name);
      this.indexEnsurePromises.delete(name);
    }
    await mainContentIndexDBManager.closeAll();
    this.windowToDatabase.clear();
  }

  openDatabase(name: string, mode: DatabaseConnectMode = "maintenance", allowOwnedSync = false) {
    name = this.registeredDatabaseName(name);
    const open = this.getDatabase(name);
    if (open?.open) return Promise.resolve(open);
    const pending = this.readyDatabaseTasks.get(name);
    if (pending) return pending;
    const controller = new AbortController();
    this.openingControllers.set(name, controller);
    const task = Promise.resolve()
      .then(async () => {
        await recoverLibraryDownload(libraryRegistry, name, allowOwnedSync);
        const { modelStorage } = await import("../services/model-storage");
        await modelStorage
          .initialize(name)
          .catch(error => log.warn("公共模型目录初始化失败，仍可打开数据库", error));
        await (await import("./domain-events")).default.init();
        const database = await this.openRawDatabase(
          name,
          this.replicaHost.joining(name) ? "normal" : mode,
          allowOwnedSync,
          controller.signal
        );
        try {
          controller.signal.throwIfAborted();
          const joining =
            this.replicaHost.joining(name) &&
            !database.prepare("SELECT 1 FROM replica_state LIMIT 1").get();
          for (const callback of this.databasePreparedCallbacks) callback(name, database, joining);
          (await import("./content-runtime/composition")).getLocalContentRuntime(name);
          await (await import("./whiteboard-documents")).default.forLibrary(name);
          const key = this.formatDatabaseName(name);
          const connectionId = this.connectionIds.get(key) ?? randomUUID();
          this.connectionIds.set(key, connectionId);
          const managed = await this.replicaHost.open(
            name,
            database,
            {
              databaseName: name,
              connectionId,
            },
            { allowLocalAfterRollback: true }
          );
          controller.signal.throwIfAborted();
          const mergedChats = await ChatSessionTable.mergeLegacyReadingScopes(managed, () =>
            controller.signal.throwIfAborted()
          );
          controller.signal.throwIfAborted();
          if (mergedChats > 0)
            log.info(`[database] 归并历史阅读对话至主对话: db=${name}, count=${mergedChats}`);
          bindContentWriteConnection(managed, name);
          this.databases.set(name, managed);
          if (this.replicaHost.configured(name)) ensureMainSchema(managed);
          finishMainSchemaDataMigrations(managed);
          if (!joining)
            void import("./whiteboard-documents/covers")
              .then(({ importWhiteboardCovers }) => {
                if (managed.open && this.databases.get(name) === managed)
                  return importWhiteboardCovers(managed, name);
              })
              .catch(error => log.warn("[whiteboard] 旧封面补录未完成，保留原图", error));
          if (mode === "maintenance" && !this.replicaHost.joining(name))
            this.maintainDatabase(managed, name);
          // 先交付本机连接，再启动网络；离线不把资料库保持在加载状态。
          void this.replicaHost.start(name).catch(error => {
            log.warn("[database-replication] 首轮传输暂未完成，本机队列保留", {
              databaseName: name,
              errorName: error instanceof Error ? error.name : "Error",
            });
          });
          return managed;
        } catch (error) {
          let cleanup: unknown;
          try {
            await this.replicaHost.close(name);
          } catch (failure) {
            cleanup = failure;
          }
          if (database.open) database.close();
          this.databases.delete(name);
          if (cleanup) throw new AggregateError([error, cleanup], "资料库打开失败且复制清理未完成");
          throw error;
        }
      })
      .finally(() => {
        this.openingControllers.delete(name);
        this.readyDatabaseTasks.delete(name);
      });
    this.readyDatabaseTasks.set(name, task);
    return task;
  }

  async reconnectForSync(name: string, source: DatabaseReconnectSource) {
    if (this.manualSpace.busy) throw Error("SPACE_BUSY");
    name = this.registeredDatabaseName(name);
    await this.assertWholeDatabaseReplacement(name);
    const key = JSON.stringify([this.formatDatabaseName(name), source]);
    const pending = this.syncReconnectTasks.get(key);
    if (pending) return pending;
    const task = withDurableDocuments({ databaseName: name, reason: "database-sync" }, async () => {
      log.info(`[database] reconnectForSync: db=${name}, source=${source}`);
      if (source === "sync_download_reconnect") await getPluginRegistry().invalidateChanges(name);
      const existingSync = this.databases.get(name);
      if (existingSync) {
        this.notifyDatabaseClosing(name);
        closeImportTables(existingSync);
        existingSync.close();
        this.databases.delete(name);
        await mainContentIndexDBManager.closeDatabase(name);
      }
      await this.openDatabase(
        name,
        source === "sync_download_reconnect" ? "maintenance" : "normal",
        true
      );
      this.warmIndexDatabaseInBackground(name, "connect_or_reconnect");
      this.notifyDatabaseConnected(name, source);
      this.hasConnectedDatabase = true;
    }).finally(() => this.syncReconnectTasks.delete(key));
    this.syncReconnectTasks.set(key, task);
    return task;
  }

  async closeForSync(name: string, replace = false) {
    if (this.manualSpace.busy) throw Error("SPACE_BUSY");
    name = this.registeredDatabaseName(name);
    if (replace) await this.assertWholeDatabaseReplacement(name);
    this.openingControllers.get(name)?.abort();
    await this.readyDatabaseTasks.get(name)?.catch(() => undefined);
    const drain = await prepareDurableDocuments({
      databaseName: name,
      reason: "database-sync",
      replace,
    });
    try {
      let db = this.getDatabase(name);
      const { captureLibraryHistory } = await import("./content-runtime/library-history");
      const { withLocalHistoryStore } = await import("./content-runtime/composition");
      if (!db?.open) {
        const path = libraryRegistry.databasePath(name);
        if (!existsSync(path)) {
          drain.commit();
          return;
        }
        db = await this.openDatabase(name, "normal", true);
      }
      if (replace) {
        await this.assertWholeDatabaseReplacement(name);
        await getPluginRegistry().invalidateChanges(name);
      }
      withLocalHistoryStore(store => captureLibraryHistory(db, store, undefined, replace), name);
      if (!this.forceCheckpoint(name)) throw new Error("数据库仍在使用，不能安全关闭和同步");
      settleOperationDailyCounts(db);
      this.notifyDatabaseClosing(name);
      closeImportTables(db);
      await this.replicaHost.close(name);
      if (db.open) db.close();
      this.databases.delete(name);
      if (replace) {
        const key = this.formatDatabaseName(name);
        retirePdfInkReaders(this.connectionIds.get(key));
        this.connectionIds.delete(key);
      }
      this.indexEnsurePromises.delete(name);
      await mainContentIndexDBManager.closeDatabase(name);
      for (const [id, dbName] of this.windowToDatabase)
        if (dbName === name) {
          if (replace) this.replacedWindows.set(id, name);
          this.windowToDatabase.delete(id);
        }
      drain.commit();
    } catch (error) {
      drain.rollback();
      throw error;
    }
  }

  private readonly manualSpace = new ManualSpaceHost(name => {
    const current = this.registeredDatabaseName(name);
    const ctx = this.replicaControlContext(current, () => {
      if (this.registeredDatabaseName(this.currentDatabaseName) !== current)
        throw Error("SPACE_REPLACED");
    });
    return { ...ctx, token: ctx.connection.connectionId };
  });
  async init() {
    const validation = readReplicaValidation();
    if (validation) {
      this.validationDatabase = validation.database;
      this.replicaHost.register(validation.database, validation.registration);
    }
    // 上传期间同代连接可短暂关闭，退出回执只核对窗口和原会话，不依赖 SQLite 句柄。
    ipcMain.handle(
      "pdf:ink-activity",
      (
        event,
        message: PdfInkActivity,
        scope?: { toolDatabaseName?: string; toolDatabaseConnection?: string }
      ) => {
        const window = BrowserWindow.fromWebContents(event.sender);
        const connectionId = scope?.toolDatabaseConnection;
        const databaseName = scope?.toolDatabaseName;
        if (
          !window ||
          window.isDestroyed() ||
          event.senderFrame !== event.sender.mainFrame ||
          !databaseName ||
          !connectionId
        )
          throw new Error("PDF_INK_SOURCE_CHANGED");
        if (message.kind === "start") {
          const registered = this.registeredDatabaseName(databaseName);
          if (this.windowToDatabase.get(window.id) !== registered)
            throw new Error("PDF_INK_SOURCE_CHANGED");
          this.assertCommandConnection(registered, connectionId);
        }
        pdfInkActivity(window, message, { databaseName, connectionId });
      }
    );
    ipcMain.handle("database-replica:status", (_event, name: string) =>
      this.replicaHost.status(name)
    );
    const checkSpaceOwner = (event: IpcMainInvokeEvent, name: string) => {
      const win = BrowserWindow.fromWebContents(event.sender);
      if (
        !win ||
        event.senderFrame !== event.sender.mainFrame ||
        this.windowToDatabase.get(win.id) !== this.registeredDatabaseName(name)
      )
        throw Error("SPACE_REPLACED");
    };
    ipcMain.handle("database-space:inspect", (event, name: string, full: boolean) => {
      checkSpaceOwner(event, name);
      return this.manualSpace.inspect(name, full);
    });
    ipcMain.handle("database-space:recover", (event, request: SpaceRequest) => {
      const check = () => checkSpaceOwner(event, request.database);
      check();
      return this.manualSpace.recover(request, check);
    });
    ipcMain.handle("database-space:run", (event, request: SpaceRequest) => {
      checkSpaceOwner(event, request.database);
      return this.manualSpace.run(request, progress =>
        event.sender.send("database-space:progress", request.runId, progress)
      );
    });
    ipcMain.handle("database-space:stop", (event, request: SpaceRequest) => {
      checkSpaceOwner(event, request.database);
      return this.manualSpace.stop(request);
    });
    ipcMain.handle("database-space:retry", (event, request: SpaceRequest) => {
      checkSpaceOwner(event, request.database);
      return this.manualSpace.retry(request);
    });
    this.operationCounts.start();
    // 无来源上下文（联动调用链）的全广播出口，须早于任何命令调用装配
    setCommandBroadcastSink((channel, args) => {
      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed()) {
          window.webContents.send(channel, ...args);
        }
      }
    });

    const connectDatabase = async (
      event: IpcMainInvokeEvent,
      name: string,
      force?: boolean,
      mode?: DatabaseConnectMode,
      source?: DatabaseReconnectSource
    ) => {
      name = this.registeredDatabaseName(name);
      const ownerWindow = BrowserWindow.fromWebContents(event.sender);
      if (this.manualSpace.busy) throw Error("SPACE_BUSY");
      this.manualSpace.cancelRecovery();
      const previousName = ownerWindow ? this.windowToDatabase.get(ownerWindow.id) : undefined;
      if (this.activations.active(name) || (previousName && this.activations.active(previousName)))
        throw new Error("REPLICA_ACTIVATION_BUSY: 正在启用增量同步，请稍后切换资料库");
      const restoring = ownerWindow && this.replacedWindows.get(ownerWindow.id) === name;
      const run = async () => {
        const connectMode: DatabaseConnectMode = mode === "normal" ? "normal" : "maintenance";
        const dbPath = libraryRegistry.databasePath(name);
        const existedBeforeConnect = this.databases.has(name);

        // 检测数据库切换
        const oldDbName = this.currentDatabaseName;
        const dbChanged = oldDbName !== name && !restoring;

        if (force && source !== "sync_upload_reconnect")
          await getPluginRegistry().invalidateChanges(name);
        if (!this.databases.has(name) || force) {
          log.info(
            `[database] create-or-connect-database start: db=${name}, dbPath=${dbPath}, force=${Boolean(force)}, mode=${connectMode}`
          );
          if (this.databases.has(name)) {
            const existing = this.databases.get(name);
            this.notifyDatabaseClosing(name);
            await this.replicaHost.close(name);
            if (existing?.open) {
              closeImportTables(existing);
              existing.close();
            }
            this.databases.delete(name);
            await mainContentIndexDBManager.closeDatabase(name);
          }
          await this.openDatabase(
            name,
            connectMode,
            source === "sync_upload_reconnect" || source === "sync_download_reconnect"
          );
        }

        name = this.registeredDatabaseName(name);
        const database = this.getDatabase(name);
        if (!database) {
          throw new Error(`No database found after connect: ${name}`);
        }

        const ensureMode = existedBeforeConnect && !force ? "warm_recheck" : "connect_or_reconnect";
        log.info(
          `[database] create-or-connect-database index ensureReady scheduled: db=${name}, mode=${ensureMode}`
        );
        this.warmIndexDatabaseInBackground(name, ensureMode);

        if (connectMode === "maintenance" && (!existedBeforeConnect || force)) {
          const checkpointStartAt = Date.now();
          const checkpointOk = this.forceCheckpoint(name);
          log.info(
            `[database] create-or-connect-database checkpoint result: db=${name}, success=${checkpointOk}, elapsedMs=${Date.now() - checkpointStartAt}`
          );
        }

        const sender = event.sender;
        const win = BrowserWindow.fromWebContents(sender);
        if (win) {
          this.windowToDatabase.set(win.id, name);
          this.replacedWindows.delete(win.id);
        }

        let connectReason: DatabaseConnectReason | null = null;
        if (source) {
          connectReason = source;
        } else if (!this.hasConnectedDatabase) {
          connectReason = "connect";
        } else if (dbChanged) {
          connectReason = "switch";
        } else if (force) {
          connectReason = "reconnect";
        } else if (!existedBeforeConnect) {
          connectReason = "connect";
        }

        if (connectReason) {
          if (!restoring) this.currentDatabaseName = name;
          if (dbChanged) {
            log.info(`Database changed from ${oldDbName} to ${name}`);
            this.notifyDatabaseChange(name);
          }
          this.notifyDatabaseConnected(name, connectReason);
          this.hasConnectedDatabase = true;
        }
        return this.commandConnection(name);
      };
      const connect = () =>
        force && this.databases.has(name)
          ? withDurableDocuments(
              {
                databaseName: name,
                reason: source ? "database-sync" : "database-change",
              },
              run
            )
          : run();
      const owner = { name };
      recoveryOwners.delete(event.sender);
      this.connectingOwners.set(event.sender.id, owner);
      try {
        if (previousName && previousName !== name)
          return await withDurableDocuments(
            { databaseName: previousName, windowId: ownerWindow?.id, reason: "database-change" },
            connect
          );
        return await connect();
      } catch (error) {
        const sender = event.sender;
        if (
          error instanceof Error &&
          error.message.startsWith("REPLICA_UNTRACKED_WRITE:") &&
          this.connectingOwners.get(sender.id) === owner &&
          ownerWindow &&
          !sender.isDestroyed() &&
          event.senderFrame === sender.mainFrame
        ) {
          const frame = sender.mainFrame;
          const location = libraryRegistry.location(name);
          const file = libraryRegistry.databasePath(name, location.locationId);
          const identity = statSync(file, { bigint: true });
          const recovery = {
            name,
            locationId: location.locationId,
            check: () => {
              const current = statSync(file, { bigint: true });
              if (
                current.dev !== identity.dev ||
                current.ino !== identity.ino ||
                sender.isDestroyed() ||
                sender.mainFrame !== frame ||
                recoveryOwners.get(sender) !== recovery ||
                this.windowToDatabase.get(ownerWindow.id) !== previousName ||
                this.getDatabase(name)?.open ||
                this.readyDatabaseTasks.has(name) ||
                libraryRegistry.location(name, location.locationId).id !== location.id
              )
                throw new Error("REPLICA_PLAN_STALE");
            },
          };
          recoveryOwners.set(sender, recovery);
        }
        throw error;
      } finally {
        if (this.connectingOwners.get(event.sender.id) === owner)
          this.connectingOwners.delete(event.sender.id);
      }
    };

    ipcMain.handle(
      "create-or-connect-database",
      async (
        event,
        name,
        force?: boolean,
        mode?: DatabaseConnectMode,
        source?: DatabaseReconnectSource
      ) => {
        await (await getLibraryCatalog()).read();
        const location = libraryRegistry.location(name);
        return libraryExecution.run(location.name, location.locationId, () =>
          connectDatabase(event, location.name, force, mode, source)
        );
      }
    );

    ipcMain.handle(
      "reconnect-database-fast",
      async (event, name, source?: DatabaseReconnectSource) => {
        const location = libraryRegistry.location(name);
        return libraryExecution.run(location.name, location.locationId, () =>
          connectDatabase(event, location.name, true, "normal", source)
        );
      }
    );

    ipcMain.handle("force-checkpoint", async (_event, name) => {
      return this.forceCheckpoint(name);
    });

    ipcMain.handle(
      "sql-query",
      async (event, input: SqlQueryInput, scope?: { toolDatabaseName?: string }) => {
        const win = BrowserWindow.fromWebContents(event.sender);
        if (!win) throw new Error("No window found");
        const toolDatabaseName = scope?.toolDatabaseName;
        const dbName = toolDatabaseName
          ? [...this.databases.keys()].find(
              name => this.formatDatabaseName(name) === this.formatDatabaseName(toolDatabaseName)
            )
          : this.windowToDatabase.get(win.id);
        if (!dbName || !this.getDatabase(dbName)) {
          return {
            error: {
              code: "SQL_EXECUTION_ERROR",
              message: "当前没有已连接的数据库。",
              hint: "请先连接一个数据库后重试。",
            },
          };
        }
        const readOnlyDb = this.openReadOnlyDatabase(dbName);
        try {
          return { result: executeReadOnlySql(readOnlyDb, input) };
        } catch (error) {
          console.warn(`[database] 只读 SQL 查询执行失败: db=${dbName}`, error);
          return {
            error: {
              code: (error as { code?: string }).code ?? "SQL_EXECUTION_ERROR",
              message: error instanceof Error ? error.message : "SQL 查询执行失败。",
              hint: (error as { hint?: string }).hint,
            },
          };
        } finally {
          readOnlyDb.close();
        }
      }
    );

    Object.keys(this.eventAndHandlers).forEach(eventName => {
      ipcMain.handle(eventName, async (event, ...args) => {
        const frame = event.senderFrame;
        if (frame?.isDestroyed()) throw new Error("资料库窗口已重新加载");
        const sender = event.sender;
        const win = BrowserWindow.fromWebContents(sender);
        if (!win) throw new Error("No window found");

        const scope = args.at(-1);
        const perfTrace = isTracedDatabaseCommand(eventName)
          ? parsePerfTrace(scope?.perfTrace)
          : undefined;
        if (!this.windowToDatabase.has(win.id)) throw new Error("资料库窗口尚未连接");
        const explicit =
          scope && typeof scope.toolDatabaseName === "string" ? scope.toolDatabaseName : undefined;
        const trackReads = explicit !== undefined && scope?.databaseReadTracking === 1;
        if (explicit !== undefined || perfTrace) args.pop();
        const dbName = explicit
          ? [...this.databases.keys()].find(
              name => this.formatDatabaseName(name) === this.formatDatabaseName(explicit)
            )
          : this.windowToDatabase.get(win.id);
        if (!dbName) throw new Error("No database name found");
        if (explicit !== undefined)
          this.assertCommandConnection(dbName, scope.toolDatabaseConnection);

        const db = this.getDatabase(dbName);
        if (!db) throw new Error("No database found");
        const readConnection = trackReads ? this.commandConnection(dbName) : undefined;

        const commandConnectionId = this.commandConnection(dbName).connectionId;
        const call = trackDatabaseCall("调用", dbName, eventName);
        try {
          const handler = this.eventAndHandlers[eventName];
          const checkCommand = () => {
            this.assertCommandConnection(dbName, commandConnectionId);
            if (
              win.isDestroyed() ||
              sender.isDestroyed() ||
              frame?.isDestroyed() ||
              frame !== event.senderFrame ||
              this.getDatabase(dbName) !== db ||
              (explicit === undefined && this.windowToDatabase.get(win.id) !== dbName)
            )
              throw new Error("DATABASE_CONNECTION_CHANGED: 资料库窗口已重新加载");
          };
          const context = {
            ...createWindowCommandContext(win),
            windowId: win.id,
            databaseName: dbName,
            connectionId: commandConnectionId,
            assertWindowDatabase: () => {
              checkCommand();
              if (this.windowToDatabase.get(win.id) !== dbName)
                throw new Error("DATABASE_CONNECTION_CHANGED: 原窗口已切换资料库");
              return resourceContextForLocation(libraryExecution.paths().location);
            },
          };
          const pending = prepareDatabaseCommand(db, handler);
          if (pending) {
            await pending;
            checkCommand();
          }
          const res = await withPerfTrace(
            perfTrace,
            {
              pid: process.pid,
              type: "main",
              windowId: win.id,
              webContentsId: sender.id,
            },
            () =>
              libraryExecution.run(dbName, libraryRegistry.location(dbName).locationId, () =>
                runDatabaseCommand(db, handler, checkCommand, () => {
                  if (!readConnection)
                    return executeDatabaseCommand(db, handler, db, ...args, context);
                  return executeDatabaseCommandWithReads(
                    db,
                    readConnection,
                    handler,
                    db,
                    ...args,
                    context
                  );
                })
              )
          );
          const elapsedMs = call.done();
          withPerfTrace(
            perfTrace,
            {
              pid: process.pid,
              type: "main",
              windowId: win.id,
              webContentsId: sender.id,
            },
            () => recordDatabaseCommand(dbName, eventName, elapsedMs, true)
          );
          // database 事件是主要 IPC 流量，计入速率统计供洪水检测（聚焦刷新风暴等）
          recordIpcCall(eventName, elapsedMs, true);
          this.notifyDatabaseWrite(dbName, eventName, res, commandConnectionId);
          return res;
        } catch (e) {
          const elapsedMs = call.failed();
          withPerfTrace(
            perfTrace,
            {
              pid: process.pid,
              type: "main",
              windowId: win.id,
              webContentsId: sender.id,
            },
            () => recordDatabaseCommand(dbName, eventName, elapsedMs, false)
          );
          recordIpcCall(eventName, elapsedMs, false);
          log.error(
            `[database] event failed: db=${dbName}, event=${eventName}, elapsedMs=${elapsedMs}`,
            e
          );
          throw e;
        }
      });
    });

    const readOnlyIndexEvents = new Set([
      "search-hybrid-content",
      "fts-search-content",
      "fts-check-index-exists",
      "get-all-fts-results",
      "vec-document-search-content",
      "vec-document-check-index-exists",
      "get-all-vec-document-results",
    ]);

    Object.keys(this.indexEventAndHandlers).forEach(eventName => {
      ipcMain.handle(eventName, async (event, ...args) => {
        const sender = event.sender;
        const win = BrowserWindow.fromWebContents(sender);
        if (!win) throw new Error("No window found");

        const scope = args.at(-1);
        const explicit =
          typeof scope?.toolDatabaseName === "string" ? scope.toolDatabaseName : undefined;
        if (explicit !== undefined) args.pop();
        const dbName = explicit
          ? [...this.databases.keys()].find(
              name => this.formatDatabaseName(name) === this.formatDatabaseName(explicit)
            )
          : this.windowToDatabase.get(win.id);
        if (!dbName) throw new Error("No database name found");
        if (explicit !== undefined)
          this.assertCommandConnection(dbName, scope.toolDatabaseConnection);

        const mainDb = this.getDatabase(dbName);
        if (!mainDb) throw new Error("No main database found");
        const readConnection =
          explicit !== undefined && scope?.databaseReadTracking === 1
            ? this.commandConnection(dbName)
            : undefined;

        await this.ensureIndexDatabaseReady(dbName, `ipc:${eventName}`);

        if (this.getDatabase(dbName) !== mainDb || !mainDb.open)
          throw new Error("DATABASE_CONNECTION_CHANGED: 原资料库连接已失效");

        const indexDb = this.getIndexDatabase(dbName);
        if (!indexDb) throw new Error("No index database found");

        const call = trackDatabaseCall("索引调用", dbName, eventName);
        if (readOnlyIndexEvents.has(eventName)) {
          try {
            const res = await libraryExecution.run(
              dbName,
              libraryRegistry.location(dbName).locationId,
              () =>
                this.indexEventAndHandlers[eventName](
                  mainDb,
                  indexDb,
                  ...args,
                  createWindowCommandContext(win)
                )
            );
            const elapsedMs = call.done();
            recordDatabaseCommand(dbName, eventName, elapsedMs, true);
            recordIpcCall(eventName, elapsedMs, true);
            if (readConnection)
              return {
                databaseReadTracking: 1,
                receipt: { ...readConnection, tables: null },
                value: res,
              };
            return res;
          } catch (e) {
            const elapsedMs = call.failed();
            recordDatabaseCommand(dbName, eventName, elapsedMs, false);
            recordIpcCall(eventName, elapsedMs, false);
            log.error(
              `[database] index event failed: db=${dbName}, event=${eventName}, elapsedMs=${elapsedMs}`,
              e
            );
            throw e;
          }
        }

        try {
          const res = await libraryExecution.run(
            dbName,
            libraryRegistry.location(dbName).locationId,
            () =>
              executeDatabaseCommand(
                indexDb,
                this.indexEventAndHandlers[eventName],
                mainDb,
                indexDb,
                ...args,
                createWindowCommandContext(win)
              )
          );
          const elapsedMs = call.done();
          recordDatabaseCommand(dbName, eventName, elapsedMs, true);
          recordIpcCall(eventName, elapsedMs, true);
          if (readConnection)
            return {
              databaseReadTracking: 1,
              receipt: { ...readConnection, tables: null },
              value: res,
            };
          return res;
        } catch (e) {
          const elapsedMs = call.failed();
          recordDatabaseCommand(dbName, eventName, elapsedMs, false);
          recordIpcCall(eventName, elapsedMs, false);
          log.error(
            `[database] index event failed: db=${dbName}, event=${eventName}, elapsedMs=${elapsedMs}`,
            e
          );
          throw e;
        }
      });
    });

    ipcMain.handle("close-database", async (_event, name, replace?: boolean) => {
      await this.assertWholeDatabaseReplacement(name);
      await this.closeForSync(name, replace === true);
    });

    ipcMain.handle("close-all-database", async () =>
      withDurableDocuments({ reason: "database-change" }, async () => {
        await this.closeAll();
      })
    );

    ipcMain.handle("get-database-path", (_, name) => {
      return libraryRegistry.databasePath(name);
    });
  }
}

export default new DatabaseModule();
