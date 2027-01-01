import OPERATION_COUNTS_INITIALIZE_SQL from "@tau/db-schema/src/operation-counts/initialize.sql?raw";
import REPLICA_SCHEMA_SQL from "@tau/db-schema/schema/main-replica.sql?raw";
import nullablePlan from "@tau/db-schema/schema/nullable-upgrade.generated.json";
import MAIN_SCHEMA_VERSION from "@tau/db-schema/schema/main-version.json";
import MAIN_SCHEMA_SQL from "@tau/db-schema/schema/main.sql?raw";
import assistantUpgrade from "@tau/db-schema/src/task-assistant/upgrade.sql?raw";
import type Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { bootstrapCalendarRecords, needsCalendarRecordBootstrap } from "./main-calendar-records";
import {
  needsContentContractStorageUpgrade,
  upgradeContentContractStorage,
} from "./main-content-contracts";
import { upgradeContentHistory } from "./main-content-history";
import { upgradeEntityIdentities } from "./main-entity-identities";
import { needsHistoryPayloadUpgrade, upgradeHistoryPayload } from "./main-history-payload";
import { needsReceiptUpgrade, upgradeCreateReceipts } from "./main-plugin-receipts";
import { needsQueryDatabaseUpgrade, upgradeQueryDatabases } from "./main-query-databases";
import { prepareReplicaMetadata } from "./main-replica-metadata";
import { upgradeReplicationKeys } from "./main-replication-keys";
import { migrateRowIds, rowIdTables, seedRowIdSequences } from "./main-row-ids";
import { upgradeWhiteboardPageKeys } from "./main-whiteboard-pages";
import DocumentTaskIdentitiesTable from "./tables/document-task-identities";
import { FEATURE_ONBOARDING_KEY } from "./tables/workspace-preferences";

const PDF_META_COLUMNS = [
  ["title", "TEXT"],
  [
    "reading_status",
    "TEXT NOT NULL DEFAULT 'unread' CHECK(reading_status IN ('unread','reading','done','archived'))",
  ],
  ["author", "TEXT"],
  ["pub_year", "INTEGER"],
  ["venue", "TEXT"],
  ["summary", "TEXT"],
  ["doi", "TEXT"],
  ["content_hash", "TEXT"],
] as const;
/** 只在新加阅读状态列时执行一次：按打开记录与读到的页推断，之后由用户与阅读器维护 */
const PDF_READING_STATUS_BACKFILL = `UPDATE pdfs SET reading_status = CASE
  WHEN last_open_time IS NULL THEN 'unread'
  WHEN page_count > 1 AND last_page >= page_count THEN 'done'
  ELSE 'reading' END`;

const PDF_READING_STATUS_MIGRATION = "migration:pdf-reading-status";

export function finishMainSchemaDataMigrations(db: Database.Database): void {
  const migrations = [
    {
      key: PDF_READING_STATUS_MIGRATION,
      sql: PDF_READING_STATUS_BACKFILL + " WHERE reading_status='unread'",
    },
    ...["video_notes", "audio_note_sources"].flatMap(table =>
      ["title", "watch_status"].flatMap(column => {
        const migration = mediaMetadataMigration(table, column, true);
        return migration ? [migration] : [];
      })
    ),
  ];
  const keys = migrations.map(migration => migration.key);
  if (
    !db
      .prepare(`SELECT 1 FROM schema_meta WHERE key IN (${keys.map(() => "?").join(",")}) LIMIT 1`)
      .get(...keys)
  )
    return;
  const pending = db.prepare("SELECT 1 FROM schema_meta WHERE key=?");
  db.transaction(() => {
    for (const migration of migrations) {
      if (!pending.get(migration.key)) continue;
      db.exec(migration.sql);
      db.prepare("DELETE FROM schema_meta WHERE key=?").run(migration.key);
    }
  }).immediate();
}

