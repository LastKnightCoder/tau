use super::super::capture;
use super::*;
use rusqlite::session::Session;

fn fixture() -> (Connection, CaptureScope, CaptureReceipt) {
    fixture_for_actor("native")
}

fn fixture_for_actor(actor: &str) -> (Connection, CaptureScope, CaptureReceipt) {
    let mut db = Connection::open_in_memory().unwrap();
    db.execute_batch(include_str!(
        "../../../../../packages/db-schema/schema/main.sql"
    ))
    .unwrap();
    db.execute_batch("PRAGMA foreign_keys=ON;INSERT INTO library_identity VALUES(1,'source','base',NULL,1);INSERT INTO schema_meta VALUES('local_generation','generation',1);CREATE TABLE facts(id INTEGER PRIMARY KEY AUTOINCREMENT,label TEXT NOT NULL);INSERT INTO facts VALUES(1,'before')").unwrap();
    let configuration = CaptureConfiguration {
        source_id: "source".into(),
        generation: "generation".into(),
        epoch: "epoch".into(),
        actor: actor.into(),
        profile_hash: "a".repeat(64),
        tables: vec!["facts".into()],
    };
    capture::configure(&mut db, &configuration).unwrap();
    let tx = capture::transaction(&db).unwrap();
    tx.execute("UPDATE facts SET label='after'", []).unwrap();
    tx.commit().unwrap();
    let receipt = db
        .query_row(
            "SELECT id,transaction_id,payload_hash FROM replica_capture_batches",
            [],
            |row| {
                Ok(CaptureReceipt {
                    id: row.get::<_, i64>(0)?.to_string(),
                    transaction_id: row.get(1)?,
                    payload_hash: row.get(2)?,
                })
            },
        )
        .unwrap();
    (
        db,
        CaptureScope {
            database: "library".into(),
            configuration,
        },
        receipt,
    )
}
fn metadata() -> Vec<u8> {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(include_str!(
        "../../../../../packages/db-schema/schema/main.sql"
    ))
    .unwrap();
    let mut session = Session::new(&db).unwrap();
    session.attach(Some("replica_state")).unwrap();
    db.execute("INSERT INTO replica_state VALUES('main','source','epoch',?1,'native',1,1,1,x'CAFE',x'BEEF')",["a".repeat(64)]).unwrap();
    let mut bytes = Vec::new();
    session.changeset_strm(&mut bytes).unwrap();
    bytes
}
#[test]
fn unrelated_but_valid_large_scalar_cannot_replace_the_original_native_capture() {
    use serde_json::json;
    let (db, mut scope, receipt) = fixture();
    let witness = json!({"version":1,"tables":[{"name":"facts","primaryKey":["id"],"fields":[{"id":"label","columns":["label"]}]}]});
    scope.configuration.profile_hash =
        super::super::replica_json::canonical_hash(&witness).unwrap();
    let config = serde_json::to_string(&scope.configuration).unwrap();
    db.execute(
        "UPDATE replica_capture_state SET configuration=?1",
        [&config],
    )
    .unwrap();
    db.execute(
        "UPDATE replica_capture_batches SET configuration=?1",
        [&config],
    )
    .unwrap();
    db.execute("INSERT INTO replica_state VALUES('main','source','epoch',?1,'native',1,1,0,x'7B7D',x'7B7D')",[&scope.configuration.profile_hash]).unwrap();
    super::super::replica_reference_storage::fixture_identity(
        &db,
        ["facts", "key", "birth"],
        br#"[{"kind":"integer","value":"1"}]"#,
        b"opaque baseline",
        b"opaque current",
    );
    let (plan, _, _) = fixture();
    let mut session = Session::new(&plan).unwrap();
    session.attach(Some("replica_events")).unwrap();
    session.attach(Some("replica_field_objects")).unwrap();
    let put = |kind: &str, bytes: &[u8]| {
        let hash = format!("{:x}", Sha256::digest(bytes));
        plan.execute(
            "INSERT OR IGNORE INTO replica_field_objects VALUES(?1,unhex(?2),?3)",
            params![kind, hash, bytes],
        )
        .unwrap();
        hash
    };
    let raw = super::super::replica_json::canonical_bytes(
        &json!({"kind":"values","values":[{"kind":"text","value":"unrelated".repeat(128*1024)}]}),
    )
    .unwrap();
    let parts = raw
        .chunks(1024 * 1024)
        .map(|b| json!([b.len().to_string(), put("chunks", b)]))
        .collect::<Vec<_>>();
    let page = put(
        "pages",
        json!(["tau.field-parts@1", parts]).to_string().as_bytes(),
    );
    let root = put(
        "roots",
        json!([
            "tau.field@1",
            "canonical-field-json@1",
            raw.len().to_string(),
            format!("{:x}", Sha256::digest(&raw)),
            [[parts.len().to_string(), page]]
        ])
        .to_string()
        .as_bytes(),
    );
    let event = json!({"protocol":1,"id":"native#1","mutations":[{"row":{"table":"facts","key":"key","birth":"birth"},"fields":{"label":{"$tauField":root}}}]});
    plan.execute(
        "INSERT INTO replica_events VALUES('native#1','native',1,1,?1,0)",
        [event.to_string().as_bytes()],
    )
    .unwrap();
    let mut bytes = Vec::new();
    session.changeset_strm(&mut bytes).unwrap();
    let sha = format!("{:x}", Sha256::digest(&bytes));
    let mut input = std::io::Cursor::new(&bytes);
    let mut changes =
        replica_native::ChangesetSource::new(&mut input, bytes.len() as u64, &sha).unwrap();
    let contract = super::super::replica_json::canonical_bytes(&witness).unwrap();
    let result = commit_stream(
        &db,
        &scope,
        &replica_commit::token(&db).unwrap(),
        &mut changes,
        std::slice::from_ref(&receipt),
        Some(std::str::from_utf8(&contract).unwrap()),
    );
    assert_eq!(result.unwrap_err(), "REPLICA_CAPTURE_FIELD_MISMATCH");
    assert!(read_batch(&db, &receipt, &scope.configuration).is_ok());
    assert_eq!(
        db.query_row("SELECT count(*) FROM replica_field_objects", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
}
#[test]
fn missing_field_root_or_mutated_object_rolls_back_the_event_and_leaves_the_same_capture_retryable()
{
    let (db, scope, receipt) = fixture();
    let reference = serde_json::json!({"protocol":1,"id":"native#1","mutations":[{"fields":{"body":{"$tauField":"a".repeat(64)}}}]});
    let (plan, _, _) = fixture();
    let mut session = Session::new(&plan).unwrap();
    session.attach(Some("replica_events")).unwrap();
    plan.execute(
        "INSERT INTO replica_events VALUES('native#1','native',1,1,?1,0)",
        [reference.to_string().as_bytes()],
    )
    .unwrap();
    let mut bytes = Vec::new();
    session.changeset_strm(&mut bytes).unwrap();
    let sha = format!("{:x}", Sha256::digest(&bytes));
    let mut reader = std::io::Cursor::new(&bytes);
    let mut changes =
        replica_native::ChangesetSource::new(&mut reader, bytes.len() as u64, &sha).unwrap();
    assert!(commit_stream(
        &db,
        &scope,
        &replica_commit::token(&db).unwrap(),
        &mut changes,
        std::slice::from_ref(&receipt),
        None
    )
    .unwrap_err()
    .contains("REPLICA_FIELD_INVALID"));
    assert!(read_batch(&db, &receipt, &scope.configuration).is_ok());
    assert_eq!(
        db.query_row("SELECT count(*) FROM replica_events", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
    let mut session = Session::new(&plan).unwrap();
    session.attach(Some("replica_field_objects")).unwrap();
    plan.execute(
        "INSERT INTO replica_field_objects VALUES('chunks',zeroblob(32),x'61')",
        [],
    )
    .unwrap();
    let mut bytes = Vec::new();
    session.changeset_strm(&mut bytes).unwrap();
    assert!(commit(
        &db,
        &scope,
        &replica_commit::token(&db).unwrap(),
        &bytes,
        std::slice::from_ref(&receipt)
    )
    .unwrap_err()
    .contains("REPLICA_FIELD_INVALID"));
    assert!(read_batch(&db, &receipt, &scope.configuration).is_ok());
}
#[test]
fn metadata_confirmation_and_queue_removal_are_atomic_without_touching_newer_business() {
    let (db, scope, receipt) = fixture();
    let delta = metadata();
    let stamp = replica_commit::token(&db).unwrap();
    db.execute_batch("CREATE TEMP TRIGGER fail_conversion BEFORE DELETE ON main.replica_capture_batches BEGIN SELECT RAISE(ABORT,'conversion ack fault');END").unwrap();
    assert!(commit(&db, &scope, &stamp, &delta, &[receipt.clone()])
        .unwrap_err()
        .contains("conversion ack fault"));
    assert!(!db
        .prepare("SELECT 1 FROM replica_state")
        .unwrap()
        .exists([])
        .unwrap());
    assert!(read_batch(&db, &receipt, &scope.configuration).is_ok());
    db.execute_batch("DROP TRIGGER fail_conversion").unwrap();
    let stamp = replica_commit::token(&db).unwrap();
    assert!(commit(&db, &scope, &stamp, &delta, &[receipt.clone()])
        .unwrap()
        .is_some());
    assert_eq!(
        db.query_row("SELECT label FROM facts", [], |r| r.get::<_, String>(0))
            .unwrap(),
        "after"
    );
    assert!(!db
        .prepare("SELECT 1 FROM replica_capture_batches")
        .unwrap()
        .exists([])
        .unwrap());
    assert!(!db
        .prepare("SELECT 1 FROM replica_capture_parts")
        .unwrap()
        .exists([])
        .unwrap());
    assert!(commit(&db, &scope, &stamp, &delta, &[receipt])
        .unwrap()
        .is_none());
}
#[test]
fn stale_observation_wrong_head_and_business_delta_never_acknowledge_original_batch() {
    let (db, scope, receipt) = fixture();
    let stamp = replica_commit::token(&db).unwrap();
    db.execute("UPDATE facts SET label='late independent input'", [])
        .unwrap();
    assert!(commit(&db, &scope, &stamp, &metadata(), &[receipt.clone()])
        .unwrap()
        .is_none());
    let mut wrong = receipt.clone();
    wrong.transaction_id = "other".into();
    let stamp = replica_commit::token(&db).unwrap();
    assert!(commit(&db, &scope, &stamp, &metadata(), &[wrong])
        .unwrap_err()
        .contains("准确队首"));
    assert!(read_batch(&db, &receipt, &scope.configuration).is_ok());
    let raw = read_batch(&db, &receipt, &scope.configuration).unwrap();
    assert!(commit(&db, &scope, &stamp, &raw, &[receipt])
        .unwrap_err()
        .contains("不能覆盖业务事实"));
}
#[test]
fn reading_a_capture_does_not_report_a_rollback_but_an_aborted_write_does() {
    let (db, scope, receipt) = fixture_for_actor("capture-read");
    let mut db = super::super::main_connection::MainConnection::new(db);
    let has_rollback = |db: &Connection| {
        super::super::replica_diagnostics::recent(db)
            .iter()
            .any(|event| event["phase"] == "capture" && event["action"] == "rollback")
    };
    // 真机读取逆向变更时曾将只读事务结束误报为业务回滚。
    {
        let tx = capture_read_transaction(&db).unwrap();
        inverse(&tx, &receipt, &scope).unwrap();
    }
    assert!(!has_rollback(&db));
    {
        let tx = db.transaction().unwrap();
        assert!(tx.execute("UPDATE facts SET label=NULL", []).is_err());
    }
    assert!(has_rollback(&db));
}

#[test]
fn inverted_batch_restores_original_observation_and_corrupt_parts_are_preserved() {
    let (db, scope, receipt) = fixture();
    let bytes = inverse(&db, &receipt, &scope).unwrap();
    db.execute_batch("BEGIN IMMEDIATE").unwrap();
    assert_eq!(
        replica_native::apply(&db, &bytes).unwrap().status,
        rusqlite::ffi::SQLITE_OK
    );
    db.execute_batch("COMMIT").unwrap();
    assert_eq!(
        db.query_row("SELECT label FROM facts", [], |r| r.get::<_, String>(0))
            .unwrap(),
        "before"
    );
    db.execute("UPDATE replica_capture_parts SET bytes=x'FF'", [])
        .unwrap();
    assert!(inverse(&db, &receipt, &scope).unwrap_err().contains("分片"));
    assert!(db
        .prepare("SELECT 1 FROM replica_capture_batches")
        .unwrap()
        .exists([])
        .unwrap());
    assert_eq!(
        db.query_row("SELECT hex(bytes) FROM replica_capture_parts", [], |r| {
            r.get::<_, String>(0)
        })
        .unwrap(),
        "FF"
    );
}

#[test]
fn snapshot_tokens_reject_reopened_connections_even_when_sqlite_counters_repeat() {
    let (db, scope, receipt) = fixture();
    let path =
        std::env::temp_dir().join(format!("tau-capture-exchange-{}.db", uuid::Uuid::new_v4()));
    db.execute("VACUUM INTO ?1", [path.to_str().unwrap()])
        .unwrap();
    let mut before = Connection::open(&path).unwrap();
    let stamp = {
        let observation = before.transaction().unwrap();
        replica_commit::snapshot(&observation).unwrap().0
    };
    assert_eq!(replica_commit::token(&before).unwrap(), stamp);
    drop(before);
    let writer = Connection::open(&path).unwrap();
    writer
        .execute("UPDATE facts SET label='input after connection closed'", [])
        .unwrap();
    drop(writer);
    let reopened = Connection::open(&path).unwrap();
    assert_ne!(replica_commit::token(&reopened).unwrap(), stamp);
    assert!(
        commit(&reopened, &scope, &stamp, &metadata(), &[receipt.clone()])
            .unwrap()
            .is_none()
    );
    assert!(read_batch(&reopened, &receipt, &scope.configuration).is_ok());
    assert_eq!(
        reopened
            .query_row("SELECT label FROM facts", [], |row| row.get::<_, String>(0))
            .unwrap(),
        "input after connection closed"
    );
    drop(reopened);
    std::fs::remove_file(path).unwrap();
}

#[test]
fn capture_preparation_rollback_keeps_the_next_successful_capture_continuation() {
    let (db, scope, first) = fixture();
    db.execute_batch("CREATE TEMP TRIGGER fail_capture_tail BEFORE INSERT ON main.replica_capture_parts BEGIN SELECT RAISE(ABORT,'capture rollback proof');END").unwrap();
    let expected = replica_commit::token(&db).unwrap();
    let tx = capture::transaction(&db).unwrap();
    tx.execute("UPDATE facts SET label='failed input'", [])
        .unwrap();
    assert!(tx
        .commit()
        .unwrap_err()
        .to_string()
        .contains("capture rollback proof"));
    db.execute_batch("DROP TRIGGER fail_capture_tail").unwrap();
    assert_eq!(
        db.query_row("SELECT label FROM facts", [], |row| row.get::<_, String>(0))
            .unwrap(),
        "after"
    );
    let tx = capture::transaction(&db).unwrap();
    tx.execute("UPDATE facts SET label='accepted retry'", [])
        .unwrap();
    tx.commit().unwrap();
    let continuation = tail(
        &db,
        &CaptureTailRequest {
            scope,
            expected,
            after: first.id,
        },
    )
    .unwrap();
    let CaptureTail::Ready { batches, .. } = continuation else {
        panic!("confirmed pre-COMMIT rollback forced a full snapshot");
    };
    assert_eq!(batches.len(), 1);
    assert_eq!(
        db.query_row("SELECT count(*) FROM replica_capture_batches", [], |row| {
            row.get::<_, i64>(0)
        })
        .unwrap(),
        2
    );
    assert_eq!(
        db.query_row("SELECT label FROM facts", [], |row| row.get::<_, String>(0))
            .unwrap(),
        "accepted retry"
    );
}

#[test]
fn unconfirmed_transaction_drop_still_requires_a_snapshot_after_a_successful_retry() {
    let (db, scope, first) = fixture();
    let expected = replica_commit::token(&db).unwrap();
    {
        let tx = capture::transaction(&db).unwrap();
        tx.execute("UPDATE facts SET label='unconfirmed drop'", [])
            .unwrap();
    }
    let tx = capture::transaction(&db).unwrap();
    tx.execute("UPDATE facts SET label='accepted after drop'", [])
        .unwrap();
    tx.commit().unwrap();
    assert!(matches!(
        tail(
            &db,
            &CaptureTailRequest {
                scope,
                expected,
                after: first.id
            }
        )
        .unwrap(),
        CaptureTail::SnapshotRequired
    ));
}

#[test]
fn continuation_proves_confirmed_rollback_and_captures_but_rejects_unmanaged_gaps() {
    let (db, scope, first) = fixture();
    let expected = replica_commit::token(&db).unwrap();
    let tx = capture::transaction(&db).unwrap();
    tx.execute("UPDATE facts SET label='second'", []).unwrap();
    tx.execute("INSERT INTO facts VALUES(9007199254740993,'transient')", [])
        .unwrap();
    tx.execute("DELETE FROM facts WHERE id=9007199254740993", [])
        .unwrap();
    tx.commit().unwrap();
    let request = CaptureTailRequest {
        scope: scope.clone(),
        expected,
        after: first.id,
    };
    let (stamp, id) = match tail(&db, &request).unwrap() {
        CaptureTail::Ready {
            stamp,
            batches,
            sequences,
        } => {
            assert_eq!(
                sequences.get("facts").map(String::as_str),
                Some("9007199254740993")
            );
            assert_eq!(batches.len(), 1);
            let batch = &batches[0];
            assert_eq!(
                STANDARD.decode(&batch.bytes).unwrap(),
                read_batch(&db, &batch.receipt, &scope.configuration).unwrap()
            );
            (stamp, batch.receipt.id.clone())
        }
        _ => panic!("successful native capture chain lost"),
    };
    let tx = capture::transaction(&db).unwrap();
    tx.execute("UPDATE facts SET label='rolled back input'", [])
        .unwrap();
    tx.rollback().unwrap();
    let tx = capture::transaction(&db).unwrap();
    tx.execute("UPDATE facts SET label='after rollback'", [])
        .unwrap();
    tx.commit().unwrap();
    let continuation = tail(
        &db,
        &CaptureTailRequest {
            scope: scope.clone(),
            expected: stamp,
            after: id,
        },
    )
    .unwrap();
    let CaptureTail::Ready { batches, .. } = continuation else {
        panic!("explicit successful rollback lost the following capture");
    };
    assert_eq!(batches.len(), 1);
    let expected = replica_commit::token(&db).unwrap();
    let after = db
        .query_row("SELECT max(id) FROM replica_capture_batches", [], |row| {
            row.get::<_, i64>(0)
        })
        .unwrap()
        .to_string();
    let tx = capture::transaction(&db).unwrap();
    tx.execute("UPDATE facts SET label='metadata transaction'", [])
        .unwrap();
    tx.execute(
        "INSERT INTO replica_inbox VALUES('unmanaged',x'CAFE',NULL,'invalid',NULL)",
        [],
    )
    .unwrap();
    tx.commit().unwrap();
    assert!(matches!(
        tail(
            &db,
            &CaptureTailRequest {
                scope,
                expected,
                after
            }
        )
        .unwrap(),
        CaptureTail::SnapshotRequired
    ));
    assert_eq!(
        db.query_row("SELECT count(*) FROM replica_capture_batches", [], |row| {
            row.get::<_, i64>(0)
        })
        .unwrap(),
        4
    );
    assert_eq!(
        db.query_row("SELECT label FROM facts", [], |row| row.get::<_, String>(0))
            .unwrap(),
        "metadata transaction"
    );
}

#[test]
fn continuation_budget_expiry_and_oversized_raw_input_keep_original_batches_for_snapshot_recovery()
{
    let (db, scope, first) = fixture();
    let expected = replica_commit::token(&db).unwrap();
    for index in 0..257 {
        let tx = capture::transaction(&db).unwrap();
        tx.execute("UPDATE facts SET label=?1", [format!("input-{index}")])
            .unwrap();
        tx.commit().unwrap();
    }
    assert!(matches!(
        tail(
            &db,
            &CaptureTailRequest {
                scope: scope.clone(),
                expected,
                after: first.id
            }
        )
        .unwrap(),
        CaptureTail::SnapshotRequired
    ));
    let expected = replica_commit::token(&db).unwrap();
    let after = db
        .query_row("SELECT max(id) FROM replica_capture_batches", [], |row| {
            row.get::<_, i64>(0)
        })
        .unwrap()
        .to_string();
    let tx = capture::transaction(&db).unwrap();
    tx.execute(
        "UPDATE facts SET label=?1",
        ["x".repeat(16 * 1024 * 1024 + 1)],
    )
    .unwrap();
    tx.commit().unwrap();
    assert!(matches!(
        tail(
            &db,
            &CaptureTailRequest {
                scope,
                expected,
                after
            }
        )
        .unwrap(),
        CaptureTail::SnapshotRequired
    ));
    assert_eq!(
        db.query_row("SELECT count(*) FROM replica_capture_batches", [], |row| {
            row.get::<_, i64>(0)
        })
        .unwrap(),
        259
    );
    assert_eq!(
        db.query_row("SELECT length(label) FROM facts", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        16 * 1024 * 1024 + 1
    );
}

#[test]
fn first_pending_capture_accepts_zero_cursor_without_accepting_zero_receipt_id() {
    let (db, scope, first) = fixture();
    let expected = replica_commit::token(&db).unwrap();
    assert!(commit(&db, &scope, &expected, &metadata(), &[first])
        .unwrap()
        .is_some());
    let expected = replica_commit::token(&db).unwrap();
    let tx = capture::transaction(&db).unwrap();
    tx.execute("UPDATE facts SET label='first new input'", [])
        .unwrap();
    tx.commit().unwrap();
    let CaptureTail::Ready { batches, .. } = tail(
        &db,
        &CaptureTailRequest {
            scope: scope.clone(),
            expected,
            after: "0".into(),
        },
    )
    .unwrap() else {
        panic!("first pending capture lost its predecessor proof");
    };
    assert_eq!(batches.len(), 1);
    let bytes = STANDARD.decode(&batches[0].bytes).unwrap();
    assert_eq!(
        bytes,
        read_batch(&db, &batches[0].receipt, &scope.configuration).unwrap()
    );
    let invalid = CaptureReceipt {
        id: "0".into(),
        ..batches[0].receipt.clone()
    };
    assert!(read_batch(&db, &invalid, &scope.configuration).is_err());
}

#[test]
fn local_pending_observation_keeps_disabled_network_status_durable_and_ignores_rolled_back_edits() {
    let mut db = Connection::open_in_memory().unwrap();
    db.execute_batch(include_str!(
        "../../../../../packages/db-schema/schema/main.sql"
    ))
    .unwrap();
    db.execute_batch("PRAGMA foreign_keys=ON;INSERT INTO library_identity VALUES(1,'source','base',NULL,1);INSERT INTO schema_meta VALUES('local_generation','generation',1);CREATE TABLE facts(id INTEGER PRIMARY KEY AUTOINCREMENT,label TEXT NOT NULL);INSERT INTO facts VALUES(1,'before');CREATE TABLE guard_parent(id INTEGER PRIMARY KEY);CREATE TABLE guard_child(id INTEGER REFERENCES guard_parent(id) DEFERRABLE INITIALLY DEFERRED)").unwrap();
    let configuration = CaptureConfiguration {
        source_id: "source".into(),
        generation: "generation".into(),
        epoch: "epoch".into(),
        actor: "native".into(),
        profile_hash: "a".repeat(64),
        tables: vec!["facts".into()],
    };
    capture::configure(&mut db, &configuration).unwrap();
    db.execute(
        "INSERT INTO replica_state VALUES('main','source','epoch',?1,'native',0,0,0,?2,?3)",
        rusqlite::params![
            configuration.profile_hash,
            br#"{"id":"baseline"}"#,
            b"replica-rows-v3"
        ],
    )
    .unwrap();
    assert!(observe(&db, &configuration).unwrap().pending_local);
    let packet = serde_json::json!({"format":"tau-replica-peer","version":1,"kind":"watermark","source":"source","epoch":"epoch","actor":"native","issuer":"native","sequence":"1","updatedAt":1,"name":"native","protocolEpoch":1,"schemaRevision":1,"profile":configuration.profile_hash,"checkpoint":"baseline","applied":{"native":"0"},"settled":true});
    let bytes = super::super::replica_json::canonical_bytes(&packet).unwrap();
    db.execute("INSERT INTO replica_peer_records(digest,payload,status,actor_id,issuer_id,sequence,kind,published) VALUES(?1,?2,'known','native','native',1,'watermark',1)",rusqlite::params![format!("{:x}",Sha256::digest(&bytes)),bytes]).unwrap();
    assert!(!observe(&db, &configuration).unwrap().pending_local);
    // 设备名是 JSON 键。后继未结算声明不能隐藏已确认原件，其他设备的同号回执不能代偿。
    {
        let tx = db.unchecked_transaction().unwrap();
        let actor = r#"phone."a\b"#;
        tx.execute(
            "UPDATE replica_state SET actor_id=?1,next_sequence=2",
            [actor],
        )
        .unwrap();
        for (sequence, settled) in [(1, true), (2, false)] {
            let packet =
                serde_json::json!({"settled":settled,"applied":{(actor):"2","native":"3"}});
            let bytes = super::super::replica_json::canonical_bytes(&packet).unwrap();
            tx.execute(
                "INSERT INTO replica_peer_records VALUES(?1,?2,'known',?3,?3,?4,'watermark',1)",
                rusqlite::params![
                    format!("{:x}", Sha256::digest(&bytes)),
                    bytes,
                    actor,
                    sequence
                ],
            )
            .unwrap();
        }
        let pending = || {
            tx.query_row(
                include_str!("../../../../../packages/db-schema/schema/replica-local-pending.sql"),
                [],
                |row| row.get::<_, bool>(0),
            )
            .unwrap()
        };
        assert!(!pending());
        tx.execute("UPDATE replica_state SET next_sequence=3", [])
            .unwrap();
        assert!(pending());
        tx.execute("UPDATE replica_state SET next_sequence=2", [])
            .unwrap();
        tx.execute(
            "DELETE FROM replica_peer_records WHERE issuer_id=?1 AND sequence=1",
            [actor],
        )
        .unwrap();
        assert!(pending());
    }
    let tx = capture::transaction(&db).unwrap();
    tx.execute_batch("UPDATE facts SET label='rollback';INSERT INTO guard_child VALUES(404)")
        .unwrap();
    assert!(tx.commit().is_err());
    assert!(!observe(&db, &configuration).unwrap().pending_local);
    assert_eq!(
        db.query_row("SELECT label FROM facts", [], |row| row.get::<_, String>(0))
            .unwrap(),
        "before"
    );
    let tx = capture::transaction(&db).unwrap();
    tx.execute("UPDATE facts SET label='after'", []).unwrap();
    tx.commit().unwrap();
    let status = observe(&db, &configuration).unwrap();
    assert!(status.pending && status.pending_local);
    assert_eq!(
        db.query_row("SELECT count(*) FROM replica_capture_batches", [], |row| {
            row.get::<_, i64>(0)
        })
        .unwrap(),
        1
    );
}
