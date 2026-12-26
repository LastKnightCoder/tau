use super::{owns, pin_reader, CaptureScope, OpenRequest, ReleaseRequest, SnapshotPurpose};
use ring::digest::{self, SHA256};
use rusqlite::{ffi, Connection, OpenFlags};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

const STALE: &str = "REPLICA_PAGES_STALE";
const INVALID: &str = "REPLICA_PAGES_INVALID";
const TTL: Duration = Duration::from_secs(120);
static READERS: Mutex<BTreeMap<String, Arc<Lease>>> = Mutex::new(BTreeMap::new());

thread_local! {
    static OPENING_READER: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

// sqlite_dbpage 本身支持写入，业务、插件和诊断连接都不能注册这个模块。
pub(crate) unsafe extern "C" fn restrict_dbpage(
    db: *mut ffi::sqlite3,
    _: *mut *mut std::ffi::c_char,
    _: *const ffi::sqlite3_api_routines,
) -> i32 {
    if OPENING_READER.get() && ffi::sqlite3_db_readonly(db, c"main".as_ptr()) == 1 {
        return ffi::SQLITE_OK;
    }
    ffi::sqlite3_create_module_v2(
        db,
        c"sqlite_dbpage".as_ptr(),
        std::ptr::null(),
        std::ptr::null_mut(),
        None,
    )
}

// SQLite 在 C 中按 WAL 头访问这个不透明结构。
#[repr(align(8))]
pub(super) struct WalPosition(ffi::sqlite3_snapshot);

impl WalPosition {
    pub(super) fn get(tx: &Connection) -> Result<Option<Self>, String> {
        if tx.is_autocommit() {
            return Ok(None);
        }
        unsafe {
            let mut raw = std::ptr::null_mut();
            match ffi::sqlite3_snapshot_get(tx.handle(), c"main".as_ptr(), &mut raw) {
                ffi::SQLITE_OK => {
                    let value = *raw;
                    ffi::sqlite3_snapshot_free(raw);
                    Ok(Some(WalPosition(value)))
                }
                ffi::SQLITE_ERROR => Ok(None),
                _ => Err(STALE.into()),
            }
        }
    }

    pub(super) fn reopen(&mut self, tx: &rusqlite::Transaction<'_>) -> Result<(), String> {
        let status =
            unsafe { ffi::sqlite3_snapshot_open(tx.handle(), c"main".as_ptr(), &mut self.0) };
        if status != ffi::SQLITE_OK {
            return Err(page_error(status));
        }
        Ok(())
    }
}

struct Lease {
    scope: CaptureScope,
    owner: String,
    stamp: String,
    receive: bool,
    reader: Mutex<Option<Reader>>,
}

struct Reader {
    connection: Connection,
    last: Instant,
    page_size: usize,
    pages: u32,
    version: i64,
    snapshot: Option<WalPosition>,
    verified_base: Option<Arc<Vec<[u8; 32]>>>,
}

// 注册表只管理归属和生命周期。SQLite 读事务按租约串行，不占用其他库的锁。
fn lookup(id: &str) -> Result<Option<Arc<Lease>>, String> {
    Ok(READERS.lock().map_err(|_| STALE)?.get(id).cloned())
}

impl Lease {
    fn active(&self, ttl: Duration) -> bool {
        match self.reader.try_lock() {
            Ok(reader) => reader.as_ref().is_some_and(|r| r.last.elapsed() < ttl),
            Err(std::sync::TryLockError::WouldBlock) => true,
            Err(std::sync::TryLockError::Poisoned(_)) => false,
        }
    }
    fn read<T>(
        &self,
        id: &str,
        run: impl FnOnce(&mut Reader) -> Result<T, String>,
    ) -> Result<T, String> {
        let mut guard = self.reader.lock().map_err(|_| STALE)?;
        let reader = guard.as_mut().ok_or(STALE)?;
        if reader.last.elapsed() >= TTL {
            guard.take();
            drop(guard);
            READERS.lock().map_err(|_| STALE)?.remove(id);
            return Err(STALE.into());
        }
        run(reader)
    }
}

// 空 WAL 没有可重开的历史位置。只能用已通过完整回执验证的逐页摘要恢复该租约的原始页。
pub(super) fn bind_verified_base(id: &str, stamp: &str, hashes: Arc<Vec<[u8; 32]>>) {
    let Ok(Some(lease)) = lookup(id) else {
        return;
    };
    if lease.receive && lease.stamp == stamp {
        let _ = lease.read(id, |reader| {
            if reader.pages as usize == hashes.len() {
                reader.verified_base = Some(hashes);
            }
            Ok(())
        });
    }
}

// 多次保存同一核验前缀时只复用原租约已完整读取的页摘要，独立读者也必须未见提交。
pub(super) fn unchanged_hashes(id: &str, stamp: &str, count: u32) -> Option<Arc<Vec<[u8; 32]>>> {
    let lease = lookup(id).ok()??;
    if !lease.receive || lease.stamp != stamp {
        return None;
    }
    lease
        .read(id, |reader| {
            if reader.pages != count || version(&reader.connection)? != reader.version {
                return Err(STALE.into());
            }
            Ok(reader.verified_base.clone())
        })
        .ok()?
}

pub(super) fn unchanged_base(stamp: &str) -> bool {
    let candidates: Vec<_> = match READERS.try_lock() {
        Ok(readers) => readers
            .values()
            .filter(|lease| lease.stamp == stamp)
            .cloned()
            .collect(),
        Err(_) => return false,
    };
    candidates.iter().any(|lease| {
        lease.reader.try_lock().is_ok_and(|slot| {
            slot.as_ref().is_some_and(|r| {
                r.snapshot.is_none()
                    && r.verified_base.is_some()
                    && r.last.elapsed() < TTL
                    && version(&r.connection).ok() == Some(r.version)
            })
        })
    })
}

fn verified_base_pages(
    tx: &rusqlite::Transaction<'_>,
    size: usize,
    hashes: &[[u8; 32]],
    numbers: impl ExactSizeIterator<Item = u32>,
) -> Result<Vec<u8>, String> {
    // 借用当前只读连接的 VFS 句柄，另开并关闭同名文件会干扰 SQLite 的进程级锁。
    let mut file: *mut ffi::sqlite3_file = std::ptr::null_mut();
    let read = unsafe {
        let status = ffi::sqlite3_file_control(
            tx.handle(),
            c"main".as_ptr(),
            ffi::SQLITE_FCNTL_FILE_POINTER,
            (&mut file as *mut *mut ffi::sqlite3_file).cast(),
        );
        if status != ffi::SQLITE_OK {
            return Err(STALE.into());
        }
        file.as_ref()
            .and_then(|f| f.pMethods.as_ref())
            .and_then(|m| m.xRead)
            .ok_or(STALE)?
    };
    let mut result = vec![0; numbers.len() * size];
    for (number, bytes) in numbers.zip(result.chunks_exact_mut(size)) {
        let index = number.checked_sub(1).ok_or(INVALID)? as usize;
        let expected = hashes.get(index).ok_or(STALE)?;
        let offset = index as i64 * size as i64;
        // 只读当前事务持有的文件，检查点已覆盖或读到不完整页面时丢弃整批。
        let status = unsafe { read(file, bytes.as_mut_ptr().cast(), size as i32, offset) };
        if status != ffi::SQLITE_OK || digest::digest(&SHA256, bytes).as_ref() != expected {
            return Err(STALE.into());
        }
    }
    Ok(result)
}

fn page_error(code: i32) -> String {
    match code {
        ffi::SQLITE_ERROR_SNAPSHOT | ffi::SQLITE_BUSY_SNAPSHOT => STALE.into(),
        _ => {
            crate::logger::warn(format!("[replica:pages] step=read sqliteCode={code}"));
            format!("REPLICA_PAGES_IO:{code}")
        }
    }
}

fn read_error(error: rusqlite::Error) -> String {
    page_error(
        error
            .sqlite_error()
            .map_or(ffi::SQLITE_ERROR, |e| e.extended_code),
    )
}

pub(super) fn version(db: &Connection) -> Result<i64, String> {
    db.pragma_query_value(None, "data_version", |row| row.get(0))
        .map_err(read_error)
}

impl Reader {
    fn read(&mut self, first: u32, count: u32) -> Result<Vec<u8>, String> {
        if first == 0
            || first > self.pages
            || count > self.pages - first + 1
            || u64::from(count) * self.page_size as u64 > 256 * 1024
        {
            return Err(INVALID.into());
        }
        self.read_numbers(first..first + count)
    }

    fn read_numbers(
        &mut self,
        numbers: impl ExactSizeIterator<Item = u32>,
    ) -> Result<Vec<u8>, String> {
        let count = numbers.len();
        if count > 256 * 1024 / self.page_size {
            return Err(INVALID.into());
        }
        let tx = self
            .connection
            .unchecked_transaction()
            .map_err(read_error)?;
        // 只保留 WAL 位置。检查点覆盖历史版本时停止，绝不拼接另一版本的页。
        if let Some(snapshot) = &mut self.snapshot {
            snapshot.reopen(&tx)?;
        } else {
            tx.query_row("SELECT 1 FROM sqlite_schema LIMIT 1", [], |_| Ok(()))
                .map_err(read_error)?;
            if version(&tx)? != self.version {
                let hashes = self.verified_base.as_deref().ok_or(STALE)?;
                let bytes = verified_base_pages(&tx, self.page_size, hashes, numbers)?;
                self.last = Instant::now();
                return Ok(bytes);
            }
        }
        // 所有散页在同一个已固定版本的短事务中读取，不能拼接不同快照。
        let mut result = Vec::with_capacity(count * self.page_size);
        visit_numbers(&tx, self.page_size, numbers, |_, page| {
            result.extend_from_slice(page)
        })?;
        self.last = Instant::now();
        Ok(result)
    }
}

// 核验只需要页摘要，直接消费 pager 返回的页，避免每段再分配和复制整块。
pub(in crate::database) fn visit_pages(
    tx: &Connection,
    page_size: usize,
    first: u32,
    count: u32,
    visit: impl FnMut(u32, &[u8]),
) -> Result<(), String> {
    visit_numbers(tx, page_size, first..first + count, visit)
}

pub(super) fn visit_numbers(
    tx: &Connection,
    page_size: usize,
    numbers: impl Iterator<Item = u32>,
    mut visit: impl FnMut(u32, &[u8]),
) -> Result<(), String> {
    let mut query = tx
        .prepare_cached("SELECT data FROM sqlite_dbpage('main') WHERE pgno=?1")
        .map_err(read_error)?;
    for number in numbers {
        let valid = query
            .query_row([number], |row| {
                let page = row.get_ref(0)?.as_blob()?;
                if page.len() != page_size {
                    return Ok(false);
                }
                visit(number, page);
                Ok(true)
            })
            .map_err(read_error)?;
        if !valid {
            return Err(INVALID.into());
        }
    }
    Ok(())
}

pub(super) fn check_receipt(
    owner: &str,
    scope: &CaptureScope,
    id: &str,
    initial: Option<&str>,
    capture_commit: bool,
) -> Result<bool, String> {
    let lease = lookup(id)?.ok_or(STALE)?;
    if initial.is_none() && !lease.receive && !capture_commit {
        return Err(INVALID.into());
    }
    if lease.owner != owner
        || !owns(&lease.scope, scope)
        || initial.is_some_and(|expected| expected != lease.stamp)
    {
        return Err(STALE.into());
    }
    lease.read(id, |_| Ok(!lease.receive))
}

pub(in crate::database) fn open_reader(active: &Connection) -> Result<Connection, String> {
    let path = active.path().ok_or(INVALID)?;
    OPENING_READER.set(true);
    let connection = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_PRIVATE_CACHE,
    );
    OPENING_READER.set(false);
    let connection = connection.map_err(|_| INVALID)?;
    connection
        .execute_batch("PRAGMA query_only=ON;PRAGMA cache_size=-2048;PRAGMA busy_timeout=250")
        .map_err(|_| INVALID)?;
    Ok(connection)
}

