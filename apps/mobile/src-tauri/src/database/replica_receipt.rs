use super::{pages, pin_reader, replica_commit, CaptureScope};
use crate::database::{main_connection::MainConnection, replica_exchange, schema};
use ring::digest::{self, SHA256};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs,
    io::{Read, Write},
    ops::Deref,
    path::{Path, PathBuf},
};
use tauri::{AppHandle, Manager, WebviewWindow};

#[path = "replica_receipt_install.rs"]
mod install;
#[path = "replica_receipt_upgrade.rs"]
mod upgrade;
pub(crate) use install::Install;
pub(crate) use upgrade::{upgrade_columns, UpgradeProof};
#[path = "replica_receipt_history.rs"]
mod history;
#[path = "replica_receipt_tail.rs"]
pub(crate) mod tail;
#[path = "replica_receipt_pages.rs"]
mod verified;
#[path = "replica_commit_wal.rs"]
pub(crate) mod wal;
pub(crate) use verified::FirstCommit;

const INVALID: &str = "REPLICA_RECEIPT_INVALID";
const STALE: &str = "REPLICA_PAGES_STALE";
const LIMIT: usize = 512 * 1024;
// 仅在核验语义或摘要格式与旧回执不兼容时递增，普通发版可复用已核验的映像。
const VERIFICATION_VERSION: u32 = 3;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CommitReceipt {
    id: String,
    context: String,
    material: String,
}

impl CommitReceipt {
    fn revision(&self, capture_commit: bool) -> Result<String, String> {
        if self.material.len() > LIMIT {
            return Err(INVALID.into());
        }
        let proof: Value = serde_json::from_str(&self.material).map_err(|_| INVALID)?;
        let revision = match (&proof["revision"], &proof["factRevision"]) {
            (Value::String(revision), Value::Null) if proof.get("replayRequired").is_none() => {
                revision
            }
            (Value::Null, Value::String(revision)) if proof["replayRequired"].is_boolean() => {
                revision
            }
            _ => return Err(INVALID.into()),
        };
        if !proof["admissions"].is_boolean() || !proof["excluded"].is_array() {
            return Err(INVALID.into());
        }
        if capture_commit && !proof["factRevision"].is_string() {
            return Err(INVALID.into());
        }
        Ok(revision.clone())
    }

    // 提交已成功。回执损坏、并发写入或磁盘故障只能使缓存失效，不能反转提交结果。
    pub(crate) fn persist<D: Deref<Target = MainConnection>>(
        self,
        scope: CaptureScope,
        expected: &str,
        owner: &str,
        directory: &Path,
        acquire: impl Fn() -> Result<D, String>,
    ) -> Result<Value, String> {
        self.persist_verified(scope, expected, owner, directory, acquire, false)
    }

    pub(crate) fn persist_capture<D: Deref<Target = MainConnection>>(
        self,
        scope: CaptureScope,
        expected: &str,
        owner: &str,
        directory: &Path,
        acquire: impl Fn() -> Result<D, String>,
    ) -> Result<Value, String> {
        self.persist_verified(scope, expected, owner, directory, acquire, true)
    }

    fn persist_verified<D: Deref<Target = MainConnection>>(
        self,
        scope: CaptureScope,
        expected: &str,
        owner: &str,
        directory: &Path,
        acquire: impl Fn() -> Result<D, String>,
        capture_commit: bool,
    ) -> Result<Value, String> {
        let revision = self.revision(capture_commit)?;
        run_once(
            Request {
                scope,
                id: self.id,
                expected: expected.into(),
                context: self.context,
                save: Some(self.material),
                partial: false,
                blocked: false,
            },
            owner,
            directory,
            || {
                let db = acquire()?;
                let current: i64 = db
                    .query_row(
                        "SELECT revision FROM replica_state WHERE id='main'",
                        [],
                        |row| row.get(0),
                    )
                    .map_err(|_| STALE)?;
                if current.to_string() != revision {
                    return Err(STALE.into());
                }
                Ok(db)
            },
            if capture_commit {
                ReceiptMode::CaptureCommit
            } else {
                ReceiptMode::ReceiveCommit
            },
            None,
        )
    }
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    pub(super) scope: CaptureScope,
    pub(super) id: String,
    pub(super) expected: String,
    pub(super) context: String,
    pub(super) save: Option<String>,
    #[serde(default)]
    pub(super) partial: bool,
    #[serde(default)]
    pub(super) blocked: bool,
}

