use super::{capture, replica_commit};
use capture::CaptureConfiguration;
use rusqlite::{params, Connection, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

// 本机表不改变同步指纹。与桌面按同一结构版本和指纹保存捕获声明，原指纹定义仍只写一次。
pub(super) fn remember_capture_policies(
    db: &Connection,
    hash: &str,
    policies: &Value,
) -> Result<(), String> {
    let Some(version) = super::migrator::get_meta(db, "main_schema_version")? else {
        return Ok(());
    };
    let revision = version
        .parse::<u32>()
        .map_err(|_| "REPLICA_PROFILE_INVALID: 结构版本无效")?;
    let key = format!("replica:definition:{hash}:rules:{revision}");
    let material = super::replica_json::canonical_bytes(policies)?;
    if material.len() + 64 > 4 * 1024 * 1024 {
        return Err("REPLICA_PROFILE_MATERIAL_CAPACITY: 捕获声明超过保存预算".into());
    }
    let digest = Sha256::new()
        .chain_update(key.as_bytes())
        .chain_update(&material)
        .finalize();
    let value = format!(
        "{digest:x}{}",
        std::str::from_utf8(&material).map_err(|_| "REPLICA_PROFILE_INVALID")?
    );
    let inserted=db.execute("INSERT INTO schema_meta(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO NOTHING",
        params![key,value,super::common::now_millis()]).map_err(|e|e.to_string())?;
    if inserted == 0
        && !db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM schema_meta WHERE key=? AND value=?)",
                params![key, value],
                |r| r.get::<_, bool>(0),
            )
            .map_err(|e| e.to_string())?
    {
        return Err("REPLICA_PROFILE_MATERIAL_DAMAGED: 同一结构版本的捕获声明不符".into());
    }
    Ok(())
}

pub(crate) fn remember_profile(
    db: &Connection,
    configuration: &CaptureConfiguration,
    profile: &Value,
) -> Result<(), String> {
    remember_upgrade_profile(db, configuration, configuration, profile)
}

// 分段确认只存放已核准的规则，捕获仍须匹配尚未交接的写入身份。
pub(crate) fn remember_upgrade_profile(
    db: &Connection,
    writer: &CaptureConfiguration,
    configuration: &CaptureConfiguration,
    profile: &Value,
) -> Result<(), String> {
    if db.is_autocommit() {
        return Err("REPLICA_PROFILE_INVALID: 本机规则准备需要原事务".into());
    }
    capture::verify_configuration(db, writer)?;
    let mut expected = writer.clone();
    expected
        .profile_hash
        .clone_from(&configuration.profile_hash);
    if expected != *configuration {
        return Err("REPLICA_PROFILE_CONFLICT: 写入范围已变化".into());
    }
    if profile["version"] != 1
        || profile["hash"].as_str() != Some(configuration.profile_hash.as_str())
    {
        return Err("REPLICA_PROFILE_CONFLICT: 本机规则与当前捕获身份不匹配".into());
    }
    let tables = profile["tables"]
        .as_array()
        .filter(|tables| !tables.is_empty())
        .ok_or("REPLICA_PROFILE_INVALID: 复制规则为空")?;
    let mut names = std::collections::HashSet::new();
    for table in tables {
        let name = table["name"]
            .as_str()
            .ok_or("REPLICA_PROFILE_INVALID: 表名缺失")?;
        if !names.insert(name)
            || !configuration.tables.iter().any(|entry| entry == name)
            || !db
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?1)",
                    [name],
                    |row| row.get::<_, bool>(0),
                )
                .map_err(|e| e.to_string())?
        {
            return Err("REPLICA_PROFILE_INVALID: 规则超出当前捕获范围".into());
        }
    }
    let mut compiled = profile.clone();
    compiled
        .as_object_mut()
        .ok_or("REPLICA_PROFILE_INVALID: 复制规则无效")?
        .remove("definition");
    if let Some(definition) = profile.get("definition") {
        if definition["version"] != 1
            || !definition["catalog"].is_array()
            || !definition["policies"].is_object()
        {
            return Err("REPLICA_PROFILE_INVALID: 结构与声明见证无效".into());
        }
        remember_capture_policies(db, &configuration.profile_hash, &definition["policies"])?;
        let material = definition.to_string();
        if material.len() > 64 * 1024 * 1024 {
            return Err(
                "REPLICA_PROFILE_MATERIAL_CAPACITY: 结构见证超过保存预算，原队列保留".into(),
            );
        }
        db.execute("INSERT INTO schema_meta(key,value,updated_at) VALUES(?1,?2,?3) ON CONFLICT(key) DO NOTHING",params![format!("replica:definition:{}",configuration.profile_hash),material,super::common::now_millis()]).map_err(|e|e.to_string())?;
    }
    db.execute("INSERT INTO schema_meta(key,value,updated_at) VALUES(?1,?2,?3) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at WHERE schema_meta.value IS NOT excluded.value",params![format!("replica:profile:{}",configuration.profile_hash),compiled.to_string(),super::common::now_millis()]).map_err(|e|e.to_string())?;
    Ok(())
}

