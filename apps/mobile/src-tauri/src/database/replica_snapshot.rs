use super::{capture_exchange::CaptureScope, replica_commit};
use base64::{engine::general_purpose::STANDARD, Engine};
use ring::digest::{self, SHA256};
use rusqlite::{ffi, Connection, OpenFlags};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use tauri::{AppHandle, Manager, WebviewWindow};

#[path = "replica_pages.rs"]
pub(crate) mod pages;
#[path = "replica_receipt.rs"]
pub(crate) mod receipt;

const PART_BYTES: usize = 512 * 1024;
const RELEASE_BYTES: u64 = 8 * 1024 * 1024;
pub(super) const FULL: &str = "REPLICA_STORAGE_FULL: 后台升级空间不足，已保存的本机编辑保留";
const FAILURE: &str = "REPLICA_SNAPSHOT_FAILED: 规划快照不可用，原资料与队列保留";

pub(super) fn copy_snapshot_pages(db: &Connection, destination: &Connection) -> Result<(), String> {
    copy_pages(db, destination, &AtomicBool::new(false))
}

fn copy_pages(
    db: &Connection,
    destination: &Connection,
    cancelled: &AtomicBool,
) -> Result<(), String> {
    backup_database(db, destination, cancelled)?;
    // Backup会更新目标的schema cookie；隔离规划必须继续使用来源捕获见证。
    let cookie: i64 = db
        .pragma_query_value(None, "schema_version", |row| row.get(0))
        .map_err(|_| FAILURE)?;
    destination
        .pragma_update(None, "schema_version", cookie)
        .map_err(|_| FAILURE)?;
    Ok(())
}

pub(super) fn backup_database(
    db: &Connection,
    destination: &Connection,
    cancelled: &AtomicBool,
) -> Result<(), String> {
    if db.is_autocommit() {
        return Err(FAILURE.into());
    }
    // 来源读事务固定同一版本，失败时由 SQLite 回滚整个目标写事务。
    #[cfg(unix)]
    let destination_file = destination
        .path()
        .filter(|file| !file.is_empty())
        .map(PathBuf::from);
    let backup = unsafe {
        ffi::sqlite3_backup_init(
            destination.handle(),
            c"main".as_ptr(),
            db.handle(),
            c"main".as_ptr(),
        )
    };
    if backup.is_null() {
        return Err(FAILURE.into());
    }
    let mut steps = 0;
    let status = loop {
        if cancelled.load(Ordering::Relaxed) {
            break ffi::SQLITE_INTERRUPT;
        }
        // 复制期间其他文件也可能增长。让出保留空间前仍须正常结束 backup 句柄。
        steps += 1;
        #[cfg(unix)]
        if steps % 64 == 0
            && destination_file.as_ref().is_some_and(|file| {
                rustix::fs::statvfs(file).is_ok_and(|disk| {
                    disk.f_bavail.saturating_mul(disk.f_frsize)
                        < super::replica_upgrade::pending::RESERVE
                })
            })
        {
            break ffi::SQLITE_FULL;
        }
        let status = unsafe { ffi::sqlite3_backup_step(backup, 128) };
        if status != ffi::SQLITE_OK {
            break status;
        }
    };
    let finish = unsafe { ffi::sqlite3_backup_finish(backup) };
    if cancelled.load(Ordering::Relaxed) {
        return Err("REPLICA_SNAPSHOT_CANCELLED: 规划已关闭".into());
    }
    if status == ffi::SQLITE_FULL || finish == ffi::SQLITE_FULL {
        return Err("REPLICA_STORAGE_FULL: 规划空间不足，原件和编辑保留".into());
    }
    if status != ffi::SQLITE_DONE || finish != ffi::SQLITE_OK {
        return Err(FAILURE.into());
    }
    Ok(())
}
// 只回收一次性升级副本。文件系统不支持稀疏区间时保留原占用，空间检查仍生效。
fn release_extent(file: &File, offset: u64) {
    #[cfg(any(target_os = "android", target_os = "linux"))]
    {
        use rustix::fs::{fallocate, FallocateFlags};
        let _ = fallocate(
            file,
            FallocateFlags::PUNCH_HOLE | FallocateFlags::KEEP_SIZE,
            offset,
            RELEASE_BYTES,
        );
    }
    #[cfg(target_vendor = "apple")]
    {
        use std::os::fd::AsRawFd;
        let range = libc::fpunchhole_t {
            fp_flags: 0,
            reserved: 0,
            fp_offset: offset as i64,
            fp_length: RELEASE_BYTES as i64,
        };
        // SAFETY: 文件句柄在调用期间有效，区间参数使用系统声明的布局。
        unsafe {
            libc::fcntl(file.as_raw_fd(), libc::F_PUNCHHOLE, &range);
        }
    }
    #[cfg(not(any(target_vendor = "apple", target_os = "android", target_os = "linux")))]
    let _ = (file, offset);
}

struct SnapshotFile {
    path: PathBuf,
    file: Option<File>,
    stamp: String,
    bytes: u64,
    sha256: String,
    streamed: u64,
    replay: Option<super::replica_upgrade::disk::Session>,
}
impl Drop for SnapshotFile {
    fn drop(&mut self) {
        drop(self.replay.take());
        drop(self.file.take());
        discard_private_snapshot(&self.path);
    }
}

// 只读打开 WAL 模式的留底也可能生成共享内存和日志文件。
pub(super) fn discard_private_snapshot(path: &Path) {
    let _ = fs::remove_file(path);
    for suffix in ["-wal", "-shm", "-journal"] {
        let mut sidecar = path.as_os_str().to_os_string();
        sidecar.push(suffix);
        let _ = fs::remove_file(PathBuf::from(sidecar));
    }
}

impl SnapshotFile {
    fn freeze(db: &Connection, directory: &Path, cancelled: &AtomicBool) -> Result<Self, String> {
        if db.is_autocommit() {
            return Err("REPLICA_SNAPSHOT_INVALID: 快照要求一致性读取事务".into());
        }
        db.query_row("SELECT count(*) FROM sqlite_schema", [], |row| {
            row.get::<_, i64>(0)
        })
        .map_err(|_| FAILURE)?;
        let stamp = replica_commit::token(db)?;
        fs::create_dir_all(directory).map_err(|_| FAILURE)?;
        let path = directory.join(format!("frozen-{}.db", uuid::Uuid::new_v4()));
        drop(
            OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)
                .map_err(|_| FAILURE)?,
        );
        let mut snapshot = Self {
            path,
            file: None,
            stamp,
            bytes: 0,
            sha256: String::new(),
            streamed: 0,
            replay: None,
        };
        {
            let destination =
                Connection::open_with_flags(&snapshot.path, OpenFlags::SQLITE_OPEN_READ_WRITE)
                    .map_err(|_| FAILURE)?;
            destination
                .execute_batch("PRAGMA journal_mode=OFF;PRAGMA synchronous=OFF")
                .map_err(|_| FAILURE)?;
            copy_pages(db, &destination, cancelled)?;
        }
        if replica_commit::token(db)? != snapshot.stamp {
            return Err(FAILURE.into());
        }
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .open(&snapshot.path)
            .map_err(|_| FAILURE)?;
        snapshot.bytes = file.metadata().map_err(|_| FAILURE)?.len();
        if snapshot.bytes < 512
            || snapshot.bytes % 512 != 0
            || snapshot.bytes > 9_007_199_254_740_991
        {
            return Err(FAILURE.into());
        }
        snapshot.file = Some(file);
        Ok(snapshot)
    }
    fn seal(&mut self, cancelled: &AtomicBool) -> Result<(), String> {
        let file = self.file.as_mut().ok_or(FAILURE)?;
        file.seek(SeekFrom::Start(0)).map_err(|_| FAILURE)?;
        let mut hash = digest::Context::new(&SHA256);
        let mut buffer = vec![0; PART_BYTES];
        loop {
            if cancelled.load(Ordering::Relaxed) {
                return Err("REPLICA_SNAPSHOT_CANCELLED: 规划已关闭".into());
            }
            let length = file.read(&mut buffer).map_err(|_| FAILURE)?;
            if length == 0 {
                break;
            }
            hash.update(&buffer[..length]);
        }
        self.sha256 = receipt::hex(hash.finish());
        Ok(())
    }
    fn transfer(&mut self, offset: u64, length: usize, consume: bool) -> Result<Vec<u8>, String> {
        if !consume {
            if self.streamed != 0 {
                return Err(FAILURE.into());
            }
            return self.read(offset, length);
        }
        // 页桥可能在送达后丢失回执，当前分片可由普通命令重读，禁止跳读和回读旧段。
        let end = offset.checked_add(length as u64).ok_or(FAILURE)?;
        if self.replay.is_some()
            || end > self.bytes
            || !offset.is_multiple_of(PART_BYTES as u64)
            || (end != self.bytes && length != PART_BYTES)
            || (offset != self.streamed && end != self.streamed)
        {
            return Err(FAILURE.into());
        }
        let bytes = self.read(offset, length)?;
        if offset == self.streamed && offset.is_multiple_of(RELEASE_BYTES) {
            let file = self.file.as_ref().ok_or(FAILURE)?;
            #[cfg(unix)]
            {
                let disk = rustix::fs::fstatvfs(file).map_err(|_| FULL)?;
                if disk.f_bavail.saturating_mul(disk.f_frsize)
                    < super::replica_upgrade::pending::RESERVE + RELEASE_BYTES
                {
                    return Err(FULL.into());
                }
            }
            if offset > 0 {
                release_extent(file, offset - RELEASE_BYTES);
            }
        }
        self.streamed = end;
        Ok(bytes)
    }
    fn read(&mut self, offset: u64, length: usize) -> Result<Vec<u8>, String> {
        if self.sha256.len() != 64 {
            return Err("REPLICA_SNAPSHOT_NOT_READY: 快照摘要尚未完成".into());
        }
        if length == 0 || length > PART_BYTES || offset > self.bytes {
            return Err("REPLICA_SNAPSHOT_INVALID: 快照读取超过范围".into());
        }
        let count = (self.bytes - offset).min(length as u64) as usize;
        let file = self.file.as_mut().ok_or(FAILURE)?;
        file.seek(SeekFrom::Start(offset)).map_err(|_| FAILURE)?;
        let mut bytes = vec![0; count];
        file.read_exact(&mut bytes).map_err(|_| FAILURE)?;
        Ok(bytes)
    }
}

