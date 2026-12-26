use super::{
    capture::{verify_configuration, CaptureConfiguration},
    replica_commit, replica_native,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use tauri::{AppHandle, Emitter, WebviewWindow};

pub(super) const MAX_BYTES: usize = 64 * 1024 * 1024;
const MAX_IMAGE: usize = 256 * 1024 * 1024;
pub(crate) const METADATA: &[&str] = &[
    "replica_state",
    "replica_identity",
    "replica_events",
    "replica_field_objects",
    "replica_payload_chunks",
    "replica_inbox",
    "replica_outbox",
    "replica_applications",
    "replica_rows",
    "replica_row_origins",
    "replica_reference_basis",
    "replica_publications",
    "replica_publication_members",
    "replica_publication_pending",
    "replica_publication_links",
    "replica_publication_disputes",
    "replica_schema_versions",
    "replica_unknown_state",
    "replica_reference_index",
    "replica_reference_index_state",
    "replica_reference_targets",
    "replica_peer_records",
    "replica_peer_counter",
    "replica_resource_cache",
    "replica_rollup_state",
    "replica_rollup_frames",
];

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureScope {
    pub database: String,
    pub configuration: CaptureConfiguration,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CaptureRegistrationRequest {
    pub database: String,
    pub configuration: CaptureConfiguration,
    pub profile: Option<serde_json::Value>,
}
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CaptureReceipt {
    pub id: String,
    pub transaction_id: String,
    pub payload_hash: String,
}
fn batch_id(value: &str) -> Result<i64, String> {
    value
        .parse::<i64>()
        .ok()
        .filter(|id| *id > 0 && id.to_string() == value)
        .ok_or_else(|| "REPLICA_CAPTURE_INVALID: 批次游标无效".into())
}

pub(crate) fn read_batch(
    db: &Connection,
    receipt: &CaptureReceipt,
    configuration: &CaptureConfiguration,
) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    verify_batch(db, receipt, configuration, Some(&mut bytes))?;
    Ok(bytes)
}

fn verify_batch(
    db: &Connection,
    receipt: &CaptureReceipt,
    configuration: &CaptureConfiguration,
    mut output: Option<&mut Vec<u8>>,
) -> Result<(), String> {
    let id = batch_id(&receipt.id)?;
    let (transaction,raw,length,count,digest):(String,String,usize,usize,String)=db.query_row("SELECT transaction_id,configuration,byte_length,part_count,payload_hash FROM replica_capture_batches WHERE id=?1",[id],|row|Ok((row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?,row.get(4)?))).map_err(|_|"REPLICA_CAPTURE_CONFLICT: 原批次已变化")?;
    let boundary = super::replica_upgrade::pending::read(db)?;
    let actual = super::capture::layout::configuration(&raw)?;
    let matches = match &boundary {
        Some(pending) if id <= pending.through => {
            pending.check_writer(configuration)?;
            actual == pending.original
        }
        Some(pending) if pending.layout.is_some() => {
            pending.check_writer(configuration)?;
            let replay = pending.replay.as_ref().ok_or("REPLICA_UPGRADE_PENDING")?;
            replay.verify_batch(&raw, id)?;
            true
        }
        _ => actual == *configuration && !raw.contains("\"writeLayout\":"),
    };
    if transaction != receipt.transaction_id
        || digest != receipt.payload_hash
        || !matches
        || length == 0
        || length > MAX_BYTES
        || count != length.div_ceil(512 * 1024)
    {
        return Err("REPLICA_CAPTURE_CONFLICT: 原批次身份或容量不一致".into());
    }
    let mut statement = db
        .prepare(
            "SELECT part,bytes,sha256 FROM replica_capture_parts WHERE batch_id=?1 ORDER BY part",
        )
        .map_err(|e| e.to_string())?;
    let mut rows = statement.query([id]).map_err(|e| e.to_string())?;
    if let Some(output) = output.as_mut() {
        output.reserve_exact(length);
    }
    let mut verified = 0;
    let mut hash = Sha256::new();
    let mut index = 0;
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let part: i64 = row.get(0).map_err(|e| e.to_string())?;
        let bytes: Vec<u8> = row.get(1).map_err(|e| e.to_string())?;
        let sha: String = row.get(2).map_err(|e| e.to_string())?;
        if part != index
            || bytes.is_empty()
            || bytes.len() > 512 * 1024
            || verified + bytes.len() > length
            || format!("{:x}", Sha256::digest(&bytes)) != sha
        {
            return Err("REPLICA_CAPTURE_CORRUPT: 捕获分片不完整或摘要错误".into());
        }
        hash.update(&bytes);
        verified += bytes.len();
        if let Some(output) = output.as_mut() {
            output.extend_from_slice(&bytes);
        }
        index += 1;
    }
    if index as usize != count || verified != length || format!("{:x}", hash.finalize()) != digest {
        return Err("REPLICA_CAPTURE_CORRUPT: 原批次摘要不一致".into());
    }
    Ok(())
}