pub(crate) fn open(
    active: impl std::ops::Deref<Target = crate::database::main_connection::MainConnection>,
    request: &OpenRequest,
    owner: &str,
) -> Result<Value, String> {
    let connection = open_reader(&active)?;
    let (tx, stamp) = pin_reader(&active, &connection, &request.scope)?;
    let page_size: usize = tx
        .pragma_query_value(None, "page_size", |row| row.get(0))
        .map_err(|_| INVALID)?;
    if !page_size.is_power_of_two() || !(512..=65536).contains(&page_size) {
        return Err(INVALID.into());
    }
    // 连续编辑时，过早的自动检查点会使分页租约反复失效。仅调整当前连接的默认阈值。
    let threshold = (16 * 1024 * 1024 / page_size).min(4096);
    if threshold > 1000
        && matches!(
            active.pragma_query_value(None, "wal_autocheckpoint", |row| row.get::<_, usize>(0)),
            Ok(1000)
        )
    {
        let _ = active.query_row(
            &format!("PRAGMA wal_autocheckpoint={threshold}"),
            [],
            |row| row.get::<_, usize>(0),
        );
    }
    drop(active);
    match request.purpose {
        SnapshotPurpose::Capture => {
            crate::database::capture::verify_configuration(&tx, &request.scope.configuration)?
        }
        SnapshotPurpose::Receive => {
            crate::database::replica_exchange::validate_transport(&tx, &request.scope, true)?
        }
        _ => return Err(INVALID.into()),
    }
    let version = version(&tx)?;
    let pages: u32 = tx
        .pragma_query_value(None, "page_count", |row| row.get(0))
        .map_err(|_| INVALID)?;
    if pages == 0 || pages == u32::MAX {
        return Err(INVALID.into());
    }
    // 无 WAL 帧时 SQLite 不提供历史位置，后续每次在同一连接读事务中复核版本。
    let snapshot = WalPosition::get(&tx)?;
    drop(tx);
    let id = uuid::Uuid::new_v4().to_string();
    release_matching(|_, lease| Ok(!lease.active(TTL)))?;
    let mut readers = READERS.lock().map_err(|_| STALE)?;
    if readers.len() >= 4 {
        return Err("REPLICA_SNAPSHOT_CAPACITY".into());
    }
    static REAPER: OnceLock<Result<(), String>> = OnceLock::new();
    REAPER
        .get_or_init(|| {
            std::thread::Builder::new()
                .name("replica-page-expiry".into())
                .spawn(|| loop {
                    std::thread::sleep(TTL / 2);
                    if release_matching(|_, lease| Ok(!lease.active(TTL))).is_err() {
                        break;
                    }
                })
                .map(|_| ())
                .map_err(|_| STALE.to_owned())
        })
        .clone()?;
    readers.insert(
        id.clone(),
        Arc::new(Lease {
            scope: request.scope.clone(),
            owner: owner.to_owned(),
            stamp: stamp.clone(),
            receive: matches!(request.purpose, SnapshotPurpose::Receive),
            reader: Mutex::new(Some(Reader {
                connection,
                page_size,
                pages,
                version,
                snapshot,
                verified_base: None,
                last: Instant::now(),
            })),
        }),
    );
    Ok(
        json!({"status":"pages","scatter":true,"id":id,"stamp":stamp,"pageSize":page_size,"pages":pages}),
    )
}

