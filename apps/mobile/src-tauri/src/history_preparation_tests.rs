use super::*;
use crate::content_history::{self, ContentHistoryWrite};
use base64::{engine::general_purpose::STANDARD, Engine};

struct Fixture {
    directory: std::path::PathBuf,
    db: Connection,
    cache: Connection,
    request: HistoryPreparationPayload,
}
impl Fixture {
    fn new() -> Self {
        let directory =
            std::env::temp_dir().join(format!("tau-native-history-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&directory).unwrap();
        let db = Connection::open(directory.join("library.db")).unwrap();
        db.execute_batch(include_str!(
            "../../../../packages/db-schema/schema/main.sql"
        ))
        .unwrap();
        db.execute_batch("PRAGMA foreign_keys=ON;INSERT INTO schema_meta(key,value,updated_at)VALUES('local_generation','generation',1);INSERT INTO library_identity VALUES(1,'library','base',NULL,1);
          INSERT INTO contents(id,create_time,update_time,content,count,ref_count)VALUES(7,1,1,'[]',0,1);
          INSERT INTO content_documents(content_id,document_id,format_version,contract_ids,revision)VALUES(7,'document',4,'[]','revision');").unwrap();
        let cache = Connection::open(directory.join("cache.db")).unwrap();
        cache
            .execute_batch(include_str!(
                "../../../../packages/db-schema/schema/collaboration.sql"
            ))
            .unwrap();
        content_history::prepare(&cache).unwrap();
        let mut f = Self {
            directory,
            db,
            cache,
            request: HistoryPreparationPayload {
                expected_database_name: "library".into(),
                expected_generation: "generation".into(),
                content_id: 7,
                expected_created_at: 1,
                expected_source_id: "library".into(),
                expected_document_id: "document".into(),
                expected_revision: "revision".into(),
                expected_state_hash: String::new(),
                cache_prefix: None,
            },
        };
        let state = b"original body";
        f.set_state(state);
        let id = f.cache_id();
        let metadata = f.metadata();
        f.cache
            .execute(
                "INSERT INTO sessions VALUES(?1,?2,?3,?4)",
                params![
                    id,
                    metadata.to_string(),
                    state.to_vec(),
                    f.request.expected_state_hash
                ],
            )
            .unwrap();
        content_history::record(&f.cache, &metadata, state, true, None).unwrap();
        f
    }
    fn cache_id(&self) -> String {
        format!(
            "local:library:document:{}",
            self.request.expected_generation
        )
    }
    fn metadata(&self) -> Value {
        json!({"id":self.cache_id(),"mode":"local","pending":true,"baselineId":"baseline","epoch":0,"source":{"databaseName":"library","contentId":7,"contentCreatedAt":1,"librarySourceId":"library","contentDocumentId":"document","generation":self.request.expected_generation}})
    }
    fn set_state(&mut self, state: &[u8]) {
        self.request.expected_state_hash = format!("{:x}", Sha256::digest(state));
        self.db.execute("INSERT INTO content_document_states(content_id,projection_revision,state_hash,state)VALUES(7,'revision',?1,?2) ON CONFLICT(content_id)DO UPDATE SET state_hash=excluded.state_hash,state=excluded.state",params![self.request.expected_state_hash,state]).unwrap();
    }
    fn append(&self, operation: &str, bytes: &[u8]) {
        let write: ContentHistoryWrite =
            serde_json::from_value(json!({"operationId":operation})).unwrap();
        content_history::record(&self.cache, &self.metadata(), bytes, false, Some(&write)).unwrap();
        self.cache
            .execute(
                "INSERT INTO updates(document_id,state,hash)VALUES(?1,?2,?3)",
                params![
                    self.cache_id(),
                    bytes,
                    format!("{:x}", Sha256::digest(bytes))
                ],
            )
            .unwrap();
    }
    fn receipt(&self) {
        let revision = crate::collaboration::cache_revision(&self.cache, &self.cache_id()).unwrap();
        self.db.execute("INSERT INTO content_document_cache_receipts VALUES(7,?1,?2,?3) ON CONFLICT(content_id,cache_id)DO UPDATE SET cache_revision=excluded.cache_revision,state_hash=excluded.state_hash",params![self.cache_id(),revision,self.request.expected_state_hash]).unwrap();
    }
    fn run(&mut self) -> HistoryPreparationResult {
        prepare(
            &mut self.db,
            &self.directory.join("cache.db"),
            &self.request,
        )
        .unwrap()
    }
    fn count(&self) -> i64 {
        self.db
            .query_row("SELECT count(*) FROM content_history_versions", [], |r| {
                r.get(0)
            })
            .unwrap()
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.directory);
    }
}

#[test]
fn committed_cache_prefix_is_archived_and_sealed_but_later_input_keeps_previous_watermark() {
    let mut f = Fixture::new();
    f.append("edit-one", b"delta one");
    assert!(!f.run().prepared);
    assert_eq!(f.count(), 0);
    f.set_state(b"body including delta one");
    f.receipt();
    assert!(f.run().prepared);
    assert_eq!(f.count(), 2);
    let original: Vec<(String, String, Vec<u8>)> =
        f.db.prepare("SELECT id,metadata,state FROM content_history_versions ORDER BY id")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
    assert!(f.cache.query_row("SELECT json_extract(metadata,'$.sealed') FROM local_content_history WHERE operation_id='edit-one'",[],|r|r.get::<_,bool>(0)).unwrap());
    assert!(f.run().prepared);
    assert_eq!(f.count(), 2);
    f.append("edit-two", b"late delta");
    assert!(!f.run().prepared);
    assert_eq!(f.count(), 2);
    f.set_state(b"body including both deltas");
    f.receipt();
    assert!(f.run().prepared);
    assert_eq!(f.count(), 3);
    for (id, metadata, state) in original {
        let found =
            f.db.query_row(
                "SELECT metadata,state FROM content_history_versions WHERE id=?1",
                [id],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, Vec<u8>>(1)?)),
            )
            .unwrap();
        assert_eq!(found, (metadata, state));
    }
}

