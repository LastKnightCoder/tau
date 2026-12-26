use super::capture_exchange::CaptureScope;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use uuid::Uuid;

#[path = "replica_storage_join.rs"]
mod join;

const INVALID: &str = "REPLICA_STORAGE_INVALID";
const IO: &str = "REPLICA_STORAGE_IO";
const FULL: &str = "REPLICA_STORAGE_FULL";
const CLOSED: &str = "REPLICA_STORAGE_CLOSED";
const DAMAGED: &str = "REPLICA_STORAGE_DAMAGED";
const PART: usize = 512 * 1024;
const LIMIT: u64 = 6 * 1024 * 1024 * 1024;
const CACHE: u64 = 512 * 1024 * 1024;
pub(super) fn io(e: std::io::Error) -> String {
    if e.kind() == std::io::ErrorKind::StorageFull {
        FULL
    } else {
        IO
    }
    .into()
}
struct Material {
    file: File,
    path: PathBuf,
    purpose: Purpose,
    size: u64,
    sealed: bool,
    baseline: Option<(String, String)>,
}
impl Drop for Material {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}
#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Purpose {
    Plan,
    Changes,
    Page,
}
struct Lease {
    archive: bool,
    opened: std::time::Instant,
    scope: CaptureScope,
    owner: String,
    directory: PathBuf,
    pages: PathBuf,
    page_usage: Option<(u64, usize)>,
    files: BTreeMap<String, Material>,
}
impl Drop for Lease {
    fn drop(&mut self) {
        self.files.clear();
        let _ = fs::remove_dir_all(&self.directory);
    }
}
#[derive(Default)]
struct Registry {
    leases: BTreeMap<String, Lease>,
    roots: std::collections::HashSet<PathBuf>,
}
fn registry() -> Result<std::sync::MutexGuard<'static, Registry>, String> {
    static REGISTRY: OnceLock<Mutex<Registry>> = OnceLock::new();
    REGISTRY
        .get_or_init(Default::default)
        .lock()
        .map_err(|_| IO.into())
}
#[derive(Deserialize)]
#[serde(tag = "command", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum Session {
    Open {
        scope: CaptureScope,
        task: String,
        protocol: u32,
    },
    Archive {
        scope: CaptureScope,
        task: String,
        protocol: u32,
    },
    Close {
        scope: CaptureScope,
        task: String,
    },
}
impl Session {
    pub(crate) fn scope(&self) -> &CaptureScope {
        match self {
            Self::Open { scope, .. } | Self::Archive { scope, .. } | Self::Close { scope, .. } => {
                scope
            }
        }
    }
}
fn prepare_work(state: &mut Registry, root: &Path) -> Result<PathBuf, String> {
    let work = root.join("work");
    fs::create_dir_all(&work).map_err(io)?;
    // Apple 沙盒根目录可能经 /var 映射，先解析宿主目录，SQLite 仍禁止跟随材料文件的链接。
    let work = work.canonicalize().map_err(io)?;
    if !state.roots.contains(&work) {
        for item in fs::read_dir(&work).map_err(io)? {
            let entry = item.map_err(io)?;
            if entry.file_type().map_err(io)?.is_dir()
                && Uuid::parse_str(&entry.file_name().to_string_lossy()).is_ok()
            {
                fs::remove_dir_all(entry.path()).map_err(io)?;
            }
        }
        state.roots.insert(work.clone());
    }
    Ok(work)
}

// 即使下次选择 OPFS，也要回收上次被强杀留下的规划文件。
pub(crate) fn recover(cache: &Path) -> Result<(), String> {
    let mut state = registry()?;
    for root in [
        cache.join("replica-storage"),
        cache.join("replica-candidates/storage"),
    ] {
        if root.exists() {
            prepare_work(&mut state, &root)?;
        }
    }
    Ok(())
}

