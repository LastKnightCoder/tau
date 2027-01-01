use super::*;
use sha2::{Digest, Sha256};

fn database() -> Connection {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(include_str!(
        "../../../../../packages/db-schema/schema/main.sql"
    ))
    .unwrap();
    db.execute_batch("PRAGMA foreign_keys=ON;INSERT INTO library_identity VALUES(1,'source','baseline',NULL,1);INSERT INTO schema_meta VALUES('local_generation','generation',1);
      CREATE TABLE facts(id INTEGER PRIMARY KEY AUTOINCREMENT,label TEXT NOT NULL,bytes BLOB,wide INTEGER);
      CREATE TABLE related(id INTEGER PRIMARY KEY AUTOINCREMENT,fact_id INTEGER NOT NULL REFERENCES facts(id) DEFERRABLE INITIALLY DEFERRED,tag TEXT NOT NULL);
      INSERT INTO facts VALUES(1,'original',x'CAFE',9223372036854775806);").unwrap();
    db
}
fn configuration() -> CaptureConfiguration {
    CaptureConfiguration {
        source_id: "source".into(),
        generation: "generation".into(),
        epoch: "epoch".into(),
        actor: "native".into(),
        profile_hash: "a".repeat(64),
        tables: vec!["facts".into(), "related".into()],
    }
}
fn batch(db: &Connection, id: i64) -> Vec<u8> {
    let parts = db
        .prepare("SELECT bytes,sha256 FROM replica_capture_parts WHERE batch_id=?1 ORDER BY part")
        .unwrap()
        .query_map([id], |row| {
            Ok((row.get::<_, Vec<u8>>(0)?, row.get::<_, String>(1)?))
        })
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap();
    let mut bytes = Vec::new();
    for (part, digest) in parts {
        assert_eq!(format!("{:x}", Sha256::digest(&part)), digest);
        bytes.extend(part);
    }
    let (length, parts, digest): (usize, usize, String) = db
        .query_row(
            "SELECT byte_length,part_count,payload_hash FROM replica_capture_batches WHERE id=?1",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    assert_eq!(length, bytes.len());
    assert_eq!(parts, length.div_ceil(PART_BYTES));
    assert_eq!(digest, format!("{:x}", Sha256::digest(&bytes)));
    bytes
}
fn count(db: &Connection) -> i64 {
    db.query_row("SELECT count(*) FROM replica_capture_batches", [], |r| {
        r.get(0)
    })
    .unwrap()
}

#[test]
fn unchanged_plugin_settings_do_not_create_pending_edits_on_startup() {
    let mut db = database();
    // 桌面 JSON 往返 Rust 时可能改变键顺序和小数写法，原始字节与时间都应保留。
    let original = r#"{"z":[1,true,null],"a":0.000001}"#;
    db.execute(
        "INSERT INTO plugin_kv VALUES('example','settings',?1,1)",
        [original],
    )
    .unwrap();
    let mut scope = configuration();
    scope.tables = vec!["plugin_kv".into()];
    configure(&mut db, &scope).unwrap();
    let db = super::super::main_connection::MainConnection::new(db);
    let save = |value| {
        super::super::plugin_kv::write_value(&db, "example", "settings", Some(value), false)
            .unwrap()
    };
    save(serde_json::from_str(original).unwrap());
    save(serde_json::json!({"a":1e-6,"z":[1.0,true,null]}));
    assert_eq!(count(&db), 0);
    assert_eq!(
        db.query_row(
            "SELECT value,update_time FROM plugin_kv WHERE plugin_id='example'",
            [],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
        )
        .unwrap(),
        (original.to_string(), 1)
    );
    let changed = serde_json::json!({"a":1e-6,"z":[true,1,null]});
    save(changed.clone());
    assert_eq!(count(&db), 1);
    assert_eq!(
        db.query_row(
            "SELECT value FROM plugin_kv WHERE plugin_id='example'",
            [],
            |row| row.get::<_, String>(0)
        )
        .unwrap(),
        changed.to_string()
    );
}

#[test]
fn daily_actor_settlement_is_captured_and_replay_has_only_the_declared_effects() {
    let mut source = database();
    let target = database();
    let mut scope = configuration();
    scope.tables = vec!["operation_daily_actor_counts".into()];
    configure(&mut source, &scope).unwrap();
    let tx = transaction(&source).unwrap();
    tx.execute_batch("INSERT INTO operation(operation_time,operation_id,operation_content_type) VALUES(1796986800000,1,'card'),(1796986800001,1,'card'),(1796986800002,2,'card')").unwrap();
    tx.commit().unwrap();
    assert_eq!(count(&source), 0);
    super::super::operation_counts::maintain(&source, 1796986800010, false).unwrap();
    let bytes = batch(&source, 1);
    let mut observed = rusqlite::session::Session::new(&target).unwrap();
    observed
        .attach(Some("operation_daily_actor_counts"))
        .unwrap();
    target.execute_batch("BEGIN IMMEDIATE").unwrap();
    let applied = super::super::replica_native::apply(&target, &bytes).unwrap();
    assert_eq!(applied.status, rusqlite::ffi::SQLITE_OK);
    let mut effects = Vec::new();
    observed.changeset_strm(&mut effects).unwrap();
    let expected = super::super::replica_native::ExpectedEffects::new(
        super::super::replica_native::inspect(&bytes).unwrap(),
    );
    assert!(super::super::replica_native::same_effects(&expected, &effects).unwrap());
    target.execute_batch("COMMIT").unwrap();
    assert_eq!(
        target
            .query_row(
                "SELECT actor_id,count FROM operation_daily_actor_counts",
                [],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
            )
            .unwrap(),
        ("native".into(), 2)
    );
    assert_eq!(
        target
            .query_row("SELECT count(*) FROM operation", [], |row| row
                .get::<_, i64>(0))
            .unwrap(),
        0
    );
    super::super::operation_counts::maintain(&source, 1796986800020, false).unwrap();
    assert_eq!(count(&source), 1);
}

#[test]
fn repeated_document_edits_and_daily_settlement_keep_the_capture_chain() {
    // 真机上同一正文第二次保存后，单独清除活动标记曾打断后续历史版本的增量捕获。
    let mut source = database();
    let mut scope = configuration();
    scope.tables.push("operation_daily_actor_counts".into());
    scope.tables.sort();
    configure(&mut source, &scope).unwrap();
    let before = super::super::replica_commit::token(&source).unwrap();
    for label in ["first edit", "second edit"] {
        let tx = transaction(&source).unwrap();
        tx.execute("UPDATE facts SET label=?1 WHERE id=1", [label])
            .unwrap();
        tx.execute("INSERT INTO operation(operation_time,operation_id,operation_content_type) VALUES(1796986800000,1,'content')", []).unwrap();
        tx.commit().unwrap();
        super::super::operation_counts::maintain(&source, 1796986800010, false).unwrap();
    }
    let after = super::super::replica_commit::token(&source).unwrap();
    let chain = continuation_batches(&before, &after).expect("活动维护不能打断受管写入");
    assert_eq!(chain.len() as i64, count(&source));
    let target = database();
    target.execute_batch("BEGIN IMMEDIATE").unwrap();
    for id in chain {
        let applied = super::super::replica_native::apply(&target, &batch(&source, id)).unwrap();
        assert_eq!(applied.status, rusqlite::ffi::SQLITE_OK);
    }
    target.execute_batch("COMMIT").unwrap();
    assert_eq!(
        target
            .query_row("SELECT label FROM facts WHERE id=1", [], |r| r
                .get::<_, String>(0))
            .unwrap(),
        "second edit"
    );
    assert_eq!(
        target
            .query_row(
                "SELECT SUM(count) FROM operation_daily_actor_counts",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
        1
    );
}

#[test]
fn transaction_and_fragment_journal_commit_atomically_and_replay_original_types() {
    let mut source = database();
    let target = database();
    configure(&mut source, &configuration()).unwrap();
    let tx = transaction(&source).unwrap();
    tx.execute(
        "UPDATE facts SET label='new',bytes=?1 WHERE id=1",
        [vec![7; PART_BYTES * 3 + 13]],
    )
    .unwrap();
    tx.execute("INSERT INTO related VALUES(71,1,'linked')", [])
        .unwrap();
    let original_insert = tx.last_insert_rowid();
    tx.commit().unwrap();
    assert_eq!(source.last_insert_rowid(), original_insert);
    assert_eq!(count(&source), 1);
    let bytes = batch(&source, 1);
    target.execute_batch("BEGIN IMMEDIATE").unwrap();
    let applied = super::super::replica_native::apply(&target, &bytes).unwrap();
    target.execute_batch("COMMIT").unwrap();
    assert_eq!(applied.status, rusqlite::ffi::SQLITE_OK);
    let read = |db: &Connection| {
        db.query_row("SELECT label,bytes,wide FROM facts WHERE id=1", [], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, Vec<u8>>(1)?,
                r.get::<_, i64>(2)?,
            ))
        })
        .unwrap()
    };
    assert_eq!(read(&source), read(&target));
    assert_eq!(read(&target).2, 9223372036854775806);
    let tx = transaction(&source).unwrap();
    tx.execute("UPDATE facts SET label='rolled back' WHERE id=1", [])
        .unwrap();
    tx.rollback().unwrap();
    assert_eq!(count(&source), 1);
    let tx = transaction(&source).unwrap();
    tx.execute("UPDATE facts SET label='new' WHERE id=1", [])
        .unwrap();
    tx.commit().unwrap();
    assert_eq!(count(&source), 1);
}
#[test]
fn capture_write_or_final_commit_failure_rolls_back_business_and_retains_previous_batches() {
    let mut db = database();
    configure(&mut db, &configuration()).unwrap();
    db.execute_batch("CREATE TEMP TRIGGER fail_capture BEFORE INSERT ON main.replica_capture_parts BEGIN SELECT RAISE(ABORT,'capture part fault');END").unwrap();
    let tx = transaction(&db).unwrap();
    tx.execute("UPDATE facts SET label='failed'", []).unwrap();
    assert!(tx
        .commit()
        .unwrap_err()
        .to_string()
        .contains("capture part fault"));
    assert_eq!(count(&db), 0);
    assert_eq!(
        db.query_row("SELECT label FROM facts", [], |r| r.get::<_, String>(0))
            .unwrap(),
        "original"
    );
    db.execute_batch("DROP TRIGGER fail_capture").unwrap();
    let tx = transaction(&db).unwrap();
    tx.execute("UPDATE facts SET label='accepted'", []).unwrap();
    tx.commit().unwrap();
    let original = batch(&db, 1);
    let before_failed_commit = super::super::replica_commit::token(&db).unwrap();
    let tx = transaction(&db).unwrap();
    tx.execute("INSERT INTO related VALUES(1,999,'missing parent')", [])
        .unwrap();
    assert!(tx.commit().is_err());
    assert!(continuation_batches(
        &before_failed_commit,
        &super::super::replica_commit::token(&db).unwrap()
    )
    .is_none());
    assert_eq!(count(&db), 1);
    assert_eq!(batch(&db, 1), original);
    assert!(!db
        .prepare("SELECT 1 FROM related")
        .unwrap()
        .exists([])
        .unwrap());
}
#[test]
fn savepoint_rollback_keeps_only_committed_net_changes() {
    let mut db = database();
    configure(&mut db, &configuration()).unwrap();
    let tx = transaction(&db).unwrap();
    tx.execute_batch(
        "SAVEPOINT nested;UPDATE facts SET label='not accepted';ROLLBACK TO nested;RELEASE nested",
    )
    .unwrap();
    tx.execute("INSERT INTO related VALUES(2,1,'accepted')", [])
        .unwrap();
    tx.commit().unwrap();
    let bytes = batch(&db, 1);
    let changes = super::super::replica_native::inspect(&bytes).unwrap();
    let raw = serde_json::to_value(changes).unwrap();
    assert_eq!(raw.as_array().unwrap().len(), 1);
    assert_eq!(raw[0]["table"], "related");
    let tx = transaction(&db).unwrap();
    tx.execute("INSERT INTO facts(id,label)VALUES(2,'ephemeral')", [])
        .unwrap();
    tx.execute("DELETE FROM facts WHERE id=2", []).unwrap();
    tx.commit().unwrap();
    assert_eq!(count(&db), 1);
}