#[derive(serde::Deserialize)]
#[serde(untagged)]
pub(crate) enum PageRequest {
    Range(String, u32, u32),
    Scatter(String, Vec<u32>),
}

pub(crate) fn read_request(owner: &str, request: PageRequest) -> Result<Vec<u8>, String> {
    let (id, numbers) = match request {
        PageRequest::Range(id, first, count) => return read(owner, &id, first, count),
        PageRequest::Scatter(id, numbers) => (id, numbers),
    };
    with_reader(owner, &id, |reader| {
        if numbers.is_empty()
            || numbers.len() > 128
            || numbers.iter().any(|n| *n == 0 || *n > reader.pages)
        {
            return Err(INVALID.into());
        }
        reader.read_numbers(numbers.into_iter())
    })
}

pub(crate) fn read(owner: &str, id: &str, first: u32, count: u32) -> Result<Vec<u8>, String> {
    with_reader(owner, id, |reader| reader.read(first, count))
}

fn with_reader(
    owner: &str,
    id: &str,
    f: impl FnOnce(&mut Reader) -> Result<Vec<u8>, String>,
) -> Result<Vec<u8>, String> {
    let lease = lookup(id)?.ok_or(STALE)?;
    if lease.owner != owner {
        return Err(INVALID.into());
    }
    lease.read(id, f)
}

