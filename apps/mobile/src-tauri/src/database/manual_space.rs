mod recovery;
#[cfg(test)]
mod recovery_tests;

use super::{local_compaction as local, replica_metadata_pack, replica_snapshot, schema};
use crate::{history_compression, history_payload};
use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU8, Ordering},
        Arc, Mutex,
    },
    time::Instant,
};

const FAILED: &str = "SPACE_CHECK_FAILED";
const STAMP: &str = "local:space-optimization";
const OWNER: &[u8] = b"tau-space-v1";
const STOPPED: u8 = 1;
const COMMITTING: u8 = 2;
type Result<T> = std::result::Result<T, String>;
fn sql<T>(r: rusqlite::Result<T>) -> Result<T> {
    r.map_err(|error| match error.sqlite_error_code() {
        Some(
            rusqlite::ErrorCode::DatabaseBusy
            | rusqlite::ErrorCode::DatabaseLocked
            | rusqlite::ErrorCode::DiskFull,
        ) => "SPACE_BUSY".into(),
        _ => FAILED.into(),
    })
}
fn check(ok: bool) -> Result<()> {
    if ok {
        Ok(())
    } else {
        Err(FAILED.into())
    }
}
fn number(db: &Connection, key: &str) -> Result<u64> {
    sql(db.pragma_query_value(None, key, |r| r.get(0)))
}
fn owned_snapshot(dir: &Path) -> bool {
    let marker = dir.join("owner");
    fs::symlink_metadata(dir).is_ok_and(|m| m.is_dir())
        && fs::symlink_metadata(&marker).is_ok_and(|m| m.is_file() && m.len() == OWNER.len() as u64)
        && fs::read(marker).is_ok_and(|bytes| bytes == OWNER)
}

fn size(path: &str) -> Result<u64> {
    let mut n = fs::metadata(path).map_err(|_| FAILED)?.len();
    for ext in ["-wal", "-shm"] {
        match fs::metadata(format!("{path}{ext}")) {
            Ok(v) => n += v.len(),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
            Err(_) => return Err(FAILED.into()),
        }
    }
    // 重试后仍会保留不同版本的副本，前后都要计入，不能把移动目录当作释放空间。
    for dir in snapshot_dirs(Path::new(path))? {
        if owned_snapshot(&dir) {
            if let Ok(meta) = fs::symlink_metadata(dir.join("snapshot.db")) {
                if meta.is_file() {
                    n = n.saturating_add(meta.len());
                }
            }
        }
    }
    Ok(n)
}
pub(super) fn owned_snapshots(file: &Path) -> Result<Vec<PathBuf>> {
    Ok(snapshot_dirs(file)?
        .into_iter()
        .filter(|dir| inspect_snapshot_dir(dir, false).is_ok())
        .collect())
}

