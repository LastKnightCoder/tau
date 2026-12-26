use super::recovery::recover;
use rusqlite::{Connection, OpenFlags};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{atomic::AtomicU8, Arc},
};
use uuid::Uuid;

struct Library {
    root: PathBuf,
    file: PathBuf,
}

impl Library {
    fn new() -> Self {
        let root = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("tau-recovery-{}", Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let file = root.join("main.db");
        let db = Connection::open(&file).unwrap();
        crate::database::migrator::initialize_replica_schema(&db, "local").unwrap();
        db.execute_batch(
            "INSERT INTO library_identity VALUES(1,'source','baseline',NULL,1);
             CREATE TABLE notes(id INTEGER PRIMARY KEY, body BLOB);
             INSERT INTO notes VALUES(1,'earlier'),(2,zeroblob(131072));
             DELETE FROM notes WHERE id=2;
             INSERT INTO replica_events VALUES('sent','author',1,1,x'1234',0);
             INSERT INTO replica_outbox VALUES('sent');
             INSERT INTO replica_inbox VALUES('received',x'5678',NULL,'known',NULL);
             INSERT INTO replica_capture_state SELECT 'main','{}',schema_version FROM pragma_schema_version;",
        )
        .unwrap();
        Self { root, file }
    }

    fn backup(&self, current: bool) -> PathBuf {
        let dir = self.root.join(if current {
            "main.db.tau-space".into()
        } else {
            format!("main.db.tau-space.recovery-{}", Uuid::new_v4())
        });
        fs::create_dir(&dir).unwrap();
        fs::write(dir.join("owner"), "tau-space-v1").unwrap();
        let path = dir.join("snapshot.db");
        fs::copy(&self.file, &path).unwrap();
        path
    }

    fn recover(&self) -> &'static str {
        recover(&self.file, "local", &Arc::new(AtomicU8::new(0))).unwrap()
    }

    fn retained(&self) -> Vec<PathBuf> {
        fs::read_dir(&self.root)
            .unwrap()
            .map(|entry| entry.unwrap().path().join("snapshot.db"))
            .filter(|path| path.is_file())
            .collect()
    }
}

impl Drop for Library {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.root).unwrap();
    }
}

fn body(file: &Path) -> String {
    let db = Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    db.query_row("SELECT body FROM notes WHERE id=1", [], |row| row.get(0))
        .unwrap()
}

fn sync_material(db: &Connection) -> (String, String, bool) {
    db.query_row(
        "SELECT hex(e.payload),hex(i.payload),c.schema_cookie=s.schema_version
             FROM replica_outbox o JOIN replica_events e ON e.id=o.event_id,
                  replica_inbox i, replica_capture_state c, pragma_schema_version s",
        [],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )
    .unwrap()
}

#[test]
fn ignores_other_databases_and_invalid_suffixes_without_opening_the_main_file() {
    let library = Library::new();
    let other = library.backup(false);
    let similar = library.root.join("main.db.tau-space.recovery-unknown");
    fs::rename(other.parent().unwrap(), &similar).unwrap();
    fs::remove_file(&library.file).unwrap();
    fs::create_dir(library.root.join("another.db.tau-space")).unwrap();
    assert_eq!(library.recover(), "none");
    assert!(!library.file.exists());
    assert!(similar.join("snapshot.db").exists());
}

#[test]
fn cancelled_cleanup_is_rediscovered_and_only_removes_a_sealed_exact_match() {
    let library = Library::new();
    let copy = library.backup(false);
    let original = fs::read(&library.file).unwrap();
    let cancelled = Arc::new(AtomicU8::new(1));
    assert_eq!(
        recover(&library.file, "local", &cancelled).unwrap(),
        "deferred"
    );
    assert!(fs::read(&copy).unwrap() == original);
    assert_eq!(library.recover(), "recovered");
    assert!(!copy.parent().unwrap().exists());
    assert_eq!(library.recover(), "none");
    assert!(fs::read(&library.file).unwrap() == original);
}