#[cfg(test)]
pub(super) fn during_read(id: &str, f: impl FnOnce()) {
    with_reader("main", id, |_| {
        f();
        Ok(Vec::new())
    })
    .unwrap();
}

#[cfg(test)]
pub(super) fn expire(id: &str) {
    lookup(id)
        .unwrap()
        .unwrap()
        .reader
        .lock()
        .unwrap()
        .as_mut()
        .unwrap()
        .last -= TTL;
}

#[cfg(test)]
pub(super) fn active_count() -> usize {
    READERS.lock().unwrap().len()
}

// 先撤回入口，再在注册表外排空该租约。已取得句柄但尚未开始的读请求不能复活已释放的连接。
fn release_matching(select: impl Fn(&str, &Lease) -> Result<bool, String>) -> Result<(), String> {
    let released: Vec<_> = {
        let mut readers = READERS.lock().map_err(|_| STALE)?;
        let mut ids = Vec::new();
        for (id, lease) in readers.iter() {
            if select(id, lease)? {
                ids.push(id.clone());
            }
        }
        ids.into_iter()
            .filter_map(|id| readers.remove(&id))
            .collect()
    };
    for lease in released {
        lease
            .reader
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
    }
    Ok(())
}

pub(super) fn release(request: &ReleaseRequest) -> Result<(), String> {
    release_matching(|id, lease| {
        if let Some(expected) = &request.id {
            if expected != id {
                return Ok(false);
            }
            if !owns(&lease.scope, &request.scope) {
                return Err(INVALID.into());
            }
            return Ok(true);
        }
        Ok(owns(&lease.scope, &request.scope))
    })
}