fn snapshot_dirs(file: &Path) -> Result<Vec<PathBuf>> {
    let mut dirs = Vec::new();
    let name = file.file_name().and_then(|s| s.to_str()).ok_or(FAILED)?;
    let current = format!("{name}.tau-space");
    let recovery = format!("{current}.recovery-");
    for entry in fs::read_dir(file.parent().ok_or(FAILED)?).map_err(|_| FAILED)? {
        let entry = entry.map_err(|_| FAILED)?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if name != current
            && !name.strip_prefix(&recovery).is_some_and(|id| {
                uuid::Uuid::try_parse(id).is_ok_and(|v| v.to_string().eq_ignore_ascii_case(id))
            })
        {
            continue;
        }
        let dir = entry.path();
        dirs.push(dir);
    }
    Ok(dirs)
}
fn revision(db: &Connection) -> Result<Option<i64>> {
    sql(db
        .query_row(
            "SELECT revision FROM replica_state WHERE id='main'",
            [],
            |r| r.get(0),
        )
        .optional())
}
fn eligible(db: &Connection) -> Result<bool> {
    Ok(local::safe(db)? && (revision(db)?.is_none() || (super::replica_reference_storage::completed(db)? && super::capture::replica_writes_allowed(db,&["content_history_versions","content_document_states"])?)) &&
 !sql(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='trigger' AND tbl_name IN ('content_history_versions','schema_meta','replica_capture_state')").and_then(|mut s|s.exists([])))?)
}
fn space(db: &Connection) -> Result<(u64, u64)> {
    let bytes = number(db, "page_count")?.saturating_mul(number(db, "page_size")?);
    let dir = PathBuf::from(format!("{}.tau-space", db.path().ok_or(FAILED)?));
    let older = if owned_snapshot(&dir) {
        sealed_size(&dir).unwrap_or(0)
    } else {
        0
    };
    // 新副本已落盘时，旧副本缩页还可能为每页写入 WAL 帧。主库整理在这一步之后。
    let recovery = bytes.saturating_add(older).saturating_add(older / 8);
    let required = bytes
        .saturating_mul(3)
        .max(recovery)
        .saturating_add(64 * 1024 * 1024);
    #[cfg(unix)]
    let available = {
        let v = rustix::fs::statvfs(db.path().ok_or(FAILED)?).map_err(|_| FAILED)?;
        (v.f_bavail as u64).saturating_mul(v.f_frsize as u64)
    };
    #[cfg(not(unix))]
    let available = 0u64;
    Ok((required, available))
}
fn integrity(db: &Connection) -> Result<u64> {
    let status: String = sql(db.query_row("PRAGMA integrity_check", [], |r| r.get(0)))?;
    check(
        status == "ok"
            && !sql(db
                .prepare("PRAGMA foreign_key_check")
                .and_then(|mut s| s.exists([])))?,
    )?;
    sql(db.query_row(
        "SELECT COUNT(*) FROM sqlite_schema WHERE type='table'",
        [],
        |r| r.get(0),
    ))
}
fn evidence(db: &Connection, control: &AtomicU8) -> Result<Vec<u8>> {
    let mut hash = Sha256::new();
    for (table, key, col, codec) in [
        ("content_history_versions", "id", "state", "payload_codec"),
        ("content_document_states", "state_hash", "state", "NULL"),
        ("replica_events", "id", "payload", "NULL"),
        ("replica_inbox", "encoding_id", "payload", "NULL"),
    ] {
        hash.update(table);
        let mut statement = sql(db.prepare(&format!(
            "SELECT {key},{col},{codec} FROM {table} WHERE {col} IS NOT NULL ORDER BY rowid"
        )))?;
        let mut rows = sql(statement.query([]))?;
        while let Some(row) = sql(rows.next())? {
            check(control.load(Ordering::Acquire) != STOPPED)?;
            let id: String = sql(row.get(0))?;
            let bytes: Vec<u8> = sql(row.get(1))?;
            let raw = match table {
                "content_history_versions" => {
                    history_payload::decode(&sql(row.get::<_, String>(2))?, &bytes)?
                }
                "content_document_states" => local::document(bytes)?,
                _ => local::packet(db, bytes)?,
            };
            hash.update((id.len() as u64).to_le_bytes());
            hash.update(id);
            hash.update((raw.len() as u64).to_le_bytes());
            hash.update(raw);
        }
    }
    Ok(hash.finalize().to_vec())
}

fn snapshot(file: &str, path: &Path) -> Result<recovery::Stamp> {
    let reader = sql(Connection::open_with_flags(
        file,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    ))?;
    let read = sql(reader.unchecked_transaction())?;
    // 只写本次排他创建的文件，避免另一份副本被当作临时目标。
    let target = fs::File::create_new(path).map_err(|_| FAILED)?;
    let initial = recovery::file_stamp(&target)?;
    check(initial == recovery::stamp(path)?)?;
    let backup = sql(Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    ))?;
    replica_snapshot::copy_snapshot_pages(&read, &backup)?;
    sql(read.commit())?;
    check(number(&backup, "schema_version")? == number(&reader, "schema_version")?)?;
    drop(backup);
    target.sync_all().map_err(|_| FAILED)?;
    let written = recovery::file_stamp(&target)?;
    check(initial.same_file(&written) && written == recovery::stamp(path)?)?;
    Ok(written)
}
fn inspect_snapshot_dir(dir: &Path, sealed: bool) -> Result<Option<u64>> {
    check(owned_snapshot(dir))?;
    let mut len = None;
    for entry in fs::read_dir(dir).map_err(|_| FAILED)? {
        let entry = entry.map_err(|_| FAILED)?;
        let meta = fs::symlink_metadata(entry.path()).map_err(|_| FAILED)?;
        check(meta.is_file())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            check(meta.nlink() == 1)?;
        }
        match entry.file_name().to_str() {
            Some("snapshot.db") => len = Some(meta.len()),
            Some("owner" | "snapshot.db-shm") => {}
            Some("snapshot.db-wal" | "snapshot.db-journal") => check(!sealed || meta.len() == 0)?,
            _ => return Err(FAILED.into()),
        }
    }
    Ok(len)
}