#[test]
fn archive_receipt_and_cache_sealing_rollback_together_and_retry_after_reopen() {
    let mut f = Fixture::new();
    f.append("rollback-edit", b"retained original delta");
    f.set_state(b"merged checkpoint");
    f.receipt();
    f.db.execute_batch("CREATE TRIGGER fail_history_watermark BEFORE INSERT ON content_document_history_receipts BEGIN SELECT RAISE(ABORT,'native history transaction interrupted');END").unwrap();
    assert!(
        prepare(&mut f.db, &f.directory.join("cache.db"), &f.request)
            .unwrap_err()
            .contains("transaction interrupted")
    );
    assert_eq!(f.count(), 0);
    assert!(!f.cache.query_row("SELECT json_extract(metadata,'$.sealed') IS 1 FROM local_content_history WHERE operation_id='rollback-edit'",[],|r|r.get::<_,bool>(0)).unwrap());
    assert_eq!(
        f.cache
            .query_row(
                "SELECT count(*) FROM settings WHERE key LIKE 'history-cache-prefix:%'",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
        0
    );
    f.db.execute_batch("DROP TRIGGER fail_history_watermark")
        .unwrap();
    f.db = Connection::open(f.directory.join("library.db")).unwrap();
    assert!(f.run().prepared);
    assert_eq!(f.count(), 2);
    assert_eq!(f.db.query_row("SELECT state FROM content_history_versions WHERE json_extract(metadata,'$.operationId')='rollback-edit'",[],|r|r.get::<_,Vec<u8>>(0)).unwrap(),b"retained original delta");
}

#[test]
fn drafts_corruption_scope_and_old_replica_logs_never_confirm_unproven_history() {
    let mut f = Fixture::new();
    f.append("pending", b"original delta");
    f.receipt();
    f.cache.execute("INSERT INTO document_drafts VALUES('view','library',?1,'baseline',0,x'01','digest',1,0)",[f.cache_id()]).unwrap();
    assert!(!f.run().prepared);
    assert_eq!(f.count(), 0);
    f.cache.execute("DELETE FROM document_drafts", []).unwrap();
    f.cache
        .execute("UPDATE updates SET state=x'00'", [])
        .unwrap();
    assert!(
        prepare(&mut f.db, &f.directory.join("cache.db"), &f.request)
            .unwrap_err()
            .contains("摘要错误")
    );
    assert_eq!(f.count(), 0);
    f.request.expected_generation = "stale".into();
    assert!(
        prepare(&mut f.db, &f.directory.join("cache.db"), &f.request)
            .unwrap_err()
            .contains("DATABASE_REPLACED")
    );
    f.request.expected_generation = "generation".into();
    f.db.execute_batch("INSERT INTO replica_state VALUES('main','source','epoch','old-profile','actor',1,1,1,x'CAFE',x'BEEF')").unwrap();
    assert_eq!(f.run().phase, "migration-required");
    assert_eq!(f.count(), 0);
}

#[test]
fn native_pages_follow_durable_history_gaps_without_webview_and_leave_idle_reads_unchanged() {
    // 与页租约测试共享进程级读取注册表，其他用例的活跃读者会让本轮误判为需要让行。
    let _registry = crate::database::replica_snapshot::SNAPSHOT_TEST_LOCK
        .lock()
        .unwrap();
    let mut f = Fixture::new();
    f.append("first", b"first delta");
    f.receipt();
    let page = prepare_page(
        &mut f.db,
        &f.directory.join("cache.db"),
        "library",
        "generation",
        0,
        1,
    )
    .unwrap();
    assert_eq!(page.prepared, 1);
    assert_eq!(page.after, 7);
    let changes = f.db.total_changes();
    let idle = prepare_page(
        &mut f.db,
        &f.directory.join("cache.db"),
        "library",
        "generation",
        0,
        1,
    )
    .unwrap();
    assert_eq!(idle.phase, "idle");
    assert_eq!(f.db.total_changes(), changes);
    f.append("later", b"later delta");
    let pending = prepare_page(
        &mut f.db,
        &f.directory.join("cache.db"),
        "library",
        "generation",
        0,
        1,
    )
    .unwrap();
    assert_eq!(pending.pending, 1);
    assert_eq!(f.count(), 2);
    f.receipt();
    f.db = Connection::open(f.directory.join("library.db")).unwrap();
    let resumed = prepare_page(
        &mut f.db,
        &f.directory.join("cache.db"),
        "library",
        "generation",
        0,
        1,
    )
    .unwrap();
    assert_eq!(resumed.prepared, 1);
    assert_eq!(f.count(), 3);
}

#[test]
fn paired_copy_archives_its_edit_without_acknowledging_other_database_cache() {
    let mut f = Fixture::new();
    f.append("paired-edit", b"paired delta");
    f.receipt();
    // 同一份资料库重新配对后，旧库的正文地址和未提交草稿仍留在共用缓存中。
    let old = "local:library:document:old-generation";
    f.cache.execute("INSERT INTO sessions SELECT ?1,json_set(metadata,'$.id',?1,'$.source.databaseName','old.db','$.source.generation','old-generation','$.source.contentId',6684),state,state_hash FROM sessions WHERE id=?2",params![old,f.cache_id()]).unwrap();
    f.cache.execute("INSERT INTO document_drafts VALUES('old-view','library',?1,'baseline',0,x'01','digest',1,0)",[old]).unwrap();
    assert!(f.run().prepared);
    assert_eq!(f.count(), 2);
    assert!(f
        .cache
        .query_row(
            "SELECT applied=0 FROM document_drafts WHERE document_id=?1",
            [old],
            |row| row.get::<_, bool>(0)
        )
        .unwrap());
    assert!(!f
        .cache
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM settings WHERE key='history-cache-prefix:'||?1)",
            [old],
            |row| row.get::<_, bool>(0)
        )
        .unwrap());
}