#[test]
fn separate_persistent_connections_share_one_durable_capture_order_after_busy_retry() {
    let path = std::env::temp_dir().join(format!("tau-native-capture-{}.db", uuid::Uuid::new_v4()));
    let mut first = Connection::open(&path).unwrap();
    first
        .execute_batch(include_str!(
            "../../../../../packages/db-schema/schema/main.sql"
        ))
        .unwrap();
    first.execute_batch("PRAGMA foreign_keys=ON;INSERT INTO library_identity VALUES(1,'source','baseline',NULL,1);INSERT INTO schema_meta VALUES('local_generation','generation',1);CREATE TABLE facts(id INTEGER PRIMARY KEY AUTOINCREMENT,label TEXT NOT NULL);CREATE TABLE related(id INTEGER PRIMARY KEY AUTOINCREMENT,fact_id INTEGER NOT NULL REFERENCES facts(id),tag TEXT NOT NULL);INSERT INTO facts VALUES(1,'initial')").unwrap();
    configure(&mut first, &configuration()).unwrap();
    let second = Connection::open(&path).unwrap();
    let a = transaction(&first).unwrap();
    a.execute("UPDATE facts SET label='first'", []).unwrap();
    let b = transaction(&second).unwrap();
    assert!(b
        .execute("UPDATE facts SET label='stale writer'", [])
        .is_err());
    drop(b);
    a.commit().unwrap();
    let b = transaction(&second).unwrap();
    b.execute("UPDATE facts SET label='second'", []).unwrap();
    b.commit().unwrap();
    assert_eq!(count(&first), 2);
    assert_eq!(
        first
            .query_row("SELECT label FROM facts", [], |r| r.get::<_, String>(0))
            .unwrap(),
        "second"
    );
    let one = batch(&first, 1);
    let two = batch(&second, 2);
    assert_ne!(one, two);
    drop(second);
    drop(first);
    let reopened = Connection::open(&path).unwrap();
    assert_eq!(batch(&reopened, 1), one);
    assert_eq!(batch(&reopened, 2), two);
    reopened
        .execute_batch("PRAGMA foreign_keys=ON;DELETE FROM replica_capture_batches WHERE id=2")
        .unwrap();
    drop(reopened);
    let reopened = Connection::open(&path).unwrap();
    let tx = transaction(&reopened).unwrap();
    tx.execute("UPDATE facts SET label='third after reopen'", [])
        .unwrap();
    tx.commit().unwrap();
    assert!(
        reopened
            .query_row("SELECT max(id) FROM replica_capture_batches", [], |row| row
                .get::<_, i64>(0))
            .unwrap()
            > 2
    );
    assert_eq!(batch(&reopened, 1), one);
    drop(reopened);
    assert!(path.starts_with(std::env::temp_dir()));
    std::fs::remove_file(path).unwrap();
}
#[test]
fn stale_generation_schema_and_pending_capture_configuration_cannot_silently_change_scope() {
    let mut db = database();
    let config = configuration();
    configure(&mut db, &config).unwrap();
    let changes = db.total_changes();
    configure(&mut db, &config).unwrap();
    assert_eq!(changes, db.total_changes());
    let empty = super::super::capture_exchange::observe(&db, &config).unwrap();
    assert!(!empty.pending);
    assert_eq!(changes, db.total_changes());
    let tx = transaction(&db).unwrap();
    tx.execute("UPDATE facts SET label='captured'", []).unwrap();
    tx.commit().unwrap();
    let original = batch(&db, 1);
    let before = super::super::replica_commit::token(&db).unwrap();
    let observation = super::super::capture_exchange::observe(&db, &config).unwrap();
    assert!(observation.pending);
    assert_eq!(observation.stamp, before);
    assert_eq!(batch(&db, 1), original);
    let mut changed = config.clone();
    changed.actor = "another-actor".into();
    assert!(configure(&mut db, &changed)
        .unwrap_err()
        .to_string()
        .contains("REPLICA_CAPTURE_PENDING"));
    db.execute(
        "UPDATE schema_meta SET value='new-generation' WHERE key='local_generation'",
        [],
    )
    .unwrap();
    assert!(transaction(&db)
        .err()
        .unwrap()
        .to_string()
        .contains("DATABASE_REPLACED"));
    assert!(super::super::capture_exchange::observe(&db, &config).is_err());
    db.execute(
        "UPDATE schema_meta SET value='generation' WHERE key='local_generation'",
        [],
    )
    .unwrap();
    db.execute_batch("ALTER TABLE facts ADD COLUMN extra TEXT")
        .unwrap();
    assert!(transaction(&db)
        .err()
        .unwrap()
        .to_string()
        .contains("MIGRATION_REQUIRED"));
    assert!(super::super::capture_exchange::observe(&db, &config).is_err());
    assert_eq!(count(&db), 1);
}