struct OwnedSnapshot {
    archive_window: Option<Weak<()>>,
    scope: CaptureScope,
    purpose: SnapshotPurpose,
    snapshot: Arc<Mutex<SnapshotFile>>,
    cancelled: Arc<AtomicBool>,
    cache: Option<Connection>,
    main_stamp: String,
}
impl Drop for OwnedSnapshot {
    fn drop(&mut self) {
        self.cancelled.store(true, Ordering::Relaxed);
    }
}
#[derive(Default)]
struct Snapshots {
    archive_windows: BTreeMap<String, Arc<()>>,
    freezing: BTreeMap<String, (CaptureScope, SnapshotPurpose, Arc<AtomicBool>)>,
    files: BTreeMap<String, OwnedSnapshot>,
    roots: HashSet<PathBuf>,
}
static SNAPSHOTS: OnceLock<Mutex<Snapshots>> = OnceLock::new();
#[cfg(test)]
pub(crate) static SNAPSHOT_TEST_LOCK: Mutex<()> = Mutex::new(());
#[cfg(test)]
pub(crate) fn active_count() -> Result<usize, String> {
    Ok(snapshots()?.files.len() + pages::active_count())
}
fn snapshots() -> Result<std::sync::MutexGuard<'static, Snapshots>, String> {
    SNAPSHOTS
        .get_or_init(|| Mutex::new(Snapshots::default()))
        .lock()
        .map_err(|_| FAILURE.into())
}
fn owns(left: &CaptureScope, right: &CaptureScope) -> bool {
    left.database == right.database && left.configuration == right.configuration
}
#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SnapshotPurpose {
    Bootstrap,
    Capture,
    UpgradeCapture,
    Receive,
    Upgrade,
    Archive(#[serde(deserialize_with = "archive_task")] uuid::Uuid),
    Retention,
}
fn archive_task<'de, D: serde::Deserializer<'de>>(input: D) -> Result<uuid::Uuid, D::Error> {
    let task = String::deserialize(input)?;
    let id = uuid::Uuid::parse_str(&task).map_err(serde::de::Error::custom)?;
    if id.to_string() != task || id.get_version_num() != 4 {
        return Err(serde::de::Error::custom("REPLICA_SNAPSHOT_INVALID"));
    }
    Ok(id)
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OpenRequest {
    scope: CaptureScope,
    purpose: SnapshotPurpose,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReadRequest {
    scope: CaptureScope,
    id: String,
    offset: u64,
    length: usize,
    #[serde(default)]
    consume: bool,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReleaseRequest {
    scope: CaptureScope,
    id: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CheckRequest {
    pub(crate) scope: CaptureScope,
    id: String,
    stamp: String,
    pub(crate) main_stamp: String,
}

pub(super) fn validate_generation(db: &Connection, scope: &CaptureScope) -> Result<(), String> {
    let generation: String = db
        .query_row(
            "SELECT value FROM schema_meta WHERE key='local_generation'",
            [],
            |row| row.get(0),
        )
        .map_err(|_| FAILURE)?;
    if generation != scope.configuration.generation {
        return Err("DATABASE_REPLACED: 规划资料库已切换".into());
    }
    Ok(())
}
pub(crate) fn read(db: &Connection, input: &ReadRequest) -> Result<Value, String> {
    validate_generation(db, &input.scope)?;
    read_owned(input)
}

fn read_owned(input: &ReadRequest) -> Result<Value, String> {
    let file = {
        let state = snapshots()?;
        let owned = state.files.get(&input.id).ok_or(FAILURE)?;
        if !owns(&owned.scope, &input.scope)
            || (input.consume
                && !matches!(
                    owned.purpose,
                    SnapshotPurpose::Upgrade | SnapshotPurpose::UpgradeCapture
                ))
        {
            return Err("REPLICA_SNAPSHOT_INVALID: 快照来源不符".into());
        }
        Arc::clone(&owned.snapshot)
    };
    let mut snapshot = file.lock().map_err(|_| FAILURE)?;
    let bytes = snapshot.transfer(input.offset, input.length, input.consume)?;
    Ok(json!({"offset":input.offset,"bytes":STANDARD.encode(bytes)}))
}

pub(crate) fn replay_snapshot<T>(
    scope: &CaptureScope,
    id: &str,
    apply: impl FnOnce(
        &Path,
        &str,
        &mut Option<super::replica_upgrade::disk::Session>,
    ) -> Result<T, String>,
) -> Result<T, String> {
    let (file, cancelled) = {
        let state = snapshots()?;
        let item = state.files.get(id).ok_or(FAILURE)?;
        if !owns(&item.scope, scope) || !matches!(item.purpose, SnapshotPurpose::Upgrade) {
            return Err(FAILURE.into());
        }
        (item.snapshot.clone(), item.cancelled.clone())
    };
    let mut snapshot = file.lock().map_err(|_| FAILURE)?;
    if snapshot.streamed != 0
        || (snapshot.file.is_none() && snapshot.replay.is_none())
        || snapshot.sha256.len() != 64
        || cancelled.load(Ordering::Relaxed)
    {
        return Err(FAILURE.into());
    }
    // 磁盘回放独占私有快照。逆放开始后即使校验失败，也不能再按原摘要交给其他读者。
    drop(snapshot.file.take());
    let SnapshotFile {
        path,
        stamp,
        replay,
        ..
    } = &mut *snapshot;
    let result = apply(path, stamp, replay);
    if result.is_err() {
        drop(replay.take());
    }
    if cancelled.load(Ordering::Relaxed) {
        return Err(FAILURE.into());
    }
    result
}

pub(crate) fn validate_active_scope(app: &AppHandle, scope: &CaptureScope) -> Result<(), String> {
    let db = super::schema::open_active_replica_database(app)?;
    if db.database_name() != scope.database {
        return Err("DATABASE_REPLACED: 规划资料库已切换".into());
    }
    validate_generation(&db, scope)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct UpgradeChunk {
    id: String,
    offset: u64,
    length: usize,
    #[serde(default)]
    consume: bool,
}

fn read_upgrade_chunk(
    input: UpgradeChunk,
    validate: impl FnOnce(&CaptureScope) -> Result<(), String>,
) -> Result<Vec<u8>, String> {
    // 作用域只取自原生冻结登记。检查活动库时不能持有快照锁。
    let (scope, file, cancelled) = {
        let state = snapshots()?;
        let owned = state.files.get(&input.id).ok_or(FAILURE)?;
        if !matches!(
            owned.purpose,
            SnapshotPurpose::Upgrade | SnapshotPurpose::UpgradeCapture
        ) {
            return Err(FAILURE.into());
        }
        (
            owned.scope.clone(),
            Arc::clone(&owned.snapshot),
            Arc::clone(&owned.cancelled),
        )
    };
    validate(&scope)?;
    let mut snapshot = file.lock().map_err(|_| FAILURE)?;
    if cancelled.load(Ordering::Relaxed)
        || input
            .offset
            .checked_add(input.length as u64)
            .is_none_or(|end| end > snapshot.bytes)
    {
        return Err(FAILURE.into());
    }
    snapshot.transfer(input.offset, input.length, input.consume)
}

pub(super) fn import_for_planning(
    scope: &CaptureScope,
    id: &str,
    bytes: u64,
    hash: &str,
    target: &mut File,
    target_path: &Path,
) -> Result<(), String> {
    let (snapshot, upgrade) = {
        let state = snapshots()?;
        let owned = state.files.get(id).ok_or(FAILURE)?;
        let original = &owned.scope.configuration;
        let current = &scope.configuration;
        // 捕获登记扩展前可仍持有旧表清单，来源和代次必须一致。
        if owned.scope.database != scope.database
            || original.generation != current.generation
            || original.source_id != current.source_id
            || original.epoch != current.epoch
            || original.actor != current.actor
            || (!matches!(owned.purpose, SnapshotPurpose::Capture) && original != current)
        {
            return Err("REPLICA_SNAPSHOT_INVALID".into());
        }
        (
            Arc::clone(&owned.snapshot),
            matches!(
                owned.purpose,
                SnapshotPurpose::Upgrade | SnapshotPurpose::UpgradeCapture
            ),
        )
    };
    let mut snapshot = snapshot.lock().map_err(|_| FAILURE)?;
    if snapshot.streamed != 0
        || snapshot.replay.is_some()
        || snapshot.sha256 != hash
        || snapshot.bytes != bytes
        || hash.len() != 64
    {
        return Err("REPLICA_SNAPSHOT_INVALID".into());
    }
    // 原生文件适配器拥有独占空文件，同卷可直接接管。接管后仍由适配器核对全文与文件头。
    if upgrade {
        use std::io::Write;
        if snapshot.file.is_some() && fs::rename(&snapshot.path, target_path).is_ok() {
            *target = snapshot.file.take().ok_or(FAILURE)?;
            return Ok(());
        }
        for offset in (0..bytes).step_by(PART_BYTES) {
            let chunk =
                snapshot.transfer(offset, PART_BYTES.min((bytes - offset) as usize), true)?;
            target
                .write_all(&chunk)
                .map_err(super::replica_storage::io)?;
        }
        return Ok(());
    }
    let source = snapshot.file.as_mut().ok_or(FAILURE)?;
    source.rewind().map_err(|_| FAILURE)?;
    if std::io::copy(&mut source.take(bytes), target).map_err(super::replica_storage::io)? != bytes
    {
        return Err("REPLICA_SNAPSHOT_INVALID".into());
    }
    Ok(())
}

pub(crate) fn release_window(owner: &str) {
    if let Ok(mut state) = snapshots() {
        state.archive_windows.remove(owner);
        state.files.retain(|_, file| {
            !file
                .archive_window
                .as_ref()
                .is_some_and(|token| token.upgrade().is_none())
        });
    }
}

pub(crate) fn release(input: &ReleaseRequest) -> Result<(), String> {
    pages::release(input)?;
    let mut state = snapshots()?;
    if let Some(id) = &input.id {
        if state
            .files
            .get(id)
            .is_some_and(|owned| !owns(&owned.scope, &input.scope))
        {
            return Err("REPLICA_SNAPSHOT_INVALID: 快照来源不符".into());
        }
        if let Some((scope, _, cancelled)) = state.freezing.get(id) {
            if !owns(scope, &input.scope) {
                return Err("REPLICA_SNAPSHOT_INVALID: 快照来源不符".into());
            }
            cancelled.store(true, Ordering::Relaxed);
        }
        state.files.remove(id);
    } else {
        // 并行归档只按任务 ID 清理，前台会话退出不得回收它的独立快照。
        let release_scope = |scope: &CaptureScope, purpose: SnapshotPurpose| {
            !matches!(purpose, SnapshotPurpose::Archive(_)) && owns(scope, &input.scope)
        };
        for (scope, purpose, cancelled) in state.freezing.values() {
            if release_scope(scope, *purpose) {
                cancelled.store(true, Ordering::Relaxed);
            }
        }
        state
            .files
            .retain(|_, owned| !release_scope(&owned.scope, owned.purpose));
    }
    Ok(())
}
pub(crate) fn open(
    db: &Connection,
    input: &OpenRequest,
    directory: &Path,
) -> Result<Value, String> {
    open_material(db, input, directory, None)
}
pub(crate) fn open_material(
    db: &Connection,
    input: &OpenRequest,
    directory: &Path,
    cache: Option<Connection>,
) -> Result<Value, String> {
    let tx = db.unchecked_transaction().map_err(|_| FAILURE)?;
    let stamp = replica_commit::token(&tx)?;
    open_pinned(&tx, input, directory, cache, stamp, || {})
}

// 水位包含连接身份。独立连接先固定读取版本，安装仍须用原业务连接的水位。
fn pin_reader<'a>(
    active: &Connection,
    reader: &'a Connection,
    scope: &CaptureScope,
) -> Result<(rusqlite::Transaction<'a>, String), String> {
    let stamp = replica_commit::token(active)?;
    let tx = reader.unchecked_transaction().map_err(|_| FAILURE)?;
    validate_generation(&tx, scope)?;
    if replica_commit::token(active)? != stamp {
        return Err("REPLICA_SNAPSHOT_FAILED: 固定读取版本时资料库已变化".into());
    }
    Ok((tx, stamp))
}

fn open_pinned(
    tx: &rusqlite::Transaction<'_>,
    input: &OpenRequest,
    directory: &Path,
    cache: Option<Connection>,
    main_stamp: String,
    release_cache: impl FnOnce(),
) -> Result<Value, String> {
    if cache.is_some() != matches!(input.purpose, SnapshotPurpose::Retention) {
        return Err("REPLICA_SNAPSHOT_INVALID: 缓存用途不符".into());
    }
    validate_generation(tx, &input.scope)?;
    match input.purpose {
        SnapshotPurpose::Bootstrap => {
            if !super::replica_bootstrap::uninitialized(tx, &input.scope.configuration)? {
                return Ok(json!({"status":"ready"}));
            }
        }
        // 旧队列仍按原布局读取，不能提前执行结构迁移。
        SnapshotPurpose::Capture | SnapshotPurpose::UpgradeCapture => {
            super::capture::verify_configuration(tx, &input.scope.configuration)?
        }
        SnapshotPurpose::Receive => {
            super::replica_exchange::validate_transport(tx, &input.scope, true)?
        }
        SnapshotPurpose::Upgrade => super::replica_upgrade::ready_for_window(tx, &input.scope)?,
        SnapshotPurpose::Archive(_) => super::replica_exchange::validate_state(tx, &input.scope)?,
        SnapshotPurpose::Retention => {
            super::replica_exchange::validate_state(tx, &input.scope)?;
            if cache.is_none() {
                return Err("REPLICA_SNAPSHOT_INVALID: 缓存来源缺失".into());
            }
        }
    }
    let mut state = snapshots()?;
    if state.files.len() + state.freezing.len() >= 2 {
        return Err("REPLICA_SNAPSHOT_CAPACITY: 原规划快照尚未释放".into());
    }
    if !state.roots.contains(directory) {
        fs::create_dir_all(directory).map_err(|_| FAILURE)?;
        // 此专用缓存只存可重建快照；进程退出后不保留孤立的大文件。
        for entry in fs::read_dir(directory).map_err(|_| FAILURE)? {
            let entry = entry.map_err(|_| FAILURE)?;
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if entry.file_type().map_err(|_| FAILURE)?.is_file()
                && name
                    .strip_prefix("frozen-")
                    .and_then(|name| {
                        [".db", ".db-wal", ".db-shm", ".db-journal"]
                            .iter()
                            .find_map(|suffix| name.strip_suffix(suffix))
                    })
                    .is_some_and(|name| uuid::Uuid::parse_str(name).is_ok())
            {
                fs::remove_file(entry.path()).map_err(|_| FAILURE)?;
            }
        }
        state.roots.insert(directory.to_owned());
    }
    let id = match input.purpose {
        SnapshotPurpose::Archive(task) => task,
        _ => uuid::Uuid::new_v4(),
    }
    .to_string();
    if state.freezing.contains_key(&id) || state.files.contains_key(&id) {
        return Err("REPLICA_SNAPSHOT_INVALID: 快照已打开".into());
    }
    let cancelled = Arc::new(AtomicBool::new(false));
    state.freezing.insert(
        id.clone(),
        (input.scope.clone(), input.purpose, Arc::clone(&cancelled)),
    );
    drop(state);
    // 占用容量但不持有登记锁，关闭同一作用域可中止正在复制的文件。
    let frozen = (|| {
        if let Some(cache) = &cache {
            let cache_tx = cache.unchecked_transaction().map_err(|_| FAILURE)?;
            cache_tx
                .query_row("SELECT EXISTS(SELECT 1 FROM sqlite_schema)", [], |_| Ok(()))
                .map_err(|_| FAILURE)?;
            release_cache();
            SnapshotFile::freeze(&cache_tx, directory, &cancelled)
        } else {
            let boundary = if matches!(input.purpose, SnapshotPurpose::UpgradeCapture) {
                super::replica_upgrade::pending::read(tx)?
            } else {
                None
            };
            let mut snapshot = if let Some(boundary) = boundary {
                boundary.check_writer(&input.scope.configuration)?;
                if !boundary.has_originals(tx)? {
                    return Err(FAILURE.into());
                }
                let original = boundary.original_file(tx)?;
                let archive =
                    Connection::open_with_flags(original, OpenFlags::SQLITE_OPEN_READ_ONLY)
                        .map_err(|_| FAILURE)?;
                let old = archive.unchecked_transaction().map_err(|_| FAILURE)?;
                // 归档副本还需从主库刷新已确认的复制元数据，按原件实际页数额外预留一份。
                if !super::replica_upgrade::pending::has_space(&old, 3)? {
                    return Err(FULL.into());
                }
                let mut image = SnapshotFile::freeze(&old, directory, &cancelled)?;
                boundary.refresh_queue(tx, &image.path)?;
                image.bytes = fs::metadata(&image.path).map_err(|_| FAILURE)?.len();
                image
            } else {
                // 先回收中断残留。导入完成即释放冻结文件，回放日志与导入副本不同时占用第三份。
                if matches!(
                    input.purpose,
                    SnapshotPurpose::Upgrade
                        | SnapshotPurpose::UpgradeCapture
                        | SnapshotPurpose::Archive(_)
                ) && !super::replica_upgrade::pending::has_space(tx, 2)?
                {
                    return Err(FULL.into());
                }
                SnapshotFile::freeze(tx, directory, &cancelled)?
            };
            snapshot.stamp = main_stamp.clone();
            Ok(snapshot)
        }
    })();
    let mut state = snapshots()?;
    state.freezing.remove(&id);
    let snapshot = frozen?;
    if cancelled.load(Ordering::Relaxed) {
        return Err("REPLICA_SNAPSHOT_CANCELLED: 规划已关闭".into());
    }
    let result = json!({"status":"snapshot","id":id,"stamp":snapshot.stamp,"mainStamp":main_stamp,"bytes":snapshot.bytes,"sha256":snapshot.sha256});
    state.files.insert(
        id,
        OwnedSnapshot {
            archive_window: None,
            scope: input.scope.clone(),
            purpose: input.purpose,
            snapshot: Arc::new(Mutex::new(snapshot)),
            cancelled,
            cache,
            main_stamp,
        },
    );
    Ok(result)
}
pub(crate) fn check_retention(db: &Connection, input: &CheckRequest) -> Result<Value, String> {
    validate_generation(db, &input.scope)?;
    super::replica_exchange::validate_state(db, &input.scope)?;
    let state = snapshots()?;
    let owned = state.files.get(&input.id).ok_or(FAILURE)?;
    if !owns(&owned.scope, &input.scope) || !matches!(owned.purpose, SnapshotPurpose::Retention) {
        return Err("REPLICA_SNAPSHOT_INVALID: 缓存见证来源不符".into());
    }
    let snapshot = owned.snapshot.lock().map_err(|_| FAILURE)?;
    let cache = owned.cache.as_ref().ok_or(FAILURE)?;
    Ok(
        json!({"valid":snapshot.sha256.len()==64 && snapshot.stamp==input.stamp && owned.main_stamp==input.main_stamp && replica_commit::token(cache)?==input.stamp && replica_commit::token(db)?==input.main_stamp}),
    )
}
pub(crate) fn seal(mut result: Value) -> Result<Value, String> {
    if result["status"] == "ready" {
        return Ok(result);
    }
    let id = result["id"].as_str().ok_or(FAILURE)?.to_owned();
    let (file, purpose, cancelled) = {
        let state = snapshots()?;
        let owned = state.files.get(&id).ok_or(FAILURE)?;
        (
            Arc::clone(&owned.snapshot),
            owned.purpose,
            Arc::clone(&owned.cancelled),
        )
    };
    let mut snapshot = file.lock().map_err(|_| FAILURE)?;
    let sealed = (|| {
        if matches!(purpose, SnapshotPurpose::Upgrade) {
            let candidate =
                Connection::open_with_flags(&snapshot.path, OpenFlags::SQLITE_OPEN_READ_WRITE)
                    .map_err(|_| FAILURE)?;
            candidate
                .execute_batch(
                    "PRAGMA journal_mode=OFF;PRAGMA synchronous=OFF;PRAGMA cache_size=-8192",
                )
                .map_err(|_| FAILURE)?;
            if super::replica_upgrade::pending::read(&candidate)?.is_none() {
                super::replica_upgrade::prepare_file(&candidate)?;
            }
            let busy: i64 = candidate
                .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row.get(0))
                .map_err(|_| FAILURE)?;
            if busy != 0 {
                return Err(FAILURE.to_string());
            }
            candidate
                .pragma_update(None, "journal_mode", "OFF")
                .map_err(|_| FAILURE)?;
            drop(candidate);
            snapshot.bytes = snapshot
                .file
                .as_ref()
                .ok_or(FAILURE)?
                .metadata()
                .map_err(|_| FAILURE)?
                .len();
        }
        snapshot.seal(&cancelled)
    })();
    if let Err(error) = sealed {
        drop(snapshot);
        snapshots()?.files.remove(&id);
        return Err(error);
    }
    result["sha256"] = json!(snapshot.sha256);
    result["bytes"] = json!(snapshot.bytes);
    drop(snapshot);
    if !snapshots()?.files.contains_key(&id) {
        return Err("REPLICA_SNAPSHOT_CANCELLED: 规划已关闭".into());
    }
    Ok(result)
}

pub(crate) fn source_witness(
    db: &Connection,
    scope: &CaptureScope,
    directory: &Path,
) -> Result<(String, String), String> {
    let witness = (|| {
        let opened = open(
            db,
            &OpenRequest {
                scope: scope.clone(),
                purpose: SnapshotPurpose::Capture,
            },
            directory,
        )?;
        let id = opened["id"].as_str().ok_or(FAILURE)?.to_owned();
        let result = seal(opened).and_then(|value| {
            Ok((
                value["stamp"].as_str().ok_or(FAILURE)?.to_owned(),
                value["sha256"].as_str().ok_or(FAILURE)?.to_owned(),
            ))
        });
        let released = release(&ReleaseRequest {
            scope: scope.clone(),
            id: Some(id),
        });
        let witness = result?;
        released?;
        Ok(witness)
    })();
    // 与快照创建共用锁，只回收空见证目录，不能触碰待恢复的升级材料。
    if let Ok(mut state) = snapshots() {
        if fs::remove_dir(directory).is_ok() {
            state.roots.remove(directory);
        }
    }
    witness
}

#[tauri::command]
pub async fn replica_snapshot_open(
    app: AppHandle,
    window: WebviewWindow,
    payload: OpenRequest,
) -> Result<Value, String> {
    crate::plugin_transport::window_allowed(&window)?;
    // 窗口同名重建也不能接管已销毁窗口的归档任务。
    let archive_window = if matches!(payload.purpose, SnapshotPurpose::Archive(_)) {
        Some(Arc::downgrade(
            snapshots()?
                .archive_windows
                .entry(window.label().to_owned())
                .or_default(),
        ))
    } else {
        None
    };
    tauri::async_runtime::spawn_blocking(move || {
        let directory = app
            .path()
            .app_cache_dir()
            .map_err(|_| FAILURE)?
            .join("replica-planning");
        // 缓存写入沿缓存→主库取锁，检查沿同一顺序，冻结后不保留读事务。
        let cache_lock = if matches!(payload.purpose, SnapshotPurpose::Retention) {
            Some(
                crate::collaboration::CACHE_WRITE_LOCK
                    .lock()
                    .map_err(|_| FAILURE)?,
            )
        } else {
            None
        };
        let cache = if matches!(payload.purpose, SnapshotPurpose::Retention) {
            Some(crate::collaboration::session_store(&app)?)
        } else {
            None
        };
        let db = super::schema::open_active_replica_database(&app)?;
        if db.database_name() != payload.scope.database {
            return Err("DATABASE_REPLACED: 规划资料库已切换".into());
        }
        let result = if matches!(
            payload.purpose,
            SnapshotPurpose::Capture | SnapshotPurpose::Receive
        ) {
            let mut opened = pages::open(db, &payload, window.label())?;
            opened["receipt"] = json!(true);
            return Ok(opened);
        } else {
            let reader = pages::open_reader(&db)?;
            let (tx, stamp) = pin_reader(&db, &reader, &payload.scope)?;
            drop(db);
            open_pinned(&tx, &payload, &directory, cache, stamp, || drop(cache_lock))?
        };
        if let Some(token) = archive_window {
            let id = result["id"].as_str().ok_or(FAILURE)?;
            let mut state = snapshots()?;
            if token.upgrade().is_none() {
                state.files.remove(id);
                return Err("REPLICA_SNAPSHOT_CANCELLED: 归档窗口已关闭".into());
            }
            state.files.get_mut(id).ok_or(FAILURE)?.archive_window = Some(token);
        }
        seal(result)
    })
    .await
    .map_err(|_| FAILURE.to_string())?
}
#[tauri::command]
pub async fn replica_snapshot_check(
    app: AppHandle,
    window: WebviewWindow,
    payload: CheckRequest,
) -> Result<Value, String> {
    crate::plugin_transport::window_allowed(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let _cache_lock = crate::collaboration::CACHE_WRITE_LOCK
            .lock()
            .map_err(|_| FAILURE)?;
        let db = super::schema::open_active_replica_database(&app)?;
        if db.database_name() != payload.scope.database {
            return Err("DATABASE_REPLACED: 规划资料库已切换".into());
        }
        check_retention(&db, &payload)
    })
    .await
    .map_err(|_| FAILURE.to_string())?
}
#[tauri::command]
pub async fn replica_snapshot_read(
    app: AppHandle,
    window: WebviewWindow,
    payload: ReadRequest,
) -> Result<Value, String> {
    crate::plugin_transport::window_allowed(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        validate_active_scope(&app, &payload.scope)?;
        read_owned(&payload)
    })
    .await
    .map_err(|_| FAILURE.to_string())?
}
#[tauri::command]
pub async fn replica_snapshot_release(
    window: WebviewWindow,
    payload: ReleaseRequest,
) -> Result<(), String> {
    crate::plugin_transport::window_allowed(&window)?;
    release(&payload)
}

#[cfg(test)]
#[path = "replica_snapshot_pressure.rs"]
mod pressure;

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};

    fn fingerprints(db: &Connection) -> Vec<(String, u64, String)> {
        use rusqlite::types::ValueRef;
        let quoted = |name: &str| format!("\"{}\"", name.replace('"', "\"\""));
        let tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").unwrap().query_map([],|row|row.get::<_,String>(0)).unwrap().collect::<rusqlite::Result<Vec<_>>>().unwrap();
        tables
            .into_iter()
            .map(|table| {
                let mut columns = db
                    .prepare(&format!("PRAGMA table_info({})", quoted(&table)))
                    .unwrap()
                    .query_map([], |row| {
                        Ok((row.get::<_, String>(1)?, row.get::<_, i64>(5)?))
                    })
                    .unwrap()
                    .collect::<rusqlite::Result<Vec<_>>>()
                    .unwrap();
                let fields = columns
                    .iter()
                    .map(|(name, _)| quoted(name))
                    .collect::<Vec<_>>()
                    .join(",");
                columns.sort_by_key(|(_, position)| *position);
                let keys = columns
                    .iter()
                    .filter(|(_, position)| *position > 0)
                    .map(|(name, _)| quoted(name))
                    .collect::<Vec<_>>();
                let order = if keys.is_empty() {
                    "rowid".to_owned()
                } else {
                    keys.join(",")
                };
                let mut query = db
                    .prepare(&format!(
                        "SELECT {fields} FROM {} ORDER BY {order}",
                        quoted(&table)
                    ))
                    .unwrap();
                let width = query.column_count();
                let mut rows = query.query([]).unwrap();
                let mut hash = Sha256::new();
                let mut count = 0u64;
                while let Some(row) = rows.next().unwrap() {
                    count += 1;
                    for column in 0..width {
                        match row.get_ref(column).unwrap() {
                            ValueRef::Null => hash.update([0]),
                            ValueRef::Integer(value) => {
                                hash.update([1]);
                                hash.update(value.to_le_bytes());
                            }
                            ValueRef::Real(value) => {
                                hash.update([2]);
                                hash.update(value.to_bits().to_le_bytes());
                            }
                            ValueRef::Text(bytes) => {
                                hash.update([3]);
                                hash.update((bytes.len() as u64).to_le_bytes());
                                hash.update(bytes);
                            }
                            ValueRef::Blob(bytes) => {
                                hash.update([4]);
                                hash.update((bytes.len() as u64).to_le_bytes());
                                hash.update(bytes);
                            }
                        }
                    }
                }
                (table, count, format!("{:x}", hash.finalize()))
            })
            .collect()
    }

    #[test]
    #[ignore = "requires TAU_REPLICA_SNAPSHOT_DB isolated real library"]
    fn real_isolated_library_file_snapshot() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .ancestors()
            .nth(3)
            .unwrap()
            .join("output/replica-business")
            .canonicalize()
            .unwrap();
        let input = PathBuf::from(
            std::env::var("TAU_REPLICA_SNAPSHOT_DB").expect("isolated input required"),
        )
        .canonicalize()
        .unwrap();
        assert!(input.starts_with(&root));
        let directory = root
            .join("native-file-snapshot")
            .join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(&directory).unwrap();
        let hash_file = |path: &Path| {
            let mut file = File::open(path).unwrap();
            let mut hash = Sha256::new();
            let mut buffer = vec![0; PART_BYTES];
            loop {
                let size = file.read(&mut buffer).unwrap();
                if size == 0 {
                    break;
                }
                hash.update(&buffer[..size]);
            }
            format!("{:x}", hash.finalize())
        };
        let original = hash_file(&input);
        let source = Connection::open_with_flags(&input, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        let started = std::time::Instant::now();
        let tx = source.unchecked_transaction().unwrap();
        let mut snapshot =
            SnapshotFile::freeze(&tx, &directory.join("cache"), &AtomicBool::new(false)).unwrap();
        let freeze_ms = started.elapsed().as_secs_f64() * 1000.0;
        drop(tx);
        snapshot.seal(&AtomicBool::new(false)).unwrap();
        let copy =
            Connection::open_with_flags(&snapshot.path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        let before = fingerprints(&source);
        assert!(!before.is_empty());
        assert_eq!(fingerprints(&copy), before);
        assert_eq!(
            copy.query_row("PRAGMA integrity_check", [], |row| row.get::<_, String>(0))
                .unwrap(),
            "ok"
        );
        assert!(copy
            .prepare("PRAGMA foreign_key_check")
            .unwrap()
            .query([])
            .unwrap()
            .next()
            .unwrap()
            .is_none());
        let mut offset = 0;
        let mut hash = Sha256::new();
        while offset < snapshot.bytes {
            let bytes = snapshot.read(offset, PART_BYTES).unwrap();
            offset += bytes.len() as u64;
            hash.update(bytes);
        }
        assert_eq!(format!("{:x}", hash.finalize()), snapshot.sha256);
        assert_eq!(hash_file(&input), original);
        let path = snapshot.path.clone();
        let bytes = snapshot.bytes;
        drop(copy);
        drop(snapshot);
        drop(source);
        assert!(!path.exists());
        fs::write(directory.join("summary.json"),serde_json::to_vec_pretty(&json!({"bytes":bytes,"sourceHash":original,"freezeMs":freeze_ms,"totalMs":started.elapsed().as_secs_f64()*1000.0,"tables":before.len(),"rows":before.iter().map(|(_,count,_)|count).sum::<u64>(),"typedSqlAndRealBitsEqual":true,"fullFileHashEqual":true,"sourceUnchanged":true,"closedFileRemoved":true,"scope":"native file snapshot only; mobile worker and full bootstrap integration pending"})).unwrap()).unwrap();
        eprintln!("[replica-native-file-snapshot] {}", directory.display());
    }
    #[test]
    fn frozen_wal_file_preserves_original_types_after_new_source_writes_and_releases_on_drop() {
        let directory = std::env::temp_dir().join(format!("tau-snapshot-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&directory).unwrap();
        let source = Connection::open(directory.join("source.db")).unwrap();
        source.execute_batch("PRAGMA journal_mode=WAL;CREATE TABLE facts(id INTEGER PRIMARY KEY,value TEXT,wide INTEGER,real REAL,bytes BLOB);INSERT INTO facts VALUES(1,CAST(x'610062FF' AS TEXT),9223372036854775807,1.25,x'00FF')").unwrap();
        source.pragma_update(None, "schema_version", 79).unwrap();
        let tx = source.unchecked_transaction().unwrap();
        let mut snapshot = SnapshotFile::freeze(&tx, &directory, &AtomicBool::new(false)).unwrap();
        let path = snapshot.path.clone();
        let old_stamp = snapshot.stamp.clone();
        drop(tx);
        source
            .execute("INSERT INTO facts(id,value) VALUES(2,'later')", [])
            .unwrap();
        snapshot.seal(&AtomicBool::new(false)).unwrap();
        assert_ne!(replica_commit::token(&source).unwrap(), old_stamp);
        let copy = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        assert_eq!(
            copy.pragma_query_value(None, "schema_version", |row| row.get::<_, i64>(0))
                .unwrap(),
            79
        );
        assert_eq!(
            copy.query_row("SELECT count(*) FROM facts", [], |row| row.get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert_eq!(
            copy.query_row(
                "SELECT hex(CAST(value AS BLOB)),wide,real,hex(bytes) FROM facts",
                [],
                |row| Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, f64>(2)?,
                    row.get::<_, String>(3)?
                ))
            )
            .unwrap(),
            ("610062FF".into(), i64::MAX, 1.25, "00FF".into())
        );
        let mut hash = Sha256::new();
        let mut offset = 0;
        while offset < snapshot.bytes {
            let bytes = snapshot.read(offset, 1009).unwrap();
            offset += bytes.len() as u64;
            hash.update(bytes);
        }
        assert_eq!(format!("{:x}", hash.finalize()), snapshot.sha256);
        assert!(snapshot.read(snapshot.bytes + 1, 1).is_err());
        assert!(snapshot.read(0, PART_BYTES + 1).is_err());
        assert!(snapshot.read(snapshot.bytes, 1).unwrap().is_empty());
        drop(copy);
        drop(snapshot);
        assert!(!path.exists());
        assert_eq!(
            source
                .query_row("SELECT count(*) FROM facts", [], |row| row.get::<_, i64>(0))
                .unwrap(),
            2
        );
        drop(source);
        fs::remove_dir_all(directory).unwrap();
    }
    pub(super) fn scope_fixture() -> (Connection, CaptureScope) {
        use super::super::capture::{self, CaptureConfiguration};
        let mut db = Connection::open_in_memory().unwrap();
        db.execute_batch(include_str!(
            "../../../../../packages/db-schema/schema/main.sql"
        ))
        .unwrap();
        db.execute_batch("INSERT INTO library_identity VALUES(1,'source','baseline',NULL,1);INSERT INTO schema_meta VALUES('local_generation','generation',1);CREATE TABLE facts(id INTEGER PRIMARY KEY,value TEXT);INSERT INTO facts VALUES(1,'original')").unwrap();
        let configuration = CaptureConfiguration {
            source_id: "source".into(),
            generation: "generation".into(),
            epoch: "epoch".into(),
            actor: "native".into(),
            profile_hash: "a".repeat(64),
            tables: vec!["facts".into()],
        };
        capture::configure(&mut db, &configuration).unwrap();
        db.execute("INSERT INTO replica_state VALUES('main','source','epoch',?1,'native',0,0,0,x'CAFE',x'BEEF')",[configuration.profile_hash.clone()]).unwrap();
        let scope = CaptureScope {
            database: "library".into(),
            configuration,
        };
        (db, scope)
    }
    #[test]
    fn commit_with_no_page_index_defers_large_scan_until_idle() {
        let _registry = SNAPSHOT_TEST_LOCK.lock().unwrap();
        crate::init_sqlite_extensions();
        let root = std::env::temp_dir().join(format!("tau-deferred-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let path = root.join("db");
        let folder = root.join("receipt");
        let (source, scope) = scope_fixture();
        source
            .execute("INSERT INTO facts VALUES(2,zeroblob(5242880))", [])
            .unwrap();
        source
            .execute("VACUUM INTO ?1", [path.to_str().unwrap()])
            .unwrap();
        let db =
            crate::database::main_connection::MainConnection::new(Connection::open(&path).unwrap());
        db.execute_batch("PRAGMA journal_mode=WAL;UPDATE replica_capture_state SET schema_cookie=(SELECT schema_version FROM pragma_schema_version)").unwrap();
        let lease = pages::open(
            &db,
            &OpenRequest {
                scope: scope.clone(),
                purpose: SnapshotPurpose::Receive,
            },
            "main",
        )
        .unwrap();
        let material =
            json!({"factRevision":"0","replayRequired":false,"admissions":false,"excluded":[]})
                .to_string();
        let token = lease["stamp"].as_str().unwrap();
        let make = || {
            serde_json::from_value::<receipt::CommitReceipt>(json!({
                "id":lease["id"],"context":"today","material":material
            }))
            .unwrap()
        };
        let proof = make();
        let install = receipt::Install::new(&proof, &scope, "main", &folder, false).unwrap();
        let tx = db.unchecked_transaction().unwrap();
        assert!(install.stage(&tx, token).unwrap().is_none());
        tx.rollback().unwrap();
        let result = make()
            .persist(scope.clone(), token, "main", &folder, || Ok(&db))
            .unwrap();
        assert_eq!(result["status"], "deferred");
        let invoke = |save| {
            receipt::run(
                receipt::Request {
                    scope: scope.clone(),
                    id: lease["id"].as_str().unwrap().into(),
                    expected: token.into(),
                    context: "today".into(),
                    partial: false,
                    blocked: false,
                    save,
                },
                "main",
                &folder,
                || Ok(&db),
            )
            .unwrap()
        };
        assert_eq!(invoke(None)["status"], "miss");
        assert_eq!(invoke(Some(material.clone()))["status"], "saved");
        assert_eq!(invoke(None)["material"], material);
        release(&ReleaseRequest { scope, id: None }).unwrap();
        drop(db);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn receipt_binds_wal_scope_and_rejects_concurrent_and_untracked_changes() {
        let _registry = SNAPSHOT_TEST_LOCK.lock().unwrap();
        crate::init_sqlite_extensions();
        let root = std::env::temp_dir().join(format!("tau-receipt-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let path = root.join("db");
        let folder = root.join("receipt");
        let (source, scope) = scope_fixture();
        source
            .execute("VACUUM INTO ?1", [path.to_str().unwrap()])
            .unwrap();
        let db =
            crate::database::main_connection::MainConnection::new(Connection::open(&path).unwrap());
        db.execute_batch("PRAGMA journal_mode=WAL;UPDATE replica_capture_state SET schema_cookie=(SELECT schema_version FROM pragma_schema_version);UPDATE facts SET value='first'").unwrap();
        let open = || {
            pages::open(
                &db,
                &OpenRequest {
                    scope: scope.clone(),
                    purpose: SnapshotPurpose::Receive,
                },
                "main",
            )
            .unwrap()
        };
        let opened = open();
        let request = |lease: &Value, context: &str, save: bool| receipt::Request {
            scope: scope.clone(),
            id: lease["id"].as_str().unwrap().into(),
            expected: lease["stamp"].as_str().unwrap().into(),
            context: context.into(),
            partial: false,
            blocked: false,
            save: save.then(|| "[]".to_owned()),
        };
        let run = |input| receipt::run(input, "main", &folder, || Ok(&db)).unwrap();
        assert!(
            receipt::run(request(&opened, "today", true), "other", &folder, || Ok(
                &db
            ))
            .is_err()
        );
        assert_eq!(run(request(&opened, "today", true))["status"], "saved");
        let file = fs::read_dir(&folder)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .find(|path| path.extension().is_none())
            .unwrap();
        fs::remove_file(&file).unwrap();
        let initial = run(request(&opened, "today", false));
        assert_eq!(initial["material"], "[]");
        assert_eq!(initial["checkpointSteps"], 0);
        // 时区偏移变化后的第一份回执也必须有自己的独立检查点。
        assert_eq!(run(request(&opened, "new-zone", true))["status"], "saved");
        fs::remove_file(&file).unwrap();
        let new_zone = run(request(&opened, "new-zone", false));
        assert_eq!(new_zone["status"], "hit");
        assert_eq!(new_zone["checkpointSteps"], 0);
        assert_eq!(run(request(&opened, "today", true))["status"], "saved");
        let blocked = |lease: &Value, save: bool| receipt::Request {
            blocked: true,
            save: save.then(|| "REPLICA_CONTENT_HISTORY_HASH_MISMATCH".to_owned()),
            ..request(lease, "today", false)
        };
        assert_eq!(run(blocked(&opened, false))["status"], "miss");
        assert_eq!(run(blocked(&opened, true))["status"], "saved");
        let mut stale = blocked(&opened, true);
        stale.expected = "stale".into();
        stale.save = Some(String::new());
        assert_eq!(
            receipt::run(stale, "main", &folder, || Ok(&db)).unwrap_err(),
            "REPLICA_PAGES_STALE"
        );
        let mut invalid = blocked(&opened, true);
        invalid.save = Some("REPLICA_FAILURE".into());
        assert!(receipt::run(invalid, "main", &folder, || Ok(&db)).is_err());
        assert_eq!(run(blocked(&opened, false))["status"], "hit");
        assert_eq!(run(request(&opened, "today", false))["status"], "hit");
        db.execute_batch("UPDATE facts SET value='second'").unwrap();
        let opened = open();
        assert_eq!(run(blocked(&opened, false))["status"], "miss");
        let advanced = run(request(&opened, "today", true));
        let checked = run(request(&opened, "today", false));
        assert_eq!(advanced["status"], "saved");
        assert_eq!(advanced["fullScan"], false);
        assert_eq!(advanced["rootPages"], opened["pages"]);
        assert_eq!(checked["status"], "hit");
        assert!(advanced["bytes"].as_u64().unwrap() < checked["bytes"].as_u64().unwrap());
        db.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)").unwrap();
        assert_eq!(run(request(&opened, "today", false))["status"], "hit");
        assert_eq!(run(request(&opened, "tomorrow", false))["status"], "miss");
        release(&ReleaseRequest {
            scope: scope.clone(),
            id: None,
        })
        .unwrap();
        // 首笔是接收安装时没有业务捕获尾段，提交后的摘要必须与重新读取整库相同。
        let receive = open();
        assert_eq!(run(request(&receive, "today", false))["status"], "hit");
        let mut origin = Connection::open_in_memory().unwrap();
        origin.execute_batch("CREATE TABLE facts(id INTEGER PRIMARY KEY,value TEXT);INSERT INTO facts VALUES(1,'second')").unwrap();
        let delta = super::super::replica_native::capture_transaction(
            &mut origin,
            &["facts"],
            |tx| tx.execute("UPDATE facts SET value='received'", []),
            |_, _| Ok(()),
        )
        .unwrap()
        .1;
        let make_receipt = |revision: &str| -> receipt::CommitReceipt {
            serde_json::from_value(json!({
                "id": receive["id"], "context": "today",
                "material": json!({"factRevision":revision,"replayRequired":false,
                    "admissions":false,"excluded":[]}).to_string()
            }))
            .unwrap()
        };
        let candidate = make_receipt("0");
        let install = receipt::Install::new(&candidate, &scope, "main", &folder, false).unwrap();
        let command = serde_json::from_value(json!({
            "scope": scope,
            "request": {"command": "commit", "expected": receive["stamp"],
                "bytes": STANDARD.encode(&delta), "sequences": {}}
        }))
        .unwrap();
        let reply =
            super::super::replica_exchange::execute_with_receipt(&db, &command, Some(&install))
                .unwrap();
        let installed = reply.value["token"].as_str().unwrap().to_owned();
        // 模拟提交后、主回执发布前退出。只有重新核对实际映像，才能接纳本笔证明。
        drop(install);
        let reopened = open();
        let interrupted = run(request(&reopened, "today", false));
        release(&ReleaseRequest {
            scope: scope.clone(),
            id: Some(reopened["id"].as_str().unwrap().into()),
        })
        .unwrap();
        assert_eq!(interrupted["status"], "hit");
        assert_eq!(
            serde_json::from_str::<Value>(interrupted["material"].as_str().unwrap()).unwrap()
                ["factRevision"],
            "0"
        );
        let seal = |token: &str, revision: &str| {
            make_receipt(revision).persist(scope.clone(), token, "main", &folder, || Ok(&db))
        };
        assert!(seal(receive["stamp"].as_str().unwrap(), "0").is_err());
        assert!(seal(&installed, "1").is_err());
        let sealed = seal(&installed, "0").unwrap();
        assert_eq!(sealed["status"], "saved");
        assert!(sealed["bytes"].as_u64().unwrap() < checked["bytes"].as_u64().unwrap());
        release(&ReleaseRequest {
            scope: scope.clone(),
            id: Some(receive["id"].as_str().unwrap().to_owned()),
        })
        .unwrap();
        db.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)").unwrap();
        let cold = open();
        let cold_id = cold["id"].as_str().unwrap();
        let restored = run(request(&cold, "today", false));
        assert_eq!(restored["status"], "hit");
        let material: Value = serde_json::from_str(restored["material"].as_str().unwrap()).unwrap();
        assert_eq!(material["factRevision"], "0");
        assert!(material.get("revision").is_none());
        let root_page: u32 = db
            .query_row(
                "SELECT rootpage FROM sqlite_schema WHERE name='facts'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let original = pages::read("main", cold_id, root_page, 1).unwrap();
        let mutating = std::cell::Cell::new(false);
        let changed = receipt::run(request(&cold, "today", true), "main", &folder, || {
            if mutating.replace(true) {
                db.execute_batch("UPDATE facts SET value='other'").unwrap();
            }
            Ok(&db)
        });
        assert!(changed.is_err());
        assert_eq!(
            pages::read("main", cold_id, root_page, 1).unwrap(),
            original
        );
        db.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)").unwrap();
        assert_eq!(
            pages::read("main", cold_id, root_page, 1).unwrap_err(),
            "REPLICA_PAGES_STALE"
        );
        let next = open();
        assert_eq!(run(request(&next, "today", false))["status"], "miss");
        assert_eq!(run(request(&next, "today", true))["status"], "saved");
        let mut clear = blocked(&next, true);
        clear.save = Some(String::new());
        assert_eq!(run(clear)["status"], "saved");
        assert_eq!(run(blocked(&next, false))["status"], "miss");
        let mut invalid: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
        invalid["material"] = json!("[1]");
        fs::write(&file, invalid.to_string()).unwrap();
        let recovered = run(request(&next, "today", false));
        assert_eq!(recovered["status"], "hit");
        assert_eq!(recovered["material"], "[]");
        assert_eq!(recovered["checkpointSteps"], 1);
        fs::write(&file, b"{").unwrap();
        // 丢失最新检查点后仍须接续到当前映像，不能直接套用上一版的事实水位。
        fs::remove_file(file.with_extension("checkpoint-2")).unwrap();
        let earlier = run(request(&next, "today", false));
        assert_eq!(earlier["material"], "[]");
        assert_eq!(earlier["checkpointSteps"], 2);
        assert_eq!(run(request(&next, "tomorrow", false))["status"], "miss");
        fs::write(file.with_extension("advance-2"), b"{").unwrap();
        assert_eq!(run(request(&next, "today", false))["material"], "[]");
        fs::remove_file(&file).unwrap();
        assert_eq!(run(request(&next, "today", false))["status"], "miss");
        #[cfg(unix)]
        {
            db.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)").unwrap();
            let old = root.join("old");
            fs::rename(&path, &old).unwrap();
            fs::copy(&old, &path).unwrap();
            assert!(
                receipt::run(request(&next, "today", true), "main", &folder, || Ok(&db)).is_err()
            );
        }
        release(&ReleaseRequest { scope, id: None }).unwrap();
        drop(db);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn receipt_rewinds_only_exact_captured_pages_after_checkpoint_and_reopen() {
        use super::super::{capture, main_connection::MainConnection};
        let _registry = SNAPSHOT_TEST_LOCK.lock().unwrap();
        crate::init_sqlite_extensions();
        let root = std::env::temp_dir().join(format!("tau-pending-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let path = root.join("db");
        let folder = root.join("receipt");
        let (source, scope) = scope_fixture();
        source
            .execute("VACUUM INTO ?1", [path.to_str().unwrap()])
            .unwrap();
        let db = MainConnection::new(Connection::open(&path).unwrap());
        db.execute_batch("PRAGMA journal_mode=WAL;UPDATE replica_capture_state SET schema_cookie=(SELECT schema_version FROM pragma_schema_version)").unwrap();
        let invoke = |db: &MainConnection, purpose, save: bool, partial: bool| {
            let lease = pages::open(
                db,
                &OpenRequest {
                    scope: scope.clone(),
                    purpose,
                },
                "main",
            )
            .unwrap();
            let input = receipt::Request {
                scope: scope.clone(),
                id: lease["id"].as_str().unwrap().into(),
                expected: lease["stamp"].as_str().unwrap().into(),
                context: "today".into(),
                partial,
                blocked: false,
                save: save.then(|| "[]".to_owned()),
            };
            let result = receipt::run(input, "main", &folder, || Ok(db));
            release(&ReleaseRequest {
                scope: scope.clone(),
                id: None,
            })
            .unwrap();
            result
        };
        let request = |db: &MainConnection, purpose, save| invoke(db, purpose, save, false);
        let progress =
            |db: &MainConnection, purpose, save| invoke(db, purpose, save, true).unwrap();
        assert_eq!(
            progress(&db, SnapshotPurpose::Receive, true)["status"],
            "saved"
        );
        assert_eq!(
            request(&db, SnapshotPurpose::Receive, false).unwrap()["status"],
            "miss"
        );
        assert_eq!(
            request(&db, SnapshotPurpose::Receive, true).unwrap()["status"],
            "saved"
        );
        assert_eq!(
            progress(&db, SnapshotPurpose::Receive, false)["status"],
            "miss"
        );
        assert_eq!(
            progress(&db, SnapshotPurpose::Receive, true)["status"],
            "saved"
        );
        // 新进程还没有内存中的页差记录位置，启动插件可能先于同步工作线程写入。
        drop(db);
        let reopened = root.join("reopened");
        fs::rename(path, &reopened).unwrap();
        let path = reopened;
        let db = MainConnection::new(Connection::open(&path).unwrap());
        receipt::tail::observe_open(&db, &scope.database, || Some(folder.clone()));
        // 证明目录不可写时，正文和捕获批次都必须停留在上一笔。
        let blocked = root.join("blocked");
        fs::rename(&folder, &blocked).unwrap();
        fs::write(&folder, []).unwrap();
        let original = || {
            db.query_row(
                "SELECT value,(SELECT count(*) FROM replica_capture_batches) FROM facts WHERE id=1",
                [],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)),
            )
            .unwrap()
        };
        let previous = original();
        let write = capture::transaction(&db).unwrap();
        write
            .execute("UPDATE facts SET value='rollback' WHERE id=1", [])
            .unwrap();
        assert!(write.commit().is_err());
        assert_eq!(original(), previous);
        fs::remove_file(&folder).unwrap();
        fs::rename(blocked, &folder).unwrap();
        for value in ["gg", "", "final"] {
            let write = capture::transaction(&db).unwrap();
            write
                .execute("UPDATE facts SET value=? WHERE id=1", [value])
                .unwrap();
            write.commit().unwrap();
        }
        db.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)").unwrap();
        drop(db);
        let db = MainConnection::new(Connection::open(&path).unwrap());
        assert!(request(&db, SnapshotPurpose::Capture, true).is_err());
        let read = || request(&db, SnapshotPurpose::Capture, false).unwrap();
        assert_eq!(read()["status"], "hit");
        assert_eq!(
            progress(&db, SnapshotPurpose::Capture, false)["status"],
            "hit"
        );
        assert_eq!(
            progress(&db, SnapshotPurpose::Capture, true)["status"],
            "saved"
        );
        let audit = fs::read_dir(&folder)
            .unwrap()
            .flatten()
            .map(|f| f.path())
            .find(|p| p.extension().is_some_and(|ext| ext == "audit"))
            .unwrap();
        let good = fs::read(&audit).unwrap();
        fs::write(&audit, &good[..good.len() / 2]).unwrap();
        assert_eq!(
            progress(&db, SnapshotPurpose::Capture, false)["status"],
            "miss"
        );
        fs::write(&audit, good).unwrap();
        assert_eq!(
            progress(&db, SnapshotPurpose::Capture, false)["status"],
            "hit"
        );
        let evidence = fs::read_dir(&folder)
            .unwrap()
            .flatten()
            .map(|f| f.path())
            .find(|p| {
                p.extension()
                    .is_some_and(|ext| ext.to_string_lossy().starts_with("capture-"))
            })
            .unwrap();
        let saved = fs::read(&evidence).unwrap();
        fs::remove_file(&evidence).unwrap();
        assert_eq!(read()["status"], "miss");
        fs::write(&evidence, b"{").unwrap();
        assert_eq!(read()["status"], "miss");
        fs::write(&evidence, saved).unwrap();
        assert_eq!(read()["status"], "hit");
        db.execute_batch("UPDATE facts SET value='other' WHERE id=1")
            .unwrap();
        assert_eq!(read()["status"], "miss");
        assert_eq!(
            progress(&db, SnapshotPurpose::Capture, false)["status"],
            "miss"
        );
        let write = capture::transaction(&db).unwrap();
        write
            .execute_batch("UPDATE facts SET value='final' WHERE id=1")
            .unwrap();
        write.commit().unwrap();
        assert_eq!(read()["status"], "miss");
        assert_eq!(
            db.query_row("SELECT count(*) FROM replica_capture_batches", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            4
        );
        drop(db);
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn page_lease_reads_wal_without_pinning_checkpoint_or_exposing_writes() {
        let _registry = SNAPSHOT_TEST_LOCK.lock().unwrap();
        crate::init_sqlite_extensions();
        let directory = std::env::temp_dir().join(format!("tau-pages-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&directory).unwrap();
        let path = directory.join("source.db");
        let (fixture, scope) = scope_fixture();
        fixture
            .execute("VACUUM INTO ?1", [path.to_str().unwrap()])
            .unwrap();
        let active =
            crate::database::main_connection::MainConnection::new(Connection::open(&path).unwrap());
        assert!(active.prepare("SELECT data FROM sqlite_dbpage").is_err());
        active.execute_batch("PRAGMA journal_mode=WAL;UPDATE replica_capture_state SET schema_cookie=(SELECT schema_version FROM pragma_schema_version);UPDATE facts SET value='in wal'").unwrap();
        let request = OpenRequest {
            scope: scope.clone(),
            purpose: SnapshotPurpose::Receive,
        };
        let opened = pages::open(&active, &request, "main").unwrap();
        let id = opened["id"].as_str().unwrap();
        let root: u32 = active
            .query_row(
                "SELECT rootpage FROM sqlite_schema WHERE name='facts'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        active
            .execute_batch("UPDATE facts SET value='newer'")
            .unwrap();
        let bytes = pages::read("main", id, root, 1).unwrap();
        assert!(bytes.windows(6).any(|part| part == b"in wal"));
        // 一份观察取页时，其他库不应被误判为正在接收，第二份观察也能独立读取新水位。
        let newer = pages::open(&active, &request, "main").unwrap();
        let newer_id = newer["id"].as_str().unwrap();
        pages::during_read(id, || {
            assert!(pages::receiving(&scope.database));
            assert!(!pages::receiving("unrelated.db"));
            assert!(!pages::planning(&scope.database, "another-generation"));
            assert!(pages::read("main", newer_id, root, 1)
                .unwrap()
                .windows(5)
                .any(|part| part == b"newer"));
        });
        release(&ReleaseRequest {
            scope: scope.clone(),
            id: Some(newer_id.to_owned()),
        })
        .unwrap();
        assert!(pages::read("main", newer_id, root, 1).is_err());
        let respond = |owner: &str, request| pages::respond(owner, request, |_| unreachable!());
        let scatter = |owner, numbers: &[u32]| {
            respond(
                owner,
                tauri::http::Request::builder()
                    .header("x-tau-pages", json!([id, numbers]).to_string())
                    .body(Vec::new())
                    .unwrap(),
            )
        };
        let combined = scatter("main", &[root, 1]);
        assert_eq!(combined.status(), 200);
        assert_eq!(&combined.body()[..bytes.len()], bytes.as_slice());
        assert!(combined.body()[bytes.len()..].starts_with(b"SQLite format 3"));
        assert_eq!(scatter("other", &[root, 1]).status(), 400);
        assert_eq!(scatter("main", &[root, 0]).status(), 400);
        assert!(pages::read("other", id, root, 1).is_err());
        assert!(pages::read("main", id, 0, 1).is_err());
        assert!(pages::read("main", id, 1, u32::MAX).is_err());
        assert_eq!(
            active
                .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row
                    .get::<_, i64>(0))
                .unwrap(),
            0
        );
        assert_eq!(
            pages::read("main", id, root, 1).unwrap_err(),
            "REPLICA_PAGES_STALE"
        );
        assert_eq!(scatter("main", &[root, 1]).status(), 409);
        release(&ReleaseRequest {
            scope: scope.clone(),
            id: Some(id.to_owned()),
        })
        .unwrap();
        let current = pages::open(&active, &request, "main").unwrap();
        let id = current["id"].as_str().unwrap();
        assert!(pages::read("main", id, root, 1)
            .unwrap()
            .windows(5)
            .any(|part| part == b"newer"));
        active
            .execute_batch("UPDATE facts SET value='again'")
            .unwrap();
        if let Ok(original) = pages::read("main", id, root, 1) {
            assert!(original.windows(5).any(|part| part == b"newer"));
        }
        let request_header = |first| {
            tauri::http::Request::builder()
                .header("x-tau-pages", json!([id, first, 1]).to_string())
                .body(Vec::new())
                .unwrap()
        };
        assert_eq!(respond("main", request_header(0)).status(), 400);
        pages::expire(id);
        assert_eq!(respond("main", request_header(root)).status(), 409);
        assert!(pages::read("main", id, root, 1).is_err());
        assert_eq!(pages::active_count(), 0);
        let next = pages::open(&active, &request, "main").unwrap();
        let next_id = next["id"].as_str().unwrap();
        release(&ReleaseRequest {
            scope: scope.clone(),
            id: Some(id.to_owned()),
        })
        .unwrap();
        let request = tauri::http::Request::builder()
            .header("x-tau-pages", json!([next_id, root, 1]).to_string())
            .body(Vec::new())
            .unwrap();
        let response = respond("main", request);
        assert_eq!(response.status(), 200);
        assert!(response.body().windows(5).any(|part| part == b"again"));
        release(&ReleaseRequest { scope, id: None }).unwrap();
        assert!(pages::read("main", next_id, root, 1).is_err());
        drop(active);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn binary_upgrade_reads_require_sealed_live_upgrade_in_current_library() {
        let _registry = SNAPSHOT_TEST_LOCK.lock().unwrap();
        let directory = std::env::temp_dir().join(format!("tau-upgrade-{}", uuid::Uuid::new_v4()));
        let (db, scope) = scope_fixture();
        let freeze = |purpose| {
            open(
                &db,
                &OpenRequest {
                    scope: scope.clone(),
                    purpose,
                },
                &directory,
            )
            .unwrap()
        };
        let read = |owner: &str, file: &Value, offset: u64, length: usize| {
            let request = tauri::http::Request::builder()
                .header(
                    "x-tau-pages",
                    json!({"id":file["id"], "offset":offset, "length":length}).to_string(),
                )
                .body(Vec::new())
                .unwrap();
            pages::respond(owner, request, |registered| {
                assert!(owns(registered, &scope));
                validate_generation(&db, registered)
            })
        };
        let frozen = freeze(SnapshotPurpose::UpgradeCapture);
        assert_ne!(read("main", &frozen, 0, 16).status(), 200);
        let file = seal(frozen).unwrap();
        let regular = seal(freeze(SnapshotPurpose::Capture)).unwrap();
        assert_ne!(read("main", &regular, 0, 16).status(), 200);
        assert_ne!(read("other", &file, 0, 16).status(), 200);
        assert_ne!(read("main", &file, 0, PART_BYTES + 1).status(), 200);
        assert_ne!(read("main", &file, u64::MAX, 2).status(), 200);
        let total = file["bytes"].as_u64().unwrap();
        assert_ne!(read("main", &file, total - 1, 2).status(), 200);
        let mut digest = Sha256::new();
        let mut offset = 0;
        while offset < total {
            let length = PART_BYTES.min((total - offset) as usize);
            let reply = read("main", &file, offset, length);
            assert_eq!(reply.status(), 200);
            assert_eq!(reply.body().len(), length);
            digest.update(reply.body());
            offset += length as u64;
        }
        assert_eq!(format!("{:x}", digest.finalize()), file["sha256"]);
        db.execute(
            "UPDATE schema_meta SET value='replaced' WHERE key='local_generation'",
            [],
        )
        .unwrap();
        assert_ne!(read("main", &file, 0, 16).status(), 200);
        db.execute(
            "UPDATE schema_meta SET value=?1 WHERE key='local_generation'",
            [&scope.configuration.generation],
        )
        .unwrap();
        release(&ReleaseRequest {
            scope: scope.clone(),
            id: None,
        })
        .unwrap();
        assert_ne!(read("main", &file, 0, 16).status(), 200);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn streamed_upgrade_only_retries_the_current_part_and_cannot_reenter_planning() {
        let _registry = SNAPSHOT_TEST_LOCK.lock().unwrap();
        let (db, scope) = scope_fixture();
        let directory = std::env::temp_dir().join(format!("tau-transfer-{}", uuid::Uuid::new_v4()));
        let freeze = |purpose| {
            let opened = seal(
                open(
                    &db,
                    &OpenRequest {
                        scope: scope.clone(),
                        purpose,
                    },
                    &directory,
                )
                .unwrap(),
            )
            .unwrap();
            (
                opened["id"].as_str().unwrap().to_owned(),
                opened["bytes"].as_u64().unwrap(),
                opened["sha256"].as_str().unwrap().to_owned(),
            )
        };
        let (id, bytes, hash) = freeze(SnapshotPurpose::UpgradeCapture);
        let part = |offset| ReadRequest {
            scope: scope.clone(),
            id: id.clone(),
            offset,
            length: PART_BYTES,
            consume: true,
        };
        let wrong = freeze(SnapshotPurpose::Capture);
        assert!(read(
            &db,
            &ReadRequest {
                id: wrong.0,
                ..part(0)
            }
        )
        .is_err());
        assert!(read(&db, &part(PART_BYTES as u64)).is_err());
        let first = read_upgrade_chunk(
            UpgradeChunk {
                id: id.clone(),
                offset: 0,
                length: PART_BYTES,
                consume: true,
            },
            |_| Ok(()),
        )
        .unwrap();
        let repeated = read(&db, &part(0)).unwrap();
        assert_eq!(STANDARD.encode(first), repeated["bytes"]);
        read(&db, &part(PART_BYTES as u64)).unwrap();
        assert!(read(&db, &part(0)).is_err());
        let path = directory.join("candidate");
        let mut target = File::create(&path).unwrap();
        assert!(import_for_planning(&scope, &id, bytes, &hash, &mut target, &path).is_err());
        release(&ReleaseRequest {
            scope: scope.clone(),
            id: None,
        })
        .unwrap();
        let (fresh, length, digest) = freeze(SnapshotPurpose::UpgradeCapture);
        assert_eq!(digest, hash);
        import_for_planning(&scope, &fresh, length, &digest, &mut target, &path).unwrap();
        release(&ReleaseRequest { scope, id: None }).unwrap();
        drop(target);
        assert_eq!(
            format!("{:x}", Sha256::digest(fs::read(&path).unwrap())),
            hash
        );
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn pinned_reader_keeps_original_version_and_rejects_install_after_local_write() {
        check_pinned_reader(SnapshotPurpose::Receive);
    }

    #[test]
    fn pinned_archive_keeps_original_version_after_local_write_and_rejects_unprepared_input() {
        check_pinned_reader(SnapshotPurpose::Archive(uuid::Uuid::new_v4()));
    }

    fn check_pinned_reader(purpose: SnapshotPurpose) {
        let _registry = SNAPSHOT_TEST_LOCK.lock().unwrap();
        let directory = std::env::temp_dir().join(format!("tau-reader-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&directory).unwrap();
        let path = directory.join("source.db");
        let (fixture, scope) = scope_fixture();
        fixture
            .execute("VACUUM INTO ?1", [path.to_str().unwrap()])
            .unwrap();
        let active = Connection::open(&path).unwrap();
        active.execute_batch("PRAGMA journal_mode=WAL;UPDATE replica_capture_state SET schema_cookie=(SELECT schema_version FROM pragma_schema_version)").unwrap();
        let reader = pages::open_reader(&active).unwrap();
        let before = replica_commit::token(&active).unwrap();
        let (tx, stamp) = pin_reader(&active, &reader, &scope).unwrap();
        let write = super::super::capture::transaction(&active).unwrap();
        write.execute("UPDATE facts SET value='later'", []).unwrap();
        write.commit().unwrap();
        let result = open_pinned(
            &tx,
            &OpenRequest {
                scope: scope.clone(),
                purpose,
            },
            &directory,
            None,
            stamp,
            || {},
        )
        .unwrap();
        drop(tx);
        let result = seal(result).unwrap();
        assert_eq!(result["stamp"], before);
        let id = result["id"].as_str().unwrap().to_owned();
        let copy = snapshots().unwrap().files[&id]
            .snapshot
            .lock()
            .unwrap()
            .path
            .clone();
        if let SnapshotPurpose::Archive(job) = purpose {
            assert_eq!(id, job.to_string());
            let duplicate = OpenRequest {
                scope: scope.clone(),
                purpose,
            };
            assert!(open(&fixture, &duplicate, &directory).is_err());
            // 前台线程按作用域扫尾时，归档副本应继续可读。
            release(&ReleaseRequest {
                scope: scope.clone(),
                id: None,
            })
            .unwrap();
            let mut request = ReadRequest {
                scope: scope.clone(),
                id: id.clone(),
                offset: 0,
                length: 512,
                consume: false,
            };
            let header = read(&active, &request).unwrap();
            assert_eq!(
                header["bytes"],
                STANDARD.encode(&fs::read(&copy).unwrap()[..512])
            );
            request.consume = true;
            assert!(read(&active, &request).is_err());
            let blocked = open(
                &active,
                &OpenRequest {
                    scope: scope.clone(),
                    purpose: SnapshotPurpose::Archive(uuid::Uuid::new_v4()),
                },
                &directory,
            );
            assert!(blocked.unwrap_err().starts_with("REPLICA_CAPTURE_PENDING"));
        }
        let frozen = Connection::open_with_flags(&copy, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        let value = |db: &Connection| {
            db.query_row("SELECT value FROM facts", [], |row| row.get::<_, String>(0))
                .unwrap()
        };
        assert_eq!(value(&frozen), "original");
        assert_eq!(value(&active), "later");
        assert!(
            replica_commit::commit(&active, &before, &[], &BTreeMap::new(), || panic!(
                "过期快照不可提交"
            ))
            .unwrap()
            .is_none()
        );
        drop(frozen);
        release(&ReleaseRequest {
            scope,
            id: Some(id),
        })
        .unwrap();
        assert!(!copy.exists());
        drop(reader);
        drop(active);
        fs::remove_dir_all(directory).unwrap();
    }
    #[test]
    fn scope_generation_and_pending_queue_are_preserved_until_owned_release() {
        let _registry = SNAPSHOT_TEST_LOCK.lock().unwrap();
        use super::super::capture;
        let directory =
            std::env::temp_dir().join(format!("tau-snapshot-scope-{}", uuid::Uuid::new_v4()));
        let (db, scope) = scope_fixture();
        let before = replica_commit::token(&db).unwrap();
        let first = open(
            &db,
            &OpenRequest {
                scope: scope.clone(),
                purpose: SnapshotPurpose::Receive,
            },
            &directory,
        )
        .unwrap();
        assert_eq!(replica_commit::token(&db).unwrap(), before);
        let first_id = first["id"].as_str().unwrap().to_owned();
        let transaction = capture::transaction(&db).unwrap();
        transaction
            .execute("UPDATE facts SET value='pending'", [])
            .unwrap();
        transaction.commit().unwrap();
        assert!(open(
            &db,
            &OpenRequest {
                scope: scope.clone(),
                purpose: SnapshotPurpose::Receive
            },
            &directory
        )
        .unwrap_err()
        .contains("REPLICA_CAPTURE_PENDING"));
        let second = open(
            &db,
            &OpenRequest {
                scope: scope.clone(),
                purpose: SnapshotPurpose::Capture,
            },
            &directory,
        )
        .unwrap();
        let second = seal(second).unwrap();
        let id = second["id"].as_str().unwrap().to_owned();
        assert!(open(
            &db,
            &OpenRequest {
                scope: scope.clone(),
                purpose: SnapshotPurpose::Capture
            },
            &directory
        )
        .unwrap_err()
        .contains("REPLICA_SNAPSHOT_CAPACITY"));
        let mut wrong = scope.clone();
        wrong.configuration.actor = "other".into();
        assert!(read(
            &db,
            &ReadRequest {
                scope: wrong.clone(),
                id: id.clone(),
                offset: 0,
                length: 512,
                consume: false,
            }
        )
        .is_err());
        assert!(release(&ReleaseRequest {
            scope: wrong,
            id: Some(id.clone())
        })
        .is_err());
        let mut digest = Sha256::new();
        let mut offset = 0;
        while offset < second["bytes"].as_u64().unwrap() {
            let reply = read(
                &db,
                &ReadRequest {
                    scope: scope.clone(),
                    id: id.clone(),
                    offset,
                    length: PART_BYTES,
                    consume: false,
                },
            )
            .unwrap();
            let bytes = STANDARD.decode(reply["bytes"].as_str().unwrap()).unwrap();
            offset += bytes.len() as u64;
            digest.update(bytes);
        }
        assert_eq!(
            format!("{:x}", digest.finalize()),
            second["sha256"].as_str().unwrap()
        );
        assert!(
            db.query_row("SELECT count(*) FROM replica_capture_batches", [], |row| {
                row.get::<_, i64>(0)
            })
            .unwrap()
                > 0
        );
        db.execute(
            "UPDATE schema_meta SET value='replacement' WHERE key='local_generation'",
            [],
        )
        .unwrap();
        assert!(read(
            &db,
            &ReadRequest {
                scope: scope.clone(),
                id: id.clone(),
                offset: 0,
                length: 512,
                consume: false,
            }
        )
        .unwrap_err()
        .contains("DATABASE_REPLACED"));
        let paths = {
            let state = snapshots().unwrap();
            [&first_id, &id].map(|id| state.files[id].snapshot.lock().unwrap().path.clone())
        };
        release(&ReleaseRequest { scope, id: None }).unwrap();
        assert!(paths.iter().all(|path| !path.exists()));
        fs::remove_dir_all(directory).unwrap();
    }
    #[test]
    fn retention_cache_witness_tracks_external_writes_without_holding_a_read_transaction() {
        let _registry = SNAPSHOT_TEST_LOCK.lock().unwrap();
        let (db, scope) = scope_fixture();
        let directory =
            std::env::temp_dir().join(format!("tau-retention-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&directory).unwrap();
        let path = directory.join("cache.db");
        let cache = Connection::open(&path).unwrap();
        cache.execute_batch("PRAGMA journal_mode=WAL;CREATE TABLE original(id INTEGER PRIMARY KEY,bytes BLOB);INSERT INTO original VALUES(1,x'00FF80')").unwrap();
        let input = OpenRequest {
            scope: scope.clone(),
            purpose: SnapshotPurpose::Retention,
        };
        // 同作用域在两份读快照固定后关闭时不能登记半份文件，也不能占用重试容量。
        let stamp = replica_commit::token(&db).unwrap();
        let tx = db.unchecked_transaction().unwrap();
        let root = directory.join("snapshots");
        let cancelled = open_pinned(
            &tx,
            &input,
            &root,
            Some(Connection::open(&path).unwrap()),
            stamp,
            || {
                release(&ReleaseRequest {
                    scope: scope.clone(),
                    id: None,
                })
                .unwrap()
            },
        );
        drop(tx);
        assert!(cancelled
            .unwrap_err()
            .contains("REPLICA_SNAPSHOT_CANCELLED"));
        assert_eq!(fs::read_dir(&root).unwrap().count(), 0);
        assert!(snapshots().unwrap().freezing.is_empty());
        let result =
            seal(open_material(&db, &input, &directory.join("snapshots"), Some(cache)).unwrap())
                .unwrap();
        let request = CheckRequest {
            scope: scope.clone(),
            id: result["id"].as_str().unwrap().into(),
            stamp: result["stamp"].as_str().unwrap().into(),
            main_stamp: result["mainStamp"].as_str().unwrap().into(),
        };
        assert_eq!(check_retention(&db, &request).unwrap()["valid"], true);
        let external = Connection::open(&path).unwrap();
        external
            .execute("INSERT INTO original VALUES(2,x'80FF00')", [])
            .unwrap();
        assert_eq!(check_retention(&db, &request).unwrap()["valid"], false);
        let owned_path = snapshots().unwrap().files[&request.id]
            .snapshot
            .lock()
            .unwrap()
            .path
            .clone();
        let frozen =
            Connection::open_with_flags(&owned_path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        assert_eq!(
            frozen
                .query_row("SELECT hex(bytes) FROM original", [], |row| row
                    .get::<_, String>(0))
                .unwrap(),
            "00FF80"
        );
        assert_eq!(
            frozen
                .query_row("SELECT count(*) FROM original", [], |row| row
                    .get::<_, i64>(0))
                .unwrap(),
            1
        );
        drop(frozen);
        release(&ReleaseRequest {
            scope: scope.clone(),
            id: Some(request.id.clone()),
        })
        .unwrap();
        assert!(check_retention(&db, &request).is_err());
        assert!(!owned_path.exists());
        let cache = Connection::open(&path).unwrap();
        let result =
            seal(open_material(&db, &input, &directory.join("snapshots"), Some(cache)).unwrap())
                .unwrap();
        let request = CheckRequest {
            scope: scope.clone(),
            id: result["id"].as_str().unwrap().into(),
            stamp: result["stamp"].as_str().unwrap().into(),
            main_stamp: result["mainStamp"].as_str().unwrap().into(),
        };
        assert_eq!(check_retention(&db, &request).unwrap()["valid"], true);
        db.execute(
            "INSERT INTO schema_meta VALUES('retention-local','later',1)",
            [],
        )
        .unwrap();
        assert_eq!(check_retention(&db, &request).unwrap()["valid"], false);
        let wrong = CheckRequest {
            stamp: request.stamp.clone(),
            id: request.id.clone(),
            main_stamp: request.main_stamp.clone(),
            scope: CaptureScope {
                database: "other".into(),
                configuration: scope.configuration.clone(),
            },
        };
        assert!(check_retention(&db, &wrong).is_err());
        release(&ReleaseRequest {
            scope,
            id: Some(request.id),
        })
        .unwrap();
        drop(external);
        assert_eq!(
            db.query_row(
                "SELECT value FROM schema_meta WHERE key='retention-local'",
                [],
                |row| { row.get::<_, String>(0) }
            )
            .unwrap(),
            "later"
        );
        fs::remove_dir_all(directory).unwrap();
    }
    #[test]
    fn resource_participation_rechecks_cache_pins_and_commit_then_preserves_retired_material_on_cold_open(
    ) {
        participation_rechecks_retention_and_commit(false);
    }
    #[test]
    fn fact_participation_reuses_retention_and_commit_without_interpreting_business_fields() {
        participation_rechecks_retention_and_commit(true);
    }
    fn participation_rechecks_retention_and_commit(fact: bool) {
        use super::super::replica_resource_gc as gc;
        let _registry = SNAPSHOT_TEST_LOCK.lock().unwrap();
        let (db, scope) = scope_fixture();
        db.execute(
            "UPDATE replica_state SET checkpoint=?1",
            [br#"{"id":"anchor"}"#.as_slice()],
        )
        .unwrap();
        db.execute_batch("PRAGMA foreign_keys=ON;CREATE TEMP TABLE gc_parent(id INTEGER PRIMARY KEY);CREATE TEMP TABLE gc_child(id INTEGER REFERENCES gc_parent(id) DEFERRABLE INITIALLY DEFERRED)").unwrap();
        db.execute_batch("INSERT INTO replica_events VALUES('old-packet','offline',1,1,x'00FF80',0);INSERT INTO replica_outbox VALUES('old-packet')").unwrap();
        let base = std::env::var_os("TAU_RESOURCE_CONTROL_OUTPUT")
            .map(PathBuf::from)
            .unwrap_or_else(std::env::temp_dir);
        let directory = base.join(format!("native-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&directory).unwrap();
        let cache_path = directory.join("cache.db");
        let cache = Connection::open(&cache_path).unwrap();
        cache.execute_batch("PRAGMA journal_mode=WAL;CREATE TABLE original(id INTEGER PRIMARY KEY,bytes BLOB);INSERT INTO original VALUES(1,x'00FF80')").unwrap();
        drop(cache);
        let sha = |bytes: &[u8]| format!("{:x}", Sha256::digest(bytes));
        let library = sha(br#"["source","epoch"]"#);
        let protocol: Value = serde_json::from_str(include_str!(
            "../../../../../packages/db-schema/schema/replication-version.json"
        ))
        .unwrap();
        let plan = serde_json::to_vec(&json!({"format":"tau-replica-resource-gc","version":1,"kind":"mark","nonce":"native-retention-plan","scope":{"source":"source","epoch":"epoch","profile":scope.configuration.profile_hash,"checkpoint":"anchor","protocolEpoch":protocol["protocolEpoch"],"schemaRevision":super::super::migrator::main_schema_version()},"horizon":{},"participants":[{"actor":"native","roots":"1".repeat(64)}],"objects":[{"name":format!("tau-replica-v1/{library}/resources/chunks/{}.bin",sha(b"original")),"sha256":sha(b"original"),"declaredBytes":8}]})).unwrap();
        let plan = if fact {
            serde_json::to_vec(&json!({"format":"tau-replica-fact-gc","version":1,"kind":"mark","handler":"history-payload@1","nonce":"native-retention-plan","scope":{"source":"source","epoch":"epoch","profile":scope.configuration.profile_hash,"checkpoint":"anchor","protocolEpoch":protocol["protocolEpoch"],"schemaRevision":super::super::migrator::main_schema_version()},"horizon":{},"participants":[{"actor":"native","roots":"1".repeat(64)}],"entries":[{"id":"fact","payload":sha(b"original"),"original":{"source":"source","epoch":"epoch","row":{"table":"declared_facts","key":"natural-key","birth":"keyed"},"field":"declared_payload","origin":{"kind":"baseline","checkpoint":"anchor"},"sha256":sha(b"original")}}]})).unwrap()
        } else {
            plan
        };
        let request = |action: &str| -> gc::ResourceGcRequest {
            release(&ReleaseRequest {
                scope: scope.clone(),
                id: None,
            })
            .unwrap();
            let opened = seal(
                open_material(
                    &db,
                    &OpenRequest {
                        scope: scope.clone(),
                        purpose: SnapshotPurpose::Retention,
                    },
                    &directory.join("snapshots"),
                    Some(Connection::open(&cache_path).unwrap()),
                )
                .unwrap(),
            )
            .unwrap();
            serde_json::from_value(json!({"witness":{"scope":{"database":scope.database,"configuration":scope.configuration},"id":opened["id"],"stamp":opened["stamp"],"mainStamp":opened["mainStamp"]},"action":action,"plan":STANDARD.encode(&plan),"roots":"1".repeat(64),"pins":sha(b"[]")})).unwrap()
        };
        let apply = |input: &gc::ResourceGcRequest, pins: &HashSet<String>| {
            let prepared = gc::PreparedPlan::parse(input)?;
            gc::install(&db, input, &prepared, pins)
        };
        if fact {
            let mut guarded: Value = serde_json::from_slice(&plan).unwrap();
            guarded["entries"][0]["guards"] = json!({"opaque-field":sha(b"header")});
            let mut input = request("hold");
            input.plan = STANDARD.encode(serde_json::to_vec(&guarded).unwrap());
            assert!(gc::PreparedPlan::parse(&input).is_ok());
            guarded["entries"][0]["guards"]["opaque-field"] = json!("invalid");
            input.plan = STANDARD.encode(serde_json::to_vec(&guarded).unwrap());
            assert!(gc::PreparedPlan::parse(&input).is_err());
            let mut foreign_origin: Value = serde_json::from_slice(&plan).unwrap();
            foreign_origin["entries"][0]["original"]["source"] = json!("other-library");
            let mut input = request("hold");
            input.plan = STANDARD.encode(serde_json::to_vec(&foreign_origin).unwrap());
            assert!(gc::PreparedPlan::parse(&input).is_err());
            let mut unicode: Value = serde_json::from_slice(&plan).unwrap();
            let mut first = unicode["entries"][0].clone();
            let mut second = first.clone();
            first["id"] = json!("\u{10000}");
            second["id"] = json!("\u{e000}");
            unicode["entries"] = json!([first, second]);
            input.plan = STANDARD.encode(serde_json::to_vec(&unicode).unwrap());
            assert!(gc::PreparedPlan::parse(&input).is_ok());
            unicode["entries"][1] = unicode["entries"][0].clone();
            input.plan = STANDARD.encode(serde_json::to_vec(&unicode).unwrap());
            assert!(gc::PreparedPlan::parse(&input).is_err());
        }
        let empty = HashSet::new();
        let input = request("hold");
        let mut pinned = HashSet::new();
        pinned.insert(sha(b"original"));
        assert_eq!(apply(&input, &pinned).unwrap()["applied"], false);
        let external = Connection::open(&cache_path).unwrap();
        external
            .execute("INSERT INTO original VALUES(2,x'80FF00')", [])
            .unwrap();
        assert_eq!(apply(&input, &empty).unwrap()["applied"], false);
        assert_eq!(
            db.query_row(
                "SELECT count(*) FROM replica_resource_gc_fences",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            0
        );
        let mut foreign = request("hold");
        foreign.witness.scope.configuration.generation = "foreign".into();
        assert!(apply(&foreign, &empty).is_err());
        let mut roots = request("hold");
        roots.roots = "0".repeat(64);
        assert!(apply(&roots, &empty).is_err());
        let input = request("hold");
        db.execute_batch("CREATE TEMP TRIGGER gc_hold_failed AFTER INSERT ON replica_resource_gc_fences BEGIN INSERT INTO gc_child VALUES(404);END").unwrap();
        assert!(apply(&input, &empty).is_err());
        db.execute_batch("DROP TRIGGER gc_hold_failed").unwrap();
        assert_eq!(
            db.query_row(
                "SELECT count(*) FROM replica_resource_gc_fences",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            0
        );
        let observed = apply(&request("remember"), &empty).unwrap();
        assert_eq!(observed["held"], false);
        assert_eq!(observed["phase"], "observed");
        let input = request("hold");
        let acquired = apply(&input, &empty).unwrap();
        assert_eq!(acquired["held"], true);
        assert_eq!(acquired["phase"], "held");
        assert_eq!(apply(&input, &empty).unwrap()["applied"], false);
        assert_eq!(apply(&request("remember"), &empty).unwrap()["held"], true);
        let input = request("release");
        db.execute_batch("CREATE TEMP TRIGGER gc_release_failed AFTER INSERT ON replica_resource_gc_releases BEGIN INSERT INTO gc_child VALUES(404);END").unwrap();
        assert!(apply(&input, &empty).is_err());
        db.execute_batch("DROP TRIGGER gc_release_failed").unwrap();
        assert_eq!(
            db.query_row(
                include_str!(
                    "../../../../../packages/db-schema/schema/replica-resource-gc-held.sql"
                ),
                [],
                |row| row.get::<_, bool>(0)
            )
            .unwrap(),
            true
        );
        let released = apply(&request("release"), &empty).unwrap();
        assert_eq!(released["held"], false);
        assert_eq!(released["phase"], "released");
        assert_eq!(apply(&request("hold"), &empty).unwrap()["held"], false);
        assert_eq!(
            db.query_row("SELECT plan FROM replica_resource_gc_fences", [], |row| row
                .get::<_, Vec<u8>>(0))
                .unwrap(),
            plan
        );
        assert_eq!(
            db.query_row(
                "SELECT phase FROM replica_resource_gc_releases",
                [],
                |row| row.get::<_, String>(0)
            )
            .unwrap(),
            "released"
        );
        assert_eq!(
            db.query_row(
                "SELECT hex(payload) FROM replica_events WHERE id='old-packet'",
                [],
                |row| row.get::<_, String>(0)
            )
            .unwrap(),
            "00FF80"
        );
        assert_eq!(
            db.query_row("SELECT event_id FROM replica_outbox", [], |row| row
                .get::<_, String>(0))
                .unwrap(),
            "old-packet"
        );
        assert_eq!(
            db.query_row("SELECT count(*) FROM replica_capture_batches", [], |row| {
                row.get::<_, i64>(0)
            })
            .unwrap(),
            0
        );
        release(&ReleaseRequest {
            scope: scope.clone(),
            id: None,
        })
        .unwrap();
        db.execute(
            "VACUUM INTO ?1",
            [directory.join("cold.db").to_str().unwrap()],
        )
        .unwrap();
        let cold = Connection::open(directory.join("cold.db")).unwrap();
        assert_eq!(
            cold.query_row(
                include_str!(
                    "../../../../../packages/db-schema/schema/replica-resource-gc-held.sql"
                ),
                [],
                |row| row.get::<_, bool>(0)
            )
            .unwrap(),
            false
        );
        assert_eq!(
            cold.query_row("SELECT plan FROM replica_resource_gc_fences", [], |row| row
                .get::<_, Vec<u8>>(0))
                .unwrap(),
            plan
        );
        assert_eq!(
            cold.query_row("PRAGMA integrity_check", [], |row| row.get::<_, String>(0))
                .unwrap(),
            "ok"
        );
        assert!(!cold
            .prepare("PRAGMA foreign_key_check")
            .unwrap()
            .exists([])
            .unwrap());
        fs::write(directory.join("plan.json"), &plan).unwrap();
        println!("[resource-control-native] {}", directory.display());
    }

    #[test]
    fn missing_read_transaction_and_unwritable_destination_never_change_source() {
        let source = Connection::open_in_memory().unwrap();
        source
            .execute_batch("CREATE TABLE facts(id INTEGER PRIMARY KEY);INSERT INTO facts VALUES(7)")
            .unwrap();
        let directory =
            std::env::temp_dir().join(format!("tau-snapshot-failure-{}", uuid::Uuid::new_v4()));
        assert!(SnapshotFile::freeze(&source, &directory, &AtomicBool::new(false)).is_err());
        assert!(!directory.exists());
        fs::write(&directory, b"keep").unwrap();
        let tx = source.unchecked_transaction().unwrap();
        assert!(SnapshotFile::freeze(&tx, &directory, &AtomicBool::new(false)).is_err());
        assert_eq!(
            tx.query_row("SELECT id FROM facts", [], |row| row.get::<_, i64>(0))
                .unwrap(),
            7
        );
        assert_eq!(fs::read(&directory).unwrap(), b"keep");
        drop(tx);
        fs::remove_file(directory).unwrap();
    }
}