#[derive(PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Receipt {
    context: String,
    digest: String,
    material: String,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct CapturePrefix {
    capture_through: i64,
    proof: String,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct AuditPrefix {
    through: i64,
    prefix: String,
}

pub(super) use crate::database::common::digest_hex as hex;

pub(crate) fn directory(app: &AppHandle) -> Result<PathBuf, String> {
    let directory = app
        .path()
        .app_local_data_dir()
        .map_err(|_| INVALID)?
        .join("replica-verification");
    // 旧回执和页差同目录迁移，仍按原版本完整核验。缓存已回收时重新签发。
    if !directory.exists() {
        if let Ok(cache) = app.path().app_cache_dir() {
            let old = cache.join("replica-verification");
            if old.is_dir() {
                fs::create_dir_all(directory.parent().ok_or(INVALID)?).map_err(|_| INVALID)?;
                if fs::rename(old, &directory).is_err() && !directory.exists() {
                    eprintln!("replica-verification: migration failed");
                }
            }
        }
    }
    Ok(directory)
}

fn receipt_key(scope: &CaptureScope) -> Result<String, String> {
    let bytes = serde_json::to_vec(scope).map_err(|_| INVALID)?;
    Ok(hex(digest::digest(&SHA256, &bytes)))
}

fn load(path: &Path) -> Option<Receipt> {
    let file = fs::File::open(path).ok()?;
    let mut bytes = Vec::new();
    file.take((LIMIT * 2 + 1) as u64)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() > LIMIT * 2 {
        return None;
    }
    let receipt: Receipt = serde_json::from_slice(&bytes).ok()?;
    (receipt.digest.len() == 64 && receipt.material.len() <= LIMIT).then_some(receipt)
}

// Android 的 std::fs::File::try_lock 返回 Unsupported，写入和回收须共用同一种排他锁。
pub(crate) fn lock_temporary(file: &fs::File) -> bool {
    #[cfg(target_os = "android")]
    {
        rustix::fs::flock(file, rustix::fs::FlockOperation::NonBlockingLockExclusive).is_ok()
    }
    #[cfg(not(target_os = "android"))]
    file.try_lock().is_ok()
}

// 强杀可能留下尚未改名的临时文件。只回收本目录的旧写入，绝不触碰已发布的回执、前缀和页差。
fn clean_interrupted_writes(directory: &Path) {
    static CLEAN: std::sync::Once = std::sync::Once::new();
    CLEAN.call_once(|| {
        let Ok(files) = fs::read_dir(directory) else {
            return;
        };
        for entry in files.flatten() {
            let path = entry.path();
            let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
                continue;
            };
            if stem.len() != 64 || !stem.bytes().all(|c| c.is_ascii_hexdigit()) {
                continue;
            }
            let Some(extension) = path.extension().and_then(|s| s.to_str()) else {
                continue;
            };
            if extension.len() != 36
                || uuid::Uuid::parse_str(extension).is_err()
                || !entry.file_type().is_ok_and(|kind| kind.is_file())
            {
                continue;
            }
            if let Ok(file) = fs::File::open(&path) {
                if lock_temporary(&file) {
                    let _ = fs::remove_file(&path);
                }
            }
        }
    });
}

fn save(path: &Path, receipt: &Receipt) -> Result<(), String> {
    fs::create_dir_all(path.parent().ok_or(INVALID)?).map_err(|_| INVALID)?;
    let temporary = path.with_extension(uuid::Uuid::new_v4().to_string());
    let mut options = fs::OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&temporary).map_err(|_| INVALID)?;
    let result = (|| {
        if !lock_temporary(&file) {
            return Err(INVALID.into());
        }
        let bytes = serde_json::to_vec(receipt).map_err(|_| INVALID)?;
        if bytes.len() > LIMIT * 2 {
            return Err(INVALID.into());
        }
        file.write_all(&bytes).map_err(|_| INVALID)?;
        file.sync_all().map_err(|_| INVALID)?;
        fs::rename(&temporary, path).map_err(|_| INVALID.to_owned())
    })();
    if result.is_err() {
        let _ = fs::remove_file(temporary);
    }
    result
}

