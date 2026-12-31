use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeSet;
use tauri::{AppHandle, Emitter, WebviewWindow};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RegistrationScope {
    pub database: String,
    pub generation: String,
    #[serde(default)]
    pub local_read_only_plugins: Option<Vec<String>>,
    #[serde(default)]
    pub schema_tables: Option<Vec<String>>,
    #[serde(default)]
    pub backup_before_create: bool,
}

pub(super) fn has_replica_material(db: &Connection) -> Result<bool, String> {
    replica_material(db, &table_names(db)?)
}

#[cfg(test)]
pub(crate) fn prepare_registration(
    db: &Connection,
    generation: &str,
) -> Result<RegistrationObservation, String> {
    prepare_registration_with_plugins(db, generation, None, None)
}

pub(super) fn prepare_registration_with_plugins(
    db: &Connection,
    generation: &str,
    plugins: Option<&[String]>,
    schema_tables: Option<&[String]>,
) -> Result<RegistrationObservation, String> {
    super::pdf_preparation::prepare_bookmarks(db, generation)?;
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let actual: Option<String> = tx
        .query_row(
            "SELECT value FROM schema_meta WHERE key='local_generation'",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if generation.is_empty() || actual.as_deref() != Some(generation) {
        return Err("DATABASE_REPLACED: 原同步登记资料库代次已变化".into());
    }
    if let Some(plugins) = plugins {
        super::plugin_storage::confirm_readonly(&tx, plugins)?;
    }
    let previous: Option<String> = tx
        .query_row(
            "SELECT value FROM schema_meta WHERE key='replica_registration_generation'",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if previous.as_deref().is_some_and(|value| value != generation) {
        return Err(
            "REPLICA_REGISTRATION_MIGRATION_REQUIRED: 原登记代次须显式恢复，原材料保留".into(),
        );
    }
    super::content_contracts::ensure_source(&tx, super::common::now_millis())?;
    if let Some(tables) = schema_tables {
        if !has_replica_material(&tx)? {
            let revision: Option<String> = tx
                .query_row(
                    "SELECT value FROM schema_meta WHERE key='main_schema_version'",
                    [],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            if revision
                .as_deref()
                .is_some_and(|value| value != super::migrator::main_schema_version().to_string())
            {
                return Err("REPLICA_REGISTRATION_MIGRATION_REQUIRED: 首次准备前须完成当前结构升级，原材料保留".into());
            }
            let source = tx
                .query_row(
                    "SELECT source_id FROM library_identity WHERE id=1",
                    [],
                    |row| row.get::<_, String>(0),
                )
                .map_err(|e| e.to_string())?;
            super::legacy_sync_schema::prepare(
                &tx,
                &source,
                include_str!("../../../../../packages/db-schema/schema/main-replica.sql"),
                tables,
            )?;
        }
    }
    tx.execute("INSERT INTO schema_meta(key,value,updated_at) VALUES('replica_registration_generation',?1,0) ON CONFLICT(key) DO NOTHING", [generation]).map_err(|e| e.to_string())?;
    let assistant_origin_column: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM pragma_table_info('task_assistant_operation') WHERE name='execution_origin')", [], |row|row.get(0)).map_err(|e|e.to_string())?;
    if assistant_origin_column && !replica_material(&tx, &table_names(&tx)?)? {
        tx.execute(
            "UPDATE task_assistant_operation SET execution_origin='legacy:'||?1 WHERE execution_origin=''",
            [generation],
        )
        .map_err(|e| e.to_string())?;
    }
    tx.commit().map_err(|e| e.to_string())?;
    observe(db, generation)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RegistrationObservation {
    #[serde(skip_serializing_if = "Option::is_none")]
    source_id: Option<String>,
    generation: String,
    schema_revision: i64,
    has_replica_material: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    exit_intent: Option<String>,
    catalog: Vec<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    state: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    capture: Option<super::capture::CaptureConfiguration>,
    actor_retired: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    profile_path: Option<String>,
    plugin_storage: Value,
}

fn quoted(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

pub(crate) fn assert_legacy_sync(root: &std::path::Path, name: &str) -> Result<(), String> {
    let refused = "REPLICA_BRANCH_RECOVERY_REQUIRED: 增量同步资料库不能整库覆盖，原资料与队列保留";
    if super::replica_library_publication::assert_legacy_install(root, name).is_err() {
        return Err(refused.into());
    }
    let path = crate::setting::resolve_database_path_at(root, name)?;
    if !path.try_exists().map_err(|e| e.to_string())? {
        return Ok(());
    }
    let db = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| e.to_string())?;
    let has_meta: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='schema_meta')",
            [],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    if has_meta && db.query_row("SELECT EXISTS(SELECT 1 FROM schema_meta WHERE key='replica_registration_generation')", [], |row| row.get::<_, bool>(0)).map_err(|e| e.to_string())? {
        return Err(refused.into());
    }
    let mut tables = db
        .prepare(
            "SELECT name FROM sqlite_schema WHERE type='table' AND substr(name,1,8)='replica_'",
        )
        .map_err(|e| e.to_string())?;
    let names = tables
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|e| e.to_string())?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|e| e.to_string())?;
    for table in names {
        let predicate = if table == "replica_install_context" {
            " WHERE id IS NOT 'main' OR active IS NOT 0"
        } else {
            ""
        };
        let occupied: bool = db
            .query_row(
                &format!("SELECT EXISTS(SELECT 1 FROM {}{predicate})", quoted(&table)),
                [],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        if occupied {
            return Err(refused.into());
        }
    }
    Ok(())
}

pub(super) fn catalog(db: &Connection) -> rusqlite::Result<Vec<Value>> {
    let mut query = db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")?;
    let tables = query.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut result = Vec::new();
    for table in tables {
        let (name, sql) = table?;
        let identifier = quoted(&name);
        let mut columns = db.prepare(&format!("PRAGMA table_info({identifier})"))?;
        let columns = columns.query_map([], |row| {
            Ok(json!({"name": row.get::<_, String>(1)?, "type": row.get::<_, String>(2)?,
                "notnull": row.get::<_, i64>(3)?, "dflt_value": row.get::<_, Option<String>>(4)?, "pk": row.get::<_, i64>(5)?}))
        })?.collect::<rusqlite::Result<Vec<_>>>()?;
        let mut origins = db.prepare(&format!("PRAGMA index_list({identifier})"))?;
        let origins = origins
            .query_map([], |row| Ok(json!({"origin": row.get::<_, String>(3)?})))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut foreign = db.prepare(&format!("PRAGMA foreign_key_list({identifier})"))?;
        let foreign = foreign.query_map([], |row| {
            Ok(json!({"id": row.get::<_, i64>(0)?, "seq": row.get::<_, i64>(1)?, "table": row.get::<_, String>(2)?,
                "from": row.get::<_, String>(3)?, "to": row.get::<_, Option<String>>(4)?}))
        })?.collect::<rusqlite::Result<Vec<_>>>()?;
        let mut indexes = db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='index' AND tbl_name=?1 AND sql IS NOT NULL ORDER BY name")?;
        let indexes = indexes
            .query_map([&name], |row| {
                Ok(json!({"name": row.get::<_, String>(0)?, "sql": row.get::<_, String>(1)?}))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut triggers = db.prepare(
            "SELECT name,sql FROM sqlite_schema WHERE type='trigger' AND tbl_name=?1 ORDER BY name",
        )?;
        let triggers = triggers
            .query_map([&name], |row| {
                Ok(json!({"name": row.get::<_, String>(0)?, "sql": row.get::<_, String>(1)?}))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        result.push(json!({"name":name,"sql":sql,"columns":columns,"indexOrigins":origins,"foreign":foreign,"indexes":indexes,"triggers":triggers}));
    }
    Ok(result)
}

fn table_names(db: &Connection) -> Result<BTreeSet<String>, String> {
    let mut names = db
        .prepare("SELECT name FROM sqlite_schema WHERE type='table'")
        .map_err(|e| e.to_string())?;
    let tables = names
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|e| e.to_string())?
        .collect::<rusqlite::Result<BTreeSet<_>>>()
        .map_err(|e| e.to_string())?;
    Ok(tables)
}
fn replica_material(db: &Connection, tables: &BTreeSet<String>) -> Result<bool, String> {
    let mut has_replica_material = false;
    for name in tables.iter().filter(|name| name.starts_with("replica_")) {
        let predicate = if name == "replica_install_context" {
            " WHERE id IS NOT 'main' OR active IS NOT 0"
        } else {
            ""
        };
        let occupied: bool = db
            .query_row(
                &format!("SELECT EXISTS(SELECT 1 FROM {}{predicate})", quoted(name)),
                [],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        has_replica_material |= occupied;
    }
    Ok(has_replica_material)
}

/** 普通开库只观察身份、结构与材料占用，不导出用户行或重置旧队列。 */
pub(crate) fn observe(
    db: &Connection,
    generation: &str,
) -> Result<RegistrationObservation, String> {
    let tx =
        Transaction::new_unchecked(db, TransactionBehavior::Deferred).map_err(|e| e.to_string())?;
    let actual: Option<String> = tx
        .query_row(
            "SELECT value FROM schema_meta WHERE key='local_generation'",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if generation.is_empty() || actual.as_deref() != Some(generation) {
        return Err("DATABASE_REPLACED: 同步登记资料库代次已变化".into());
    }
    let revision: Option<String> = tx
        .query_row(
            "SELECT value FROM schema_meta WHERE key='main_schema_version'",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let schema_revision = revision
        .and_then(|value| value.parse::<i64>().ok())
        .filter(|value| *value > 0)
        .ok_or("REPLICA_REGISTRATION_MIGRATION_REQUIRED: 主库结构标记须显式升级，原材料保留")?;
    let tables = table_names(&tx)?;
    let source_id = if tables.contains("library_identity") {
        tx.query_row(
            "SELECT source_id FROM library_identity WHERE id=1",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?
    } else {
        None
    };
    let has_replica_material = replica_material(&tx, &tables)?;
    let state = if tables.contains("replica_state") {
        tx.query_row("SELECT source_id,epoch,actor_id,profile_hash FROM replica_state WHERE id='main'", [], |row| {
            Ok(json!({"sourceId": row.get::<_, String>(0)?, "epoch": row.get::<_, String>(1)?, "actor": row.get::<_, String>(2)?, "profileHash": row.get::<_, String>(3)?}))
        }).optional().map_err(|e| e.to_string())?
    } else {
        None
    };
    let capture = if tables.contains("replica_capture_state") {
        let raw: Option<String> = tx
            .query_row(
                "SELECT configuration FROM replica_capture_state WHERE id='main'",
                [],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        raw.map(|value| super::capture::layout::configuration(&value))
            .transpose()
            .map_err(|_| {
                "REPLICA_REGISTRATION_MIGRATION_REQUIRED: 原捕获配置须显式接管".to_string()
            })?
    } else {
        None
    };
    let profile_path = tx.query_row("SELECT CASE WHEN length(CAST(value AS BLOB))<=65536 THEN value END FROM schema_meta WHERE key='replica:profile-path'",[],|row|row.get::<_,String>(0)).optional().map_err(|_|"REPLICA_PROFILE_PATH_INVALID: 规则路径损坏或超过读取预算".to_string())?;
    let actor_retired = match &capture {
        Some(cfg) if state.is_some() && tables.contains("replica_peer_records") => {
            super::actor_replacement::retirement_digest(&tx, cfg)?.is_some()
        }
        _ => false,
    };
    Ok(RegistrationObservation {
        actor_retired,
        source_id,
        generation: generation.into(),
        schema_revision,
        has_replica_material,
        exit_intent: tx
            .query_row(
                "SELECT value FROM schema_meta WHERE key='replica:exit'",
                [],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?,
        catalog: catalog(&tx).map_err(|e| e.to_string())?,
        state,
        capture,
        profile_path,
        plugin_storage: super::plugin_storage::readiness(&tx)?,
    })
}

#[tauri::command]
pub async fn replica_file_sources(
    app: AppHandle,
    window: WebviewWindow,
    payload: super::file_source_preparation::Request,
) -> Result<Value, String> {
    crate::plugin_transport::window_allowed(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let db = super::open_active_database(&app)?;
        if db.database_name() != payload.scope.database {
            return Err("DATABASE_REPLACED: 媒体所属资料库已切换".into());
        }
        super::file_source_preparation::prepare(&db, &payload)
    })
    .await
    .map_err(|_| "媒体准备中断，原资料保留".to_string())?
}

#[tauri::command]
pub async fn replica_pdf_sources(
    app: AppHandle,
    window: WebviewWindow,
    payload: super::pdf_preparation::SourceRequest,
) -> Result<Value, String> {
    crate::plugin_transport::window_allowed(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let db = super::open_active_database(&app)?;
        if db.database_name() != payload.scope.database {
            return Err("DATABASE_REPLACED: 原 PDF 资料库已切换".into());
        }
        super::pdf_preparation::sources(&db, &payload)
    })
    .await
    .map_err(|_| "PDF 原件准备中断，原来源保留".to_string())?
}

#[tauri::command]
pub async fn replica_pdf_sessions(
    app: AppHandle,
    window: WebviewWindow,
    payload: super::pdf_session_preparation::SessionRequest,
) -> Result<Value, String> {
    crate::plugin_transport::window_allowed(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let db = super::open_active_database(&app)?;
        if db.database_name() != payload.scope.database {
            return Err("DATABASE_REPLACED: 原 PDF 对话资料库已切换".into());
        }
        let reply = super::pdf_session_preparation::prepare(
            &db,
            &crate::setting::resolve_app_dir(&app)?,
            &payload,
        )?;
        if reply.get("changed").and_then(Value::as_bool) == Some(true) {
            if let Err(error) = app.emit(
                "database:replica-committed",
                json!({"database":payload.scope.database,"generation":payload.scope.generation,"tables":["chat_session"]}),
            ) {
                eprintln!("PDF 对话文件已接收，发送查询通知失败: {error}");
            }
        }
        Ok(reply)
    })
    .await
    .map_err(|_| "PDF 对话准备中断，原文件保留".to_string())?
}

#[tauri::command]
pub async fn replica_pdf_annotations(
    app: AppHandle,
    window: WebviewWindow,
    payload: super::pdf_preparation::AnnotationRequest,
) -> Result<Value, String> {
    crate::plugin_transport::window_allowed(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let db = super::open_active_database(&app)?;
        if db.database_name() != payload.scope.database {
            return Err("DATABASE_REPLACED: 原 PDF 资料库已切换".into());
        }
        super::pdf_preparation::annotations(&db, &payload)
    })
    .await
    .map_err(|_| "PDF 批注准备中断，原材料保留".to_string())?
}

#[tauri::command]
pub async fn replica_registration_prepare(
    app: AppHandle,
    window: WebviewWindow,
    payload: RegistrationScope,
) -> Result<RegistrationObservation, String> {
    crate::plugin_transport::window_allowed(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let root = crate::setting::resolve_app_dir(&app)?;
        let _ownership = super::replica_library_lock::acquire(&root, &payload.database)?;
        let db = super::open_active_database(&app)?;
        if db.database_name() != payload.database {
            return Err("DATABASE_REPLACED: 原同步登记资料库已切换".into());
        }
        prepare_registration_with_plugins(
            &db,
            &payload.generation,
            payload.local_read_only_plugins.as_deref(),
            payload.schema_tables.as_deref(),
        )
    })
    .await
    .map_err(|_| "REPLICA_REGISTRATION_FAILED: 登记准备中断，原材料保留".to_string())?
}

fn backup_before_create(db: &Connection, root: &std::path::Path, name: &str) -> Result<(), String> {
    let registered: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM schema_meta WHERE key='replica_registration_generation')",
            [],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    let directory = root
        .join("backup")
        .join(crate::chunked_sync::hash(name.as_bytes()));
    if registered && directory.join("before-incremental-sync.db").is_file() {
        return Ok(());
    }
    save_backup(db, &directory, "before-incremental-sync.db", None)
}
pub(super) fn save_backup(
    db: &Connection,
    directory: &std::path::Path,
    filename: &str,
    recovery: Option<&super::capture_exchange::CaptureScope>,
) -> Result<(), String> {
    use std::fs;
    let temporary = directory.join(format!("{}.tmp", uuid::Uuid::new_v4()));
    let save = || -> Result<(), String> {
        fs::create_dir_all(&directory).map_err(|e| e.to_string())?;
        let snapshot = Connection::open(&temporary).map_err(|e| e.to_string())?;
        super::replica_upgrade::copy_database(db, &snapshot)?;
        if let Some(scope) = recovery {
            // SQLite 在线复制会重设目标库的结构计数。只校准已核验来源的临时副本。
            let cookie: i64 = db
                .pragma_query_value(None, "schema_version", |row| row.get(0))
                .map_err(|e| e.to_string())?;
            let updated = snapshot.execute(
                "UPDATE replica_capture_state SET schema_cookie=(SELECT schema_version FROM pragma_schema_version) WHERE id='main' AND schema_cookie=?1",
                [cookie],
            ).map_err(|e| e.to_string())?;
            if updated != 1 {
                return Err("REPLICA_CAPTURE_CONFLICT".into());
            }
            super::replica_snapshot::validate_generation(&snapshot, scope)?;
            super::replica_exchange::validate_identity(&snapshot, scope)?;
        }
        let check: String = snapshot
            .query_row("PRAGMA quick_check", [], |row| row.get(0))
            .map_err(|e| e.to_string())?;
        if check != "ok" {
            return Err(check);
        }
        snapshot.close().map_err(|(_, e)| e.to_string())?;
        fs::rename(&temporary, directory.join(filename)).map_err(|e| e.to_string())
    };
    let result = save();
    if result.is_err() {
        let _ = fs::remove_file(temporary);
    }
    result.map_err(|_| "REPLICA_BACKUP_FAILED".into())
}

#[tauri::command]
pub async fn replica_registration_observe(
    app: AppHandle,
    window: WebviewWindow,
    payload: RegistrationScope,
) -> Result<RegistrationObservation, String> {
    crate::plugin_transport::window_allowed(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let root = crate::setting::resolve_app_dir(&app)?;
        let _ownership = payload
            .backup_before_create
            .then(|| super::replica_library_lock::acquire(&root, &payload.database))
            .transpose()?;
        let db = super::open_active_database(&app)?;
        if db.database_name() != payload.database {
            return Err("DATABASE_REPLACED: 同步登记资料库已切换".into());
        }
        let observation = observe(&db, &payload.generation)?;
        if payload.backup_before_create {
            backup_before_create(&db, &root, &payload.database)?;
        }
        Ok(observation)
    })
    .await
    .map_err(|_| "REPLICA_REGISTRATION_FAILED: 登记观察中断，原材料保留".to_string())?
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExitRequest {
    database: String,
    generation: String,
    source_id: String,
    epoch: String,
    actor: String,
    intent_id: String,
}

pub(super) fn exit_to_overwrite(
    db: &Connection,
    root: &std::path::Path,
    request: &ExitRequest,
) -> Result<(), String> {
    let before = super::replica_commit::token(db)?;
    super::replica_library::verify_generation(db, &request.generation)?;
    let matches:bool=db.query_row(
        "SELECT EXISTS(SELECT 1 FROM library_identity WHERE id=1 AND source_id=?1)
      AND (EXISTS(SELECT 1 FROM replica_state WHERE source_id=?1 AND epoch=?2 AND actor_id=?3)
      OR (NOT EXISTS(SELECT 1 FROM replica_state) AND EXISTS(SELECT 1 FROM schema_meta WHERE key='replica_registration_generation' AND value=?4)))",
      rusqlite::params![request.source_id,request.epoch,request.actor,request.generation],
      |row|row.get(0)
    ).map_err(|e|e.to_string())?;
    if !matches || request.intent_id.is_empty() {
        return Err("REPLICA_REGISTRATION_CONFLICT".into());
    }
    let backup = root
        .join("backup")
        .join(crate::chunked_sync::hash(request.database.as_bytes()));
    save_backup(
        db,
        &backup,
        &format!("before-overwrite-{}.db", uuid::Uuid::new_v4()),
        None,
    )?;
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    if before != super::replica_commit::token(&tx)? {
        return Err("REPLICA_REGISTRATION_CONFLICT".into());
    }
    let upgrade = super::replica_upgrade::pending::read(&tx)
        .ok()
        .flatten()
        .filter(|marker| marker.original.generation == request.generation);
    tx.execute_batch(include_str!(
        "../../../../../packages/db-schema/src/replication/exit.sql"
    ))
    .map_err(|e| e.to_string())?;
    if has_replica_material(&tx)? {
        return Err("REPLICA_REGISTRATION_CONFLICT".into());
    }
    tx.execute(
        "INSERT OR REPLACE INTO schema_meta(key,value,updated_at) VALUES('replica:exit',?1,0)",
        [&request.intent_id],
    )
    .map_err(|e| e.to_string())?;
    super::replica_library_publication::mark_overwrite(root, &request.database, &tx)?;
    tx.commit().map_err(|e| e.to_string())?;
    if let Some(boundary) = upgrade {
        boundary.cleanup(db);
    }
    Ok(())
}

#[tauri::command]
pub async fn replica_exit(
    app: AppHandle,
    window: WebviewWindow,
    payload: ExitRequest,
) -> Result<(), String> {
    crate::plugin_transport::window_allowed(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let root = crate::setting::resolve_app_dir(&app)?;
        let _ownership = super::replica_library_lock::acquire(&root, &payload.database)?;
        let db = super::open_active_database(&app)?;
        if db.database_name() != payload.database {
            return Err("DATABASE_REPLACED".into());
        }
        exit_to_overwrite(&db, &root, &payload)
    })
    .await
    .map_err(|_| "REPLICA_EXIT_FAILED".to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn backup_failure_preserves_source_and_registered_resume_preserves_snapshot() {
        let (root, db) = registration_fixture();
        let blocked = root.join("backup");
        fs::write(&blocked, b"blocked").unwrap();
        let before = fs::read(root.join("data.db")).unwrap();
        assert_eq!(
            backup_before_create(&db, &root, "data.db").unwrap_err(),
            "REPLICA_BACKUP_FAILED"
        );
        assert_eq!(before, fs::read(root.join("data.db")).unwrap());
        fs::remove_file(&blocked).unwrap();
        backup_before_create(&db, &root, "data.db").unwrap();
        prepare_registration(&db, "original-generation").unwrap();
        db.execute_batch("DELETE FROM home_panel_layout").unwrap();
        backup_before_create(&db, &root, "data.db").unwrap();
        let file = blocked
            .join(crate::chunked_sync::hash(b"data.db"))
            .join("before-incremental-sync.db");
        let snapshot = Connection::open(file).unwrap();
        assert_eq!(
            snapshot
                .query_row("SELECT panel_id FROM home_panel_layout", [], |r| r
                    .get::<_, String>(0))
                .unwrap(),
            "original"
        );
        drop(snapshot);
        drop(db);
        fs::remove_dir_all(root).unwrap();
    }

    fn registration_fixture() -> (std::path::PathBuf, Connection) {
        let root = std::env::temp_dir().join(format!("tau-registration-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let db = Connection::open(root.join("data.db")).unwrap();
        db.execute_batch(include_str!(
            "../../../../../packages/db-schema/schema/main.sql"
        ))
        .unwrap();
        db.execute_batch("INSERT INTO schema_meta VALUES('local_generation','original-generation',1);INSERT INTO home_panel_layout VALUES('original',9007199254740993,0,1)").unwrap();
        db.execute(
            "INSERT INTO schema_meta VALUES('main_schema_version',?1,1)",
            [super::super::migrator::main_schema_version().to_string()],
        )
        .unwrap();
        (root, db)
    }

    #[test]
    fn exit_preserves_edits_and_unconfirmed_backup_and_rolls_back_on_failure() {
        let (root, db) = registration_fixture();
        db.execute_batch("PRAGMA foreign_keys=ON; INSERT INTO library_identity VALUES(1,'source','base',NULL,1);
          INSERT INTO schema_meta VALUES('replica_registration_generation','original-generation',0);
          INSERT INTO schema_meta VALUES('replica:capture-layout:saved','original-layout',0);
          INSERT INTO replica_events VALUES('pending','actor',1,1,x'CAFE',0);
          INSERT INTO replica_outbox VALUES('pending');
          CREATE TEMP TRIGGER reject_exit BEFORE DELETE ON replica_events BEGIN SELECT RAISE(ABORT,'reject'); END;").unwrap();
        // 仅收到附件清单时，离线退出仍须保留可供后续补传的身份。
        let original = root.join("original.bin");
        fs::write(&original, b"remote attachment").unwrap();
        let manifest =
            crate::replica_resource_files::import(&root.join("remote"), &original, &|| Ok(()))
                .unwrap();
        let raw = serde_json::to_string(&manifest).unwrap();
        db.execute(
            "INSERT INTO resource_blobs(id,manifest) VALUES(?1,?2)",
            rusqlite::params![manifest.root_hash, raw],
        )
        .unwrap();
        let request = ExitRequest {
            database: "data.db".into(),
            generation: "original-generation".into(),
            source_id: "source".into(),
            epoch: "epoch".into(),
            actor: "actor".into(),
            intent_id: "intent".into(),
        };
        assert!(exit_to_overwrite(&db, &root, &request).is_err());
        assert!(assert_legacy_sync(&root, "data.db").is_err());
        assert_eq!(
            db.query_row("SELECT event_id FROM replica_outbox", [], |row| row
                .get::<_, String>(0))
                .unwrap(),
            "pending"
        );
        db.execute_batch("DROP TRIGGER reject_exit").unwrap();
        exit_to_overwrite(&db, &root, &request).unwrap();
        assert_eq!(
            db.query_row(
                "SELECT manifest FROM resource_blobs WHERE id=?1",
                [manifest.root_hash],
                |row| row.get::<_, String>(0)
            )
            .unwrap(),
            raw
        );
        assert_legacy_sync(&root, "data.db").unwrap();
        assert_eq!(
            db.query_row("SELECT panel_id FROM home_panel_layout", [], |row| row
                .get::<_, String>(
                0
            ))
            .unwrap(),
            "original"
        );
        let directory = root
            .join("backup")
            .join(crate::chunked_sync::hash(b"data.db"));
        let snapshot = Connection::open(
            fs::read_dir(directory)
                .unwrap()
                .next()
                .unwrap()
                .unwrap()
                .path(),
        )
        .unwrap();
        assert_eq!(
            snapshot
                .query_row(
                    "SELECT hex(payload) FROM replica_events WHERE id='pending'",
                    [],
                    |row| row.get::<_, String>(0)
                )
                .unwrap(),
            "CAFE"
        );
        let layout = "replica:capture-layout:saved";
        assert!(super::super::migrator::get_meta(&db, layout)
            .unwrap()
            .is_none());
        assert_eq!(
            super::super::migrator::get_meta(&snapshot, layout)
                .unwrap()
                .as_deref(),
            Some("original-layout")
        );
        drop(snapshot);
        drop(db);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn first_registration_retires_old_columns_atomically_and_preserves_original_bytes() {
        let (root, db) = registration_fixture();
        db.pragma_update(None, "foreign_keys", "ON").unwrap();
        db.execute_batch("INSERT INTO library_identity VALUES(1,'schema-source','base',NULL,1);ALTER TABLE home_panel_layout ADD COLUMN retired_text TEXT;ALTER TABLE home_panel_layout ADD COLUMN retired_blob BLOB;UPDATE home_panel_layout SET retired_text=CAST(x'61FF0062' AS TEXT),retired_blob=x'00FF80';CREATE INDEX idx_old_layout ON home_panel_layout(retired_text);CREATE TABLE commit_guard(panel_id TEXT REFERENCES home_panel_layout(panel_id) DEFERRABLE INITIALLY DEFERRED);CREATE TRIGGER fail_archive AFTER INSERT ON recovery_records BEGIN INSERT INTO commit_guard VALUES('missing');END;").unwrap();
        db.execute_batch("DROP TRIGGER trg_plugin_create_event_delete;CREATE TRIGGER trg_plugin_create_event_delete AFTER DELETE ON calendar_event BEGIN SELECT 1;END;").unwrap();
        let tables = vec![
            "home_panel_layout".to_string(),
            "calendar_event_records".to_string(),
        ];
        let before = fs::read(root.join("data.db")).unwrap();
        assert!(
            prepare_registration_with_plugins(&db, "original-generation", None, Some(&tables))
                .err()
                .unwrap()
                .contains("FOREIGN KEY")
        );
        assert_eq!(fs::read(root.join("data.db")).unwrap(), before);
        assert_eq!(
            db.query_row(
                "SELECT hex(retired_blob) FROM home_panel_layout",
                [],
                |row| row.get::<_, String>(0)
            )
            .unwrap(),
            "00FF80"
        );
        assert_eq!(
            db.query_row("SELECT count(*) FROM recovery_records", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        db.execute_batch("DROP TRIGGER fail_archive").unwrap();
        prepare_registration_with_plugins(&db, "original-generation", None, Some(&tables)).unwrap();
        assert_eq!(db.query_row("SELECT tbl_name FROM sqlite_schema WHERE type='trigger' AND name='trg_plugin_create_event_delete'", [], |row|row.get::<_,String>(0)).unwrap(), "calendar_event_records");
        assert_eq!(
            db.query_row(
                "SELECT sort FROM home_panel_layout WHERE panel_id='original'",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            9007199254740993
        );
        assert_eq!(db.query_row("SELECT count(*) FROM pragma_table_info('home_panel_layout') WHERE name IN ('retired_text','retired_blob')", [], |row|row.get::<_,i64>(0)).unwrap(), 0);
        let id = db
            .query_row(
                "SELECT id FROM recovery_records WHERE reason_code='legacy-schema-columns'",
                [],
                |row| row.get::<_, String>(0),
            )
            .unwrap();
        super::super::recovery_rows::RecoveryRowStore::new(
            &db,
            "schema-source",
            &["home_panel_layout"],
        )
        .unwrap()
        .verify(&id)
        .unwrap();
        assert_eq!(db.query_row("SELECT substr(data,-7) FROM recovery_record_parts WHERE record_id=?1 ORDER BY part_index DESC LIMIT 1", [&id], |row|row.get::<_,Vec<u8>>(0)).unwrap(), vec![97,255,0,98,0,255,128]);
        prepare_registration_with_plugins(&db, "original-generation", None, Some(&tables)).unwrap();
        assert_eq!(
            db.query_row(
                "SELECT count(*) FROM recovery_records WHERE reason_code='legacy-schema-columns'",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            1
        );
        db.execute_batch("ALTER TABLE home_panel_layout ADD COLUMN future BLOB")
            .unwrap();
        db.execute(
            "UPDATE schema_meta SET value=?1 WHERE key='main_schema_version'",
            [(super::super::migrator::main_schema_version() + 1).to_string()],
        )
        .unwrap();
        let future = fs::read(root.join("data.db")).unwrap();
        assert!(
            prepare_registration_with_plugins(&db, "original-generation", None, Some(&tables))
                .err()
                .unwrap()
                .contains("首次准备前须完成当前结构升级")
        );
        assert_eq!(fs::read(root.join("data.db")).unwrap(), future);
        db.execute(
            "UPDATE schema_meta SET value=?1 WHERE key='main_schema_version'",
            [super::super::migrator::main_schema_version().to_string()],
        )
        .unwrap();
        db.execute_batch("CREATE TABLE replica_old_queue(id INTEGER PRIMARY KEY,bytes BLOB);INSERT INTO replica_old_queue VALUES(1,x'00FF80')").unwrap();
        assert!(
            prepare_registration_with_plugins(&db, "original-generation", None, Some(&tables))
                .unwrap()
                .has_replica_material
        );
        assert_eq!(
            db.query_row(
                "SELECT count(*) FROM pragma_table_info('home_panel_layout') WHERE name='future'",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            1
        );
        assert_eq!(
            db.query_row("SELECT hex(bytes) FROM replica_old_queue", [], |row| row
                .get::<_, String>(
                0
            ))
            .unwrap(),
            "00FF80"
        );
        drop(db);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn media_source_upgrade_is_atomic_retryable_and_preserves_original_rows() {
        let (root, mut db) = registration_fixture();
        db.execute_batch("INSERT INTO library_identity VALUES(1,'media-source','base',NULL,1)")
            .unwrap();
        for table in ["audio_note_sources", "video_notes"] {
            db.execute(&format!("INSERT INTO {table}(id,create_time,update_time,meta_info,speakers)VALUES(7,9007199254740993,2,?1,'')"), [r#"{"type":"online","ref":{"id":"retained"}}"#]).unwrap();
            let call = |data: Value| {
                super::super::file_source_preparation::prepare(
                    &db,
                    &serde_json::from_value(data).unwrap(),
                )
            };
            let scope = json!({"database":"data.db","generation":"original-generation"});
            let page = call(json!({"scope":scope,"table":table})).unwrap();
            let row = &page["rows"][0];
            let commit = json!({"scope":scope,"table":table,"commit":{"id":row["id"],"source":page["source"],"fingerprint":row["fingerprint"],"metadata":row["metadata"]}});
            db.execute_batch(&format!("CREATE TEMP TRIGGER fail_media BEFORE UPDATE ON {table} BEGIN SELECT RAISE(ABORT,'media commit failure');END")).unwrap();
            assert!(call(commit.clone())
                .unwrap_err()
                .contains("media commit failure"));
            assert_eq!(
                db.query_row("SELECT count(*) FROM recovery_records", [], |r| r
                    .get::<_, i64>(0))
                    .unwrap(),
                if table == "audio_note_sources" { 0 } else { 1 }
            );
            assert_eq!(
                db.query_row(&format!("SELECT speakers FROM {table}"), [], |r| r
                    .get::<_, String>(0))
                    .unwrap(),
                ""
            );
            db.execute_batch("DROP TRIGGER fail_media").unwrap();
            call(commit.clone()).unwrap();
            assert_eq!(
                db.query_row(&format!("SELECT speakers FROM {table}"), [], |r| r
                    .get::<_, String>(0))
                    .unwrap(),
                "{}"
            );
            assert_eq!(
                db.query_row(&format!("SELECT create_time FROM {table}"), [], |r| r
                    .get::<_, i64>(0))
                    .unwrap(),
                9007199254740993
            );
            assert!(call(commit).unwrap_err().contains("原行或来源已变化"));
        }
        let path = root.join("old-cover.bin");
        fs::write(&path, b"original cover bytes").unwrap();
        let directory = root.join("resource-cache");
        let manifest =
            crate::replica_resource_files::import(&directory, &path, &|| Ok(())).unwrap();
        let resource_scope = crate::library_resources::ResourceScope {
            expected_database_name: "original.db".into(),
            expected_generation: "original-generation".into(),
            expected_source_id: Some("media-source".into()),
        };
        crate::library_resources::remember(
            &mut db,
            &resource_scope,
            "media-source",
            &manifest,
            &crate::replica_resource_files::file_path(&directory, &manifest),
            true,
        )
        .unwrap();
        let reference = format!("tau-resource:{}", manifest.root_hash);
        db.execute("INSERT INTO articles(id,title,create_time,update_time,tags,banner_bg)VALUES(7,'旧封面',9007199254740993,2,'[]',?1)", [path.to_str().unwrap()]).unwrap();
        let call = |data: Value| {
            super::super::file_source_preparation::prepare(
                &db,
                &serde_json::from_value(data).unwrap(),
            )
        };
        let scope = json!({"database":"data.db","generation":"original-generation"});
        db.execute(
            "UPDATE video_notes SET cover_path=?1 WHERE id=7",
            [path.to_str().unwrap()],
        )
        .unwrap();
        let page = call(json!({"scope":scope,"table":"video_notes"})).unwrap();
        let row = &page["rows"][0];
        assert_eq!(row["coverPath"], path.to_str().unwrap());
        let mut commit = json!({"scope":scope,"table":"video_notes","commit":{"id":row["id"],"source":page["source"],"fingerprint":row["fingerprint"],"metadata":row["metadata"],"coverPath":format!("tau-resource:{}", "0".repeat(64))}});
        assert!(call(commit.clone())
            .unwrap_err()
            .contains("视频封面清单未准备"));
        commit["commit"]["coverPath"] = json!(reference);
        call(commit.clone()).unwrap();
        assert_eq!(
            db.query_row("SELECT cover_path FROM video_notes WHERE id=7", [], |r| {
                r.get::<_, String>(0)
            })
            .unwrap(),
            reference
        );
        assert!(call(commit).unwrap_err().contains("原行或来源已变化"));
        let page = call(json!({"scope":scope,"table":"articles"})).unwrap();
        let row = &page["rows"][0];
        let commit = json!({"scope":scope,"table":"articles","commit":{"id":row["id"],"source":page["source"],"fingerprint":row["fingerprint"],"metadata":json!({"type":"local","filePath":reference}).to_string()}});
        db.execute_batch("CREATE TEMP TRIGGER fail_cover BEFORE UPDATE OF banner_bg ON articles BEGIN SELECT RAISE(ABORT,'cover commit failure'); END").unwrap();
        assert!(call(commit.clone())
            .unwrap_err()
            .contains("cover commit failure"));
        assert_eq!(
            db.query_row("SELECT banner_bg FROM articles WHERE id=7", [], |r| r
                .get::<_, String>(0))
                .unwrap(),
            path.to_str().unwrap()
        );
        db.execute_batch("DROP TRIGGER fail_cover").unwrap();
        call(commit.clone()).unwrap();
        assert_eq!(
            db.query_row(
                "SELECT banner_bg,create_time FROM articles WHERE id=7",
                [],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
            )
            .unwrap(),
            (reference.clone(), 9007199254740993)
        );
        assert!(call(commit).unwrap_err().contains("原行或来源已变化"));
        db.execute_batch("INSERT INTO contents(id,create_time,update_time,content,count,ref_count)VALUES(99,10,20,'[]',0,1)").unwrap();
        db.execute("INSERT INTO diary_entries(id,type,date,content_id,weather,mood,tags,word_count,create_time,update_time)VALUES(99,'daily','2020-01-01',99,?1,?2,'[]',0,10,20)",rusqlite::params![json!({"type":"image","value":path.to_str().unwrap()}).to_string(),json!({"type":"image","value":"100-fill"}).to_string()]).unwrap();
        let page = call(json!({"scope":scope,"table":"diary_entries","column":"weather"})).unwrap();
        let row = &page["rows"][0];
        let commit = json!({"scope":scope,"table":"diary_entries","column":"weather","commit":{"id":row["id"],"source":page["source"],"fingerprint":row["fingerprint"],"metadata":json!({"type":"image","value":reference}).to_string()}});
        db.execute_batch("CREATE TEMP TRIGGER fail_diary BEFORE UPDATE OF weather ON diary_entries BEGIN SELECT RAISE(ABORT,'diary commit failure');END").unwrap();
        assert!(call(commit.clone())
            .unwrap_err()
            .contains("diary commit failure"));
        assert_eq!(
            db.query_row("SELECT weather FROM diary_entries WHERE id=99", [], |r| {
                r.get::<_, String>(0)
            })
            .unwrap(),
            row["metadata"].as_str().unwrap()
        );
        db.execute_batch("DROP TRIGGER fail_diary").unwrap();
        call(commit).unwrap();
        let weather: String = db
            .query_row("SELECT weather FROM diary_entries WHERE id=99", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&weather).unwrap(),
            json!({"type":"image","value":reference})
        );
        call(json!({"scope":scope,"table":"diary_entries","column":"mood"})).unwrap();
        assert_eq!(
            db.query_row(
                "SELECT count(*) FROM diary_segments WHERE diary_id=99 AND content_id=99",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            1
        );
        assert_eq!(
            db.query_row("SELECT ref_count FROM contents WHERE id=99", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
        db.execute_batch(
            "INSERT INTO replica_inbox VALUES('diary-old-queue',x'00FF80',NULL,'received',NULL)",
        )
        .unwrap();
        assert!(
            call(json!({"scope":scope,"table":"diary_entries","column":"weather"}))
                .unwrap_err()
                .contains("已有复制会话需显式迁移")
        );
        assert_eq!(
            db.query_row(
                "SELECT hex(payload) FROM replica_inbox WHERE encoding_id='diary-old-queue'",
                [],
                |r| r.get::<_, String>(0)
            )
            .unwrap(),
            "00FF80"
        );
        drop(db);
        fs::remove_dir_all(root).unwrap();
    }

    // 旧会话的附件已归档为缺件时，首次启用曾因提交阶段要求真实附件清单而反复失败。
    #[test]
    fn legacy_session_accepts_verified_missing_assets_but_never_missing_original_lines() {
        use crate::{library_resources, replica_resource_files as files};

        let (root, db) = registration_fixture();
        db.execute_batch(
            "INSERT INTO library_identity VALUES(1,'source','base',NULL,1);
            INSERT INTO chat_session(id,scope,session_file,create_time,update_time)
            VALUES('chat','main-chat','original.jsonl',1,2)",
        )
        .unwrap();
        let scope = library_resources::ResourceScope {
            expected_database_name: "data.db".into(),
            expected_generation: "original-generation".into(),
            expected_source_id: Some("source".into()),
        };
        let image = "~/.editor/resources/missing.png";
        let missing = library_resources::remember_unavailable(&db, &scope, image).unwrap();
        let header = json!({"type":"session","version":3,"id":"chat","timestamp":"2026-12-03T00:00:00Z","cwd":""}).to_string();
        let line =
            json!({"type":"custom","customType":"desktop-display","id":"msg","parentId":null,
            "timestamp":"2026-12-03T00:00:01Z","data":{"content":[{"type":"image","image":image}]}})
            .to_string();
        let original = format!("{header}\n{line}\n");
        fs::create_dir_all(root.join("sessions/data")).unwrap();
        let path = root.join("sessions/data/original.jsonl");
        fs::write(&path, &original).unwrap();
        let call = |action: Value| {
            super::super::pdf_session_preparation::prepare(&db, &root, &serde_json::from_value(json!({
                "scope":{"database":"data.db","generation":"original-generation"},"source":"source","request":action
            })).unwrap())
        };
        let revision = call(json!({"action":"begin","id":"chat"})).unwrap()["revision"].clone();
        let item = |record: Value| {
            let material = record.to_string();
            json!({"id":crate::chunked_sync::hash(material.as_bytes()),"material":material})
        };
        let first = item(
            json!({"session":"chat","kind":"header","nativeId":"chat","parent":null,
            "links":{},"line":header,"assets":{},"unverifiedAssets":[]}),
        );
        let entry = |raw: Value, asset: &str| {
            item(json!({"session":"chat","kind":"entry",
            "nativeId":"msg","parent":null,"links":{},"line":raw,
            "assets":{"data.content.0.image":asset},"unverifiedAssets":["data.content.0.image"]}))
        };
        let commit = |second: &Value| {
            call(json!({"action":"commit","id":"chat",
            "revision":revision,"records":[first,second]}))
        };
        let insert = |manifest: Value| {
            let id = manifest["rootHash"].as_str().unwrap();
            db.execute(
                "INSERT INTO resource_blobs(id,manifest) VALUES(?1,?2)",
                rusqlite::params![id, manifest.to_string()],
            )
            .unwrap();
            format!("tau-resource:{id}")
        };
        let foreign = insert(files::unavailable_material("another-source", image));
        let mut invalid = files::unavailable_material("source", "other.png");
        invalid["referenceHash"] = json!(crate::chunked_sync::hash(image.as_bytes()));
        let damaged = insert(invalid);
        let absent = format!("tau-resource:{}", crate::chunked_sync::hash(b"absent"));
        for second in [
            entry(json!(line), &foreign),
            entry(json!(line), &damaged),
            entry(json!(line), &absent),
            entry(json!({"blob":missing}), &missing),
        ] {
            assert!(commit(&second).is_err(), "非法会话材料被接受 {second}");
            let written: i64 = db
                .query_row("SELECT count(*) FROM chat_session_records", [], |row| {
                    row.get(0)
                })
                .unwrap();
            assert_eq!(written, 0);
        }
        let message = entry(json!(line), &missing);
        assert_eq!(commit(&message).unwrap()["prepared"], 2);
        assert_eq!(commit(&message).unwrap()["prepared"], 0);
        let saved: String = db
            .query_row(
                "SELECT material FROM chat_session_records WHERE id=?1",
                [message["id"].as_str().unwrap()],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(saved, message["material"].as_str().unwrap());
        assert!(library_resources::has_material(&db, &missing).unwrap());
        let local_files: i64 = db
            .query_row("SELECT count(*) FROM resource_local_files", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(local_files, 0);
        assert_eq!(fs::read_to_string(path).unwrap(), original);
        drop(db);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn legacy_pdf_session_commit_failure_preserves_raw_rows_and_pending_material() {
        let (root, db) = registration_fixture();
        db.execute_batch("PRAGMA foreign_keys=ON;INSERT INTO library_identity VALUES(1,'pdf-source','base',NULL,1);INSERT INTO pdfs(id,create_time,update_time,is_local)VALUES(7,1,2,1);INSERT INTO chat_session(id,scope,domain_ref,session_file,cwd,title,create_time,update_time)VALUES('pdf-session','pdf-chat','7','original.jsonl','/original',x'FF0080',9007199254740993,2)").unwrap();
        fs::create_dir_all(root.join("sessions/data")).unwrap();
        let path = root.join("sessions/data/original.jsonl");
        let bytes = br#"{"type":"session","id":"pdf-session","version":3,"cwd":"","timestamp":"2026-12-03T00:00:00Z"}"#;
        fs::write(&path, bytes).unwrap();
        let call = |action: Value| {
            super::super::pdf_session_preparation::prepare(&db, &root, &serde_json::from_value(json!({
                "scope":{"database":"data.db","generation":"original-generation"},"source":"pdf-source","request":action
            })).unwrap())
        };
        let fingerprint = || {
            let tx = Transaction::new_unchecked(&db, TransactionBehavior::Deferred).unwrap();
            let value = super::super::recovery_rows::RecoveryRowStore::new(
                &tx,
                "pdf-source",
                &["chat_session"],
            )
            .unwrap()
            .fingerprint(
                "chat_session",
                &[rusqlite::types::Value::Text("pdf-session".into())],
            )
            .unwrap();
            tx.commit().unwrap();
            value
        };
        let before = fingerprint();
        let empty_target = call(json!({"action":"target","id":"pdf-session"})).unwrap();
        let page = call(json!({"action":"page","after":null})).unwrap();
        assert_eq!(page["targets"]["pdf-session"], empty_target);
        let revision =
            call(json!({"action":"begin","id":"pdf-session"})).unwrap()["revision"].clone();
        assert!(call(json!({"action":"archive","id":"pdf-session","revision":revision,"offset":0,"length":bytes.len()})).is_err());
        let material = json!({"session":"pdf-session","kind":"header","nativeId":"pdf-session","parent":null,"links":{},"line":std::str::from_utf8(bytes).unwrap(),"assets":{},"unverifiedAssets":[]}).to_string();
        let item = json!({"id":crate::chunked_sync::hash(material.as_bytes()),"material":material});
        let commit =
            json!({"action":"commit","id":"pdf-session","revision":revision,"records":[item]});
        db.execute_batch("CREATE TABLE session_commit_parent(id INTEGER PRIMARY KEY);CREATE TABLE session_commit_guard(parent_id INTEGER REFERENCES session_commit_parent(id) DEFERRABLE INITIALLY DEFERRED);CREATE TEMP TRIGGER fail_session_commit AFTER INSERT ON chat_session_records BEGIN INSERT INTO session_commit_guard VALUES(1);END").unwrap();
        assert!(call(commit.clone()).unwrap_err().contains("FOREIGN KEY"));
        assert_eq!(
            db.query_row("SELECT count(*) FROM chat_session_records", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        assert_eq!(fs::read(&path).unwrap(), bytes);
        db.execute_batch("DROP TRIGGER fail_session_commit")
            .unwrap();
        assert_eq!(call(commit.clone()).unwrap()["prepared"], 1);
        assert_eq!(call(commit.clone()).unwrap()["prepared"], 0);
        let populated_target = call(json!({"action":"target","id":"pdf-session"})).unwrap();
        assert_eq!(populated_target["revision"], empty_target["revision"]);
        assert_ne!(
            populated_target["recordsRevision"],
            empty_target["recordsRevision"]
        );
        assert!(call(json!({"action":"records","id":"pdf-session","revision":revision,"recordsRevision":empty_target["recordsRevision"],"after":null})).unwrap_err().contains("见证已过期"));
        let records = call(json!({"action":"records","id":"pdf-session","revision":revision,"recordsRevision":populated_target["recordsRevision"],"after":null})).unwrap();
        assert_eq!(records["records"], json!([item]));
        let next_page = json!({"action":"records","id":"pdf-session","revision":revision,
            "recordsRevision":populated_target["recordsRevision"], "recordsProof":records["recordsProof"],
            "after":item["id"]});
        assert_eq!(call(next_page.clone()).unwrap()["records"], json!([]));
        assert_eq!(
            call(json!({"action":"target","id":"pdf-session"})).unwrap(),
            populated_target
        );
        let material = item["material"].as_str().unwrap();
        db.execute(
            "UPDATE chat_session_records SET material=?1 WHERE session_id='pdf-session'",
            [format!("{material} ")],
        )
        .unwrap();
        // 即使只改上页的材料，旧游标也不能把最后一页误报为已完成。
        assert!(call(next_page).unwrap_err().contains("见证已过期"));
        let edited_target = call(json!({"action":"target","id":"pdf-session"})).unwrap();
        assert_eq!(edited_target["revision"], populated_target["revision"]);
        assert_ne!(
            edited_target["recordsRevision"],
            populated_target["recordsRevision"]
        );
        assert!(call(json!({"action":"records","id":"pdf-session","revision":revision,"recordsRevision":populated_target["recordsRevision"],"after":null})).unwrap_err().contains("见证已过期"));
        db.execute(
            "UPDATE chat_session_records SET material=?1 WHERE session_id='pdf-session'",
            [material],
        )
        .unwrap();
        fs::write(&path, b"changed").unwrap();
        assert!(call(commit.clone()).unwrap_err().contains("见证已过期"));
        fs::write(&path, bytes).unwrap();
        fs::create_dir_all(root.join("ai-journals/data")).unwrap();
        let pending = root.join("ai-journals/data/unrecovered.stage");
        fs::write(&pending, b"unconfirmed original").unwrap();
        assert!(call(json!({"action":"page","after":null}))
            .unwrap_err()
            .contains("未恢复的文件日志"));
        assert_eq!(fs::read(&pending).unwrap(), b"unconfirmed original");
        fs::remove_file(&pending).unwrap();
        db.execute_batch("CREATE TABLE replica_unknown_queue(payload BLOB);INSERT INTO replica_unknown_queue VALUES(x'00FF80')").unwrap();
        assert!(call(json!({"action":"page","after":null}))
            .unwrap_err()
            .contains("显式迁移"));
        assert_eq!(
            db.query_row("SELECT count(*) FROM replica_unknown_queue", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert_eq!(fingerprint(), before);
        assert_eq!(fs::read(&path).unwrap(), bytes);
        drop(db);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn registration_prepares_legacy_bookmarks_in_pages_and_preserves_unknown_queue() {
        let (root, db) = registration_fixture();
        db.execute_batch("INSERT INTO library_identity VALUES(1,'pdf-source','base',NULL,1);INSERT INTO pdfs(id,create_time,update_time,is_local)VALUES(7,1,2,1);INSERT INTO pdf_bookmarks VALUES(1,1,2,7,'{\"title\":\"valid\"}');INSERT INTO pdf_bookmarks VALUES(21,9007199254740993,2,7,CAST(x'FF0080' AS TEXT))").unwrap();
        for id in 2..21 {
            db.execute(
                "INSERT INTO pdf_bookmarks VALUES(?1,1,2,999,?2)",
                rusqlite::params![id, format!("{{\"title\":\"orphan-{id}\"}}")],
            )
            .unwrap();
        }
        db.execute_batch("CREATE TEMP TRIGGER reject_bookmark_prepare BEFORE DELETE ON pdf_bookmarks BEGIN SELECT RAISE(ABORT,'bookmark archive rollback');END").unwrap();
        assert!(prepare_registration(&db, "original-generation")
            .err()
            .unwrap()
            .contains("bookmark archive rollback"));
        assert_eq!(
            db.query_row("SELECT count(*) FROM recovery_records", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        assert_eq!(
            db.query_row("SELECT count(*) FROM pdf_bookmarks", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            21
        );
        db.execute_batch("DROP TRIGGER reject_bookmark_prepare")
            .unwrap();
        prepare_registration(&db, "original-generation").unwrap();
        let records = db.prepare("SELECT id,component_id,reason_code FROM recovery_records WHERE table_name='pdf_bookmarks' ORDER BY component_id").unwrap().query_map([],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?))).unwrap().collect::<rusqlite::Result<Vec<_>>>().unwrap();
        let archive = super::super::recovery_rows::RecoveryRowStore::new(
            &db,
            "pdf-source",
            &["pdf_bookmarks"],
        )
        .unwrap();
        assert_eq!(records.len(), 20);
        for (id, component, reason) in &records {
            archive.verify(id).unwrap();
            if component == "pdf_bookmarks:21" {
                assert_eq!(reason, "invalid-pdf-bookmark");
                assert_eq!(db.query_row("SELECT substr(data,-3) FROM recovery_record_parts WHERE record_id=?1 ORDER BY part_index DESC LIMIT 1",[id],|r|r.get::<_,Vec<u8>>(0)).unwrap(),vec![255,0,128]);
            } else {
                assert_eq!(reason, "orphan-pdf-bookmark");
                let number = component.strip_prefix("pdf_bookmarks:").unwrap();
                assert_eq!(
                    archive.peek_text(id, "bookmark_payload", 1024).unwrap(),
                    Some(format!("{{\"title\":\"orphan-{number}\"}}"))
                );
            }
        }
        assert_eq!(
            db.query_row("SELECT bookmark_payload FROM pdf_bookmarks", [], |r| r
                .get::<_, String>(
                0
            ))
            .unwrap(),
            "{\"title\":\"valid\"}"
        );
        prepare_registration(&db, "original-generation").unwrap();
        assert_eq!(
            db.query_row("SELECT count(*) FROM recovery_records", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            20
        );
        db.execute_batch("INSERT INTO pdf_bookmarks VALUES(22,1,2,999,'{\"title\":\"queued orphan\"}');CREATE TABLE replica_unknown_queue(payload BLOB);INSERT INTO replica_unknown_queue VALUES(x'00FF80')").unwrap();
        assert!(prepare_registration(&db, "original-generation")
            .err()
            .unwrap()
            .contains("显式迁移"));
        assert_eq!(
            db.query_row(
                "SELECT bookmark_payload FROM pdf_bookmarks WHERE id=22",
                [],
                |r| r.get::<_, String>(0)
            )
            .unwrap(),
            "{\"title\":\"queued orphan\"}"
        );
        assert_eq!(
            db.query_row("SELECT payload FROM replica_unknown_queue", [], |r| r
                .get::<_, Vec<u8>>(0))
                .unwrap(),
            vec![0, 255, 128]
        );
        drop(db);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn registration_marker_is_transactional_and_blocks_legacy_sync_without_a_file_protocol() {
        let (root, db) = registration_fixture();
        db.execute_batch("CREATE TEMP TRIGGER reject_registration BEFORE INSERT ON schema_meta WHEN NEW.key='replica_registration_generation' BEGIN SELECT RAISE(ABORT,'registration failed');END").unwrap();
        assert!(prepare_registration(&db, "original-generation").is_err());
        assert_eq!(
            db.query_row("SELECT count(*) FROM library_identity", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        assert!(assert_legacy_sync(&root, "data.db").is_ok());
        db.execute_batch("DROP TRIGGER reject_registration")
            .unwrap();
        let source = prepare_registration(&db, "original-generation")
            .unwrap()
            .source_id
            .expect("空资料库登记必须建立来源身份");
        assert_eq!(
            prepare_registration(&db, "original-generation")
                .unwrap()
                .source_id,
            Some(source)
        );
        assert!(assert_legacy_sync(&root, "data.db")
            .unwrap_err()
            .contains("REPLICA_BRANCH_RECOVERY_REQUIRED"));
        assert!(prepare_registration(&db, "changed-generation").is_err());
        assert!(!root.join("replica-admissions").exists());
        assert_eq!(
            db.query_row(
                "SELECT sort FROM home_panel_layout WHERE panel_id='original'",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            9007199254740993
        );
        drop(db);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn registration_preserves_old_queue_when_its_source_identity_is_missing() {
        for table in ["replica_inbox", "replica_legacy_outbox"] {
            let (root, db) = registration_fixture();
            if table == "replica_inbox" {
                db.execute_batch("INSERT INTO replica_inbox VALUES('old-source-queue',x'00FF80',NULL,'received',NULL)").unwrap();
            } else {
                db.execute_batch("CREATE TABLE replica_legacy_outbox(payload BLOB);INSERT INTO replica_legacy_outbox VALUES(x'00FF80')").unwrap();
            }
            assert!(
                observe(&db, "original-generation")
                    .unwrap()
                    .has_replica_material
            );
            assert!(prepare_registration(&db, "original-generation")
                .err()
                .expect("旧队列缺少来源身份时必须拒绝登记")
                .contains("REPLICA_SOURCE_RECOVERY_REQUIRED"));
            assert_eq!(
                db.query_row(&format!("SELECT hex(payload) FROM {table}"), [], |r| r
                    .get::<_, String>(
                    0
                ))
                .unwrap(),
                "00FF80"
            );
            assert_eq!(
                db.query_row("SELECT count(*) FROM library_identity", [], |r| r
                    .get::<_, i64>(0))
                    .unwrap(),
                0
            );
            assert!(assert_legacy_sync(&root, "data.db").is_err());
            drop(db);
            fs::remove_dir_all(root).unwrap();
        }
    }

    #[test]
    fn legacy_pdf_source_commit_failure_preserves_originals_and_unknown_queue() {
        let (root, mut db) = registration_fixture();
        db.execute_batch("PRAGMA foreign_keys=ON;INSERT INTO library_identity VALUES(1,'pdf-source','base',NULL,1);INSERT INTO pdfs(id,create_time,update_time,is_local,remote_url,content)VALUES(9007199254740993,9007199254740995,2,0,'https://example.test/original.pdf',x'00FF80')").unwrap();
        fs::create_dir(root.join("resources")).unwrap();
        let path = root.join("resources/original.pdf");
        let bytes = b"%PDF-1.7\noriginal bytes\0";
        fs::write(&path, bytes).unwrap();
        let directory = root.join("resource-cache");
        let manifest =
            crate::replica_resource_files::import(&directory, &path, &|| Ok(())).unwrap();
        let resource_scope = crate::library_resources::ResourceScope {
            expected_database_name: "original.db".into(),
            expected_generation: "original-generation".into(),
            expected_source_id: Some("pdf-source".into()),
        };
        crate::library_resources::remember(
            &mut db,
            &resource_scope,
            "pdf-source",
            &manifest,
            &crate::replica_resource_files::file_path(&directory, &manifest),
            true,
        )
        .unwrap();
        let reference = format!("tau-resource:{}", manifest.root_hash);
        let scope = json!({"database":"original.db","generation":"original-generation"});
        let request = |value: Value| {
            serde_json::from_value::<super::super::pdf_preparation::SourceRequest>(value).unwrap()
        };
        let page =
            super::super::pdf_preparation::sources(&db, &request(json!({"scope":scope}))).unwrap();
        assert_eq!(page["rows"][0]["id"], "9007199254740993");
        assert_eq!(
            page["rows"][0]["reference"],
            "https://example.test/original.pdf"
        );
        let commit = json!({"scope":scope,"commit":{"id":page["rows"][0]["id"],"source":page["source"],"fingerprint":page["rows"][0]["fingerprint"],"reference":reference}});
        db.execute_batch("CREATE TABLE source_commit_parent(id INTEGER PRIMARY KEY);CREATE TABLE source_commit_guard(parent_id INTEGER REFERENCES source_commit_parent(id) DEFERRABLE INITIALLY DEFERRED);CREATE TEMP TRIGGER fail_pdf_commit AFTER UPDATE OF file_path ON pdfs BEGIN INSERT INTO source_commit_guard VALUES(1);END").unwrap();
        assert!(
            super::super::pdf_preparation::sources(&db, &request(commit.clone()))
                .unwrap_err()
                .contains("FOREIGN KEY")
        );
        assert_eq!(
            db.query_row("SELECT count(*) FROM recovery_records", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        assert!(db
            .query_row("SELECT file_path FROM pdfs", [], |r| r
                .get::<_, Option<String>>(0))
            .unwrap()
            .is_none());
        assert_eq!(fs::read(&path).unwrap(), bytes);
        db.execute_batch("DROP TRIGGER fail_pdf_commit;DROP TABLE source_commit_guard;DROP TABLE source_commit_parent").unwrap();
        super::super::pdf_preparation::sources(&db, &request(commit)).unwrap();
        let original: String = db
            .query_row("SELECT id FROM recovery_records", [], |r| r.get(0))
            .unwrap();
        let archive =
            super::super::recovery_rows::RecoveryRowStore::new(&db, "pdf-source", &["pdfs"])
                .unwrap();
        archive.verify(&original).unwrap();
        assert_eq!(
            archive
                .peek_text(&original, "remote_url", 1024)
                .unwrap()
                .as_deref(),
            Some("https://example.test/original.pdf")
        );
        assert_eq!(
            db.query_row("SELECT create_time FROM pdfs", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            9007199254740995
        );
        assert_eq!(
            db.query_row("SELECT content FROM pdfs", [], |r| r.get::<_, Vec<u8>>(0))
                .unwrap(),
            vec![0, 255, 128]
        );
        let page =
            super::super::pdf_preparation::sources(&db, &request(json!({"scope":scope}))).unwrap();
        assert_eq!(page["rows"][0]["reference"], reference);
        let commit = json!({"scope":scope,"commit":{"id":page["rows"][0]["id"],"source":page["source"],"fingerprint":page["rows"][0]["fingerprint"],"reference":reference}});
        super::super::pdf_preparation::sources(&db, &request(commit.clone())).unwrap();
        assert_eq!(
            db.query_row("SELECT count(*) FROM recovery_records", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
        db.execute("UPDATE pdfs SET category='concurrent'", [])
            .unwrap();
        assert!(
            super::super::pdf_preparation::sources(&db, &request(commit))
                .unwrap_err()
                .contains("原行或来源已变化")
        );
        assert!(super::super::pdf_preparation::sources(
            &db,
            &request(json!({"scope":scope,"after":"9007199254740993"}))
        )
        .unwrap()["rows"]
            .as_array()
            .unwrap()
            .is_empty());
        db.execute_batch("INSERT INTO pdfs(id,create_time,update_time,is_local,file_path)VALUES(99,1,2,1,CAST(x'FF0080' AS TEXT))").unwrap();
        assert!(
            super::super::pdf_preparation::sources(&db, &request(json!({"scope":scope})))
                .unwrap_err()
                .contains("来源文本损坏")
        );
        assert_eq!(
            db.query_row("SELECT hex(file_path) FROM pdfs WHERE id=99", [], |r| {
                r.get::<_, String>(0)
            })
            .unwrap(),
            "FF0080"
        );
        db.execute("INSERT INTO web_link(id,create_time,update_time,title,url,source_type)VALUES(7,9007199254740993,2,'旧网页',?1,'local')", [path.to_str().unwrap()]).unwrap();
        let media = |value: Value| {
            super::super::file_source_preparation::prepare(
                &db,
                &serde_json::from_value(value).unwrap(),
            )
        };
        let page = media(json!({"scope":scope,"table":"web_link"})).unwrap();
        let row = &page["rows"][0];
        let commit = json!({"scope":scope,"table":"web_link","commit":{"id":row["id"],"source":page["source"],"fingerprint":row["fingerprint"],"metadata":json!({"type":"local","filePath":reference}).to_string()}});
        media(commit.clone()).unwrap();
        assert_eq!(
            db.query_row("SELECT url FROM web_link WHERE id=7", [], |r| r
                .get::<_, String>(0))
                .unwrap(),
            reference
        );
        assert_eq!(
            db.query_row("SELECT create_time FROM web_link WHERE id=7", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            9007199254740993
        );
        assert!(media(commit).unwrap_err().contains("原行或来源已变化"));
        db.execute("INSERT INTO transcriptions(id,source_type,source_path,create_time,update_time,text,language,language_probability,duration,processing_time,model_size,segments,ref_count)VALUES(7,'video',?1,9007199254740993,2,'原始转录','zh',1,1,1,'small','[]',NULL)",[path.to_str().unwrap()]).unwrap();
        db.execute(
            "INSERT INTO resource_sync_blacklist(file_name,create_time,update_time)VALUES(?1,1,2)",
            [path.file_name().unwrap().to_str().unwrap()],
        )
        .unwrap();
        for table in ["transcriptions", "resource_sync_blacklist"] {
            let page = media(json!({"scope":scope,"table":table})).unwrap();
            let row = &page["rows"][0];
            media(json!({"scope":scope,"table":table,"commit":{"id":row["id"],"source":page["source"],"fingerprint":row["fingerprint"],"metadata":json!({"type":"local","filePath":reference}).to_string()}})).unwrap();
        }
        assert_eq!(
            db.query_row("SELECT source_path FROM transcriptions", [], |r| r
                .get::<_, String>(0))
                .unwrap(),
            reference
        );
        assert_eq!(
            db.query_row("SELECT ref_count FROM transcriptions", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert_eq!(
            db.query_row("SELECT resource_id FROM resource_sync_blacklist", [], |r| r
                .get::<_, String>(0))
                .unwrap(),
            manifest.root_hash
        );
        db.execute_batch("CREATE TABLE replica_unknown_queue(payload BLOB);INSERT INTO replica_unknown_queue VALUES(x'00FF80')").unwrap();
        assert!(
            super::super::pdf_preparation::sources(&db, &request(json!({"scope":scope})))
                .unwrap_err()
                .contains("显式迁移")
        );
        assert_eq!(
            db.query_row("SELECT payload FROM replica_unknown_queue", [], |r| r
                .get::<_, Vec<u8>>(0))
                .unwrap(),
            vec![0, 255, 128]
        );
        drop(db);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn legacy_annotations_archive_and_update_together_with_stable_keys_and_original_queue_protection(
    ) {
        let (root, db) = registration_fixture();
        db.execute_batch("INSERT INTO library_identity VALUES(1,'pdf-source','base',NULL,1);INSERT INTO pdfs(id,create_time,update_time,is_local)VALUES(7,1,2,1)").unwrap();
        for id in 1..=18 {
            db.execute("INSERT INTO pdf_annotations(id,create_time,update_time,pdf_id,page_num,annotation_payload,notes,color)VALUES(?1,9007199254740995,2,7,0,'{\"id\":\"old-engine\"}','[]',x'00FF80')", [id]).unwrap();
        }
        db.execute_batch("UPDATE pdf_annotations SET notes=CAST(x'FF0080' AS TEXT) WHERE id=18")
            .unwrap();
        let request = |value: Value| {
            serde_json::from_value::<super::super::pdf_preparation::AnnotationRequest>(value)
                .unwrap()
        };
        let scope = json!({"database":"original.db","generation":"original-generation"});
        let page =
            super::super::pdf_preparation::annotations(&db, &request(json!({"scope":scope})))
                .unwrap();
        assert_eq!(page["rows"].as_array().unwrap().len(), 16);
        let next = super::super::pdf_preparation::annotations(
            &db,
            &request(json!({"scope":scope,"after":"16"})),
        )
        .unwrap();
        assert_eq!(next["rows"].as_array().unwrap().len(), 2);
        assert_eq!(next["rows"][1]["invalid"], 1);
        let row = &page["rows"][0];
        let commit = json!({"scope":scope,"commit":{"id":row["id"],"source":page["source"],"fingerprint":row["fingerprint"],"value":{"annotationKey":"stable-original","notes":"[]","areaData":null}}});
        db.execute_batch("CREATE TEMP TRIGGER reject_annotation BEFORE UPDATE ON pdf_annotations BEGIN SELECT RAISE(ABORT,'annotation archive rollback');END").unwrap();
        assert!(
            super::super::pdf_preparation::annotations(&db, &request(commit.clone()))
                .unwrap_err()
                .contains("annotation archive rollback")
        );
        assert_eq!(
            db.query_row("SELECT count(*) FROM recovery_records", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
        assert!(db
            .query_row(
                "SELECT annotation_key FROM pdf_annotations WHERE id=1",
                [],
                |r| r.get::<_, Option<String>>(0)
            )
            .unwrap()
            .is_none());
        db.execute_batch("DROP TRIGGER reject_annotation").unwrap();
        super::super::pdf_preparation::annotations(&db, &request(commit)).unwrap();
        let archive = super::super::recovery_rows::RecoveryRowStore::new(
            &db,
            "pdf-source",
            &["pdf_annotations"],
        )
        .unwrap();
        let original: String = db
            .query_row("SELECT id FROM recovery_records", [], |r| r.get(0))
            .unwrap();
        archive.verify(&original).unwrap();
        assert_eq!(
            db.query_row(
                "SELECT create_time FROM pdf_annotations WHERE id=1",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            9007199254740995
        );
        assert_eq!(
            db.query_row("SELECT color FROM pdf_annotations WHERE id=1", [], |r| r
                .get::<_, Vec<u8>>(0))
                .unwrap(),
            vec![0, 255, 128]
        );
        let page =
            super::super::pdf_preparation::annotations(&db, &request(json!({"scope":scope})))
                .unwrap();
        let commit = json!({"scope":scope,"commit":{"id":"1","source":"pdf-source","fingerprint":page["rows"][0]["fingerprint"],"value":{"annotationKey":"stable-original","notes":"[]","areaData":null}}});
        super::super::pdf_preparation::annotations(&db, &request(commit.clone())).unwrap();
        assert_eq!(
            db.query_row("SELECT count(*) FROM recovery_records", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
        db.execute(
            "UPDATE pdf_annotations SET notes='[{\"id\":\"concurrent\"}]' WHERE id=1",
            [],
        )
        .unwrap();
        assert!(
            super::super::pdf_preparation::annotations(&db, &request(commit))
                .unwrap_err()
                .contains("原行或来源已变化")
        );
        assert!(super::super::pdf_preparation::annotations(
            &db,
            &request(json!({"scope":{"database":"original.db","generation":"replaced"}}))
        )
        .unwrap_err()
        .contains("DATABASE_REPLACED"));
        super::super::pdf_preparation::annotations(&db, &request(json!({"scope":scope,"commit":{"id":"18","source":"pdf-source","fingerprint":next["rows"][1]["fingerprint"],"reason":"invalid-pdf-annotation"}}))).unwrap();
        let preserved: String = db
            .query_row(
                "SELECT id FROM recovery_records WHERE component_id='pdf_annotations:18'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        archive.verify(&preserved).unwrap();
        db.execute_batch("CREATE TABLE replica_unknown_queue(payload BLOB);INSERT INTO replica_unknown_queue VALUES(x'00FF80')").unwrap();
        assert!(
            super::super::pdf_preparation::annotations(&db, &request(json!({"scope":scope})))
                .unwrap_err()
                .contains("显式迁移")
        );
        assert_eq!(
            db.query_row("SELECT payload FROM replica_unknown_queue", [], |r| r
                .get::<_, Vec<u8>>(0))
                .unwrap(),
            vec![0, 255, 128]
        );
        drop(db);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn registration_marker_does_not_block_ordinary_schema_upgrade_or_discard_pending_material() {
        let (root, db) = registration_fixture();
        prepare_registration(&db, "original-generation").unwrap();
        db.execute(
            "UPDATE schema_meta SET value=?1 WHERE key='main_schema_version'",
            [(super::super::migrator::main_schema_version() - 1).to_string()],
        )
        .unwrap();
        db.execute_batch("DELETE FROM schema_meta WHERE key='main_schema_hash';INSERT INTO replica_inbox(encoding_id,payload,status)VALUES('unconfirmed',x'00FF0100','received')").unwrap();
        drop(db);
        let reopened = super::super::schema::ensure_main_file(&root, "data.db").unwrap();
        assert_eq!(
            reopened
                .query_row(
                    "SELECT value FROM schema_meta WHERE key='main_schema_version'",
                    [],
                    |r| r.get::<_, String>(0)
                )
                .unwrap(),
            super::super::migrator::main_schema_version().to_string()
        );
        assert_eq!(
            reopened
                .query_row(
                    "SELECT sort FROM home_panel_layout WHERE panel_id='original'",
                    [],
                    |r| r.get::<_, i64>(0)
                )
                .unwrap(),
            9007199254740993
        );
        assert_eq!(
            reopened
                .query_row(
                    "SELECT payload FROM replica_inbox WHERE encoding_id='unconfirmed'",
                    [],
                    |r| r.get::<_, Vec<u8>>(0)
                )
                .unwrap(),
            vec![0, 255, 1, 0]
        );
        assert!(assert_legacy_sync(&root, "data.db").is_err());
        drop(reopened);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn legacy_sync_refuses_current_and_unknown_old_replica_queues_without_touching_original_bytes()
    {
        let root = std::env::temp_dir().join(format!("tau-legacy-guard-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let path = root.join("old.db");
        let db = Connection::open(&path).unwrap();
        db.execute_batch("CREATE TABLE user_fact(value BLOB);INSERT INTO user_fact VALUES(x'00FF0100');CREATE TABLE replica_old_outbox(payload BLOB);INSERT INTO replica_old_outbox VALUES(x'CAFEBABE')").unwrap();
        drop(db);
        let before = fs::read(&path).unwrap();
        assert!(assert_legacy_sync(&root, "old.db")
            .unwrap_err()
            .contains("REPLICA_BRANCH_RECOVERY_REQUIRED"));
        assert_eq!(fs::read(&path).unwrap(), before);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn inactive_install_sentinel_is_ordinary_but_unconfirmed_material_blocks_whole_database_sync() {
        let root = std::env::temp_dir().join(format!("tau-legacy-guard-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        assert_legacy_sync(&root, "missing.db").unwrap();
        assert!(!root.join("missing.db").exists());
        let db = Connection::open(root.join("data.db")).unwrap();
        db.execute_batch("CREATE TABLE replica_install_context(id TEXT PRIMARY KEY,active INTEGER);INSERT INTO replica_install_context VALUES('main',0);CREATE TABLE replica_inbox(payload BLOB)").unwrap();
        assert!(!has_replica_material(&db).unwrap());
        assert_legacy_sync(&root, "data.db").unwrap();
        db.execute("INSERT INTO replica_inbox VALUES(x'00FF')", [])
            .unwrap();
        assert!(assert_legacy_sync(&root, "data.db").is_err());
        assert_eq!(
            db.query_row("SELECT hex(payload) FROM replica_inbox", [], |row| row
                .get::<_, String>(
                0
            ))
            .unwrap(),
            "00FF"
        );
        db.execute_batch(
            "DELETE FROM replica_inbox;UPDATE replica_install_context SET active=NULL",
        )
        .unwrap();
        assert!(assert_legacy_sync(&root, "data.db").is_err());
        assert!(has_replica_material(&db).unwrap());
        drop(db);
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn assistant_origin_claim_is_atomic_and_does_not_claim_unconfirmed_legacy_material() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(include_str!(
            "../../../../../packages/db-schema/schema/main.sql"
        ))
        .unwrap();
        db.execute_batch("INSERT INTO schema_meta VALUES('local_generation','original-generation',1);INSERT INTO schema_meta VALUES('main_schema_version','40',1);INSERT INTO task_assistant_operation(id,batch_id,request_id,tool_name,request_hash,status,phase,create_time,update_time,undo_until)VALUES('legacy','b','legacy-request','create_todo','hash','pending','prepared',1,1,2);CREATE TEMP TRIGGER reject_assistant_claim BEFORE UPDATE ON task_assistant_operation BEGIN SELECT RAISE(ABORT,'assistant-claim-failure');END;").unwrap();
        assert!(prepare_registration(&db, "original-generation")
            .err()
            .unwrap()
            .contains("assistant-claim-failure"));
        assert_eq!(
            db.query_row(
                "SELECT execution_origin FROM task_assistant_operation",
                [],
                |row| row.get::<_, String>(0)
            )
            .unwrap(),
            ""
        );
        assert!(!db.query_row("SELECT EXISTS(SELECT 1 FROM schema_meta WHERE key='replica_registration_generation')",[],|row|row.get::<_,bool>(0)).unwrap());
        db.execute_batch("DROP TRIGGER reject_assistant_claim")
            .unwrap();
        prepare_registration(&db, "original-generation").unwrap();
        assert_eq!(
            db.query_row(
                "SELECT execution_origin FROM task_assistant_operation",
                [],
                |row| row.get::<_, String>(0)
            )
            .unwrap(),
            "legacy:original-generation"
        );
        db.execute_batch("INSERT INTO replica_inbox VALUES('unconfirmed',x'00FF80',NULL,'received',NULL);INSERT INTO task_assistant_operation(id,batch_id,request_id,tool_name,request_hash,status,phase,create_time,update_time,undo_until)VALUES('unknown-legacy','b','unknown-request','create_todo','hash','pending','prepared',1,1,2)").unwrap();
        prepare_registration(&db, "original-generation").unwrap();
        assert_eq!(
            db.query_row(
                "SELECT execution_origin FROM task_assistant_operation WHERE id='unknown-legacy'",
                [],
                |row| row.get::<_, String>(0)
            )
            .unwrap(),
            ""
        );
        assert_eq!(
            db.query_row(
                "SELECT payload FROM replica_inbox WHERE encoding_id='unconfirmed'",
                [],
                |row| row.get::<_, Vec<u8>>(0)
            )
            .unwrap(),
            vec![0, 255, 128]
        );
    }
}
