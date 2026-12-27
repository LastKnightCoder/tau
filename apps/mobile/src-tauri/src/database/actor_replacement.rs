use super::{
    capture,
    capture_exchange::CaptureScope,
    replica_commit,
    replica_library::{self, ReplicaLibraryRequest},
};
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
#[cfg(test)]
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::{
    fs,
    path::Path,
    sync::{atomic::AtomicBool, Mutex},
};
use tauri::{AppHandle, Emitter, WebviewWindow};

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ActorReplacement {
    format: String,
    version: u8,
    source_id: String,
    generation: String,
    epoch: String,
    previous_actor: String,
    actor: String,
    retirement: String,
    id: String,
    phase: String,
}
#[cfg(test)]
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ActorReplacementRequest {
    scope: CaptureScope,
    intent: ActorReplacement,
    expected: String,
}
// 退役载荷只有标量；字段顺序保持规范JSON键序，避免依赖Map的序列化配置。
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Retirement {
    actor: String,
    epoch: String,
    format: String,
    issuer: String,
    kind: String,
    sequence: String,
    source: String,
    updated_at: u64,
    version: u8,
}
fn invalid() -> String {
    "REPLICA_ACTOR_REPLACEMENT_INVALID: 重新加入身份或退役原件不符，原材料保留".into()
}
fn identifier(value: &str) -> bool {
    !value.is_empty() && value.len() <= 256 && !value.contains('\0')
}
fn verify_retirement(
    db: &Connection,
    digest: &str,
    source: &str,
    epoch: &str,
    actor: &str,
) -> Result<(), String> {
    let saved = db.query_row("SELECT payload,status,actor_id,issuer_id,sequence,kind,published FROM replica_peer_records WHERE digest=?1",[digest],|row|Ok((row.get::<_,Vec<u8>>(0)?,row.get::<_,String>(1)?,row.get::<_,String>(2)?,row.get::<_,String>(3)?,row.get::<_,i64>(4)?,row.get::<_,String>(5)?,row.get::<_,i64>(6)?))).optional().map_err(|_|invalid())?.ok_or_else(invalid)?;
    let record: Retirement = serde_json::from_slice(&saved.0).map_err(|_| invalid())?;
    let sequence = record.sequence.parse::<i64>().map_err(|_| invalid())?;
    if saved.1 != "known"
        || saved.6 != 1
        || record.format != "tau-replica-peer"
        || record.version != 1
        || record.kind != "retirement"
        || record.source != source
        || record.epoch != epoch
        || record.actor != actor
        || !identifier(&record.issuer)
        || record.issuer.contains('#')
        || sequence < 1
        || sequence.to_string() != record.sequence
        || record.updated_at > 9_007_199_254_740_991
        || saved.2 != record.actor
        || saved.3 != record.issuer
        || saved.4 != sequence
        || saved.5 != record.kind
        || format!("{:x}", Sha256::digest(&saved.0)) != digest
        || serde_json::to_vec(&record).map_err(|_| invalid())? != saved.0
    {
        return Err(invalid());
    }
    Ok(())
}