fn sealed_size(dir: &Path) -> Result<u64> {
    inspect_snapshot_dir(dir, true)?.ok_or_else(|| FAILED.into())
}

fn matching_snapshot(
    older: &Path,
    current: &Path,
    control: &AtomicU8,
) -> Result<Option<recovery::Stamp>> {
    if sealed_size(older)? != sealed_size(current)? {
        return Ok(None);
    }
    let old_file = recovery::stamp(&older.join("snapshot.db"))?;
    let same = snapshot_digest(older, control)? == snapshot_digest(current, control)?;
    Ok(same.then_some(old_file))
}

fn snapshot_digest(dir: &Path, control: &AtomicU8) -> Result<Vec<u8>> {
    use std::io::Read;
    let path = dir.join("snapshot.db");
    let mut file = recovery::open_copy(&path)?;
    let mut hash = ring::digest::Context::new(&ring::digest::SHA256);
    let mut buffer = vec![0; 256 * 1024];
    loop {
        check(control.load(Ordering::Acquire) != STOPPED)?;
        let n = file.read(&mut buffer).map_err(|_| FAILED)?;
        if n == 0 {
            break;
        }
        hash.update(&buffer[..n]);
    }
    Ok(hash.finish().as_ref().to_vec())
}

// 不同版本的恢复副本必须保留。只允许 SQLite 在同代、无待合入日志的副本中回收空闲页。
fn trim_recovery(
    dir: &Path,
    source: &Connection,
    control: &AtomicU8,
    verify: impl Fn() -> Result<()>,
    cancel: Option<Arc<AtomicU8>>,
) -> Result<()> {
    let path = dir.join("snapshot.db");
    let original = recovery::stamp(&path)?;
    sealed_size(dir)?;
    let mut backup = sql(Connection::open_with_flags(
        &path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    ))?;
    sql(backup.busy_timeout(std::time::Duration::ZERO))?;
    if let Some(flag) = cancel {
        sql(backup.progress_handler(2000, Some(move || flag.load(Ordering::Acquire) == STOPPED)))?;
    }
    sql(backup.execute_batch(
        "PRAGMA synchronous=FULL;PRAGMA trusted_schema=OFF;PRAGMA cache_size=-2048;",
    ))?;
    let tx = sql(backup.transaction_with_behavior(TransactionBehavior::Immediate))?;
    if number(&tx, "auto_vacuum")? != 2 || number(&tx, "freelist_count")? == 0 {
        return Ok(());
    }
    let mode: String = sql(tx.pragma_query_value(None, "journal_mode", |r| r.get(0)))?;
    check(matches!(
        mode.as_str(),
        "wal" | "delete" | "truncate" | "persist"
    ))?;
    recovery::same_library(&tx, source)?;
    recovery::validate_length(&tx, &path)?;
    check(local::safe(&tx)?)?;
    verify()?;
    let cookie = number(&tx, "schema_version")?;
    let tables = integrity(&tx)?;
    let before = evidence(&tx, control)?;
    {
        let mut statement = sql(tx.prepare("PRAGMA main.incremental_vacuum"))?;
        let mut pages = sql(statement.query([]))?;
        while sql(pages.next())?.is_some() {
            check(control.load(Ordering::Acquire) != STOPPED)?;
        }
    }
    check(
        number(&tx, "schema_version")? == cookie
            && integrity(&tx)? == tables
            && evidence(&tx, control)? == before
            && control.load(Ordering::Acquire) != STOPPED,
    )?;
    verify()?;
    check(owned_snapshot(dir) && original.same_file(&recovery::stamp(&path)?))?;
    sql(tx.commit())
}

