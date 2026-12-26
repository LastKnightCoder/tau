use super::*;
use rusqlite::{
    hooks::{AuthAction, AuthContext, Authorization},
    Connection,
};

struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        let root =
            std::env::temp_dir().join(format!("tau-replica-candidate-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        Self(root)
    }
    fn request(&self) -> ReplicaLibraryRequest {
        ReplicaLibraryRequest {
            // 租约按库名和代次释放进程内暂存，不能清掉并行用例的上传。
            id: self.0.file_name().unwrap().to_str().unwrap().to_owned(),
            name: "paired.db".into(),
            intent: "a".repeat(64),
        }
    }
    fn database(&self) -> PathBuf {
        candidate_path(&self.0, &self.request())
            .unwrap()
            .join("data.db")
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

#[test]
#[ignore = "requires isolated candidate directory and serialized process fault requests"]
fn native_replica_library_ports() {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use std::io::BufRead;
    let root = PathBuf::from(std::env::var("TAU_NATIVE_RESOURCE_DIRECTORY").unwrap());
    for line in std::io::stdin().lock().lines() {
        let input: serde_json::Value = serde_json::from_str(&line.unwrap()).unwrap();
        if input["action"] == "stop" {
            break;
        }
        let result: Result<serde_json::Value, String> = (|| {
            let owner = "main";
            if input["action"] == "storageServer" {
                return Ok(serde_json::json!(
                    super::super::replica_storage::validation::serve()?
                ));
            }
            if input["action"] == "pagesRead" {
                let request =
                    serde_json::from_value(input["range"].clone()).map_err(|e| e.to_string())?;
                let bytes = super::super::replica_snapshot::pages::read_request(owner, request)?;
                return Ok(serde_json::json!(STANDARD.encode(bytes)));
            }
            if input["action"] == "publishedPath" {
                let name = input["database"].as_str().ok_or("database missing")?;
                return serde_json::to_value(crate::setting::resolve_database_path_at(
                    &root, name,
                )?)
                .map_err(|e| e.to_string());
            }
            if input["action"] == "publicationObserve" {
                let request =
                    serde_json::from_value(input["payload"].clone()).map_err(|e| e.to_string())?;
                return serde_json::to_value(super::super::replica_library_publication::observe(
                    &root, &request,
                )?)
                .map_err(|e| e.to_string());
            }
            if input["action"] == "publish" {
                let request =
                    serde_json::from_value(input["payload"].clone()).map_err(|e| e.to_string())?;
                return serde_json::to_value(
                    super::super::replica_library_publication::publish_for_validation(
                        &root,
                        &request,
                        |stage| {
                            if input["fault"] == stage {
                                println!("TAU_NATIVE_PUBLICATION_STAGE:{stage}");
                                std::io::stdout().flush().unwrap();
                                if input["kill"] == true {
                                    std::process::Command::new("kill")
                                        .arg("-KILL")
                                        .arg(std::process::id().to_string())
                                        .status()
                                        .map_err(|e| e.to_string())?;
                                    return Err("publication kill failed".into());
                                }
                                std::thread::park();
                                return Err("publication interrupted".into());
                            }
                            Ok(())
                        },
                    )?,
                )
                .map_err(|e| e.to_string());
            }
            if input["action"] == "publishedInput" {
                let name = input["database"].as_str().ok_or("database missing")?;
                drop(super::super::schema::ensure_main_file(&root, name)?);
                let db = MainConnection::open_existing(crate::setting::resolve_database_path_at(
                    &root, name,
                )?)
                .map_err(|e| e.to_string())?;
                db.execute("INSERT INTO home_panel_layout VALUES('published-native-input',9007199254740993,0,1)", []).map_err(|e| e.to_string())?;
                return Ok(serde_json::Value::Null);
            }
            if input["action"] == "leaseOpen" {
                let scope =
                    serde_json::from_value(input["payload"].clone()).map_err(|e| e.to_string())?;
                return Ok(serde_json::json!(
                    super::super::replica_library_bootstrap::acquire(&root, owner, scope)?
                ));
            }
            if input["action"] == "leaseClose" {
                let payload: super::super::replica_library_bootstrap::CandidateLease =
                    serde_json::from_value(input["payload"].clone()).map_err(|e| e.to_string())?;
                super::super::replica_library_bootstrap::release(&root, owner, &payload.lease)?;
                return Ok(serde_json::Value::Null);
            }
            if input["action"] == "planning" {
                let raw = &input["payload"];
                let lease = raw["lease"].as_str().ok_or("lease missing")?;
                let committing = raw["command"] == "replica_changeset_transfer"
                    && raw["payload"]["command"] == "commit";
                let failing =
                    committing && (input["fault"] == "before" || input["fault"] == "commit");
                if failing {
                    let crash = input["fault"] == "before";
                    super::super::replica_library_bootstrap::with_lease(
                        &root,
                        owner,
                        lease,
                        |db, _| {
                            db.commit_hook(Some(move || {
                                if crash {
                                    std::process::exit(96);
                                }
                                true
                            }))
                            .map_err(|e| e.to_string())?;
                            Ok(())
                        },
                    )?;
                }
                let request = serde_json::from_value(raw.clone()).map_err(|e| e.to_string())?;
                let result = super::super::replica_library_bootstrap::planning(
                    &root,
                    owner,
                    request,
                    &root.join("planning-cache"),
                );
                if failing {
                    super::super::replica_library_bootstrap::with_lease(
                        &root,
                        owner,
                        lease,
                        |db, _| {
                            db.commit_hook(None::<fn() -> bool>)
                                .map_err(|e| e.to_string())
                        },
                    )?;
                }
                let result = result?;
                if committing && input["fault"] == "after" && result.is_string() {
                    std::process::exit(98);
                }
                return Ok(result);
            }
            if input["action"] == "bootstrapObserve" {
                let scope =
                    serde_json::from_value(input["payload"].clone()).map_err(|e| e.to_string())?;
                return serde_json::to_value(super::super::replica_library_bootstrap::observe(
                    &root, owner, &scope,
                )?)
                .map_err(|e| e.to_string());
            }
            if input["action"] == "bootstrapCommit" {
                let payload: super::super::replica_library_bootstrap::CandidateBootstrapRequest =
                    serde_json::from_value(input["payload"].clone()).map_err(|e| e.to_string())?;
                let result = if input["fault"] == "before" || input["fault"] == "commit" {
                    let bytes = STANDARD.decode(&payload.bytes).map_err(|e| e.to_string())?;
                    super::super::replica_library_bootstrap::with_lease(
                        &root,
                        owner,
                        &payload.lease,
                        |db, configuration| {
                            if input["fault"] == "commit" {
                                db.commit_hook(Some(|| true)).map_err(|e| e.to_string())?;
                            }
                            let result =
                                super::super::replica_bootstrap::commit_join_for_validation(
                                    db,
                                    configuration,
                                    &payload.expected,
                                    &bytes,
                                    payload.metadata_storage,
                                    &payload.join,
                                    || {
                                        if input["fault"] == "before" {
                                            std::process::exit(96);
                                        }
                                        Ok(())
                                    },
                                );
                            if input["fault"] == "commit" {
                                db.commit_hook(None::<fn() -> bool>)
                                    .map_err(|e| e.to_string())?;
                            }
                            result
                        },
                    )?
                } else {
                    super::super::replica_library_bootstrap::commit(&root, owner, &payload)?
                };
                if input["fault"] == "after" && result.is_some() {
                    std::process::exit(98);
                }
                return Ok(serde_json::json!(result));
            }
            let request: ReplicaLibraryRequest =
                serde_json::from_value(input["request"].clone()).map_err(|e| e.to_string())?;
            if input["action"] == "observe" {
                return serde_json::to_value(
                    super::super::replica_library_bootstrap::observe_candidate(
                        &root, owner, &request,
                    )?,
                )
                .map_err(|e| e.to_string());
            }
            let _ownership =
                super::super::replica_library_lock::acquire_candidate(&root, &request)?;
            let db = prepare(&root, &request)?;
            if input["action"] == "seed" {
                db.execute_batch("INSERT INTO home_panel_layout VALUES('retained',7,0,1);INSERT INTO replica_inbox(encoding_id,payload,status)VALUES('unconfirmed',x'00FF0100','received');PRAGMA wal_checkpoint(TRUNCATE)").map_err(|e| e.to_string())?;
            } else if input["action"] == "candidateInput" {
                db.execute("INSERT INTO home_panel_layout VALUES('candidate-native-input',9007199254740993,0,1)", []).map_err(|e| e.to_string())?;
            } else if input["action"] != "prepare" && input["action"] != "observe" {
                return Err("candidate fixture action invalid".into());
            }
            serde_json::to_value(replica_registration::observe(&db, &request.id)?)
                .map_err(|e| e.to_string())
        })();
        let reply = match result {
            Ok(value) => serde_json::json!({ "ok": value }),
            Err(error) => serde_json::json!({ "error": error }),
        };
        println!("TAU_NATIVE_CANDIDATE_REPLY:{reply}");
        std::io::stdout().flush().unwrap();
    }
}

#[test]
fn retry_after_interrupted_claim_keeps_the_first_owner_and_existing_files() {
    // Android 拒绝硬链接时，旧请求只留下暂存文件，续接不能覆盖已确认的归属。
    let fixture = Fixture::new();
    let request = fixture.request();
    let path = candidate_path(&fixture.0, &request).unwrap();
    fs::create_dir_all(&path).unwrap();
    let pending = path.join(format!("{}.tmp", uuid::Uuid::new_v4()));
    fs::write(&pending, b"interrupted").unwrap();

    let prepared = candidate(&fixture.0, &request).unwrap();
    claim_file_in(&prepared, "candidate.json", b"other owner", &fixture.0).unwrap();
    verify_candidate(&prepared, &request).unwrap();
    assert_eq!(fs::read(pending).unwrap(), b"interrupted");
}

#[test]
fn candidate_observation_never_allocates_or_repairs_missing_material_and_never_writes_existing_facts(
) {
    let fixture = Fixture::new();
    let request = fixture.request();
    assert!(open(&fixture.0, &request).is_err());
    assert!(!fixture.0.join("replica-candidates").exists());
    let db = prepare(&fixture.0, &request).unwrap();
    db.execute_batch("INSERT INTO home_panel_layout VALUES('original',7,0,1);INSERT INTO replica_inbox(encoding_id,payload,status)VALUES('unconfirmed',x'00FF','received');PRAGMA wal_checkpoint(TRUNCATE)").unwrap();
    drop(db);
    let before = fs::read(fixture.database()).unwrap();
    let db = open(&fixture.0, &request).unwrap();
    assert_eq!(db.total_changes(), 0);
    assert_eq!(
        db.query_row("SELECT hex(payload) FROM replica_inbox", [], |row| row
            .get::<_, String>(
            0
        ))
        .unwrap(),
        "00FF"
    );
    drop(db);
    assert_eq!(fs::read(fixture.database()).unwrap(), before);
    let marker = fixture.database().parent().unwrap().join("schema.ready");
    fs::remove_file(&marker).unwrap();
    assert!(open(&fixture.0, &request).is_err());
    assert!(!marker.exists());
    assert_eq!(fs::read(fixture.database()).unwrap(), before);
}

fn bootstrap_scope(
    request: ReplicaLibraryRequest,
) -> super::super::replica_library_bootstrap::CandidateBootstrapScope {
    super::super::replica_library_bootstrap::CandidateBootstrapScope {
        configuration: super::super::capture::CaptureConfiguration {
            source_id: "source".into(),
            generation: request.id.clone(),
            epoch: "paired".into(),
            actor: "actor".into(),
            profile_hash: "a".repeat(64),
            tables: vec!["home_panel_layout".into()],
        },
        candidate: request,
    }
}

#[test]
fn candidate_lease_preserves_cas_connection_and_stale_close_cannot_release_successor() {
    use super::super::{replica_commit, replica_library_bootstrap as bootstrap};
    let fixture = Fixture::new();
    let request = fixture.request();
    drop(prepare(&fixture.0, &request).unwrap());
    let owner = uuid::Uuid::new_v4().to_string();
    let scope = bootstrap_scope(request);
    let first = bootstrap::acquire(&fixture.0, &owner, scope.clone()).unwrap();
    let token = bootstrap::with_lease(&fixture.0, &owner, &first, |db, _| {
        replica_commit::token(db)
    })
    .unwrap();
    assert_eq!(
        bootstrap::with_lease(&fixture.0, &owner, &first, |db, _| replica_commit::token(
            db
        ))
        .unwrap(),
        token
    );
    let next = bootstrap::acquire(&fixture.0, &owner, scope.clone()).unwrap();
    bootstrap::release(&fixture.0, &owner, &first).unwrap();
    assert!(bootstrap::with_lease(&fixture.0, &owner, &first, |_, _| Ok(())).is_err());
    let token = bootstrap::with_lease(&fixture.0, &owner, &next, |db, _| replica_commit::token(db))
        .unwrap();
    let another = uuid::Uuid::new_v4().to_string();
    assert!(bootstrap::acquire(&fixture.0, &another, scope)
        .unwrap_err()
        .contains("BUSY"));
    assert!(bootstrap::with_lease(&fixture.0, &another, &next, |_, _| Ok(())).is_err());
    let writer = MainConnection::open_existing(fixture.database()).unwrap();
    writer
        .execute(
            "INSERT INTO home_panel_layout VALUES('late-input',9,0,1)",
            [],
        )
        .unwrap();
    drop(writer);
    assert_ne!(
        bootstrap::with_lease(&fixture.0, &owner, &next, |db, _| replica_commit::token(db))
            .unwrap(),
        token
    );
    bootstrap::release_window(&owner, std::time::Instant::now()).unwrap();
    assert!(bootstrap::with_lease(&fixture.0, &owner, &next, |_, _| Ok(())).is_err());
}

#[test]
fn candidate_lease_refuses_replaced_file_even_when_copied_generation_matches() {
    use super::super::replica_library_bootstrap as bootstrap;
    let fixture = Fixture::new();
    let request = fixture.request();
    drop(prepare(&fixture.0, &request).unwrap());
    let owner = uuid::Uuid::new_v4().to_string();
    let lease = bootstrap::acquire(&fixture.0, &owner, bootstrap_scope(request)).unwrap();
    let original = fixture.0.join("retained.db");
    fs::rename(fixture.database(), &original).unwrap();
    fs::copy(&original, fixture.database()).unwrap();
    let before = fs::read(fixture.database()).unwrap();
    assert!(
        bootstrap::with_lease(&fixture.0, &owner, &lease, |_, _| Ok(()))
            .unwrap_err()
            .contains("DATABASE_REPLACED")
    );
    bootstrap::release_window(&owner, std::time::Instant::now()).unwrap();
    assert_eq!(fs::read(fixture.database()).unwrap(), before);
}

#[test]
fn closing_candidate_lease_releases_late_snapshot_and_partial_changes_without_writing_user_data() {
    let _registry = super::super::replica_snapshot::SNAPSHOT_TEST_LOCK
        .lock()
        .unwrap();
    use super::super::replica_library_bootstrap as bootstrap;
    let fixture = Fixture::new();
    let request = fixture.request();
    drop(prepare(&fixture.0, &request).unwrap());
    let owner = uuid::Uuid::new_v4().to_string();
    let lease = bootstrap::acquire(&fixture.0, &owner, bootstrap_scope(request)).unwrap();
    let directory = fixture.0.join("cache");
    let call = |command: &str, payload: serde_json::Value| {
        bootstrap::planning(
            &fixture.0,
            &owner,
            serde_json::from_value(
                serde_json::json!({"lease":lease,"command":command,"payload":payload}),
            )
            .unwrap(),
            &directory,
        )
    };
    assert!(call(
        "replica_snapshot_open",
        serde_json::json!({"purpose":"capture"})
    )
    .is_err());
    let snapshot = call(
        "replica_snapshot_open",
        serde_json::json!({"purpose":"bootstrap"}),
    )
    .unwrap();
    let scope = serde_json::json!({"database":"paired.db","configuration":bootstrap_scope(fixture.request()).configuration});
    let input=call("replica_changeset_transfer",serde_json::json!({"command":"open","expected":snapshot["stamp"],"bytes":3,"sha256":"0".repeat(64),"target":{"kind":"bootstrap","join":{"tables":["home_panel_layout"],"sequences":{},"profile":"not installed"}}})).unwrap();
    call(
        "replica_changeset_transfer",
        serde_json::json!({"command":"write","id":input["id"],"offset":0,"bytes":"AA=="}),
    )
    .unwrap();
    bootstrap::release_window(&owner, std::time::Instant::now()).unwrap();
    let release: super::super::replica_snapshot::ReleaseRequest =
        serde_json::from_value(serde_json::json!({"scope":scope,"id":snapshot["id"]})).unwrap();
    super::super::replica_snapshot::release(&release).unwrap();
    for child in ["snapshots", "changes"] {
        assert_eq!(fs::read_dir(directory.join(child)).unwrap().count(), 0);
    }
    let db = Connection::open(fixture.database()).unwrap();
    assert_eq!(
        db.query_row("SELECT count(*) FROM replica_state", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
    assert_eq!(
        db.query_row("SELECT count(*) FROM home_panel_layout", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
}

fn schema(db: &Connection) -> Vec<(String, String, Option<String>)> {
    db.prepare(
        "SELECT type,name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name",
    )
    .unwrap()
    .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
    .unwrap()
    .collect::<Result<_, _>>()
    .unwrap()
}

#[test]
fn replica_initialization_has_normal_schema_but_no_premature_user_facts() {
    let db = Connection::open_in_memory().unwrap();
    migrator::initialize_replica_schema(&db, "candidate").unwrap();
    let normal = Connection::open_in_memory().unwrap();
    migrator::ensure_main_schema(&normal).unwrap();
    assert_eq!(schema(&db), schema(&normal));
    assert!(!migrator::needs_main_initialization(&db).unwrap());
    for table in [
        "diary_tag_settings",
        "workspace_preferences",
        "library_identity",
        "entity_identities",
    ] {
        assert_eq!(
            db.query_row(&format!("SELECT count(*) FROM {table}"), [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            0,
            "{table}"
        );
    }
    assert!(normal
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM diary_tag_settings)",
            [],
            |row| row.get::<_, bool>(0)
        )
        .unwrap());
    let changes = db.total_changes();
    migrator::ensure_main_schema(&db).unwrap();
    assert_eq!(db.total_changes(), changes);
}

#[test]
fn failed_schema_statement_or_commit_leaves_empty_owned_candidate_retryable() {
    for commit_failure in [false, true] {
        let mut db = Connection::open_in_memory().unwrap();
        if commit_failure {
            db.commit_hook(Some(|| true)).unwrap();
        } else {
            db.authorizer(Some(|context: AuthContext<'_>| match context.action {
                AuthAction::Insert {
                    table_name: "schema_meta",
                } => Authorization::Deny,
                _ => Authorization::Allow,
            }))
            .unwrap();
        }
        assert!(migrator::initialize_replica_schema(&db, "candidate").is_err());
        db.commit_hook(None::<fn() -> bool>).unwrap();
        db.authorizer(None::<fn(AuthContext<'_>) -> Authorization>)
            .unwrap();
        assert!(schema(&db).is_empty());
        migrator::initialize_replica_schema(&db, "candidate").unwrap();
        assert_eq!(
            migrator::get_meta(&db, "local_generation")
                .unwrap()
                .as_deref(),
            Some("candidate")
        );
    }
}

#[test]
fn retry_advances_only_the_revision_of_an_unbound_candidate_with_matching_sql() {
    // 旧版扫码在建库后才拒绝较新的配对码，两版使用相同的建库 SQL。
    let fixture = Fixture::new();
    let request = fixture.request();
    let db = prepare(&fixture.0, &request).unwrap();
    let original = schema(&db);
    let previous = (migrator::main_schema_version() - 1).to_string();
    migrator::set_meta(&db, "main_schema_version", &previous).unwrap();
    migrator::set_meta(&db, "retained", "original").unwrap();
    drop(db);
    assert!(open(&fixture.0, &request).is_err());
    let db = prepare(&fixture.0, &request).unwrap();
    assert_eq!(schema(&db), original);
    assert_eq!(
        migrator::get_meta(&db, "retained").unwrap().as_deref(),
        Some("original")
    );
    assert!(!migrator::needs_main_initialization(&db).unwrap());
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM diary_tag_settings", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
    drop(db);
    assert_eq!(prepare(&fixture.0, &request).unwrap().total_changes(), 0);
}

#[test]
fn retry_keeps_the_old_revision_when_candidate_upgrade_is_unsafe() {
    for change in [
        "UPDATE schema_meta SET value='other' WHERE key='main_schema_hash'",
        "UPDATE schema_meta SET value='other' WHERE key='local_generation'",
        "INSERT INTO library_identity VALUES(1,'remote-source','original-baseline',NULL,1)",
        "INSERT INTO replica_inbox(encoding_id,payload,status)VALUES('original',x'ABCD','received')",
    ] {
        let fixture = Fixture::new();
        let request = fixture.request();
        let db = prepare(&fixture.0, &request).unwrap();
        let previous = (migrator::main_schema_version() - 1).to_string();
        migrator::set_meta(&db, "main_schema_version", &previous).unwrap();
        db.execute_batch(change).unwrap();
        drop(db);
        assert!(prepare(&fixture.0, &request).is_err(), "{change}");
        let db = Connection::open(fixture.database()).unwrap();
        assert_eq!(migrator::get_meta(&db, "main_schema_version").unwrap(), Some(previous));
    }
}

#[test]
fn candidate_retry_preserves_installed_source_and_unconfirmed_queue_without_reinitializing() {
    let fixture = Fixture::new();
    let request = fixture.request();
    let db = prepare(&fixture.0, &request).unwrap();
    db.execute_batch("INSERT INTO library_identity VALUES(1,'remote-source','original-baseline',NULL,1);INSERT INTO home_panel_layout VALUES('retained',7,0,1);INSERT INTO replica_inbox(encoding_id,payload,status)VALUES('unconfirmed',x'00FF0100','received');PRAGMA wal_checkpoint(TRUNCATE)").unwrap();
    drop(db);
    let before = fs::read(fixture.database()).unwrap();
    let db = prepare(&fixture.0, &request).unwrap();
    assert_eq!(
        db.query_row("SELECT source_id FROM library_identity", [], |row| row
            .get::<_, String>(
            0
        ))
        .unwrap(),
        "remote-source"
    );
    assert_eq!(
        db.query_row("SELECT hex(payload) FROM replica_inbox", [], |row| row
            .get::<_, String>(
            0
        ))
        .unwrap(),
        "00FF0100"
    );
    assert_eq!(db.total_changes(), 0);
    drop(db);
    assert_eq!(fs::read(fixture.database()).unwrap(), before);
    let mut changed = request.clone();
    changed.intent = "b".repeat(64);
    assert!(prepare(&fixture.0, &changed)
        .err()
        .unwrap()
        .contains("REPLICA_CANDIDATE_CHANGED"));
    changed = request;
    changed.name = "different.db".into();
    assert!(prepare(&fixture.0, &changed)
        .err()
        .unwrap()
        .contains("REPLICA_CANDIDATE_CHANGED"));
    assert_eq!(fs::read(fixture.database()).unwrap(), before);
}

#[test]
fn incomplete_schema_or_missing_ownership_never_recreates_existing_candidate() {
    let fixture = Fixture::new();
    let request = fixture.request();
    let db = prepare(&fixture.0, &request).unwrap();
    db.execute_batch("INSERT INTO replica_inbox(encoding_id,payload,status)VALUES('original',x'ABCD','received');UPDATE schema_meta SET value='old' WHERE key='main_schema_hash';PRAGMA wal_checkpoint(TRUNCATE)").unwrap();
    drop(db);
    let before = fs::read(fixture.database()).unwrap();
    assert!(prepare(&fixture.0, &request)
        .err()
        .unwrap()
        .contains("MIGRATION_REQUIRED"));
    assert_eq!(fs::read(fixture.database()).unwrap(), before);
    let marker = fixture.database().parent().unwrap().join("candidate.json");
    fs::write(&marker, b"{broken").unwrap();
    assert!(prepare(&fixture.0, &request)
        .err()
        .unwrap()
        .contains("损坏"));
    assert_eq!(fs::read(fixture.database()).unwrap(), before);
    fs::remove_file(marker).unwrap();
    assert!(prepare(&fixture.0, &request).is_err());
    assert_eq!(fs::read(fixture.database()).unwrap(), before);
}

#[test]
fn missing_candidate_file_never_becomes_a_new_empty_database() {
    let fixture = Fixture::new();
    let request = fixture.request();
    let db = prepare(&fixture.0, &request).unwrap();
    db.execute_batch(
        "INSERT INTO home_panel_layout VALUES('retained',7,0,1);PRAGMA wal_checkpoint(TRUNCATE)",
    )
    .unwrap();
    drop(db);
    let retained = fixture.0.join("retained.db");
    fs::rename(fixture.database(), &retained).unwrap();
    let before = fs::read(&retained).unwrap();
    assert!(prepare(&fixture.0, &request)
        .err()
        .unwrap()
        .contains("REPLICA_CANDIDATE_MISSING"));
    assert!(!fixture.database().exists());
    fs::write(fixture.database(), []).unwrap();
    assert!(prepare(&fixture.0, &request)
        .err()
        .unwrap()
        .contains("REPLICA_CANDIDATE_DAMAGED"));
    assert_eq!(fs::metadata(fixture.database()).unwrap().len(), 0);
    assert_eq!(fs::read(retained).unwrap(), before);
}

#[test]
fn fresh_initializer_rejects_even_view_only_or_queued_existing_databases_before_changes() {
    for existing in [
        "CREATE VIEW retained AS SELECT 'original'",
        "CREATE TABLE replica_inbox(payload BLOB);INSERT INTO replica_inbox VALUES(x'00FF')",
    ] {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(existing).unwrap();
        let before = schema(&db);
        let changes = db.total_changes();
        assert!(migrator::initialize_replica_schema(&db, "candidate")
            .unwrap_err()
            .contains("REPLICA_TARGET_NOT_EMPTY"));
        assert_eq!(schema(&db), before);
        assert_eq!(db.total_changes(), changes);
    }
}

#[cfg(unix)]
#[test]
fn candidate_links_cannot_redirect_preparation_to_an_existing_database() {
    use std::os::unix::fs::symlink;
    let fixture = Fixture::new();
    let request = fixture.request();
    let db = prepare(&fixture.0, &request).unwrap();
    drop(db);
    let original = fixture.0.join("original.db");
    fs::rename(fixture.database(), &original).unwrap();
    let before = fs::read(&original).unwrap();
    symlink(&original, fixture.database()).unwrap();
    assert!(prepare(&fixture.0, &request).is_err());
    assert_eq!(fs::read(&original).unwrap(), before);
    fs::remove_file(fixture.database()).unwrap();
    fs::rename(&original, fixture.database()).unwrap();
    symlink(&original, fixture.database().with_extension("db-wal")).unwrap();
    assert!(prepare(&fixture.0, &request).is_err());
    assert_eq!(fs::read(fixture.database()).unwrap(), before);
}