#[cfg(test)]
fn rebind_profile_path(
    db: &Connection,
    request: &ActorReplacementRequest,
    current: &str,
) -> Result<(), String> {
    let raw: Option<String> = db
        .query_row(
            "SELECT value FROM schema_meta WHERE key='replica:profile-path'",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|_| invalid())?;
    let Some(raw) = raw else { return Ok(()) };
    if raw.len() > 65536 {
        return Err(invalid());
    }
    let mut path: Value = serde_json::from_str(&raw).map_err(|_| invalid())?;
    let intent = &request.intent;
    let fields = [
        "version",
        "sourceId",
        "generation",
        "epoch",
        "actor",
        "steps",
    ];
    let object = path.as_object().ok_or_else(invalid)?;
    if object.len() != fields.len()
        || fields.iter().any(|key| !object.contains_key(*key))
        || path["version"] != 1
        || path["sourceId"] != intent.source_id
        || path["generation"] != intent.generation
        || path["epoch"] != intent.epoch
        || path["actor"] != current
    {
        return Err(invalid());
    }
    let steps = path["steps"]
        .as_array()
        .filter(|steps| !steps.is_empty())
        .ok_or_else(invalid)?;
    let mut revision = 0;
    let mut hashes = std::collections::HashSet::new();
    for step in steps {
        let object = step
            .as_object()
            .filter(|value| value.len() == 2)
            .ok_or_else(invalid)?;
        let next = object
            .get("schemaRevision")
            .and_then(Value::as_u64)
            .filter(|value| *value > revision && *value <= 9_007_199_254_740_991)
            .ok_or_else(invalid)?;
        let hash = object
            .get("profile")
            .and_then(Value::as_str)
            .filter(|value| {
                value.len() == 64
                    && value
                        .bytes()
                        .all(|v| v.is_ascii_digit() || (b'a'..=b'f').contains(&v))
            })
            .ok_or_else(invalid)?;
        if !hashes.insert(hash) {
            return Err(invalid());
        }
        revision = next;
    }
    if steps.last().and_then(|step| step["profile"].as_str())
        != Some(request.scope.configuration.profile_hash.as_str())
    {
        return Err(invalid());
    }
    if current != intent.actor {
        path["actor"] = Value::String(intent.actor.clone());
        db.execute(
            "UPDATE schema_meta SET value=?1 WHERE key='replica:profile-path'",
            [serde_json::to_string(&path).map_err(|_| invalid())?],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActorObservation {
    actor: String,
    stamp: String,
    retirement: Option<String>,
    retry: bool,
}
pub(super) fn retirement_digest(
    db: &Connection,
    cfg: &capture::CaptureConfiguration,
) -> Result<Option<String>, String> {
    let digest: Option<String> = db
        .query_row(
            "SELECT digest FROM replica_peer_records WHERE actor_id=?1 AND kind='retirement' AND status='known' AND published=1 ORDER BY issuer_id,sequence,digest LIMIT 1",
            [&cfg.actor],
            |row| row.get(0),
        )
        .optional()
        .map_err(|_| invalid())?;
    if let Some(ref digest) = digest {
        verify_retirement(db, digest, &cfg.source_id, &cfg.epoch, &cfg.actor)?;
    }
    Ok(digest)
}

pub(crate) fn observe(db: &Connection, scope: &CaptureScope) -> Result<ActorObservation, String> {
    let tx =
        Transaction::new_unchecked(db, TransactionBehavior::Deferred).map_err(|e| e.to_string())?;
    capture::verify_configuration(&tx, &scope.configuration)?;
    let cfg = &scope.configuration;
    let valid:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM replica_state WHERE id='main' AND source_id=?1 AND epoch=?2 AND actor_id=?3 AND profile_hash=?4)",params![cfg.source_id,cfg.epoch,cfg.actor,cfg.profile_hash],|row|row.get(0)).map_err(|_|invalid())?;
    if !valid {
        return Err(invalid());
    }
    let digest = retirement_digest(&tx, cfg)?;
    Ok(ActorObservation {
        actor: cfg.actor.clone(),
        stamp: replica_commit::token(&tx)?,
        retirement: digest,
        retry: false,
    })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ObserveRequest {
    scope: CaptureScope,
    candidate: ReplicaLibraryRequest,
}

fn stage_name(generation: &str) -> String {
    format!("rejoin-{:x}.json", Sha256::digest(generation.as_bytes()))
}

// 同一旧代次复用一个下载槽。先移走已经验明归属的目录，断电后仍可继续回收。
pub(crate) fn stage(
    root: &Path,
    generation: &str,
    next: &ReplicaLibraryRequest,
) -> Result<bool, String> {
    let directory = root.join("replica-candidates");
    replica_library::directory(&directory)?;
    let key = stage_name(generation);
    let marker = directory.join(&key);
    let path = replica_library::candidate_path(root, next)?;
    if next.name != format!("rejoin-{}.db", next.id) || next.id == generation {
        return Err(invalid());
    }
    let _owner = super::replica_library_lock::acquire_candidate(root, next)?;
    super::replica_library_publication::assert_candidate_unpublished(root, next)?;
    let retry = marker.try_exists().map_err(|e| e.to_string())?;
    if retry {
        let previous: ReplicaLibraryRequest =
            serde_json::from_slice(&fs::read(&marker).map_err(|e| e.to_string())?)
                .map_err(|_| invalid())?;
        if previous.id != next.id || previous.name != next.name {
            return Err(invalid());
        }
        let trash = directory.join(format!(".{key}.discard"));
        if trash.try_exists().map_err(|e| e.to_string())? {
            fs::remove_dir_all(&trash).map_err(|e| e.to_string())?;
        }
        if path.try_exists().map_err(|e| e.to_string())? {
            if !fs::symlink_metadata(&path).map_err(|_| invalid())?.is_dir() {
                return Err(invalid());
            }
            if path
                .join("candidate.json")
                .try_exists()
                .map_err(|e| e.to_string())?
            {
                replica_library::verify_candidate(&path, &previous)?;
            } else {
                // 创建目录到写入身份之间可能断电。仅允许未完成的认领临时文件。
                for entry in fs::read_dir(&path).map_err(|e| e.to_string())? {
                    let entry = entry.map_err(|e| e.to_string())?;
                    if !entry.file_type().map_err(|_| invalid())?.is_file()
                        || !entry
                            .file_name()
                            .to_str()
                            .and_then(|v| v.strip_suffix(".tmp"))
                            .is_some_and(|v| uuid::Uuid::parse_str(v).is_ok())
                    {
                        return Err(invalid());
                    }
                }
            }
            fs::rename(&path, &trash).map_err(|e| e.to_string())?;
            replica_library::sync_directory(&directory)?;
            fs::remove_dir_all(trash).map_err(|e| e.to_string())?;
        }
        if previous == *next {
            return Ok(true);
        }
    } else if path.try_exists().map_err(|e| e.to_string())? {
        return Err(invalid());
    }
    let temporary = format!("{key}.next");
    if directory
        .join(&temporary)
        .try_exists()
        .map_err(|e| e.to_string())?
    {
        fs::remove_file(directory.join(&temporary)).map_err(|e| e.to_string())?;
    }
    replica_library::claim_file(
        &directory,
        &temporary,
        &serde_json::to_vec(next).map_err(|_| invalid())?,
    )?;
    fs::rename(directory.join(temporary), marker).map_err(|e| e.to_string())?;
    replica_library::sync_directory(&directory)?;
    Ok(retry)
}

#[tauri::command]
pub async fn replica_actor_observe(
    app: AppHandle,
    window: WebviewWindow,
    payload: ObserveRequest,
) -> Result<ActorObservation, String> {
    crate::plugin_transport::window_allowed(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let lock = crate::collaboration::CACHE_WRITE_LOCK
            .lock()
            .map_err(|_| changed())?;
        let cache = crate::collaboration::session_store(&app)?;
        let stamp = replica_commit::token(&cache)?;
        let db = super::schema::open_active_replica_database(&app)?;
        if db.database_name() != payload.scope.database {
            return Err("DATABASE_REPLACED".into());
        }
        let mut observation = observe(&db, &payload.scope)?;
        drop(lock);
        observation.retry = stage(
            &crate::setting::resolve_app_dir(&app)?,
            &payload.scope.configuration.generation,
            &payload.candidate,
        )?;
        *CACHE.lock().map_err(|_| changed())? = Some(CacheObservation {
            candidate: payload.candidate,
            expected: observation.stamp.clone(),
            cache,
            stamp,
        });
        Ok(observation)
    })
    .await
    .map_err(|e| e.to_string())?
}
#[cfg(test)]
pub(crate) fn replace_at_epoch(
    db: &Connection,
    request: &ActorReplacementRequest,
    protocol_epoch: u64,
) -> Result<Option<String>, String> {
    if protocol_epoch < 1 {
        return Err("REPLICA_PROTOCOL_EPOCH_REQUIRED".into());
    }
    let intent = &request.intent;
    let configuration = &request.scope.configuration;
    if intent.format != "tau-replica-actor-replacement"
        || intent.version != 1
        || !["pending", "complete"].contains(&intent.phase.as_str())
        || [
            &intent.source_id,
            &intent.generation,
            &intent.epoch,
            &intent.previous_actor,
            &intent.actor,
            &intent.id,
        ]
        .iter()
        .any(|value| !identifier(value))
        || intent.previous_actor == intent.actor
        || intent.previous_actor.contains('#')
        || intent.actor.contains('#')
        || intent.retirement.len() != 64
        || !intent
            .retirement
            .bytes()
            .all(|v| v.is_ascii_digit() || (b'a'..=b'f').contains(&v))
        || intent.source_id != configuration.source_id
        || intent.generation != configuration.generation
        || intent.epoch != configuration.epoch
        || ![intent.previous_actor.as_str(), intent.actor.as_str()]
            .contains(&configuration.actor.as_str())
    {
        return Err(invalid());
    }
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let state=tx.query_row("SELECT source_id,epoch,profile_hash,actor_id,revision FROM replica_state WHERE id='main'",[],|row|Ok((row.get::<_,String>(0)?,row.get::<_,String>(1)?,row.get::<_,String>(2)?,row.get::<_,String>(3)?,row.get::<_,i64>(4)?))).map_err(|_|invalid())?;
    if state.0 != intent.source_id
        || state.1 != intent.epoch
        || state.2 != configuration.profile_hash
        || ![intent.previous_actor.as_str(), intent.actor.as_str()].contains(&state.3.as_str())
    {
        return Err(invalid());
    }
    let mut current = configuration.clone();
    current.actor = state.3.clone();
    capture::verify_configuration(&tx, &current)?;
    verify_retirement(
        &tx,
        &intent.retirement,
        &intent.source_id,
        &intent.epoch,
        &intent.previous_actor,
    )?;
    if state.3 == intent.actor {
        rebind_profile_path(&tx, request, &state.3)?;
        return Ok(Some(replica_commit::token(&tx)?));
    }
    if replica_commit::token(&tx)? != request.expected {
        return Ok(None);
    }
    let pending:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM replica_capture_batches) OR EXISTS(SELECT 1 FROM replica_capture_parts) OR EXISTS(SELECT 1 FROM replica_publication_pending)",[],|row|row.get(0)).map_err(|e|e.to_string())?;
    if pending {
        return Err("REPLICA_ACTOR_REPLACEMENT_WAITING: 原增量尚未封口，原配置和队列保留".into());
    }
    let occupied:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM replica_events WHERE actor=?1) OR EXISTS(SELECT 1 FROM replica_peer_records WHERE actor_id=?1 OR issuer_id=?1)",[&intent.actor],|row|row.get(0)).map_err(|e|e.to_string())?;
    if occupied {
        return Err(invalid());
    }
    let revision = state.4.checked_add(1).ok_or("REPLICA_CAPACITY")?;
    rebind_profile_path(&tx, request, &state.3)?;
    current.actor = intent.actor.clone();
    tx.execute(
        "UPDATE replica_state SET actor_id=?1,next_sequence=0,revision=?2 WHERE id='main'",
        params![intent.actor, revision],
    )
    .map_err(|e| e.to_string())?;
    tx.execute(
        "UPDATE replica_capture_state SET configuration=?1 WHERE id='main'",
        [serde_json::to_string(&current).map_err(|_| invalid())?],
    )
    .map_err(|e| e.to_string())?;
    let token = replica_commit::token(&tx)?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(Some(token))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Retired {
    actor: String,
    digest: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ActorInstallRequest {
    scope: CaptureScope,
    expected: String,
    retired: Retired,
    archive: Option<ArchivePin>,
    intent: Option<ActorReplacement>,
    candidate: ReplicaLibraryRequest,
    configuration: capture::CaptureConfiguration,
}

fn changed() -> String {
    "REPLICA_ACTOR_REPLACEMENT_WAITING: 原资料库已变化，请停止编辑后重新配对".into()
}

fn checkpoint_id(db: &Connection) -> Result<String, String> {
    let id:String = db.query_row(
        "SELECT json_extract(CAST(checkpoint AS TEXT),'$.id') FROM replica_state WHERE id='main'",
        [], |row|row.get(0)
    ).map_err(|_| invalid())?;
    if !identifier(&id) {
        return Err(invalid());
    }
    Ok(id)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ArchivePin {
    pub(super) target: String,
    pub(super) root: String,
    pub(super) checkpoint: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WatermarkPacket {
    format: String,
    version: u8,
    kind: String,
    source: String,
    epoch: String,
    issuer: String,
    actor: String,
    sequence: String,
    updated_at: u64,
    name: String,
    profile: String,
    checkpoint: String,
    schema_revision: u64,
    protocol_epoch: u64,
    applied: BTreeMap<String, String>,
    settled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    rollup: Option<String>,
}

struct Watermark {
    sequence: i64,
    protocol: u64,
    settled: bool,
    applied: BTreeMap<String, i64>,
}

fn hash_text(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

fn watermark(
    row: &rusqlite::Row,
    issuer: &str,
    source: &str,
    epoch: &str,
    checkpoint: &str,
) -> Result<Watermark, String> {
    let bytes: Vec<u8> = row.get("payload").map_err(|_| invalid())?;
    let digest: String = row.get("digest").map_err(|_| invalid())?;
    let sequence: i64 = row.get("sequence").map_err(|_| invalid())?;
    if bytes.len() > 1024 * 1024 || format!("{:x}", Sha256::digest(&bytes)) != digest {
        return Err(invalid());
    }
    let record: WatermarkPacket = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
    let safe = 1..=9_007_199_254_740_991;
    let valid_actor =
        |id: &str| !id.is_empty() && !id.contains(['#', '\0']) && id.encode_utf16().count() <= 4096;
    let value = serde_json::to_value(&record).map_err(|_| invalid())?;
    if super::replica_json::canonical_bytes(&value)? != bytes
        || record.format != "tau-replica-peer"
        || record.version != 1
        || record.kind != "watermark"
        || record.source != source
        || record.epoch != epoch
        || record.checkpoint != checkpoint
        || record.issuer != issuer
        || record.actor != issuer
        || !valid_actor(issuer)
        || row.get::<_, String>("actor_id").map_err(|_| invalid())? != issuer
        || row.get::<_, String>("kind").map_err(|_| invalid())? != record.kind
        || sequence < 1
        || record.sequence != sequence.to_string()
        || !safe.contains(&record.protocol_epoch)
        || !safe.contains(&record.schema_revision)
        || record.updated_at > 9_007_199_254_740_991
        || !hash_text(&record.profile)
        || record.rollup.is_some_and(|hash| !hash_text(&hash))
        || !identifier(&record.name)
    {
        return Err(invalid());
    }
    let mut applied = BTreeMap::new();
    for (actor, text) in record.applied {
        let n = text.parse::<i64>().map_err(|_| invalid())?;
        if !valid_actor(&actor) || n < 0 || n.to_string() != text {
            return Err(invalid());
        }
        applied.insert(actor, n);
    }
    Ok(Watermark {
        sequence,
        protocol: record.protocol_epoch,
        settled: record.settled,
        applied,
    })
}

fn verify_issuer(previous: &Connection, incoming: &Connection, issuer: &str) -> Result<(), String> {
    for db in [previous, incoming] {
        if db
            .prepare(
                "SELECT 1 FROM replica_peer_records WHERE issuer_id=?1 AND status='known'
            GROUP BY sequence HAVING COUNT(*)>1 LIMIT 1",
            )
            .map_err(|_| invalid())?
            .exists([issuer])
            .map_err(|_| invalid())?
        {
            return Err(invalid());
        }
    }
    // 两库各自无分叉时，仍可能在相同的签发序号上保留不同原件。
    let mut conflict = incoming
        .prepare(
            "SELECT 1 FROM replica_peer_records
        WHERE issuer_id=?1 AND status='known' AND sequence=?2 AND digest<>?3",
        )
        .map_err(|_| invalid())?;
    let mut history = previous
        .prepare(
            "SELECT sequence,digest FROM replica_peer_records
        WHERE issuer_id=?1 AND status='known'",
        )
        .map_err(|_| invalid())?;
    let mut records = history.query([issuer]).map_err(|_| invalid())?;
    while let Some(row) = records.next().map_err(|_| invalid())? {
        let sequence: i64 = row.get(0).map_err(|_| invalid())?;
        let digest: String = row.get(1).map_err(|_| invalid())?;
        if conflict
            .exists(params![issuer, sequence, digest])
            .map_err(|_| invalid())?
        {
            return Err(invalid());
        }
    }
    Ok(())
}

pub(super) fn verify_confirmed_peers(
    previous: &Connection,
    incoming: &Connection,
    archive: Option<&ArchivePin>,
) -> Result<(), String> {
    let waiting = || "REPLICA_ACTOR_REPLACEMENT_WAITING: 云端缺少本机已确认的设备记录".to_string();
    let mut records = previous
        .prepare("SELECT * FROM replica_peer_records WHERE status='known' AND published=1")
        .map_err(|e| e.to_string())?;
    let mut present = incoming
        .prepare(
            "SELECT 1 FROM replica_peer_records WHERE digest=?1 AND status='known' AND published=1",
        )
        .map_err(|e| e.to_string())?;
    let mut latest = incoming
        .prepare(
            "SELECT * FROM replica_peer_records WHERE status='known' AND issuer_id=?1
         AND kind='watermark' AND published=1
         AND json_extract(CAST(payload AS TEXT),'$.settled')=1 ORDER BY sequence DESC LIMIT 1",
        )
        .map_err(|_| invalid())?;
    let mut successors = BTreeMap::new();
    let mut rows = records.query([]).map_err(|e| e.to_string())?;
    let mut scope = None;
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let digest: String = row.get("digest").map_err(|_| invalid())?;
        if present.exists([digest]).map_err(|e| e.to_string())? {
            continue;
        }
        let pin = archive.ok_or_else(waiting)?;
        if scope.is_none() {
            let identity = |db: &Connection| {
                db.query_row(
                    "SELECT source_id,epoch FROM replica_state WHERE id='main'",
                    [],
                    |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
                )
                .map_err(|_| invalid())
            };
            let current = identity(previous)?;
            let matched: bool = incoming
                .query_row(
                    "SELECT json_extract(CAST(checkpoint AS TEXT),'$.archive.root')=?1
                 AND json_extract(CAST(checkpoint AS TEXT),'$.archive.target')=?2
                 FROM replica_state WHERE id='main'",
                    params![pin.root, pin.target],
                    |r| r.get(0),
                )
                .map_err(|_| invalid())?;
            if !matched
                || !hash_text(&pin.root)
                || !hash_text(&pin.target)
                || current != identity(incoming)?
                || checkpoint_id(previous)? != pin.checkpoint
                || checkpoint_id(incoming)? != pin.checkpoint
                || !super::replica_reference_storage::archived(incoming)?
            {
                return Err(waiting());
            }
            scope = Some(current);
        }
        let (source, epoch) = scope.as_ref().ok_or_else(invalid)?;
        let issuer: String = row.get("issuer_id").map_err(|_| invalid())?;
        let old = watermark(row, &issuer, source, epoch, &pin.checkpoint)?;
        let next = match successors.entry(issuer.clone()) {
            std::collections::btree_map::Entry::Occupied(entry) => entry.into_mut(),
            std::collections::btree_map::Entry::Vacant(entry) => {
                verify_issuer(previous, incoming, &issuer)?;
                let mut found = latest.query([&issuer]).map_err(|_| invalid())?;
                entry.insert(watermark(
                    found.next().map_err(|_| invalid())?.ok_or_else(waiting)?,
                    &issuer,
                    source,
                    epoch,
                    &pin.checkpoint,
                )?)
            }
        };
        if !next.settled
            || next.sequence <= old.sequence
            || next.protocol != old.protocol
            || old
                .applied
                .iter()
                .any(|(id, seq)| next.applied.get(id).copied().unwrap_or(0) < *seq)
        {
            return Err(waiting());
        }
    }
    Ok(())
}

pub(crate) fn install(
    root: &Path,
    db: &Connection,
    request: &ActorInstallRequest,
) -> Result<(), String> {
    let old = &request.scope.configuration;
    let next = &request.configuration;
    let candidate = &request.candidate;
    let retired = &request.retired;
    let name = &request.scope.database;
    // 白板的本机草稿和房间绑定按重配代次分区，不能把候选装入旧库的默认分区。
    if !candidate.id.starts_with("rejoin-")
        || next.generation != candidate.id
        || next.generation == old.generation
        || next.actor == old.actor
        || next.actor == retired.actor
        || next.epoch != old.epoch
        || next.source_id != old.source_id
        || next.profile_hash != old.profile_hash
        || candidate.name == *name
        || candidate.name != format!("rejoin-{}.db", candidate.id)
    {
        return Err(invalid());
    }
    if let Some(intent) = &request.intent {
        if intent.format != "tau-replica-actor-replacement"
            || intent.version != 1
            || intent.phase != "pending"
            || !identifier(&intent.id)
            || intent.generation != old.generation
            || intent.source_id != old.source_id
            || intent.epoch != old.epoch
            || intent.previous_actor != retired.actor
            || intent.retirement != retired.digest
            || (old.actor != retired.actor && old.actor != intent.actor)
        {
            return Err(invalid());
        }
    } else if old.actor != retired.actor {
        return Err(invalid());
    }
    let store = crate::ai::store::Store {
        root: root.into(),
        database: name.clone(),
    };
    if store.has_pending_material()? {
        return Err("REPLICA_REJOIN_RECOVERY_REQUIRED: 请先恢复尚未写完的 AI 会话".into());
    }
    let _target = super::replica_library_lock::acquire(root, name)?;
    let _owner = super::replica_library_lock::acquire_candidate(root, candidate)?;
    let incoming = replica_library::open(root, candidate)?;
    super::replica_library_publication::mark_overwrite(root, name, &incoming)?;
    let cleanup = serde_json::to_string(&(name, candidate, &next.source_id, &old.generation))
        .map_err(|_| invalid())?;
    Connection::execute(&incoming, "INSERT OR REPLACE INTO schema_meta(key,value,updated_at) VALUES('replica:rejoin-cleanup',?1,0)", [cleanup]).map_err(|e|e.to_string())?;
    let source = incoming
        .unchecked_transaction()
        .map_err(|e| e.to_string())?;
    let scope = CaptureScope {
        database: candidate.name.clone(),
        configuration: next.clone(),
    };
    super::replica_exchange::validate_state(&source, &scope)?;
    verify_retirement(
        &source,
        &retired.digest,
        &next.source_id,
        &next.epoch,
        &retired.actor,
    )?;
    let fresh: bool = source
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM replica_state WHERE id='main' AND next_sequence=0)
        AND NOT EXISTS(SELECT 1 FROM replica_outbox)
        AND NOT EXISTS(SELECT 1 FROM replica_peer_records WHERE actor_id=?1 OR issuer_id=?1)
        AND EXISTS(SELECT 1 FROM library_identity WHERE id=1 AND source_id=?2)",
            params![next.actor, next.source_id],
            |row| row.get(0),
        )
        .map_err(|_| invalid())?;
    let integrity: String = source
        .pragma_query_value(None, "quick_check", |row| row.get(0))
        .map_err(|_| invalid())?;
    if !fresh || integrity != "ok" {
        return Err(invalid());
    }

    // 目标连接在检查事务和 backup 的写事务之间继续持有独占锁，退出时必须关闭。
    db.execute_batch("PRAGMA synchronous=FULL; PRAGMA locking_mode=EXCLUSIVE;")
        .map_err(|e| e.to_string())?;
    let old_tx = Transaction::new_unchecked(db, TransactionBehavior::Exclusive)
        .map_err(|e| e.to_string())?;
    if replica_commit::token(&old_tx)? != request.expected {
        return Err(changed());
    }
    super::replica_exchange::validate_identity(&old_tx, &request.scope)?;
    verify_retirement(
        &old_tx,
        &retired.digest,
        &old.source_id,
        &old.epoch,
        &retired.actor,
    )?;
    if checkpoint_id(&old_tx)? != checkpoint_id(&source)? {
        return Err(invalid());
    }
    verify_confirmed_peers(&old_tx, &source, request.archive.as_ref())?;
    old_tx.commit().map_err(|e| e.to_string())?;
    super::replica_snapshot::backup_database(&source, db, &AtomicBool::new(false))?;
    repair_cookie(db)
}

// SQLite backup 会推进目标文件的 schema_version。断电重开也须先恢复捕获见证。
fn repair_cookie(db: &Connection) -> Result<(), String> {
    db.execute("UPDATE replica_capture_state SET schema_cookie=(SELECT schema_version FROM pragma_schema_version) WHERE id='main' AND schema_cookie!=(SELECT schema_version FROM pragma_schema_version)",[]).map_err(|e|e.to_string())?;
    Ok(())
}

struct CacheObservation {
    expected: String,
    cache: Connection,
    stamp: String,
    candidate: ReplicaLibraryRequest,
}
static CACHE: Mutex<Option<CacheObservation>> = Mutex::new(None);

#[tauri::command]
pub async fn replica_actor_install(
    app: AppHandle,
    window: WebviewWindow,
    payload: ActorInstallRequest,
) -> Result<(), String> {
    crate::plugin_transport::window_allowed(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let name = &payload.scope.database;
        let root = crate::setting::resolve_app_dir(&app)?;
        let _ai = crate::ai::lifecycle::maintenance(name)?;
        crate::data_change_scope::invalidate(&root, name)?;
        crate::ai::lifecycle::invalidate_database(name);
        let result = crate::plugin_transport::replace_database(name, || {
            let _lock = crate::collaboration::CACHE_WRITE_LOCK
                .lock()
                .map_err(|_| changed())?;
            let cache = CACHE
                .lock()
                .map_err(|_| changed())?
                .take()
                .ok_or_else(changed)?;
            if cache.candidate != payload.candidate
                || cache.expected != payload.expected
                || replica_commit::token(&cache.cache)? != cache.stamp
            {
                return Err(changed());
            }
            // 旧缓存缺代次时不能证明其归属，不能让新库自动接纳旧草稿。
            let unresolved:bool = cache.cache.query_row(
                "SELECT EXISTS(
                    SELECT 1 FROM sessions s WHERE json_extract(metadata,'$.mode')='local'
                      AND json_extract(metadata,'$.source.librarySourceId')=?1
                      AND json_extract(metadata,'$.source.databaseName')=?2
                      AND json_extract(metadata,'$.source.generation') IS NULL
                      AND (json_extract(metadata,'$.pending')=1
                        OR EXISTS(SELECT 1 FROM input_drafts d WHERE d.document_id=s.id AND d.applied=0)
                        OR EXISTS(SELECT 1 FROM document_drafts d WHERE d.document_id=s.id AND d.applied=0))
                )", params![payload.scope.configuration.source_id, name], |row|row.get(0)
            ).map_err(|e|e.to_string())?;
            if unresolved { return Err("REPLICA_REJOIN_RECOVERY_REQUIRED: 请先恢复尚未处理的本机草稿".into()); }
            let db = super::schema::open_active_replica_database(&app)?;
            if db.database_name() != name {
                return Err("DATABASE_REPLACED".into());
            }
            let result = install(&root, &db, &payload);
            db.invalidate();
            result?;
            let installed = Connection::open_with_flags(
                crate::setting::resolve_database_path_at(&root, name)?,
                rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE,
            )
            .map_err(|e| e.to_string())?;
            finish(&app, name, &installed)
        });
        let _ = app.emit("plugin-workspace-reset", name);
        result
    })
    .await
    .map_err(|e| e.to_string())?
}