const VIDEO_NOTE_META_COLUMNS = [
  ["speakers", "TEXT DEFAULT ''"],
  ["title", "TEXT NOT NULL DEFAULT ''"],
  ["tags", "TEXT NOT NULL DEFAULT '[]'"],
  [
    "watch_status",
    "TEXT NOT NULL DEFAULT 'unwatched' CHECK(watch_status IN ('unwatched','watching','done','archived'))",
  ],
  [
    "prev_watch_status",
    "TEXT NOT NULL DEFAULT 'watching' CHECK(prev_watch_status IN ('unwatched','watching','done'))",
  ],
  [
    "auto_complete_suppressed",
    "INTEGER NOT NULL DEFAULT 0 CHECK(auto_complete_suppressed IN (0,1))",
  ],
  ["author", "TEXT NOT NULL DEFAULT ''"],
  ["venue", "TEXT NOT NULL DEFAULT ''"],
  ["memo", "TEXT NOT NULL DEFAULT ''"],
  ["duration_ms", "INTEGER"],
  ["last_position_ms", "INTEGER NOT NULL DEFAULT 0"],
  ["last_open_time", "INTEGER"],
  ["cover_path", "TEXT NOT NULL DEFAULT ''"],
  ["content_hash", "TEXT NOT NULL DEFAULT ''"],
] as const;

const AUDIO_NOTE_META_COLUMNS = [
  ["title", "TEXT NOT NULL DEFAULT ''"],
  ["tags", "TEXT NOT NULL DEFAULT '[]'"],
  [
    "watch_status",
    "TEXT NOT NULL DEFAULT 'unwatched' CHECK(watch_status IN ('unwatched','watching','done','archived'))",
  ],
  [
    "prev_watch_status",
    "TEXT NOT NULL DEFAULT 'watching' CHECK(prev_watch_status IN ('unwatched','watching','done'))",
  ],
  [
    "auto_complete_suppressed",
    "INTEGER NOT NULL DEFAULT 0 CHECK(auto_complete_suppressed IN (0,1))",
  ],
  ["author", "TEXT NOT NULL DEFAULT ''"],
  ["venue", "TEXT NOT NULL DEFAULT ''"],
  ["memo", "TEXT NOT NULL DEFAULT ''"],
  ["last_position_ms", "INTEGER NOT NULL DEFAULT 0"],
  ["last_open_time", "INTEGER"],
  ["content_hash", "TEXT NOT NULL DEFAULT ''"],
] as const;

const mediaTitleBackfillSql = (
  table: "video_notes" | "audio_note_sources",
  refType: "video-note" | "audio-note",
  hasProjectItem: boolean
) => {
  const fromProject = hasProjectItem
    ? `(SELECT NULLIF(TRIM(pi.title), '') FROM project_item pi WHERE pi.ref_id = ${table}.id AND (pi.ref_type = '${refType}' OR pi.project_item_type = '${refType}') ORDER BY pi.update_time DESC LIMIT 1),`
    : "";
  return `UPDATE ${table} SET title = COALESCE(
    ${fromProject}
    CASE WHEN json_valid(meta_info) THEN COALESCE(
      NULLIF(TRIM(json_extract(meta_info, '$.title')), ''),
      NULLIF(TRIM(json_extract(meta_info, '$.fileName')), '')
    ) END,
    ''
  ) WHERE title = ''`;
};

function mediaMetadataMigration(table: string, column: string, hasProjectItem: boolean) {
  if (table !== "video_notes" && table !== "audio_note_sources") return;
  const owner = table === "video_notes" ? "video_note_item" : "audio_note_entries";
  const foreign = table === "video_notes" ? "video_note_id" : "source_id";
  const sql =
    column === "title"
      ? mediaTitleBackfillSql(
          table,
          table === "video_notes" ? "video-note" : "audio-note",
          hasProjectItem
        )
      : column === "watch_status"
        ? `UPDATE ${table} SET watch_status='watching' WHERE watch_status='unwatched' AND auto_complete_suppressed=0 AND EXISTS(SELECT 1 FROM ${owner} n WHERE n.${foreign}=${table}.id)`
        : undefined;
  return sql ? { key: `migration:media:${table}:${column}`, sql } : undefined;
}

const schemaHash = createHash("sha1").update(MAIN_SCHEMA_SQL).digest("hex");
const independentRowIdTables = rowIdTables(MAIN_SCHEMA_SQL);
const nullable: {
  sql: string;
  columns: { table: string; column: string; type: string }[];
  definitions: Record<string, string[]>;
} = nullablePlan;