#[test]
fn explicit_prefix_is_compare_and_swap_and_old_generation_cache_blocks_confirmation() {
    let mut f = Fixture::new();
    f.append("one", b"first accepted delta");
    let revision = crate::collaboration::cache_revision(&f.cache, &f.cache_id()).unwrap();
    f.request.cache_prefix = Some(HistoryCachePrefix {
        cache_id: f.cache_id(),
        cache_revision: revision,
    });
    f.append("late", b"unobserved delta");
    assert!(!f.run().prepared);
    assert_eq!(f.count(), 0);
    f.request.cache_prefix = Some(HistoryCachePrefix {
        cache_id: f.cache_id(),
        cache_revision: crate::collaboration::cache_revision(&f.cache, &f.cache_id()).unwrap(),
    });
    assert!(f.run().prepared);
    assert_eq!(f.count(), 3);
    f.cache.execute("UPDATE sessions SET metadata=json_set(metadata,'$.source.generation','older-generation')",[]).unwrap();
    assert!(!f.run().prepared);
    assert_eq!(f.count(), 3);
}

#[test]
#[ignore = "requires staged real Yjs bodies and isolated persistent databases"]
fn real_yjs_history_preparation_pressure_without_webview() {
    let directory = std::path::PathBuf::from(std::env::var("TAU_MOBILE_HISTORY_FIXTURE").unwrap());
    let data: Value =
        serde_json::from_slice(&std::fs::read(directory.join("fixture.json")).unwrap()).unwrap();
    let path = directory.join("cache.db");
    let db_path = directory.join("library.db");
    let mut cache = Connection::open(&path).unwrap();
    cache
        .execute_batch(include_str!(
            "../../../../packages/db-schema/schema/collaboration.sql"
        ))
        .unwrap();
    content_history::prepare(&cache).unwrap();
    let mut db = Connection::open(&db_path).unwrap();
    db.execute_batch("PRAGMA foreign_keys=ON;PRAGMA busy_timeout=5000")
        .unwrap();
    let source = data["source"].as_str().unwrap();
    let docs = data["documents"].as_array().unwrap();
    for doc in docs {
        let id = doc["document"].as_str().unwrap();
        let content = doc["contentId"].as_i64().unwrap();
        let created = doc["createdAt"].as_i64().unwrap();
        let cache_id = format!("local:{source}:{id}:mobile-pressure-generation");
        let metadata = json!({"id":cache_id,"mode":"local","pending":true,"baselineId":doc["baseline"],"epoch":0,"resourcePaths":{"unknown":"kept"},"source":{"databaseName":"library","contentId":content,"contentCreatedAt":created,"librarySourceId":source,"contentDocumentId":id,"generation":"mobile-pressure-generation"}});
        let bytes = STANDARD
            .decode(doc["states"][0]["state"].as_str().unwrap())
            .unwrap();
        cache
            .execute(
                "INSERT INTO sessions VALUES(?1,?2,?3,?4)",
                params![
                    cache_id,
                    metadata.to_string(),
                    bytes,
                    format!("{:x}", Sha256::digest(&bytes))
                ],
            )
            .unwrap();
        content_history::record(&cache, &metadata, &bytes, true, None).unwrap();
    }
    let rounds = data["rounds"].as_u64().unwrap() as usize;
    let (mut rollbacks, mut pending, mut pages, mut reopens) = (0, 0, 0, 0);
    let mut archived = std::collections::BTreeMap::<String, (String, Vec<u8>)>::new();
    for round in 1..=rounds {
        for (index, doc) in docs.iter().enumerate() {
            let id = doc["document"].as_str().unwrap();
            let content = doc["contentId"].as_i64().unwrap();
            let cache_id = format!("local:{source}:{id}:mobile-pressure-generation");
            let metadata: String = cache
                .query_row(
                    "SELECT metadata FROM sessions WHERE id=?1",
                    [&cache_id],
                    |r| r.get(0),
                )
                .unwrap();
            let metadata: Value = serde_json::from_str(&metadata).unwrap();
            let delta = STANDARD
                .decode(doc["states"][round]["delta"].as_str().unwrap())
                .unwrap();
            let full = STANDARD
                .decode(doc["states"][round]["state"].as_str().unwrap())
                .unwrap();
            let entry:ContentHistoryWrite=serde_json::from_value(json!({"operationId":format!("pressure-{index}-{round}"),"checkpoint":if round%16==0{Some(STANDARD.encode(&full))}else{None}})).unwrap();
            let tx = cache.transaction().unwrap();
            content_history::record(&tx, &metadata, &delta, false, Some(&entry)).unwrap();
            tx.execute(
                "INSERT INTO updates(document_id,state,hash)VALUES(?1,?2,?3)",
                params![cache_id, delta, format!("{:x}", Sha256::digest(&delta))],
            )
            .unwrap();
            tx.commit().unwrap();
            let hash = format!("{:x}", Sha256::digest(&full));
            let revision = doc["states"][round]["revision"].as_str().unwrap();
            db.execute(
                "UPDATE content_documents SET revision=?1 WHERE content_id=?2",
                params![revision, content],
            )
            .unwrap();
            db.execute(
                "UPDATE contents SET content=?1 WHERE id=?2",
                params![doc["states"][round]["content"].to_string(), content],
            )
            .unwrap();
            db.execute("UPDATE content_document_states SET state=?1,state_hash=?2,projection_revision=?3 WHERE content_id=?4",params![full,hash,revision,content]).unwrap();
            let request = HistoryPreparationPayload {
                expected_database_name: "library".into(),
                expected_generation: "mobile-pressure-generation".into(),
                content_id: content,
                expected_created_at: doc["createdAt"].as_i64().unwrap(),
                expected_source_id: source.into(),
                expected_document_id: id.into(),
                expected_revision: revision.into(),
                expected_state_hash: hash.clone(),
                cache_prefix: None,
            };
            if round % 5 == 0 {
                assert!(!prepare(&mut db, &path, &request).unwrap().prepared);
                pending += 1;
            }
            let cache_revision = crate::collaboration::cache_revision(&cache, &cache_id).unwrap();
            db.execute("INSERT INTO content_document_cache_receipts VALUES(?1,?2,?3,?4) ON CONFLICT(content_id,cache_id)DO UPDATE SET cache_revision=excluded.cache_revision,state_hash=excluded.state_hash",params![content,cache_id,cache_revision,hash]).unwrap();
        }
        if round % 4 == 0 {
            db.execute_batch("CREATE TEMP TRIGGER fail_mobile_history BEFORE INSERT ON content_document_history_receipts WHEN NEW.content_id=(SELECT min(id) FROM contents) BEGIN SELECT RAISE(ABORT,'pressure history rollback');END").unwrap();
            let result = prepare_page(
                &mut db,
                &path,
                "library",
                "mobile-pressure-generation",
                0,
                8,
            )
            .unwrap();
            assert!(!result.issues.is_empty());
            rollbacks += 1;
            db.execute_batch("DROP TRIGGER fail_mobile_history")
                .unwrap();
        }
        let mut after = 0;
        loop {
            let page = prepare_page(
                &mut db,
                &path,
                "library",
                "mobile-pressure-generation",
                after,
                2,
            )
            .unwrap();
            assert!(page.issues.is_empty());
            assert_eq!(page.pending, 0);
            pages += 1;
            if !page.has_more {
                break;
            }
            after = page.after;
        }
        for (id, metadata, state) in db
            .prepare("SELECT id,metadata,state FROM content_history_versions ORDER BY id")
            .unwrap()
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Vec<u8>>(2)?,
                ))
            })
            .unwrap()
            .map(Result::unwrap)
        {
            if let Some(saved) = archived.get(&id) {
                assert_eq!(saved, &(metadata.clone(), state.clone()));
            } else {
                archived.insert(id, (metadata, state));
            }
        }
        if round % 6 == 0 {
            drop(cache);
            drop(db);
            cache = Connection::open(&path).unwrap();
            db = Connection::open(&db_path).unwrap();
            db.execute_batch("PRAGMA foreign_keys=ON").unwrap();
            reopens += 1;
        }
    }
    let idle_changes = db.total_changes();
    let idle = prepare_page(
        &mut db,
        &path,
        "library",
        "mobile-pressure-generation",
        0,
        8,
    )
    .unwrap();
    assert_eq!(idle.phase, "idle");
    assert_eq!(db.total_changes(), idle_changes);
    for doc in docs {
        let count: i64 = db
            .query_row(
                "SELECT count(*) FROM content_history_versions WHERE document_id=?1",
                [doc["document"].as_str().unwrap()],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(count, rounds as i64 + 1);
    }
    assert_eq!(
        db.query_row(
            "SELECT count(*) FROM content_document_history_receipts",
            [],
            |r| r.get::<_, usize>(0)
        )
        .unwrap(),
        docs.len()
    );
    assert_eq!(
        db.query_row("PRAGMA integrity_check", [], |r| r.get::<_, String>(0))
            .unwrap(),
        "ok"
    );
    assert!(!db
        .prepare("PRAGMA foreign_key_check")
        .unwrap()
        .exists([])
        .unwrap());
    std::fs::write(directory.join("native-summary.json"),serde_json::to_vec_pretty(&json!({"documents":docs.len(),"rounds":rounds,"acceptedEdits":docs.len()*rounds,"rollbacks":rollbacks,"pendingChecks":pending,"pages":pages,"reopens":reopens,"archivedVersions":archived.len(),"noWebView":true,"idleReadOnly":true,"fullObjectiveComplete":false})).unwrap()).unwrap();
}