#[derive(Debug, Serialize)]
pub(crate) struct CaptureRegistration {
    pub configuration: CaptureConfiguration,
    pub stamp: String,
    pub pending: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CaptureExtension {
    pub previous: CaptureConfiguration,
    pub expected: String,
}

fn compatible(previous: &CaptureConfiguration, next: &CaptureConfiguration) -> bool {
    previous.source_id == next.source_id
        && previous.generation == next.generation
        && previous.epoch == next.epoch
        && previous.actor == next.actor
        && previous.profile_hash == next.profile_hash
        && previous
            .tables
            .iter()
            .all(|name| next.tables.contains(name))
}

/** 配置读取不接管旧日志；只有原身份、原结构与同profile的依赖扩展可继续。 */
pub(crate) fn inspect(
    db: &Connection,
    next: &CaptureConfiguration,
) -> Result<CaptureRegistration, String> {
    capture::validate(db, next).map_err(|e| e.to_string())?;
    let raw: String = db
        .query_row(
            "SELECT configuration FROM replica_capture_state WHERE id='main'",
            [],
            |row| row.get(0),
        )
        .map_err(|_| "REPLICA_CAPTURE_STOPPED: 原生捕获尚未配置")?;
    let previous = capture::layout::configuration(&raw)?;
    capture::verify_configuration(db, &previous)?;
    if !compatible(&previous, next) {
        return Err("REPLICA_CAPTURE_MIGRATION_REQUIRED: 捕获身份、profile或既有范围不匹配，原配置和队列保留".into());
    }
    let applied = if raw.contains("\"writeLayout\":") {
        super::replica_upgrade::pending::applied_profile(db, next)?
    } else {
        next.profile_hash.clone()
    };
    let valid: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM replica_state WHERE id='main' AND source_id=?1 AND epoch=?2 AND actor_id=?3 AND profile_hash=?4)",
        params![next.source_id, next.epoch, next.actor, applied], |row| row.get(0)
    ).map_err(|e| e.to_string())?;
    if !valid {
        return Err("REPLICA_CAPTURE_MIGRATION_REQUIRED: 复制日志身份尚未接管，原材料保留".into());
    }
    let orphaned: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM replica_capture_parts p LEFT JOIN replica_capture_batches b ON b.id=p.batch_id WHERE b.id IS NULL)", [], |row| row.get(0)
    ).map_err(|e| e.to_string())?;
    if orphaned {
        return Err("REPLICA_CAPTURE_CORRUPT: 捕获存在无批次的分片，原材料保留".into());
    }
    let pending = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM replica_capture_batches)",
            [],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    Ok(CaptureRegistration {
        configuration: previous,
        stamp: replica_commit::token(db)?,
        pending,
    })
}

/** 旧批次只能沿原转换确认退出，配置切换本身不改写事件、发件或捕获原件。 */
pub(crate) fn extend(
    db: &Connection,
    next: &CaptureConfiguration,
    request: &CaptureExtension,
) -> Result<Option<String>, String> {
    if !compatible(&request.previous, next) {
        return Err("REPLICA_CAPTURE_MIGRATION_REQUIRED: 不能替换旧捕获身份或缩小范围".into());
    }
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let current = inspect(&tx, next)?;
    if current.configuration == *next {
        return Ok(Some(current.stamp));
    }
    if current.configuration != request.previous {
        return Err("REPLICA_CAPTURE_CONFLICT: 原捕获配置已变化".into());
    }
    if current.stamp != request.expected {
        return Ok(None);
    }
    if current.pending || super::replica_upgrade::pending::read(&tx)?.is_some() {
        return Err("REPLICA_CAPTURE_PENDING: 旧增量尚未转换，原配置和批次保留".into());
    }
    let raw = serde_json::to_string(next).map_err(|e| e.to_string())?;
    tx.execute(
        "UPDATE replica_capture_state SET configuration=?1 WHERE id='main'",
        [raw],
    )
    .map_err(|e| e.to_string())?;
    let stamp = replica_commit::token(&tx)?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(Some(stamp))
}