pub(crate) fn session(root: &Path, owner: &str, request: Session) -> Result<Value, String> {
    let task = match &request {
        Session::Open { task, .. }
        | Session::Archive { task, .. }
        | Session::Close { task, .. } => task,
    };
    if Uuid::parse_str(task).map_err(|_| INVALID)?.to_string() != *task {
        return Err(INVALID.into());
    }
    let mut state = registry()?;
    let archive = matches!(request, Session::Archive { .. });
    let (scope, task, protocol) = match request {
        Session::Close { scope, task } => {
            state.leases.retain(|_, lease| {
                !(lease.owner == owner
                    && lease.directory.ends_with(&task)
                    && lease.scope.database == scope.database
                    && lease.scope.configuration == scope.configuration)
            });
            return Ok(Value::Null);
        }
        Session::Open {
            scope,
            task,
            protocol,
        }
        | Session::Archive {
            scope,
            task,
            protocol,
        } => (scope, task, protocol),
    };
    let version: Value = serde_json::from_str(include_str!(
        "../../../../../packages/db-schema/schema/replication-version.json"
    ))
    .map_err(|_| INVALID)?;
    if version["protocolEpoch"] != protocol {
        return Err(INVALID.into());
    }
    // 归档只占用独立的临时文件，不占用收发和候选接入的两个名额。
    if (archive && state.leases.values().any(|lease| lease.archive))
        || (!archive && state.leases.values().filter(|lease| !lease.archive).count() >= 2)
        || state.leases.values().any(|lease| {
            lease.directory.ends_with(&task)
                || (lease.archive == archive
                    && lease.scope.database == scope.database
                    && lease.scope.configuration.generation == scope.configuration.generation)
        })
    {
        return Err("REPLICA_STORAGE_BUSY".into());
    }
    let work = prepare_work(&mut state, root)?;
    let identity = serde_json::to_vec(&(
        &scope.database,
        &scope.configuration.source_id,
        &scope.configuration.epoch,
        &scope.configuration.generation,
        protocol,
    ))
    .map_err(|_| INVALID)?;
    let pages = root
        .join("pages")
        .join(format!("{:x}", Sha256::digest(identity)));
    let directory = work.join(&task);
    fs::create_dir(&directory).map_err(io)?;
    let token = Uuid::new_v4().to_string();
    state.leases.insert(
        token.clone(),
        Lease {
            archive,
            opened: std::time::Instant::now(),
            scope,
            owner: owner.into(),
            directory,
            pages,
            page_usage: None,
            files: BTreeMap::new(),
        },
    );
    Ok(json!({"token":token}))
}
#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum Operation {
    Import {
        id: String,
        snapshot: String,
        size: u64,
        hash: String,
    },
    Baseline {
        id: String,
        plan: String,
    },
    JoinDelta {
        id: String,
        plan: String,
        before: String,
    },
    Create {
        purpose: Purpose,
    },
    Read {
        id: String,
        offset: u64,
        length: usize,
    },
    Write {
        id: String,
        offset: u64,
    },
    Truncate {
        id: String,
        size: u64,
    },
    Flush {
        id: String,
    },
    Seal {
        id: String,
        size: u64,
        hash: String,
        slot: Option<String>,
    },
    Dispose {
        id: String,
    },
    Page {
        hash: String,
        limit: u64,
        rollup: bool,
    },
    Clear {
        rollup: bool,
    },
}
fn valid_hash(hash: &str) -> bool {
    hash.len() == 64
        && hash
            .bytes()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
}
fn digest(file: &mut File) -> Result<String, String> {
    file.rewind().map_err(io)?;
    let mut hash = Sha256::new();
    let mut buffer = vec![0; PART];
    loop {
        let len = file.read(&mut buffer).map_err(io)?;
        if len == 0 {
            break;
        }
        hash.update(&buffer[..len]);
    }
    Ok(format!("{:x}", hash.finalize()))
}
pub(crate) fn execute(
    owner: &str,
    token: &str,
    op: Operation,
    bytes: &[u8],
) -> Result<Vec<u8>, String> {
    let mut state = registry()?;
    let lease = state
        .leases
        .get_mut(token)
        .filter(|l| l.owner == owner)
        .ok_or(CLOSED)?;
    if lease.archive
        && !matches!(
            op,
            Operation::Create {
                purpose: Purpose::Plan | Purpose::Changes
            } | Operation::Seal { slot: None, .. }
                | Operation::Read { .. }
                | Operation::Write { .. }
                | Operation::Truncate { .. }
                | Operation::Flush { .. }
                | Operation::Dispose { .. }
        )
    {
        return Err(INVALID.into());
    }
    if bytes.len() > PART
        || (!bytes.is_empty()
            && !matches!(op, Operation::Write { .. } | Operation::JoinDelta { .. }))
    {
        return Err(INVALID.into());
    }
    let used = lease.files.values().map(|f| f.size).sum::<u64>();
    let files = &mut lease.files;
    match op {
        Operation::Import {
            id,
            snapshot,
            size,
            hash,
        } => {
            let m = files.get_mut(&id).ok_or(CLOSED)?;
            if m.purpose != Purpose::Plan
                || m.size != 0
                || !valid_hash(&hash)
                || size < 512
                || size % 512 != 0
            {
                return Err(INVALID.into());
            }
            if size > LIMIT - used {
                return Err(FULL.into());
            }
            // 复制后的校验或头部改写失败时也必须退役句柄，不能留下未计入预算的副本。
            let imported = (|| -> Result<(), String> {
                super::replica_snapshot::import_for_planning(
                    &lease.scope,
                    &snapshot,
                    size,
                    &hash,
                    &mut m.file,
                    &m.path,
                )?;
                if m.file.metadata().map_err(io)?.len() != size || digest(&mut m.file)? != hash {
                    return Err(DAMAGED.into());
                }
                m.file.rewind().map_err(io)?;
                let mut header = [0; 100];
                m.file.read_exact(&mut header).map_err(io)?;
                if &header[..16] != b"SQLite format 3\0" || header[56..60] != [0, 0, 0, 1] {
                    return Err(DAMAGED.into());
                }
                m.file.seek(SeekFrom::Start(18)).map_err(io)?;
                m.file.write_all(&[1, 1]).map_err(io)
            })();
            if let Err(error) = imported {
                files.remove(&id);
                return Err(error);
            }
            m.size = size;
        }
        Operation::Baseline { id, plan } => {
            let source = files
                .get(&plan)
                .filter(|f| f.purpose == Purpose::Plan && !f.sealed && f.size > 0)
                .ok_or(INVALID)?;
            if source.size > LIMIT - used {
                return Err(FULL.into());
            }
            let mut source = File::open(&source.path).map_err(io)?.take(source.size);
            let target = files
                .get_mut(&id)
                .filter(|f| f.purpose == Purpose::Plan && f.size == 0 && !f.sealed)
                .ok_or(INVALID)?;
            let size = source.limit();
            let copied = (|| -> Result<(), String> {
                if std::io::copy(&mut source, &mut target.file).map_err(io)? != size {
                    return Err(DAMAGED.into());
                }
                target.file.sync_data().map_err(io)?;
                target.baseline = Some((plan, digest(&mut target.file)?));
                target.size = size;
                target.sealed = true;
                Ok(())
            })();
            if let Err(error) = copied {
                files.remove(&id);
                return Err(error);
            }
        }
        Operation::JoinDelta { id, plan, before } => {
            if bytes.len() > 48 * 1024 {
                return Err(INVALID.into());
            }
            let tables: Vec<String> = serde_json::from_slice(bytes).map_err(|_| INVALID)?;
            if tables.is_empty()
                || tables.iter().any(|table| {
                    table.is_empty()
                        || !table
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b == b'_')
                        || !(table == "schema_meta"
                            || table.starts_with("replica_")
                            || lease.scope.configuration.tables.contains(table))
                })
            {
                return Err(INVALID.into());
            }
            let original = files.get_mut(&before).ok_or(CLOSED)?;
            let (owner, hash) = original.baseline.as_ref().ok_or(INVALID)?;
            if owner != &plan || !original.sealed || id == plan || id == before {
                return Err(INVALID.into());
            }
            if digest(&mut original.file)? != *hash {
                return Err(DAMAGED.into());
            }
            let before = original.path.clone();
            let plan = files
                .get(&plan)
                .filter(|f| f.purpose == Purpose::Plan && !f.sealed)
                .ok_or(INVALID)?
                .path
                .clone();
            let output = files.get_mut(&id).ok_or(CLOSED)?;
            let result = join::export(&before, &plan, output, &tables, LIMIT - used);
            if result.is_err() {
                files.remove(&id);
            }
            return result;
        }
        Operation::Create { purpose } => {
            if files.len() >= 12 {
                return Err(FULL.into());
            }
            let id = Uuid::new_v4().to_string();
            let path = lease.directory.join(&id);
            let file = OpenOptions::new()
                .create_new(true)
                .read(true)
                .write(true)
                .open(&path)
                .map_err(io)?;
            files.insert(
                id.clone(),
                Material {
                    file,
                    path,
                    purpose,
                    size: 0,
                    sealed: false,
                    baseline: None,
                },
            );
            return Ok(id.into_bytes());
        }
        Operation::Dispose { id } => {
            files.remove(&id);
        }
        Operation::Read { id, offset, length } => {
            let m = files.get_mut(&id).ok_or(CLOSED)?;
            if length == 0
                || length > PART
                || offset.saturating_add(length as u64) > m.size
                || (m.purpose != Purpose::Plan && !m.sealed)
            {
                return Err(INVALID.into());
            }
            m.file.seek(SeekFrom::Start(offset)).map_err(io)?;
            let mut out = vec![0; length];
            m.file.read_exact(&mut out).map_err(|_| DAMAGED)?;
            return Ok(out);
        }
        Operation::Write { id, offset } => {
            let m = files.get_mut(&id).ok_or(CLOSED)?;
            if m.sealed || bytes.is_empty() || (m.purpose != Purpose::Plan && offset != m.size) {
                return Err(INVALID.into());
            }
            let end = offset.checked_add(bytes.len() as u64).ok_or(INVALID)?;
            if end > LIMIT - (used - m.size)
                || (m.purpose == Purpose::Page && end > 128 * 1024 * 1024)
            {
                return Err(FULL.into());
            }
            m.file.seek(SeekFrom::Start(offset)).map_err(io)?;
            if let Err(error) = m.file.write_all(bytes) {
                // 短写后本句柄只能丢弃，不能在残缺前缀上继续封口。
                files.remove(&id);
                return Err(io(error));
            }
            m.size = m.size.max(end);
        }
        Operation::Truncate { id, size } => {
            let m = files.get_mut(&id).ok_or(CLOSED)?;
            if m.purpose != Purpose::Plan || m.sealed {
                return Err(INVALID.into());
            }
            if size > LIMIT - (used - m.size) {
                return Err(FULL.into());
            }
            m.file.set_len(size).map_err(io)?;
            m.size = size;
        }
        Operation::Flush { id } => {
            let m = files.get_mut(&id).ok_or(CLOSED)?;
            m.file.sync_data().map_err(io)?;
            if m.file.metadata().map_err(io)?.len() != m.size {
                return Err(DAMAGED.into());
            }
        }
        Operation::Seal {
            id,
            size,
            hash,
            slot,
        } => {
            let m = files.get_mut(&id).ok_or(CLOSED)?;
            if m.sealed
                || m.purpose == Purpose::Plan
                || !valid_hash(&hash)
                || slot.as_ref().is_some_and(|key| {
                    m.purpose != Purpose::Page || !valid_hash(key) || size > 4 * 1024 * 1024
                })
                || size != m.size
                || m.file.metadata().map_err(io)?.len() != size
            {
                return Err(DAMAGED.into());
            }
            m.file.sync_data().map_err(io)?;
            if digest(&mut m.file)? != hash {
                return Err(DAMAGED.into());
            }
            if m.purpose == Purpose::Page {
                fs::create_dir_all(&lease.pages).map_err(io)?;
                // 大检查点只在首次写入时清点目录，后续替换按原文件长度抵扣。
                let (used, count) = match lease.page_usage {
                    Some(current) => current,
                    None => {
                        let mut total = 0;
                        let mut count = 0;
                        for item in fs::read_dir(&lease.pages).map_err(io)? {
                            let entry = item.map_err(io)?;
                            if !entry.file_type().map_err(io)?.is_file() {
                                continue;
                            }
                            total += entry.metadata().map_err(io)?.len();
                            count += 1;
                        }
                        (total, count)
                    }
                };
                let destination = lease
                    .pages
                    .join(slot.map_or(hash, |key| format!("rollup-{key}")));
                let previous = match fs::metadata(&destination) {
                    Ok(info) => Some(info.len()),
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
                    Err(e) => return Err(io(e)),
                };
                let total = used.saturating_sub(previous.unwrap_or(0)) + size;
                let count = count + usize::from(previous.is_none());
                if total > CACHE || count > 8192 {
                    return Err(FULL.into());
                }
                fs::rename(&m.path, destination).map_err(io)?;
                lease.page_usage = Some((total, count));
            }
            m.sealed = true;
        }
        Operation::Page {
            hash,
            limit,
            rollup,
        } => {
            if !valid_hash(&hash) || files.len() >= 12 {
                return Err(INVALID.into());
            }
            let path = lease.pages.join(if rollup {
                format!("rollup-{hash}")
            } else {
                hash
            });
            let file = match File::open(&path) {
                Ok(f) => f,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
                Err(e) => return Err(io(e)),
            };
            let size = file.metadata().map_err(io)?.len();
            if size == 0 || size > limit.min(128 * 1024 * 1024) || size + used > LIMIT {
                return Err(INVALID.into());
            }
            let id = Uuid::new_v4().to_string();
            files.insert(
                id.clone(),
                Material {
                    file,
                    path: lease.directory.join(&id),
                    purpose: Purpose::Page,
                    size,
                    sealed: true,
                    baseline: None,
                },
            );
            return Ok(format!("{id}/{size}").into_bytes());
        }
        Operation::Clear { rollup } => {
            lease.page_usage = None;
            if lease.pages.exists() {
                for entry in fs::read_dir(&lease.pages).map_err(io)? {
                    let entry = entry.map_err(io)?;
                    let name = entry.file_name();
                    let name = name.to_string_lossy();
                    let selected = if rollup {
                        name.strip_prefix("rollup-").is_some_and(valid_hash)
                    } else {
                        valid_hash(&name)
                    };
                    if selected && entry.file_type().map_err(io)?.is_file() {
                        fs::remove_file(entry.path()).map_err(io)?;
                    }
                }
                let _ = fs::remove_dir(&lease.pages);
            }
        }
    }
    Ok(vec![])
}