// 会话原件小分片曾反复编译整份结构；复用语句不能复用来源或主键验证结果。
#[test]
fn scoped_writes_recheck_live_source_and_structure_after_cached_ddl_rollback() {
    let mut db = super::super::main_connection::MainConnection::new(database());
    let config = configuration();
    configure(&mut db, &config).unwrap();
    assert!(replica_scoped_writes_allowed(&db, &config, &["facts"]).unwrap());
    assert!(!replica_scoped_writes_allowed(&db, &config, &["uncaptured"]).unwrap());
    db.execute("INSERT INTO replica_state VALUES('main','source','epoch',?1,'native',0,0,0,x'CAFE',x'BEEF')",[&config.profile_hash]).unwrap();
    assert!(replica_scoped_writes_allowed(&db, &config, &["facts"]).unwrap());
    let mut stale = config.clone();
    stale.actor = "stale-actor".into();
    assert!(replica_scoped_writes_allowed(&db, &stale, &["facts"]).is_err());
    assert!(!replica_scoped_writes_allowed(&db, &config, &["uncaptured"]).unwrap());
    db.execute("UPDATE replica_state SET actor_id='different'", [])
        .unwrap();
    assert!(!replica_scoped_writes_allowed(&db, &config, &["facts"]).unwrap());
    db.execute("UPDATE replica_state SET actor_id='native'", [])
        .unwrap();
    db.execute_batch("SAVEPOINT valid_shape;DROP TABLE facts;CREATE TABLE facts(id TEXT PRIMARY KEY NOT NULL,label TEXT)").unwrap();
    validate(&db, &config).unwrap();
    db.execute_batch("CREATE TEMP TABLE facts(id INTEGER PRIMARY KEY)")
        .unwrap();
    assert!(validate(&db, &config)
        .unwrap_err()
        .to_string()
        .contains("REPLICA_CAPTURE_INVALID"));
    db.execute_batch("DROP TABLE temp.facts").unwrap();
    validate(&db, &config).unwrap();
    let prior_cookie: i64 = db
        .pragma_query_value(None, "schema_version", |row| row.get(0))
        .unwrap();
    db.execute_batch("ROLLBACK TO valid_shape;RELEASE valid_shape")
        .unwrap();
    for definition in [
        "CREATE TABLE facts(id TEXT,label TEXT)",
        "CREATE TABLE facts(id TEXT PRIMARY KEY,label TEXT)",
        "CREATE TABLE facts(id INTEGER,label TEXT,PRIMARY KEY(id,label))",
    ] {
        db.execute_batch(&format!(
            "SAVEPOINT invalid_shape;DROP TABLE facts;{definition}"
        ))
        .unwrap();
        let current_cookie: i64 = db
            .pragma_query_value(None, "schema_version", |row| row.get(0))
            .unwrap();
        assert_eq!(current_cookie, prior_cookie);
        assert!(validate(&db, &config)
            .unwrap_err()
            .to_string()
            .contains("REPLICA_CAPTURE_INVALID"));
        db.execute_batch("ROLLBACK TO invalid_shape;RELEASE invalid_shape")
            .unwrap();
    }
    assert!(replica_scoped_writes_allowed(&db, &config, &["facts"]).unwrap());
    db.execute(
        "UPDATE schema_meta SET value='changed-generation' WHERE key='local_generation'",
        [],
    )
    .unwrap();
    assert!(replica_scoped_writes_allowed(&db, &config, &["facts"])
        .unwrap_err()
        .contains("DATABASE_REPLACED"));
}

// 大库评测走生产的二进制读页处理器，避免每页经标准输入输出做 JSON 和 Base64 转换。
fn page_benchmark_bridge(path: &std::path::Path) -> String {
    use http_body_util::Full;
    use hyper::{server::conn::http1, service::service_fn, Request};
    use hyper_util::rt::TokioIo;
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let url = format!("http://{}/io", listener.local_addr().unwrap());
    let path = path.to_owned();
    listener.set_nonblocking(true).unwrap();
    std::thread::spawn(move || {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async move {
            let listener = tokio::net::TcpListener::from_std(listener).unwrap();
            while let Ok((socket, _)) = listener.accept().await {
                let _ = socket.set_nodelay(true);
                let path = path.clone();
                tokio::spawn(async move {
                    let reader = std::cell::OnceCell::new();
                    let service = service_fn(move |request: Request<hyper::body::Incoming>| {
                        if let Ok(delay) = std::env::var("TAU_PAGE_LATENCY_MS") {
                            std::thread::sleep(std::time::Duration::from_millis(
                                delay.parse().unwrap(),
                            ));
                        }
                        let reply = super::super::replica_snapshot::pages::respond(
                            "main",
                            request.map(|_| Vec::new()),
                            |scope| {
                                if scope.database != "library" {
                                    return Err("DATABASE_REPLACED".into());
                                }
                                let db = reader.get_or_init(|| {
                                    Connection::open_with_flags(
                                        &path,
                                        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
                                    )
                                    .unwrap()
                                });
                                super::super::replica_snapshot::validate_generation(db, scope)
                            },
                        );
                        std::future::ready(Ok::<_, std::convert::Infallible>(
                            reply.map(|bytes| Full::new(bytes::Bytes::from(bytes))),
                        ))
                    });
                    let _ = http1::Builder::new()
                        .serve_connection(TokioIo::new(socket), service)
                        .await;
                });
            }
        });
    });
    url
}

