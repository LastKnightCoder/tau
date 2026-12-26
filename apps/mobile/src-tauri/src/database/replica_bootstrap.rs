use super::{
    capture::{self, CaptureConfiguration},
    capture_exchange::METADATA,
    capture_registration, replica_commit, replica_native,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::{params, Connection, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

const BASELINE_METADATA: &[&str] = &[
    "replica_field_objects",
    "replica_state",
    "replica_identity",
    "replica_rows",
    "replica_row_origins",
    "replica_reference_basis",
    "replica_capture_state",
];

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct JoinBootstrap {
    pub tables: Vec<String>,
    pub sequences: BTreeMap<String, String>,
    pub profile: String,
    #[serde(default)]
    pub rollup: Option<super::replica_rollup::RollupWitness>,
}

pub(crate) fn join_tables(
    join: &JoinBootstrap,
    configuration: &CaptureConfiguration,
) -> Result<(), String> {
    if join.profile.is_empty()
        || join.profile.len() > 64 * 1024 * 1024
        || format!("{:x}", Sha256::digest(join.profile.as_bytes())) != configuration.profile_hash
    {
        return Err("REPLICA_BOOTSTRAP_INVALID: 加入结构见证与原登记不符".into());
    }
    let material: serde_json::Value = serde_json::from_str(&join.profile)
        .map_err(|_| "REPLICA_BOOTSTRAP_INVALID: 加入结构见证损坏")?;
    let tables = material
        .get("tables")
        .and_then(|value| value.as_array())
        .ok_or("REPLICA_BOOTSTRAP_INVALID: 加入结构见证缺少事实范围")?;
    let names = tables
        .iter()
        .map(|table| {
            table
                .get("name")
                .and_then(|value| value.as_str())
                .ok_or("REPLICA_BOOTSTRAP_INVALID: 加入结构见证表身份无效")
        })
        .collect::<Result<Vec<_>, _>>()?;
    if material.get("version").and_then(|value| value.as_u64()) != Some(1)
        || names
            .iter()
            .copied()
            .ne(join.tables.iter().map(String::as_str))
    {
        return Err("REPLICA_BOOTSTRAP_INVALID: 加入事实范围与原登记不符".into());
    }
    Ok(())
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub(crate) enum BootstrapObservation {
    Ready,
    Snapshot { stamp: String, image: String },
}

pub(crate) fn uninitialized(
    db: &Connection,
    configuration: &CaptureConfiguration,
) -> Result<bool, String> {
    let existing: bool = db
        .query_row("SELECT EXISTS(SELECT 1 FROM replica_state)", [], |row| {
            row.get(0)
        })
        .map_err(|e| e.to_string())?;
    if existing {
        capture::validate(db, configuration).map_err(|e| e.to_string())?;
        capture_registration::inspect(db, configuration)?;
        return Ok(false);
    }
    capture::validate_bootstrap(db, configuration).map_err(|e| e.to_string())?;
    for name in METADATA.iter().copied().chain([
        "replica_capture_state",
        "replica_capture_batches",
        "replica_capture_parts",
    ]) {
        if name == "replica_field_objects"
            && !db
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name=?1)",
                    [name],
                    |r| r.get::<_, bool>(0),
                )
                .map_err(|e| e.to_string())?
        {
            continue;
        }
        let occupied: bool = db
            .query_row(
                &format!("SELECT EXISTS(SELECT 1 FROM \"{name}\")"),
                [],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        if occupied {
            return Err(
                "REPLICA_CAPTURE_MIGRATION_REQUIRED: 旧复制或捕获材料须显式接管，不能重新登记"
                    .into(),
            );
        }
    }
    let installing: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM replica_install_context WHERE active<>0)",
            [],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    if installing {
        return Err("REPLICA_INSTALL_ACTIVE: 原安装作用域尚未结束".into());
    }
    Ok(true)
}

pub(crate) fn observe(
    db: &Connection,
    configuration: &CaptureConfiguration,
) -> Result<BootstrapObservation, String> {
    let tx =
        Transaction::new_unchecked(db, TransactionBehavior::Deferred).map_err(|e| e.to_string())?;
    if !uninitialized(&tx, configuration)? {
        return Ok(BootstrapObservation::Ready);
    }
    let size: i64 = tx
        .query_row(
            "SELECT page_count*page_size FROM pragma_page_count(),pragma_page_size()",
            [],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    if size <= 0 || size > 256 * 1024 * 1024 {
        return Err("REPLICA_BOOTSTRAP_CAPACITY: 首次登记映像超过预算，原材料保留".into());
    }
    let (stamp, image) = replica_commit::snapshot(&tx)?;
    if image.len() > 256 * 1024 * 1024 {
        return Err("REPLICA_BOOTSTRAP_CAPACITY: 首次登记映像超过预算，原材料保留".into());
    }
    Ok(BootstrapObservation::Snapshot {
        stamp,
        image: STANDARD.encode(image),
    })
}

/** 基线与捕获同时提交，失败回滚到未登记状态，旧日志永不通过初始化覆盖。 */
pub(crate) fn commit(
    db: &Connection,
    configuration: &CaptureConfiguration,
    expected: &str,
    bytes: &[u8],
    metadata_storage: Option<u8>,
) -> Result<Option<String>, String> {
    commit_with(
        db,
        configuration,
        expected,
        bytes,
        metadata_storage,
        None,
        &[],
        || Ok(()),
    )
}

pub(crate) fn commit_join(
    db: &Connection,
    configuration: &CaptureConfiguration,
    expected: &str,
    bytes: &[u8],
    metadata_storage: Option<u8>,
    join: &JoinBootstrap,
) -> Result<Option<String>, String> {
    commit_with(
        db,
        configuration,
        expected,
        bytes,
        metadata_storage,
        Some(join),
        &[],
        || Ok(()),
    )
}

pub(crate) fn preparation_tables(
    kind: &str,
    configuration: &CaptureConfiguration,
) -> Result<Vec<String>, String> {
    let declarations: BTreeMap<String, Vec<String>> = serde_json::from_str(include_str!(
        "../../../../../packages/db-schema/schema/main/replica-preparation.json"
    ))
    .map_err(|e| e.to_string())?;
    let mut tables = Vec::new();
    let kinds: Vec<_> = kind.split('+').collect();
    if kinds.len() > declarations.len() {
        return Err("REPLICA_PREPARATION_SCOPE: 首次准备类型超过范围".into());
    }
    for selected in kinds {
        let declared = declarations
            .get(selected)
            .ok_or("REPLICA_PREPARATION_SCOPE: 未知首次准备类型")?;
        for table in declared {
            if table == "$captured" {
                tables.extend(configuration.tables.iter().cloned());
            } else if table == "$local" {
                tables.extend(
                    declarations
                        .get("local")
                        .ok_or("REPLICA_PREPARATION_SCOPE: 缺少本机准备声明")?
                        .iter()
                        .cloned(),
                );
            } else {
                tables.push(table.clone());
            }
        }
    }
    tables.sort();
    tables.dedup();
    Ok(tables)
}

pub(crate) fn commit_prepared(
    db: &Connection,
    configuration: &CaptureConfiguration,
    expected: &str,
    bytes: &[u8],
    metadata_storage: Option<u8>,
    preparation: &str,
) -> Result<Option<String>, String> {
    let tables = preparation_tables(preparation, configuration)?;
    let local = preparation_tables("local", configuration)?;
    if tables
        .iter()
        .any(|table| !configuration.tables.contains(table) && !local.contains(table))
    {
        return Err("REPLICA_PREPARATION_SCOPE: 首次准备缺少捕获范围，原件保留".into());
    }
    commit_with(
        db,
        configuration,
        expected,
        bytes,
        metadata_storage,
        None,
        &tables,
        || Ok(()),
    )
}

#[cfg(test)]
pub(crate) fn commit_join_for_validation(
    db: &Connection,
    configuration: &CaptureConfiguration,
    expected: &str,
    bytes: &[u8],
    metadata_storage: Option<u8>,
    join: &JoinBootstrap,
    before_commit: impl FnOnce() -> Result<(), String>,
) -> Result<Option<String>, String> {
    commit_with(
        db,
        configuration,
        expected,
        bytes,
        metadata_storage,
        Some(join),
        &[],
        before_commit,
    )
}

fn commit_with(
    db: &Connection,
    configuration: &CaptureConfiguration,
    expected: &str,
    bytes: &[u8],
    metadata_storage: Option<u8>,
    join: Option<&JoinBootstrap>,
    prepared_tables: &[String],
    before_commit: impl FnOnce() -> Result<(), String>,
) -> Result<Option<String>, String> {
    if bytes.is_empty()
        || bytes.len() > 64 * 1024 * 1024
        || expected.is_empty()
        || expected.len() > 1024
    {
        return Err("REPLICA_BOOTSTRAP_CAPACITY: 首次登记候选无效或超过预算".into());
    }
    commit_changes(
        db,
        configuration,
        expected,
        replica_commit::Changes::Flat(bytes),
        metadata_storage,
        join,
        prepared_tables,
        before_commit,
    )
}

pub(crate) fn commit_stream(
    db: &Connection,
    configuration: &CaptureConfiguration,
    expected: &str,
    changes: &mut replica_native::ChangesetSource<'_>,
    metadata_storage: Option<u8>,
    join: Option<&JoinBootstrap>,
    preparation: Option<&str>,
) -> Result<Option<String>, String> {
    if join.is_some() && preparation.is_some() {
        return Err("REPLICA_PREPARATION_SCOPE: 加入不能整理旧基线".into());
    }
    let tables = preparation
        .map(|kind| preparation_tables(kind, configuration))
        .transpose()?
        .unwrap_or_default();
    let local = preparation_tables("local", configuration)?;
    if tables
        .iter()
        .any(|table| !configuration.tables.contains(table) && !local.contains(table))
    {
        return Err("REPLICA_PREPARATION_SCOPE: 首次准备缺少捕获范围，原件保留".into());
    }
    commit_changes(
        db,
        configuration,
        expected,
        replica_commit::Changes::Stream(changes),
        metadata_storage,
        join,
        &tables,
        || Ok(()),
    )
}

fn commit_changes(
    db: &Connection,
    configuration: &CaptureConfiguration,
    expected: &str,
    changes: replica_commit::Changes<'_, '_>,
    metadata_storage: Option<u8>,
    join: Option<&JoinBootstrap>,
    prepared_tables: &[String],
    before_commit: impl FnOnce() -> Result<(), String>,
) -> Result<Option<String>, String> {
    if metadata_storage.is_some_and(|version| version != 2) {
        return Err("REPLICA_BOOTSTRAP_INVALID: 本机存储表示不受支持".into());
    }
    if expected.is_empty() || expected.len() > 1024 {
        return Err("REPLICA_BOOTSTRAP_INVALID: 首次登记水位无效".into());
    }
    if !uninitialized(db, configuration)? {
        capture::verify_configuration(db, configuration)?;
        return Ok(Some(replica_commit::token(db)?));
    }
    if join.is_none() {
        capture::validate(db, configuration).map_err(|e| e.to_string())?;
    }
    let mut count = 0u64;
    let mut fields = super::replica_field_objects::Install::default();
    let mut prepared = changes.prepare(|row| {
        fields.inspect(row)?;
        count += 1;
        let outside = {
            if row.table() == "schema_meta" {
                !(join.is_some()
                    && row.operation() == "insert"
                    && row.text_key(0).is_some_and(|key| {
                        key == "replica:profile-path"
                            || key == format!("replica:definition:{}", configuration.profile_hash)
                            || key.strip_prefix("replica:compiled:").is_some_and(|hash| {
                                hash.len() == 64
                                    && hash.bytes().all(|value| {
                                        value.is_ascii_digit() || (b'a'..=b'f').contains(&value)
                                    })
                            })
                    }))
            } else {
                !BASELINE_METADATA.contains(&row.table())
                    && !(join.is_some_and(|join| join.rollup.is_some())
                        && (super::replica_rollup::INSTALL_METADATA.contains(&row.table())
                            || row.table() == "replica_rollup_frames"))
                    && !prepared_tables.iter().any(|table| table == row.table())
                    && !(join.is_some()
                        && configuration
                            .tables
                            .iter()
                            .any(|table| table == row.table()))
            }
        };
        if outside || (join.is_some() && row.operation() != "insert") {
            return Err("REPLICA_BOOTSTRAP_INVALID: 首次基线越出核验范围".into());
        }
        Ok(())
    })?;
    if count == 0 {
        return Err("REPLICA_BOOTSTRAP_INVALID: 首次基线没有事实".into());
    }
    let proof = fields.preflight(db, &mut prepared)?;
    let counters = if let Some(join) = join {
        join_tables(join, configuration)?;
        if join.tables.is_empty()
            || join.tables.len() > 256
            || join.tables.windows(2).any(|pair| pair[0] >= pair[1])
            || join
                .tables
                .iter()
                .any(|table| !configuration.tables.contains(table))
        {
            return Err("REPLICA_BOOTSTRAP_INVALID: 加入事实范围无效".into());
        }
        replica_commit::allocator_counters(&join.sequences, &configuration.tables)?
    } else {
        BTreeMap::new()
    };
    let mut observed = configuration.tables.clone();
    observed.extend(prepared_tables.iter().cloned());
    observed.sort();
    observed.dedup();
    observed.extend(METADATA.iter().map(|name| name.to_string()));
    observed.push("replica_capture_state".into());
    if join.is_some() {
        observed.push("schema_meta".into());
    }
    let before_apply = || {
        if !uninitialized(db, configuration)? {
            return Err("REPLICA_BOOTSTRAP_CONFLICT: 原基线已变化".into());
        }
        if let Some(join) = join {
            for table in &join.tables {
                let occupied: bool = db
                    .query_row(
                        &format!(
                            "SELECT EXISTS(SELECT 1 FROM \"{}\")",
                            table.replace('"', "\"\"")
                        ),
                        [],
                        |row| row.get(0),
                    )
                    .map_err(|e| e.to_string())?;
                if occupied {
                    return Err("REPLICA_BOOTSTRAP_NOT_EMPTY: 加入不能覆盖现有资料".into());
                }
            }
        }
        Ok(())
    };
    let validate_commit = || {
        proof.verify(db)?;
        capture::validate(db, configuration).map_err(|e| e.to_string())?;
        let valid: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM replica_state WHERE id='main' AND source_id=?1 AND epoch=?2 AND actor_id=?3 AND profile_hash=?4)",
            params![configuration.source_id, configuration.epoch, configuration.actor, configuration.profile_hash], |row| row.get(0)
        ).map_err(|e| e.to_string())?;
        if !valid {
            return Err("REPLICA_BOOTSTRAP_INVALID: 首次基线身份不匹配，原资料保留".into());
        }
        if metadata_storage == Some(2) {
            super::replica_reference_storage::finalize_baseline(db)?;
            db.execute("UPDATE replica_capture_state SET schema_cookie=(SELECT schema_version FROM pragma_schema_version)WHERE id='main'",[]).map_err(|e|e.to_string())?;
        }
        capture::verify_configuration(db, configuration)?;
        if let Some(raw) = super::migrator::get_meta(
            db,
            &format!("replica:definition:{}", configuration.profile_hash),
        )? {
            let definition: serde_json::Value =
                serde_json::from_str(&raw).map_err(|_| "REPLICA_PROFILE_INVALID")?;
            if !definition["policies"].is_object() {
                return Err("REPLICA_PROFILE_INVALID".into());
            }
            super::capture_registration::remember_capture_policies(
                db,
                &configuration.profile_hash,
                &definition["policies"],
            )?;
        }
        if let Some(witness) = join.and_then(|join| join.rollup.as_ref()) {
            super::replica_rollup::verify(db, witness, configuration)?;
        } else if db.query_row("SELECT CASE WHEN json_valid(CAST(checkpoint AS TEXT)) THEN json_type(CAST(checkpoint AS TEXT),'$.archive') IS NOT NULL ELSE 0 END FROM replica_state WHERE id='main'", [], |row|row.get::<_,bool>(0)).map_err(|_|"REPLICA_BOOTSTRAP_INVALID")? {
            return Err("REPLICA_BOOTSTRAP_INVALID: 缺少归档见证".into());
        }
        if join.is_some() {
            crate::database::plugin_events::reset(db)?;
        }
        before_commit()
    };
    prepared.commit(
        db,
        expected,
        &counters,
        &observed,
        before_apply,
        validate_commit,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::session::Session;

    fn fixture() -> (Connection, CaptureConfiguration) {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(include_str!(
            "../../../../../packages/db-schema/schema/main/54_replication.sql"
        ))
        .unwrap();
        db.execute_batch("PRAGMA foreign_keys=ON;CREATE TABLE library_identity(id INTEGER PRIMARY KEY,source_id TEXT NOT NULL);CREATE TABLE schema_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);INSERT INTO library_identity VALUES(1,'library');INSERT INTO schema_meta VALUES('local_generation','generation');CREATE TABLE facts(id INTEGER PRIMARY KEY,label TEXT NOT NULL);INSERT INTO facts VALUES(1,'original');CREATE TABLE commit_guard(id INTEGER PRIMARY KEY,fact_id INTEGER REFERENCES facts(id) DEFERRABLE INITIALLY DEFERRED)").unwrap();
        let configuration = CaptureConfiguration {
            source_id: "library".into(),
            generation: "generation".into(),
            epoch: "epoch".into(),
            actor: "actor".into(),
            profile_hash: "a".repeat(64),
            tables: vec!["facts".into()],
        };
        (db, configuration)
    }
    fn candidate(configuration: &CaptureConfiguration) -> Vec<u8> {
        let (db, _) = fixture();
        let mut session = Session::new(&db).unwrap();
        session.attach(Some("replica_state")).unwrap();
        session.attach(Some("replica_capture_state")).unwrap();
        db.execute(
            "INSERT INTO replica_state VALUES('main',?1,?2,?3,?4,0,0,0,x'01',x'02')",
            params![
                configuration.source_id,
                configuration.epoch,
                configuration.profile_hash,
                configuration.actor
            ],
        )
        .unwrap();
        let cookie: i64 = db
            .pragma_query_value(None, "schema_version", |row| row.get(0))
            .unwrap();
        db.execute(
            "INSERT INTO replica_capture_state VALUES('main',?1,?2)",
            params![serde_json::to_string(configuration).unwrap(), cookie],
        )
        .unwrap();
        let mut bytes = Vec::new();
        session.changeset_strm(&mut bytes).unwrap();
        bytes
    }
    #[test]
    fn staged_chunks_keep_source_unchanged_until_verified_commit_and_release_owned_files() {
        use super::super::replica_changeset_transfer as stream;
        let (db, configuration) = fixture();
        let directory =
            std::env::temp_dir().join(format!("tau-bootstrap-stream-{}", uuid::Uuid::new_v4()));
        let bytes = candidate(&configuration);
        let hash = format!("{:x}", Sha256::digest(&bytes));
        let scope = serde_json::json!({"database":"library","configuration":configuration});
        let invoke = |value: serde_json::Value| {
            stream::execute(&db, serde_json::from_value(value).unwrap(), &directory)
        };
        let stamp = replica_commit::token(&db).unwrap();
        let open=invoke(serde_json::json!({"command":"open","scope":scope,"expected":stamp,"bytes":bytes.len(),"sha256":hash,"target":{"kind":"bootstrap"}})).unwrap();
        let id = open["id"].as_str().unwrap();
        assert!(
            invoke(serde_json::json!({"command":"commit","scope":scope,"id":id}))
                .unwrap_err()
                .contains("DAMAGED")
        );
        assert!(invoke(serde_json::json!({"command":"write","scope":scope,"id":id,"offset":1,"bytes":STANDARD.encode([1])})).is_err());
        let part = bytes.len() / 2;
        for offset in [0, 0, part] {
            let end = if offset == 0 { part } else { bytes.len() };
            invoke(serde_json::json!({"command":"write","scope":scope,"id":id,"offset":offset,"bytes":STANDARD.encode(&bytes[offset..end])})).unwrap();
        }
        assert_eq!(replica_commit::token(&db).unwrap(), stamp);
        assert!(invoke(serde_json::json!({"command":"write","scope":scope,"id":id,"offset":0,"bytes":STANDARD.encode(vec![0;part])})).unwrap_err().contains("DAMAGED"));
        let mut wrong = scope.clone();
        wrong["configuration"]["actor"] = serde_json::json!("other");
        assert!(invoke(serde_json::json!({"command":"release","scope":wrong,"id":id})).is_err());
        db.execute("UPDATE facts SET label='later input'", [])
            .unwrap();
        assert!(
            invoke(serde_json::json!({"command":"commit","scope":scope,"id":id}))
                .unwrap()
                .is_null()
        );
        assert!(!db
            .prepare("SELECT 1 FROM replica_state")
            .unwrap()
            .exists([])
            .unwrap());
        invoke(serde_json::json!({"command":"release","scope":scope,"id":id})).unwrap();
        assert_eq!(std::fs::read_dir(&directory).unwrap().count(), 0);
        let stamp = replica_commit::token(&db).unwrap();
        let opened=invoke(serde_json::json!({"command":"open","scope":scope,"expected":stamp,"bytes":bytes.len(),"sha256":hash,"target":{"kind":"bootstrap"}})).unwrap();
        let id = opened["id"].as_str().unwrap();
        invoke(serde_json::json!({"command":"write","scope":scope,"id":id,"offset":0,"bytes":STANDARD.encode(&bytes)})).unwrap();
        assert!(
            invoke(serde_json::json!({"command":"commit","scope":scope,"id":id}))
                .unwrap()
                .is_string()
        );
        let tx = capture::transaction(&db).unwrap();
        tx.execute("UPDATE facts SET label='after baseline'", [])
            .unwrap();
        tx.commit().unwrap();
        let queued: Vec<u8> = db
            .query_row("SELECT bytes FROM replica_capture_parts", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert!(
            invoke(serde_json::json!({"command":"commit","scope":scope,"id":id}))
                .unwrap()
                .is_string()
        );
        assert_eq!(
            db.query_row("SELECT bytes FROM replica_capture_parts", [], |row| row
                .get::<_, Vec<u8>>(0))
                .unwrap(),
            queued
        );
        invoke(serde_json::json!({"command":"release","scope":scope,"id":id})).unwrap();
        assert_eq!(std::fs::read_dir(&directory).unwrap().count(), 0);
        std::fs::remove_dir(directory).unwrap();
    }
    #[test]
    fn baseline_and_capture_commit_together_and_lost_reply_never_replaces_new_input() {
        let (db, configuration) = fixture();
        let bytes = candidate(&configuration);
        let stale = replica_commit::token(&db).unwrap();
        db.execute("UPDATE facts SET label='late input'", [])
            .unwrap();
        assert_eq!(
            commit(&db, &configuration, &stale, &bytes, None).unwrap(),
            None
        );
        db.execute_batch("CREATE TEMP TRIGGER rewrite_bootstrap AFTER INSERT ON main.replica_capture_state BEGIN UPDATE facts SET label='unexpected rewrite';END").unwrap();
        let stamp = replica_commit::token(&db).unwrap();
        assert!(commit(&db, &configuration, &stamp, &bytes, None)
            .unwrap_err()
            .contains("Unexpected native side effects"));
        assert_eq!(
            db.query_row("SELECT label FROM facts", [], |row| row.get::<_, String>(0))
                .unwrap(),
            "late input"
        );
        db.execute_batch("DROP TRIGGER rewrite_bootstrap").unwrap();
        let stamp = replica_commit::token(&db).unwrap();
        // 安装核验之后制造延迟外键失败，确保实际到达最终COMMIT。
        let error = commit_with(&db, &configuration, &stamp, &bytes, None, None, &[], || {
            db.execute("INSERT INTO commit_guard VALUES(1,999)", [])
                .map_err(|e| e.to_string())?;
            Ok(())
        })
        .unwrap_err();
        assert!(error.contains("FOREIGN KEY constraint failed"), "{error}");
        for table in ["replica_state", "replica_capture_state", "commit_guard"] {
            assert!(!db
                .prepare(&format!("SELECT 1 FROM {table}"))
                .unwrap()
                .exists([])
                .unwrap());
        }
        assert_eq!(
            db.query_row("SELECT label FROM facts WHERE id=1", [], |row| row
                .get::<_, String>(0))
                .unwrap(),
            "late input"
        );
        let stamp = replica_commit::token(&db).unwrap();
        assert!(commit(&db, &configuration, &stamp, &bytes, None)
            .unwrap()
            .is_some());
        capture::verify_configuration(&db, &configuration).unwrap();
        let tx = capture::transaction(&db).unwrap();
        tx.execute("UPDATE facts SET label='after activation'", [])
            .unwrap();
        tx.commit().unwrap();
        let pending: Vec<u8> = db
            .query_row("SELECT bytes FROM replica_capture_parts", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert!(commit(&db, &configuration, &stamp, &bytes, None)
            .unwrap()
            .is_some());
        assert_eq!(
            db.query_row("SELECT bytes FROM replica_capture_parts", [], |row| row
                .get::<_, Vec<u8>>(0))
                .unwrap(),
            pending
        );
        assert!(matches!(
            observe(&db, &configuration).unwrap(),
            BootstrapObservation::Ready
        ));
        assert_eq!(
            db.query_row("SELECT label FROM facts WHERE id=1", [], |row| row
                .get::<_, String>(0))
                .unwrap(),
            "after activation"
        );
        assert_eq!(
            db.query_row("PRAGMA integrity_check", [], |row| row.get::<_, String>(0))
                .unwrap(),
            "ok"
        );
        assert!(!db
            .prepare("PRAGMA foreign_key_check")
            .unwrap()
            .exists([])
            .unwrap());
    }
    #[test]
    fn missing_source_only_enters_read_only_join_observation_and_never_activates_partial_identity()
    {
        let (mut db, mut configuration) = fixture();
        let profile = serde_json::json!({"version": 1, "tables": [{"name": "facts"}]}).to_string();
        configuration.profile_hash = format!("{:x}", Sha256::digest(profile.as_bytes()));
        db.execute_batch("DELETE FROM library_identity;DELETE FROM facts")
            .unwrap();
        let bytes = candidate(&configuration);
        assert!(matches!(
            observe(&db, &configuration).unwrap(),
            BootstrapObservation::Snapshot { .. }
        ));
        assert!(capture::configure(&mut db, &configuration)
            .unwrap_err()
            .to_string()
            .contains("DATABASE_REPLACED"));
        let stamp = replica_commit::token(&db).unwrap();
        assert!(commit(&db, &configuration, &stamp, &bytes, None)
            .unwrap_err()
            .contains("DATABASE_REPLACED"));
        let join = JoinBootstrap {
            tables: vec!["facts".into()],
            sequences: BTreeMap::new(),
            profile,
            rollup: None,
        };
        assert!(
            commit_join(&db, &configuration, &stamp, &bytes, None, &join)
                .unwrap_err()
                .contains("DATABASE_REPLACED")
        );
        for table in [
            "library_identity",
            "facts",
            "replica_state",
            "replica_capture_state",
        ] {
            assert!(!db
                .prepare(&format!("SELECT 1 FROM {table}"))
                .unwrap()
                .exists([])
                .unwrap());
        }
        db.execute(
            "INSERT INTO library_identity VALUES(1,'concurrent-source')",
            [],
        )
        .unwrap();
        let forged_stamp = replica_commit::token(&db).unwrap();
        assert!(
            commit_join(&db, &configuration, &forged_stamp, &bytes, None, &join)
                .unwrap_err()
                .contains("DATABASE_REPLACED")
        );
        assert_eq!(
            db.query_row("SELECT source_id FROM library_identity", [], |row| row
                .get::<_, String>(
                0
            ))
            .unwrap(),
            "concurrent-source"
        );
    }

    #[test]
    fn join_fact_scope_cannot_omit_nonempty_tables_or_replace_the_registered_profile() {
        let (db, mut configuration) = fixture();
        configuration.tables.push("library_identity".into());
        let profile = serde_json::json!({"version": 1, "tables": [{"name": "facts"}, {"name": "library_identity"}]}).to_string();
        configuration.profile_hash = format!("{:x}", Sha256::digest(profile.as_bytes()));
        let bytes = candidate(&configuration);
        let stamp = replica_commit::token(&db).unwrap();
        let mut join = JoinBootstrap {
            tables: vec!["library_identity".into()],
            sequences: BTreeMap::new(),
            profile,
            rollup: None,
        };
        assert!(
            commit_join(&db, &configuration, &stamp, &bytes, None, &join)
                .unwrap_err()
                .contains("REPLICA_BOOTSTRAP_INVALID")
        );
        join.profile =
            serde_json::json!({"version": 1, "tables": [{"name": "library_identity"}]}).to_string();
        assert!(
            commit_join(&db, &configuration, &stamp, &bytes, None, &join)
                .unwrap_err()
                .contains("REPLICA_BOOTSTRAP_INVALID")
        );
        assert_eq!(
            db.query_row("SELECT label FROM facts", [], |row| row.get::<_, String>(0))
                .unwrap(),
            "original"
        );
        assert!(!db
            .prepare("SELECT 1 FROM replica_state")
            .unwrap()
            .exists([])
            .unwrap());
    }

    #[test]
    fn existing_material_and_user_fact_candidates_cannot_be_reinitialized() {
        let (db, configuration) = fixture();
        let mut session = Session::new(&db).unwrap();
        session.attach(Some("facts")).unwrap();
        db.execute("UPDATE facts SET label='other input'", [])
            .unwrap();
        let mut bytes = Vec::new();
        session.changeset_strm(&mut bytes).unwrap();
        let stamp = replica_commit::token(&db).unwrap();
        assert!(commit(&db, &configuration, &stamp, &bytes, None)
            .unwrap_err()
            .contains("REPLICA_BOOTSTRAP_INVALID"));
        let (target, mut joined) = fixture();
        let profile = serde_json::json!({"version":1,"tables":[{"name":"facts"}]}).to_string();
        joined.profile_hash = format!("{:x}", Sha256::digest(profile.as_bytes()));
        let join = JoinBootstrap {
            tables: vec!["facts".into()],
            sequences: BTreeMap::new(),
            profile,
            rollup: None,
        };
        for sql in [
            "UPDATE schema_meta SET value='foreign' WHERE key='local_generation'",
            "INSERT INTO schema_meta VALUES('credential','foreign')",
            "INSERT INTO schema_meta VALUES('replica:definition:foreign','{}')",
        ] {
            let (candidate, _) = fixture();
            let mut changes = Session::new(&candidate).unwrap();
            changes.attach(Some("schema_meta")).unwrap();
            candidate.execute_batch(sql).unwrap();
            let mut bytes = Vec::new();
            changes.changeset_strm(&mut bytes).unwrap();
            let before = replica_commit::token(&target).unwrap();
            let error = commit_join(&target, &joined, &before, &bytes, None, &join).unwrap_err();
            assert!(
                error.contains("REPLICA_BOOTSTRAP_INVALID"),
                "{sql}: {error}"
            );
            assert_eq!(replica_commit::token(&target).unwrap(), before);
            assert_eq!(
                target
                    .query_row(
                        "SELECT value FROM schema_meta WHERE key='local_generation'",
                        [],
                        |row| row.get::<_, String>(0)
                    )
                    .unwrap(),
                "generation"
            );
        }
        for material in [
            "INSERT INTO replica_events VALUES('original','actor',1,1,x'00FF',0)",
            "INSERT INTO replica_capture_state VALUES('main','{}',0)",
            "INSERT INTO replica_capture_batches VALUES(1,'original','{}',1,1,'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')",
        ] {
            let (db, configuration) = fixture();
            db.execute_batch(material).unwrap();
            let before = db.total_changes();
            assert!(observe(&db,&configuration).err().unwrap().contains("REPLICA_CAPTURE_MIGRATION_REQUIRED"));
            assert!(commit(&db,&configuration,&replica_commit::token(&db).unwrap(),&candidate(&configuration),None).unwrap_err().contains("REPLICA_CAPTURE_MIGRATION_REQUIRED"));
            assert_eq!(db.total_changes(),before);
        }
    }
}