fn stage(name: &str, task: &str) -> Value {
    json!({"stage":name,"taskCode":task})
}

fn optimize(
    db: &Connection,
    control: &AtomicU8,
    progress: impl Fn(Value),
    verify: impl Fn() -> Result<()>,
) -> Result<Value> {
    let start = Instant::now();
    let file = db.path().ok_or(FAILED)?;
    let before = size(file)?;
    let dir = PathBuf::from(format!("{file}.tau-space"));
    let copy = dir.join("snapshot.db");
    let (required, available) = space(db)?;
    let mode: String = sql(db.pragma_query_value(None, "journal_mode", |r| r.get(0)))?;
    check(
        available >= required
            && db.is_autocommit()
            && matches!(mode.as_str(), "wal" | "delete" | "truncate" | "persist"),
    )?;
    sql(db.execute_batch("PRAGMA foreign_keys=ON;PRAGMA synchronous=FULL;"))?;
    let mut created = None;
    let mut committed = false;
    let outcome = (|| -> Result<u64> {
        let tx = sql(rusqlite::Transaction::new_unchecked(
            db,
            TransactionBehavior::Immediate,
        ))?;
        verify()?;
        let version = number(db, "data_version")?;
        check(eligible(db)? && control.load(Ordering::Acquire) != STOPPED)?;
        progress(stage("create-backup", "copying-backup-pages"));
        let mut options = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            options.mode(0o700);
        }
        let marker = dir.join("owner");
        let previous = if dir.try_exists().map_err(|_| FAILED)? {
            inspect_snapshot_dir(&dir, false)?;
            integrity(db)?;
            let older = PathBuf::from(format!(
                "{file}.tau-space.recovery-{}",
                uuid::Uuid::new_v4()
            ));
            fs::rename(&dir, &older).map_err(|_| FAILED)?;
            Some(older)
        } else {
            None
        };
        options.create(&dir).map_err(|_| FAILED)?;
        fs::write(&marker, OWNER).map_err(|_| FAILED)?;
        let owner = recovery::stamp(&marker)?;
        let verified_copy = snapshot(file, &copy)?;
        created = Some((owner, verified_copy.clone()));
        let expected = {
            let backup = sql(Connection::open_with_flags(
                &copy,
                OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NOFOLLOW,
            ))?;
            integrity(&backup)?;
            evidence(&backup, control)?
        };
        // 旧副本仅在与新核验副本逐字节一致、双方没有未合入日志时清理。
        if let Some(previous) = previous {
            match matching_snapshot(&previous, &dir, control) {
                Ok(Some(old_file)) => recovery::remove_duplicate(&previous, || {
                    verify()?;
                    sealed_size(&dir)?;
                    check(
                        control.load(Ordering::Acquire) != STOPPED
                            && recovery::stamp(&copy)? == verified_copy
                            && recovery::stamp(&previous.join("snapshot.db"))? == old_file,
                    )
                })?,
                Ok(None) => {
                    if trim_recovery(&previous, db, control, &verify, None).is_err() {
                        eprintln!("[space] 未整理旧恢复副本，保留原件");
                    }
                }
                Err(_) => eprintln!("[space] 旧副本未封存，保留恢复材料"),
            }
        }
        progress(stage("compact-content", "compacting-records"));
        let mut after = None;
        let now = super::common::now_millis();
        let mut count = 0;
        while let Some(row) = sql(history_compression::candidate(db, now, after.as_ref()))? {
            check(control.load(Ordering::Acquire) != STOPPED)?;
            if let Some(payload) = history_payload::encode(&row.payload)? {
                check(sql(history_compression::apply(&tx, &row, &payload))?)?
            }
            after = Some(row);
            count += 1;
            if count % 32 == 0 {
                progress(
                    json!({"stage":"compact-content","taskCode":"compacting-records","completed":count,"unit":"records"}),
                )
            }
        }
        if let Some(rev) = revision(db)? {
            local::compact_payloads(
                &tx,
                rev,
                || control.load(Ordering::Acquire) == STOPPED,
                |completed| {
                    progress(
                        json!({"stage":"compact-content","taskCode":"compacting-packets","unit":"batches","completed":completed}),
                    )
                },
            )?;
        }
        progress(stage("verify-integrity", "verifying-btree"));
        let tables = integrity(db)?;
        check(
            eligible(db)?
                && expected == evidence(db, control)?
                && number(db, "data_version")? == version,
        )?;
        verify()?;
        check(
            control
                .compare_exchange(0, COMMITTING, Ordering::AcqRel, Ordering::Acquire)
                .is_ok(),
        )?;
        progress(stage("update-credentials", "updating-sync-credentials"));
        sql(tx.commit())?;
        committed = true;
        verify()?;
        check(eligible(db)? && number(db, "data_version")? == version)?;
        // 压页和最终检查点都需要等已开始的只读查询释放 WAL。
        sql(db.busy_timeout(std::time::Duration::from_secs(2)))?;
        if number(db, "freelist_count")? > 0 {
            check(replica_metadata_pack::pack(db, true)?)?
        }
        // VACUUM 必须在事务外执行。重新取得写锁，让最终核验和完成记录看到同一份数据。
        let finish = sql(rusqlite::Transaction::new_unchecked(
            db,
            TransactionBehavior::Immediate,
        ))?;
        progress(stage("restore-access", "restoring-readwrite"));
        verify()?;
        check(
            number(&finish, "data_version")? == version
                && eligible(&finish)?
                && integrity(&finish)? == tables
                && evidence(&finish, control)? == expected,
        )?;
        sql(finish.execute("INSERT INTO schema_meta(key,value,updated_at) VALUES(?1,'1',?2) ON CONFLICT(key) DO UPDATE SET updated_at=excluded.updated_at",rusqlite::params![STAMP,super::common::now_millis()]))?;
        sql(finish.commit())?;
        check(
            sql(db.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| {
                r.get::<_, i64>(0)
            }))? == 0,
        )?;
        Ok(tables)
    })();
    if let Some((owner, created_file)) = created.filter(|_| outcome.is_ok() || !committed) {
        check(db.is_autocommit())?;
        recovery::remove_duplicate(&dir, || {
            check(
                recovery::stamp(&dir.join("owner"))? == owner
                    && recovery::stamp(&copy)? == created_file,
            )
        })?;
    }
    if !committed && control.load(Ordering::Acquire) == STOPPED {
        check(db.is_autocommit())?;
        verify()?;
        integrity(db)?;
        return Ok(
            json!({"kind":"exception","reason":"user-stopped","beforeBytes":before,"receipt":{"databaseSafetyConfirmed":true,"optimizationSucceededConfirmed":false,"syncRecoveryConfirmed":false}}),
        );
    }
    let tables = outcome?;
    let after = size(file)?;
    Ok(
        json!({"kind":"completed","beforeBytes":before,"afterBytes":after,"reclaimedBytes":before.saturating_sub(after),"durationSec":start.elapsed().as_secs_f64().ceil() as u64,"verifiedTables":tables,"receipt":{"databaseSafetyConfirmed":true,"optimizationSucceededConfirmed":true,"syncRecoveryConfirmed":false}}),
    )
}