#[test]
fn retains_a_compact_copy_of_distinct_edits_and_its_sync_material() {
    let library = Library::new();
    let current = library.backup(true);
    library.backup(false);
    let initial_size = fs::metadata(&current).unwrap().len();
    let db = Connection::open(&library.file).unwrap();
    db.execute_batch(
        "UPDATE notes SET body='present' WHERE id=1; PRAGMA wal_checkpoint(TRUNCATE);",
    )
    .unwrap();
    let before = fs::read(&library.file).unwrap();
    assert_eq!(before.len() as u64, initial_size);

    assert_eq!(library.recover(), "recovered");
    assert!(!current.parent().unwrap().exists());
    let retained = library.retained();
    assert_eq!(retained.len(), 1);
    let copy = &retained[0];
    assert!(fs::metadata(copy).unwrap().len() < initial_size);
    assert_eq!(body(copy), "earlier");
    let old = Connection::open_with_flags(copy, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    let material = sync_material(&old);
    assert_eq!(material, ("1234".into(), "5678".into(), true));
    assert_eq!(
        old.query_row("PRAGMA integrity_check", [], |r| r.get::<_, String>(0))
            .unwrap(),
        "ok"
    );
    assert!(fs::read(&library.file).unwrap() == before);
    assert_eq!(body(&library.file), "present");
    db.execute("UPDATE notes SET body='later' WHERE id=1", [])
        .unwrap();
    assert_eq!(body(&library.file), "later");
}

#[test]
fn uncheckpointed_edits_do_not_turn_an_older_copy_into_a_duplicate() {
    let library = Library::new();
    let copy = library.backup(true);
    let db = Connection::open(&library.file).unwrap();
    db.execute_batch("PRAGMA wal_autocheckpoint=0; UPDATE notes SET body='in-wal' WHERE id=1;")
        .unwrap();
    assert!(fs::read(&library.file).unwrap() == fs::read(&copy).unwrap());
    let wal = library.root.join("main.db-wal");
    let pending = fs::read(&wal).unwrap();
    assert!(!pending.is_empty());
    library.recover();
    assert!(fs::read(wal).unwrap() == pending);
    assert_eq!(body(&library.file), "in-wal");
    let retained = library.retained();
    assert_eq!(retained.len(), 1);
    assert_eq!(body(&retained[0]), "earlier");
}

#[test]
fn pending_journals_and_unowned_or_invalid_copies_survive_intact() {
    let library = Library::new();
    for name in [
        "snapshot.db-wal",
        "snapshot.db-journal",
        "owner",
        "unrelated",
    ] {
        let copy = library.backup(false);
        let dir = copy.parent().unwrap();
        let side = dir.join(name);
        fs::write(&side, "uncommitted").unwrap();
        let before = fs::read(&copy).unwrap();
        assert_eq!(library.recover(), "attention", "{name}");
        assert_eq!(fs::read(&side).unwrap(), b"uncommitted");
        assert!(fs::read(&copy).unwrap() == before);
        fs::remove_dir_all(dir).unwrap();
    }
    let copy = library.backup(true);
    fs::remove_file(copy.with_file_name("owner")).unwrap();
    assert_eq!(library.recover(), "attention");
    assert!(copy.exists());
    fs::write(copy.with_file_name("owner"), "tau-space-v1").unwrap();
    fs::write(&copy, "interrupted backup").unwrap();
    assert_eq!(library.recover(), "attention");
    assert_eq!(fs::read(copy).unwrap(), b"interrupted backup");
}

#[test]
fn mismatched_identity_or_capture_registration_forbids_trimming() {
    let library = Library::new();
    for sql in [
        "UPDATE schema_meta SET value='other' WHERE key='local_generation'",
        "UPDATE library_identity SET source_id='another'",
        "UPDATE replica_capture_state SET schema_cookie=schema_cookie+1",
    ] {
        let copy = library.backup(true);
        Connection::open(&copy).unwrap().execute_batch(sql).unwrap();
        let bytes = fs::read(&copy).unwrap();
        assert_eq!(library.recover(), "attention", "{sql}");
        assert!(fs::read(&copy).unwrap() == bytes);
        fs::remove_dir_all(copy.parent().unwrap()).unwrap();
    }
}

#[cfg(unix)]
#[test]
fn links_cannot_redirect_work_to_an_unrelated_file() {
    use std::os::unix::fs::symlink;
    let library = Library::new();
    let copy = library.backup(true);
    let outside = library.root.join("outside.db");
    fs::rename(&copy, &outside).unwrap();
    let original = fs::read(&outside).unwrap();
    symlink(&outside, &copy).unwrap();
    assert_eq!(library.recover(), "attention");
    assert!(copy.is_symlink());
    fs::remove_file(&copy).unwrap();
    fs::hard_link(&outside, &copy).unwrap();
    assert_eq!(library.recover(), "attention");
    assert!(copy.exists());
    assert!(fs::read(outside).unwrap() == original);
}

#[test]
fn a_clean_duplicate_cannot_hide_an_unfinished_backup() {
    let library = Library::new();
    let pending = library.backup(true);
    fs::remove_file(&pending).unwrap();
    let duplicate = library.backup(false);
    assert_eq!(library.recover(), "attention");
    assert!(pending.with_file_name("owner").exists());
    assert!(!duplicate.exists());
}

#[test]
fn exclusive_writer_defers_cleanup_until_the_lock_is_released() {
    let library = Library::new();
    let writer = Connection::open(&library.file).unwrap();
    writer.execute_batch("PRAGMA journal_mode=DELETE;").unwrap();
    let copy = library.backup(false);
    let before = fs::read(&copy).unwrap();
    writer.execute_batch("BEGIN EXCLUSIVE;").unwrap();
    assert_eq!(library.recover(), "deferred");
    assert!(fs::read(&copy).unwrap() == before);
    writer.execute_batch("ROLLBACK;").unwrap();
    assert_eq!(library.recover(), "recovered");
    assert!(!copy.exists());
    assert_eq!(body(&library.file), "earlier");
}

#[test]
#[ignore = "requires TAU_RECOVERY_STRESS_MIB and space for a synthetic SQLite backup"]
fn large_snapshot_reclaims_free_pages_without_changing_the_active_database() {
    let mib = std::env::var("TAU_RECOVERY_STRESS_MIB")
        .unwrap()
        .parse::<u32>()
        .unwrap();
    assert!(mib > 0);
    let library = Library::new();
    let copy = library.backup(true);
    let old = Connection::open(&copy).unwrap();
    // 分批写完再一起释放，避免重复使用上一批的空闲页。
    for sql in [
        "WITH RECURSIVE ids(i) AS (VALUES(?1) UNION ALL SELECT i+1 FROM ids WHERE i<?2)
         INSERT INTO notes SELECT i,zeroblob(1048576) FROM ids",
        "DELETE FROM notes WHERE id BETWEEN ?1 AND ?2",
    ] {
        let mut statement = old.prepare(sql).unwrap();
        for start in (0..i64::from(mib)).step_by(16) {
            statement
                .execute([start + 2, (start + 16).min(i64::from(mib)) + 1])
                .unwrap();
        }
    }
    let free = super::number(&old, "freelist_count").unwrap();
    assert!(free > 0);
    drop(old);
    let before = fs::metadata(&copy).unwrap().len();
    assert!(before >= u64::from(mib) * 1024 * 1024);

    let active = Connection::open(&library.file).unwrap();
    active
        .execute("UPDATE notes SET body='present' WHERE id=1", [])
        .unwrap();
    {
        let mut vacuum = active.prepare("PRAGMA incremental_vacuum").unwrap();
        let mut pages = vacuum.query([]).unwrap();
        while pages.next().unwrap().is_some() {}
    }
    active
        .execute_batch("PRAGMA wal_checkpoint(TRUNCATE)")
        .unwrap();
    assert_eq!(super::number(&active, "freelist_count").unwrap(), 0);
    let material = sync_material(&active);
    let original = fs::read(&library.file).unwrap();
    eprintln!(
        "recovery fixture: active_bytes={} backup_bytes={before} free_pages={free}",
        original.len()
    );

    assert_eq!(library.recover(), "recovered");
    let retained = library.retained();
    assert_eq!(retained.len(), 1);
    let after = fs::metadata(&retained[0]).unwrap().len();
    let old = Connection::open_with_flags(&retained[0], OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    let remaining = super::number(&old, "freelist_count").unwrap();
    eprintln!(
        "recovery result: active_bytes={} backup_bytes={after} free_pages={remaining}",
        fs::metadata(&library.file).unwrap().len()
    );
    assert_eq!(remaining, 0);
    assert!(after < before);
    assert_eq!(body(&retained[0]), "earlier");
    assert_eq!(sync_material(&old), material);
    assert_eq!(body(&library.file), "present");
    assert_eq!(sync_material(&active), material);
    assert!(fs::read(&library.file).unwrap() == original);
}

#[test]
fn unrecognized_bytes_after_the_last_sqlite_page_survive_recovery() {
    use std::io::Write;
    let library = Library::new();
    let copy = library.backup(true);
    fs::OpenOptions::new()
        .append(true)
        .open(&copy)
        .unwrap()
        .write_all(b"unknown trailing material")
        .unwrap();
    let original = fs::read(&copy).unwrap();
    assert_eq!(library.recover(), "attention");
    assert!(fs::read(&copy).unwrap() == original);
}

#[test]
fn a_wal_appearing_during_final_validation_prevents_deletion() {
    let library = Library::new();
    let copy = library.backup(false);
    let original = fs::read(&copy).unwrap();
    let wal = copy.with_file_name("snapshot.db-wal");
    let result = super::recovery::remove_duplicate(copy.parent().unwrap(), || {
        fs::write(&wal, b"just committed").unwrap();
        Ok(())
    });
    assert!(result.is_err());
    assert_eq!(fs::read(&wal).unwrap(), b"just committed");
    assert!(fs::read(&copy).unwrap() == original);
}

#[cfg(unix)]
#[test]
fn manual_retry_refuses_linked_files_but_preserves_an_owner_only_backup() {
    let library = Library::new();
    let copy = library.backup(true);
    let outside = library.root.join("outside.db");
    fs::hard_link(&copy, &outside).unwrap();
    let original = fs::read(&outside).unwrap();
    let db = Connection::open(&library.file).unwrap();
    let optimize = || super::optimize(&db, &AtomicU8::new(0), |_| {}, || Ok(()));
    assert!(optimize().is_err());
    assert!(fs::read(&copy).unwrap() == original);
    fs::remove_file(&copy).unwrap();

    assert_eq!(optimize().unwrap()["kind"], "completed");
    assert!(!copy.parent().unwrap().exists());
    let archive = fs::read_dir(&library.root)
        .unwrap()
        .map(|entry| entry.unwrap().path().join("owner"))
        .find(|path| path.is_file())
        .unwrap();
    assert_eq!(fs::read(archive).unwrap(), b"tau-space-v1");
    assert!(fs::read(outside).unwrap() == original);
}

#[test]
fn stopping_manual_optimization_never_removes_a_replaced_snapshot() {
    use std::sync::atomic::Ordering;
    let library = Library::new();
    let copy = library.root.join("main.db.tau-space/snapshot.db");
    let replacement = library.root.join("replacement.db");
    fs::copy(&library.file, &replacement).unwrap();
    Connection::open(&replacement)
        .unwrap()
        .execute("UPDATE notes SET body='another' WHERE id=1", [])
        .unwrap();
    let original = fs::read(&replacement).unwrap();
    let db = Connection::open(&library.file).unwrap();
    let control = AtomicU8::new(0);
    let result = super::optimize(
        &db,
        &control,
        |event| {
            if event["stage"] == "compact-content" && replacement.exists() {
                fs::rename(&copy, library.root.join("verified.db")).unwrap();
                fs::rename(&replacement, &copy).unwrap();
                control.store(super::STOPPED, Ordering::Release);
            }
        },
        || Ok(()),
    );
    assert!(result.is_err());
    assert!(fs::read(&copy).unwrap() == original);
    assert_eq!(body(&library.file), "earlier");
}
