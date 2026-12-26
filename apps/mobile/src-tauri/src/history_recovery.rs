use super::*;
use crate::chunked_sync::hash;
use crate::history_preparation::{attached_guard, HistoryPreparationPayload, HistoryTrace};
use std::path::Path;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryRequest {
    database: String,
    generation: String,
    source: String,
    content_id: i64,
    document: String,
    hash: String,
    operation: String,
    time: i64,
    proof: Option<RecoveryProof>,
}

#[derive(Deserialize)]
pub struct RecoveryProof {
    stamp: String,
    value: HistoryResourceSet,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Recovery {
    chain: Vec<HistoryResourceVersion>,
    manifest: Option<HistoryResourceSet>,
    versions: i64,
    heads: i64,
    stamp: String,
}

fn sql(e: rusqlite::Error) -> String {
    e.to_string()
}

// 独立起点必须已有同源原件，不能从当前正文反造历史。
fn original(
    db: &Connection,
    r: &RecoveryRequest,
    state: &[u8],
) -> Result<Option<(String, String)>, String> {
    let cache = crate::content_history::archive_key(&r.source, &r.document, &r.generation);
    let mobile: Option<String> = db
        .query_row(
            "SELECT metadata FROM history_cache.local_content_history
        WHERE document_id=? AND sequence=checkpoint AND json_extract(metadata,'$.kind')='baseline'
        AND json_extract(metadata,'$.stateHash')=? AND state=? ORDER BY sequence LIMIT 1",
            params![cache, r.hash, state],
            |row| row.get(0),
        )
        .optional()
        .map_err(sql)?;
    if let Some(metadata) = mobile {
        return Ok(Some((json!([r.source, r.document]).to_string(), metadata)));
    }
    let closed:Option<(i64,String)>=db.query_row("SELECT sequence,metadata FROM document_history_entries
        WHERE document_id=? AND revision=? AND sequence=checkpoint AND byte_count=? AND json_extract(metadata,'$.kind')='baseline'
        ORDER BY sequence LIMIT 1",params![r.document,r.hash,state.len()],|row|Ok((row.get(0)?,row.get(1)?))).optional().map_err(sql)?;
    let Some((sequence, metadata)) = closed else {
        return Ok(None);
    };
    let mut query=db.prepare("SELECT part,state FROM document_history_payloads WHERE document_id=? AND sequence=? ORDER BY part").map_err(sql)?;
    let mut rows = query.query(params![r.document, sequence]).map_err(sql)?;
    let mut offset = 0;
    let mut part = 0;
    while let Some(row) = rows.next().map_err(sql)? {
        let bytes: Vec<u8> = row.get(1).map_err(sql)?;
        if row.get::<_, i64>(0).map_err(sql)? != part
            || bytes.is_empty()
            || !state[offset..].starts_with(&bytes)
        {
            return Err("CONTENT_HISTORY_CONFLICT".into());
        }
        offset += bytes.len();
        part += 1;
    }
    if offset != state.len() {
        return Err("CONTENT_HISTORY_CONFLICT".into());
    }
    Ok(Some((r.document.clone(), metadata)))
}

// 编辑编号可复用，末端相同仍须核对最近检查点以来的每一份缓存分片。
fn cache_basis(
    db: &Connection,
    r: &RecoveryRequest,
    state: &[u8],
    candidate: &Recovery,
) -> Result<Option<String>, String> {
    let cache_id = crate::content_history::archive_key(&r.source, &r.document, &r.generation);
    let mut query = db
        .prepare(
            "SELECT sequence,checkpoint,metadata,state FROM history_cache.local_content_history
         WHERE document_id=? ORDER BY sequence DESC LIMIT 8193",
        )
        .map_err(sql)?;
    let mut rows = query.query([cache_id]).map_err(sql)?;
    let Some(row) = rows.next().map_err(sql)? else {
        return Ok(None);
    };
    let sequence: i64 = row.get(0).map_err(sql)?;
    let checkpoint: i64 = row.get(1).map_err(sql)?;
    let metadata: String = row.get(2).map_err(sql)?;
    let bytes: Vec<u8> = row.get(3).map_err(sql)?;
    let digest = hash(&bytes);
    let stamp = Some(hash(
        json!([sequence, checkpoint, metadata, digest])
            .to_string()
            .as_bytes(),
    ));
    let Some(manifest) = &candidate.manifest else {
        return Ok(stamp);
    };
    if sequence == checkpoint
        && serde_json::from_str::<serde_json::Value>(&metadata).map_err(|e| e.to_string())?["kind"]
            == "baseline"
        && (bytes == state || manifest.state_hash.as_ref() == Some(&digest))
    {
        return Ok(stamp);
    }
    let mut cached = Some((sequence, metadata, bytes));
    for entry in candidate.chain.iter().rev().skip(1) {
        let (index, meta, bytes) = cached.take().ok_or("CONTENT_HISTORY_CONFLICT")?;
        if meta != entry.metadata
            || entry.state.as_deref() != Some(STANDARD.encode(bytes).as_str())
            || (index == checkpoint) != (entry.checkpoint == 1)
        {
            break;
        }
        if index == checkpoint {
            return Ok(stamp);
        }
        let Some(row) = rows.next().map_err(sql)? else {
            break;
        };
        let next: i64 = row.get(0).map_err(sql)?;
        if next.checked_add(1) != Some(index) || row.get::<_, i64>(1).map_err(sql)? != checkpoint {
            break;
        }
        cached = Some((next, row.get(2).map_err(sql)?, row.get(3).map_err(sql)?));
    }
    Err("CONTENT_HISTORY_CONFLICT: 缓存与归档末端不一致".into())
}

fn candidate(db: &Connection, r: &RecoveryRequest) -> Result<Recovery, String> {
    let (created,revision,raw):(i64,String,Vec<u8>)=db.query_row("SELECT c.create_time,d.revision,s.state FROM contents c JOIN content_documents d ON d.content_id=c.id JOIN content_document_states s USING(content_id) WHERE c.id=? AND d.document_id=? AND s.state_hash=?",
        params![r.content_id,r.document,r.hash],|row|Ok((row.get(0)?,row.get(1)?,row.get(2)?))).map_err(sql)?;
    let guard = HistoryPreparationPayload {
        expected_database_name: r.database.clone(),
        expected_generation: r.generation.clone(),
        content_id: r.content_id,
        expected_created_at: created,
        expected_source_id: r.source.clone(),
        expected_document_id: r.document.clone(),
        expected_revision: revision.clone(),
        expected_state_hash: r.hash.clone(),
        cache_prefix: None,
    };
    if crate::database::has_replica_material(db)?
        || !crate::database::capture::replica_writes_allowed(
            db,
            crate::history_archive::CAPTURE_TABLES,
        )?
        || !attached_guard(db, &guard, &mut HistoryTrace::new())?
    {
        return Err("CONTENT_STATE_CONFLICT: 历史恢复来源已变化".into());
    }
    let state = crate::database::local_compaction::document(raw)?;
    let (versions,matched):(i64,bool)=db.query_row("SELECT count(*),coalesce(max(json_extract(m.data,'$.stateHash')=?),0)
        FROM content_history_versions v LEFT JOIN content_history_resources m ON m.version_id=v.id WHERE v.document_id=?",params![r.hash,r.document],|row|Ok((row.get(0)?,row.get(1)?))).map_err(sql)?;
    let (heads,head):(i64,Option<String>)=db.query_row("WITH active AS (SELECT id,previous_id FROM content_history_versions v WHERE document_id=? AND retired=0 AND NOT EXISTS(SELECT 1 FROM content_history_retirements WHERE version_id=v.id))
        SELECT count(*),min(id) FROM active WHERE id NOT IN (SELECT previous_id FROM active WHERE previous_id IS NOT NULL)",[&r.document],|row|Ok((row.get(0)?,row.get(1)?))).map_err(sql)?;
    let mut result = Recovery {
        versions,
        heads,
        chain: vec![],
        manifest: None,
        stamp: String::new(),
    };
    if matched {
        return Ok(result);
    }
    let (key, metadata, previous) = if let Some((source, metadata)) = original(db, r, &state)? {
        (
            format!("observed-base:{}", json!([source, r.hash, metadata])),
            metadata,
            None,
        )
    } else {
        let Some(id) = head.filter(|_| heads == 1) else {
            return Ok(result);
        };
        let scope = HistoryResourceScope {
            expected_database_name: r.database.clone(),
            expected_generation: r.generation.clone(),
            content_id: r.content_id,
            expected_created_at: created,
            expected_source_id: r.source.clone(),
            expected_document_id: r.document.clone(),
            include_baseline: true,
        };
        result.chain = chain(db, &id, &scope)?;
        let raw: String = db
            .query_row(
                "SELECT data FROM content_history_resources WHERE version_id=?",
                [&id],
                |row| row.get(0),
            )
            .map_err(sql)?;
        result.manifest = Some(serde_json::from_str(&raw).map_err(|e| e.to_string())?);
        let mut retired = db
            .prepare("SELECT EXISTS(SELECT 1 FROM content_history_retirements WHERE version_id=?)")
            .map_err(sql)?;
        for entry in &result.chain {
            if entry.retired != 0
                || entry.from_original
                || retired
                    .query_row([&entry.id], |row| row.get::<_, bool>(0))
                    .map_err(sql)?
            {
                return Err("HISTORY_DEPENDENCY_MISSING".into());
            }
        }
        (format!("op:{}",r.operation),json!({"kind":"edit","operationId":r.operation,"actorId":"local","actorName":"本机","source":"资源迁移","time":r.time,"sealed":true}).to_string(),Some(id))
    };
    let id = json!([r.document, key]).to_string();
    if db.query_row("SELECT EXISTS(SELECT 1 FROM content_history_retirements WHERE version_id=?1 UNION ALL SELECT 1 FROM content_history_versions WHERE id=?1)",[&id],|row|row.get::<_,bool>(0)).map_err(sql)? {return Err("CONTENT_HISTORY_CONFLICT".into())}
    result.chain.push(HistoryResourceVersion {
        id,
        document_id: r.document.clone(),
        version_key: key,
        previous_id: previous,
        target_id: None,
        checkpoint: 1,
        metadata,
        state: Some(STANDARD.encode(&state)),
        retired: 0,
        state_length: state.len(),
        from_original: false,
    });
    if result.chain.len() > 8192
        || result
            .chain
            .iter()
            .map(|entry| entry.state_length)
            .sum::<usize>()
            > 64 * 1024 * 1024
    {
        return Err("CONTENT_HISTORY_CAPACITY: 历史恢复超出回放预算".into());
    }
    let cache_stamp = cache_basis(db, r, &state, &result)?;
    let hashes = result
        .chain
        .iter()
        .map(|v| v.payload_hash())
        .collect::<Result<Vec<_>, _>>()?;
    result.stamp = hash(
        json!([
            created,
            revision,
            versions,
            heads,
            hashes,
            result.manifest,
            cache_stamp
        ])
        .to_string()
        .as_bytes(),
    );
    Ok(result)
}

pub(crate) fn recover(
    db: &Connection,
    cache: &Path,
    r: &RecoveryRequest,
) -> Result<serde_json::Value, String> {
    if uuid::Uuid::parse_str(&r.operation).is_err()
        || r.time <= 0
        || r.hash.len() != 64
        || r.content_id <= 0
        || r.document.is_empty()
        || r.document.len() > 256
        || r.generation.is_empty()
        || r.source.is_empty()
    {
        return Err("CONTENT_HISTORY_INVALID".into());
    }
    db.execute(
        "ATTACH DATABASE ? AS history_cache",
        [cache.to_string_lossy().as_ref()],
    )
    .map_err(sql)?;
    let result = (|| {
        let tx =
            crate::database::capture::transaction_with_behavior(db, TransactionBehavior::Immediate)
                .map_err(sql)?;
        let prepared = candidate(&tx, r)?;
        let Some(proof) = &r.proof else {
            tx.rollback().map_err(sql)?;
            if prepared
                .chain
                .iter()
                .map(|entry| {
                    entry.state.as_ref().map_or(0, String::len)
                        + entry.metadata.len()
                        + entry.id.len()
                        + entry.version_key.len()
                        + 512
                })
                .sum::<usize>()
                > 16 * 1024 * 1024
            {
                return Err("CONTENT_HISTORY_CAPACITY: 历史原件超过单次读取预算".into());
            }
            return serde_json::to_value(prepared).map_err(|e| e.to_string());
        };
        let version = prepared.chain.last().ok_or("CONTENT_HISTORY_CONFLICT")?;
        let value = &proof.value;
        if proof.stamp != prepared.stamp
            || version.payload_hash()? != value.payload_hash
            || value.state_hash.as_ref() != Some(&r.hash)
            || !value.unresolved.is_empty()
            || value.resources.iter().any(|id| id.len() != 64)
            || !value.resources.windows(2).all(|pair| pair[0] < pair[1])
        {
            return Err("CONTENT_HISTORY_CONFLICT: 证明与当前原件不一致".into());
        }
        for resource in &value.resources {
            let reference = format!("tau-resource:{resource}");
            crate::library_resources::check_managed_reference(&tx, &reference)?;
        }
        let state = STANDARD
            .decode(version.state.as_deref().ok_or("CONTENT_HISTORY_INVALID")?)
            .map_err(|e| e.to_string())?;
        tx.execute("INSERT INTO content_history_versions(id,document_id,sequence,version_key,previous_id,checkpoint,metadata,state)
           SELECT ?1,?2,coalesce(max(sequence),-1)+1,?3,?4,1,?5,?6 FROM content_history_versions WHERE document_id=?2",params![version.id,r.document,version.version_key,version.previous_id,version.metadata,state]).map_err(sql)?;
        tx.execute(
            "INSERT INTO content_history_resources(version_id,data)VALUES(?,?)",
            params![version.id, json!(value).to_string()],
        )
        .map_err(sql)?;
        tx.commit().map_err(sql)?;
        Ok(json!(true))
    })();
    let detached = db
        .execute_batch("DETACH DATABASE history_cache")
        .map_err(sql);
    result.and_then(|value| detached.map(|_| value))
}

#[tauri::command]
pub async fn recover_content_history(
    app: AppHandle,
    payload: RecoveryRequest,
) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _lock = crate::collaboration::CACHE_WRITE_LOCK
            .lock()
            .map_err(|_| "缓存保存锁不可用")?;
        let cache = crate::collaboration::session_store(&app)?;
        let db = crate::database::open_active_database(&app)?;
        if db.database_name() != payload.database {
            return Err("DATABASE_REPLACED".into());
        }
        recover(
            &db,
            Path::new(cache.path().ok_or("历史缓存路径缺失")?),
            &payload,
        )
    })
    .await
    .map_err(|_| "CONTENT_PREPARATION_FAILED".to_owned())?
}
