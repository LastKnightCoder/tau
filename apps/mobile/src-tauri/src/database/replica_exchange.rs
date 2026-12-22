use super::{
    capture::verify_configuration,
    capture_exchange::{CaptureScope, METADATA},
    replica_commit, replica_native,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::{ffi, params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::ffi::CStr;
use std::os::raw::{c_char, c_int, c_void};
use tauri::{AppHandle, Emitter, WebviewWindow};

const MAX_BYTES: usize = 64 * 1024 * 1024;
const MAX_IMAGE: i64 = 256 * 1024 * 1024;
const MAX_QUERY: usize = 16 * 1024 * 1024;

struct QueryScope<'a> {
    db: &'a Connection,
    budget: Box<usize>,
}

unsafe extern "C" fn query_authorizer(
    _: *mut c_void,
    action: c_int,
    first: *const c_char,
    second: *const c_char,
    _: *const c_char,
    _: *const c_char,
) -> c_int {
    let name = |value: *const c_char| {
        if value.is_null() {
            ""
        } else {
            CStr::from_ptr(value).to_str().unwrap_or("")
        }
    };
    let allowed = match action {
        ffi::SQLITE_SELECT | ffi::SQLITE_READ | ffi::SQLITE_RECURSIVE => true,
        ffi::SQLITE_PRAGMA => {
            name(first).eq_ignore_ascii_case("schema_version") && second.is_null()
        }
        ffi::SQLITE_FUNCTION => matches!(
            name(second).to_ascii_lowercase().as_str(),
            "count"
                | "min"
                | "max"
                | "sum"
                | "row_number"
                | "coalesce"
                | "length"
                | "hex"
                | "lower"
                | "substr"
                | "typeof"
                | "char"
                | "like"
                | "glob"
                | "instr"
                | "replace"
                | "json_extract"
                | "json_type"
                | "json_array"
                | "json_object"
        ),
        _ => false,
    };
    if allowed {
        ffi::SQLITE_OK
    } else {
        ffi::SQLITE_DENY
    }
}

unsafe extern "C" fn query_progress(data: *mut c_void) -> c_int {
    let remaining = &mut *data.cast::<usize>();
    *remaining = remaining.saturating_sub(1);
    c_int::from(*remaining == 0)
}

impl<'a> QueryScope<'a> {
    fn enter(db: &'a Connection) -> Result<Self, String> {
        let mut scope = Self {
            db,
            budget: Box::new(10_000),
        };
        // 调用方独占此连接，回调只覆盖本次查询。
        unsafe {
            if ffi::sqlite3_set_authorizer(
                db.handle(),
                Some(query_authorizer),
                std::ptr::null_mut(),
            ) != ffi::SQLITE_OK
            {
                return Err("REPLICA_QUERY_INVALID: 无法建立只读作用域".into());
            }
            ffi::sqlite3_progress_handler(
                db.handle(),
                1000,
                Some(query_progress),
                (&mut *scope.budget as *mut usize).cast(),
            );
        }
        Ok(scope)
    }
}

impl Drop for QueryScope<'_> {
    fn drop(&mut self) {
        unsafe {
            ffi::sqlite3_progress_handler(self.db.handle(), 0, None, std::ptr::null_mut());
            if ffi::sqlite3_set_authorizer(self.db.handle(), None, std::ptr::null_mut())
                != ffi::SQLITE_OK
            {
                eprintln!("清理复制查询只读作用域失败");
            }
        }
    }
}

#[derive(Deserialize)]
#[serde(tag = "command", rename_all = "camelCase", deny_unknown_fields)]
pub enum ReplicaCommand {
    Stamp {
        previous: Option<String>,
    },
    Snapshot,
    Query {
        sql: String,
    },
    Commit {
        expected: String,
        bytes: String,
        sequences: BTreeMap<String, String>,
        receipt: Option<super::replica_snapshot::receipt::CommitReceipt>,
    },
}
#[derive(Deserialize)]
pub struct ReplicaRequest {
    pub scope: CaptureScope,
    pub request: ReplicaCommand,
}
#[derive(Debug, Serialize)]
pub struct ReplicaReply {
    pub value: Value,
    pub tables: Vec<String>,
    #[serde(skip)]
    index: super::reconcile::IndexScope,
}

pub(crate) fn validate_identity(db: &Connection, scope: &CaptureScope) -> Result<(), String> {
    verify_configuration(db, &scope.configuration)?;
    let c = &scope.configuration;
    let correct:bool=db.query_row("SELECT EXISTS(SELECT 1 FROM replica_state WHERE id='main' AND source_id=?1 AND epoch=?2 AND actor_id=?3 AND profile_hash=?4)",params![c.source_id,c.epoch,c.actor,c.profile_hash],|row|row.get(0)).map_err(|e|e.to_string())?;
    if !correct {
        return Err("REPLICA_IDENTITY_CHANGED: 复制身份已变化，原输入保留".into());
    }
    Ok(())
}

