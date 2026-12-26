use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::Path;
use tauri::AppHandle;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryPreparationPayload {
    pub expected_database_name: String,
    pub expected_generation: String,
    pub content_id: i64,
    pub expected_created_at: i64,
    pub expected_source_id: String,
    pub expected_document_id: String,
    pub expected_revision: String,
    pub expected_state_hash: String,
    pub cache_prefix: Option<HistoryCachePrefix>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryCachePrefix {
    pub cache_id: String,
    pub cache_revision: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryPreparationResult {
    pub phase: &'static str,
    pub prepared: bool,
}

pub(crate) struct HistoryTrace {
    pub step: &'static str,
    pub sqlite: Option<i32>,
}

impl HistoryTrace {
    pub fn new() -> Self {
        Self {
            step: "history-input",
            sqlite: None,
        }
    }

    pub fn sql(&mut self, error: rusqlite::Error) -> String {
        self.sqlite = error.sqlite_error().map(|code| code.extended_code);
        error.to_string()
    }
}

fn diagnostic_code(message: &str) -> &'static str {
    match message.split(':').next().unwrap_or_default() {
        "CONTENT_HISTORY_CAPACITY" => "CONTENT_HISTORY_CAPACITY",
        "CONTENT_HISTORY_INVALID" => "CONTENT_HISTORY_INVALID",
        "CONTENT_HISTORY_MIGRATION_REQUIRED" => "CONTENT_HISTORY_MIGRATION_REQUIRED",
        "CONTENT_SOURCE_CONFLICT" => "CONTENT_SOURCE_CONFLICT",
        "CONTENT_STATE_CONFLICT" => "CONTENT_STATE_CONFLICT",
        "COLLAB_CACHE_CORRUPT" => "COLLAB_CACHE_CORRUPT",
        "HISTORY_PAYLOAD_INVALID" => "HISTORY_PAYLOAD_INVALID",
        "HISTORY_DEPENDENCY_MISSING" => "HISTORY_DEPENDENCY_MISSING",
        "REPLICA_CAPTURE_CONFLICT" => "REPLICA_CAPTURE_CONFLICT",
        "REPLICA_CAPTURE_MIGRATION_REQUIRED" => "REPLICA_CAPTURE_MIGRATION_REQUIRED",
        "DATABASE_REPLACED" => "DATABASE_REPLACED",
        _ => "REPLICA_FAILURE",
    }
}

pub(crate) fn attached_guard(
    db: &Connection,
    payload: &HistoryPreparationPayload,
    trace: &mut HistoryTrace,
) -> Result<bool, String> {
    trace.step = "history-generation";
    let generation: String = db
        .query_row(
            "SELECT value FROM schema_meta WHERE key='local_generation'",
            [],
            |row| row.get(0),
        )
        .map_err(|e| trace.sql(e))?;
    if generation != payload.expected_generation {
        return Err("DATABASE_REPLACED: 历史准备上下文已失效".into());
    }
    trace.step = "history-head";
    let state: Option<Vec<u8>> = db.query_row("SELECT s.state FROM content_documents d JOIN contents c ON c.id=d.content_id JOIN content_document_states s USING(content_id) CROSS JOIN library_identity l WHERE d.content_id=?1 AND c.create_time=?2 AND d.document_id=?3 AND d.revision=?4 AND s.projection_revision=d.revision AND s.state_hash=?5 AND l.id=1 AND l.source_id=?6 AND NOT EXISTS(SELECT 1 FROM content_document_intents i WHERE i.content_id=d.content_id) AND NOT EXISTS(SELECT 1 FROM collaboration_bindings b WHERE b.content_id=d.content_id)",params![payload.content_id,payload.expected_created_at,payload.expected_document_id,payload.expected_revision,payload.expected_state_hash,payload.expected_source_id],|row|row.get(0)).optional().map_err(|e| trace.sql(e))?;
    let Some(state) = state else { return Ok(false) };
    trace.step = "history-state-hash";
    let state = crate::database::local_compaction::document(state)?;
    if format!("{:x}", Sha256::digest(&state)) != payload.expected_state_hash {
        return Err("CONTENT_STATE_CONFLICT: 历史准备正文摘要不一致，原材料保留".into());
    }
    // 同源副本共用缓存文件，仅排除键和来源都能证明属于另一库的会话。
    let current = format!(
        "local:{}:{}:{}",
        payload.expected_source_id, payload.expected_document_id, payload.expected_generation
    );
    trace.step = "history-sessions";
    let sessions: Vec<(String,String,String,Vec<u8>)> = db.prepare("SELECT id,metadata,state_hash,state FROM history_cache.sessions WHERE json_extract(metadata,'$.mode')='local' AND json_extract(metadata,'$.source.librarySourceId')=?1 AND json_extract(metadata,'$.source.contentDocumentId')=?2
        AND (?5 NOT GLOB 'rejoin-*' OR id=?3)
        AND NOT coalesce((
          id<>?3 AND json_extract(metadata,'$.id')=id
          AND json_type(metadata,'$.source.databaseName')='text'
          AND json_extract(metadata,'$.source.databaseName') NOT IN ('',?4)
          AND coalesce(json_extract(metadata,'$.source.generation'),'')<>?5
          AND id='local:'||?1||':'||?2||coalesce(':'||nullif(json_extract(metadata,'$.source.generation'),''),'')
        ),0) LIMIT 17").and_then(|mut query|query.query_map(params![payload.expected_source_id,payload.expected_document_id,current,payload.expected_database_name,payload.expected_generation],|row|Ok((row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?)))?.collect::<rusqlite::Result<Vec<_>>>()).map_err(|e| trace.sql(e))?;
    if sessions.len() > 16 {
        return Err("CONTENT_HISTORY_CAPACITY: 同正文缓存分支超过准备预算，原文件保留".into());
    }
    for (id, raw, hash, bytes) in sessions {
        trace.step = "history-cache-metadata";
        let metadata: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
        let source = &metadata["source"];
        let mismatch = if source["databaseName"] != payload.expected_database_name {
            Some("history-cache-library")
        } else if source["contentId"].as_i64() != Some(payload.content_id) {
            Some("history-cache-address")
        } else if source["contentCreatedAt"].as_i64() != Some(payload.expected_created_at) {
            Some("history-cache-created")
        } else {
            None
        };
        if let Some(step) = mismatch {
            trace.step = step;
            return Err("CONTENT_SOURCE_CONFLICT: 历史缓存属于其他正文来源".into());
        }
        trace.step = "history-cache-generation";
        if metadata["source"]
            .get("generation")
            .is_some_and(|value| value != &payload.expected_generation)
        {
            return Ok(false);
        }
        trace.step = "history-cache-hash";
        if format!("{:x}", Sha256::digest(&bytes)) != hash {
            return Err("COLLAB_CACHE_CORRUPT: 历史准备缓存摘要错误，原文件保留".into());
        }
        trace.step = "history-update-hash";
        let (updates,invalid,last):(i64,i64,i64)=db.query_row("SELECT count(*),coalesce(sum(CASE WHEN hash IS NULL THEN 1 ELSE 0 END),0),coalesce(max(id),0) FROM history_cache.updates WHERE document_id=?1",[&id],|row|Ok((row.get(0)?,row.get(1)?,row.get(2)?))).map_err(|e| trace.sql(e))?;
        if invalid != 0 {
            return Err("COLLAB_CACHE_CORRUPT: 历史准备增量缺少摘要".into());
        }
        trace.step = "history-drafts";
        let drafts:bool=db.query_row("SELECT EXISTS(SELECT 1 FROM history_cache.input_drafts WHERE document_id=?1 AND applied=0 UNION ALL SELECT 1 FROM history_cache.document_drafts WHERE document_id=?1 AND applied=0)",[&id],|row|row.get(0)).map_err(|e| trace.sql(e))?;
        if drafts {
            return Ok(false);
        }
        trace.step = "history-prefix";
        let revision = format!("{}:{:x}:{}", hash, Sha256::digest(raw.as_bytes()), last);
        let receipt:bool=db.query_row("SELECT EXISTS(SELECT 1 FROM content_document_cache_receipts WHERE content_id=?1 AND cache_id=?2 AND cache_revision=?3 AND state_hash=?4)",params![payload.content_id,id,revision,payload.expected_state_hash],|row|row.get(0)).map_err(|e| trace.sql(e))?;
        let confirmed_key = format!("history-cache-prefix:{}", id);
        let confirmed: Option<String> = db
            .query_row(
                "SELECT value FROM history_cache.settings WHERE key=?1",
                [&confirmed_key],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| trace.sql(e))?;
        if !receipt
            && !payload
                .cache_prefix
                .as_ref()
                .is_some_and(|prefix| prefix.cache_id == id && prefix.cache_revision == revision)
            && confirmed.as_deref()
                != Some(
                    json!([revision, payload.expected_state_hash])
                        .to_string()
                        .as_str(),
                )
            && !(updates == 0 && bytes == state)
        {
            return Ok(false);
        }
        trace.step = "history-updates";
        let mut query = db
            .prepare(
                "SELECT state,hash FROM history_cache.updates WHERE document_id=?1 ORDER BY id",
            )
            .map_err(|e| trace.sql(e))?;
        let mut rows = query.query([&id]).map_err(|e| trace.sql(e))?;
        let mut total = bytes.len();
        while let Some(row) = rows.next().map_err(|e| trace.sql(e))? {
            let delta: Vec<u8> = row.get(0).map_err(|e| trace.sql(e))?;
            let hash: String = row.get(1).map_err(|e| trace.sql(e))?;
            total += delta.len();
            if total > 64 * 1024 * 1024 {
                return Err("CONTENT_HISTORY_CAPACITY: 缓存前缀超过历史准备预算".into());
            }
            if format!("{:x}", Sha256::digest(&delta)) != hash {
                return Err("COLLAB_CACHE_CORRUPT: 历史准备增量摘要错误".into());
            }
        }
        trace.step = "history-confirm";
        db.execute("INSERT INTO history_cache.settings(key,value)VALUES(?1,?2) ON CONFLICT(key)DO UPDATE SET value=excluded.value WHERE value<>excluded.value",params![confirmed_key,json!([revision,payload.expected_state_hash]).to_string()]).map_err(|e| trace.sql(e))?;
    }
    Ok(true)
}

pub(crate) fn prepare(
    db: &mut Connection,
    cache_path: &Path,
    payload: &HistoryPreparationPayload,
) -> Result<HistoryPreparationResult, String> {
    let started = std::time::Instant::now();
    let mut trace = HistoryTrace::new();
    let result = prepare_inner(db, cache_path, payload, &mut trace);
    let (outcome, code) = match &result {
        Ok(value) if value.prepared => ("applied", None),
        Ok(value) if value.phase == "migration-required" => {
            ("waiting", Some("CONTENT_HISTORY_MIGRATION_REQUIRED"))
        }
        Ok(_) => ("waiting", None),
        Err(error) => ("error", Some(diagnostic_code(error))),
    };
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        crate::database::record_history(
            db,
            payload,
            trace.step,
            outcome,
            code,
            trace.sqlite,
            started.elapsed(),
        );
    }));
    result
}