#[cfg(test)]
mod tests {
    use super::super::capture_exchange::{self, CaptureReceipt, CaptureScope};
    use super::*;
    use rusqlite::session::Session;

    fn fixture() -> (Connection, CaptureConfiguration) {
        let mut db = Connection::open_in_memory().unwrap();
        db.execute_batch(include_str!(
            "../../../../../packages/db-schema/schema/main.sql"
        ))
        .unwrap();
        db.execute_batch("PRAGMA foreign_keys=ON;INSERT INTO library_identity VALUES(1,'source','base',NULL,1);INSERT INTO schema_meta VALUES('local_generation','generation',1);CREATE TABLE facts(id INTEGER PRIMARY KEY AUTOINCREMENT,label TEXT NOT NULL);CREATE TABLE commit_guard(id INTEGER PRIMARY KEY,fact_id INTEGER NOT NULL REFERENCES facts(id) DEFERRABLE INITIALLY DEFERRED);INSERT INTO facts VALUES(1,'original');INSERT INTO contents(id,create_time,update_time,content,count,ref_count)VALUES(9,1,1,'[]',0,0);INSERT INTO content_documents(content_id,document_id,format_version,contract_ids,revision)VALUES(9,'local-proof-owner',4,'[]','revision')").unwrap();
        let configuration = CaptureConfiguration {
            source_id: "source".into(),
            generation: "generation".into(),
            epoch: "epoch".into(),
            actor: "native".into(),
            profile_hash: "a".repeat(64),
            tables: vec!["facts".into()],
        };
        capture::configure(&mut db, &configuration).unwrap();
        db.execute("INSERT INTO replica_state VALUES('main','source','epoch',?1,'native',1,1,0,x'CAFE',x'BEEF')",["a".repeat(64)]).unwrap();
        db.execute_batch("INSERT INTO replica_events VALUES('unconfirmed','native',1,1,x'00FFCAFEBABE',0);INSERT INTO replica_outbox VALUES('unconfirmed')").unwrap();
        (db, configuration)
    }
    fn next(previous: &CaptureConfiguration) -> CaptureConfiguration {
        CaptureConfiguration {
            tables: vec!["content_document_history_receipts".into(), "facts".into()],
            ..previous.clone()
        }
    }
    #[test]
    fn local_profile_cache_preserves_unconfirmed_material_and_retries_after_write_failure() {
        let (db, configuration) = fixture();
        let tx = capture::transaction(&db).unwrap();
        tx.execute("UPDATE facts SET label='pending'", []).unwrap();
        tx.commit().unwrap();
        let receipt = receipt(&db);
        let bytes = capture_exchange::read_batch(&db, &receipt, &configuration).unwrap();
        let state = db
            .query_row(
                "SELECT checkpoint,materialized,next_sequence FROM replica_state",
                [],
                |row| {
                    Ok((
                        row.get::<_, Vec<u8>>(0)?,
                        row.get::<_, Vec<u8>>(1)?,
                        row.get::<_, i64>(2)?,
                    ))
                },
            )
            .unwrap();
        let mut profile = serde_json::json!({"version":1,"hash":configuration.profile_hash,"tables":[{"name":"facts","identity":"allocated","primaryKey":["id"],"fields":[{"id":"label","columns":["label"]}],"keyFields":[]}]});
        let definition = serde_json::json!({"version":1,"catalog":[],"policies":{}});
        profile["definition"] = definition.clone();
        db.execute_batch("CREATE TEMP TRIGGER fail_profile BEFORE INSERT ON schema_meta WHEN NEW.key LIKE 'replica:profile:%' BEGIN SELECT RAISE(ABORT,'profile cache fault');END").unwrap();
        {
            let tx = capture::transaction(&db).unwrap();
            assert!(remember_profile(&tx, &configuration, &profile)
                .unwrap_err()
                .contains("profile cache fault"));
        }
        assert!(!db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM schema_meta WHERE key=?1)",
                [format!("replica:definition:{}", configuration.profile_hash)],
                |row| row.get::<_, bool>(0)
            )
            .unwrap());
        db.execute_batch("DROP TRIGGER fail_profile").unwrap();
        {
            let tx = capture::transaction(&db).unwrap();
            let mut wrong = profile.clone();
            wrong["hash"] = serde_json::json!("b".repeat(64));
            assert!(remember_profile(&tx, &configuration, &wrong)
                .unwrap_err()
                .contains("不匹配"));
        }
        for _ in 0..2 {
            let tx = capture::transaction(&db).unwrap();
            remember_profile(&tx, &configuration, &profile).unwrap();
            tx.commit().unwrap();
        }
        let raw: String = db
            .query_row(
                "SELECT value FROM schema_meta WHERE key=?1",
                [format!("replica:profile:{}", configuration.profile_hash)],
                |row| row.get(0),
            )
            .unwrap();
        let mut compiled = profile.clone();
        compiled.as_object_mut().unwrap().remove("definition");
        assert_eq!(serde_json::from_str::<Value>(&raw).unwrap(), compiled);
        {
            let tx = capture::transaction(&db).unwrap();
            let mut changed = profile.clone();
            changed["definition"]["policies"] = serde_json::json!({"facts":{"scope":"local"}});
            remember_profile(&tx, &configuration, &changed).unwrap();
            tx.commit().unwrap();
        }
        let retained: String = db
            .query_row(
                "SELECT value FROM schema_meta WHERE key=?1",
                [format!("replica:definition:{}", configuration.profile_hash)],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&retained).unwrap(),
            definition
        );
        assert_eq!(
            capture_exchange::read_batch(&db, &receipt, &configuration).unwrap(),
            bytes
        );
        assert_eq!(
            db.query_row(
                "SELECT checkpoint,materialized,next_sequence FROM replica_state",
                [],
                |row| Ok((
                    row.get::<_, Vec<u8>>(0)?,
                    row.get::<_, Vec<u8>>(1)?,
                    row.get::<_, i64>(2)?
                ))
            )
            .unwrap(),
            state
        );
    }
    fn receipt(db: &Connection) -> CaptureReceipt {
        db.query_row("SELECT id,transaction_id,payload_hash FROM replica_capture_batches ORDER BY id LIMIT 1",[],|row|Ok(CaptureReceipt { id:row.get::<_,i64>(0)?.to_string(),transaction_id:row.get(1)?,payload_hash:row.get(2)? })).unwrap()
    }
    fn acknowledge(
        db: &Connection,
        configuration: &CaptureConfiguration,
        receipt: &CaptureReceipt,
    ) {
        let (metadata, _) = fixture();
        let mut session = Session::new(&metadata).unwrap();
        session.attach(Some("replica_state")).unwrap();
        metadata
            .execute("UPDATE replica_state SET revision=1", [])
            .unwrap();
        let mut bytes = Vec::new();
        session.changeset_strm(&mut bytes).unwrap();
        let stamp = replica_commit::token(db).unwrap();
        assert!(capture_exchange::commit(
            db,
            &CaptureScope {
                database: "library".into(),
                configuration: configuration.clone()
            },
            &stamp,
            &bytes,
            &[receipt.clone()]
        )
        .unwrap()
        .is_some());
    }

    #[test]
    fn extension_waits_for_atomic_confirmation_and_preserves_unconfirmed_events_on_retry() {
        let (db, previous) = fixture();
        let target = next(&previous);
        let tx = capture::transaction(&db).unwrap();
        tx.execute("UPDATE facts SET label='pending edit'", [])
            .unwrap();
        tx.commit().unwrap();
        let original = receipt(&db);
        let bytes = capture_exchange::read_batch(&db, &original, &previous).unwrap();
        let observed = inspect(&db, &target).unwrap();
        assert!(observed.pending);
        let request = CaptureExtension {
            previous: previous.clone(),
            expected: observed.stamp,
        };
        assert!(extend(&db, &target, &request)
            .unwrap_err()
            .contains("REPLICA_CAPTURE_PENDING"));
        assert_eq!(
            capture_exchange::read_batch(&db, &original, &previous).unwrap(),
            bytes
        );
        acknowledge(&db, &previous, &original);
        let empty = inspect(&db, &target).unwrap();
        assert!(!empty.pending);
        let request = CaptureExtension {
            previous: previous.clone(),
            expected: empty.stamp,
        };
        db.execute("UPDATE facts SET label=label", []).unwrap();
        assert_eq!(extend(&db, &target, &request).unwrap(), None);
        assert_eq!(inspect(&db, &target).unwrap().configuration, previous);
        db.execute_batch("CREATE TEMP TRIGGER fail_extension BEFORE UPDATE ON main.replica_capture_state BEGIN SELECT RAISE(ABORT,'extension commit fault');END").unwrap();
        let request = CaptureExtension {
            previous: previous.clone(),
            expected: inspect(&db, &target).unwrap().stamp,
        };
        assert!(extend(&db, &target, &request)
            .unwrap_err()
            .contains("extension commit fault"));
        assert_eq!(inspect(&db, &target).unwrap().configuration, previous);
        db.execute_batch("DROP TRIGGER fail_extension").unwrap();
        db.execute_batch("CREATE TEMP TRIGGER fail_extension_commit AFTER UPDATE ON main.replica_capture_state BEGIN INSERT INTO commit_guard VALUES(1,999);END").unwrap();
        let commit_request = CaptureExtension {
            previous: previous.clone(),
            expected: inspect(&db, &target).unwrap().stamp,
        };
        assert!(extend(&db, &target, &commit_request)
            .unwrap_err()
            .contains("FOREIGN KEY constraint failed"));
        assert_eq!(inspect(&db, &target).unwrap().configuration, previous);
        assert!(!db
            .prepare("SELECT 1 FROM commit_guard")
            .unwrap()
            .exists([])
            .unwrap());
        db.execute_batch("DROP TRIGGER fail_extension_commit")
            .unwrap();
        let request = CaptureExtension {
            previous: previous.clone(),
            expected: inspect(&db, &target).unwrap().stamp,
        };
        assert!(extend(&db, &target, &request).unwrap().is_some());
        capture::verify_configuration(&db, &target).unwrap();
        let tx = capture::transaction(&db).unwrap();
        tx.execute(
            "INSERT INTO content_document_history_receipts VALUES(9,'ready')",
            [],
        )
        .unwrap();
        tx.execute("UPDATE facts SET label='after extension'", [])
            .unwrap();
        tx.commit().unwrap();
        let pending = receipt(&db);
        let after = capture_exchange::read_batch(&db, &pending, &target).unwrap();
        assert!(super::super::replica_native::inspect(&after)
            .unwrap()
            .iter()
            .any(|row| row.table() == "content_document_history_receipts"));
        // 切换已提交但回执丢失后，原请求重试不能删除新范围里的未确认批次。
        assert!(extend(&db, &target, &request).unwrap().is_some());
        assert_eq!(
            capture_exchange::read_batch(&db, &pending, &target).unwrap(),
            after
        );
        let event: Vec<u8> = db
            .query_row(
                "SELECT payload FROM replica_events JOIN replica_outbox ON event_id=id",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(event, vec![0, 255, 202, 254, 186, 190]);
        assert_eq!(
            db.query_row("SELECT label FROM facts", [], |row| row.get::<_, String>(0))
                .unwrap(),
            "after extension"
        );
    }

    #[test]
    fn foreign_identity_profile_shrink_and_schema_change_never_adopt_old_material() {
        let (db, previous) = fixture();
        let target = next(&previous);
        let tx = capture::transaction(&db).unwrap();
        tx.execute("UPDATE facts SET label='saved edit'", [])
            .unwrap();
        tx.commit().unwrap();
        let original = receipt(&db);
        let bytes = capture_exchange::read_batch(&db, &original, &previous).unwrap();
        for invalid in [
            CaptureConfiguration {
                actor: "other".into(),
                ..target.clone()
            },
            CaptureConfiguration {
                profile_hash: "b".repeat(64),
                ..target.clone()
            },
            CaptureConfiguration {
                tables: vec!["content_document_history_receipts".into()],
                ..target.clone()
            },
        ] {
            assert!(inspect(&db, &invalid)
                .unwrap_err()
                .contains("MIGRATION_REQUIRED"));
            assert_eq!(
                capture_exchange::read_batch(&db, &original, &previous).unwrap(),
                bytes
            );
        }
        let request = CaptureExtension {
            previous: previous.clone(),
            expected: inspect(&db, &target).unwrap().stamp,
        };
        db.execute_batch("CREATE TABLE future_local(id INTEGER PRIMARY KEY)")
            .unwrap();
        assert!(extend(&db, &target, &request)
            .unwrap_err()
            .contains("捕获来源或结构已变化"));
        let raw: String = db
            .query_row(
                "SELECT configuration FROM replica_capture_state WHERE id='main'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            serde_json::from_str::<CaptureConfiguration>(&raw).unwrap(),
            previous
        );
        assert_eq!(
            capture_exchange::read_batch(&db, &original, &previous).unwrap(),
            bytes
        );
    }
}
