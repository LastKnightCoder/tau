use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use tauri::AppHandle;

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryResourceScope {
    pub expected_database_name: String,
    pub expected_generation: String,
    pub content_id: i64,
    pub expected_created_at: i64,
    pub expected_source_id: String,
    pub expected_document_id: String,
    #[serde(default)]
    pub include_baseline: bool,
}

#[derive(Debug, Serialize)]
pub struct HistoryResourceVersion {
    id: String,
    document_id: String,
    version_key: String,
    previous_id: Option<String>,
    target_id: Option<String>,
    checkpoint: i64,
    metadata: String,
    state: Option<String>,
    retired: i64,
    #[serde(skip)]
    state_length: usize,
    #[serde(skip)]
    from_original: bool,
}

impl HistoryResourceVersion {
    fn payload_hash(&self) -> Result<String, String> {
        let mut digest = Sha256::new();
        digest.update(
            serde_json::to_vec(&json!([
                self.id,
                self.document_id,
                self.version_key,
                self.previous_id,
                self.target_id,
                self.checkpoint,
                self.metadata,
                self.retired
            ]))
            .map_err(|e| e.to_string())?,
        );
        if let Some(state) = &self.state {
            digest.update(STANDARD.decode(state).map_err(|e| e.to_string())?);
        }
        Ok(format!("{:x}", digest.finalize()))
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryResourceCandidate {
    pub phase: &'static str,
    pub ready: bool,
    pub chain: Vec<HistoryResourceVersion>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resource_target: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HistoryResourceSet {
    pub payload_hash: String,
    pub state_hash: Option<String>,
    pub resources: Vec<String>,
    pub unresolved: Vec<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HistoryResourceProof {
    pub id: String,
    pub payload_hash: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryResourceCommit {
    pub scope: HistoryResourceScope,
    pub version_id: String,
    pub chain: Vec<HistoryResourceProof>,
    pub value: HistoryResourceSet,
}

pub(crate) fn scope(db: &Connection, request: &HistoryResourceScope) -> Result<(), String> {
    if request.content_id <= 0
        || request.content_id > 9_007_199_254_740_991
        || [
            &request.expected_database_name,
            &request.expected_generation,
            &request.expected_source_id,
            &request.expected_document_id,
        ]
        .iter()
        .any(|v| v.is_empty() || v.len() > 256)
    {
        return Err("CONTENT_HISTORY_INVALID: 资源准备来源无效".into());
    }
    if crate::database::history_generation(db)? != request.expected_generation {
        return Err("DATABASE_REPLACED: 历史资源准备上下文已失效".into());
    }
    let matches: bool = db.query_row("SELECT EXISTS(SELECT 1 FROM contents c JOIN content_documents d ON d.content_id=c.id CROSS JOIN library_identity l WHERE c.id=?1 AND c.create_time=?2 AND d.document_id=?3 AND l.id=1 AND l.source_id=?4 AND NOT EXISTS(SELECT 1 FROM collaboration_bindings b WHERE b.content_id=c.id))",params![request.content_id,request.expected_created_at,request.expected_document_id,request.expected_source_id],|row|row.get(0)).map_err(|e|e.to_string())?;
    if !matches {
        return Err("CONTENT_SOURCE_CONFLICT: 历史资源准备正文来源已变化".into());
    }
    Ok(())
}

fn read_version(db: &Connection, id: &str) -> Result<HistoryResourceVersion, String> {
    let (mut version, state, codec) = db.query_row("SELECT id,document_id,version_key,previous_id,target_id,checkpoint,metadata,state,retired,payload_codec FROM content_history_versions WHERE id=?1",[id],|row| {
        let state: Option<Vec<u8>> = row.get(7)?;
        Ok((HistoryResourceVersion { id:row.get(0)?,document_id:row.get(1)?,version_key:row.get(2)?,previous_id:row.get(3)?,target_id:row.get(4)?,checkpoint:row.get(5)?,metadata:row.get(6)?,state:None,retired:row.get(8)?,state_length:0, from_original:false }, state, row.get::<_, String>(9)?))
    }).map_err(|e| match e {
        rusqlite::Error::QueryReturnedNoRows => "HISTORY_DEPENDENCY_MISSING: 原历史版本缺失".to_owned(),
        _ => e.to_string(),
    })?;
    if let Some(state) = state {
        let raw = crate::history_payload::decode(&codec, &state)?;
        version.state_length = raw.len();
        version.state = Some(STANDARD.encode(raw));
    }
    Ok(version)
}

// 已归档的旧移动起点缺少摘要。只允许复用同一正文已独立保存的原始快照。
fn mobile_baseline_proof(
    db: &Connection,
    base: &HistoryResourceVersion,
) -> Result<Option<HistoryResourceVersion>, String> {
    if !base.version_key.starts_with("observed-mobile-base:")
        && !base.version_key.starts_with("mobile-base:")
    {
        return Ok(None);
    }
    if base.previous_id.is_some()
        || base.target_id.is_some()
        || base.retired != 0
        || base.checkpoint != 1
    {
        return Ok(None);
    }
    let raw = STANDARD
        .decode(base.state.as_deref().ok_or("HISTORY_DEPENDENCY_MISSING")?)
        .map_err(|e| e.to_string())?;
    let digest = format!("{:x}", Sha256::digest(&raw));
    let key = format!("base:{digest}");
    let id = json!([base.document_id, key]).to_string();
    let status: Option<bool> = db
        .query_row(
            "SELECT retired=0 AND state IS NOT NULL FROM content_history_versions WHERE id=?",
            [&id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if let Some(available) = status {
        return if available {
            read_version(db, &id).map(Some)
        } else {
            Ok(None)
        };
    }
    let source: Option<(i64, String)> = db
        .query_row(
            "SELECT sequence,metadata FROM document_history_entries
         WHERE document_id=?1 AND revision=?2 AND sequence=checkpoint AND byte_count=?3
           AND json_extract(metadata,'$.kind')='baseline'
           AND NOT EXISTS(SELECT 1 FROM content_history_retirements WHERE version_id=?4)
         ORDER BY sequence LIMIT 1",
            params![base.document_id, digest, raw.len(), id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let Some((sequence, metadata)) = source else {
        return Ok(None);
    };
    let mut parts = db.prepare("SELECT part,state FROM document_history_payloads WHERE document_id=? AND sequence=? ORDER BY part")
        .map_err(|e|e.to_string())?;
    let mut rows = parts
        .query(params![base.document_id, sequence])
        .map_err(|e| e.to_string())?;
    let mut offset = 0;
    let mut next = 0;
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let part: i64 = row.get(0).map_err(|e| e.to_string())?;
        let bytes = row
            .get_ref(1)
            .map_err(|e| e.to_string())?
            .as_blob()
            .map_err(|e| e.to_string())?;
        if part != next || bytes.is_empty() || !raw[offset..].starts_with(bytes) {
            return Ok(None);
        }
        offset += bytes.len();
        next += 1;
    }
    if offset != raw.len() {
        return Ok(None);
    }
    Ok(Some(HistoryResourceVersion {
        id,
        document_id: base.document_id.clone(),
        version_key: key,
        previous_id: None,
        target_id: None,
        checkpoint: 1,
        metadata,
        state: base.state.clone(),
        retired: 0,
        state_length: offset,
        from_original: true,
    }))
}

fn chain(
    db: &Connection,
    id: &str,
    scope: &HistoryResourceScope,
) -> Result<Vec<HistoryResourceVersion>, String> {
    let document = scope.expected_document_id.as_str();
    let mut current = read_version(db, id)?;
    let metadata: serde_json::Value =
        serde_json::from_str(&current.metadata).map_err(|e| e.to_string())?;
    if metadata["kind"] == "edit" && metadata["sealed"] != true {
        return Err("CONTENT_HISTORY_PENDING: 历史版本尚未封口".into());
    }
    if current.document_id != document {
        return Err("CONTENT_SOURCE_CONFLICT: 原历史属于其他正文".into());
    }
    if current.retired == 1 && current.state.is_none() {
        return Ok(vec![current]);
    }
    let mut seen = HashSet::new();
    let mut result = Vec::new();
    let mut total = 0;
    loop {
        if current.document_id != document
            || !seen.insert(current.id.clone())
            || current.state.is_none()
        {
            return Err("HISTORY_DEPENDENCY_MISSING: 历史链不完整或循环，原材料保留".into());
        }
        total += current.state_length;
        if total > 64 * 1024 * 1024 || result.len() >= 8192 {
            return Err("CONTENT_HISTORY_CAPACITY: 历史资源回放超过预算".into());
        }
        let complete = current.checkpoint == 1
            && (!scope.include_baseline
                || serde_json::from_str::<serde_json::Value>(&current.metadata)
                    .map_err(|e| e.to_string())?["kind"]
                    == "baseline");
        let previous = current.previous_id.clone();
        result.push(current);
        if complete {
            break;
        }
        current = read_version(
            db,
            &previous.ok_or("HISTORY_DEPENDENCY_MISSING: 原历史缺少检查点")?,
        )?;
    }
    // 版本键不能判断 Yjs 身份，只有回放器确认需要旧身份旁证后才扩展读取。
    if scope.include_baseline {
        let base = result.last().ok_or("HISTORY_DEPENDENCY_MISSING")?;
        if let Some(original) = mobile_baseline_proof(db, base)? {
            if result.len() >= 8192 || total + original.state_length > 64 * 1024 * 1024 {
                return Err("CONTENT_HISTORY_CAPACITY: 历史资源回放超过预算".into());
            }
            result.push(original);
        }
    }
    result.reverse();
    Ok(result)
}

pub(crate) fn version_candidate(
    db: &Connection,
    request: &HistoryResourceScope,
    id: &str,
) -> Result<HistoryResourceCandidate, String> {
    scope(db, request)?;
    Ok(HistoryResourceCandidate {
        phase: "pending",
        ready: false,
        chain: chain(db, id, request)?,
        resource_target: None,
    })
}

pub(crate) fn verify_basis(db: &Connection, request: &HistoryResourceCommit) -> Result<(), String> {
    scope(db, &request.scope)?;
    if request.chain.is_empty() || request.chain.len() > 8192 {
        return Err("CONTENT_HISTORY_INVALID: 历史依据超过预算".into());
    }
    let actual = chain(db, &request.version_id, &request.scope)?;
    if actual.len() != request.chain.len() {
        return Err("CONTENT_HISTORY_CONFLICT: 历史依据已变化".into());
    }
    for (version, proof) in actual.iter().zip(&request.chain) {
        if version.id != proof.id || version.payload_hash()? != proof.payload_hash {
            return Err("CONTENT_HISTORY_CONFLICT: 历史依据已变化".into());
        }
    }
    let target = actual
        .last()
        .ok_or("CONTENT_HISTORY_CONFLICT: 历史依据缺失")?;
    if target.payload_hash()? != request.value.payload_hash {
        return Err("CONTENT_HISTORY_CONFLICT: 清单原载荷不一致".into());
    }
    if request.value.state_hash.is_none() || !request.value.unresolved.is_empty() {
        return Err(
            "HISTORY_RESOURCE_UNAVAILABLE: 部分附件没有可验证的历史副本，原正文保留".into(),
        );
    }
    let saved: Option<String> = db
        .query_row(
            "SELECT data FROM content_history_resources WHERE version_id=?1",
            [&request.version_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if let Some(raw) = saved {
        let value: HistoryResourceSet = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
        if value != request.value {
            return Err("CONTENT_HISTORY_CONFLICT: 历史资源清单与回放不一致".into());
        }
    }
    for id in &request.value.resources {
        let raw: Option<String> = db
            .query_row(
                "SELECT manifest FROM resource_blobs WHERE id=?1",
                [id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if let Some(raw) = raw {
            if crate::replica_resource_files::unavailable(&raw, id)? {
                return Err(
                    "HISTORY_RESOURCE_UNAVAILABLE: 部分附件没有可验证的历史副本，原正文保留".into(),
                );
            }
        }
        if !db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM resource_blobs WHERE id=?1)",
                [id],
                |row| row.get::<_, bool>(0),
            )
            .map_err(|e| e.to_string())?
        {
            return Err("RESOURCE_PENDING: 历史资源清单尚未接收".into());
        }
    }
    Ok(())
}

// 同一版本可在本机退役并裁剪载荷，分页和回放必须使用同一等待依据。
pub(crate) fn next_resource_target(
    db: &Connection,
    document: &str,
) -> rusqlite::Result<Option<(String, String)>> {
    db.query_row(
        "SELECT v.id,v.retired,v.state IS NULL FROM content_history_versions v
         LEFT JOIN content_history_resources r ON r.version_id=v.id
         WHERE v.document_id=?1 AND r.version_id IS NULL
           AND (json_extract(v.metadata,'$.kind')!='edit' OR json_extract(v.metadata,'$.sealed')=1)
         ORDER BY v.sequence,v.id LIMIT 1",
        [document],
        |row| {
            let id: String = row.get(0)?;
            let retired: bool = row.get(1)?;
            let empty: bool = row.get(2)?;
            let stamp =
                crate::chunked_sync::hash(json!([id, retired, empty]).to_string().as_bytes());
            Ok((id, stamp))
        },
    )
    .optional()
}

pub(crate) fn read_candidate(
    db: &mut Connection,
    request: &HistoryResourceScope,
) -> Result<HistoryResourceCandidate, String> {
    let tx = db.transaction().map_err(|e| e.to_string())?;
    scope(&tx, request)?;
    if !crate::database::capture::replica_writes_allowed(
        &tx,
        crate::history_archive::CAPTURE_TABLES,
    )? {
        return Ok(HistoryResourceCandidate {
            phase: "migration-required",
            ready: false,
            chain: vec![],
            resource_target: None,
        });
    }
    if let Some((id, target)) =
        next_resource_target(&tx, &request.expected_document_id).map_err(|e| e.to_string())?
    {
        let versions = chain(&tx, &id, request).map_err(|error| {
            // 读取后续版本也可能在返回候选前失败。
            format!("{error} [target={target}]")
        })?;
        return Ok(HistoryResourceCandidate {
            phase: "pending",
            ready: false,
            chain: versions,
            resource_target: Some(target),
        });
    }
    let missing: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM content_history_versions v LEFT JOIN content_history_resources r ON r.version_id=v.id WHERE v.document_id=?1 AND r.version_id IS NULL)",[&request.expected_document_id],|row|row.get(0)).map_err(|e|e.to_string())?;
    Ok(HistoryResourceCandidate {
        phase: if missing { "pending" } else { "prepared" },
        ready: !missing,
        chain: vec![],
        resource_target: None,
    })
}

pub(crate) fn commit(db: &mut Connection, request: &HistoryResourceCommit) -> Result<(), String> {
    let sha = |value: &str| {
        value.len() == 64
            && value
                .bytes()
                .all(|v| v.is_ascii_digit() || (b'a'..=b'f').contains(&v))
    };
    let ordered =
        |values: &[String]| values.iter().all(|v| sha(v)) && values.windows(2).all(|v| v[0] < v[1]);
    if request.chain.is_empty()
        || request.chain.len() > 8192
        || request.version_id.len() > 2048
        || !sha(&request.value.payload_hash)
        || request.value.state_hash.as_deref().is_some_and(|v| !sha(v))
        || !ordered(&request.value.resources)
        || !ordered(&request.value.unresolved)
        || serde_json::to_vec(&request.value)
            .map_err(|e| e.to_string())?
            .len()
            > 64 * 1024 * 1024
    {
        return Err("CONTENT_HISTORY_INVALID: 历史资源清单或前缀无效".into());
    }
    let tx =
        crate::database::capture::transaction_with_behavior(db, TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
    scope(&tx, &request.scope)?;
    if !crate::database::capture::replica_writes_allowed(
        &tx,
        crate::history_archive::CAPTURE_TABLES,
    )? {
        return Err("CONTENT_HISTORY_MIGRATION_REQUIRED: 旧复制日志未完成迁移".into());
    }
    let actual = chain(&tx, &request.version_id, &request.scope)?;
    if actual.len() != request.chain.len() {
        return Err("CONTENT_HISTORY_CONFLICT: 历史链在计算期间已变化".into());
    }
    for (version, proof) in actual.iter().zip(&request.chain) {
        if version.id != proof.id || version.payload_hash()? != proof.payload_hash {
            return Err("CONTENT_HISTORY_CONFLICT: 历史载荷在计算期间已变化，原件保留".into());
        }
    }
    let target = actual
        .last()
        .ok_or("CONTENT_HISTORY_CONFLICT: 历史链为空")?;
    if target.payload_hash()? != request.value.payload_hash
        || ((target.state.is_none()) != request.value.state_hash.is_none())
    {
        return Err("CONTENT_HISTORY_CONFLICT: 清单绑定的原载荷不一致".into());
    }
    if let Some(proof) = actual.first().filter(|version| version.from_original) {
        let state = STANDARD
            .decode(proof.state.as_deref().ok_or("HISTORY_DEPENDENCY_MISSING")?)
            .map_err(|e| e.to_string())?;
        tx.execute("INSERT INTO content_history_versions(id,document_id,version_key,checkpoint,metadata,state)
            VALUES(?1,?2,?3,1,?4,?5)",
            params![proof.id,proof.document_id,proof.version_key,proof.metadata,state]).map_err(|e|e.to_string())?;
    }
    for id in &request.value.resources {
        if !tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM resource_blobs WHERE id=?1)",
                [id],
                |row| row.get::<_, bool>(0),
            )
            .map_err(|e| e.to_string())?
        {
            tx.rollback().map_err(|e| e.to_string())?;
            return Err(format!(
                "CONTENT_HISTORY_PENDING:{id}: 资源清单缺失，原历史保留"
            ));
        }
    }
    let saved: Option<String> = tx
        .query_row(
            "SELECT data FROM content_history_resources WHERE version_id=?1",
            [&request.version_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if let Some(saved) = saved {
        let saved: HistoryResourceSet = serde_json::from_str(&saved).map_err(|e| e.to_string())?;
        if saved != request.value {
            return Err("CONTENT_HISTORY_CONFLICT: 同一历史版本的清单矛盾".into());
        }
    } else {
        let value = serde_json::to_value(&request.value).map_err(|e| e.to_string())?;
        tx.execute(
            "INSERT INTO content_history_resources(version_id,data)VALUES(?1,?2)",
            params![request.version_id, value.to_string()],
        )
        .map_err(|e| e.to_string())?;
    }
    tx.commit().map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn read_content_history_resources(
    app: AppHandle,
    payload: HistoryResourceScope,
) -> Result<HistoryResourceCandidate, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut db = crate::database::open_active_database(&app)?;
        if db.database_name() != payload.expected_database_name {
            return Err("DATABASE_REPLACED: 历史资源资料库已切换".into());
        }
        read_candidate(&mut db, &payload)
    })
    .await
    .map_err(|_| "CONTENT_PREPARATION_FAILED: 历史准备任务中断".to_owned())?
}

#[tauri::command]
pub async fn commit_content_history_resources(
    app: AppHandle,
    payload: HistoryResourceCommit,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut db = crate::database::open_active_database(&app)?;
        if db.database_name() != payload.scope.expected_database_name {
            return Err("DATABASE_REPLACED: 历史资源资料库已切换".into());
        }
        commit(&mut db, &payload)
    })
    .await
    .map_err(|_| "CONTENT_PREPARATION_FAILED: 历史准备任务中断".to_owned())?
}

#[path = "history_recovery.rs"]
pub(crate) mod recovery;

#[cfg(test)]
#[path = "history_resources_tests.rs"]
mod tests;