fn prepare_file(path: &Path, receipt: &Receipt) -> Result<(), String> {
    save(path, receipt)?;
    #[cfg(unix)]
    fs::File::open(path.parent().ok_or(INVALID)?)
        .and_then(|dir| dir.sync_all())
        .map_err(|_| INVALID)?;
    Ok(())
}

// 路径相同不能证明两个连接仍然指向同一文件。
fn verify_file(db: &rusqlite::Connection) -> Result<(), String> {
    use rusqlite::ffi;
    let mut moved = 0i32;
    let status = unsafe {
        ffi::sqlite3_file_control(
            db.handle(),
            c"main".as_ptr(),
            ffi::SQLITE_FCNTL_HAS_MOVED,
            (&mut moved as *mut i32).cast(),
        )
    };
    if status != ffi::SQLITE_OK || moved != 0 {
        return Err(STALE.into());
    }
    Ok(())
}

pub(crate) fn run<D: Deref<Target = MainConnection>>(
    request: Request,
    owner: &str,
    directory: &Path,
    acquire: impl Fn() -> Result<D, String>,
) -> Result<Value, String> {
    if request.save.is_some() || request.partial || request.blocked {
        return run_once(
            request,
            owner,
            directory,
            acquire,
            ReceiptMode::Background,
            None,
        );
    }
    let anchor = directory.join(receipt_key(&request.scope)?);
    let pending = install::candidate(&**acquire()?, &anchor);
    if let Some(pending) = pending {
        let restored = run_once(
            request.clone(),
            owner,
            directory,
            &acquire,
            ReceiptMode::Background,
            Some(pending),
        )?;
        if restored["status"] == "hit" {
            return Ok(restored);
        }
    }
    let original = run_once(
        request.clone(),
        owner,
        directory,
        &acquire,
        ReceiptMode::Background,
        None,
    )?;
    if original["status"] != "miss" {
        return Ok(original);
    }
    let key = receipt_key(&request.scope)?;
    let context = receipt_context("tau-page-receipt", &key, &request.context)?;
    for (receipt, steps) in history::candidates(&directory.join(&key), &context) {
        let mut result = run_once(
            request.clone(),
            owner,
            directory,
            &acquire,
            ReceiptMode::Background,
            Some(receipt),
        )?;
        if result["status"] == "hit" {
            result["checkpointSteps"] = json!(steps);
            return Ok(result);
        }
    }
    Ok(original)
}

fn root(receipt: &Receipt, size: usize, count: u32) -> digest::Context {
    let mut hash = digest::Context::new(&SHA256);
    hash.update(receipt.context.as_bytes());
    hash.update(&(receipt.material.len() as u64).to_le_bytes());
    hash.update(receipt.material.as_bytes());
    hash.update(&(size as u32).to_le_bytes());
    hash.update(&count.to_le_bytes());
    hash
}

fn receipt_context(domain: &str, key: &str, context: &str) -> Result<String, String> {
    Ok(hex(digest::digest(
        &SHA256,
        &serde_json::to_vec(&(domain, VERIFICATION_VERSION, key, context)).map_err(|_| INVALID)?,
    )))
}

enum ReceiptMode {
    Background,
    ReceiveCommit,
    CaptureCommit,
    UpgradeCommit,
}

// 小提交只同步完成有界的取证。缺少大库页索引时由宿主合并到已有的空闲补签队列。
fn inline_scan_allowed(size: usize, count: u32) -> bool {
    size.saturating_mul(count as usize) <= 4 * 1024 * 1024
}