// 跳版或缺失回执的旧库仍需补齐历史加列，不能用同名但带约束的列冒充。
function applyNullableColumns(db: Database.Database) {
  const existsTable = db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name=?");
  const exists = db.prepare("SELECT 1 FROM pragma_table_xinfo(?,'main') WHERE name=?");
  for (const { table, column, type } of nullable.columns) {
    if (existsTable.get(table) && !exists.get(table, column))
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
}

function assertNullableColumns(db: Database.Database) {
  if (nullable.sql !== schemaHash) throw new Error("主库加列计划与结构不匹配");
  const definition = db
    .prepare(
      "SELECT substr(sql,instr(sql,'(')) FROM main.sqlite_schema WHERE type='table' AND name=?"
    )
    .pluck();
  for (const [table, accepted] of Object.entries(nullable.definitions)) {
    const actual = definition.get(table);
    // 旧 Windows 库保留了建表时的 CRLF，仅对不含引号和注释的简单定义统一换行。
    const sql =
      typeof actual === "string" && /^[\w\s(),]+$/.test(actual)
        ? actual.replaceAll("\r\n", "\n")
        : actual;
    if (typeof sql !== "string" || !accepted.includes(sql))
      throw new Error(`主库表 ${table} 的加列结果不符合声明，保留原资料`);
  }
}

export function assertCurrentMainSchema(db: Database.Database): void {
  const meta = Object.fromEntries(
    (
      db
        .prepare(
          "SELECT key,value FROM schema_meta WHERE key IN ('main_schema_hash','main_schema_version')"
        )
        .all() as { key: string; value: string }[]
    ).map(row => [row.key, row.value])
  );
  if (
    meta.main_schema_hash !== schemaHash ||
    meta.main_schema_version !== String(MAIN_SCHEMA_VERSION)
  )
    throw new Error(
      "REPLICA_REGISTRATION_MIGRATION_REQUIRED: 已登记资料库须显式升级，原结构与队列保留"
    );
  assertNullableColumns(db);
}

/** 版本标记仅记录初始化结果，不作为开库门禁；结构与标记同事务提交。
 *  空库（没有任何表）是新建的工作区，在同一事务里标记等待首次启动选用途。 */
export function ensureMainSchema(
  db: Database.Database,
  options?: {
    onUpgradeStart?: () => void;
    onBatch?: (completed: number) => void;
    check?: () => void;
    upgradedAt?: number;
    beforeCommit?: () => void;
  }
): void {
  prepareMainSchema(db, undefined, options);
}

function assertEmptyReplicaSchema(db: Database.Database): void {
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' LIMIT 1").get())
    throw new Error("REPLICA_TARGET_NOT_EMPTY: 配对初始化只接受全新空库，原资料与队列保留");
}

export function initializeReplicaMainSchema(db: Database.Database, generation: string): void {
  if (!/^[A-Za-z\d_-]{1,128}$/.test(generation))
    throw new Error("REPLICA_SCOPE_INVALID: 新库代次无效");
  assertEmptyReplicaSchema(db);
  prepareMainSchema(db, generation);
}

function prepareMainSchema(
  db: Database.Database,
  replicaGeneration?: string,
  options?: Parameters<typeof ensureMainSchema>[1]
): void {
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all() as { name: string }[];
  const meta = tables.some(table => table.name === "schema_meta")
    ? Object.fromEntries(
        (
          db
            .prepare(
              "SELECT key,value FROM schema_meta WHERE key IN ('main_schema_hash','main_schema_version')"
            )
            .all() as { key: string; value: string }[]
        ).map(({ key, value }) => [key, value])
      )
    : {};
  const projectionMissing = [
    "document_task_identities",
    "document_task_projection_state",
    "document_task_projection_errors",
  ].some(name => !tables.some(table => table.name === name));
  if (!tables.length && !db.prepare("SELECT 1 FROM main.sqlite_schema LIMIT 1").get())
    db.pragma("main.auto_vacuum = INCREMENTAL");
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  const lineageMissing = !tables.some(table => table.name === "entity_lineage");
  const receiptUpgrade = needsReceiptUpgrade(db);
  const queryDatabaseUpgrade = needsQueryDatabaseUpgrade(db);
  const contractStorageUpgrade = needsContentContractStorageUpgrade(db);
  const calendarRecordsBootstrap = needsCalendarRecordBootstrap(db);
  const historyPayloadUpgrade = needsHistoryPayloadUpgrade(db);
  const hashChanged = meta.main_schema_hash !== schemaHash;
  const versionChanged = meta.main_schema_version !== String(MAIN_SCHEMA_VERSION);
  const prepareTaskIdentities = () => {
    let completed = 0;
    while (!DocumentTaskIdentitiesTable.prepare(db)) {
      options?.check?.();
      options?.onBatch?.(++completed);
    }
  };
  if (
    !projectionMissing &&
    !lineageMissing &&
    !receiptUpgrade &&
    !queryDatabaseUpgrade &&
    !contractStorageUpgrade &&
    !calendarRecordsBootstrap &&
    !historyPayloadUpgrade &&
    !hashChanged &&
    !versionChanged
  ) {
    assertNullableColumns(db);
    return prepareTaskIdentities();
  }
  // 升级期间资料库不可用；每次启动都触发升级说明标记没有落住，靠 reasons 定位
  options?.onUpgradeStart?.();
  const upgradeStartAt = Date.now();
  const reasons = [
    projectionMissing && "projection",
    lineageMissing && "entity-lineage",
    receiptUpgrade && "receipts",
    queryDatabaseUpgrade && "query-databases",
    contractStorageUpgrade && "content-contracts",
    calendarRecordsBootstrap && "calendar-records",
    historyPayloadUpgrade && "history-payload",
    hashChanged && "schema-hash",
    versionChanged && "version",
  ].filter(Boolean);
  const foreignKeyErrors = () => db.pragma("foreign_key_check") as Record<string, unknown>[];
  const foreignKeyFingerprint = (row: Record<string, unknown>) =>
    JSON.stringify(row, (_key, value: unknown) =>
      typeof value === "bigint" ? value.toString() : value
    );
  db.pragma("foreign_keys = OFF");
  try {
    db.transaction(() => {
      options?.check?.();
      if (replicaGeneration !== undefined) assertEmptyReplicaSchema(db);
      const foreignKeys = new Set(foreignKeyErrors().map(foreignKeyFingerprint));
      // 旧复制表以文本为主键，仅空表可在通用整数编号升级前转换。
      prepareReplicaMetadata(db);
      migrateRowIds(db, independentRowIdTables);
      for (const table of ["project", "database_item", "vibe_learning_project"]) {
        const columns = db.pragma(`table_info(${table})`) as { name: string }[];
        if (columns.length && !columns.some(column => column.name === "desc_contracts"))
          db.exec(`ALTER TABLE ${table} ADD COLUMN desc_contracts TEXT NOT NULL DEFAULT '{}'`);
      }
      upgradeContentHistory(db);
      upgradeWhiteboardPageKeys(db);
      upgradeReplicationKeys(db, MAIN_SCHEMA_SQL);
      upgradeEntityIdentities(db, MAIN_SCHEMA_SQL);
      upgradeCreateReceipts(db, MAIN_SCHEMA_SQL);
      const exclusionColumns = db.pragma("table_info(resource_sync_blacklist)") as {
        name: string;
      }[];
      if (
        exclusionColumns.length &&
        !exclusionColumns.some(column => column.name === "resource_id")
      )
        db.exec(
          "ALTER TABLE resource_sync_blacklist ADD COLUMN resource_id TEXT CHECK(resource_id IS NULL OR (length(resource_id)=64 AND resource_id NOT GLOB '*[^0-9a-f]*'))"
        );
      const annotationColumns = db.pragma("table_info(pdf_annotations)") as { name: string }[];
      if (
        annotationColumns.length &&
        !annotationColumns.some(column => column.name === "annotation_key")
      )
        db.exec("ALTER TABLE pdf_annotations ADD COLUMN annotation_key TEXT");
      const strokeColumns = db.pragma("table_info(pdf_ink_strokes)") as { name: string }[];
      if (strokeColumns.length && !strokeColumns.some(column => column.name === "transform"))
        db.exec("ALTER TABLE pdf_ink_strokes ADD COLUMN transform TEXT");
      const operationColumns = db.pragma("table_info(operation)") as { name: string }[];
      if (operationColumns.length && !operationColumns.some(column => column.name === "subject"))
        db.exec("ALTER TABLE operation ADD COLUMN subject TEXT");
      if (
        operationColumns.length &&
        !operationColumns.some(column => column.name === "daily_bucket_id")
      )
        db.exec(
          "ALTER TABLE operation ADD COLUMN daily_bucket_id INTEGER REFERENCES operation_daily_local_buckets(id)"
        );
      db.exec(`DROP TRIGGER IF EXISTS trg_operation_subject;
        DROP TRIGGER IF EXISTS trg_operation_daily_insert;
        DROP TRIGGER IF EXISTS trg_operation_daily_update;
        DROP TRIGGER IF EXISTS trg_operation_daily_delete;
        DROP TABLE IF EXISTS operation_daily_counts;
        DROP TABLE IF EXISTS operation_recovery;
        DROP INDEX IF EXISTS idx_operation_subject_pending;`);
      db.exec("DROP INDEX IF EXISTS idx_operation_time");
      const pomodoroColumns = db.pragma("table_info(pomodoro_sessions)") as { name: string }[];
      if (
        pomodoroColumns.length &&
        !pomodoroColumns.some(column => column.name === "calendar_plan")
      )
        db.exec("ALTER TABLE pomodoro_sessions ADD COLUMN calendar_plan TEXT");
      const recurrenceColumns = db.pragma("table_info(todo_recurrence_history)") as {
        name: string;
      }[];
      if (recurrenceColumns.length)
        for (const name of ["rule_create_time", "rule_update_time"])
          if (!recurrenceColumns.some(column => column.name === name))
            db.exec(`ALTER TABLE todo_recurrence_history ADD COLUMN ${name} INTEGER`);
      for (const table of ["calendar_group", "calendar"]) {
        const columns = db.pragma(`table_info(${table})`) as { name: string }[];
        if (columns.length && !columns.some(column => column.name === "system_key"))
          db.exec(`ALTER TABLE ${table} ADD COLUMN system_key TEXT`);
      }
      if (tables.some(table => table.name === "content_documents")) {
        const columns = db.pragma("table_info(content_documents)") as { name: string }[];
        if (!columns.some(column => column.name === "state_established"))
          db.exec(
            "ALTER TABLE content_documents ADD COLUMN state_established INTEGER NOT NULL DEFAULT 0 CHECK(state_established IN (0,1))"
          );
      }
      if (tables.some(table => table.name === "calendar_event")) {
        const columns = db.pragma("table_info(calendar_event)") as { name: string }[];
        for (const [name, type] of [
          ["start_utc_ms", "INTEGER"],
          ["end_utc_ms", "INTEGER"],
          ["start_time_zone", "TEXT"],
          ["end_time_zone", "TEXT"],
          ["location", "TEXT"],
        ]) {
          if (!columns.some(column => column.name === name))
            db.exec(`ALTER TABLE calendar_event ADD COLUMN ${name} ${type}`);
        }
      }
      const calendarRecordColumns = db.pragma("table_info(calendar_event_records)") as {
        name: string;
      }[];
      if (
        calendarRecordColumns.length &&
        !calendarRecordColumns.some(column => column.name === "location")
      )
        db.exec("ALTER TABLE calendar_event_records ADD COLUMN location TEXT");
      if (tables.some(table => table.name === "todo_item")) {
        const columns = db.pragma("table_info(todo_item)") as { name: string }[];
        for (const [name, definition] of [
          [
            "priority",
            "TEXT NOT NULL DEFAULT 'none' CHECK(priority IN ('none','low','medium','high'))",
          ],
          ["tags", "TEXT NOT NULL DEFAULT '[]'"],
          ["document_task_origin", "TEXT"],
        ]) {
          if (!columns.some(column => column.name === name))
            db.exec(`ALTER TABLE todo_item ADD COLUMN ${name} ${definition}`);
        }
      }
      if (
        tables.some(table => table.name === "todo_note_link") &&
        !(db.pragma("table_info(todo_note_link)") as { name: string }[]).some(
          column => column.name === "document_task_origin"
        )
      )
        db.exec("ALTER TABLE todo_note_link ADD COLUMN document_task_origin TEXT");
      for (const [table, additions] of [
        [
          "plugin_create_receipts",
          [
            ["input_value", "TEXT"],
            ["input_contract", "TEXT"],
          ],
        ],
        ["plugin_records", [["storage_contract", "TEXT"]]],
        ["plugin_entities", [["storage_contract", "TEXT"]]],
        [
          "flashcards",
          [
            ["schedule_seed", "TEXT"],
            ["schedule_srs", "TEXT"],
            ["source_quiz_item_id", "INTEGER REFERENCES vl_quiz_item(id) ON DELETE SET NULL"],
            ["prompt_contracts", "TEXT NOT NULL DEFAULT '{}'"],
            ["detail_contracts", "TEXT NOT NULL DEFAULT '{}'"],
            ["suspended", "INTEGER NOT NULL DEFAULT 0 CHECK(suspended IN (0,1))"],
          ],
        ],
        [
          "flashcard_reviews",
          [
            ["schedule_version", "INTEGER"],
            ["schedule_context", "TEXT"],
          ],
        ],
        [
          "vl_quiz_item",
          [
            ["prompt_contracts", "TEXT NOT NULL DEFAULT '{}'"],
            ["detail_contracts", "TEXT NOT NULL DEFAULT '{}'"],
          ],
        ],
        [
          "vibe_learning_resources",
          [
            ["markdown_resource", "TEXT"],
            ["markdown_images", "TEXT"],
            ["source_content_id", "INTEGER"],
            ["thumbnail_resource", "TEXT"],
          ],
        ],
      ] as const) {
        const columns = db.pragma(`table_info(${table})`) as { name: string }[];
        if (columns.length)
          for (const [name, type] of additions)
            if (!columns.some(column => column.name === name))
              db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
      }
      // 已有复制基线的库只迁移结构，重插默认行会复活已删除的事实并使原件核验失败。
      const registered =
        tables.some(entry => entry.name === "replica_state") &&
        !!db.prepare("SELECT 1 FROM replica_state LIMIT 1").get();
      const dataMigrations: string[] = [];
      for (const [table, columns] of [
        [
          "pomodoro_presets",
          [
            ["rounds", "INTEGER NOT NULL DEFAULT 1"],
            ["break_min", "INTEGER NOT NULL DEFAULT 5"],
            ["long_break_min", "INTEGER NOT NULL DEFAULT 15"],
            ["auto_advance", "INTEGER NOT NULL DEFAULT 1"],
          ],
        ],
        [
          "pomodoro_sessions",
          [
            ["cycle_id", "INTEGER"],
            ["cycle_round", "INTEGER"],
          ],
        ],
        [
          "calendar_event_recurrence",
          [["exclude_holidays", "INTEGER NOT NULL DEFAULT 0 CHECK(exclude_holidays IN (0,1))"]],
        ],
        ["video_notes", VIDEO_NOTE_META_COLUMNS],
        ["audio_note_sources", AUDIO_NOTE_META_COLUMNS],
        ["pdfs", PDF_META_COLUMNS],
        ["ebooks", [["parse_options", "TEXT"]]],
      ] as const) {
        if (!tables.some(entry => entry.name === table)) continue;
        const existing = db.pragma(`table_info(${table})`) as { name: string }[];
        const hasProjectItem = tables.some(entry => entry.name === "project_item");
        for (const [name, definition] of columns) {
          if (existing.some(column => column.name === name)) continue;
          db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
          if (
            name === "watch_status" &&
            !tables.some(
              entry =>
                entry.name === (table === "video_notes" ? "video_note_item" : "audio_note_entries")
            )
          )
            continue;
          const migration =
            table === "pdfs" && name === "reading_status"
              ? { key: PDF_READING_STATUS_MIGRATION, sql: PDF_READING_STATUS_BACKFILL }
              : mediaMetadataMigration(table, name, hasProjectItem);
          if (migration) {
            if (registered)
              db.prepare(
                "INSERT INTO schema_meta(key,value,updated_at)VALUES(?,'pending',?) ON CONFLICT(key) DO NOTHING"
              ).run(migration.key, Date.now());
            else dataMigrations.push(migration.sql);
          }
        }
      }
      applyNullableColumns(db);
      for (const sql of dataMigrations) db.exec(sql);
      const logExists = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='data_change_log'")
        .get();
      if (
        logExists &&
        !(db.pragma("table_info(data_change_log)") as { name: string }[]).some(
          column => column.name === "action"
        )
      )
        db.exec(
          "ALTER TABLE data_change_log ADD COLUMN action TEXT CHECK(action IN ('created','updated','deleted'))"
        );
      if (
        logExists &&
        !(db.pragma("table_info(data_change_log)") as { name: string }[]).some(
          column => column.name === "origin"
        )
      )
        db.exec(
          "ALTER TABLE data_change_log ADD COLUMN origin TEXT NOT NULL DEFAULT 'app' CHECK(origin IN ('app','sync'))"
        );
      for (const trigger of [
        "trg_operation_subject",
        "trg_operation_daily_insert",
        "trg_operation_daily_update",
        "trg_operation_daily_delete",
        "trg_calendar_records_insert",
        "trg_calendar_records_update",
        "trg_calendar_records_plan_metadata",
        "trg_calendar_records_plan_time_guard",
        "trg_calendar_pomodoro_record_source",
        "trg_calendar_pomodoro_record_update",
        "trg_item_reminder_todo_reset",
        "trg_item_reminder_todo_delete",
        "trg_item_reminder_event_delete",
        "content_initial_intent",
        "content_document_blocks_reset",
        "content_article_initial_title_intent",
        "content_project_initial_title_intent",
        "content_article_title_intent",
        "content_project_title_intent",
        "content_video_title_intent",
        "content_video_initial_title_intent",
        "content_audio_title_intent",
        "content_audio_initial_title_intent",
        "calendar_time_legacy_edit",
        "calendar_time_reader_version",
        "calendar_time_first_insert",
        "calendar_time_first_update",
        "dc_todo_item_insert",
        "dc_todo_item_update",
        "dc_todo_item_meta_update",
        "dc_calendar_event_insert",
        "dc_calendar_event_update",
        "dc_calendar_event_zone_update",
        "dc_todo_group_insert",
        "dc_todo_group_update",
        "dc_calendar_insert",
        "dc_calendar_update",
        "dc_document_task_identity_insert",
        "dc_content_documents_insert",
        "dc_content_documents_update",
        "dc_content_documents_delete",
        "dc_contents_update",
        "dc_contents_delete",
        "dc_content_document_blocks_insert",
        "dc_content_document_blocks_update",
        "dc_content_document_blocks_delete",
      ])
        db.exec(`DROP TRIGGER IF EXISTS ${trigger}`);
      upgradeContentContractStorage(db);
      upgradeHistoryPayload(db);
      const assistantColumns = db.pragma("table_info(task_assistant_operation)") as {
        name: string;
      }[];
      const assistantUpgradeNeeded =
        assistantColumns.length > 0 &&
        !assistantColumns.some(column => column.name === "execution_origin");
      if (assistantUpgradeNeeded) {
        for (const name of [
          "idx_task_assistant_batch",
          "idx_task_assistant_status",
          "idx_task_assistant_expiry",
        ])
          db.exec(`DROP INDEX IF EXISTS ${name}`);
        db.exec("ALTER TABLE task_assistant_operation RENAME TO task_assistant_operation_legacy");
      }
      db.exec("DROP VIEW IF EXISTS document_task_invalid_parts");
      db.exec(replicaGeneration !== undefined || registered ? REPLICA_SCHEMA_SQL : MAIN_SCHEMA_SQL);
      assertNullableColumns(db);
      db.exec(OPERATION_COUNTS_INITIALIZE_SQL);
      if (assistantUpgradeNeeded) db.exec(assistantUpgrade);
      bootstrapCalendarRecords(db, calendarRecordsBootstrap);
      db.exec(`UPDATE content_documents SET state_established=1 WHERE state_established=0
        AND EXISTS(SELECT 1 FROM content_document_states s WHERE s.content_id=content_documents.content_id)`);
      upgradeQueryDatabases(db);
      if (projectionMissing)
        db.prepare(
          "UPDATE document_task_projection_state SET ready=0,after_content_id=0,epoch=lower(hex(randomblob(16))) WHERE id='main'"
        ).run();
      seedRowIdSequences(db, independentRowIdTables);
      if (foreignKeyErrors().some(row => !foreignKeys.has(foreignKeyFingerprint(row))))
        throw new Error("主库编号升级引入了外键不一致");
      options?.check?.();
      const write = db.prepare(
        "INSERT INTO schema_meta (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"
      );
      const now = options?.upgradedAt ?? Date.now();
      write.run("main_schema_version", String(MAIN_SCHEMA_VERSION), now);
      write.run("main_schema_hash", schemaHash, now);
      if (replicaGeneration !== undefined) write.run("local_generation", replicaGeneration, now);
      else if (tables.length === 0)
        db.prepare(
          "INSERT OR IGNORE INTO workspace_preferences (key, value, update_time) VALUES (?, ?, ?)"
        ).run(FEATURE_ONBOARDING_KEY, "pending", now);
      options?.beforeCommit?.();
    }).immediate();
  } finally {
    db.pragma("foreign_keys = ON");
  }
  console.info(
    `[database] 主库结构升级完成: fromVersion=${meta.main_schema_version ?? "none"}, fromHash=${String(meta.main_schema_hash ?? "none").slice(0, 8)}, toVersion=${MAIN_SCHEMA_VERSION}, reasons=${reasons.join(",")}, elapsedMs=${Date.now() - upgradeStartAt}`
  );
  prepareTaskIdentities();
}