#[test]
#[ignore = "requires isolated persistent database and serialized native capture requests"]
fn native_capture_ports() {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use serde_json::json;
    use std::io::BufRead;
    let path = std::path::PathBuf::from(std::env::var("TAU_NATIVE_CAPTURE_DB").unwrap());
    // 旧库升级连接和正式宿主一样，成功加列后才安装依赖新字段的临时插件触发器。
    let mut db = if std::env::var("TAU_NATIVE_UPGRADE_SOURCE").as_deref() == Ok("1") {
        super::super::main_connection::MainConnection::new(Connection::open(&path).unwrap())
    } else {
        super::super::main_connection::MainConnection::open(&path).unwrap()
    };
    db.execute_batch("PRAGMA foreign_keys=ON").unwrap();
    let page_url = (std::env::var("TAU_FACT_PAGE_BENCH").as_deref() == Ok("1"))
        .then(|| page_benchmark_bridge(&path));
    if page_url.is_some() {
        super::super::replica_snapshot::receipt::tail::observe_open(&db, "library", || {
            Some(path.parent()?.join("replica-verification"))
        });
    }
    let mut join_commit_failure = false;
    for line in std::io::stdin().lock().lines() {
        let input: serde_json::Value = serde_json::from_str(&line.unwrap()).unwrap();
        if input["action"] == "stop" {
            break;
        }
        let result: Result<serde_json::Value, String> = (|| match input["action"]
            .as_str()
            .ok_or("action missing")?
        {
            "storageServer" => Ok(json!(super::super::replica_storage::validation::serve()?)),
            "storage" => super::super::replica_storage::session(
                &path.with_extension("storage"),
                "main",
                serde_json::from_value(input["payload"].clone()).map_err(|e| e.to_string())?,
            ),
            "storageIo" => {
                let bytes = STANDARD
                    .decode(input["bytes"].as_str().unwrap_or(""))
                    .map_err(|e| e.to_string())?;
                let result = super::super::replica_storage::execute(
                    "main",
                    input["token"].as_str().unwrap_or(""),
                    serde_json::from_value(input["request"].clone()).map_err(|e| e.to_string())?,
                    &bytes,
                )?;
                Ok(json!(STANDARD.encode(result)))
            }
            "failJoinCommit" => {
                join_commit_failure = true;
                Ok(json!(true))
            }
            "resumeJoinCommit" => {
                join_commit_failure = false;
                Ok(json!(true))
            }
            "registrationObserve" => {
                serde_json::to_value(super::super::replica_registration::observe(
                    &db,
                    input["generation"].as_str().ok_or("generation missing")?,
                )?)
                .map_err(|e| e.to_string())
            }
            "actorObserve" => {
                let scope =
                    serde_json::from_value(input["payload"].clone()).map_err(|e| e.to_string())?;
                serde_json::to_value(super::super::actor_replacement::observe(&db, &scope)?)
                    .map_err(|e| e.to_string())
            }
            "resourceGc" => {
                use super::super::replica_resource_gc as gc;
                let request: gc::ResourceGcRequest =
                    serde_json::from_value(input["payload"].clone()).map_err(|e| e.to_string())?;
                let plan = gc::PreparedPlan::parse(&request)?;
                let root = crate::library_resources::directory(
                    path.parent().ok_or("fixture root missing")?,
                    &request.witness.scope.configuration.source_id,
                );
                let state = crate::replica_resource_cache::pins(&root)?;
                let pinned = state.lock().map_err(|e| e.to_string())?;
                let _cache = crate::collaboration::CACHE_WRITE_LOCK
                    .lock()
                    .map_err(|e| e.to_string())?;
                gc::install(&db, &request, &plan, &pinned)
            }
            "actorReplace" => {
                let request =
                    serde_json::from_value(input["payload"].clone()).map_err(|e| e.to_string())?;
                let version: serde_json::Value = serde_json::from_str(include_str!(
                    "../../../../../packages/db-schema/schema/replication-version.json"
                ))
                .map_err(|e| e.to_string())?;
                Ok(json!(super::super::actor_replacement::replace_at_epoch(
                    &db,
                    &request,
                    version["protocolEpoch"].as_u64().ok_or("epoch missing")?
                )?))
            }
            "fileSources" => {
                let request: super::super::file_source_preparation::Request =
                    serde_json::from_value(input["request"].clone()).map_err(|e| e.to_string())?;
                super::super::file_source_preparation::prepare(&db, &request)
            }
            "pdfSources" => {
                let request: super::super::pdf_preparation::SourceRequest =
                    serde_json::from_value(input["request"].clone()).map_err(|e| e.to_string())?;
                if request.scope.database != "library" {
                    return Err("DATABASE_REPLACED: PDF fixture scope changed".into());
                }
                super::super::pdf_preparation::sources(&db, &request)
            }
            "pdfAnnotations" => {
                let request: super::super::pdf_preparation::AnnotationRequest =
                    serde_json::from_value(input["request"].clone()).map_err(|e| e.to_string())?;
                if request.scope.database != "library" {
                    return Err("DATABASE_REPLACED: PDF fixture scope changed".into());
                }
                super::super::pdf_preparation::annotations(&db, &request)
            }
            "pdfSessions" => {
                let request: super::super::pdf_session_preparation::SessionRequest =
                    serde_json::from_value(input["request"].clone()).map_err(|e| e.to_string())?;
                if request.scope.database != "library" {
                    return Err("DATABASE_REPLACED: PDF fixture scope changed".into());
                }
                super::super::pdf_session_preparation::prepare(
                    &db,
                    path.parent().ok_or("fixture root missing")?,
                    &request,
                )
            }
            "aiLease" => {
                use crate::ai::lifecycle;
                let lease = input["leaseId"].as_str().unwrap_or("");
                match input["method"].as_str() {
                    Some("acquire") => serde_json::to_value(lifecycle::acquire(
                        input["databaseName"].as_str().unwrap_or("library.db"),
                    )?)
                    .map_err(|e| e.to_string()),
                    Some("assert") => lifecycle::with_lease(lease, |value| {
                        serde_json::to_value(value).map_err(|e| e.to_string())
                    }),
                    Some("release") => {
                        lifecycle::release(lease)?;
                        Ok(json!(null))
                    }
                    _ => Err("fixture AI lease method missing".into()),
                }
            }
            "aiSession" => {
                let store = crate::ai::store::Store {
                    root: path.parent().ok_or("fixture root missing")?.into(),
                    database: "library.db".into(),
                };
                let method = input["method"]
                    .as_str()
                    .ok_or("fixture AI method missing")?;
                let apply = || {
                    store.recover()?;
                    let info = match method {
                        "create" => store.create(
                            serde_json::from_value(input["input"].clone())
                                .map_err(|e| e.to_string())?,
                        )?,
                        "commit" => store.commit(
                            serde_json::from_value(input["input"].clone())
                                .map_err(|e| e.to_string())?,
                        )?,
                        "info" => store.info(input["id"].as_str().ok_or("session missing")?)?,
                        "read" => {
                            return serde_json::to_value(store.read(
                                input["id"].as_str().ok_or("session missing")?,
                                input["offset"].as_u64().unwrap_or(0),
                            )?)
                            .map_err(|e| e.to_string())
                        }
                        "patch" => store.patch(
                            input["id"].as_str().ok_or("session missing")?,
                            input["revision"].as_str().ok_or("revision missing")?,
                            input["patch"].clone(),
                        )?,
                        "list" => {
                            return store.list(
                                input["scope"].as_str(),
                                input["domainRef"].as_str(),
                                input["filterDomain"].as_bool().unwrap_or(false),
                                input["includeArchived"].as_bool().unwrap_or(false),
                                input["offset"].as_u64().unwrap_or(0),
                                input["limit"].as_u64().unwrap_or(30),
                            )
                        }
                        "remove" => {
                            store.remove(
                                input["id"].as_str().ok_or("session missing")?,
                                input["revision"].as_str().ok_or("revision missing")?,
                            )?;
                            return Ok(json!(true));
                        }
                        _ => return Err("fixture AI method missing".into()),
                    };
                    serde_json::to_value(info).map_err(|e| e.to_string())
                };
                if let Some(lease) = input["leaseId"].as_str() {
                    if matches!(method, "read" | "info" | "list") {
                        crate::ai::lifecycle::with_lease(lease, |_| apply())
                    } else {
                        let id = input["id"]
                            .as_str()
                            .or(input["input"]["id"].as_str())
                            .or(input["input"]["sessionId"].as_str())
                            .ok_or("session missing")?;
                        crate::ai::lifecycle::with_session(lease, id, method == "commit", |_| {
                            apply()
                        })
                    }
                } else {
                    apply()
                }
            }
            "aiStage" => {
                let root = path.parent().ok_or("fixture root missing")?;
                let lease = input["leaseId"].as_str().ok_or("lease missing")?;
                let id = input["id"].as_str().unwrap_or("");
                match input["method"].as_str() {
                    Some("open") => Ok(json!(crate::ai::stage_open(root, lease)?)),
                    Some("write") => {
                        crate::ai::stage_write(
                            lease,
                            id,
                            input["offset"].as_u64().ok_or("offset missing")? as usize,
                            input["data"].as_str().ok_or("data missing")?,
                        )?;
                        Ok(json!(null))
                    }
                    Some("finish") => crate::ai::with_staged_upload(lease, id, |file| {
                        if input["discard"] == true {
                            return Ok(json!(null));
                        }
                        let request: crate::ai::store::CommitSession = serde_json::from_reader(
                            std::fs::File::open(file).map_err(|e| e.to_string())?,
                        )
                        .map_err(|e| e.to_string())?;
                        let session = request.session_id.clone();
                        crate::ai::lifecycle::with_session(lease, &session, true, |_| {
                            let store = crate::ai::store::Store {
                                root: root.into(),
                                database: "library.db".into(),
                            };
                            store.recover()?;
                            serde_json::to_value(store.commit(request)?).map_err(|e| e.to_string())
                        })
                    }),
                    _ => Err("fixture AI stage method missing".into()),
                }
            }
            "aiRun" => {
                crate::ai::set_run_active(
                    path.parent().ok_or("fixture root missing")?,
                    input["leaseId"].as_str().ok_or("lease missing")?,
                    input["runId"].as_str().unwrap_or("receive-validation"),
                    input["active"].as_bool().ok_or("run state missing")?,
                    input["sessionId"]
                        .as_str()
                        .or_else(|| input["runId"].is_null().then_some("live-pdf")),
                )?;
                Ok(json!(true))
            }
            "registrationPrepare" => {
                if input["request"]["database"] != "library" {
                    return Err("DATABASE_REPLACED: registration fixture scope changed".into());
                }
                let root = path.parent().ok_or("registration fixture root missing")?;
                let name = path
                    .file_name()
                    .and_then(|value| value.to_str())
                    .ok_or("registration fixture filename missing")?;
                let _ownership = super::super::replica_library_lock::acquire(root, name)?;
                let request: super::super::replica_registration::RegistrationScope =
                    serde_json::from_value(input["request"].clone()).map_err(|e| e.to_string())?;
                serde_json::to_value(
                    super::super::replica_registration::prepare_registration_with_plugins(
                        &db,
                        &request.generation,
                        request.local_read_only_plugins.as_deref(),
                        request.schema_tables.as_deref(),
                    )?,
                )
                .map_err(|e| e.to_string())
            }
            "bootstrapObserve" => {
                let scope: super::super::capture_exchange::CaptureScope =
                    serde_json::from_value(input["scope"].clone()).map_err(|e| e.to_string())?;
                if scope.database != "library" {
                    return Err("DATABASE_REPLACED: bootstrap fixture scope changed".into());
                }
                serde_json::to_value(super::super::replica_bootstrap::observe(
                    &db,
                    &scope.configuration,
                )?)
                .map_err(|e| e.to_string())
            }
            "bootstrapCommit" => {
                let scope: super::super::capture_exchange::CaptureScope =
                    serde_json::from_value(input["scope"].clone()).map_err(|e| e.to_string())?;
                if scope.database != "library" {
                    return Err("DATABASE_REPLACED: bootstrap fixture scope changed".into());
                }
                let bytes = STANDARD
                    .decode(input["bytes"].as_str().ok_or("bootstrap bytes missing")?)
                    .map_err(|e| e.to_string())?;
                let expected = input["expected"]
                    .as_str()
                    .ok_or("bootstrap waterline missing")?;
                let metadata_storage = input["metadataStorage"]
                    .as_u64()
                    .map(u8::try_from)
                    .transpose()
                    .map_err(|e| e.to_string())?;
                let result = if let Some(join) = input.get("join") {
                    let join = serde_json::from_value(join.clone()).map_err(|e| e.to_string())?;
                    if input["crashBefore"] == true || join_commit_failure {
                        super::super::replica_bootstrap::commit_join_for_validation(
                            &db,
                            &scope.configuration,
                            expected,
                            &bytes,
                            metadata_storage,
                            &join,
                            || {
                                if input["crashBefore"] == true {
                                    std::process::exit(96);
                                }
                                db.execute("INSERT INTO join_commit_child VALUES(1,999)", [])
                                    .map_err(|e| e.to_string())?;
                                Ok(())
                            },
                        )?
                    } else {
                        super::super::replica_bootstrap::commit_join(
                            &db,
                            &scope.configuration,
                            expected,
                            &bytes,
                            metadata_storage,
                            &join,
                        )?
                    }
                } else if let Some(kind) = input["preparation"].as_str() {
                    super::super::replica_bootstrap::commit_prepared(
                        &db,
                        &scope.configuration,
                        expected,
                        &bytes,
                        metadata_storage,
                        kind,
                    )?
                } else {
                    super::super::replica_bootstrap::commit(
                        &db,
                        &scope.configuration,
                        expected,
                        &bytes,
                        metadata_storage,
                    )?
                };
                if input["crashAfter"] == true && result.is_some() {
                    std::process::exit(98);
                }
                Ok(json!(result))
            }
            "registration" => {
                let scope: super::super::capture_exchange::CaptureScope =
                    serde_json::from_value(input["scope"].clone()).map_err(|e| e.to_string())?;
                if scope.database != "library" {
                    return Err(
                        "DATABASE_REPLACED: capture registration fixture scope changed".into(),
                    );
                }
                if let Some(profile) = input.get("profile") {
                    let tx =
                        rusqlite::Transaction::new_unchecked(&db, TransactionBehavior::Immediate)
                            .map_err(|error| error.to_string())?;
                    super::super::capture_registration::remember_profile(
                        &tx,
                        &scope.configuration,
                        profile,
                    )?;
                    tx.commit().map_err(|error| error.to_string())?;
                }
                let tx = rusqlite::Transaction::new_unchecked(&db, TransactionBehavior::Deferred)
                    .map_err(|e| e.to_string())?;
                serde_json::to_value(super::super::capture_registration::inspect(
                    &tx,
                    &scope.configuration,
                )?)
                .map_err(|e| e.to_string())
            }
            "extendCapture" => {
                let scope: super::super::capture_exchange::CaptureScope =
                    serde_json::from_value(input["scope"].clone()).map_err(|e| e.to_string())?;
                if scope.database != "library" {
                    return Err("DATABASE_REPLACED: capture extension fixture scope changed".into());
                }
                let request = serde_json::from_value(
                    json!({"previous":input["previous"],"expected":input["expected"]}),
                )
                .map_err(|e| e.to_string())?;
                let result = super::super::capture_registration::extend(
                    &db,
                    &scope.configuration,
                    &request,
                )?;
                if input["crashAfter"] == true && result.is_some() {
                    std::process::exit(97);
                }
                Ok(json!(result))
            }

            "observe" => {
                let scope: super::super::capture_exchange::CaptureScope =
                    serde_json::from_value(input["scope"].clone()).map_err(|e| e.to_string())?;
                if scope.database != "library" {
                    return Err(
                        "DATABASE_REPLACED: capture observation fixture scope changed".into(),
                    );
                }
                serde_json::to_value(super::super::capture_exchange::observe(
                    &db,
                    &scope.configuration,
                )?)
                .map_err(|e| e.to_string())
            }
            "pack" => Ok(
                json!({"packed": if input["interrupt"] == true { super::super::replica_metadata_pack::interrupt_receipt(&db)? } else { super::super::replica_metadata_pack::compact_if_eligible(&db)? }, "stamp":super::super::replica_commit::token(&db)?}),
            ),
            "bootstrapStreamInventory" => Ok(json!(
                super::super::replica_changeset_transfer::active_count()
            )),
            "sealUpgrade" => {
                let scope: super::super::capture_exchange::CaptureScope =
                    serde_json::from_value(input["scope"].clone()).map_err(|e| e.to_string())?;
                if scope.database != "library" {
                    return Err("DATABASE_REPLACED".into());
                }
                super::super::replica_changeset_transfer::seal_for_validation(
                    &db,
                    &scope,
                    input["id"].as_str().ok_or("stream id missing")?,
                    &path.with_extension("planning-changes"),
                )?;
                if input["crashAfter"] == true {
                    std::process::exit(97);
                }
                Ok(json!(true))
            }
            "bootstrapStream" => {
                if input["payload"]["scope"]["database"] != "library" {
                    return Err("DATABASE_REPLACED".into());
                }
                let request =
                    serde_json::from_value(input["payload"].clone()).map_err(|e| e.to_string())?;
                let committing = input["payload"]["command"] == "commit";
                let crash_before = committing && input["crashBefore"] == true;
                let reject = input["rejectCommit"] == true || (committing && join_commit_failure);
                if reject || crash_before {
                    db.commit_hook(Some(move || {
                        if crash_before {
                            std::process::exit(96);
                        }
                        true
                    }))
                    .map_err(|e| e.to_string())?;
                }
                let proof = super::super::replica_changeset_transfer::upgrade_proof(&request);
                let result = super::super::replica_changeset_transfer::execute(
                    &db,
                    request,
                    &path.with_extension("planning-changes"),
                );
                if let (Some((scope, proof)), Ok(serde_json::Value::String(token))) =
                    (proof, &result)
                {
                    let dir = path
                        .parent()
                        .ok_or("fixture root missing")?
                        .join("replica-verification");
                    let _ = proof.persist(scope, token, &dir, || Ok(&db));
                }
                if reject || crash_before {
                    db.commit_hook(None::<fn() -> bool>)
                        .map_err(|e| e.to_string())?;
                }
                if committing && input["crashAfter"] == true && result.is_ok() {
                    std::process::exit(98);
                }
                result
            }
            "pagesRead" => {
                let request =
                    serde_json::from_value(input["range"].clone()).map_err(|e| e.to_string())?;
                let bytes = super::super::replica_snapshot::pages::read_request("main", request)?;
                Ok(json!(STANDARD.encode(bytes)))
            }
            "snapshotReceipt" => {
                let request =
                    serde_json::from_value(input["payload"].clone()).map_err(|e| e.to_string())?;
                let directory = path
                    .parent()
                    .ok_or("fixture root missing")?
                    .join("replica-verification");
                super::super::replica_snapshot::receipt::run(request, "main", &directory, || {
                    Ok(&db)
                })
            }
            "snapshotInventory" => Ok(json!(super::super::replica_snapshot::active_count()?)),
            "snapshotOpen" => {
                if input["payload"]["scope"]["database"] != "library" {
                    return Err("DATABASE_REPLACED".into());
                }
                let request =
                    serde_json::from_value(input["payload"].clone()).map_err(|e| e.to_string())?;
                if matches!(
                    input["payload"]["purpose"].as_str(),
                    Some("capture" | "receive")
                ) {
                    let mut opened =
                        super::super::replica_snapshot::pages::open(&db, &request, "main")?;
                    if let Some(url) = &page_url {
                        opened["url"] = json!(url);
                        opened["receipt"] = json!(true);
                    }
                    return Ok(opened);
                }
                let value = if input["payload"]["purpose"] == "retention" {
                    let _cache = crate::collaboration::CACHE_WRITE_LOCK
                        .lock()
                        .map_err(|e| e.to_string())?;
                    let cache = Connection::open(
                        path.parent()
                            .ok_or("fixture root missing")?
                            .join("history-cache.db"),
                    )
                    .map_err(|e| e.to_string())?;
                    cache
                        .execute_batch(include_str!(
                            "../../../../../packages/db-schema/schema/collaboration.sql"
                        ))
                        .map_err(|e| e.to_string())?;
                    crate::content_history::prepare(&cache).map_err(|e| e.to_string())?;
                    super::super::replica_snapshot::open_material(
                        &db,
                        &request,
                        &path.with_extension("planning-snapshots"),
                        Some(cache),
                    )?
                } else {
                    super::super::replica_snapshot::open(
                        &db,
                        &request,
                        &path.with_extension("planning-snapshots"),
                    )?
                };
                let mut opened = super::super::replica_snapshot::seal(value)?;
                if matches!(
                    input["payload"]["purpose"].as_str(),
                    Some("upgrade" | "upgradeCapture")
                ) {
                    if let Some(url) = &page_url {
                        opened["url"] = json!(url);
                    }
                }
                Ok(opened)
            }
            "snapshotCheck" => {
                let request =
                    serde_json::from_value(input["payload"].clone()).map_err(|e| e.to_string())?;
                let _cache = crate::collaboration::CACHE_WRITE_LOCK
                    .lock()
                    .map_err(|e| e.to_string())?;
                super::super::replica_snapshot::check_retention(&db, &request)
            }
            "snapshotRead" => {
                if input["payload"]["scope"]["database"] != "library" {
                    return Err("DATABASE_REPLACED".into());
                }
                let request =
                    serde_json::from_value(input["payload"].clone()).map_err(|e| e.to_string())?;
                super::super::replica_snapshot::read(&db, &request)
            }
            "snapshotRelease" => {
                let request =
                    serde_json::from_value(input["payload"].clone()).map_err(|e| e.to_string())?;
                super::super::replica_snapshot::release(&request)?;
                Ok(json!(null))
            }
            "snapshot" => {
                let (stamp, image) = super::super::replica_commit::snapshot(&db)?;
                Ok(json!({"stamp":stamp,"image":STANDARD.encode(image)}))
            }
            "diagnosticQuery" => {
                let request: super::super::replica_exchange::DiagnosticRequest =
                    serde_json::from_value(input["payload"].clone())
                        .map_err(|error| error.to_string())?;
                if request.database != "library" {
                    return Err("DATABASE_REPLACED".into());
                }
                super::super::replica_exchange::diagnostic_query(
                    &db,
                    &request.generation,
                    &request.sql,
                )
            }
            "endpoint" => {
                let request =
                    serde_json::from_value(input["payload"].clone()).map_err(|e| e.to_string())?;
                let reject = input["rejectCommit"] == true;
                if reject {
                    db.commit_hook(Some(|| true)).map_err(|e| e.to_string())?;
                }
                let reply = super::super::replica_exchange::execute(&db, &request);
                if reject {
                    db.commit_hook(None::<fn() -> bool>)
                        .map_err(|e| e.to_string())?;
                }
                let reply = reply?;
                if input["crashAfter"] == true && reply.value["applied"] == true {
                    std::process::exit(95);
                }
                Ok(reply.value)
            }
            "upgrade" => {
                use super::super::replica_upgrade::{self, UpgradeRequest};
                let request: UpgradeRequest =
                    serde_json::from_value(input["payload"].clone()).map_err(|e| e.to_string())?;
                match request {
                    UpgradeRequest::Replay { scope, id, step } => {
                        let directory = path
                            .parent()
                            .ok_or("fixture root missing")?
                            .join("replica-verification");
                        replica_upgrade::disk::run(&scope, &id, *step, &directory, || Ok(&db))
                    }
                    UpgradeRequest::Pending => Ok(
                        json!({"database":"library","pending":replica_upgrade::pending::read(&db)?.is_some()}),
                    ),
                    UpgradeRequest::Handoff { scope, id } => {
                        if scope.database != "library" {
                            return Err("DATABASE_REPLACED".into());
                        }
                        Ok(
                            json!({"database":"library","pending":replica_upgrade::pending::handoff(&db,&scope,&id)?}),
                        )
                    }
                    UpgradeRequest::Begin {
                        scope,
                        tables,
                        policies,
                    } => {
                        if scope.database != "library" {
                            return Err("DATABASE_REPLACED".into());
                        }
                        replica_upgrade::pending::begin(&db, &scope, tables, &policies)?;
                        super::super::migrator::ensure_main_schema(&db)?;
                        super::super::migrator::finish_main_schema_data_migrations(&db)?;
                        Ok(json!({"prepared":true}))
                    }
                    UpgradeRequest::Resume { scope } => {
                        if scope.database != "library" {
                            return Err("DATABASE_REPLACED".into());
                        }
                        let token = super::super::replica_changeset_transfer::resume_upgrade(
                            &db,
                            &scope,
                            &path.with_extension("planning-changes"),
                        )?;
                        Ok(json!({"resumed":token.is_some()}))
                    }
                    UpgradeRequest::AddColumn { scope, plan } => {
                        if scope.database != "library" {
                            return Err("DATABASE_REPLACED".into());
                        }
                        let directory = path
                            .parent()
                            .ok_or("fixture root missing")?
                            .join("replica-verification");
                        let reject = input["rejectCommit"] == true;
                        if reject {
                            db.commit_hook(Some(|| true)).map_err(|e| e.to_string())?;
                        }
                        let result =
                            replica_upgrade::nullable::apply(&db, &directory, &scope, &plan);
                        if reject {
                            db.commit_hook(None::<fn() -> bool>)
                                .map_err(|e| e.to_string())?;
                        }
                        result
                    }
                    UpgradeRequest::Observe => {
                        let generation = super::super::schema::database_generation(&db)?;
                        Ok(
                            json!({"database":"library","boundary":replica_upgrade::pending::read(&db)?,"required":replica_upgrade::required(&db)?,"observation":super::super::replica_registration::observe(&db,&generation)?}),
                        )
                    }
                    UpgradeRequest::Preview { scope } => replica_upgrade::preview(&db, &scope),
                    UpgradeRequest::Materials { scope, profiles } => {
                        replica_upgrade::materials(&db, &scope, &profiles)
                    }
                    UpgradeRequest::Commit { request } => {
                        Ok(json!({"token":replica_upgrade::commit(&db,&request)?}))
                    }
                }
            }
            "tail" => {
                let request =
                    serde_json::from_value(input["request"].clone()).map_err(|e| e.to_string())?;
                let tx = db.transaction().map_err(|e| e.to_string())?;
                serde_json::to_value(super::super::capture_exchange::tail(&tx, &request)?)
                    .map_err(|e| e.to_string())
            }
            "inverse" => {
                let scope: super::super::capture_exchange::CaptureScope =
                    serde_json::from_value(input["scope"].clone()).map_err(|e| e.to_string())?;
                let receipt =
                    serde_json::from_value(input["receipt"].clone()).map_err(|e| e.to_string())?;
                Ok(json!(STANDARD.encode(
                    super::super::capture_exchange::inverse(&db, &receipt, &scope)?
                )))
            }
            "supplyCapture" => {
                let supply: super::super::capture_isolation::Supply =
                    serde_json::from_value(input["payload"].clone()).map_err(|e| e.to_string())?;
                let root = path.parent().ok_or("fixture root missing")?;
                let source: String = db
                    .query_row(
                        "SELECT source_id FROM library_identity WHERE id=1",
                        [],
                        |r| r.get(0),
                    )
                    .map_err(|e| e.to_string())?;
                let directory = crate::library_resources::directory(root, &source);
                let file = root.join("supply.dat");
                let manifest =
                    crate::replica_resource_files::import(&directory, &file, &|| Ok(()))?;
                supply
                    .install(&db, &directory, &source, &manifest)
                    .map(serde_json::Value::String)
            }
            "repairCapture" => super::super::capture_isolation::repair(
                &db,
                serde_json::from_value(input["payload"].clone()).map_err(|e| e.to_string())?,
            ),
            "convert" => {
                let scope =
                    serde_json::from_value(input["scope"].clone()).map_err(|e| e.to_string())?;
                let receipts: Vec<super::super::capture_exchange::CaptureReceipt> =
                    serde_json::from_value(input["receipts"].clone()).map_err(|e| e.to_string())?;
                let bytes = STANDARD
                    .decode(input["bytes"].as_str().ok_or("metadata bytes missing")?)
                    .map_err(|e| e.to_string())?;
                let expected = input["expected"].as_str().ok_or("stamp missing")?;
                let result = if let Some(digest) = input["recovery"].as_str() {
                    super::super::inline_capture::commit(
                        &db,
                        path.parent().ok_or("backup root")?,
                        &scope,
                        expected,
                        super::super::replica_commit::Changes::Flat(&bytes),
                        digest,
                        input["witness"].as_str(),serde_json::from_value::<Option<super::super::capture_isolation::Isolation>>(input["isolation"].clone()).map_err(|e|e.to_string())?.as_ref(),
                    )?
                } else {
                    let proof: Option<super::super::replica_snapshot::receipt::CommitReceipt> =
                        serde_json::from_value(input["receipt"].clone())
                            .map_err(|e| e.to_string())?;
                    let directory = path
                        .parent()
                        .ok_or("fixture root missing")?
                        .join("replica-verification");
                    let install = proof.as_ref().and_then(|proof| {
                        super::super::replica_snapshot::receipt::Install::new(
                            proof, &scope, "main", &directory, true,
                        )
                    });
                    let result = super::super::capture_exchange::commit_with_witness(
                        &db,
                        &scope,
                        expected,
                        &bytes,
                        &receipts,
                        input["witness"].as_str(),
                        install.as_ref(),
                    )?;
                    if let (Some(install), Some(stamp)) = (install.as_ref(), result.as_deref()) {
                        install.finish(&db, stamp);
                    }
                    result
                };
                if input["crashAfter"] == true && result.is_some() {
                    std::process::exit(94);
                }
                Ok(json!(result))
            }
            "failConversion" => {
                db.execute_batch("CREATE TEMP TRIGGER fail_conversion BEFORE DELETE ON main.replica_capture_batches BEGIN SELECT RAISE(ABORT,'native conversion fault');END").map_err(|e|e.to_string())?;
                Ok(json!(true))
            }
            "resumeConversion" => {
                db.execute_batch("DROP TRIGGER fail_conversion")
                    .map_err(|e| e.to_string())?;
                Ok(json!(true))
            }
            "crashConversion" => {
                db.create_scalar_function(
                    "tau_conversion_abort",
                    0,
                    rusqlite::functions::FunctionFlags::SQLITE_UTF8,
                    |_| -> rusqlite::Result<i64> { std::process::exit(94) },
                )
                .map_err(|e| e.to_string())?;
                db.execute_batch("CREATE TEMP TRIGGER crash_conversion BEFORE DELETE ON main.replica_capture_batches BEGIN SELECT tau_conversion_abort();END").map_err(|e|e.to_string())?;
                Ok(json!(true))
            }
            "write" => {
                let tx = transaction(&db).map_err(|e| e.to_string())?;
                tx.execute_batch(input["sql"].as_str().ok_or("fixture SQL missing")?)
                    .map_err(|e| e.to_string())?;
                tx.commit().map_err(|e| e.to_string())?;
                Ok(json!(true))
            }
            "settleOperationCounts" => {
                super::super::operation_counts::maintain(
                    &db,
                    input["now"].as_i64().ok_or("maintenance time missing")?,
                    true,
                )?;
                Ok(json!(true))
            }
            "unmanaged" => {
                db.execute_batch(input["sql"].as_str().ok_or("fixture SQL missing")?)
                    .map_err(|e| e.to_string())?;
                Ok(json!(true))
            }
            "business" => {
                let zone = super::super::calendar_time::CalendarTimeZone(chrono_tz::UTC);
                let result = match input["kind"].as_str().ok_or("business kind missing")? {
                    "pdfInk" => {
                        super::super::ebooks::ink::tests::request(&mut db, &input["request"])
                    }
                    "quickCard" => super::super::create_quick_card_in(
                        &mut db,
                        serde_json::from_value(input["request"].clone())
                            .map_err(|error| error.to_string())?,
                        "library",
                    )
                    .and_then(|card| serde_json::to_value(card).map_err(|error| error.to_string())),
                    "restore" => super::super::plugin_data::restore(
                        &mut db,
                        "capture-business",
                        input["id"].as_i64().ok_or("restore id missing")?,
                        Some(zone),
                    ),
                    "directory" => super::super::plugin_directories::write(
                        &mut db,
                        "capture-business",
                        &input["request"],
                    ),
                    "todo" => super::super::plugin_tasks::write_todo(
                        &mut db,
                        "capture-business",
                        &input["request"],
                        zone,
                        &std::collections::HashMap::new(),
                    ),
                    "calendar" => super::super::plugin_tasks::write_calendar(
                        &mut db,
                        "capture-business",
                        &input["request"],
                        zone,
                    ),
                    "readTodo" => super::super::plugin_schedule_data::get(
                        &db,
                        "todo",
                        input["id"].as_str().ok_or("todo id missing")?,
                        zone,
                        &std::collections::HashMap::new(),
                    ),
                    "readEvent" => super::super::plugin_schedule_data::get(
                        &db,
                        "event",
                        input["id"].as_str().ok_or("event id missing")?,
                        zone,
                        &std::collections::HashMap::new(),
                    ),
                    "plugin" => super::super::write_plugin_data_in(
                        &mut db,
                        "capture-fixture",
                        "capture-business",
                        &input["request"],
                    ),
                    "pluginKv" => {
                        let request = &input["request"];
                        super::super::plugin_kv::write_value(
                            &db,
                            request["pluginId"].as_str().ok_or("plugin absent")?,
                            request["key"].as_str().ok_or("key absent")?,
                            request.get("value").cloned(),
                            request["remove"] == true,
                        )?;
                        Ok(json!(true))
                    }
                    "pluginReserve" => {
                        super::super::plugin_entities::next_id(&db).map(|id| json!(id.to_string()))
                    }
                    "readPluginEntity" => super::super::plugin_entities::read(
                        &db,
                        input["pluginId"].as_str().unwrap_or("capture-business"),
                        &input["request"],
                        "capture-fixture",
                    ),
                    "pluginOwn" => {
                        let plugin = input["pluginId"].as_str().unwrap_or("capture-business");
                        let request = &input["request"];
                        let tx = db.transaction().map_err(|e| e.to_string())?;
                        let value = if request["method"]
                            .as_str()
                            .is_some_and(|method| method.starts_with("record."))
                        {
                            super::super::plugin_records::write(&tx, plugin, request)?
                        } else {
                            super::super::plugin_entities::write(&tx, plugin, request)?
                        };
                        tx.commit().map_err(|e| e.to_string())?;
                        Ok(value)
                    }
                    "readPluginRecord" => super::super::plugin_records::read(
                        &db,
                        input["pluginId"].as_str().unwrap_or("capture-business"),
                        &input["request"],
                        "capture-fixture",
                    ),
                    "flashcard" => super::super::flashcard::plugin_call(
                        &mut db,
                        input["method"].as_str().ok_or("flashcard method missing")?,
                        input["request"].clone(),
                    ),
                    "flashcardNativePaths" => {
                        serde_json::to_value(super::super::flashcard::stress_native_writes(
                            &mut db,
                            input["request"].clone(),
                        )?)
                        .map_err(|error| error.to_string())
                    }
                    "flashcardReview" => {
                        serde_json::to_value(super::super::flashcard::submit_review(
                            &mut db,
                            serde_json::from_value(input["request"].clone())
                                .map_err(|e| e.to_string())?,
                        )?)
                        .map_err(|e| e.to_string())
                    }
                    "diary" => serde_json::to_value(super::super::diary::upsert_entry(
                        &mut db,
                        serde_json::from_value(input["request"].clone())
                            .map_err(|e| e.to_string())?,
                    )?)
                    .map_err(|e| e.to_string()),
                    "deleteDiary" => super::super::diary::delete_entry(
                        &mut db,
                        input["request"]["id"].as_i64().ok_or("diary id missing")?,
                    )
                    .map(|id| json!(id)),
                    "diaryTag" => serde_json::to_value(super::super::diary::upsert_tag_setting(
                        &mut db,
                        input["request"]["name"]
                            .as_str()
                            .ok_or("tag name missing")?,
                        input["request"]["color"]
                            .as_str()
                            .ok_or("tag color missing")?,
                    )?)
                    .map_err(|e| e.to_string()),
                    "statement" => db
                        .execute(input["sql"].as_str().ok_or("statement missing")?, [])
                        .map(|changed| json!(changed))
                        .map_err(|e| e.to_string()),
                    "transaction" => {
                        let tx = db.transaction().map_err(|e| e.to_string())?;
                        tx.execute_batch(input["sql"].as_str().ok_or("transaction input missing")?)
                            .map_err(|e| e.to_string())?;
                        tx.commit().map_err(|e| e.to_string())?;
                        Ok(json!(true))
                    }
                    _ => Err("unknown business kind".into()),
                };
                if result.is_ok() && input["crashAfter"] == true {
                    std::process::exit(93);
                }
                result
            }
            "importResource" => {
                let scope: crate::library_resources::ResourceScope =
                    serde_json::from_value(input["scope"].clone()).map_err(|e| e.to_string())?;
                let source = crate::library_resources::scope(&db, &scope)?;
                let root = crate::library_resources::directory(
                    path.parent().ok_or("fixture root missing")?,
                    &source,
                );
                let manifest = crate::replica_resource_files::import(
                    &root,
                    std::path::Path::new(input["path"].as_str().ok_or("resource path missing")?),
                    &|| Ok(()),
                )?;
                crate::library_resources::remember(
                    &mut db,
                    &scope,
                    &source,
                    &manifest,
                    &crate::replica_resource_files::file_path(&root, &manifest),
                    true,
                )?;
                if input["crashAfter"] == true {
                    std::process::exit(93);
                }
                Ok(json!(format!("tau-resource:{}", manifest.root_hash)))
            }
            "libraryResource" => {
                use crate::library_resources::{self, ResourceAction, ResourceRequest};
                let request: ResourceRequest =
                    serde_json::from_value(input["payload"].clone()).map_err(|e| e.to_string())?;
                if request.scope.expected_database_name != "library" {
                    return Err("DATABASE_REPLACED: resource fixture scope changed".into());
                }
                let source = library_resources::scope(&db, &request.scope)?;
                if matches!(request.action, ResourceAction::ReadSyncState) {
                    return library_resources::read_sync_state(
                        &db,
                        &request.scope,
                        &request.reference,
                    );
                }
                let root = library_resources::directory(
                    path.parent().ok_or("fixture root missing")?,
                    &source,
                );
                if matches!(
                    request.action,
                    ResourceAction::Prepare
                        | ResourceAction::Archive
                        | ResourceAction::ArchiveLegacy
                ) {
                    if request.reference.starts_with("tau-resource:") {
                        if !library_resources::has_material(&db, &request.reference)? {
                            return Err("RESOURCE_PENDING: fixture manifest absent".into());
                        }
                        return Ok(json!(request.reference));
                    }
                    if matches!(request.action, ResourceAction::ArchiveLegacy)
                        && (request.reference.starts_with("tau-collab-local:")
                            || request.reference.starts_with("tau-collab-asset:")
                            || library_resources::legacy_missing_source(
                                path.parent().ok_or("fixture root missing")?,
                                &request.reference,
                                &request.scope.expected_database_name,
                            )?)
                    {
                        return library_resources::remember_unavailable(
                            &db,
                            &request.scope,
                            &request.reference,
                        )
                        .map(serde_json::Value::String);
                    }
                    let file = library_resources::managed_source_for_library(
                        path.parent().ok_or("fixture root missing")?,
                        &request.reference,
                        &request.scope.expected_database_name,
                    )?;
                    let manifest = crate::replica_resource_files::import(&root, &file, &|| Ok(()))?;
                    library_resources::remember(
                        &mut db,
                        &request.scope,
                        &source,
                        &manifest,
                        &crate::replica_resource_files::file_path(&root, &manifest),
                        true,
                    )?;
                    return Ok(json!(format!("tau-resource:{}", manifest.root_hash)));
                }
                let cache = crate::replica_resource_cache::pins(&root)?;
                let mut pinned = cache.lock().map_err(|_| "cache fixture poisoned")?;
                if matches!(request.action, ResourceAction::CacheInventory) {
                    return crate::replica_resource_cache::inventory(
                        &db,
                        &root,
                        &pinned,
                        path.parent().ok_or("fixture root missing")?,
                    );
                }
                if matches!(request.action, ResourceAction::RetentionPins) {
                    return crate::replica_resource_cache::retention_pins(&db, &pinned);
                }
                let manifest = library_resources::read_manifest(&db, &request.reference)?
                    .ok_or("RESOURCE_PENDING: fixture manifest absent")?;
                let check = || Ok(());
                if let Some(value) = library_resources::SyncInput::inspect(&db, &request)?
                    .ready(&request, &root, &manifest)?
                {
                    return Ok(value);
                }
                let mut execute = |request: &ResourceRequest| -> Result<serde_json::Value, String> {
                    library_resources::scope(&db, &request.scope)?;
                    match request.action {
                        ResourceAction::Resolve | ResourceAction::ResolveSession => {
                            if !crate::replica_resource_files::assemble(&root, &manifest, &check)? {
                                library_resources::forget_missing(&db, &manifest.root_hash)?;
                                return Ok(serde_json::Value::Null);
                            }
                            let file = library_resources::remember_resolution(
                                &mut db,
                                request,
                                &source,
                                &manifest,
                                &root,
                                &mut pinned,
                            )?;
                            if input["crashAfter"] == true {
                                std::process::exit(96);
                            }
                            Ok(json!(file.to_string_lossy()))
                        }
                        ResourceAction::ReadChunk => {
                            Ok(crate::replica_resource_files::recover_chunk(
                                &root,
                                &manifest,
                                request.chunk.ok_or("chunk absent")?,
                                &check,
                            )?
                            .map(|bytes| json!(STANDARD.encode(bytes)))
                            .unwrap_or(serde_json::Value::Null))
                        }
                        ResourceAction::InstallChunk | ResourceAction::QuarantineChunk => {
                            let part = manifest
                                .chunks
                                .get(request.chunk.ok_or("chunk absent")?)
                                .ok_or("chunk out of bounds")?;
                            let raw = request.bytes.as_ref().ok_or("chunk bytes absent")?;
                            if raw.len() > (crate::chunked_sync::protocol().chunk_bytes / 3 + 1) * 4
                            {
                                return Err("chunk budget exceeded".into());
                            }
                            let bytes = STANDARD.decode(raw).map_err(|e| e.to_string())?;
                            crate::replica_resource_files::persist_chunk(
                                &root,
                                part,
                                &bytes,
                                matches!(request.action, ResourceAction::QuarantineChunk),
                                &check,
                            )?;
                            if input["crashAfter"] == true {
                                std::process::exit(96);
                            }
                            Ok(json!(true))
                        }
                        ResourceAction::EvictCache => {
                            if pinned.contains(&manifest.root_hash) {
                                return Ok(json!(0));
                            }
                            crate::replica_resource_cache::evict(
                                &mut db,
                                path.parent().ok_or("fixture root missing")?,
                                &root,
                                &manifest,
                                &pinned,
                                &check,
                            )
                            .map(|freed| json!(freed))
                        }
                        ResourceAction::Prepare
                        | ResourceAction::Archive
                        | ResourceAction::ArchiveLegacy
                        | ResourceAction::VerifyLegacy
                        | ResourceAction::RetentionPins
                        | ResourceAction::ReadSyncInput
                        | ResourceAction::ReadSyncState
                        | ResourceAction::CacheInventory => {
                            Err("fixture imports use managed resource preparation".into())
                        }
                    }
                };
                if matches!(request.action, ResourceAction::ReadSyncInput) {
                    library_resources::read_sync_input(&request, &mut execute)
                } else {
                    execute(&request)
                }
            }
            "configure" => {
                configure(
                    &mut db,
                    &serde_json::from_value(input["configuration"].clone())
                        .map_err(|e| e.to_string())?,
                )
                .map_err(|e| e.to_string())?;
                Ok(json!(true))
            }
            "readContent" => super::super::resource_input_read(
                &db,
                input["id"].as_i64().ok_or("content id missing")?,
            ),
            "preparationPage" => {
                let payload: super::super::content_preparation::ContentPreparationPagePayload =
                    serde_json::from_value(input["payload"].clone()).map_err(|e| e.to_string())?;
                if payload.expected_database_name != "library" {
                    return Err("DATABASE_REPLACED: preparation fixture scope changed".into());
                }
                serde_json::to_value(super::super::content_preparation::read_page(&db, &payload)?)
                    .map_err(|e| e.to_string())
            }
            "prepareHistory"
            | "readHistoryCache"
            | "writeHistoryCache"
            | "readCacheRecovery"
            | "confirmHistoryCache"
            | "readLocalPreparation" => {
                let cache = path
                    .parent()
                    .ok_or("fixture root missing")?
                    .join("history-cache.db");
                let mut connection = Connection::open(&cache).map_err(|e| e.to_string())?;
                connection
                    .execute_batch(include_str!(
                        "../../../../../packages/db-schema/schema/collaboration.sql"
                    ))
                    .map_err(|e| e.to_string())?;
                crate::content_history::prepare(&connection).map_err(|e| e.to_string())?;
                if input["action"] == "confirmHistoryCache" {
                    let payload: super::super::ContentCacheConfirmation =
                        serde_json::from_value(input["payload"].clone())
                            .map_err(|error| error.to_string())?;
                    if payload.expected_database_name != "library"
                        || !super::super::content_preparation::receipt_matches(&db, &payload)?
                    {
                        return Ok(json!(false));
                    }
                    return crate::collaboration::local_preparation::confirm_cache(
                        &mut connection,
                        &payload,
                    )
                    .map(|confirmed| json!(confirmed));
                }
                if input["action"] == "readLocalPreparation" {
                    let payload: crate::collaboration::LocalCachePreparationPayload =
                        serde_json::from_value(input["payload"].clone())
                            .map_err(|error| error.to_string())?;
                    if payload.expected_database_name != "library" {
                        return Err("DATABASE_REPLACED: preparation fixture scope changed".into());
                    }
                    let source = super::super::content_preparation::scope(
                        &db,
                        &payload.expected_generation,
                    )?;
                    return crate::collaboration::read_local_preparation(
                        &db,
                        &connection,
                        payload,
                        &source,
                        input["recovery"] == true,
                    );
                }
                if input["action"] == "readCacheRecovery" {
                    return crate::collaboration::read_cache_recovery(
                        &connection,
                        serde_json::from_value(input["payload"].clone())
                            .map_err(|e| e.to_string())?,
                    );
                }
                if input["action"] == "readHistoryCache" {
                    return crate::collaboration::read_cache(
                        &mut connection,
                        input["id"].as_str().ok_or("cache id missing")?,
                    );
                }
                if input["action"] == "writeHistoryCache" {
                    let payload = serde_json::from_value(input["payload"].clone())
                        .map_err(|e| e.to_string())?;
                    let revision = if input["snapshot"] == true {
                        crate::collaboration::write_cache_snapshot(&mut connection, payload)?
                    } else {
                        crate::collaboration::write_cache_update(&mut connection, payload)?
                    };
                    return Ok(json!(revision));
                }
                drop(connection);
                let payload =
                    serde_json::from_value(input["payload"].clone()).map_err(|e| e.to_string())?;
                serde_json::to_value(crate::history_preparation::prepare(
                    &mut db, &cache, &payload,
                )?)
                .map_err(|e| e.to_string())
            }
            "readHistoryResources" => {
                let scope =
                    serde_json::from_value(input["scope"].clone()).map_err(|e| e.to_string())?;
                serde_json::to_value(crate::history_resources::read_candidate(&mut db, &scope)?)
                    .map_err(|e| e.to_string())
            }
            "commitHistoryResources" => {
                let request =
                    serde_json::from_value(input["request"].clone()).map_err(|e| e.to_string())?;
                crate::history_resources::commit(&mut db, &request)?;
                Ok(json!(true))
            }
            "armCrash" => {
                db.create_scalar_function(
                    "tau_capture_abort",
                    0,
                    rusqlite::functions::FunctionFlags::SQLITE_UTF8,
                    |_| -> rusqlite::Result<i64> { std::process::exit(93) },
                )
                .map_err(|e| e.to_string())?;
                db.execute_batch("CREATE TEMP TRIGGER crash_capture BEFORE UPDATE ON main.replica_capture_batches BEGIN SELECT tau_capture_abort();END").map_err(|e|e.to_string())?;
                Ok(json!(true))
            }
            "updateContent" => {
                super::super::update_content_snapshot(
                    &mut db,
                    &serde_json::from_value(input["payload"].clone()).map_err(|e| e.to_string())?,
                    "library",
                )?;
                if input["crashAfter"] == true {
                    std::process::exit(93);
                }
                Ok(json!(true))
            }
            "reopen" => {
                db = super::super::main_connection::MainConnection::open(&path)
                    .map_err(|e| e.to_string())?;
                db.execute_batch("PRAGMA foreign_keys=ON")
                    .map_err(|e| e.to_string())?;
                Ok(json!(true))
            }
            "fail" => {
                db.execute_batch("CREATE TEMP TRIGGER fail_capture BEFORE INSERT ON main.replica_capture_parts BEGIN SELECT RAISE(ABORT,'native capture fault');END").map_err(|e|e.to_string())?;
                Ok(json!(true))
            }
            "resume" => {
                db.execute_batch("DROP TRIGGER fail_capture")
                    .map_err(|e| e.to_string())?;
                Ok(json!(true))
            }
            "batch" => Ok(json!(
                STANDARD.encode(batch(&db, input["id"].as_i64().ok_or("batch id missing")?))
            )),
            _ => Err("unknown native capture action".into()),
        })();
        println!(
            "TAU_NATIVE_CAPTURE_REPLY:{}",
            match result {
                Ok(value) => json!({"ok":value}),
                Err(error) => json!({"error":error}),
            }
        );
        std::io::stdout().flush().unwrap();
    }
}