pub(crate) fn inverse(
    db: &Connection,
    receipt: &CaptureReceipt,
    scope: &CaptureScope,
) -> Result<Vec<u8>, String> {
    verify_configuration(db, &scope.configuration)?;
    let bytes = read_batch(db, receipt, &scope.configuration)?;
    let mut output = std::ptr::null_mut();
    let mut length = 0;
    let status = unsafe {
        rusqlite::ffi::sqlite3changeset_invert(
            bytes.len() as i32,
            bytes.as_ptr().cast_mut().cast(),
            &mut length,
            &mut output,
        )
    };
    if status != rusqlite::ffi::SQLITE_OK {
        unsafe { rusqlite::ffi::sqlite3_free(output) };
        return Err(format!(
            "REPLICA_CAPTURE_CORRUPT: 原批次无法逆向读取: {status}"
        ));
    }
    if output.is_null() || length < 0 || length as usize > MAX_BYTES {
        unsafe { rusqlite::ffi::sqlite3_free(output) };
        return Err("REPLICA_CAPTURE_CAPACITY: 逆向批次超过预算".into());
    }
    let result = unsafe {
        let bytes = std::slice::from_raw_parts(output.cast::<u8>(), length as usize).to_vec();
        rusqlite::ffi::sqlite3_free(output);
        bytes
    };
    Ok(result)
}

#[cfg(test)]
pub(crate) fn commit(
    db: &Connection,
    scope: &CaptureScope,
    expected: &str,
    bytes: &[u8],
    receipts: &[CaptureReceipt],
) -> Result<Option<String>, String> {
    commit_with_witness(db, scope, expected, bytes, receipts, None, None)
}
// 旧布局规划只能确认迁移前的队首，迁移后的受管保存与这段前缀互不重叠。
fn prefix_stamp(db: &Connection, expected: &str) -> Result<Option<String>, String> {
    let Some(boundary) = super::replica_upgrade::pending::read(db)? else {
        return Ok(None);
    };
    if boundary.layout.is_none() && !boundary.has_originals(db)? {
        return Ok(None);
    }
    super::replica_upgrade::pending::check_stamp(db, expected, true).map(Some)
}

pub(crate) fn commit_with_witness(
    db: &Connection,
    scope: &CaptureScope,
    expected: &str,
    bytes: &[u8],
    receipts: &[CaptureReceipt],
    witness: Option<&str>,
    install: Option<&super::replica_snapshot::receipt::Install<'_>>,
) -> Result<Option<String>, String> {
    if bytes.len() > MAX_BYTES || receipts.is_empty() || receipts.len() > 256 {
        return Err("REPLICA_CAPTURE_CAPACITY: 转换提交超过预算".into());
    }
    let mut fields = super::replica_field_objects::Install::default();
    let mut prepared =
        replica_commit::Changes::Flat(bytes).prepare(|row| capture_row(row, &mut fields))?;
    let proof = fields.preflight(db, &mut prepared)?;
    let prefix = if install.is_none() {
        prefix_stamp(db, expected)?
    } else {
        None
    };
    replica_commit::commit_transaction(db, prefix.as_deref().unwrap_or(expected), install, || {
        fields.prepare(db, &scope.configuration)?;
        let timing = prepared.apply_in_transaction(db, &BTreeMap::new(), &[])?;
        proof.verify(db)?;
        let originals =
            super::replica_field_capture::verify(db, scope, receipts, &fields, witness)?;
        confirm(db, scope, receipts, originals)?;
        Ok(timing)
    })
}