#[test]
fn history_diagnostics_distinguish_wait_failure_and_recovery_without_private_data() {
    let mut f = Fixture::new();
    let actor = uuid::Uuid::new_v4().to_string();
    f.db.execute(
        "INSERT INTO replica_state VALUES('main','library','epoch',?1,?2,0,0,0,x'CAFE',x'BEEF')",
        params!["a".repeat(64), actor],
    )
    .unwrap();
    let mut tables = crate::history_archive::CAPTURE_TABLES.to_vec();
    tables.sort();
    let config = crate::database::capture::CaptureConfiguration {
        source_id: "library".into(),
        generation: "generation".into(),
        epoch: "epoch".into(),
        actor,
        profile_hash: "a".repeat(64),
        tables: tables.into_iter().map(String::from).collect(),
    };
    f.db.execute("INSERT INTO replica_capture_state(id,configuration,schema_cookie)SELECT 'main',?1,schema_version FROM pragma_schema_version",[serde_json::to_string(&config).unwrap()]).unwrap();
    f.append("private-operation", b"private delta");
    f.cache.execute("INSERT INTO document_drafts VALUES('private-view','library',?1,'baseline',0,x'01','digest',1,0)",[f.cache_id()]).unwrap();
    assert!(!f.run().prepared);
    assert!(!f.run().prepared);
    f.cache.execute("DELETE FROM document_drafts", []).unwrap();
    assert!(!f.run().prepared);
    let waiting =
        crate::database::replica_exchange::diagnostic_query(&f.db, "generation", "SELECT 1 AS ok")
            .unwrap();
    assert!(waiting["recent"]
        .as_array()
        .unwrap()
        .iter()
        .all(|e| e["action"] != "rollback" && e.get("errorCode").is_none()));
    f.receipt();
    f.db.execute_batch("CREATE TEMP TRIGGER fail_history BEFORE INSERT ON main.content_document_history_receipts BEGIN SELECT RAISE(ABORT,'private fault');END").unwrap();
    assert!(prepare(&mut f.db, &f.directory.join("cache.db"), &f.request).is_err());
    f.db.execute_batch("DROP TRIGGER fail_history").unwrap();
    assert!(f.run().prepared);
    let summary =
        crate::database::replica_exchange::diagnostic_query(&f.db, "generation", "SELECT 1 AS ok")
            .unwrap();
    let events: Vec<_> = summary["recent"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e["reason"] == "history")
        .collect();
    assert_eq!(
        events
            .iter()
            .filter(|e| e["step"] == "history-drafts")
            .count(),
        1
    );
    assert!(events
        .iter()
        .any(|e| e["step"] == "history-prefix" && e["outcome"] == "waiting"));
    assert!(events.iter().any(|e| e["step"] == "history-receipt"
        && e["outcome"] == "error"
        && e["sqliteCode"] == rusqlite::ffi::SQLITE_CONSTRAINT_TRIGGER));
    assert_eq!(events.last().unwrap()["outcome"], "applied");
    assert!(events
        .iter()
        .all(|e| e["documentHash"] == &format!("{:x}", Sha256::digest(b"document"))[..16]));
    assert!(!summary.to_string().contains("private"));
}

