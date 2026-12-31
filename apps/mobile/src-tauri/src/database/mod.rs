pub(crate) mod actor_replacement;
mod data_change_events;
mod data_changes;
pub(crate) mod delete_database;
mod document_task_identities;
mod plugin_calendar_recurrence;
mod plugin_task_recurrence;
use rusqlite::{params, OptionalExtension};
use serde::Deserialize;
use serde_json::Value;
use tauri::AppHandle;

use crate::models::{
    ActiveDatabaseResponse, CardDetailResponse, CardListItem, CardsOverviewResponse,
    ContentDetailResponse, DatabaseItem, DatabaseListResponse, DatabaseSchemaStatusResponse,
    TagListResponse,
};
use crate::setting::{
    database_name_key, ensure_database_entry, get_active_database_name, get_database_items,
    load_or_init_setting, mutate_setting_value, normalize_database_name, set_active_database_name,
};

mod article;
mod assistant_mutations;
mod assistant_tasks;
pub use assistant_mutations::*;
mod calendar;
mod calendar_holidays;
mod calendar_time;
pub(crate) mod capture;
pub(crate) mod capture_registration;
mod collaboration;
mod common;
#[cfg(native_pdf)]
pub(crate) use common::DatabaseCommandContext;
mod content_contracts;
pub(crate) use content_contracts::{ensure_source, entity_reference};
mod content_intent_history;
mod content_intents;
mod content_preparation;
mod file_source_preparation;
pub(crate) mod legacy_history_payload;
mod legacy_sync_schema;
pub(crate) mod local_compaction;
pub(crate) mod manual_space;
mod media_notes;
mod operation_counts;
mod pdf_preparation;
pub(crate) mod pdf_session_preparation;
pub(crate) mod recovery_rows;
mod related_chats;
pub(crate) mod replica_bootstrap;
pub(crate) mod replica_changeset_transfer;
mod replica_field_capture;
mod replica_field_objects;
mod replica_json;
pub(crate) mod replica_library;
pub(crate) mod replica_library_bootstrap;
pub(crate) mod replica_library_lock;
pub(crate) mod replica_library_publication;
mod replica_metadata_pack;
mod replica_recovery;
mod replica_reference;
mod replica_reference_storage;
pub(crate) mod replica_registration;
mod replica_rollup;
mod replica_row_reencoding;
pub(crate) mod replica_upgrade;
mod replica_upgrade_unknown;

mod content_projection;
pub use content_preparation::{
    ContentCacheConfirmation, ContentPreparationPage, ContentPreparationPagePayload,
};
mod content_state;
pub use content_state::{
    ContentDocumentStateWrite, ContentStateReadResponse, ReadContentStatePayload,
};
mod contract_storage;
mod diary;
mod document_task_header;
mod ebooks;
mod entity_context;
mod entity_refs_index;
mod flashcard;
mod home_stats;
mod index_db;
mod main_connection;
mod whiteboards;
pub(crate) use main_connection::MainConnection;
mod migrator;
mod note_links;
pub use note_links::*;
mod plugin_app;
mod query_database_migration;
pub use plugin_app::*;
mod plugin_data;
mod plugin_events;
mod plugin_excerpts;
pub use plugin_excerpts::*;
mod plugin_document_tasks;
mod plugin_entities;
mod plugin_kv;
mod plugin_links;
pub(crate) mod plugin_own_data;
mod plugin_own_query;
mod plugin_records;
mod plugin_storage;
pub use plugin_own_data::*;
mod plugin_create_receipts;
mod plugin_directories;
mod plugin_projects;
mod plugin_schedule_data;
mod plugin_task_dates;
mod plugin_task_snapshots;
mod plugin_tasks;
pub use plugin_data::*;
pub use plugin_tasks::*;
mod pomodoro;
pub use plugin_kv::*;
pub(crate) mod capture_exchange;
pub(crate) mod capture_isolation;
mod inline_capture;
mod project;
mod query;
mod random_walk;
mod reconcile;
mod reminders;
#[allow(dead_code)]
pub(crate) mod replica_commit;
mod replica_diagnostics;
pub(crate) use replica_diagnostics::record_history;
pub(crate) mod replica_exchange;
#[allow(dead_code)]
mod replica_native;
pub(crate) mod replica_resource_gc;
pub(crate) mod replica_snapshot;
pub(crate) mod replica_storage;
mod schema;
mod search;
mod sql_query;
mod sql_snapshot;
pub(crate) mod startup_recovery;
mod todo;
mod todo_calendar_sync;

pub use article::*;
pub use assistant_tasks::*;
pub use calendar::*;
pub use calendar_holidays::*;
pub use collaboration::*;
pub use diary::*;
pub use ebooks::*;
pub use entity_context::*;
pub use entity_refs_index::*;
pub use flashcard::*;
pub use home_stats::*;
pub use index_db::reset_index_database;
pub use media_notes::*;
pub use pomodoro::*;
pub use project::*;
pub use random_walk::*;
pub use reminders::*;
pub use schema::ensure_database_file;
pub(crate) use schema::{database_generation as connection_generation, ActiveConnection};
pub(crate) use schema::{install_download, open_active_database};
pub use sql_query::*;
pub use todo::*;
pub use whiteboards::*;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateQuickCardPayload {
    pub resource_scope: Option<crate::library_resources::ResourceScope>,
    pub contracts: Option<Value>,
    pub content: Value,
    pub count: i64,
    pub tags: Option<Vec<String>>,
}