fn capture_row(
    row: &replica_native::RowChange,
    fields: &mut super::replica_field_objects::Install,
) -> Result<(), String> {
    if !METADATA.contains(&row.table()) {
        return Err("REPLICA_CAPTURE_INVALID: 转换提交不能覆盖业务事实或原批次".into());
    }
    fields.inspect(row)
}

pub(super) fn commit_stream(
    db: &Connection,
    scope: &CaptureScope,
    expected: &str,
    changes: &mut replica_native::ChangesetSource<'_>,
    receipts: &[CaptureReceipt],
    witness: Option<&str>,
) -> Result<Option<String>, String> {
    if receipts.is_empty() || receipts.len() > 256 {
        return Err("REPLICA_CAPTURE_CAPACITY: 转换提交超过预算".into());
    }
    let mut fields = super::replica_field_objects::Install::default();
    let mut prepared =
        replica_commit::Changes::Stream(changes).prepare(|row| capture_row(row, &mut fields))?;
    let proof = fields.preflight(db, &mut prepared)?;
    let prefix = prefix_stamp(db, expected)?;
    prepared.commit(
        db,
        prefix.as_deref().unwrap_or(expected),
        &BTreeMap::new(),
        &[],
        || fields.prepare(db, &scope.configuration),
        || {
            proof.verify(db)?;
            let originals =
                super::replica_field_capture::verify(db, scope, receipts, &fields, witness)?;
            confirm(db, scope, receipts, originals)
        },
    )
}

pub(super) fn capture_heads(db: &Connection, limit: i64) -> Result<Vec<CaptureReceipt>, String> {
    let mut query=db.prepare("SELECT id,transaction_id,payload_hash FROM replica_capture_batches ORDER BY id LIMIT ?1").map_err(|e|e.to_string())?;
    let heads = query
        .query_map([limit], |row| {
            Ok(CaptureReceipt {
                id: row.get::<_, i64>(0)?.to_string(),
                transaction_id: row.get(1)?,
                payload_hash: row.get(2)?,
            })
        })
        .map_err(|e| e.to_string())?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|e| e.to_string())?;
    Ok(heads)
}