fn enable_capture(f: &mut Fixture) {
    let mut tables = crate::history_archive::CAPTURE_TABLES
        .iter()
        .map(|name| name.to_string())
        .collect::<Vec<_>>();
    tables.sort();
    let configuration = crate::database::capture::CaptureConfiguration {
        source_id: "library".into(),
        generation: "generation".into(),
        epoch: "epoch".into(),
        actor: "native".into(),
        profile_hash: "a".repeat(64),
        tables,
    };
    crate::database::capture::configure(&mut f.db, &configuration).unwrap();
    f.db.execute("INSERT INTO replica_state VALUES('main','library','epoch',?1,'native',0,0,0,x'CAFE',x'BEEF')",[configuration.profile_hash]).unwrap();
}

fn add_saved_documents(f: &Fixture, first: i64, last: i64) {
    let tx = f.db.unchecked_transaction().unwrap();
    for id in first..=last {
        tx.execute("INSERT INTO contents(id,create_time,update_time,content,count,ref_count)VALUES(?1,1,1,'[]',0,1)",[id]).unwrap();
        tx.execute("INSERT INTO content_documents(content_id,document_id,format_version,contract_ids,revision)VALUES(?1,?2,4,'[]','revision')",params![id,format!("doc-{id}")]).unwrap();
        tx.execute("INSERT INTO content_document_states SELECT ?1,projection_revision,state_hash,state FROM content_document_states WHERE content_id=7",[id]).unwrap();
    }
    tx.commit().unwrap();
}

