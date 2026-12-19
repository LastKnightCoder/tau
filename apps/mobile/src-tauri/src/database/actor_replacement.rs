use super::{capture, capture_exchange::CaptureScope, replica_commit};
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, WebviewWindow};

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
    })
}

#[tauri::command]
pub async fn replica_actor_observe(
    app: AppHandle,
    window: WebviewWindow,
    payload: CaptureScope,
) -> Result<ActorObservation, String> {
    crate::plugin_transport::window_allowed(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let db = super::schema::open_active_replica_database(&app)?;
        if db.database_name() != payload.database {
            return Err("DATABASE_REPLACED".into());
        }
        observe(&db, &payload)
    })
    .await
    .map_err(|e| e.to_string())?
}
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

#[tauri::command]
pub async fn replica_actor_replace(
    app: AppHandle,
    window: WebviewWindow,
    payload: ActorReplacementRequest,
) -> Result<Option<String>, String> {
    crate::plugin_transport::window_allowed(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let db = super::schema::open_active_replica_database(&app)?;
        if db.database_name() != payload.scope.database {
            return Err("DATABASE_REPLACED".into());
        }
        let version: Value = serde_json::from_str(include_str!(
            "../../../../../packages/db-schema/schema/replication-version.json"
        ))
        .map_err(|_| invalid())?;
        replace_at_epoch(
            &db,
            &payload,
            version["protocolEpoch"].as_u64().ok_or_else(invalid)?,
        )
    })
    .await
    .map_err(|_| "REPLICA_ACTOR_REPLACEMENT_INVALID: 身份切换中断，原材料保留".to_string())?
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