#[derive(Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    database: String,
    token: String,
    run_id: String,
}
static RUN: Mutex<Option<(Request, Arc<AtomicU8>)>> = Mutex::new(None);
struct Run;
impl Drop for Run {
    fn drop(&mut self) {
        if let Ok(mut run) = RUN.lock() {
            *run = None;
        }
    }
}

#[tauri::command]
pub fn space_stop(window: tauri::WebviewWindow, request: Request) -> Result<bool> {
    crate::plugin_transport::window_allowed(&window)?;
    let run = RUN.lock().map_err(|_| FAILED)?;
    Ok(run.as_ref().is_some_and(|(id, control)| {
        id == &request
            && control
                .compare_exchange(0, STOPPED, Ordering::AcqRel, Ordering::Acquire)
                .is_ok()
    }))
}
#[tauri::command]
pub async fn space_recover(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    request: Request,
) -> Result<&'static str> {
    crate::plugin_transport::window_allowed(&window)?;
    let control = Arc::new(AtomicU8::new(0));
    {
        let mut run = RUN.lock().map_err(|_| FAILED)?;
        if run.is_some() || request.run_id.is_empty() {
            return Ok("deferred");
        }
        *run = Some((request.clone(), control.clone()));
    }
    let guard = Run;
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = guard;
        let root = crate::setting::resolve_maintenance_root(&app)?;
        let path = crate::setting::resolve_database_path_at(&root, &request.database)?;
        let current = || {
            !replica_snapshot::pages::receiving(&request.database)
                && !replica_snapshot::pages::planning(&request.database, &request.token)
                && crate::setting::load_or_init_setting(&app)
                    .is_ok_and(|s| crate::setting::get_active_database_name(&s) == request.database)
                && crate::setting::resolve_database_path_at(&root, &request.database).as_ref()
                    == Ok(&path)
        };
        recovery::recover_if_current(&path, &request.token, &control, current)
    })
    .await
    .map_err(|_| FAILED)?
}