pub(super) fn confirm(
    db: &Connection,
    scope: &CaptureScope,
    receipts: &[CaptureReceipt],
    originals_verified: bool,
) -> Result<(), String> {
    if super::capture_isolation::read(db)?.is_some() {
        return Err(super::capture_isolation::INVALID.into());
    }
    confirm_except(db, scope, receipts, originals_verified, &Default::default())
}
pub(super) fn confirm_except(
    db: &Connection,
    scope: &CaptureScope,
    receipts: &[CaptureReceipt],
    originals_verified: bool,
    held: &std::collections::HashSet<&str>,
) -> Result<(), String> {
    verify_configuration(db, &scope.configuration)?;
    let pending = super::replica_upgrade::pending::read(db)?;
    let profile = pending
        .as_ref()
        .map_or(scope.configuration.profile_hash.as_str(), |b| b.profile());
    let state:bool=db.query_row("SELECT EXISTS(SELECT 1 FROM replica_state WHERE id='main' AND source_id=?1 AND epoch=?2 AND actor_id=?3 AND profile_hash=?4)",params![scope.configuration.source_id,scope.configuration.epoch,scope.configuration.actor,profile],|row|row.get(0)).map_err(|e|e.to_string())?;
    if !state {
        return Err("REPLICA_CAPTURE_CONFLICT: 转换后的事件不属于捕获来源".into());
    }
    let heads = capture_heads(db, receipts.len() as i64)?;
    if heads.len() != receipts.len()
        || heads.iter().zip(receipts).any(|(a, b)| {
            a.id != b.id || a.transaction_id != b.transaction_id || a.payload_hash != b.payload_hash
        })
    {
        return Err("REPLICA_CAPTURE_CONFLICT: 捕获确认不是准确队首".into());
    }
    let segmented = pending.as_ref().is_some_and(|b| b.layout.is_some());
    if let Some(boundary) = pending {
        boundary.check_writer(&scope.configuration)?;
        let archived = boundary.has_originals(db)?;
        if receipts.iter().any(|r| {
            r.id.parse::<i64>()
                .map_or(true, |id| (id <= boundary.through) != archived)
        }) || (!archived && !segmented)
            || (segmented && (db.is_autocommit() || !held.is_empty()))
        {
            return Err("REPLICA_CAPTURE_CONFLICT: 捕获确认不能越过布局边界".into());
        }
    }
    if !originals_verified || segmented {
        for receipt in receipts {
            verify_batch(db, receipt, &scope.configuration, None)?;
        }
    }
    if segmented {
        super::capture::layout::confirm(db, receipts)?;
    }
    for receipt in receipts {
        if held.contains(receipt.id.as_str()) {
            continue;
        }
        db.execute(
            "DELETE FROM replica_capture_batches WHERE id=?1",
            [batch_id(&receipt.id)?],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[derive(Serialize)]
pub struct CaptureSnapshot {
    pub stamp: String,
    pub image: String,
}
#[derive(Deserialize)]
pub struct InverseRequest {
    pub scope: CaptureScope,
    pub receipt: CaptureReceipt,
}
#[derive(Deserialize)]
pub struct CommitRequest {
    pub recovery: Option<String>,
    pub isolation: Option<super::capture_isolation::Isolation>,
    pub receipt: Option<super::replica_snapshot::receipt::CommitReceipt>,
    pub witness: Option<String>,
    pub scope: CaptureScope,
    pub expected: String,
    pub bytes: String,
    pub receipts: Vec<CaptureReceipt>,
}

#[derive(Serialize)]
pub struct CaptureObservation {
    pub stamp: String,
    pub pending: bool,
    pub isolated: bool,
    #[serde(rename = "pendingBatches")]
    pub pending_batches: Option<usize>,
    #[serde(rename = "pendingLocal")]
    pub pending_local: bool,
}

pub(crate) fn observe(
    db: &Connection,
    configuration: &CaptureConfiguration,
) -> Result<CaptureObservation, String> {
    let tx = db.unchecked_transaction().map_err(|e| e.to_string())?;
    verify_configuration(&tx, configuration)?;
    // 积压较多时只报告已完成量，避免每次观察都遍历整个队列。
    const PROGRESS_LIMIT: usize = 256;
    let boundary = super::replica_upgrade::pending::read(&tx)?;
    let through = boundary.as_ref().map_or(i64::MAX, |p| p.through);
    let observed: usize = tx
        .query_row(
            "SELECT count(*) FROM (SELECT 1 FROM replica_capture_batches WHERE id<=?2 LIMIT ?1)",
            params![PROGRESS_LIMIT + 1, through],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    let isolated = if observed > 0 {
        super::capture_isolation::read(&tx)?
    } else {
        None
    };
    if let Some(saved) = isolated.as_ref() {
        saved.check_config(&tx, configuration)?
    }
    let pending = observed > 0
        && !isolated
            .as_ref()
            .map(|state| state.ready(&tx))
            .transpose()?
            .unwrap_or(false);
    let pending_batches = (observed <= PROGRESS_LIMIT).then_some(observed);
    let pending_local = if tx
        .table_exists(None, "replica_peer_records")
        .map_err(|e| e.to_string())?
    {
        tx.query_row(
            include_str!("../../../../../packages/db-schema/schema/replica-local-pending.sql"),
            [],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?
    } else {
        pending
    };
    let observation = CaptureObservation {
        isolated: isolated.is_some(),
        stamp: replica_commit::token(&tx)?,
        pending,
        pending_batches,
        pending_local,
    };
    // 队列缺失本身不能证明原件已确认，必须同时有对应的持久化前缀。
    let archived = boundary.filter(|item| {
        observed == 0
            && item.layout.is_some()
            && item.through > 0
            && item.configuration() == *configuration
            && super::capture::layout::confirmed_archive(&tx, item.through).unwrap_or(false)
    });
    tx.commit().map_err(|e| e.to_string())?;
    if let Some(boundary) = archived {
        boundary.cleanup(db);
    }
    Ok(observation)
}

#[derive(Deserialize)]
pub struct CaptureTailRequest {
    pub scope: CaptureScope,
    pub expected: String,
    pub after: String,
}
#[derive(Serialize)]
pub struct CaptureTailBatch {
    pub receipt: CaptureReceipt,
    pub bytes: String,
}
#[derive(Serialize)]
#[serde(tag = "status", rename_all = "kebab-case")]
pub enum CaptureTail {
    SnapshotRequired,
    Ready {
        stamp: String,
        batches: Vec<CaptureTailBatch>,
        sequences: BTreeMap<String, String>,
    },
}
pub(crate) fn tail(db: &Connection, request: &CaptureTailRequest) -> Result<CaptureTail, String> {
    verify_configuration(db, &request.scope.configuration)?;
    let after = if request.after == "0" {
        0
    } else {
        batch_id(&request.after)?
    };
    let stamp = replica_commit::token(db)?;
    let Some(chain) = super::capture::continuation_batches(&request.expected, &stamp) else {
        return Ok(CaptureTail::SnapshotRequired);
    };
    if chain.is_empty() || chain.len() > 256 || chain.iter().any(|id| *id <= after) {
        return Ok(CaptureTail::SnapshotRequired);
    }
    let headers=db.prepare("SELECT id,transaction_id,payload_hash FROM replica_capture_batches WHERE id>?1 ORDER BY id LIMIT 257").map_err(|e|e.to_string())?.query_map([after],|row|Ok(CaptureReceipt{id:row.get::<_,i64>(0)?.to_string(),transaction_id:row.get(1)?,payload_hash:row.get(2)?})).map_err(|e|e.to_string())?.collect::<rusqlite::Result<Vec<_>>>().map_err(|e|e.to_string())?;
    if headers.len() != chain.len()
        || headers
            .iter()
            .zip(&chain)
            .any(|(receipt, id)| receipt.id != id.to_string())
    {
        return Ok(CaptureTail::SnapshotRequired);
    }
    let mut total = 0;
    let mut batches = Vec::new();
    for receipt in headers {
        let length: usize = db
            .query_row(
                "SELECT byte_length FROM replica_capture_batches WHERE id=?1",
                [batch_id(&receipt.id)?],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        if length > 16 * 1024 * 1024 || total > 16 * 1024 * 1024 - length {
            return Ok(CaptureTail::SnapshotRequired);
        }
        total += length;
        let bytes = read_batch(db, &receipt, &request.scope.configuration)?;
        batches.push(CaptureTailBatch {
            receipt,
            bytes: STANDARD.encode(bytes),
        });
    }
    let mut statement = db.prepare("SELECT name,CAST(seq AS INTEGER),typeof(seq) IN ('integer','real') AND seq>=0 AND seq=CAST(seq AS INTEGER) FROM sqlite_sequence").map_err(|e|e.to_string())?;
    let mut rows = statement.query([]).map_err(|e| e.to_string())?;
    let mut sequences = BTreeMap::new();
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let name: String = row.get(0).map_err(|e| e.to_string())?;
        if !request.scope.configuration.tables.contains(&name) {
            continue;
        }
        if !row.get::<_, bool>(2).map_err(|e| e.to_string())? {
            return Err("REPLICA_CAPTURE_INVALID: 分配水位不是准确整数".into());
        }
        sequences.insert(
            name,
            row.get::<_, i64>(1).map_err(|e| e.to_string())?.to_string(),
        );
    }
    Ok(CaptureTail::Ready {
        stamp,
        batches,
        sequences,
    })
}

// 队列读取只需一致快照，走主库写事务会把正常结束误记为捕获回滚。
fn capture_read_transaction(db: &Connection) -> Result<rusqlite::Transaction<'_>, String> {
    db.unchecked_transaction().map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn replica_capture_tail(
    app: AppHandle,
    window: WebviewWindow,
    payload: CaptureTailRequest,
) -> Result<CaptureTail, String> {
    crate::plugin_transport::window_allowed(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let db = super::schema::open_active_replica_database(&app)?;
        if db.database_name() != payload.scope.database {
            return Err("DATABASE_REPLACED: 捕获资料库已切换".into());
        }
        let tx = capture_read_transaction(&db)?;
        tail(&tx, &payload)
    })
    .await
    .map_err(|_| "REPLICA_CAPTURE_FAILED: 捕获尾段读取中断".to_string())?
}

#[tauri::command]
pub async fn replica_capture_observe(
    app: AppHandle,
    window: WebviewWindow,
    payload: CaptureScope,
) -> Result<CaptureObservation, String> {
    crate::plugin_transport::window_allowed(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let db = super::schema::open_active_replica_database(&app)?;
        if db.database_name() != payload.database {
            return Err("DATABASE_REPLACED: 捕获资料库已切换".into());
        }
        observe(&db, &payload.configuration)
    })
    .await
    .map_err(|_| "REPLICA_CAPTURE_FAILED: 捕获水位读取中断".to_string())?
}

#[tauri::command]
pub async fn replica_capture_snapshot(
    app: AppHandle,
    window: WebviewWindow,
    payload: CaptureScope,
) -> Result<CaptureSnapshot, String> {
    crate::plugin_transport::window_allowed(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let db = super::schema::open_active_replica_database(&app)?;
        if db.database_name() != payload.database {
            return Err("DATABASE_REPLACED: 捕获资料库已切换".into());
        }
        let tx = capture_read_transaction(&db)?;
        verify_configuration(&tx, &payload.configuration)?;
        let pages: i64 = tx
            .pragma_query_value(None, "page_count", |r| r.get(0))
            .map_err(|e| e.to_string())?;
        let size: i64 = tx
            .pragma_query_value(None, "page_size", |r| r.get(0))
            .map_err(|e| e.to_string())?;
        if pages.saturating_mul(size) > MAX_IMAGE as i64 {
            return Err("REPLICA_CAPTURE_CAPACITY: 首次本机规划映像超过预算，原批次保留".into());
        }
        let (stamp, image) = replica_commit::snapshot(&tx)?;
        Ok(CaptureSnapshot {
            stamp,
            image: STANDARD.encode(image),
        })
    })
    .await
    .map_err(|_| "REPLICA_CAPTURE_FAILED: 捕获读取任务中断".to_string())?
}
#[tauri::command]
pub async fn replica_capture_inverse(
    app: AppHandle,
    window: WebviewWindow,
    payload: InverseRequest,
) -> Result<String, String> {
    crate::plugin_transport::window_allowed(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let db = super::schema::open_active_replica_database(&app)?;
        if db.database_name() != payload.scope.database {
            return Err("DATABASE_REPLACED: 捕获资料库已切换".into());
        }
        let tx = capture_read_transaction(&db)?;
        inverse(&tx, &payload.receipt, &payload.scope).map(|bytes| STANDARD.encode(bytes))
    })
    .await
    .map_err(|_| "REPLICA_CAPTURE_FAILED: 捕获读取任务中断".to_string())?
}
#[tauri::command]
pub async fn replica_capture_commit(
    app: AppHandle,
    window: WebviewWindow,
    payload: CommitRequest,
) -> Result<Option<String>, String> {
    crate::plugin_transport::window_allowed(&window)?;
    if payload.bytes.len() > MAX_BYTES.div_ceil(3) * 4 {
        return Err("REPLICA_CAPTURE_CAPACITY: 元数据增量超过预算".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let db = super::schema::open_active_replica_database(&app)?;
        if db.database_name() != payload.scope.database {
            return Err("DATABASE_REPLACED: 捕获资料库已切换".into());
        }
        let bytes = STANDARD.decode(payload.bytes).map_err(|e| e.to_string())?;
        if let Some(digest) = &payload.recovery {
            if !payload.receipts.is_empty() {return Err("REPLICA_CAPTURE_INVALID".into())}
            let root = crate::setting::resolve_app_dir(&app)?;
            let result = super::inline_capture::commit(
                &db, &root, &payload.scope, &payload.expected, replica_commit::Changes::Flat(&bytes),
                digest, payload.witness.as_deref(),payload.isolation.as_ref(),
            )?;
            drop(db);
            if result.is_some() {
                let _=app.emit("database:replica-committed", serde_json::json!({"database":payload.scope.database,"generation":payload.scope.configuration.generation,"tables":payload.scope.configuration.tables}));
            }
            return Ok(result);
        }
        let install = payload.receipt.as_ref().and_then(|proof| {
            let directory = super::replica_snapshot::receipt::directory(&app).ok()?;
            super::replica_snapshot::receipt::Install::new(
                proof,
                &payload.scope,
                window.label(),
                &directory,
                true,
            )
        });
        let result = commit_with_witness(
            &db,
            &payload.scope,
            &payload.expected,
            &bytes,
            &payload.receipts,
            payload.witness.as_deref(),
            install.as_ref(),
        )?;
        let saved = install
            .zip(result.as_deref())
            .and_then(|(proof, token)| proof.finish(&db, token));
        drop(db);
        if saved.is_some() {
            return Ok(result);
        }
        if let (Some(receipt), Some(token)) = (payload.receipt, result.as_deref()) {
            // 提交成功后回执只能作为加速依据。并发写入使它过期时仍返回实际提交水位。
            let _ = super::replica_snapshot::receipt::directory(&app).and_then(|directory| {
                receipt.persist_capture(
                    payload.scope.clone(),
                    token,
                    window.label(),
                    &directory,
                    || {
                        let db = super::schema::open_active_replica_database(&app)?;
                        if db.database_name() != payload.scope.database {
                            return Err("REPLICA_PAGES_STALE".into());
                        }
                        Ok(db)
                    },
                )
            });
        }
        Ok(result)
    })
    .await
    .map_err(|_| "REPLICA_CAPTURE_FAILED: 捕获提交任务中断，原批次保留".to_string())?
}

#[cfg(test)]
#[path = "capture_exchange_tests.rs"]
mod tests;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CaptureExtensionRequest {
    pub scope: CaptureScope,
    pub previous: CaptureConfiguration,
    pub expected: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReplicaBootstrapRequest {
    #[serde(rename = "metadataStorage", default)]
    pub metadata_storage: Option<u8>,
    pub scope: CaptureScope,
    pub expected: String,
    pub bytes: String,
    #[serde(default)]
    pub join: Option<super::replica_bootstrap::JoinBootstrap>,
    #[serde(default)]
    pub preparation: Option<String>,
}

#[tauri::command]
pub async fn replica_bootstrap_observe(
    app: AppHandle,
    window: WebviewWindow,
    payload: CaptureScope,
) -> Result<super::replica_bootstrap::BootstrapObservation, String> {
    crate::plugin_transport::window_allowed(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let db = super::open_active_database(&app)?;
        if db.database_name() != payload.database {
            return Err("DATABASE_REPLACED: 首次登记资料库已切换".into());
        }
        super::replica_bootstrap::observe(&db, &payload.configuration)
    })
    .await
    .map_err(|_| "REPLICA_BOOTSTRAP_FAILED: 首次登记读取中断，原材料保留".to_string())?
}

#[tauri::command]
pub async fn replica_bootstrap_commit(
    app: AppHandle,
    window: WebviewWindow,
    payload: ReplicaBootstrapRequest,
) -> Result<Option<String>, String> {
    crate::plugin_transport::window_allowed(&window)?;
    if payload.bytes.len() > MAX_BYTES.div_ceil(3) * 4 {
        return Err("REPLICA_BOOTSTRAP_CAPACITY: 首次登记候选超过预算".into());
    }
    let bytes = STANDARD.decode(payload.bytes).map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let db = super::open_active_database(&app)?;
        if db.database_name() != payload.scope.database {
            return Err("DATABASE_REPLACED: 首次登记资料库已切换".into());
        }
        let existed:bool = db.query_row("SELECT EXISTS(SELECT 1 FROM replica_state)",[],|row|row.get(0)).map_err(|e|e.to_string())?;
        if payload.join.is_some() && payload.preparation.is_some() {
            return Err("REPLICA_PREPARATION_SCOPE: 加入不能整理旧基线".into());
        }
        let prepared_tables = payload.preparation.as_deref().map(|kind| super::replica_bootstrap::preparation_tables(kind, &payload.scope.configuration)).transpose()?;
        let committed = match &payload.join {
            Some(join) => super::replica_bootstrap::commit_join(&db, &payload.scope.configuration, &payload.expected, &bytes, payload.metadata_storage, join),
            None => match &payload.preparation {
                Some(kind) => super::replica_bootstrap::commit_prepared(&db, &payload.scope.configuration, &payload.expected, &bytes, payload.metadata_storage, kind),
                None => super::replica_bootstrap::commit(&db, &payload.scope.configuration, &payload.expected, &bytes, payload.metadata_storage),
            },
        }?;
        if committed.is_some() && !existed {
            if let Some(join) = &payload.join {
                let _ = app.emit("database:replica-committed", serde_json::json!({"database": payload.scope.database,"generation":payload.scope.configuration.generation,"tables":join.tables}));
            }
            else if let Some(tables) = prepared_tables {
                let _ = app.emit("database:replica-committed", serde_json::json!({"database": payload.scope.database,"generation":payload.scope.configuration.generation,"tables":tables}));
            }
        }
        Ok(committed)
    })
    .await
    .map_err(|_| "REPLICA_BOOTSTRAP_FAILED: 首次登记提交中断，原材料保留".to_string())?
}