pub(crate) fn validate_state(db: &Connection, scope: &CaptureScope) -> Result<(), String> {
    if super::replica_upgrade::pending::read(db)?.is_some() {
        return Err("REPLICA_UPGRADE_PENDING: 同步升级完成后再接收".into());
    }
    validate_identity(db, scope)?;
    let pending: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM replica_capture_batches)",
            [],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    if pending {
        return Err("REPLICA_CAPTURE_PENDING: 先转换已提交的本机输入".into());
    }
    Ok(())
}

// 只有准确对应隔离队列的收发端口可提交元数据。升级、回收、换机等仍要求真正的空队列。
pub(super) fn validate_transport(
    db: &Connection,
    scope: &CaptureScope,
    metadata_only: bool,
) -> Result<(), String> {
    if !metadata_only {
        return validate_state(db, scope);
    }
    match validate_state(db, scope) {
        Err(error) if error.starts_with("REPLICA_CAPTURE_PENDING:") => {
            let Some(saved) = super::capture_isolation::read(db)? else {
                return Err(error);
            };
            saved.check(db, scope)?;
            if !saved.ready(db)? {
                return Err(error);
            }
            Ok(())
        }
        other => other,
    }
}

pub(super) fn commit_stream(
    db: &Connection,
    scope: &CaptureScope,
    expected: &str,
    changes: &mut replica_native::ChangesetSource<'_>,
    sequences: &BTreeMap<String, String>,
    index: &mut super::reconcile::IndexScope,
    tables: &mut Vec<String>,
) -> Result<Option<String>, String> {
    let allowed = &scope.configuration.tables;
    let mut fields = super::replica_field_objects::Install::default();
    let mut prepared = replica_commit::Changes::Stream(changes).prepare(|row| {
        if !allowed.iter().any(|n| n == row.table()) && !METADATA.contains(&row.table()) {
            return Err("REPLICA_INSTALL_INVALID: 安装超出已核验物理范围".into());
        }
        if !METADATA.contains(&row.table()) && !tables.iter().any(|name| name == row.table()) {
            tables.push(row.table().to_owned());
        }
        index.observe(row.table(), row.integer_key(0));
        fields.inspect(row)
    })?;
    let proof = fields.preflight(db, &mut prepared)?;
    let counters = replica_commit::allocator_counters(sequences, allowed)?;
    let metadata_only = tables.is_empty();
    let mut observed = allowed.clone();
    observed.extend(METADATA.iter().map(|n| n.to_string()));
    prepared.commit(
        db,
        expected,
        &counters,
        &observed,
        || {
            validate_transport(db, scope, metadata_only)?;
            fields.prepare(db, &scope.configuration)
        },
        || {
            proof.verify(db)?;
            validate_transport(db, scope, metadata_only)
        },
    )
}
fn query(db: &Connection, sql: &str) -> Result<Value, String> {
    if sql.is_empty() || sql.len() > 64 * 1024 || sql.contains('\0') {
        return Err("REPLICA_QUERY_INVALID: 查询超过预算".into());
    }
    let _scope = QueryScope::enter(db)?;
    let mut statement = db
        .prepare(sql)
        .map_err(|e| format!("REPLICA_QUERY_INVALID: 复制读取不能修改数据库或执行受限操作: {e}"))?;
    if !statement.readonly() {
        return Err("REPLICA_QUERY_INVALID: 复制读取不能修改数据库".into());
    }
    let columns = statement
        .column_names()
        .map(|name| name.to_string())
        .collect::<Vec<_>>();
    if columns.len() > 256 {
        return Err("REPLICA_QUERY_CAPACITY: 查询列超过预算".into());
    }
    let mut rows = statement.query([]).map_err(|e| e.to_string())?;
    let mut result = Vec::new();
    let mut total = 0;
    while let Some(row) = rows.next().map_err(|error| {
        if error.sqlite_error_code() == Some(rusqlite::ErrorCode::OperationInterrupted) {
            "REPLICA_QUERY_CAPACITY: 查询指令超过预算，原件保留".to_string()
        } else {
            error.to_string()
        }
    })? {
        if result.len() >= 1000 {
            return Err("REPLICA_QUERY_CAPACITY: 查询行超过预算，继续分页".into());
        }
        let mut value = Map::new();
        for (index, column) in columns.iter().enumerate() {
            let raw = row.get_ref(index).map_err(|e| e.to_string())?;
            let size = match raw {
                rusqlite::types::ValueRef::Blob(bytes) => bytes.len().saturating_mul(2),
                rusqlite::types::ValueRef::Text(bytes) => bytes.len(),
                _ => 32,
            };
            total += size + column.len() + 32;
            if total > MAX_QUERY {
                return Err("REPLICA_QUERY_CAPACITY: 查询载荷超过预算，原件保留".into());
            }
            value.insert(column.clone(), replica_commit::scalar(raw)?);
        }
        result.push(value);
    }
    Ok(json!({"rows":result}))
}