// 页观察能跨轮复用，只有近期确实取过页的规划才需要后台让行。
pub(crate) fn planning(database: &str, generation: &str) -> bool {
    READERS.try_lock().map_or(true, |readers| {
        readers.values().any(|lease| {
            lease.scope.database == database
                && lease.scope.configuration.generation == generation
                && lease.active(Duration::from_secs(2))
        })
    })
}

pub(crate) fn receiving(database: &str) -> bool {
    READERS.try_lock().map_or(true, |readers| {
        readers
            .values()
            .any(|lease| lease.scope.database == database && lease.receive && lease.active(TTL))
    })
}

pub(crate) fn release_database(database: &str) {
    let _ = release_matching(|_, lease| Ok(lease.scope.database == database));
}

pub(crate) fn release_window(owner: &str) {
    let _ = release_matching(|_, lease| Ok(lease.owner == owner));
}

pub(crate) fn respond(
    owner: &str,
    request: tauri::http::Request<Vec<u8>>,
    validate_upgrade: impl FnOnce(&CaptureScope) -> Result<(), String>,
) -> tauri::http::Response<Vec<u8>> {
    use tauri::http::{Method, Response};
    let response = Response::builder()
        .header("Access-Control-Allow-Origin", "*")
        .header("Access-Control-Allow-Methods", "GET, OPTIONS")
        .header("Access-Control-Allow-Headers", "x-tau-pages")
        .header("Access-Control-Max-Age", "600")
        .header("Cache-Control", "no-store")
        .header("Content-Type", "application/octet-stream");
    if request.method() == Method::OPTIONS {
        return response.status(204).body(Vec::new()).unwrap();
    }
    let result = (|| -> Result<Vec<u8>, String> {
        if request.method() != Method::GET || owner != "main" {
            return Err(INVALID.into());
        }
        let header = request
            .headers()
            .get("x-tau-pages")
            .ok_or(INVALID)?
            .as_bytes();
        if header.len() > 2048 {
            return Err(INVALID.into());
        }
        if header.first() == Some(&b'{') {
            let chunk = serde_json::from_slice(header).map_err(|_| INVALID)?;
            return super::read_upgrade_chunk(chunk, validate_upgrade).map_err(|error| {
                if error == super::FULL {
                    error
                } else {
                    STALE.into()
                }
            });
        }
        read_request(owner, serde_json::from_slice(header).map_err(|_| INVALID)?)
    })();
    match result {
        Ok(bytes) => response.status(200).body(bytes).unwrap(),
        Err(error) => {
            let status = match error.as_str() {
                super::FULL => 507,
                STALE => 409,
                INVALID => 400,
                _ => 500,
            };
            response.status(status).body(error.into_bytes()).unwrap()
        }
    }
}