fn run_once<D: Deref<Target = MainConnection>>(
    request: Request,
    owner: &str,
    directory: &Path,
    acquire: impl Fn() -> Result<D, String>,
    mode: ReceiptMode,
    recovered: Option<Receipt>,
) -> Result<Value, String> {
    let upgraded = matches!(mode, ReceiptMode::UpgradeCommit);
    let capture_commit = upgraded || matches!(mode, ReceiptMode::CaptureCommit);
    let saving = request.save.is_some();
    let check = || {
        // 升级回执只从原生已提交的变化流生成。独立读连接与首尾水位替代 WebView 页租约。
        if upgraded {
            return Ok(true);
        }
        pages::check_receipt(
            owner,
            &request.scope,
            &request.id,
            ((!saving && !request.blocked) || request.partial).then_some(request.expected.as_str()),
            capture_commit,
        )
    };
    let capture = check()? || capture_commit;
    clean_interrupted_writes(directory);
    if request.context.is_empty() || request.context.len() > 4096 {
        return Err(INVALID.into());
    }
    let key = receipt_key(&request.scope)?;
    let anchor = directory.join(&key);
    let progress = anchor.with_extension("audit");
    let failure = anchor.with_extension("blocked");
    let path = if request.blocked {
        if capture
            || request.partial
            || !matches!(
                request.save.as_deref(),
                None | Some(
                    "" | "REPLICA_CONTENT_HISTORY_HASH_MISMATCH"
                        | "REPLICA_CONTENT_LEGACY_PROOF_MISSING"
                )
            )
        {
            return Err(INVALID.into());
        }
        &failure
    } else if request.partial {
        &progress
    } else {
        &anchor
    };
    // 前缀使用单独的摘要域，永远不能当作已核验的事实回执。
    let domain = if request.blocked {
        "tau-history-block-1"
    } else if request.partial {
        "tau-page-audit-1"
    } else {
        "tau-page-receipt"
    };
    let context = receipt_context(domain, &key, &request.context)?;
    let displaced = recovered.as_ref().map(|_| load(path));
    let mut receipt = match request.save {
        Some(material) if material.len() <= LIMIT => Receipt {
            context,
            digest: String::new(),
            material,
        },
        Some(_) => return Err(INVALID.into()),
        None => match recovered.or_else(|| load(path)) {
            Some(receipt) if receipt.context == context => receipt,
            Some(_) => {
                return Ok(json!({"status":"miss","bytes":0,"reason":"receipt-context-changed"}))
            }
            None => {
                return Ok(
                    json!({"status":"miss","bytes":0,"reason":if path.exists() {"receipt-damaged"} else {"receipt-absent"}}),
                )
            }
        },
    };
    let active = acquire()?;
    verify_file(&active)?;
    let reader = pages::open_reader(&active)?;
    let (tx, stamp) = pin_reader(&active, &reader, &request.scope)?;
    let frames = if saving {
        verified::frame_count(&active)
    } else {
        None
    };
    drop(active);
    if stamp != request.expected {
        return Err(STALE.into());
    }
    if capture {
        replica_exchange::validate_identity(&tx, &request.scope)?;
    } else {
        replica_exchange::validate_state(&tx, &request.scope)?;
    }
    let inactive: bool = tx
        .query_row(
            "SELECT active=0 FROM replica_install_context WHERE id='main'",
            [],
            |row| row.get(0),
        )
        .map_err(|_| INVALID)?;
    if !inactive {
        return Err(INVALID.into());
    }
    if request.blocked && saving && receipt.material.is_empty() {
        match fs::remove_file(&failure) {
            Ok(()) => (),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
            Err(_) => return Err(INVALID.into()),
        }
        return Ok(json!({"status":"saved","bytes":0}));
    }
    let revision = tx
        .query_row(
            "SELECT revision FROM replica_state WHERE id='main'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .map_err(|_| INVALID)?;
    let version = pages::version(&tx)?;
    let size: usize = tx
        .pragma_query_value(None, "page_size", |row| row.get(0))
        .map_err(|_| INVALID)?;
    let count: u32 = tx
        .pragma_query_value(None, "page_count", |row| row.get(0))
        .map_err(|_| INVALID)?;
    if count == 0 || count == u32::MAX || !size.is_power_of_two() || !(512..=65536).contains(&size)
    {
        return Err(INVALID.into());
    }
    // 上次中断时已在队列里的原件受完整映像保护。只逆推后来追加的页差，Worker 仍逆放全部原件。
    let mut prefix = None;
    let mut through = 0;
    let mut rewind_queue = capture;
    if capture_commit || (capture && !request.partial && !saving) {
        let last: i64 = tx
            .query_row(
                "SELECT coalesce(max(id),0) FROM replica_capture_batches",
                [],
                |r| r.get(0),
            )
            .map_err(|_| INVALID)?;
        if capture_commit {
            // 只确认已经转换的队首。剩余原件随当前映像核验，重开后仍须逐笔校验和逆放。
            if last > 0 {
                receipt.material = serde_json::to_string(&CapturePrefix {
                    capture_through: last,
                    proof: receipt.material,
                })
                .map_err(|_| INVALID)?;
                if receipt.material.len() > LIMIT {
                    return Err(INVALID.into());
                }
            }
            rewind_queue = false;
        } else if let Ok(saved) = serde_json::from_str::<CapturePrefix>(&receipt.material) {
            if saved.capture_through <= 0 || saved.capture_through > last {
                return Ok(json!({"status":"miss","bytes":0,"reason":"receipt-tail-missing"}));
            }
            through = saved.capture_through;
            prefix = Some(saved.proof);
            rewind_queue = last > through;
        }
    }
    if request.partial {
        let last: i64 = tx
            .query_row(
                "SELECT coalesce(max(id),0) FROM replica_capture_batches",
                [],
                |r| r.get(0),
            )
            .map_err(|_| INVALID)?;
        if saving {
            if capture != (last > 0) || receipt.material.len() > 64 * 1024 {
                return Err(INVALID.into());
            }
            receipt.material = serde_json::to_string(&AuditPrefix {
                through: last,
                prefix: receipt.material,
            })
            .map_err(|_| INVALID)?;
            rewind_queue = false;
        } else {
            let Ok(saved) = serde_json::from_str::<AuditPrefix>(&receipt.material) else {
                return Ok(json!({"status":"miss","bytes":0,"reason":"receipt-damaged"}));
            };
            if saved.through < 0 || saved.through > last {
                return Ok(json!({"status":"miss","bytes":0,"reason":"receipt-tail-missing"}));
            }
            through = saved.through;
            prefix = Some(saved.prefix);
            rewind_queue = last > through;
        }
    }
    let rewind = if rewind_queue {
        let Some(rewind) = tail::Rewind::load(&tx, &anchor, count, through) else {
            return Ok(json!({"status":"miss","bytes":0,"reason":"receipt-tail-missing"}));
        };
        Some(rewind)
    } else {
        None
    };
    // 失败记录永远不签发核验凭据，也不启用捕获尾段。
    let mut cache = if request.blocked {
        None
    } else {
        verified::VerifiedPages::new(&tx, &stamp, &receipt.context, size, count)
    };
    let extended = if saving {
        cache.as_mut().and_then(|current| {
            if let Some(hashes) = pages::unchanged_hashes(&request.id, &stamp, count) {
                current.hashes = hashes;
                Some(0)
            } else {
                current.extend(&tx, count, frames?)
            }
        })
    } else if !rewind_queue && !request.partial && !request.blocked {
        cache
            .as_mut()
            .and_then(|current| current.take_upgrade(&tx, count))
    } else {
        None
    };
    if !matches!(mode, ReceiptMode::Background | ReceiptMode::UpgradeCommit)
        && extended.is_none()
        && !inline_scan_allowed(size, count)
    {
        return Ok(json!({"status":"deferred","bytes":0}));
    }
    if let Some(current) = &mut cache {
        if extended.is_none() {
            std::sync::Arc::make_mut(&mut current.hashes).reserve_exact(count as usize);
        }
    }
    drop(tx);
    let mut hash = root(&receipt, size, rewind.as_ref().map_or(count, |r| r.count));
    let mut first = 1;
    if extended.is_some() {
        let current = cache.as_ref().ok_or(INVALID)?;
        if current.hashes.len() != count as usize {
            return Err(INVALID.into());
        }
        // 保留原根的逐页字节顺序，分段释放取消机会，写入抢先时无需等整个根计算完。
        for segment in current.hashes.chunks(8192) {
            check()?;
            if pages::version(&reader)? != version {
                return Err(STALE.into());
            }
            hash.update(segment.as_flattened());
        }
        first = count + 1;
    }
    while first <= count {
        // 同一独立连接逐段检查 data_version，任何并发提交都放弃本轮，避免长读事务拖住 WAL。
        check()?;
        let length = (count - first + 1).min((1024 * 1024 / size) as u32);
        let tx = reader.unchecked_transaction().map_err(|_| STALE)?;
        tx.query_row("SELECT 1 FROM sqlite_schema LIMIT 1", [], |_| Ok(()))
            .map_err(|_| STALE)?;
        if pages::version(&tx)? != version {
            return Err(STALE.into());
        }
        let mut matched = true;
        pages::visit_pages(&tx, size, first, length, |number, page| {
            let digest = digest::digest(&SHA256, page);
            if let Some(current) = &mut cache {
                let mut page_hash = [0; 32];
                page_hash.copy_from_slice(digest.as_ref());
                std::sync::Arc::make_mut(&mut current.hashes).push(page_hash);
            }
            if let Some(rewind) = &rewind {
                match rewind.original(number, digest.as_ref()) {
                    Some(Some(original)) => hash.update(&original),
                    Some(None) => {}
                    None => matched = false,
                }
            } else {
                hash.update(digest.as_ref());
            }
        })?;
        drop(tx);
        if !matched {
            return Ok(
                json!({"status":"miss","reason":"receipt-tail-mismatch","bytes":u64::from(first-1+length)*size as u64}),
            );
        }
        first += length;
    }
    let digest = hex(hash.finish());
    check()?;
    // 旧的异步签发不能在新提交签发之后再覆盖同一个回执。
    let active = acquire()?;
    verify_file(&reader)?;
    verify_file(&active)?;
    if replica_commit::token(&active)? != stamp {
        return Err(STALE.into());
    }
    let bytes = extended.unwrap_or(u64::from(count) * size as u64);
    if saving {
        receipt.digest = digest;
        if !request.partial && !request.blocked {
            let _ = history::advance(path, &receipt);
        }
        save(path, &receipt)?;
        if let Some(current) = cache {
            if upgraded {
                // 根来自实际提交后的完整映像。只允许同一连接、同一水位交接一次，新增捕获或重开即失效。
                verified::remember_install(
                    &stamp,
                    &receipt.context,
                    size,
                    std::sync::Arc::unwrap_or_clone(current.hashes),
                    Some(Vec::new()),
                );
            } else {
                current.publish(Some((&request.id, &stamp)));
            }
        }
        if !request.blocked {
            tail::activate(&reader, &anchor, revision);
        }
        if !request.partial && !request.blocked {
            let _ = fs::remove_file(progress);
        }
        Ok(json!({"status":"saved","bytes":bytes,"fullScan":extended.is_none(),"rootPages":count}))
    } else if receipt.digest == digest {
        // 恢复后继续从同一水位签发，不能覆盖并发写入的更完整回执。
        if displaced.is_some_and(|old| old == load(path))
            && !install::promote(&active, path, &receipt)
        {
            let _ = save(path, &receipt);
        }
        if let Some(current) = cache {
            current.publish((!capture).then_some((&request.id, &stamp)));
        }
        if !request.blocked {
            tail::activate(&reader, &anchor, revision);
        }
        Ok(json!({"status":"hit","bytes":bytes,"material":prefix.unwrap_or(receipt.material)}))
    } else {
        Ok(json!({"status":"miss","bytes":bytes,"reason":"receipt-image-changed"}))
    }
}

#[tauri::command]
pub async fn replica_snapshot_receipt(
    app: AppHandle,
    window: WebviewWindow,
    payload: Request,
) -> Result<Value, String> {
    crate::plugin_transport::window_allowed(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let directory = directory(&app)?;
        let name = payload.scope.database.clone();
        run(payload, window.label(), &directory, || {
            let db = schema::open_active_replica_database(&app)?;
            if db.database_name() != name {
                return Err(STALE.into());
            }
            Ok(db)
        })
    })
    .await
    .map_err(|_| INVALID.to_string())?
}