pub(crate) fn release_candidate(scope: &CaptureScope) {
    if let Ok(mut state) = registry() {
        state.leases.retain(|_, lease| {
            lease.scope.database != scope.database
                || lease.scope.configuration != scope.configuration
        });
    }
}
pub(crate) fn release_window(owner: &str, destroyed: std::time::Instant) {
    if let Ok(mut state) = registry() {
        state
            .leases
            .retain(|_, lease| lease.owner != owner || lease.opened > destroyed);
    }
}
#[tauri::command]
pub async fn replica_storage(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    payload: Session,
) -> Result<Value, String> {
    use tauri::Manager;
    crate::plugin_transport::window_allowed(&window)?;
    let owner = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        if matches!(payload, Session::Open { .. } | Session::Archive { .. }) {
            let db = super::schema::open_active_replica_database(&app)?;
            if db.database_name() != payload.scope().database {
                return Err("DATABASE_REPLACED".into());
            }
            super::replica_snapshot::validate_generation(&db, payload.scope())?;
            let changed: bool = db
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM library_identity WHERE id=1 AND source_id<>?1)",
                    [&payload.scope().configuration.source_id],
                    |row| row.get(0),
                )
                .map_err(|_| INVALID)?;
            if changed {
                return Err("DATABASE_REPLACED".into());
            }
        }
        session(
            &app.path()
                .app_cache_dir()
                .map_err(|_| IO)?
                .join("replica-storage"),
            &owner,
            payload,
        )
    })
    .await
    .map_err(|_| IO.to_string())?
}