#[cfg(test)]
pub(crate) fn execute(db: &Connection, input: &ReplicaRequest) -> Result<ReplicaReply, String> {
    execute_with_receipt(db, input, None)
}

pub(crate) fn execute_with_receipt(
    db: &Connection,
    input: &ReplicaRequest,
    install: Option<&super::replica_snapshot::receipt::Install<'_>>,
) -> Result<ReplicaReply, String> {
    if let ReplicaCommand::Commit {
        expected,
        bytes,
        sequences,
        ..
    } = &input.request
    {
        if bytes.len() > MAX_BYTES.div_ceil(3) * 4 || sequences.len() > 256 {
            return Err("REPLICA_INSTALL_CAPACITY: 安装超过预算".into());
        }
        let bytes = STANDARD.decode(bytes).map_err(|e| e.to_string())?;
        if bytes.len() > MAX_BYTES {
            return Err("REPLICA_INSTALL_CAPACITY: 安装超过预算".into());
        }
        let allowed = &input.scope.configuration.tables;
        let mut tables = Vec::new();
        let mut index = super::reconcile::IndexScope::default();
        let mut fields = super::replica_field_objects::Install::default();
        let mut prepared = replica_commit::Changes::Flat(&bytes).prepare(|row| {
            fields.inspect(row)?;
            index.observe(row.table(), row.integer_key(0));
            if !allowed.iter().any(|name| name == row.table()) && !METADATA.contains(&row.table()) {
                return Err("REPLICA_INSTALL_INVALID: 安装超出已核验物理范围".into());
            }
            if !METADATA.contains(&row.table()) && !tables.iter().any(|name| name == row.table()) {
                tables.push(row.table().to_owned());
            }
            Ok(())
        })?;
        let proof = fields.preflight(db, &mut prepared)?;
        let counters = replica_commit::allocator_counters(sequences, allowed)?;
        validate_transport(db, &input.scope, tables.is_empty() && install.is_none())?;
        let mut observed = allowed.clone();
        observed.extend(METADATA.iter().map(|name| name.to_string()));
        let committed = replica_commit::commit_transaction(db, expected, install, || {
            validate_transport(db, &input.scope, tables.is_empty() && install.is_none())?;
            fields.prepare(db, &input.scope.configuration)?;
            let timing = prepared.apply_in_transaction(db, &counters, &observed)?;
            proof.verify(db)?;
            validate_transport(db, &input.scope, tables.is_empty() && install.is_none())?;
            Ok(timing)
        })?;
        if committed.is_none() {
            tables.clear();
        }
        if let Some(token) = committed.as_deref() {
            super::replica_diagnostics::record(
                &input.scope.configuration,
                "commit",
                "installed",
                bytes.len(),
                Some(token),
                None,
                &tables,
            );
        }
        return Ok(ReplicaReply {
            value: json!({"applied":committed.is_some(),"token":committed}),
            tables,
            index,
        });
    }
    let tx = db.unchecked_transaction().map_err(|e| e.to_string())?;
    validate_transport(&tx, &input.scope, true)?;
    let value = match &input.request {
        ReplicaCommand::Stamp { previous } => {
            let token = replica_commit::token(&tx)?;
            let rolled_back = previous.as_ref().filter(|before| {
                super::capture::continuation_batches(before, &token)
                    .is_some_and(|batches| batches.is_empty())
            });
            json!({"token":token, "rolledBackFrom":rolled_back})
        }
        ReplicaCommand::Snapshot => {
            let pages: i64 = tx
                .pragma_query_value(None, "page_count", |row| row.get(0))
                .map_err(|e| e.to_string())?;
            let size: i64 = tx
                .pragma_query_value(None, "page_size", |row| row.get(0))
                .map_err(|e| e.to_string())?;
            if pages.saturating_mul(size) > MAX_IMAGE {
                return Err("REPLICA_INSTALL_CAPACITY: 规划映像超过预算".into());
            }
            let (token, image) = replica_commit::snapshot(&tx)?;
            json!({"token":token,"image":STANDARD.encode(image)})
        }
        ReplicaCommand::Query { sql } => query(&tx, sql)?,
        ReplicaCommand::Commit { .. } => unreachable!(),
    };
    Ok(ReplicaReply {
        value,
        tables: vec![],
        index: Default::default(),
    })
}