#[cfg(test)]
pub(crate) fn resource_input_read(conn: &rusqlite::Connection, id: i64) -> Result<Value, String> {
    Ok(
        serde_json::json!({"detail":query::query_content_detail(conn,id)?,"state":content_state::read_response(conn,id)?}),
    )
}
#[cfg(test)]
pub(crate) fn resource_plugin_read(
    conn: &rusqlite::Connection,
    reference: &str,
    plugin: &str,
) -> Result<Value, String> {
    plugin_data::read_content(conn, reference, plugin)
}
pub(crate) fn ensure_resource_source(conn: &mut rusqlite::Connection) -> Result<(), String> {
    let tx = capture::transaction_with_behavior(conn, rusqlite::TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    if tx
        .query_row("SELECT EXISTS(SELECT 1 FROM replica_state)", [], |row| {
            row.get::<_, bool>(0)
        })
        .map_err(|e| e.to_string())?
    {
        return Err("RESOURCE_MIGRATION_REQUIRED: 资料库身份尚未接管旧复制日志".into());
    }
    content_contracts::ensure_source(&tx, common::now_millis())?;
    tx.commit().map_err(|e| e.to_string())
}

pub(crate) fn has_replica_material(conn: &rusqlite::Connection) -> Result<bool, String> {
    replica_registration::has_replica_material(conn)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCardTagsPayload {
    pub id: i64,
    pub tags: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCardLinksPayload {
    pub id: i64,
    pub links: Vec<i64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CardsByIdsPayload {
    pub ids: Vec<i64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateContentPayload {
    pub document_state: Option<ContentDocumentStateWrite>,
    pub expected_generation: Option<String>,
    pub expected_database_name: Option<String>,
    pub expected_source_id: Option<String>,
    pub contracts: Option<Value>,
    pub expected_revision: Option<String>,
    pub expected_document_id: Option<String>,
    pub content_id: i64,
    pub content: Value,
    pub count: i64,
}

/// 内容快照落库的共享实现（update_content 与协作投影共用）：
/// 更新 contents 行并联动卡片更新时间、操作记录与日记时间戳。返回受影响行数。
fn write_content_snapshot(
    tx: &rusqlite::Transaction,
    content_id: i64,
    content: &Value,
    count: i64,
    now: i64,
    code: &str,
    contracts: Option<&Value>,
    expected_revision: Option<&str>,
    expected_document_id: Option<&str>,
    expected_source_id: Option<&str>,
) -> Result<i64, String> {
    write_content_snapshot_in_zone(
        tx,
        content_id,
        content,
        count,
        now,
        code,
        contracts,
        expected_revision,
        expected_document_id,
        expected_source_id,
        None,
        None,
    )
}
fn write_content_snapshot_in_zone(
    tx: &rusqlite::Transaction,
    content_id: i64,
    content: &Value,
    count: i64,
    now: i64,
    code: &str,
    contracts: Option<&Value>,
    expected_revision: Option<&str>,
    expected_document_id: Option<&str>,
    expected_source_id: Option<&str>,
    zone: Option<calendar_time::CalendarTimeZone>,
    canonical_state: Option<&content_state::PreparedContentState>,
) -> Result<i64, String> {
    let already_current = canonical_state.is_none()
        && expected_revision.is_some()
        && tx
            .query_row(
                "SELECT revision FROM content_documents WHERE content_id=?1",
                [content_id],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(|e| e.to_string())?
            .is_some_and(|revision| Some(revision.as_str()) != expected_revision);
    let had_tasks = tx
        .query_row(
            "SELECT COALESCE(instr(content,'check-list-item'),0)>0 FROM content_snapshots WHERE id=?1",
            [content_id],
            |row| row.get::<_, bool>(0),
        )
        .optional()
        .map_err(|e| e.to_string())?
        .unwrap_or(false);
    content_contracts::write(
        tx,
        content_id,
        content,
        contracts,
        expected_revision,
        expected_document_id,
        expected_source_id,
        now,
        canonical_state,
    )?;
    // 旧修订仅在契约层确认同内容重试后到达这里，不能再制造时间、流水或捕获事实。
    if already_current {
        return tx
            .query_row(
                "SELECT update_time FROM contents WHERE id=?1",
                [content_id],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string());
    }
    let normalized_content = if content.is_array() {
        content.clone()
    } else {
        Value::Array(vec![])
    };
    let serialized_content = serde_json::to_string(&normalized_content)
        .map_err(|e| format!("{code}: Failed to serialize content: {e}"))?;

    let content_changed = tx
        .execute(
            "
            UPDATE contents
            SET content = ?1, count = ?2, update_time = ?3
            WHERE id = ?4
            ",
            params![serialized_content, count, now, content_id],
        )
        .map_err(|e| format!("{code}: Failed to update content: {e}"))?;
    if content_changed == 0 {
        return Err("CONTENT_NOT_FOUND: content does not exist".to_string());
    }
    assistant_tasks::reconcile_document_links_in_zone(
        tx,
        content_id,
        Some(&normalized_content),
        zone,
    )?;

    let mut linked_card_ids: Vec<i64> = vec![];
    {
        let mut stmt = tx
            .prepare(
                "
                SELECT id
                FROM cards
                WHERE content_id = ?1
                ",
            )
            .map_err(|e| format!("{code}: Failed to prepare linked cards query: {e}"))?;
        let mut rows = stmt
            .query(params![content_id])
            .map_err(|e| format!("{code}: Failed to query linked cards: {e}"))?;
        while let Some(row) = rows
            .next()
            .map_err(|e| format!("{code}: Failed to read linked cards: {e}"))?
        {
            let card_id = row
                .get::<_, i64>(0)
                .map_err(|e| format!("{code}: Failed to parse linked card id: {e}"))?;
            linked_card_ids.push(card_id);
        }
    }

    tx.execute(
        "
        UPDATE cards
        SET update_time = ?1
        WHERE content_id = ?2
        ",
        params![now, content_id],
    )
    .map_err(|e| format!("{code}: Failed to update linked cards: {e}"))?;

    tx.execute(
        "
        INSERT INTO operation (operation_time, operation_id, operation_content_type, operation_action)
        VALUES (?1, ?2, 'content', 'update')
        ",
        params![now, content_id],
    )
    .map_err(|e| format!("{code}: Failed to write content operation: {e}"))?;

    for card_id in linked_card_ids {
        tx.execute(
            "
            INSERT INTO operation (operation_time, operation_id, operation_content_type, operation_action)
            VALUES (?1, ?2, 'card', 'update')
            ",
            params![now, card_id],
        )
        .map_err(|e| format!("{code}: Failed to write card operation: {e}"))?;
    }

    if had_tasks {
        common::write_operation(tx, "todo", "update", 0, now)?;
    }
    diary::touch_content_diaries(tx, content_id, now)?;
    Ok(content_changed as i64)
}

#[tauri::command]
pub fn list_databases(app: AppHandle) -> Result<DatabaseListResponse, String> {
    let setting = load_or_init_setting(&app)?;
    Ok(DatabaseListResponse {
        active_database: get_active_database_name(&setting),
        databases: get_database_items(&setting),
    })
}

#[tauri::command]
pub fn get_active_database_size(app: AppHandle) -> Result<u64, String> {
    schema::active_database_size_bytes(&app)
}

#[tauri::command]
pub fn create_database(app: AppHandle, name: String) -> Result<DatabaseItem, String> {
    let _ai_switch = crate::ai::lifecycle::begin_switch()?;
    let db_name = normalize_database_name(&name)?;
    create_and_activate(&app, &db_name)
}

fn create_and_activate(app: &AppHandle, db_name: &str) -> Result<DatabaseItem, String> {
    let root = crate::setting::resolve_app_dir(app)?;
    let _lease = replica_library_lock::acquire(&root, db_name)?;
    let target_key = database_name_key(db_name);
    let setting = load_or_init_setting(app)?;
    if get_database_items(&setting)
        .iter()
        .any(|db| database_name_key(&db.name) == target_key)
        || crate::library_files::discover(&root)?
            .iter()
            .any(|name| database_name_key(name) == target_key)
    {
        return Err("DB_ALREADY_EXISTS: 该数据库已存在".into());
    }
    crate::library_files::create(
        &root,
        db_name,
        |path| {
            let conn = rusqlite::Connection::open(path).map_err(|e| e.to_string())?;
            migrator::ensure_main_schema(&conn)
        },
        || {
            mutate_setting_value(app, |setting| {
                ensure_database_entry(setting, db_name);
                set_active_database_name(setting, db_name);
                Ok(())
            })
        },
    )?;
    crate::ai::lifecycle::invalidate_all();
    crate::plugin_transport::invalidate();
    reconcile::trigger_reconcile(app, db_name);
    Ok(DatabaseItem {
        name: db_name.to_owned(),
        version: 0,
    })
}

#[tauri::command]
pub fn set_active_database(app: AppHandle, name: String) -> Result<ActiveDatabaseResponse, String> {
    let _ai_switch = crate::ai::lifecycle::begin_switch()?;
    let existing = load_or_init_setting(&app)?;
    let mut items = get_database_items(&existing);
    let recovered = if items.is_empty() {
        crate::library_files::discover(&crate::setting::resolve_app_dir(&app)?)?
    } else {
        vec![]
    };
    items.extend(recovered.iter().map(|name| DatabaseItem {
        name: name.clone(),
        version: 0,
    }));
    let requested = crate::setting::stored_database_name(&name)?;
    let key = database_name_key(&requested);
    let item = items
        .iter()
        .find(|db| db.name == requested)
        .or_else(|| items.iter().find(|db| database_name_key(&db.name) == key));
    let Some(item) = item else {
        let created = create_and_activate(&app, &normalize_database_name(&name)?)?;
        return Ok(ActiveDatabaseResponse {
            active_database: created.name,
            created: true,
            replica_upgrade_required: false,
        });
    };
    let db_name = item.name.clone();
    let replica_upgrade_required = match ensure_database_file(&app, &db_name) {
        Ok(()) => false,
        Err(error) if error.starts_with("REPLICA_UPGRADE_REQUIRED:") => true,
        Err(error) => return Err(error),
    };
    let (created, changed) = mutate_setting_value(&app, |setting| {
        let changed = get_active_database_name(setting) != db_name;
        for name in &recovered {
            ensure_database_entry(setting, name);
        }
        let created = ensure_database_entry(setting, &db_name);
        set_active_database_name(setting, &db_name);
        Ok((created, changed))
    })?;
    if changed {
        crate::ai::lifecycle::invalidate_all();
        crate::plugin_transport::invalidate();
    }
    if !replica_upgrade_required {
        reconcile::trigger_reconcile(&app, &db_name);
    }

    Ok(ActiveDatabaseResponse {
        active_database: db_name,
        created,
        replica_upgrade_required,
    })
}

pub fn trigger_reconcile_for_database(app: &AppHandle, db_name: &str) {
    reconcile::trigger_reconcile(app, db_name);
}

pub fn resolve_embedding_fingerprint_for_setting(setting: &Value) -> String {
    index_db::resolve_embedding_fingerprint_from_setting(setting)
}

fn count_non_internal_tables(conn: &rusqlite::Connection) -> Result<i64, String> {
    conn.query_row(
        "SELECT COUNT(1) FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
        [],
        |row| row.get::<_, i64>(0),
    )
    .map_err(|e| format!("DB_OPEN_FAILED: Failed to count tables: {e}"))
}

#[tauri::command]
pub fn get_database_schema_status(
    app: AppHandle,
    name: Option<String>,
) -> Result<DatabaseSchemaStatusResponse, String> {
    let setting = load_or_init_setting(&app)?;
    let db_name = if let Some(raw_name) = name {
        let requested = crate::setting::stored_database_name(&raw_name)?;
        let items = get_database_items(&setting);
        let key = database_name_key(&requested);
        items
            .iter()
            .find(|db| db.name == requested)
            .or_else(|| items.iter().find(|db| database_name_key(&db.name) == key))
            .ok_or("DB_NOT_INITIALIZED: 资料库未登记")?
            .name
            .clone()
    } else {
        get_active_database_name(&setting)
    };
    if db_name.is_empty() {
        return Err("DB_NOT_INITIALIZED: 尚未创建数据库".into());
    }

    let main_conn = schema::open_database_by_name(&app, &db_name)?;
    let index_conn = index_db::open_index_database(&app, &db_name)?;

    let main_schema_version = migrator::get_meta(&main_conn, "main_schema_version")?
        .and_then(|v| v.parse::<i64>().ok())
        .unwrap_or(0);
    let index_schema_version = migrator::get_meta(&index_conn, "index_schema_version")?
        .and_then(|v| v.parse::<i64>().ok())
        .unwrap_or(0);
    let main_schema_hash = migrator::get_meta(&main_conn, "main_schema_hash")?.unwrap_or_default();
    let index_schema_hash =
        migrator::get_meta(&index_conn, "index_schema_hash")?.unwrap_or_default();

    Ok(DatabaseSchemaStatusResponse {
        database_name: db_name,
        main_schema_version,
        index_schema_version,
        main_schema_hash,
        index_schema_hash,
        main_table_count: count_non_internal_tables(&main_conn)?,
        index_table_count: count_non_internal_tables(&index_conn)?,
    })
}

#[tauri::command]
pub fn get_cards_overview(
    app: AppHandle,
    page: u32,
    page_size: u32,
    query: Option<String>,
    tag: Option<String>,
    untagged: Option<bool>,
    sort: Option<String>,
) -> Result<CardsOverviewResponse, String> {
    let conn = schema::open_active_database(&app)?;
    query::query_cards_overview(
        &conn,
        page,
        page_size,
        query.as_deref(),
        tag.as_deref(),
        untagged,
        sort.as_deref(),
    )
}

#[tauri::command]
pub async fn get_batch_items(
    app: AppHandle,
    payload: query::BatchItemsPayload,
    context: common::DatabaseCommandContext,
) -> Result<Vec<query::BatchItem>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let conn = common::open_scoped_database(&app, Some(&context))?;
        query::query_batch_items(&conn, &payload)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn get_card_tags(app: AppHandle) -> Result<TagListResponse, String> {
    let conn = schema::open_active_database(&app)?;
    query::query_card_tags(&conn)
}

#[tauri::command]
pub fn search_all_content(
    app: AppHandle,
    query: String,
    page: Option<u32>,
    page_size: Option<u32>,
    types: Option<Vec<String>>,
    plugin_entity_kinds: Option<Vec<crate::models::PluginEntityKindFilter>>,
) -> Result<crate::models::UnifiedSearchResponse, String> {
    let conn = schema::open_active_database(&app)?;
    let page = page.unwrap_or(1);
    let page_size = page_size.unwrap_or(20);
    let (search_mode, total, items, type_counts) = search::query_unified_search(
        &conn,
        &query,
        types.as_deref(),
        page,
        page_size,
        plugin_entity_kinds.as_deref(),
    )?;
    Ok(crate::models::UnifiedSearchResponse {
        total,
        page: page.max(1),
        page_size: page_size.clamp(1, 100),
        query: query.trim().to_string(),
        search_mode,
        items,
        type_counts,
    })
}

#[tauri::command]
pub fn get_card_detail(
    app: AppHandle,
    id: i64,
    context: Option<common::DatabaseCommandContext>,
) -> Result<CardDetailResponse, String> {
    let conn = common::open_scoped_database(&app, context.as_ref())?;
    query::query_card_detail(&conn, id)
}

#[tauri::command]
pub fn get_content_detail(
    app: AppHandle,
    content_id: i64,
    context: Option<common::DatabaseCommandContext>,
) -> Result<ContentDetailResponse, String> {
    let conn = common::open_scoped_database(&app, context.as_ref())?;
    query::query_content_detail(&conn, content_id)
}

#[tauri::command]
pub fn create_quick_card(
    app: AppHandle,
    payload: CreateQuickCardPayload,
) -> Result<CardDetailResponse, String> {
    let mut conn = schema::open_active_database(&app)?;
    let database = conn.database_name().to_owned();
    let card = create_quick_card_in(&mut conn, payload, &database)?;
    reconcile::trigger_reconcile(&app, &database);
    Ok(card)
}

pub(crate) fn create_quick_card_in(
    conn: &mut rusqlite::Connection,
    payload: CreateQuickCardPayload,
    database: &str,
) -> Result<CardDetailResponse, String> {
    crate::library_resources::check_write_scope(conn, database, payload.resource_scope.as_ref())?;
    let normalized_content = if payload.content.is_array() {
        payload.content
    } else {
        Value::Array(vec![])
    };
    let (normalized_content, contracts) =
        content_contracts::prepare_new(&normalized_content, payload.contracts.as_ref())?;
    let serialized_content = serde_json::to_string(&normalized_content)
        .map_err(|e| format!("CARD_CONTENT_INVALID: Failed to serialize content: {e}"))?;
    let normalized_count = payload.count.max(0);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0);

    let tx = capture::transaction(conn)
        .map_err(|e| format!("CARD_CREATE_FAILED: Failed to begin transaction: {e}"))?;

    tx.execute(
        "
        INSERT INTO contents (id, create_time, update_time, content, count, ref_count)
        VALUES (?5, ?1, ?2, ?3, ?4, 1)
        ",
        params![
            now,
            now,
            serialized_content,
            normalized_count,
            assistant_tasks::next_id(&tx, "contents")?
        ],
    )
    .map_err(|e| format!("CARD_CREATE_FAILED: Failed to insert content: {e}"))?;
    let content_id = tx.last_insert_rowid();
    content_contracts::write(
        &tx,
        content_id,
        &normalized_content,
        Some(&contracts),
        None,
        None,
        None,
        now,
        None,
    )?;

    let serialized_tags = normalize_card_tags(payload.tags.unwrap_or_default())?;
    tx.execute(
        "
        INSERT INTO cards (create_time, update_time, tags, content_id, is_top)
        VALUES (?1, ?2, ?3, ?4, 0)
        ",
        params![now, now, serialized_tags, content_id],
    )
    .map_err(|e| format!("CARD_CREATE_FAILED: Failed to insert card: {e}"))?;
    let card_id = tx.last_insert_rowid();

    tx.execute(
        "
        INSERT INTO operation (operation_time, operation_id, operation_content_type, operation_action)
        VALUES (?1, ?2, 'content', 'insert')
        ",
        params![now, content_id],
    )
    .map_err(|e| format!("CARD_CREATE_FAILED: Failed to write content operation: {e}"))?;

    tx.execute(
        "
        INSERT INTO operation (operation_time, operation_id, operation_content_type, operation_action)
        VALUES (?1, ?2, 'card', 'insert')
        ",
        params![now, card_id],
    )
    .map_err(|e| format!("CARD_CREATE_FAILED: Failed to write card operation: {e}"))?;

    tx.commit()
        .map_err(|e| format!("CARD_CREATE_FAILED: Failed to commit transaction: {e}"))?;

    query::query_card_detail(conn, card_id)
}

#[tauri::command]
pub async fn database_generation(app: AppHandle, name: String) -> Result<String, String> {
    // 旧库后台准备可能持有连接锁，身份读取不能阻塞 UI 线程。
    tauri::async_runtime::spawn_blocking(move || {
        let conn = schema::open_active_database(&app)?;
        if conn.database_name() != name {
            return Err("DATABASE_REPLACED: 资料库已切换".into());
        }
        schema::database_generation(&conn)
    })
    .await
    .map_err(|_| "DB_OPEN_FAILED: 资料库身份读取中断".to_owned())?
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContentUpdateResponse {
    #[serde(flatten)]
    detail: ContentDetailResponse,
    content_changed: bool,
}

#[tauri::command]
pub fn update_content(
    app: AppHandle,
    payload: UpdateContentPayload,
) -> Result<ContentUpdateResponse, String> {
    let mut conn = schema::open_active_database(&app)?;
    let database_name = conn.database_name().to_string();
    let content_changed = update_content_snapshot(&mut conn, &payload, &database_name)?;
    if content_changed {
        let mut index = reconcile::IndexScope::default();
        index.observe("contents", Some(payload.content_id));
        reconcile::enqueue(&app, &database_name, index);
    }
    Ok(ContentUpdateResponse {
        detail: query::query_content_detail(&conn, payload.content_id)?,
        content_changed,
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContentEntityReferencePayload {
    expected_database_name: String,
    expected_generation: String,
    expected_source_id: Option<String>,
    kind: String,
    id: i64,
    created_at: i64,
}
#[tauri::command]
pub fn prepare_content_entity_reference(
    app: AppHandle,
    payload: ContentEntityReferencePayload,
) -> Result<Option<Value>, String> {
    let mut conn = schema::open_active_database(&app)?;
    if conn.database_name() != payload.expected_database_name {
        return Err("DATABASE_REPLACED: 资料库已切换".into());
    }
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let source: Option<String> = tx
        .query_row(
            "SELECT source_id FROM library_identity WHERE id=1",
            [],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if schema::database_generation(&tx)? != payload.expected_generation
        || payload
            .expected_source_id
            .as_ref()
            .is_some_and(|expected| Some(expected) != source.as_ref())
    {
        return Err("DATABASE_REPLACED: 实体身份准备上下文已失效".into());
    }
    let result =
        content_contracts::entity_reference(&tx, &payload.kind, payload.id, payload.created_at)?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(result)
}

#[tauri::command]
pub fn read_content_state(
    app: AppHandle,
    payload: ReadContentStatePayload,
) -> Result<Option<ContentStateReadResponse>, String> {
    let mut conn = schema::open_active_database(&app)?;
    if conn.database_name() != payload.expected_database_name {
        return Err("DATABASE_REPLACED: 资料库已切换".into());
    }
    schema::database_generation(&conn)?;
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    if schema::database_generation(&tx)? != payload.expected_generation {
        return Err("DATABASE_REPLACED: 正文读取上下文已失效".into());
    }
    let result = content_state::read_current(&tx, &payload)?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(result)
}

#[tauri::command]
pub async fn read_content_preparation_page(
    app: AppHandle,
    payload: ContentPreparationPagePayload,
) -> Result<ContentPreparationPage, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut conn = schema::open_active_database(&app)?;
        if conn.database_name() != payload.expected_database_name {
            return Err("DATABASE_REPLACED: 资料库已切换".into());
        }
        content_preparation::read_current_page(&mut conn, &payload)
    })
    .await
    .map_err(|_| "CONTENT_PREPARATION_FAILED: 正文准备分页读取中断".to_owned())?
}

#[tauri::command]
pub async fn settle_operation_daily_counts(
    app: AppHandle,
    expected_database_name: String,
    expected_generation: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let conn = schema::open_active_database(&app)?;
        if conn.database_name() != expected_database_name
            || schema::database_generation(&conn)? != expected_generation
        {
            return Err("DATABASE_REPLACED: 活动统计上下文已失效".into());
        }
        operation_counts::maintain(&conn, chrono::Utc::now().timestamp_millis(), true)
    })
    .await
    .map_err(|_| "活动统计结算中断".to_owned())?
}

pub(crate) fn cache_adoption_scope(
    conn: &rusqlite::Connection,
    metadata: &serde_json::Value,
) -> Result<(), String> {
    let source = &metadata["source"];
    let generation = source["generation"]
        .as_str()
        .ok_or("DATABASE_REPLACED: 恢复缺少资料库代次")?;
    if metadata["id"]
        != format!(
            "local:{}:{}:{}",
            source["librarySourceId"].as_str().unwrap_or(""),
            source["contentDocumentId"].as_str().unwrap_or(""),
            generation
        )
    {
        return Err("CONTENT_SOURCE_CONFLICT: 恢复缓存寻址不属于当前资料".into());
    }
    if content_preparation::scope(conn, generation)?
        != source["librarySourceId"].as_str().unwrap_or("")
    {
        return Err("CONTENT_SOURCE_CONFLICT: 恢复资料库来源已变化".into());
    }
    let matches:bool=conn.query_row("SELECT EXISTS(SELECT 1 FROM contents c JOIN content_documents d ON d.content_id=c.id WHERE c.id=?1 AND c.create_time=?2 AND d.document_id=?3) AND NOT EXISTS(SELECT 1 FROM collaboration_bindings WHERE content_id=?1)",rusqlite::params![source["contentId"].as_i64(),source["contentCreatedAt"].as_i64(),source["contentDocumentId"].as_str()],|row|row.get(0)).map_err(|e|e.to_string())?;
    if !matches {
        return Err("CONTENT_SOURCE_CONFLICT: 恢复正文已删除或来源已变化".into());
    }
    Ok(())
}

pub(crate) fn content_preparation_scope(
    app: &AppHandle,
    database: &str,
    generation: &str,
) -> Result<Option<String>, String> {
    let conn = schema::open_active_database(app)?;
    if conn.database_name() != database {
        return Err("DATABASE_REPLACED: 资料库已切换".into());
    }
    content_preparation::scan_scope(&conn, generation)
}

pub(crate) fn history_generation(conn: &rusqlite::Connection) -> Result<String, String> {
    schema::database_generation(conn)
}

pub(crate) fn content_cache_receipt_matches(
    app: &AppHandle,
    payload: &ContentCacheConfirmation,
) -> Result<bool, String> {
    let mut conn = schema::open_active_database(app)?;
    if conn.database_name() != payload.expected_database_name {
        return Err("DATABASE_REPLACED: 资料库已切换".into());
    }
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let result = content_preparation::receipt_matches(&tx, payload)?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(result)
}

pub(crate) fn update_content_snapshot(
    conn: &mut rusqlite::Connection,
    payload: &UpdateContentPayload,
    database_name: &str,
) -> Result<bool, String> {
    schema::database_generation(conn)?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0);

    let tx = capture::transaction(conn)
        .map_err(|e| format!("CONTENT_UPDATE_FAILED: Failed to begin transaction: {e}"))?;
    if payload
        .expected_database_name
        .as_deref()
        .is_some_and(|expected| expected != database_name)
        || payload.expected_generation.as_deref().unwrap_or("") != schema::database_generation(&tx)?
    {
        return Err("DATABASE_REPLACED: 正文写入上下文已失效".into());
    }
    collaboration::assert_content_local(&tx, payload.content_id)?;
    let state_context = content_state::ContentStateContext {
        generation: payload.expected_generation.as_deref(),
        content_id: payload.content_id,
        source_id: payload.expected_source_id.as_deref(),
        document_id: payload.expected_document_id.as_deref(),
        revision: payload.expected_revision.as_deref(),
    };
    let state = payload
        .document_state
        .as_ref()
        .map(|state| {
            content_state::prepare(
                &tx,
                &state_context,
                &payload.content,
                payload.contracts.as_ref(),
                state,
            )
        })
        .transpose()?;
    let changed = state
        .as_ref()
        .is_none_or(|prepared| !prepared.already_committed);
    let metadata_only = state
        .as_ref()
        .map(|state| {
            state.write_metadata(
                &tx,
                &state_context,
                &payload.content,
                payload.contracts.as_ref(),
                now,
            )
        })
        .transpose()?
        .unwrap_or(false);
    if !metadata_only {
        write_content_snapshot_in_zone(
            &tx,
            payload.content_id,
            &payload.content,
            payload.count,
            now,
            "CONTENT_UPDATE_FAILED",
            payload.contracts.as_ref(),
            payload.expected_revision.as_deref(),
            payload.expected_document_id.as_deref(),
            payload.expected_source_id.as_deref(),
            None,
            state.as_ref(),
        )?;
    }
    if let Some(state) = state {
        content_state::commit(&tx, payload.content_id, state)?;
    }
    tx.commit()
        .map_err(|e| format!("CONTENT_UPDATE_FAILED: Failed to commit transaction: {e}"))?;

    Ok(changed)
}

fn normalize_card_tags(tags: Vec<String>) -> Result<String, String> {
    let mut seen = std::collections::HashSet::new();
    let normalized: Vec<String> = tags
        .into_iter()
        .map(|tag| tag.trim().to_string())
        .filter(|tag| !tag.is_empty() && seen.insert(tag.clone()))
        .collect();
    serde_json::to_string(&normalized)
        .map_err(|e| format!("CARD_UPDATE_FAILED: Failed to serialize tags: {e}"))
}

#[tauri::command]
pub fn update_card_tags(
    app: AppHandle,
    payload: UpdateCardTagsPayload,
    context: Option<common::DatabaseCommandContext>,
) -> Result<CardDetailResponse, String> {
    let serialized_tags = normalize_card_tags(payload.tags)?;
    let mut conn = common::open_scoped_database(&app, context.as_ref())?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0);

    let tx = conn
        .transaction()
        .map_err(|e| format!("CARD_UPDATE_FAILED: Failed to begin transaction: {e}"))?;

    let changed = tx
        .execute(
            "
            UPDATE cards
            SET tags = ?1, update_time = ?2
            WHERE id = ?3
            ",
            params![serialized_tags, now, payload.id],
        )
        .map_err(|e| format!("CARD_UPDATE_FAILED: Failed to update card tags: {e}"))?;
    if changed == 0 {
        return Err("CARD_NOT_FOUND: card does not exist".to_string());
    }

    tx.execute(
        "
        INSERT INTO operation (operation_time, operation_id, operation_content_type, operation_action)
        VALUES (?1, ?2, 'card', 'update')
        ",
        params![now, payload.id],
    )
    .map_err(|e| format!("CARD_UPDATE_FAILED: Failed to write card operation: {e}"))?;

    tx.commit()
        .map_err(|e| format!("CARD_UPDATE_FAILED: Failed to commit transaction: {e}"))?;

    let setting = load_or_init_setting(&app)?;
    let db_name = get_active_database_name(&setting);
    reconcile::trigger_reconcile(&app, &db_name);

    query::query_card_detail(&conn, payload.id)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCardTopPayload {
    pub id: i64,
    pub is_top: bool,
}

#[tauri::command]
pub fn update_card_top(
    app: AppHandle,
    payload: UpdateCardTopPayload,
    context: Option<common::DatabaseCommandContext>,
) -> Result<CardDetailResponse, String> {
    let mut conn = common::open_scoped_database(&app, context.as_ref())?;
    let now = common::now_millis();
    let tx = conn
        .transaction()
        .map_err(|e| format!("CARD_UPDATE_FAILED: Failed to begin transaction: {e}"))?;

    let changed = tx
        .execute(
            "UPDATE cards SET is_top = ?1 WHERE id = ?2",
            params![if payload.is_top { 1 } else { 0 }, payload.id],
        )
        .map_err(|e| format!("CARD_UPDATE_FAILED: Failed to update card top: {e}"))?;
    if changed == 0 {
        return Err("CARD_NOT_FOUND: card does not exist".to_string());
    }

    tx.execute(
        "
        INSERT INTO operation (operation_time, operation_id, operation_content_type, operation_action)
        VALUES (?1, ?2, 'card', 'update')
        ",
        params![now, payload.id],
    )
    .map_err(|e| format!("CARD_UPDATE_FAILED: Failed to write card operation: {e}"))?;

    tx.commit()
        .map_err(|e| format!("CARD_UPDATE_FAILED: Failed to commit transaction: {e}"))?;

    query::query_card_detail(&conn, payload.id)
}

/// update_card_links 的核心差量：期望连接（目标卡 → 各自正文）与当前「有卡片投影」的邻居做差，
/// 只增删涉及的边（无向边规范化单行）。抽出命令壳以便单测直接对内存库执行。
fn apply_card_links(
    conn: &mut rusqlite::Connection,
    self_id: i64,
    new_links: &[i64],
    now: i64,
) -> Result<(), String> {
    let tx = capture::transaction(conn)
        .map_err(|e| format!("CARD_UPDATE_FAILED: Failed to begin transaction: {e}"))?;

    let self_content: Option<i64> = tx
        .query_row(
            "SELECT content_id FROM cards WHERE id = ?1 LIMIT 1",
            params![self_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| format!("CARD_UPDATE_FAILED: Failed to read card: {e}"))?;
    let self_content =
        self_content.ok_or_else(|| "CARD_NOT_FOUND: card does not exist".to_string())?;

    // 期望连接的对方正文（目标卡必须存在；共用同一份正文的目标跳过——那就是自己）
    let mut desired: Vec<i64> = Vec::with_capacity(new_links.len());
    for target in new_links {
        let content: Option<i64> = tx
            .query_row(
                "SELECT content_id FROM cards WHERE id = ?1 LIMIT 1",
                params![target],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| format!("CARD_UPDATE_FAILED: Failed to validate linked card: {e}"))?;
        match content {
            None => {
                return Err("CARD_LINK_INVALID: one or more linked cards do not exist".to_string())
            }
            Some(content) => {
                if content != self_content && !desired.contains(&content) {
                    desired.push(content);
                }
            }
        }
    }

    // 只对「有卡片投影」的邻居做差量：没有卡片投影的连接（文章 / 项目文档）
    // 移动端看不到，整表保存也不能因此误删
    let current = query::card_backed_neighbor_contents(&tx, self_content);
    let added: Vec<i64> = desired
        .iter()
        .filter(|content| !current.contains(content))
        .cloned()
        .collect();
    let removed: Vec<i64> = current
        .iter()
        .filter(|content| !desired.contains(content))
        .cloned()
        .collect();

    for other in added.iter().chain(removed.iter()) {
        let (low, high) = if self_content < *other {
            (self_content, *other)
        } else {
            (*other, self_content)
        };
        if added.contains(other) {
            tx.execute(
                "
                INSERT OR IGNORE INTO content_links (content_id, target_content_id, create_time)
                VALUES (?1, ?2, ?3)
                ",
                params![low, high, now],
            )
            .map_err(|e| format!("CARD_UPDATE_FAILED: Failed to add content link: {e}"))?;
        } else {
            tx.execute(
                "DELETE FROM content_links WHERE content_id = ?1 AND target_content_id = ?2",
                params![low, high],
            )
            .map_err(|e| format!("CARD_UPDATE_FAILED: Failed to remove content link: {e}"))?;
        }
    }
    if !added.is_empty() || !removed.is_empty() {
        tx.execute(
            "
            INSERT INTO operation (operation_time, operation_id, operation_content_type, operation_action)
            VALUES (?1, ?2, 'card', 'update')
            ",
            params![now, self_id],
        )
        .map_err(|e| format!("CARD_UPDATE_FAILED: Failed to write card operation: {e}"))?;
    }

    tx.commit()
        .map_err(|e| format!("CARD_UPDATE_FAILED: Failed to commit transaction: {e}"))
}

#[tauri::command]
pub fn update_card_links(
    app: AppHandle,
    payload: UpdateCardLinksPayload,
) -> Result<CardDetailResponse, String> {
    let self_id = payload.id;
    // 过滤自关联与重复项（保序）
    let mut seen = std::collections::HashSet::new();
    let new_links: Vec<i64> = payload
        .links
        .into_iter()
        .filter(|id| *id != self_id && seen.insert(*id))
        .collect();

    let mut conn = schema::open_active_database(&app)?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0);

    apply_card_links(&mut conn, self_id, &new_links, now)?;

    let setting = load_or_init_setting(&app)?;
    let db_name = get_active_database_name(&setting);
    reconcile::trigger_reconcile(&app, &db_name);

    query::query_card_detail(&conn, self_id)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContentLinkPayload {
    pub from_content_id: i64,
    pub to_content_id: i64,
}

fn content_exists(conn: &rusqlite::Connection, content_id: i64) -> Result<bool, String> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM contents WHERE id = ?1)",
        params![content_id],
        |row| row.get(0),
    )
    .map_err(|e| format!("CONTENT_LINK_FAILED: Failed to query content: {e}"))
}

fn add_content_link_in_conn(
    conn: &rusqlite::Connection,
    from_content_id: i64,
    to_content_id: i64,
    now: i64,
) -> Result<bool, String> {
    if from_content_id <= 0 || to_content_id <= 0 || from_content_id == to_content_id {
        return Ok(false);
    }
    let tx = capture::transaction(conn).map_err(|e| e.to_string())?;
    if !content_exists(&tx, from_content_id)? || !content_exists(&tx, to_content_id)? {
        return Ok(false);
    }
    let (low, high) = if from_content_id < to_content_id {
        (from_content_id, to_content_id)
    } else {
        (to_content_id, from_content_id)
    };
    let changed = tx
        .execute(
            "INSERT OR IGNORE INTO content_links (content_id, target_content_id, create_time) VALUES (?1, ?2, ?3)",
            params![low, high, now],
        )
        .map_err(|e| format!("CONTENT_LINK_FAILED: Failed to insert link: {e}"))?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(changed > 0)
}

fn remove_content_link_in_conn(
    conn: &rusqlite::Connection,
    from_content_id: i64,
    to_content_id: i64,
) -> Result<bool, String> {
    if from_content_id <= 0 || to_content_id <= 0 || from_content_id == to_content_id {
        return Ok(false);
    }
    let (low, high) = if from_content_id < to_content_id {
        (from_content_id, to_content_id)
    } else {
        (to_content_id, from_content_id)
    };
    let tx = capture::transaction(conn).map_err(|e| e.to_string())?;
    let changed = tx
        .execute(
            "DELETE FROM content_links WHERE content_id = ?1 AND target_content_id = ?2",
            params![low, high],
        )
        .map_err(|e| format!("CONTENT_LINK_FAILED: Failed to delete link: {e}"))?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(changed > 0)
}

#[tauri::command]
pub fn add_content_link(
    app: AppHandle,
    payload: ContentLinkPayload,
    context: common::DatabaseCommandContext,
) -> Result<bool, String> {
    let conn = common::open_scoped_database(&app, Some(&context))?;
    let changed = add_content_link_in_conn(
        &conn,
        payload.from_content_id,
        payload.to_content_id,
        common::now_millis(),
    )?;
    if changed {
        common::trigger_reconcile(&app);
    }
    Ok(changed)
}

#[tauri::command]
pub fn remove_content_link(
    app: AppHandle,
    payload: ContentLinkPayload,
    context: common::DatabaseCommandContext,
) -> Result<bool, String> {
    let conn = common::open_scoped_database(&app, Some(&context))?;
    let changed =
        remove_content_link_in_conn(&conn, payload.from_content_id, payload.to_content_id)?;
    if changed {
        common::trigger_reconcile(&app);
    }
    Ok(changed)
}

#[tauri::command]
pub fn get_cards_by_ids(
    app: AppHandle,
    payload: CardsByIdsPayload,
) -> Result<Vec<CardListItem>, String> {
    let conn = schema::open_active_database(&app)?;
    query::query_cards_by_ids(&conn, &payload.ids)
}

#[tauri::command]
pub fn delete_card(
    app: AppHandle,
    id: i64,
    context: Option<common::DatabaseCommandContext>,
) -> Result<i64, String> {
    let mut conn = common::open_scoped_database(&app, context.as_ref())?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0);

    let tx = conn
        .transaction()
        .map_err(|e| format!("CARD_DELETE_FAILED: Failed to begin transaction: {e}"))?;

    let content_id = tx
        .query_row(
            "
            SELECT COALESCE(content_id, 0)
            FROM cards
            WHERE id = ?1
            LIMIT 1
            ",
            params![id],
            |row| row.get::<_, i64>(0),
        )
        .optional()
        .map_err(|e| format!("CARD_DELETE_FAILED: Failed to query card content id: {e}"))?
        .ok_or_else(|| "CARD_NOT_FOUND: card does not exist".to_string())?;

    // 协作中的内容不允许删除（与桌面端守卫一致）：先结束共享再删除
    if content_id > 0 {
        collaboration::assert_content_local(&tx, content_id)?;
    }

    let changed = tx
        .execute(
            "
            DELETE FROM cards
            WHERE id = ?1
            ",
            params![id],
        )
        .map_err(|e| format!("CARD_DELETE_FAILED: Failed to delete card: {e}"))?;
    if changed == 0 {
        return Err("CARD_NOT_FOUND: card does not exist".to_string());
    }

    tx.execute(
        "
        INSERT INTO operation (operation_time, operation_id, operation_content_type, operation_action)
        VALUES (?1, ?2, 'card', 'delete')
        ",
        params![now, id],
    )
    .map_err(|e| format!("CARD_DELETE_FAILED: Failed to write card operation: {e}"))?;

    common::release_content_reference(&tx, content_id)?;

    tx.commit()
        .map_err(|e| format!("CARD_DELETE_FAILED: Failed to commit transaction: {e}"))?;

    let setting = load_or_init_setting(&app)?;
    let db_name = get_active_database_name(&setting);
    reconcile::trigger_reconcile(&app, &db_name);

    Ok(changed as i64)
}

#[cfg(test)]
mod content_link_tests {
    use super::*;

    fn setup() -> rusqlite::Connection {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        migrator::ensure_main_schema(&conn).unwrap();
        conn
    }

    fn insert_content(conn: &rusqlite::Connection, text: &str) -> i64 {
        conn.query_row(
            "INSERT INTO contents (create_time, update_time, content, count, ref_count)
             VALUES (1, 1, json_quote(?1), ?2, 1) RETURNING id",
            params![text, text.len() as i64],
            |row| row.get(0),
        )
        .unwrap()
    }

    fn insert_card(conn: &rusqlite::Connection, content_id: i64) -> i64 {
        conn.query_row(
            "INSERT INTO cards (create_time, update_time, tags, content_id)
             VALUES (1, 1, '[]', ?1) RETURNING id",
            params![content_id],
            |row| row.get(0),
        )
        .unwrap()
    }

    fn edge_count(conn: &rusqlite::Connection) -> i64 {
        conn.query_row("SELECT COUNT(*) FROM content_links", [], |r| r.get(0))
            .unwrap()
    }

    fn has_edge(conn: &rusqlite::Connection, a: i64, b: i64) -> bool {
        let (low, high) = (a.min(b), a.max(b));
        conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM content_links WHERE content_id = ?1 AND target_content_id = ?2)",
            params![low, high],
            |r| r.get(0),
        )
        .unwrap()
    }

    #[test]
    fn update_card_links_differential_preserves_non_card_neighbors() {
        let mut conn = setup();
        let a = insert_content(&conn, "卡片A");
        let b = insert_content(&conn, "卡片B");
        let c = insert_content(&conn, "文章正文");
        let card_a = insert_card(&conn, a);
        let card_b = insert_card(&conn, b);
        // A—文章（无卡片投影）与 A—B 两条边
        conn.execute(
            "INSERT INTO content_links (content_id, target_content_id, create_time) VALUES (?1, ?2, 1)",
            params![a.min(c), a.max(c)],
        )
        .unwrap();

        capture::enable_for_test(&mut conn, &["content_links"]);
        // 移动端整表保存只选了 B：文章侧的边不能被误删
        apply_card_links(&mut conn, card_a, &[card_b], 2).unwrap();
        assert_eq!(capture::pending_for_test(&conn), 1);
        assert!(has_edge(&conn, a, b));
        assert!(
            has_edge(&conn, a, c),
            "无卡片投影的邻居（文章）不能被整表保存误删"
        );
        // 卡片详情只展示卡片投影邻居：此刻只有 B 可见（文章侧不可见）
        assert_eq!(query::linked_card_ids(&conn, a), vec![card_b]);

        // 清空选择：只删卡片侧的 B 边，文章边仍在
        apply_card_links(&mut conn, card_a, &[], 3).unwrap();
        assert!(!has_edge(&conn, a, b));
        assert!(has_edge(&conn, a, c));
        assert!(query::linked_card_ids(&conn, a).is_empty());
    }

    #[test]
    fn update_card_links_rejects_missing_target_without_writes() {
        let mut conn = setup();
        let a = insert_content(&conn, "卡片A");
        let card_a = insert_card(&conn, a);
        let err = apply_card_links(&mut conn, card_a, &[999], 2).unwrap_err();
        assert!(err.contains("CARD_LINK_INVALID"), "unexpected: {err}");
        assert_eq!(edge_count(&conn), 0);
    }

    #[test]
    fn update_card_links_skips_same_content_target() {
        let mut conn = setup();
        let shared = insert_content(&conn, "共用正文");
        let card_a = insert_card(&conn, shared);
        let card_b = insert_card(&conn, shared);
        apply_card_links(&mut conn, card_a, &[card_b], 2).unwrap();
        assert_eq!(edge_count(&conn), 0, "共用正文的身份之间不互连");
    }

    /// 归零只进入待回收队列，仍被本机副本使用的正文和连接不能立即删除。
    #[test]
    fn released_content_preserves_body_and_links_until_collection() {
        let conn = setup();
        let a = insert_content(&conn, "卡片A");
        let b = insert_content(&conn, "卡片B");
        conn.execute(
            "INSERT INTO content_links (content_id, target_content_id, create_time) VALUES (?1, ?2, 1)",
            params![a.min(b), a.max(b)],
        )
        .unwrap();
        // a 是较大一侧（target 侧），验证 target 侧删除同样生效
        let victim = a.max(b);

        conn.execute("BEGIN", []).unwrap();
        common::release_content_reference(&conn, victim).unwrap();
        conn.execute("COMMIT", []).unwrap();

        assert_eq!(edge_count(&conn), 1, "待回收正文仍保留显式连接");
        assert_eq!(
            conn.query_row(
                "SELECT ref_count FROM contents WHERE id=?1",
                [victim],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            0
        );
        assert_eq!(
            conn.query_row(
                "SELECT count(*) FROM content_pending_releases WHERE content_id=?1",
                [victim],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            1
        );
        assert!(common::release_content_reference(&conn, victim).is_err());
    }

    #[test]
    fn content_link_add_and_remove_normalize_undirected_edges() {
        let mut conn = setup();
        let a = insert_content(&conn, "节点A");
        let b = insert_content(&conn, "节点B");

        capture::enable_for_test(&mut conn, &["content_links"]);

        // 自连与缺失节点返回 false，不写入
        assert!(!add_content_link_in_conn(&conn, a, a, 10).unwrap());
        assert!(!add_content_link_in_conn(&conn, a, 9999, 10).unwrap());
        assert_eq!(edge_count(&conn), 0);

        // 逆序传入也能规范化为无向边，重复添加幂等
        assert!(add_content_link_in_conn(&conn, b, a, 11).unwrap());
        assert!(has_edge(&conn, a, b));
        assert!(!add_content_link_in_conn(&conn, a, b, 12).unwrap());
        assert_eq!(edge_count(&conn), 1);

        // 任意方向移除并幂等
        assert!(remove_content_link_in_conn(&conn, a, b).unwrap());
        assert!(!has_edge(&conn, a, b));
        assert!(!remove_content_link_in_conn(&conn, b, a).unwrap());
        assert_eq!(capture::pending_for_test(&conn), 2);
    }
}