// Android WebResourceRequest 没有请求体，写入只接受有界的请求头分片。令牌与字节均不进入 URL。
pub(crate) fn respond(
    owner: &str,
    request: tauri::http::Request<Vec<u8>>,
) -> tauri::http::Response<Vec<u8>> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use tauri::http::{Method, Response};
    let response = Response::builder()
        .header("Access-Control-Allow-Origin", "*")
        .header("Access-Control-Allow-Methods", "POST, OPTIONS")
        .header(
            "Access-Control-Allow-Headers",
            "x-tau-plan,x-tau-data,content-type",
        )
        .header("Access-Control-Max-Age", "600")
        .header("Cache-Control", "no-store")
        .header("Content-Type", "application/octet-stream");
    if request.method() == Method::OPTIONS {
        return response.status(204).body(Vec::new()).unwrap();
    }
    let result = (|| -> Result<Vec<u8>, String> {
        if request.method() != Method::POST || owner != "main" {
            return Err(INVALID.into());
        }
        let header = request
            .headers()
            .get("x-tau-plan")
            .ok_or(INVALID)?
            .as_bytes();
        if header.len() > 1024 {
            return Err(INVALID.into());
        }
        let (token, op): (String, Operation) =
            serde_json::from_slice(header).map_err(|_| INVALID)?;
        let decoded;
        let bytes = if let Some(data) = request.headers().get("x-tau-data") {
            if data.len() > 65536 || !request.body().is_empty() {
                return Err(INVALID.into());
            }
            decoded = STANDARD.decode(data).map_err(|_| INVALID)?;
            decoded.as_slice()
        } else {
            request.body().as_slice()
        };
        execute(owner, &token, op, bytes)
    })();
    match result {
        Ok(bytes) => response.status(200).body(bytes).unwrap(),
        Err(error) => response.status(409).body(error.into_bytes()).unwrap(),
    }
}

#[cfg(test)]
#[path = "replica_storage_validation.rs"]
pub(crate) mod validation;
