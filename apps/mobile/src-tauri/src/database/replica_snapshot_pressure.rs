// 真机验收通过不同进程重开同一专用夹具，磁盘与内存限额只施加给该测试进程。
use super::*;
use crate::database::capture;
use std::io::Write;

fn queue(db: &Connection) -> Vec<String> {
    let mut hashes = Vec::new();
    let mut statement = db.prepare(
        "SELECT b.payload_hash,p.bytes,p.sha256 FROM replica_capture_batches b JOIN replica_capture_parts p ON p.batch_id=b.id ORDER BY b.id,p.part",
    ).unwrap();
    let mut rows = statement.query([]).unwrap();
    while let Some(row) = rows.next().unwrap() {
        let part = row.get::<_, Vec<u8>>(1).unwrap();
        let hash = receipt::hex(digest::digest(&SHA256, &part));
        assert_eq!(hash, row.get::<_, String>(2).unwrap());
        hashes.push(format!("{}:{hash}", row.get::<_, String>(0).unwrap()));
    }
    hashes
}

fn edit(db: &Connection, value: &str) {
    let write = capture::transaction(db).unwrap();
    write
        .execute("UPDATE facts SET value=?1 WHERE id=1", [value])
        .unwrap();
    write.commit().unwrap();
}

#[test]
#[ignore = "requires TAU_UPGRADE_TRIAL and TAU_UPGRADE_STEP in a private test directory"]
fn device_upgrade_recovery() {
    let id = uuid::Uuid::parse_str(&std::env::var("TAU_UPGRADE_TRIAL").unwrap()).unwrap();
    let root = std::env::temp_dir().join(format!("tau-upgrade-{id}"));
    let step = std::env::var("TAU_UPGRADE_STEP").unwrap();
    let (fixture, scope) = tests::scope_fixture();
    let path = root.join("source.db");
    let witness = root.join("expected.json");
    if step == "seed" {
        fs::create_dir(&root).unwrap();
        fixture
            .execute("VACUUM INTO ?1", [path.to_str().unwrap()])
            .unwrap();
        let db = Connection::open(&path).unwrap();
        db.execute_batch("PRAGMA journal_mode=WAL; UPDATE replica_capture_state SET schema_cookie=(SELECT schema_version FROM pragma_schema_version)").unwrap();
        let tx = db.unchecked_transaction().unwrap();
        for _ in 0..1024 {
            tx.execute("INSERT INTO facts(value) VALUES(zeroblob(1048576))", [])
                .unwrap();
        }
        tx.commit().unwrap();
        edit(&db, "before");
        let pending = queue(&db);
        assert!(!pending.is_empty());
        fs::write(&witness, serde_json::to_vec(&pending).unwrap()).unwrap();
        return;
    }
    drop(fixture);
    assert!(matches!(
        step.as_str(),
        "limited" | "interrupt" | "recover" | "memory" | "full"
    ));
    let db = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_WRITE).unwrap();
    let expected: Vec<String> = serde_json::from_slice(&fs::read(&witness).unwrap()).unwrap();
    assert_eq!(queue(&db), expected);
    let current = || {
        db.query_row("SELECT value FROM facts WHERE id=1", [], |r| {
            r.get::<_, String>(0)
        })
        .unwrap()
    };
    assert_eq!(
        current(),
        if step == "recover" {
            "during"
        } else {
            "before"
        }
    );
    if matches!(step.as_str(), "full" | "memory") {
        let target = Connection::open(root.join(format!("{step}.db"))).unwrap();
        let tx = db.unchecked_transaction().unwrap();
        if step == "full" {
            target.pragma_update(None, "max_page_count", 128).unwrap();
            let error = copy_snapshot_pages(&tx, &target).unwrap_err();
            assert!(error.starts_with("REPLICA_STORAGE_FULL"), "{error}");
        } else {
            // 由独立进程执行，仅限制 SQLite 分配，恢复限额后再核对原库。
            let old = unsafe { ffi::sqlite3_hard_heap_limit64(ffi::sqlite3_memory_used()) };
            let result = copy_snapshot_pages(&tx, &target);
            let code = unsafe {
                ffi::sqlite3_hard_heap_limit64(old);
                ffi::sqlite3_errcode(target.handle())
            };
            assert!(result.is_err());
            assert_eq!(code, ffi::SQLITE_NOMEM);
        }
        drop(tx);
        assert_eq!(queue(&db), expected);
        assert_eq!(current(), "before");
        return;
    }
    let directory = root.join("snapshots");
    let opened = open(
        &db,
        &OpenRequest {
            scope: scope.clone(),
            purpose: SnapshotPurpose::UpgradeCapture,
        },
        &directory,
    );
    if step == "limited" {
        let error = opened.unwrap_err();
        assert!(
            error == FAILURE || error.starts_with("REPLICA_STORAGE_FULL"),
            "{error}"
        );
        assert_eq!(queue(&db), expected);
        assert_eq!(current(), "before");
        assert_eq!(fs::read_dir(&directory).unwrap().count(), 0);
        return;
    }
    let file = seal(opened.unwrap()).unwrap();
    assert_eq!(fs::read_dir(&directory).unwrap().count(), 1);
    let id = file["id"].as_str().unwrap().to_owned();
    let total = file["bytes"].as_u64().unwrap();
    let mut copied = 0;
    let mut sha = digest::Context::new(&SHA256);
    let mut target = File::create(root.join("receiver.db")).unwrap();
    while copied < total {
        let bytes = read_upgrade_chunk(
            UpgradeChunk {
                id: id.clone(),
                offset: copied,
                length: PART_BYTES.min((total - copied) as usize),
                consume: true,
            },
            |scope| validate_generation(&db, scope),
        )
        .unwrap();
        sha.update(&bytes);
        target.write_all(&bytes).unwrap();
        copied += bytes.len() as u64;
        if step == "interrupt" && copied == 2 * RELEASE_BYTES {
            edit(&db, "during");
            let pending = queue(&db);
            assert!(pending.starts_with(&expected) && pending.len() > expected.len());
            fs::write(&witness, serde_json::to_vec(&pending).unwrap()).unwrap();
            eprintln!("TAU_UPGRADE_EDIT_COMMITTED");
        }
    }
    target.sync_all().unwrap();
    assert_eq!(receipt::hex(sha.finish()), file["sha256"]);
    release(&ReleaseRequest {
        scope,
        id: Some(id),
    })
    .unwrap();
    assert_eq!(fs::read_dir(&directory).unwrap().count(), 0);
    assert_eq!(step, "recover", "验收驱动未在传输期间终止进程");
    assert_eq!(queue(&db), expected);
    assert_eq!(current(), "during");
    let copy =
        Connection::open_with_flags(root.join("receiver.db"), OpenFlags::SQLITE_OPEN_READ_ONLY)
            .unwrap();
    assert_eq!(queue(&copy), expected);
    for connection in [&db, &copy] {
        assert_eq!(
            connection
                .query_row("PRAGMA integrity_check", [], |r| r.get::<_, String>(0))
                .unwrap(),
            "ok"
        );
    }
    eprintln!(
        "TAU_UPGRADE_VERIFIED bytes={total} parts={}",
        expected.len()
    );
}