#[tauri::command]
pub async fn space_inspect(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    database: String,
    precheck: bool,
) -> Result<Value> {
    crate::plugin_transport::window_allowed(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let settings = crate::setting::load_or_init_setting(&app)?;
        check(crate::setting::get_active_database_name(&settings) == database)?;
        let root = crate::setting::resolve_maintenance_root(&app)?;
        let path = crate::setting::resolve_database_path_at(&root, &database)?;
        let db = sql(Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NOFOLLOW))?;
        let file = db.path().ok_or(FAILED)?;
        let token:Option<String> = sql(db.query_row("SELECT value FROM schema_meta WHERE key='local_generation'", [], |r| r.get(0)).optional())?;
        let last:Option<i64> = sql(db.query_row("SELECT updated_at FROM schema_meta WHERE key=?1",[STAMP],|r|r.get(0)).optional())?;
        let (required,available) = if precheck {space(&db)?}else{(0,0)};
        let reclaimable = if precheck {number(&db,"page_size")?*number(&db,"freelist_count")?}else{0};
        // 空闲接收租约可由暂停同步释放，真正写入前仍须确认接收租约已全部退出。
        let busy = precheck && (token.as_deref().is_none_or(|generation|
            replica_snapshot::pages::planning(&database, generation))
            || !eligible(&db)? || RUN.lock().map_err(|_|FAILED)?.is_some());
        Ok(json!({
           "token":token.unwrap_or_default(),"currentBytes":size(file)?,"lastOptimizedAt":last,
           "reclaimableBytes":reclaimable,"requiredTempBytes":required,"availableDiskBytes":available,
           "busy":busy,"interrupted":Path::new(&format!("{file}.tau-space")).exists()
        }))
    }).await.map_err(|_|FAILED)?
}
#[tauri::command]
pub async fn space_run(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    request: Request,
    on_progress: tauri::ipc::Channel<Value>,
) -> Result<Value> {
    crate::plugin_transport::window_allowed(&window)?;
    let control = Arc::new(AtomicU8::new(0));
    {
        let mut run = RUN.lock().map_err(|_| FAILED)?;
        check(run.is_none() && !request.run_id.is_empty())?;
        *run = Some((request.clone(), control.clone()));
    }
    let guard = Run;
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = guard;
        let _switch = crate::ai::lifecycle::begin_switch()?;
        let root = crate::setting::resolve_maintenance_root(&app)?;
        let lock = super::replica_library_lock::acquire(&root, &request.database)?;
        let path = crate::setting::resolve_database_path_at(&root, &request.database)?;
        let active = schema::open_active_database(&app)?;
        check(
            active.database_name() == request.database
                && schema::database_generation(&active)? == request.token
                && !replica_snapshot::pages::receiving(&request.database),
        )?;
        let db = sql(Connection::open_with_flags(
            &path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
        ))?;
        sql(db.busy_timeout(std::time::Duration::ZERO))?;
        let verify = || {
            lock.verify()?;
            check(
                sql(db.query_row(
                    "SELECT value FROM schema_meta WHERE key='local_generation'",
                    [],
                    |r| r.get::<_, String>(0),
                ))? == request.token
                    && crate::setting::get_active_database_name(
                        &crate::setting::load_or_init_setting(&app)?,
                    ) == request.database,
            )
        };
        let readonly = schema::hold_read_only(active)?;
        let result = optimize(
            &db,
            &control,
            |event| {
                if on_progress.send(event).is_err() {
                    let _ =
                        control.compare_exchange(0, STOPPED, Ordering::AcqRel, Ordering::Acquire);
                }
            },
            verify,
        );
        readonly.release()?;
        result
    })
    .await
    .map_err(|_| FAILED)?
}