#[test]
fn paired_history_batches_only_verified_heads_and_yields_to_unconfirmed_input() {
    let mut f = Fixture::new();
    add_saved_documents(&f, 8, 10);
    f.db.execute(
        "UPDATE content_document_states SET state_hash=?1 WHERE content_id=10",
        ["0".repeat(64)],
    )
    .unwrap();
    f.append("unconfirmed", b"keep draft");
    enable_capture(&mut f);
    let path = f.directory.join("cache.db");
    f.db.execute_batch("CREATE TEMP TRIGGER fail_second BEFORE INSERT ON main.content_document_history_receipts WHEN new.content_id=9 BEGIN SELECT RAISE(ABORT,'interrupted batch'); END").unwrap();
    assert!(prepare_candidate(&mut f.db, &path, "library", "generation").is_err());
    assert!(!f
        .db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM content_document_history_receipts)",
            [],
            |r| r.get::<_, bool>(0)
        )
        .unwrap());
    f.db.execute_batch("DROP TRIGGER fail_second").unwrap();
    prepare_candidate(&mut f.db, &path, "library", "generation").unwrap();
    let receipts = || {
        f.db.prepare("SELECT content_id FROM content_document_history_receipts ORDER BY content_id")
            .unwrap()
            .query_map([], |r| r.get::<_, i64>(0))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
    };
    assert_eq!(receipts(), [8, 9]);
    let original: String =
        f.db.query_row(
            "SELECT payload_hash FROM replica_capture_batches",
            [],
            |r| r.get(0),
        )
        .unwrap();
    add_saved_documents(&f, 11, 12);
    let page = prepare_page(&mut f.db, &path, "library", "generation", 0, 64).unwrap();
    assert_eq!(page.phase, "deferred");
    assert!(!f
        .db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM content_document_history_receipts WHERE content_id>=11)",
            [],
            |r| r.get::<_, bool>(0)
        )
        .unwrap());
    assert!(f
        .db
        .query_row(
            "SELECT count(*)=1 AND min(payload_hash)=?1 FROM replica_capture_batches",
            [original],
            |r| r.get::<_, bool>(0)
        )
        .unwrap());
}