pub(super) fn finish(app: &AppHandle, name: &str, db: &Connection) -> Result<(), String> {
    static FINISH: Mutex<()> = Mutex::new(());
    let _finish = FINISH.lock().map_err(|_| changed())?;
    let marker: Option<String> = db
        .query_row(
            "SELECT value FROM schema_meta WHERE key='replica:rejoin-cleanup'",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let Some(marker) = marker else { return Ok(()) };
    let (database, candidate, source, previous): (String, ReplicaLibraryRequest, String, String) =
        serde_json::from_str(&marker).map_err(|_| invalid())?;
    let root = crate::setting::resolve_app_dir(app)?;
    let directory = replica_library::candidate_path(&root, &candidate)?;
    if name != database || candidate.name != format!("rejoin-{}.db", candidate.id) {
        return Err(invalid());
    }
    replica_library::verify_generation(db, &candidate.id)?;
    replica_library::verify_candidate(&directory, &candidate)?;
    let record = root.join("replica-candidates").join(stage_name(&previous));
    let saved: ReplicaLibraryRequest =
        serde_json::from_slice(&fs::read(&record).map_err(|_| invalid())?)
            .map_err(|_| invalid())?;
    if saved != candidate {
        return Err(invalid());
    }
    let source_id: String = db
        .query_row(
            "SELECT source_id FROM library_identity WHERE id=1",
            [],
            |row| row.get(0),
        )
        .map_err(|_| invalid())?;
    if source != source_id {
        return Err(invalid());
    }
    repair_cookie(db)?;
    let registered =
        crate::setting::get_database_items(&crate::setting::load_or_init_setting(app)?);
    crate::collaboration::release_rejoined_sessions(
        &crate::collaboration::session_store(app)?,
        name,
        &source,
        &previous,
        &registered,
    )?;
    let sessions = crate::ai::store::session_dir(&root, name)?;
    if sessions.exists() {
        std::fs::remove_dir_all(sessions).map_err(|e| e.to_string())?;
    }
    super::index_db::reset_index_database(app, name)?;
    db.execute(
        "DELETE FROM schema_meta WHERE key='replica:rejoin-cleanup' AND value=?1",
        [marker],
    )
    .map_err(|e| e.to_string())?;
    let _ = fs::remove_dir_all(directory);
    let _ = fs::remove_file(record);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture() -> (Connection, ActorReplacementRequest) {
        let mut db = Connection::open_in_memory().unwrap();
        db.execute_batch(include_str!(
            "../../../../../packages/db-schema/schema/main.sql"
        ))
        .unwrap();
        db.execute_batch("PRAGMA foreign_keys=ON;INSERT INTO library_identity VALUES(1,'source','base',NULL,1);INSERT INTO schema_meta VALUES('local_generation','generation',1);CREATE TABLE facts(id INTEGER PRIMARY KEY AUTOINCREMENT,label TEXT);INSERT INTO facts VALUES(1,'原件');CREATE TABLE fail_parent(id INTEGER PRIMARY KEY);CREATE TABLE fail_child(id INTEGER REFERENCES fail_parent(id) DEFERRABLE INITIALLY DEFERRED)").unwrap();
        let configuration = capture::CaptureConfiguration {
            source_id: "source".into(),
            generation: "generation".into(),
            epoch: "epoch".into(),
            actor: "old".into(),
            profile_hash: "a".repeat(64),
            tables: vec!["facts".into()],
        };
        capture::configure(&mut db, &configuration).unwrap();
        db.execute("INSERT INTO replica_state VALUES('main','source','epoch',?1,'old',2,9,3,x'00FF',x'00')",[&configuration.profile_hash]).unwrap();
        db.execute_batch("INSERT INTO replica_events(id,actor,sequence,lamport,payload)VALUES('old#1','old',1,8,x'0080FF');INSERT INTO replica_outbox VALUES('old#1')").unwrap();
        let raw = serde_json::to_vec(&Retirement {
            actor: "old".into(),
            epoch: "epoch".into(),
            format: "tau-replica-peer".into(),
            issuer: "other".into(),
            kind: "retirement".into(),
            sequence: "1".into(),
            source: "source".into(),
            updated_at: 1,
            version: 1,
        })
        .unwrap();
        let digest = format!("{:x}", Sha256::digest(&raw));
        db.execute(
            "INSERT INTO replica_peer_records VALUES(?1,?2,'known','old','other',1,'retirement',1)",
            params![digest, raw],
        )
        .unwrap();
        db.execute("INSERT INTO schema_meta(key,value,updated_at) VALUES('replica:profile-path',?1,0)",[serde_json::json!({"version":1,"sourceId":"source","generation":"generation","epoch":"epoch","actor":"old","steps":[{"schemaRevision":1,"profile":configuration.profile_hash}]}).to_string()]).unwrap();
        let expected = replica_commit::token(&db).unwrap();
        (
            db,
            ActorReplacementRequest {
                scope: CaptureScope {
                    database: "data".into(),
                    configuration,
                },
                intent: ActorReplacement {
                    format: "tau-replica-actor-replacement".into(),
                    version: 1,
                    source_id: "source".into(),
                    generation: "generation".into(),
                    epoch: "epoch".into(),
                    previous_actor: "old".into(),
                    actor: "new".into(),
                    retirement: digest,
                    id: "intent".into(),
                    phase: "pending".into(),
                },
                expected,
            },
        )
    }
    fn originals(db: &Connection) -> (Vec<u8>, Vec<u8>, String) {
        (
            db.query_row(
                "SELECT payload FROM replica_events WHERE id='old#1'",
                [],
                |r| r.get(0),
            )
            .unwrap(),
            db.query_row("SELECT checkpoint FROM replica_state", [], |r| r.get(0))
                .unwrap(),
            db.query_row("SELECT event_id FROM replica_outbox", [], |r| r.get(0))
                .unwrap(),
        )
    }
    #[test]
    fn failed_commit_retry_and_duplicate_keep_originals_and_new_actor_sequence() {
        let (db, mut request) = fixture();
        let before = originals(&db);
        let path: String = db
            .query_row(
                "SELECT value FROM schema_meta WHERE key='replica:profile-path'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let observation = observe(&db, &request.scope).unwrap();
        assert_eq!(observation.actor, "old");
        assert_eq!(
            observation.retirement.as_deref(),
            Some(request.intent.retirement.as_str())
        );
        assert!(replace_at_epoch(&db, &request, 0)
            .unwrap_err()
            .contains("EPOCH_REQUIRED"));
        db.execute_batch("CREATE TEMP TRIGGER fail_actor AFTER UPDATE OF actor_id ON replica_state BEGIN INSERT INTO fail_child VALUES(404);END").unwrap();
        request.expected = replica_commit::token(&db).unwrap();
        assert!(replace_at_epoch(&db, &request, 1).is_err());
        assert_eq!(originals(&db), before);
        assert_eq!(
            db.query_row("SELECT actor_id FROM replica_state", [], |r| r
                .get::<_, String>(0))
                .unwrap(),
            "old"
        );
        capture::verify_configuration(&db, &request.scope.configuration).unwrap();
        assert_eq!(
            db.query_row(
                "SELECT value FROM schema_meta WHERE key='replica:profile-path'",
                [],
                |row| row.get::<_, String>(0)
            )
            .unwrap(),
            path
        );
        db.execute_batch("DROP TRIGGER fail_actor").unwrap();
        request.expected = "stale".into();
        assert!(replace_at_epoch(&db, &request, 1).unwrap().is_none());
        request.expected = replica_commit::token(&db).unwrap();
        assert!(replace_at_epoch(&db, &request, 1).unwrap().is_some());
        assert_eq!(originals(&db), before);
        assert_eq!(
            db.query_row(
                "SELECT actor_id,next_sequence,lamport FROM replica_state",
                [],
                |r| Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, i64>(2)?
                ))
            )
            .unwrap(),
            ("new".into(), 0, 9)
        );
        let mut next = request.scope.configuration.clone();
        next.actor = "new".into();
        capture::verify_configuration(&db, &next).unwrap();
        let actual: Value = serde_json::from_str(
            &db.query_row(
                "SELECT value FROM schema_meta WHERE key='replica:profile-path'",
                [],
                |row| row.get::<_, String>(0),
            )
            .unwrap(),
        )
        .unwrap();
        let mut expected: Value = serde_json::from_str(&path).unwrap();
        expected["actor"] = Value::String("new".into());
        assert_eq!(actual, expected);
        assert!(observe(
            &db,
            &CaptureScope {
                database: "data".into(),
                configuration: next
            }
        )
        .unwrap()
        .retirement
        .is_none());
        db.execute_batch("INSERT INTO replica_events(id,actor,sequence,lamport,payload)VALUES('new#1','new',1,10,x'FF8000');UPDATE replica_state SET next_sequence=1,lamport=10").unwrap();
        assert!(replace_at_epoch(&db, &request, 1).unwrap().is_some());
        assert_eq!(
            db.query_row("SELECT next_sequence,lamport FROM replica_state", [], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))
            })
            .unwrap(),
            (1, 10)
        );
        assert_eq!(originals(&db), before);
    }
    #[test]
    fn actual_pending_capture_and_wrong_retirement_never_change_actor() {
        let (db, mut request) = fixture();
        let tx = capture::transaction(&db).unwrap();
        tx.execute("UPDATE facts SET label='未确认输入'", [])
            .unwrap();
        tx.commit().unwrap();
        let batches = db
            .query_row("SELECT count(*) FROM replica_capture_batches", [], |r| {
                r.get::<_, i64>(0)
            })
            .unwrap();
        assert!(batches > 0);
        request.expected = replica_commit::token(&db).unwrap();
        assert!(replace_at_epoch(&db, &request, 1)
            .unwrap_err()
            .contains("REPLACEMENT_WAITING"));
        request.intent.retirement = "b".repeat(64);
        assert!(replace_at_epoch(&db, &request, 1).is_err());
        assert_eq!(
            db.query_row("SELECT actor_id FROM replica_state", [], |r| r
                .get::<_, String>(0))
                .unwrap(),
            "old"
        );
        assert_eq!(
            db.query_row("SELECT label FROM facts", [], |r| r.get::<_, String>(0))
                .unwrap(),
            "未确认输入"
        );
        assert_eq!(
            db.query_row("SELECT count(*) FROM replica_capture_batches", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            batches
        );
        capture::verify_configuration(&db, &request.scope.configuration).unwrap();
    }
}