fn prepare_inner(
    db: &mut Connection,
    cache_path: &Path,
    payload: &HistoryPreparationPayload,
    trace: &mut HistoryTrace,
) -> Result<HistoryPreparationResult, String> {
    if !db.is_autocommit() {
        return Err("历史准备不能持有业务事务".into());
    }
    if payload.content_id <= 0
        || payload.content_id > 9_007_199_254_740_991
        || payload.expected_state_hash.len() != 64
        || !payload
            .expected_state_hash
            .bytes()
            .all(|value| value.is_ascii_digit() || (b'a'..=b'f').contains(&value))
        || [
            &payload.expected_database_name,
            &payload.expected_generation,
            &payload.expected_source_id,
            &payload.expected_document_id,
            &payload.expected_revision,
        ]
        .iter()
        .any(|value| value.is_empty() || value.len() > 256)
        || payload
            .cache_prefix
            .as_ref()
            .is_some_and(|prefix| prefix.cache_id.len() > 256 || prefix.cache_revision.len() > 256)
    {
        return Err("CONTENT_HISTORY_INVALID: 历史准备来源或预算无效".into());
    }
    trace.step = "history-generation";
    let generation: String = db
        .query_row(
            "SELECT value FROM schema_meta WHERE key='local_generation'",
            [],
            |row| row.get(0),
        )
        .map_err(|e| trace.sql(e))?;
    if generation != payload.expected_generation {
        return Err("DATABASE_REPLACED: 历史准备上下文已失效".into());
    }
    trace.step = "history-capture";
    if !crate::database::capture::replica_writes_allowed(
        db,
        crate::history_archive::CAPTURE_TABLES,
    )? {
        return Ok(HistoryPreparationResult {
            phase: "migration-required",
            prepared: false,
        });
    }
    let prepared = crate::history_archive::capture_prepared(db, cache_path, payload, trace)?;
    Ok(HistoryPreparationResult {
        phase: if prepared { "prepared" } else { "pending" },
        prepared,
    })
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryPreparationPage {
    pub phase: &'static str,
    pub after: i64,
    pub has_more: bool,
    pub prepared: usize,
    pub pending: usize,
    pub issues: Vec<i64>,
}

// 队首不动时只暂让一段时间，离线、暂停或任务取消不能永久阻塞历史准备。
fn yield_to_capture(db: &Connection, database: &str, generation: &str) -> Result<bool, String> {
    use std::sync::Mutex;
    use std::time::{Duration, Instant};
    static HEAD: Mutex<Option<(String, String, String, Instant)>> = Mutex::new(None);
    let head: Option<String> = db
        .query_row(
            "SELECT transaction_id FROM replica_capture_batches ORDER BY id LIMIT 1",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let planning = crate::database::replica_snapshot::pages::planning(database, generation);
    let Some(head) = head else {
        return Ok(planning);
    };
    let mut current = HEAD.lock().map_err(|_| "REPLICA_CAPTURE_BUSY")?;
    if let Some((name, owner, previous, started)) = current.as_ref() {
        if name == database && owner == generation && previous == &head {
            return Ok(planning || started.elapsed() < Duration::from_secs(30));
        }
    }
    *current = Some((database.into(), generation.into(), head, Instant::now()));
    crate::logger::info("[history-preparation] step=yield reason=capture-pending");
    Ok(true)
}

pub(crate) fn prepare_page(
    db: &mut Connection,
    cache_path: &Path,
    database: &str,
    generation: &str,
    after: i64,
    limit: usize,
) -> Result<HistoryPreparationPage, String> {
    prepare_receipts(db, cache_path, database, generation, after, limit, false)
}

fn prepare_receipts(
    db: &mut Connection,
    cache_path: &Path,
    database: &str,
    generation: &str,
    after: i64,
    limit: usize,
    candidate: bool,
) -> Result<HistoryPreparationPage, String> {
    if after < 0 || limit == 0 || limit > 64 {
        return Err("CONTENT_HISTORY_INVALID: 历史准备分页超过预算".into());
    }
    let actual: String = db
        .query_row(
            "SELECT value FROM schema_meta WHERE key='local_generation'",
            [],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    if actual != generation {
        return Err("DATABASE_REPLACED: 历史准备上下文已失效".into());
    }
    if !crate::database::capture::replica_writes_allowed(
        db,
        crate::history_archive::CAPTURE_TABLES,
    )? {
        return Ok(HistoryPreparationPage {
            phase: "migration-required",
            after,
            has_more: false,
            prepared: 0,
            pending: 0,
            issues: Vec::new(),
        });
    }
    if !candidate && yield_to_capture(db, database, generation)? {
        return Ok(HistoryPreparationPage {
            phase: "deferred",
            after,
            has_more: true,
            prepared: 0,
            pending: 0,
            issues: Vec::new(),
        });
    }
    db.execute(
        "ATTACH DATABASE ? AS history_cache",
        [cache_path.to_string_lossy().as_ref()],
    )
    .map_err(|e| e.to_string())?;
    let selected = (|| -> Result<Vec<HistoryPreparationPayload>, String> {
        let mut query=db.prepare("SELECT c.id,c.create_time,d.document_id,d.revision,s.state_hash,l.source_id FROM contents c JOIN content_documents d ON d.content_id=c.id JOIN content_document_states s USING(content_id) CROSS JOIN library_identity l LEFT JOIN content_document_history_receipts h USING(content_id)
          WHERE l.id=1 AND c.id>?1 AND s.projection_revision=d.revision
          AND NOT EXISTS(SELECT 1 FROM content_document_intents i WHERE i.content_id=c.id)
          AND NOT EXISTS(SELECT 1 FROM collaboration_bindings b WHERE b.content_id=c.id)
          AND (h.state_hash IS NOT s.state_hash
            OR EXISTS(SELECT 1 FROM content_history_versions v WHERE v.document_id=d.document_id AND json_extract(v.metadata,'$.kind')='edit' AND json_extract(v.metadata,'$.sealed') IS NOT 1)
            OR EXISTS(SELECT 1 FROM history_cache.local_content_history e WHERE e.document_id=CASE WHEN ?3 IS NULL THEN json_array(l.source_id,d.document_id) ELSE json_array(l.source_id,d.document_id,?3) END AND json_extract(e.metadata,'$.kind')!='baseline' AND NOT EXISTS(SELECT 1 FROM content_history_versions v WHERE v.document_id=d.document_id AND json_extract(v.metadata,'$.operationId')=e.operation_id))
            OR EXISTS(SELECT 1 FROM document_history_entries e WHERE e.document_id=d.document_id AND json_extract(e.metadata,'$.kind')!='baseline' AND NOT EXISTS(SELECT 1 FROM content_history_versions v WHERE v.document_id=d.document_id AND json_extract(v.metadata,'$.operationId')=e.operation_id)))
          ORDER BY c.id LIMIT ?2").map_err(|e|e.to_string())?;
        query
            .query_map(
                params![
                    after,
                    limit + 1,
                    crate::content_history::archive_scope(generation)
                ],
                |row| {
                    Ok(HistoryPreparationPayload {
                        expected_database_name: database.into(),
                        expected_generation: generation.into(),
                        content_id: row.get(0)?,
                        expected_created_at: row.get(1)?,
                        expected_document_id: row.get(2)?,
                        expected_revision: row.get(3)?,
                        expected_state_hash: row.get(4)?,
                        cache_prefix: None,
                        expected_source_id: row.get(5)?,
                    })
                },
            )
            .and_then(|rows| rows.collect::<rusqlite::Result<Vec<_>>>())
            .map_err(|e| e.to_string())
    })();
    let result = selected.and_then(|mut selected| {
        let more = selected.len() > limit;
        selected.truncate(limit);
        let prepared = batch_receipts(db, &selected)?;
        let page = HistoryPreparationPage {
            phase: "idle",
            after: selected.last().map(|row| row.content_id).unwrap_or(after),
            has_more: more,
            prepared: prepared.len(),
            pending: 0,
            issues: Vec::new(),
        };
        selected.retain(|row| !prepared.contains(&row.content_id));
        Ok((page, selected))
    });
    let detach = db
        .execute_batch("DETACH DATABASE history_cache")
        .map_err(|e| e.to_string());
    let (mut page, selected) = result?;
    detach?;
    if candidate {
        return Ok(page);
    }
    for (index, payload) in selected.into_iter().enumerate() {
        if index >= 2 || yield_to_capture(db, database, generation)? {
            page.after = payload.content_id - 1;
            page.has_more = true;
            break;
        }
        match prepare(db, cache_path, &payload) {
            Ok(result) if result.prepared => page.prepared += 1,
            Ok(_) => page.pending += 1,
            Err(error) if error.starts_with("DATABASE_REPLACED") => return Err(error),
            Err(_) => page.issues.push(payload.content_id),
        }
    }
    if page.prepared + page.pending + page.issues.len() > 0 {
        page.phase = "prepared";
    }
    Ok(page)
}

// 仅合并没有本地归档输入的回执。会话、备份、未封存历史等仍走完整归档事务。
fn batch_receipts(db: &Connection, rows: &[HistoryPreparationPayload]) -> Result<Vec<i64>, String> {
    if rows.is_empty() {
        return Ok(Vec::new());
    }
    let tx = crate::database::capture::transaction(db).map_err(|e| e.to_string())?;
    if !crate::database::capture::replica_writes_allowed(
        &tx,
        crate::history_archive::CAPTURE_TABLES,
    )? {
        return Err("CONTENT_HISTORY_MIGRATION_REQUIRED: 历史准备期间捕获范围变化".into());
    }
    let mut ready = Vec::new();
    let mut budget = 4 * 1024 * 1024;
    let mut trace = HistoryTrace::new();
    let mut sql = String::from("SELECT length(s.state) FROM content_document_states s
        WHERE s.content_id=?1 AND s.state_hash=?2
        AND NOT EXISTS(SELECT 1 FROM content_document_history_receipts WHERE content_id=?1 AND state_hash=?2)
        AND NOT EXISTS(SELECT 1 FROM document_history_entries WHERE document_id=?3)
        AND NOT EXISTS(SELECT 1 FROM history_cache.local_content_history WHERE document_id=?5)
        AND NOT EXISTS(SELECT 1 FROM history_cache.sessions WHERE json_extract(metadata,'$.source.librarySourceId')=?4 AND json_extract(metadata,'$.source.contentDocumentId')=?3)
        AND NOT EXISTS(SELECT 1 FROM content_history_versions v LEFT JOIN content_history_resources r ON r.version_id=v.id WHERE v.document_id=?3
           AND (r.version_id IS NULL OR (json_extract(v.metadata,'$.kind')='edit' AND json_extract(v.metadata,'$.sealed') IS NOT 1)))");
    for table in [
        "library_history_backup",
        "library_history_retirement_backup",
    ] {
        if tx
            .table_exists(Some("history_cache"), table)
            .map_err(|e| e.to_string())?
        {
            sql.push_str(&format!(
                " AND NOT EXISTS(SELECT 1 FROM history_cache.{table} WHERE cache_id=?5)"
            ));
        }
    }
    {
        let mut query = tx.prepare(&sql).map_err(|e| e.to_string())?;
        for row in rows {
            let size: Option<usize> = query
                .query_row(
                    params![
                        row.content_id,
                        row.expected_state_hash,
                        row.expected_document_id,
                        row.expected_source_id,
                        crate::content_history::archive_key(
                            &row.expected_source_id,
                            &row.expected_document_id,
                            &row.expected_generation,
                        )
                    ],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            let Some(size) = size else { continue };
            if size > budget {
                continue;
            }
            budget -= size;
            match attached_guard(&tx, row, &mut trace) {
                Ok(true) => ready.push(row),
                Ok(false) => (),
                Err(error) if error.starts_with("CONTENT_STATE_CONFLICT:") => (),
                Err(error) => return Err(error),
            }
        }
    }
    for row in &ready {
        crate::history_retention::retain_document(&tx, &row.expected_document_id)
            .map_err(|e| e.to_string())?;
        crate::history_archive::save_receipt(&tx, row).map_err(|e| e.to_string())?;
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(ready.into_iter().map(|row| row.content_id).collect())
}

pub(crate) fn prepare_candidate(
    db: &mut Connection,
    cache_path: &Path,
    database: &str,
    generation: &str,
) -> Result<(), String> {
    let mut after = 0;
    loop {
        let page = prepare_receipts(db, cache_path, database, generation, after, 64, true)?;
        if !page.has_more {
            return Ok(());
        }
        after = page.after;
    }
}

pub(crate) fn start(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut after = 0i64;
        let mut scope = String::new();
        let mut reported = None;
        let mut delay = 1u64;
        let mut progressed = false;
        loop {
            let handle = app.clone();
            let observed = scope.clone();
            let result = tauri::async_runtime::spawn_blocking(
                move || -> Result<(String, HistoryPreparationPage), String> {
                    let _lock = crate::collaboration::CACHE_WRITE_LOCK
                        .lock()
                        .map_err(|_| "缓存保存锁不可用")?;
                    let cache = crate::collaboration::session_store(&handle)?;
                    let path = cache.path().ok_or("历史缓存路径缺失")?.to_owned();
                    let mut db = crate::database::open_active_database(&handle)?;
                    let database = db.database_name().to_owned();
                    let generation = crate::database::history_generation(&db)?;
                    let key = json!([database, generation]).to_string();
                    let page = prepare_page(
                        &mut db,
                        Path::new(&path),
                        &database,
                        &generation,
                        if key == observed { after } else { 0 },
                        64,
                    )?;
                    Ok((key, page))
                },
            )
            .await;
            match result {
                Ok(Ok((key, page))) => {
                    if scope != key {
                        delay = 1;
                        progressed = false;
                    }
                    scope = key;
                    after = if page.has_more { page.after } else { 0 };
                    progressed |= page.prepared > 0;
                    if page.phase == "deferred" {
                        delay = 1;
                    } else if !page.has_more {
                        delay = if progressed {
                            1
                        } else if page.phase == "idle" {
                            (delay * 2).min(15)
                        } else {
                            (delay * 2).min(60)
                        };
                        progressed = false;
                    }
                    if page.phase == "migration-required" {
                        if reported != Some("CONTENT_HISTORY_MIGRATION_REQUIRED") {
                            crate::logger::warn("[history-preparation] step=scan errorCode=CONTENT_HISTORY_MIGRATION_REQUIRED");
                        }
                        reported = Some("CONTENT_HISTORY_MIGRATION_REQUIRED");
                    } else {
                        reported = None;
                    }
                }
                Ok(Err(message)) if message.starts_with("REPLICA_UPGRADE_REQUIRED:") => {
                    // 旧库升级时普通连接尚未开放，历史整理让行，不进入故障退避。
                    if reported != Some("REPLICA_UPGRADE_REQUIRED") {
                        crate::logger::info(
                            "[history-preparation] step=yield reason=upgrade-pending",
                        );
                    }
                    reported = Some("REPLICA_UPGRADE_REQUIRED");
                    delay = (delay * 2).min(8);
                }
                failure => {
                    delay = (delay * 2).min(60);
                    let code = match failure {
                        Ok(Err(message)) => diagnostic_code(&message),
                        _ => "WORKER_INTERRUPTED",
                    };
                    if reported != Some(code) {
                        crate::logger::warn(format!(
                            "[history-preparation] step=scan errorCode={code}"
                        ));
                    }
                    reported = Some(code);
                }
            }
            tokio::time::sleep(std::time::Duration::from_secs(
                if after == 0 || reported.is_some() {
                    delay
                } else {
                    1
                },
            ))
            .await;
        }
    });
}

#[tauri::command]
pub async fn prepare_content_history(
    app: AppHandle,
    payload: HistoryPreparationPayload,
) -> Result<HistoryPreparationResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _lock = crate::collaboration::CACHE_WRITE_LOCK
            .lock()
            .map_err(|_| "缓存保存锁不可用")?;
        let cache = crate::collaboration::session_store(&app)?;
        let path = cache.path().ok_or("历史缓存路径缺失")?.to_owned();
        let mut db = crate::database::open_active_database(&app)?;
        if db.database_name() != payload.expected_database_name {
            return Err("DATABASE_REPLACED: 历史资料库已切换".into());
        }
        prepare(&mut db, Path::new(&path), &payload)
    })
    .await
    .map_err(|_| "CONTENT_PREPARATION_FAILED: 历史准备任务中断".to_owned())?
}

#[cfg(test)]
#[path = "history_preparation_tests.rs"]
mod tests;