#[tauri::command]
pub async fn replica_capture_registration(
    app: AppHandle,
    window: WebviewWindow,
    payload: CaptureRegistrationRequest,
) -> Result<super::capture_registration::CaptureRegistration, String> {
    crate::plugin_transport::window_allowed(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let db = super::schema::open_active_replica_database(&app)?;
        if db.database_name() != payload.database {
            return Err("DATABASE_REPLACED: 捕获资料库已切换".into());
        }
        if let Some(profile) = payload.profile {
            let tx =
                rusqlite::Transaction::new_unchecked(&db, rusqlite::TransactionBehavior::Immediate)
                    .map_err(|e| e.to_string())?;
            let current = super::capture_registration::inspect(&tx, &payload.configuration)?;
            super::capture_registration::remember_profile(&tx, &current.configuration, &profile)?;
            tx.commit().map_err(|e| e.to_string())?;
        }
        let tx = rusqlite::Transaction::new_unchecked(&db, rusqlite::TransactionBehavior::Deferred)
            .map_err(|e| e.to_string())?;
        super::capture_registration::inspect(&tx, &payload.configuration)
    })
    .await
    .map_err(|_| "REPLICA_CAPTURE_FAILED: 捕获登记读取中断".to_string())?
}

#[tauri::command]
pub async fn replica_capture_extend(
    app: AppHandle,
    window: WebviewWindow,
    payload: CaptureExtensionRequest,
) -> Result<Option<String>, String> {
    crate::plugin_transport::window_allowed(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let db = super::schema::open_active_replica_database(&app)?;
        if db.database_name() != payload.scope.database {
            return Err("DATABASE_REPLACED: 捕获资料库已切换".into());
        }
        super::capture_registration::extend(
            &db,
            &payload.scope.configuration,
            &super::capture_registration::CaptureExtension {
                previous: payload.previous,
                expected: payload.expected,
            },
        )
    })
    .await
    .map_err(|_| "REPLICA_CAPTURE_FAILED: 捕获配置切换中断，原材料保留".to_string())?
}