#[tauri::command]
pub async fn replica_endpoint(
    app: AppHandle,
    window: WebviewWindow,
    payload: ReplicaRequest,
) -> Result<Value, String> {
    crate::plugin_transport::window_allowed(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let db = super::open_active_database(&app)?;
        if db.database_name() != payload.scope.database {
            return Err("DATABASE_REPLACED: 接收资料库已切换".into());
        }
        let install = match &payload.request {
            ReplicaCommand::Commit { receipt: Some(proof), .. } => {
                super::replica_snapshot::receipt::directory(&app).ok().and_then(|directory| {
                    super::replica_snapshot::receipt::Install::new(
                        proof, &payload.scope, window.label(), &directory, false,
                    )
                })
            }
            _ => None,
        };
        let mut reply = execute_with_receipt(&db, &payload, install.as_ref())?;
        let staged = install
            .zip(reply.value["token"].as_str())
            .and_then(|(proof, token)| proof.finish(&db, token));
        drop(db);
        if let Some(saved) = staged {
            reply.value["receipt"] = saved;
        } else if let ReplicaCommand::Commit { receipt: Some(receipt), .. } = payload.request {
            if let Some(token) = reply.value["token"].as_str() {
                let started = std::time::Instant::now();
                let saved = super::replica_snapshot::receipt::directory(&app).and_then(|directory| {
                    receipt.persist(payload.scope.clone(), token, window.label(), &directory, || {
                        let current = super::schema::open_active_replica_database(&app)?;
                        if current.database_name() != payload.scope.database {
                            return Err("REPLICA_PAGES_STALE".into());
                        }
                        Ok(current)
                    })
                });
                if let Ok(mut stats) = saved {
                    stats["durationMs"] = json!(started.elapsed().as_millis());
                    reply.value["receipt"] = stats;
                }
            }
        }
        if !reply.tables.is_empty() {
            if app.emit(
                "database:replica-committed",
                json!({"database":payload.scope.database,"generation":payload.scope.configuration.generation,"tables":reply.tables,"diagnosticContext":super::replica_diagnostics::context(&payload.scope.configuration,reply.value["token"].as_str())}),
            ).is_err() {
                super::replica_diagnostics::record(&payload.scope.configuration,"apply","invalidate",0,None,Some("REPLICA_NOTICE_PENDING"),&reply.tables);
            }
            super::reconcile::enqueue(&app, &payload.scope.database, reply.index);
        }
        Ok(reply.value)
    })
    .await
    .map_err(|_| "REPLICA_INSTALL_FAILED: 接收安装任务中断，原输入保留".to_string())?
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DiagnosticRequest {
    pub database: String,
    pub generation: String,
    pub sql: String,
}

pub(crate) fn diagnostic_query(
    db: &Connection,
    generation: &str,
    sql: &str,
) -> Result<Value, String> {
    let current: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM schema_meta WHERE key='local_generation' AND value=?1)",
            [generation],
            |row| row.get(0),
        )
        .map_err(|_| "DATABASE_REPLACED: 诊断来源未就绪".to_string())?;
    if generation.is_empty() || !current {
        return Err("DATABASE_REPLACED: 诊断来源已变化".into());
    }
    let mut value = query(db, sql)?;
    value["recent"] = json!(super::replica_diagnostics::recent(db));
    Ok(value)
}

fn diagnostic_file(path: &std::path::Path, generation: &str, sql: &str) -> Result<Value, String> {
    let db = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|_| "DATABASE_REPLACED: 诊断资料库不可读".to_string())?;
    let snapshot = db.unchecked_transaction().map_err(|e| e.to_string())?;
    diagnostic_query(&snapshot, generation, sql)
}

#[tauri::command]
pub async fn replica_diagnostic_query(
    app: AppHandle,
    window: WebviewWindow,
    payload: DiagnosticRequest,
) -> Result<Value, String> {
    crate::plugin_transport::window_allowed(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let current = || {
            let setting = crate::setting::load_or_init_setting(&app)?;
            let name = crate::setting::get_active_database_name(&setting);
            if name.is_empty() || name != payload.database {
                return Err("DATABASE_REPLACED: 诊断资料库已切换".to_string());
            }
            crate::setting::resolve_database_path(&app, &name)
        };
        let path = current()?;
        let result = diagnostic_file(&path, &payload.generation, &payload.sql)?;
        if current()? != path {
            return Err("DATABASE_REPLACED: 诊断资料库已切换".into());
        }
        Ok(result)
    })
    .await
    .map_err(|_| "REPLICA_DIAGNOSTICS_FAILED: 只读诊断中断".to_string())?
}

#[cfg(test)]
#[path = "replica_exchange_tests.rs"]
mod tests;