#[cfg(test)]
mod tests {
    use super::*;
    // 压页结束时，插件和同步恢复可从另一条连接尝试写入。
    #[test]
    fn final_validation_excludes_writers_and_preserves_distinct_recovery() {
        let root = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("tau-space-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let file = root.join("main.db");
        let db = Connection::open(&file).unwrap();
        super::super::migrator::initialize_replica_schema(&db, "initial").unwrap();
        db.execute_batch("PRAGMA journal_mode=WAL; CREATE TABLE notes(id INTEGER PRIMARY KEY, body BLOB);
            INSERT INTO notes VALUES(17,'before'),(42,zeroblob(131072)); DELETE FROM notes WHERE id=42;").unwrap();
        let dir = root.join("main.db.tau-space");
        fs::create_dir(&dir).unwrap();
        fs::write(dir.join("owner"), b"tau-space-v1").unwrap();
        snapshot(file.to_str().unwrap(), &dir.join("snapshot.db")).unwrap();
        db.execute_batch("UPDATE notes SET body='after' WHERE id=17")
            .unwrap();
        let writer = Connection::open(&file).unwrap();
        writer.busy_timeout(std::time::Duration::ZERO).unwrap();
        let contested = std::cell::Cell::new(false);
        let result = optimize(
            &db,
            &AtomicU8::new(0),
            |event| {
                if event["stage"] == "restore-access" {
                    let attempt = writer.execute("UPDATE notes SET body='racing' WHERE id=17", []);
                    contested.set(matches!(attempt, Err(rusqlite::Error::SqliteFailure(e, _))
                    if e.code == rusqlite::ErrorCode::DatabaseBusy));
                }
            },
            || Ok(()),
        );
        let outcome = result.unwrap();
        assert!(contested.get());
        assert_eq!(outcome["kind"], "completed");
        assert!(!dir.exists());
        let previous = fs::read_dir(&root)
            .unwrap()
            .filter_map(|item| item.ok())
            .find(|f| {
                f.file_name()
                    .to_string_lossy()
                    .starts_with("main.db.tau-space.recovery-")
            })
            .unwrap()
            .path()
            .join("snapshot.db");
        let old = Connection::open_with_flags(previous, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        let retained = number(&old, "page_count").unwrap() * number(&old, "page_size").unwrap();
        let active = number(&db, "page_count").unwrap() * number(&db, "page_size").unwrap();
        assert!(outcome["afterBytes"].as_u64().unwrap() >= active + retained);
        assert!(outcome["reclaimedBytes"].as_u64().unwrap() > 0);
        let body = |db: &Connection| {
            db.query_row("SELECT body FROM notes WHERE id=17", [], |r| {
                r.get::<_, String>(0)
            })
            .unwrap()
        };
        assert_eq!(body(&old), "before");
        assert_eq!(body(&db), "after");
        assert_eq!(number(&old, "freelist_count").unwrap(), 0);
        writer
            .execute("UPDATE notes SET body='later' WHERE id=17", [])
            .unwrap();
        assert_eq!(body(&db), "later");
        drop((old, writer, db));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    #[ignore = "requires TAU_SPACE_PROBE_DIR isolated library"]
    fn isolated_manual_optimization() {
        let root = PathBuf::from(std::env::var("TAU_SPACE_PROBE_DIR").unwrap())
            .canonicalize()
            .unwrap();
        assert!(
            root.parent()
                == Some(Path::new(if cfg!(target_os = "android") {
                    "/data/local/tmp"
                } else {
                    "/private/tmp"
                }))
                && root
                    .file_name()
                    .unwrap()
                    .to_str()
                    .unwrap()
                    .starts_with("tau-manual-review.")
        );
        let interrupted = root.join("interrupted.db");
        let path = if interrupted.try_exists().unwrap() {
            assert!(fs::symlink_metadata(&interrupted).unwrap().is_file());
            assert!(root.join("interrupted.db.tau-space/owner").is_file());
            interrupted
        } else {
            root.join(format!("rust-{}.db", uuid::Uuid::new_v4()))
        };
        let source = root.join("db/main.db");
        assert_eq!(
            fs::metadata(root.join("db/main.db-wal"))
                .map(|f| f.len())
                .unwrap_or(0),
            0
        );
        if !path.exists() {
            fs::copy(&source, &path).unwrap();
        }
        let db = Connection::open(&path).unwrap();
        let facts = |db: &Connection| {
            db.query_row("SELECT (SELECT count(*) FROM replica_events),(SELECT COUNT(*) FROM replica_inbox),(SELECT COUNT(*) FROM content_history_versions),(SELECT COUNT(*) FROM replica_capture_batches),(SELECT COUNT(*) FROM replica_capture_state WHERE schema_cookie=(SELECT schema_version FROM pragma_schema_version))",[],|r|Ok((r.get::<_,u64>(0)?,r.get::<_,u64>(1)?,r.get::<_,u64>(2)?,r.get::<_,u64>(3)?,r.get::<_,u64>(4)?))).unwrap()
        };
        let seed = Connection::open_with_flags(&source, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        let original = facts(&seed);
        let control = AtomicU8::new(0);
        let before = evidence(&seed, &control).unwrap();
        assert_eq!(facts(&db), original);
        assert_eq!(evidence(&db, &control).unwrap(), before);
        if std::env::var_os("TAU_SPACE_STOP").is_some() {
            let aborted = optimize(
                &db,
                &control,
                |v| {
                    if v["stage"] == "verify-integrity" {
                        control.store(STOPPED, Ordering::Release)
                    }
                },
                || Ok(()),
            )
            .unwrap();
            assert_eq!(aborted["reason"], "user-stopped");
            assert_eq!(facts(&db), original);
            assert_eq!(evidence(&db, &AtomicU8::new(0)).unwrap(), before);
            assert!(!Path::new(&format!("{}.tau-space", path.display())).exists());
            eprintln!("cancel + recheck passed");
            return;
        }
        let result = optimize(
            &db,
            &AtomicU8::new(0),
            |v| eprintln!("{}", v["stage"]),
            || Ok(()),
        )
        .unwrap();
        eprintln!("manual-result {result}");
        assert_eq!(result["kind"], "completed");
        drop(db);
        let reopened =
            Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        assert_eq!(facts(&reopened), original);
        assert_eq!(evidence(&reopened, &control).unwrap(), before);
        integrity(&reopened).unwrap();
    }
}
