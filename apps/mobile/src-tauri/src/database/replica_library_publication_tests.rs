use super::super::delete_database::{
    delete_database_at, inspect_database_delete_at, list_database_sync_states_at,
};
use super::super::{capture, replica_library_bootstrap as bootstrap, schema};
use super::*;

struct Fixture(PathBuf, PublishRequest);
impl Fixture {
    fn new() -> Self {
        Self::with_tables(vec!["home_panel_layout".into()])
    }
    fn published_inactive() -> Self {
        let fixture = Self::new();
        crate::setting::mutate_setting_value_at(&fixture.0, |setting| {
            crate::setting::ensure_database_entry(setting, "working.db");
            crate::setting::set_active_database_name(setting, "working.db");
            Ok(())
        })
        .unwrap();
        init_independent_library(&fixture.0.join("working.db"), "working");
        publish(&fixture.0, &fixture.1).unwrap();
        fixture
    }
    fn with_tables(tables: Vec<String>) -> Self {
        let root =
            std::env::temp_dir().join(format!("tau-mobile-publication-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let candidate = ReplicaLibraryRequest {
            id: "owned-candidate".into(),
            name: "paired.db".into(),
            intent: "a".repeat(64),
        };
        let configuration = CaptureConfiguration {
            source_id: "source".into(),
            generation: candidate.id.clone(),
            epoch: "epoch".into(),
            actor: "mobile".into(),
            profile_hash: "b".repeat(64),
            tables,
        };
        let mut db = replica_library::prepare(&root, &candidate).unwrap();
        db.execute_batch("INSERT INTO library_identity VALUES(1,'source','baseline',NULL,1)")
            .unwrap();
        if configuration
            .tables
            .iter()
            .any(|table| table == "chat_session")
        {
            // PDF对话写入要求真实拥有者，登记捕获前准备夹具原件。
            db.execute_batch("INSERT INTO pdfs(id,create_time,update_time,is_local,remote_url) VALUES(7,1,1,0,'https://example.invalid/fixture.pdf')").unwrap();
        }
        capture::configure(&mut db, &configuration).unwrap();
        // 发布夹具先完成现行本机布局，再产生必须由发布保全的未确认队列。
        {
            let tx = db.transaction().unwrap();
            tx.execute("INSERT INTO replica_state VALUES('main','source','epoch',?1,'mobile',1,1,0,x'CAFE',CAST('replica-rows-v3' AS BLOB))", [&configuration.profile_hash]).unwrap();
            super::super::replica_reference_storage::fixture_basis(&tx);
            super::super::replica_reference_storage::finalize_baseline(&tx).unwrap();
            tx.execute("UPDATE replica_capture_state SET schema_cookie=(SELECT schema_version FROM pragma_schema_version) WHERE id='main'", []).unwrap();
            tx.commit().unwrap();
        }
        db.execute_batch("INSERT INTO replica_events VALUES('unconfirmed','mobile',1,1,x'00FFCAFEBABE',0);INSERT INTO replica_outbox VALUES('unconfirmed')").unwrap();
        db.execute(
            "INSERT INTO home_panel_layout VALUES('local-input',9007199254740993,0,1)",
            [],
        )
        .unwrap();
        drop(db);
        let directory = replica_library::candidate_path(&root, &candidate).unwrap();
        fs::create_dir(directory.join("external")).unwrap();
        fs::write(directory.join("external/original.bin"), [0, 255, 1, 0, 128]).unwrap();
        Self(
            root,
            PublishRequest {
                candidate,
                configuration,
            },
        )
    }
    fn source(&self) -> PathBuf {
        replica_library::candidate_path(&self.0, &self.1.candidate).unwrap()
    }
    fn destination(&self) -> PathBuf {
        self.0
            .join("replica-libraries")
            .join(&self.1.candidate.name)
            .join(&self.1.candidate.id)
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

#[test]
fn published_old_layout_reaches_explicit_upgrade_without_changing_queues_or_identity_guards() {
    let fixture = Fixture::new();
    publish(&fixture.0, &fixture.1).unwrap();
    let path = fixture.destination().join("data.db");
    let db = Connection::open(&path).unwrap();
    db.execute_batch(
        "DROP INDEX idx_pdf_annotation_key;ALTER TABLE pdf_annotations DROP COLUMN annotation_key;UPDATE schema_meta SET value='45' WHERE key='main_schema_version'",
    )
    .unwrap();
    assert!(super::super::replica_upgrade::required(&db).unwrap());
    drop(db);
    let before = fs::read(&path).unwrap();
    // 已发布旧库必须能进入原队列的显式升级，而非被候选的初始化保护提前拦住。
    let error = match schema::ensure_main_file(&fixture.0, "paired.db") {
        Ok(_) => panic!("old replicated layout must require explicit upgrade"),
        Err(error) => error,
    };
    assert!(error.starts_with("REPLICA_UPGRADE_REQUIRED:"), "{error}");
    assert_eq!(fs::read(&path).unwrap(), before);
    let db = Connection::open(&path).unwrap();
    validate_existing(&fixture.0, "paired.db", &db).unwrap();
    assert_eq!(
        db.query_row("SELECT hex(payload) FROM replica_events WHERE id='unconfirmed' AND EXISTS(SELECT 1 FROM replica_outbox WHERE event_id='unconfirmed')", [], |row| row.get::<_, String>(0)).unwrap(),
        "00FFCAFEBABE"
    );
    db.execute(
        "UPDATE schema_meta SET value='another-generation' WHERE key='local_generation'",
        [],
    )
    .unwrap();
    assert!(validate_existing(&fixture.0, "paired.db", &db)
        .unwrap_err()
        .starts_with("DATABASE_REPLACED:"));
    db.execute(
        "UPDATE schema_meta SET value=?1 WHERE key='local_generation'",
        [&fixture.1.candidate.id],
    )
    .unwrap();
    db.execute(
        "UPDATE library_identity SET source_id='another-source' WHERE id=1",
        [],
    )
    .unwrap();
    assert!(validate_existing(&fixture.0, "paired.db", &db)
        .unwrap_err()
        .starts_with("DATABASE_REPLACED:"));
}

#[test]
fn ordinary_ai_catalog_uses_published_main_and_preserves_shadow_file_and_old_queue() {
    use crate::ai::store::{CreateSession, Store};
    for managed in [false, true] {
        let fixture = Fixture::with_tables(vec!["chat_session".into(), "home_panel_layout".into()]);
        if managed {
            crate::library_files::create(
                &fixture.0,
                "paired.db",
                |path| {
                    fs::copy(fixture.source().join("data.db"), path)
                        .map(|_| ())
                        .map_err(|e| e.to_string())
                },
                || Ok(()),
            )
            .unwrap();
        } else {
            publish(&fixture.0, &fixture.1).unwrap();
        }
        let shadow = fixture.0.join("paired.db");
        fs::write(&shadow, b"unrelated original bytes").unwrap();
        let store = Store {
            root: fixture.0.clone(),
            database: "paired.db".into(),
        };
        let db = store.connection().unwrap();
        let queued: Vec<u8> = db
            .query_row(
                "SELECT payload FROM replica_events WHERE id='unconfirmed'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let before: i64 = db
            .query_row("SELECT count(*) FROM replica_capture_batches", [], |row| {
                row.get(0)
            })
            .unwrap();
        store.create(CreateSession {id:"pdf-session".into(),scope:"pdf-chat".into(),domain_ref:Some("7".into()),title:Some("PDF 对话".into()),cwd:None,header:serde_json::json!({"type":"session","version":3,"id":"pdf-session","timestamp":"2026-12-03T00:00:00Z","cwd":""})}).unwrap();
        assert_eq!(store.row("pdf-session").unwrap()["scope"], "pdf-chat");
        let (scope, owner): (String, String) = db
            .query_row(
                "SELECT scope,domain_ref FROM chat_session WHERE id='pdf-session'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!((scope.as_str(), owner.as_str()), ("pdf-chat", "7"));
        assert_eq!(
            db.query_row("SELECT count(*) FROM replica_capture_batches", [], |row| {
                row.get::<_, i64>(0)
            })
            .unwrap(),
            before + 1
        );
        assert_eq!(
            db.query_row(
                "SELECT payload FROM replica_events WHERE id='unconfirmed'",
                [],
                |row| row.get::<_, Vec<u8>>(0)
            )
            .unwrap(),
            queued
        );
        assert_eq!(fs::read(shadow).unwrap(), b"unrelated original bytes");
        let missing = Store {
            root: fixture.0.clone(),
            database: "missing.db".into(),
        };
        assert!(missing.connection().is_err());
        assert!(!fixture.0.join("missing.db").exists());
    }
}

#[test]
fn publication_moves_original_bytes_queues_and_files_and_retry_keeps_new_normal_input() {
    let fixture = Fixture::new();
    let original = fs::read(fixture.source().join("data.db")).unwrap();
    let published = publish(&fixture.0, &fixture.1).unwrap();
    assert_eq!(published.database, "paired.db");
    assert!(!fixture.source().exists());
    let path = crate::setting::resolve_database_path_at(&fixture.0, "paired.db").unwrap();
    assert_eq!(path, fixture.destination().join("data.db"));
    assert_eq!(fs::read(&path).unwrap(), original);
    assert_eq!(
        fs::read(fixture.destination().join("external/original.bin")).unwrap(),
        [0, 255, 1, 0, 128]
    );
    let db = schema::ensure_main_file(&fixture.0, "paired.db").unwrap();
    assert_eq!(
        db.query_row(
            "SELECT sort FROM home_panel_layout WHERE panel_id='local-input'",
            [],
            |row| row.get::<_, i64>(0)
        )
        .unwrap(),
        9007199254740993
    );
    assert_eq!(
        db.query_row(
            "SELECT hex(payload) FROM replica_events WHERE id='unconfirmed'",
            [],
            |row| row.get::<_, String>(0)
        )
        .unwrap(),
        "00FFCAFEBABE"
    );
    assert!(db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM replica_outbox WHERE event_id='unconfirmed')",
            [],
            |row| row.get::<_, bool>(0)
        )
        .unwrap());
    let pending: i64 = db
        .query_row("SELECT count(*) FROM replica_capture_batches", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert!(pending > 0);
    drop(db);
    let db = MainConnection::open_existing(&path).unwrap();
    db.execute(
        "INSERT INTO home_panel_layout VALUES('ordinary-input',7,8,9)",
        [],
    )
    .unwrap();
    let live_changes = db.total_changes();
    publish(&fixture.0, &fixture.1).unwrap();
    assert_eq!(db.total_changes(), live_changes);
    db.execute(
        "UPDATE home_panel_layout SET sort=11 WHERE panel_id='ordinary-input'",
        [],
    )
    .unwrap();
    drop(db);
    let db = schema::ensure_main_file(&fixture.0, "paired.db").unwrap();
    assert_eq!(
        db.query_row(
            "SELECT sort FROM home_panel_layout WHERE panel_id='ordinary-input'",
            [],
            |row| row.get::<_, i64>(0)
        )
        .unwrap(),
        11
    );
    assert!(db
        .query_row(
            "SELECT count(*)>?1 FROM replica_capture_batches",
            [pending],
            |row| row.get::<_, bool>(0)
        )
        .unwrap());
    assert!(observe(&fixture.0, &fixture.1.candidate).unwrap().published);
    assert!(replica_library::prepare(&fixture.0, &fixture.1.candidate).is_err());
    assert!(!fixture.source().exists());
}

#[test]
fn interrupted_reservation_move_or_ready_resumes_same_target_without_reinitialization() {
    for stage in ["reserved", "moved", "ready", "registered"] {
        let fixture = Fixture::new();
        let original = fs::read(fixture.source().join("data.db")).unwrap();
        assert!(
            publish_for_validation(&fixture.0, &fixture.1, |actual| if actual == stage {
                Err("interrupted".into())
            } else {
                Ok(())
            })
            .unwrap_err()
            .contains("interrupted")
        );
        assert!(reservation(&fixture.0, "paired.db").unwrap().is_some());
        let visible = stage == "ready" || stage == "registered";
        assert_eq!(
            observe(&fixture.0, &fixture.1.candidate).unwrap().published,
            visible
        );
        assert_eq!(
            schema::ensure_main_file(&fixture.0, "paired.db").is_ok(),
            visible
        );
        assert!(replica_library::prepare(&fixture.0, &fixture.1.candidate).is_err());
        assert_eq!(fixture.source().exists(), stage == "reserved");
        publish(&fixture.0, &fixture.1).unwrap();
        assert!(!fixture.source().exists());
        assert!(!fixture.0.join("paired.db").exists());
        assert_eq!(
            fs::read(fixture.destination().join("data.db")).unwrap(),
            original
        );
    }
}

#[test]
fn active_candidate_lease_blocks_move_and_unrelated_legacy_library_remains_usable() {
    let fixture = Fixture::new();
    let owner = uuid::Uuid::new_v4().to_string();
    let lease = bootstrap::acquire(
        &fixture.0,
        &owner,
        bootstrap::CandidateBootstrapScope {
            candidate: fixture.1.candidate.clone(),
            configuration: fixture.1.configuration.clone(),
        },
    )
    .unwrap();
    assert!(publish(&fixture.0, &fixture.1)
        .err()
        .unwrap()
        .contains("REPLICA_CANDIDATE_BUSY"));
    let mut renamed = fixture.1.candidate.clone();
    renamed.name = "another.db".into();
    assert!(
        super::super::replica_library_lock::acquire_candidate(&fixture.0, &renamed)
            .err()
            .unwrap()
            .contains("REPLICA_CANDIDATE_BUSY")
    );
    assert!(schema::ensure_main_file(&fixture.0, "paired.db").is_err());
    assert!(!fixture.0.join("paired.db").exists());
    bootstrap::observe_candidate(&fixture.0, &owner, &fixture.1.candidate).unwrap();
    let unrelated = schema::ensure_main_file(&fixture.0, "local.db").unwrap();
    assert_eq!(
        crate::setting::resolve_database_path_at(&fixture.0, "local.db").unwrap(),
        fixture.0.join("local.db")
    );
    drop(unrelated);
    bootstrap::release(&fixture.0, &owner, &lease).unwrap();
    publish(&fixture.0, &fixture.1).unwrap();
}

#[test]
fn collisions_and_changed_intent_preserve_local_database_and_original_candidate() {
    let fixture = Fixture::new();
    fs::write(fixture.0.join("paired.db"), b"original-user-database").unwrap();
    let original = fs::read(fixture.source().join("data.db")).unwrap();
    assert!(publish(&fixture.0, &fixture.1).is_err());
    assert_eq!(
        fs::read(fixture.0.join("paired.db")).unwrap(),
        b"original-user-database"
    );
    assert!(reservation(&fixture.0, "paired.db").unwrap().is_none());
    assert_eq!(
        fs::read(fixture.source().join("data.db")).unwrap(),
        original
    );
    fs::remove_file(fixture.0.join("paired.db")).unwrap();
    crate::library_files::create(
        &fixture.0,
        "paired.db",
        |path| {
            fs::copy(fixture.source().join("data.db"), path)
                .map(|_| ())
                .map_err(|e| e.to_string())
        },
        || Ok(()),
    )
    .unwrap();
    let managed = crate::library_files::main_path(&fixture.0, "paired.db");
    assert_eq!(resolve(&fixture.0, "paired.db").unwrap(), managed);
    assert!(publish(&fixture.0, &fixture.1).is_err());
    assert_eq!(fs::read(&managed).unwrap(), original);
    assert!(reservation(&fixture.0, "paired.db").unwrap().is_none());
    fs::remove_dir_all(managed.parent().unwrap()).unwrap();
    publish_for_validation(&fixture.0, &fixture.1, |_| Err("stop".into()))
        .err()
        .unwrap();
    let mut changed = fixture.1.candidate.clone();
    changed.intent = "c".repeat(64);
    assert!(observe(&fixture.0, &changed).is_err());
    assert_eq!(
        fs::read(fixture.source().join("data.db")).unwrap(),
        original
    );
}

#[test]
fn missing_or_damaged_published_material_never_recreates_an_empty_library() {
    for file in ["data.db", "schema.ready", "publication.ready"] {
        let fixture = Fixture::new();
        publish(&fixture.0, &fixture.1).unwrap();
        let path = fixture.destination().join(file);
        fs::rename(&path, path.with_extension("retained")).unwrap();
        assert!(schema::ensure_main_file(&fixture.0, "paired.db").is_err());
        assert!(!path.exists());
        assert!(!fixture.source().exists());
        assert!(!fixture.0.join("paired.db").exists());
    }
    let fixture = Fixture::new();
    publish(&fixture.0, &fixture.1).unwrap();
    fs::write(fixture.destination().join("publication.ready"), b"damaged").unwrap();
    assert!(observe(&fixture.0, &fixture.1.candidate).is_err());
    assert!(publish(&fixture.0, &fixture.1).is_err());
    assert_eq!(
        fs::read(fixture.destination().join("publication.ready")).unwrap(),
        b"damaged"
    );
}

fn init_independent_library(path: &Path, source: &str) {
    let db = Connection::open(path).unwrap();
    db.execute_batch(
        "CREATE TABLE cards(id);
         CREATE TABLE library_identity(id INTEGER PRIMARY KEY,source_id TEXT);",
    )
    .unwrap();
    db.execute("INSERT INTO library_identity VALUES(1,?1)", [source])
        .unwrap();
}

#[test]
fn deleting_published_database_preserves_same_named_files_and_shared_resources() {
    // 曾因按库名合并多种布局，连独立原件也一起清理。
    for managed in [false, true] {
        let fixture = Fixture::published_inactive();
        let root = &fixture.0;
        let record = publication_record_path(root, "paired.db").unwrap();
        let shadow = if managed {
            let dir = crate::library_files::library_dir(root, "paired.db");
            fs::create_dir_all(&dir).unwrap();
            fs::write(dir.join("name"), "paired.db").unwrap();
            dir.join("paired.db")
        } else {
            root.join("paired.db")
        };
        init_independent_library(&shadow, "source");
        let original = fs::read(&shadow).unwrap();
        let cache = crate::library_resources::directory(root, "source");
        fs::create_dir_all(&cache).unwrap();
        fs::write(cache.join("shared"), b"shared bytes").unwrap();
        let info = inspect_database_delete_at(root, "paired.db").unwrap();
        assert!(info.shared_resources);
        delete_database_at(root, "paired.db", &info.target_id).unwrap();
        assert!(!record.exists());
        assert!(!fixture.destination().exists());
        assert_eq!(fs::read(shadow).unwrap(), original);
        assert_eq!(fs::read(cache.join("shared")).unwrap(), b"shared bytes");
    }
}

#[test]
fn deleting_published_database_with_retained_generation_blocks_name_reuse() {
    let fixture = Fixture::published_inactive();
    let root = &fixture.0;
    let sibling = fixture.destination().with_file_name("other-installation");
    fs::create_dir(&sibling).unwrap();
    let retained = sibling.join("data.db");
    init_independent_library(&retained, "another-source");
    let original = fs::read(&retained).unwrap();
    let info = inspect_database_delete_at(root, "paired.db").unwrap();
    delete_database_at(root, "paired.db", &info.target_id).unwrap();
    assert!(!fixture.destination().exists());
    assert!(reservation(root, "paired.db").unwrap().is_none());

    // 只保留兄弟代，排除同名平铺文件或托管目录先行拦截新建的情况。
    let created = crate::library_files::create(
        root,
        "paired.db",
        |path| {
            init_independent_library(path, "replacement");
            Ok(())
        },
        || Ok(()),
    );
    assert!(created.is_err());
    assert!(!crate::library_files::library_dir(root, "paired.db").exists());
    assert_eq!(fs::read(retained).unwrap(), original);
}

#[test]
fn deleting_published_database_keeps_resources_when_other_source_is_unreadable() {
    let fixture = Fixture::published_inactive();
    let root = &fixture.0;
    // 身份查询失败曾被当成来源不同，导致其他库仍在用的原件被删除。
    Connection::open(root.join("working.db"))
        .unwrap()
        .execute_batch(
            "UPDATE library_identity SET source_id='source';
             ALTER TABLE library_identity RENAME COLUMN source_id TO old_source_id;",
        )
        .unwrap();
    let cache = crate::library_resources::directory(root, "source");
    fs::create_dir_all(&cache).unwrap();
    fs::write(cache.join("shared"), b"only bytes").unwrap();
    let info = inspect_database_delete_at(root, "paired.db").unwrap();
    assert!(info.shared_resources);
    let result = delete_database_at(root, "paired.db", &info.target_id).unwrap();
    assert!(result.shared_resources_kept);
    assert_eq!(fs::read(cache.join("shared")).unwrap(), b"only bytes");
    assert!(!namespace(root, "paired.db").exists());
}

#[test]
fn explicit_exit_keeps_published_location_and_allows_overwrite_only_after_backup() {
    let fixture = Fixture::published_inactive();
    let paired = inspect_database_delete_at(&fixture.0, "paired.db").unwrap();
    assert!(paired.state.is_incremental_synced && paired.state.is_synced);
    let path = resolve(&fixture.0, "paired.db").unwrap();
    let db = Connection::open(&path).unwrap();
    let request = serde_json::from_value(serde_json::json!({
        "database":"paired.db","generation":fixture.1.candidate.id,
        "actor":"mobile","epoch":"epoch","sourceId":"source","intentId":"exit"
    }))
    .unwrap();
    fs::write(fixture.0.join("backup"), b"blocked").unwrap();
    assert!(replica_registration::exit_to_overwrite(&db, &fixture.0, &request).is_err());
    assert!(assert_legacy_install(&fixture.0, "paired.db").is_err());
    fs::remove_file(fixture.0.join("backup")).unwrap();
    replica_registration::exit_to_overwrite(&db, &fixture.0, &request).unwrap();
    replica_registration::assert_legacy_sync(&fixture.0, "paired.db").unwrap();
    assert_eq!(resolve(&fixture.0, "paired.db").unwrap(), path);
    // 退出后沿用配对目录，旧预检不能继续免输名称。
    let exited = inspect_database_delete_at(&fixture.0, "paired.db").unwrap();
    assert!(!exited.state.is_incremental_synced);
    assert!(!exited.state.is_synced);
    let listed = list_database_sync_states_at(&fixture.0)
        .unwrap()
        .into_iter()
        .find(|item| item.name == "paired.db")
        .unwrap();
    assert_eq!(
        listed.is_incremental_synced,
        exited.state.is_incremental_synced
    );
    assert_eq!(listed.is_synced, exited.state.is_synced);
    assert!(delete_database_at(&fixture.0, "paired.db", &paired.target_id).is_err());
    assert!(path.is_file());
    assert_eq!(
        db.query_row("SELECT panel_id FROM home_panel_layout", [], |row| row
            .get::<_, String>(
            0
        ))
        .unwrap(),
        "local-input"
    );
}

#[test]
fn old_full_database_installs_are_rejected_before_journal_or_backup_creation() {
    let fixture = Fixture::new();
    publish_for_validation(&fixture.0, &fixture.1, |_| Err("stop".into()))
        .err()
        .unwrap();
    assert!(assert_legacy_install(&fixture.0, "paired.db")
        .unwrap_err()
        .contains("REPLICA_OVERWRITE_BLOCKED"));
    assert!(crate::ai::install::prepare(&fixture.0, "paired.db", true).is_err());
    assert!(!fixture.0.join("backup").exists());
    assert!(!fixture.0.join("ai-installs").exists());
    assert!(fixture.source().join("data.db").exists());
}

#[test]
fn catalog_retry_preserves_active_library_versions_and_preferences() {
    let fixture = Fixture::new();
    let mut setting = crate::setting::load_or_init_setting_at(&fixture.0).unwrap();
    crate::setting::ensure_database_entry(&mut setting, "working.db");
    crate::setting::set_active_database_name(&mut setting, "working.db");
    setting["darkMode"] = serde_json::json!(true);
    crate::setting::save_setting_value_at(&fixture.0, &setting).unwrap();
    publish_for_validation(&fixture.0, &fixture.1, |stage| {
        if stage == "ready" {
            Err("lost acknowledgement".into())
        } else {
            Ok(())
        }
    })
    .err()
    .unwrap();
    let pending = crate::setting::load_or_init_setting_at(&fixture.0).unwrap();
    assert_eq!(pending, setting);
    publish(&fixture.0, &fixture.1).unwrap();
    let complete = crate::setting::load_or_init_setting_at(&fixture.0).unwrap();
    assert_eq!(
        crate::setting::get_active_database_name(&complete),
        "working.db"
    );
    assert_eq!(complete["darkMode"], setting["darkMode"]);
    assert!(crate::setting::get_database_items(&setting)
        .iter()
        .all(|old| crate::setting::get_database_items(&complete)
            .iter()
            .any(|item| item.name == old.name && item.version == old.version)));
    assert!(crate::setting::get_database_items(&complete)
        .iter()
        .any(|item| item.name == "paired.db"));
    publish(&fixture.0, &fixture.1).unwrap();
    assert_eq!(
        crate::setting::load_or_init_setting_at(&fixture.0).unwrap(),
        complete
    );
}

#[test]
fn unowned_target_and_corrupt_reservation_are_preserved_and_cannot_be_adopted() {
    let fixture = Fixture::new();
    fs::create_dir(fixture.0.join("replica-libraries")).unwrap();
    fs::create_dir_all(fixture.destination()).unwrap();
    fs::write(fixture.destination().join("retained"), b"unknown-original").unwrap();
    let original = fs::read(fixture.source().join("data.db")).unwrap();
    assert!(publish(&fixture.0, &fixture.1).is_err());
    assert!(reservation(&fixture.0, "paired.db").unwrap().is_none());
    assert_eq!(
        fs::read(fixture.destination().join("retained")).unwrap(),
        b"unknown-original"
    );
    fs::create_dir(records(&fixture.0)).unwrap();
    fs::write(records(&fixture.0).join("paired.db.json"), b"damaged").unwrap();
    assert!(schema::ensure_main_file(&fixture.0, "paired.db").is_err());
    assert!(publish(&fixture.0, &fixture.1).is_err());
    assert_eq!(
        fs::read(records(&fixture.0).join("paired.db.json")).unwrap(),
        b"damaged"
    );
    assert_eq!(
        fs::read(fixture.source().join("data.db")).unwrap(),
        original
    );
}

#[test]
fn lost_publication_journal_cannot_recreate_the_logical_library_or_reuse_its_generation() {
    for whole_directory in [false, true] {
        let fixture = Fixture::new();
        publish(&fixture.0, &fixture.1).unwrap();
        let original = fs::read(fixture.destination().join("data.db")).unwrap();
        let path = if whole_directory {
            records(&fixture.0)
        } else {
            records(&fixture.0).join("paired.db.json")
        };
        fs::rename(path, fixture.0.join("retained-publication")).unwrap();
        assert!(schema::ensure_main_file(&fixture.0, "paired.db").is_err());
        assert!(replica_library::prepare(&fixture.0, &fixture.1.candidate).is_err());
        let mut renamed = fixture.1.candidate.clone();
        renamed.name = "changed.db".into();
        assert!(replica_library::prepare(&fixture.0, &renamed).is_err());
        assert!(!fixture.0.join("paired.db").exists());
        assert!(!fixture.source().exists());
        assert_eq!(
            fs::read(fixture.destination().join("data.db")).unwrap(),
            original
        );
    }
}

#[test]
fn rejoin_only_accepts_pruned_watermarks_covered_by_the_paired_archive() {
    use super::super::actor_replacement::{verify_confirmed_peers, ArchivePin};
    use super::super::replica_json::canonical_bytes;
    use serde_json::{json, Value};
    use sha2::{Digest, Sha256};

    let pin = ArchivePin {
        root: "a".repeat(64),
        target: "b".repeat(64),
        checkpoint: "cloud".into(),
    };
    let profile = "c".repeat(64);
    let open = |actor: &str, checkpoint: Value, marker: &[u8]| {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(include_str!(
            "../../../../../packages/db-schema/schema/main/54_replication.sql"
        ))
        .unwrap();
        db.execute(
            "INSERT INTO replica_state VALUES('main','source','epoch',?1,?2,0,1,0,?3,?4)",
            rusqlite::params![
                profile,
                actor,
                canonical_bytes(&checkpoint).unwrap(),
                marker
            ],
        )
        .unwrap();
        db
    };
    let previous = open("removed", json!({"id":"cloud"}), b"replica-rows-v3");
    let checkpoint = json!({
        "id":"cloud",
        "archive":{"root":pin.root,"target":pin.target,"clock":"7","covered":{"phone":"5","desktop":"2"}}
    });
    let incoming = open("fresh", checkpoint.clone(), b"replica-rows-v3-archive-v1");
    let add = |db: &Connection, record: &Value| {
        let bytes = canonical_bytes(record).unwrap();
        let sequence = record["sequence"].as_str().unwrap().parse::<i64>().unwrap();
        db.execute(
            "INSERT INTO replica_peer_records VALUES(?1,?2,'known',?3,?4,?5,?6,1)",
            rusqlite::params![
                format!("{:x}", Sha256::digest(&bytes)),
                bytes,
                record["actor"].as_str().unwrap(),
                record["issuer"].as_str().unwrap(),
                sequence,
                record["kind"].as_str().unwrap(),
            ],
        )
        .unwrap();
    };
    let old = json!({
        "format":"tau-replica-peer","version":1,"source":"source","epoch":"epoch",
        "issuer":"phone","actor":"phone","sequence":"9","updatedAt":1,"kind":"watermark",
        "protocolEpoch":1,"schemaRevision":1,"profile":profile,"checkpoint":"cloud",
        "applied":{"phone":"4","desktop":"2"},"settled":true,"name":"phone"
    });
    let mut next = old.clone();
    next["sequence"] = json!("10");
    next["applied"]["phone"] = json!("5");
    add(&previous, &old);
    add(&incoming, &next);
    let verify = || verify_confirmed_peers(&previous, &incoming, Some(&pin));
    verify().unwrap();
    assert!(verify_confirmed_peers(&previous, &incoming, None).is_err());
    let ordinary = open("fresh", checkpoint, b"replica-rows-v3");
    add(&ordinary, &next);
    assert!(verify_confirmed_peers(&previous, &ordinary, Some(&pin)).is_err());
    let wrong = ArchivePin {
        root: "d".repeat(64),
        target: pin.target.clone(),
        checkpoint: pin.checkpoint.clone(),
    };
    assert!(verify_confirmed_peers(&previous, &incoming, Some(&wrong)).is_err());
    for change in [
        json!({"actor":"other","issuer":"other"}),
        json!({"epoch":"different"}),
        json!({"source":"different"}),
        json!({"checkpoint":"different"}),
        json!({"protocolEpoch":2}),
        json!({"sequence":"9"}),
        json!({"sequence":"8"}),
        json!({"settled":false}),
        json!({"applied":{"phone":"6","desktop":"1"}}),
    ] {
        let mut failed = next.clone();
        failed
            .as_object_mut()
            .unwrap()
            .extend(change.as_object().unwrap().clone());
        incoming
            .execute("DELETE FROM replica_peer_records", [])
            .unwrap();
        add(&incoming, &failed);
        assert!(verify().is_err(), "{change}");
    }
    incoming
        .execute("DELETE FROM replica_peer_records", [])
        .unwrap();
    add(&incoming, &next);
    // 设备退役前最后一次报告未结清，上一份结清水位仍可证明更早被回收的记录。
    let mut unfinished = next.clone();
    unfinished["sequence"] = json!("11");
    unfinished["settled"] = json!(false);
    add(&incoming, &unfinished);
    verify().unwrap();
    let mut fork = old.clone();
    fork["updatedAt"] = json!(2);
    add(&previous, &fork);
    assert!(verify().is_err());
    previous
        .execute("DELETE FROM replica_peer_records", [])
        .unwrap();
    add(
        &previous,
        &json!({
            "format":"tau-replica-peer","version":1,"source":"source","epoch":"epoch",
            "issuer":"phone","actor":"removed","sequence":"9","updatedAt":1,"kind":"retirement"
        }),
    );
    assert!(verify().is_err());
}

#[test]
fn rejoin_rejects_late_writes_and_only_installs_the_fresh_candidate_after_retry() {
    use super::super::{actor_replacement, replica_commit};
    use sha2::{Digest, Sha256};
    let fixture = Fixture::new();
    publish(&fixture.0, &fixture.1).unwrap();
    let old = &fixture.1;
    let open = || Connection::open(resolve(&fixture.0, &old.candidate.name).unwrap()).unwrap();
    let retired = br#"{"actor":"mobile","epoch":"epoch","format":"tau-replica-peer","issuer":"other","kind":"retirement","sequence":"2","source":"source","updatedAt":1,"version":1}"#;
    let digest = format!("{:x}", Sha256::digest(retired));
    let record = |db: &Connection| {
        db.execute("INSERT INTO replica_peer_records VALUES(?1,?2,'known','mobile','other',2,'retirement',1)",rusqlite::params![digest,&retired[..]]).unwrap();
    };
    let db = open();
    record(&db);
    let checkpoint = |db: &Connection, id: &str| {
        db.execute(
            "UPDATE replica_state SET checkpoint=?1",
            [serde_json::to_vec(&serde_json::json!({"id":id})).unwrap()],
        )
        .unwrap();
    };
    checkpoint(&db, "cloud");
    let prepare = |id: &str| {
        let candidate = ReplicaLibraryRequest {
            id: id.into(),
            name: format!("rejoin-{id}.db"),
            intent: "b".repeat(64),
        };
        let config = CaptureConfiguration {
            actor: "replacement".into(),
            generation: candidate.id.clone(),
            ..old.configuration.clone()
        };
        let mut incoming = replica_library::prepare(&fixture.0, &candidate).unwrap();
        incoming.execute_batch("INSERT INTO library_identity VALUES(1,'source','baseline',NULL,1);INSERT INTO home_panel_layout VALUES('cloud',1,0,1)").unwrap();
        capture::configure(&mut incoming, &config).unwrap();
        incoming.execute("INSERT INTO replica_state VALUES('main','source','epoch',?1,'replacement',0,1,0,x'CAFE',CAST('replica-rows-v3' AS BLOB))",[&config.profile_hash]).unwrap();
        checkpoint(&incoming, "cloud");
        (candidate, config, incoming)
    };
    let install_request =
        |candidate: &ReplicaLibraryRequest, config: &CaptureConfiguration, expected: String| {
            serde_json::from_value::<actor_replacement::ActorInstallRequest>(serde_json::json!({
                "scope":{"database":old.candidate.name, "configuration":old.configuration},
                "retired":{"actor":"mobile","digest":digest},
                "expected":expected, "candidate":candidate, "configuration":config
            }))
            .unwrap()
        };
    let observed = replica_commit::token(&db).unwrap();
    // 即使云端材料完整，普通代次会复用旧库白板待写键，不能作为重配目标。
    let (ordinary, unscoped, incoming) = prepare("next");
    record(&incoming);
    drop(incoming);
    let invalid = install_request(&ordinary, &unscoped, observed.clone());
    assert!(actor_replacement::install(&fixture.0, &db, &invalid)
        .unwrap_err()
        .starts_with("REPLICA_ACTOR_REPLACEMENT_INVALID"));
    replica_library::verify_generation(&db, &old.candidate.id).unwrap();
    let (candidate, config, incoming) = prepare("rejoin-next");
    drop(incoming);
    let request = |expected| install_request(&candidate, &config, expected);
    // 仅有原库移除声明，不能授权来历未核实的新库替换。
    assert!(actor_replacement::install(&fixture.0, &db, &request(observed.clone())).is_err());
    let incoming = replica_library::open(&fixture.0, &candidate).unwrap();
    record(&incoming);
    drop(incoming);
    db.execute("INSERT INTO home_panel_layout VALUES('late',2,0,1)", [])
        .unwrap();
    assert!(
        actor_replacement::install(&fixture.0, &db, &request(observed))
            .unwrap_err()
            .starts_with("REPLICA_ACTOR_REPLACEMENT_WAITING")
    );
    drop(db);
    let db = open();
    let panels = |db: &Connection| {
        db.prepare("SELECT panel_id FROM home_panel_layout ORDER BY panel_id")
            .unwrap()
            .query_map([], |row| row.get::<_, String>(0))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap()
    };
    assert_eq!(panels(&db), ["late", "local-input"]);
    assert_eq!(
        db.query_row("SELECT event_id FROM replica_outbox", [], |r| r
            .get::<_, String>(0))
            .unwrap(),
        "unconfirmed"
    );
    // 当前配对码和退役都有效时，仍不能接受回退到缺少另一设备已确认原件的云端副本。
    let watermark = br#"{"actor":"other","applied":{},"checkpoint":"cloud","epoch":"epoch","format":"tau-replica-peer","issuer":"other","kind":"watermark","name":"other","profile":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","protocolEpoch":1,"schemaRevision":1,"sequence":"1","settled":true,"source":"source","updatedAt":1,"version":1}"#;
    let confirm = |db: &Connection| {
        db.execute("INSERT INTO replica_peer_records VALUES(?1,?2,'known','other','other',1,'watermark',1)",rusqlite::params![format!("{:x}",Sha256::digest(watermark)),&watermark[..]]).unwrap();
    };
    confirm(&db);
    assert!(actor_replacement::install(
        &fixture.0,
        &db,
        &request(replica_commit::token(&db).unwrap())
    )
    .unwrap_err()
    .starts_with("REPLICA_ACTOR_REPLACEMENT_WAITING"));
    drop(db);
    let incoming = replica_library::open(&fixture.0, &candidate).unwrap();
    confirm(&incoming);
    checkpoint(&incoming, "different");
    drop(incoming);
    let db = open();
    assert!(actor_replacement::install(
        &fixture.0,
        &db,
        &request(replica_commit::token(&db).unwrap())
    )
    .is_err());
    drop(db);
    let incoming = replica_library::open(&fixture.0, &candidate).unwrap();
    checkpoint(&incoming, "cloud");
    drop(incoming);
    let db = open();
    assert_eq!(panels(&db), ["late", "local-input"]);
    let confirmed = request(replica_commit::token(&db).unwrap());
    // 待提交的会话日志不能在重配后重新写入刚接管的库。
    let journal =
        crate::library_files::auxiliary_path(&fixture.0, "paired.db", "ai-journals", "paired");
    fs::create_dir_all(&journal).unwrap();
    let pending = journal.join("pending.json");
    fs::write(&pending, b"unfinished").unwrap();
    assert!(actor_replacement::install(&fixture.0, &db, &confirmed)
        .unwrap_err()
        .starts_with("REPLICA_REJOIN_RECOVERY_REQUIRED"));
    assert_eq!(fs::read(&pending).unwrap(), b"unfinished");
    assert_eq!(panels(&db), ["late", "local-input"]);
    fs::remove_file(pending).unwrap();
    actor_replacement::install(&fixture.0, &db, &confirmed).unwrap();
    drop(db);
    let db = open();
    replica_library::verify_generation(&db, &candidate.id).unwrap();
    capture::verify_configuration(&db, &config).unwrap();
    assert_eq!(panels(&db), ["cloud"]);
    assert!(!db.query_row("SELECT EXISTS(SELECT 1 FROM replica_outbox UNION ALL SELECT 1 FROM replica_capture_batches)",[],|row|row.get::<_,bool>(0)).unwrap());
}

#[test]
fn rejoin_staging_retries_empty_directory_but_preserves_unowned_database() {
    use super::super::actor_replacement::stage;
    let fixture = Fixture::new();
    let generation = &fixture.1.candidate.id;
    let candidate = ReplicaLibraryRequest {
        id: "rejoin-interrupted".into(),
        name: "rejoin-rejoin-interrupted.db".into(),
        intent: "f".repeat(64),
    };
    assert!(!stage(&fixture.0, generation, &candidate).unwrap());
    let path = replica_library::candidate_path(&fixture.0, &candidate).unwrap();
    // 认领成功后、归属标记持久化前断电。
    fs::create_dir(&path).unwrap();
    assert!(stage(&fixture.0, generation, &candidate).unwrap());
    assert!(!path.exists());
    fs::create_dir(&path).unwrap();
    let library = path.join("data.db");
    let original = Connection::open(&library).unwrap();
    original
        .execute_batch("CREATE TABLE notes(title TEXT); INSERT INTO notes VALUES('local')")
        .unwrap();
    drop(original);
    let before = fs::read(&library).unwrap();
    assert!(stage(&fixture.0, generation, &candidate).is_err());
    assert_eq!(fs::read(library).unwrap(), before);
}