#[test]
#[ignore = "opt-in mobile pairing receipt benchmark"]
fn paired_receipt_benchmark() {
    let mut f = Fixture::new();
    add_saved_documents(&f, 8, 4300);
    enable_capture(&mut f);
    let start = std::time::Instant::now();
    prepare_candidate(
        &mut f.db,
        &f.directory.join("cache.db"),
        "library",
        "generation",
    )
    .unwrap();
    let (ready,batches):(usize,usize)=f.db.query_row("SELECT count(*),(SELECT count(*) FROM replica_capture_batches) FROM content_document_history_receipts",[],|r|Ok((r.get(0)?,r.get(1)?))).unwrap();
    eprintln!(
        "ready={ready} batches={batches} elapsed={:?}",
        start.elapsed()
    );
    assert_eq!(ready, 4293);
    assert!(batches < ready);
}

#[test]
fn configured_replica_archive_receipt_cache_seal_and_capture_roll_back_and_retry_as_one_unit() {
    let mut f = Fixture::new();
    f.append("captured-edit", b"original captured history delta");
    f.set_state(b"body including captured history");
    f.receipt();
    enable_capture(&mut f);
    f.db.execute_batch("CREATE TEMP TRIGGER fail_archive_capture BEFORE INSERT ON main.replica_capture_parts BEGIN SELECT RAISE(ABORT,'archive capture fault');END").unwrap();
    assert!(
        prepare(&mut f.db, &f.directory.join("cache.db"), &f.request)
            .unwrap_err()
            .contains("archive capture fault")
    );
    assert_eq!(f.count(), 0);
    assert!(!f.cache.query_row("SELECT json_extract(metadata,'$.sealed') IS 1 FROM local_content_history WHERE operation_id='captured-edit'",[],|row|row.get::<_,bool>(0)).unwrap());
    for table in [
        "content_document_history_receipts",
        "replica_capture_batches",
        "replica_capture_parts",
    ] {
        assert_eq!(
            f.db.query_row(&format!("SELECT count(*) FROM {table}"), [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
    }
    f.db.execute_batch("DROP TRIGGER fail_archive_capture")
        .unwrap();
    assert!(f.run().prepared);
    assert_eq!(f.count(), 2);
    assert!(f.cache.query_row("SELECT json_extract(metadata,'$.sealed') IS 1 FROM local_content_history WHERE operation_id='captured-edit'",[],|row|row.get::<_,bool>(0)).unwrap());
    // 连续保存会再次归档相同的头。临时表写入曾让下一次捕获误判为未受管写入。
    let before = crate::database::replica_commit::token(&f.db).unwrap();
    assert!(f.run().prepared);
    let after = crate::database::replica_commit::token(&f.db).unwrap();
    assert!(
        before == after
            || crate::database::capture::continuation_batches(&before, &after) == Some(vec![]),
        "repeated archival broke the verified capture chain"
    );
    assert_eq!(
        f.db.query_row("SELECT count(*) FROM replica_capture_batches", [], |row| {
            row.get::<_, i64>(0)
        })
        .unwrap(),
        1
    );
    f.db.execute("UPDATE replica_state SET actor_id='other-device'", [])
        .unwrap();
    assert_eq!(f.run().phase, "migration-required");
    assert_eq!(f.count(), 2);
}

#[test]
fn recovery_binds_original_bytes_and_rolls_back_stale_or_partial_installs() {
    use crate::history_resources::recovery::recover;
    let mut f = Fixture::new();
    let path = f.directory.join("cache.db");
    let mut payload = json!({"database":"library","source":"library","generation":"generation",
        "contentId":7,"document":"document","hash":f.request.expected_state_hash,
        "operation":uuid::Uuid::new_v4().to_string(),"time":100});
    let run = |db: &Connection, value: &Value| {
        recover(db, &path, &serde_json::from_value(value.clone()).unwrap())
    };
    let read = run(&f.db, &payload).unwrap();
    assert_eq!(f.count(), 0);
    let entry = &read["chain"][0];
    assert_eq!(entry["previous_id"], Value::Null);
    let header = json!([
        entry["id"],
        "document",
        entry["version_key"],
        null,
        null,
        1,
        entry["metadata"],
        0
    ]);
    let mut raw = header.to_string().into_bytes();
    raw.extend_from_slice(b"original body");
    payload["proof"] = json!({"stamp":read["stamp"],"value":{"stateHash":f.request.expected_state_hash,"payloadHash":crate::chunked_sync::hash(&raw),"resources":[],"unresolved":[]}});
    f.set_state(b"new edit");
    assert!(run(&f.db, &payload).is_err());
    f.set_state(b"original body");
    f.db.execute_batch("CREATE TEMP TRIGGER fail_manifest BEFORE INSERT ON content_history_resources BEGIN SELECT RAISE(ABORT,'failed'); END").unwrap();
    assert!(run(&f.db, &payload).is_err());
    assert_eq!(f.count(), 0);
    f.db.execute_batch("DROP TRIGGER fail_manifest").unwrap();
    assert_eq!(run(&f.db, &payload).unwrap(), json!(true));
    assert!(run(&f.db, &payload).is_err());
    assert_eq!(f.count(), 1);
    let bytes:Vec<u8>=f.db.query_row("SELECT v.state FROM content_history_versions v JOIN content_history_resources r ON v.id=r.version_id WHERE json_extract(r.data,'$.stateHash')=?",[&f.request.expected_state_hash],|row|row.get(0)).unwrap();
    assert_eq!(bytes, b"original body");
}

#[test]
fn recovery_requires_one_live_branch_and_unchanged_cache_prefix() {
    use crate::history_resources::recovery::recover;
    let mut f = Fixture::new();
    f.append("edit-one", b"delta");
    f.set_state(b"migrated body");
    f.receipt();
    assert!(f.run().prepared);
    let value = json!({"payloadHash":"a".repeat(64),"stateHash":"b".repeat(64),"resources":[],"unresolved":[]});
    f.db.execute(
        "INSERT INTO content_history_resources SELECT id,? FROM content_history_versions",
        [value.to_string()],
    )
    .unwrap();
    let path = f.directory.join("cache.db");
    let request = serde_json::from_value(
        json!({"database":"library","source":"library","generation":"generation",
        "contentId":7,"document":"document","hash":f.request.expected_state_hash,
        "operation":uuid::Uuid::new_v4().to_string(),"time":100}),
    )
    .unwrap();
    let read = || recover(&f.db, &path, &request);
    let candidate = read().unwrap();
    assert_eq!(
        candidate["chain"][2]["previous_id"],
        json!(["document", "op:edit-one"]).to_string()
    );
    f.cache
        .execute(
            "UPDATE local_content_history SET state=x'ff' WHERE sequence=0",
            [],
        )
        .unwrap();
    assert!(read().is_err());
    f.db.execute("INSERT INTO content_history_versions(id,document_id,sequence,version_key,checkpoint,metadata,state)
        SELECT json_array(document_id,'other'),document_id,2,'other',1,metadata,state FROM content_history_versions WHERE sequence=0",[]).unwrap();
    let conflict = read().unwrap();
    assert_eq!(conflict["heads"], 2);
    assert_eq!(conflict["chain"], json!([]));
}
