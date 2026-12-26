use super::{capture_exchange::CaptureScope, replica_bootstrap, replica_native};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

const PART_BYTES: usize = 512 * 1024;
const FAILURE: &str = "REPLICA_CHANGESET_FAILED: 变化流暂存不可用，原资料与队列保留";

#[path = "replica_archive_install.rs"]
mod archive;
#[path = "replica_upgrade_material.rs"]
mod material;
pub(crate) fn resume_upgrade(
    db: &rusqlite::Connection,
    scope: &CaptureScope,
    directory: &Path,
) -> Result<Option<String>, String> {
    material::resume(db, scope, directory)
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Target {
    Capture {
        recovery: Option<String>,
        isolation: Option<super::capture_isolation::Isolation>,
        witness: Option<String>,
        receipts: Vec<super::capture_exchange::CaptureReceipt>,
    },
    Archive {
        job: String,
        proof: archive::Proof,
    },
    Receive {
        sequences: BTreeMap<String, String>,
    },
    Bootstrap {
        #[serde(rename = "metadataStorage", default)]
        metadata_storage: Option<u8>,
        #[serde(default)]
        join: Option<replica_bootstrap::JoinBootstrap>,
        #[serde(default)]
        preparation: Option<String>,
    },
    Upgrade {
        proof: Option<super::replica_snapshot::receipt::UpgradeProof>,
        plan: Box<super::replica_upgrade::UpgradePlan>,
    },
}

#[derive(Deserialize)]
#[serde(tag = "command", rename_all = "camelCase", deny_unknown_fields)]
pub enum Request {
    Open {
        scope: CaptureScope,
        expected: String,
        bytes: u64,
        sha256: String,
        target: Target,
    },
    Write {
        scope: CaptureScope,
        id: String,
        offset: u64,
        bytes: String,
    },
    Commit {
        scope: CaptureScope,
        id: String,
    },
    Release {
        scope: CaptureScope,
        id: Option<String>,
    },
}
impl Request {
    pub fn scope(&self) -> &CaptureScope {
        match self {
            Self::Open { scope, .. }
            | Self::Write { scope, .. }
            | Self::Commit { scope, .. }
            | Self::Release { scope, .. } => scope,
        }
    }
}

struct Upload {
    path: PathBuf,
    file: Option<File>,
    expected: String,
    bytes: u64,
    written: u64,
    sha256: String,
    hash: Sha256,
    target: Target,
    sealed: Option<PathBuf>,
}
impl Upload {
    fn prepare_commit(
        &mut self,
        db: &rusqlite::Connection,
        scope: &CaptureScope,
        directory: &Path,
    ) -> Result<(), String> {
        if self.written != self.bytes
            || format!("{:x}", self.hash.clone().finalize()) != self.sha256
        {
            return Err("REPLICA_CHANGESET_DAMAGED: 变化流不完整或摘要不符".into());
        }
        // 本机已迁移时，整库见证会在业务连接锁内复制全库，且下笔编辑立即让它失效。
        if matches!(self.target, Target::Upgrade { .. })
            && self.sealed.is_none()
            && super::replica_upgrade::pending::read(db)?.is_none()
        {
            self.sealed = Some(material::save(db, scope, self, directory)?);
        }
        Ok(())
    }
}
impl Drop for Upload {
    fn drop(&mut self) {
        drop(self.file.take());
        let _ = fs::remove_file(&self.path);
    }
}
struct OwnedUpload {
    scope: CaptureScope,
    upload: Arc<Mutex<Upload>>,
}
#[derive(Default)]
struct Uploads {
    files: BTreeMap<String, OwnedUpload>,
    roots: HashSet<PathBuf>,
}
static UPLOADS: OnceLock<Mutex<Uploads>> = OnceLock::new();
fn uploads() -> Result<std::sync::MutexGuard<'static, Uploads>, String> {
    UPLOADS
        .get_or_init(|| Mutex::new(Uploads::default()))
        .lock()
        .map_err(|_| FAILURE.into())
}
fn owns(left: &CaptureScope, right: &CaptureScope) -> bool {
    left.database == right.database && left.configuration == right.configuration
}
pub(crate) fn release(scope: &CaptureScope, id: Option<&str>) -> Result<(), String> {
    let mut state = uploads()?;
    if let Some(id) = id {
        if state
            .files
            .get(id)
            .is_some_and(|file| !owns(&file.scope, scope))
        {
            return Err("REPLICA_CHANGESET_INVALID: 变化流来源不符".into());
        }
        state.files.remove(id);
    } else {
        state.files.retain(|_, file| !owns(&file.scope, scope));
    }
    Ok(())
}
fn owned(scope: &CaptureScope, id: &str) -> Result<Arc<Mutex<Upload>>, String> {
    let state = uploads()?;
    let file = state
        .files
        .get(id)
        .filter(|file| owns(&file.scope, scope))
        .ok_or(FAILURE)?;
    Ok(Arc::clone(&file.upload))
}

pub(crate) fn upgrade_proof(
    request: &Request,
) -> Option<(CaptureScope, super::replica_snapshot::receipt::UpgradeProof)> {
    let Request::Commit { scope, id } = request else {
        return None;
    };
    let file = owned(scope, id).ok()?;
    let mut upload = file.lock().ok()?;
    let Target::Upgrade { plan, proof } = &mut upload.target else {
        return None;
    };
    Some((
        CaptureScope {
            database: scope.database.clone(),
            configuration: plan.next.clone(),
        },
        proof.take()?,
    ))
}

pub(crate) fn execute(
    db: &rusqlite::Connection,
    request: Request,
    directory: &Path,
) -> Result<Value, String> {
    execute_scoped(
        db,
        request,
        directory,
        || Ok(directory.to_owned()),
        &mut Default::default(),
        &mut None,
    )
}
fn execute_scoped(
    db: &rusqlite::Connection,
    request: Request,
    directory: &Path,
    recovery_root: impl FnOnce() -> Result<PathBuf, String>,
    index: &mut super::reconcile::IndexScope,
    received_tables: &mut Option<Vec<String>>,
) -> Result<Value, String> {
    let scope = request.scope();
    if let Request::Release { scope, id } = &request {
        release(scope, id.as_deref())?;
        return Ok(Value::Null);
    }
    let generation: String = db
        .query_row(
            "SELECT value FROM schema_meta WHERE key='local_generation'",
            [],
            |row| row.get(0),
        )
        .map_err(|_| FAILURE)?;
    if generation != scope.configuration.generation {
        return Err("DATABASE_REPLACED: 变化流资料库已切换".into());
    }
    match request {
        Request::Open {
            scope,
            expected,
            bytes,
            sha256,
            target,
        } => {
            if expected.is_empty()
                || expected.len() > 1024
                || (bytes == 0 && matches!(target, Target::Bootstrap { .. }))
                || bytes > 9_007_199_254_740_991
                || sha256.len() != 64
                || !sha256
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
            {
                return Err("REPLICA_CHANGESET_INVALID: 变化流描述无效".into());
            }
            match &target {
                Target::Bootstrap {
                    join,
                    preparation,
                    metadata_storage,
                } => {
                    if metadata_storage.is_some_and(|version| version != 2) {
                        return Err("REPLICA_CHANGESET_INVALID: 本机存储表示不受支持".into());
                    }
                    if join.is_some() && preparation.is_some() {
                        return Err("REPLICA_PREPARATION_SCOPE: 加入不能整理旧基线".into());
                    }
                    replica_bootstrap::uninitialized(db, &scope.configuration)?;
                }
                Target::Upgrade { .. } => super::replica_upgrade::ready_for_window(db, &scope)?,
                Target::Capture { .. } => {
                    super::capture::verify_configuration(db, &scope.configuration)?
                }
                Target::Archive { job, proof } => {
                    if uuid::Uuid::parse_str(job).map_err(|_| FAILURE)?.to_string() != *job
                        || bytes == 0
                    {
                        return Err(FAILURE.into());
                    }
                    proof.validate(db, &scope)?;
                }
                Target::Receive { .. } => {
                    super::replica_exchange::validate_transport(db, &scope, true)?
                }
            }
            let mut state = uploads()?;
            if state.files.len() >= 2 {
                return Err("REPLICA_CHANGESET_CAPACITY: 原变化流尚未释放".into());
            }
            if !state.roots.contains(directory) {
                fs::create_dir_all(directory).map_err(|_| FAILURE)?;
                for entry in fs::read_dir(directory).map_err(|_| FAILURE)? {
                    let entry = entry.map_err(|_| FAILURE)?;
                    let name = entry.file_name();
                    let name = name.to_string_lossy();
                    if entry.file_type().map_err(|_| FAILURE)?.is_file()
                        && name
                            .strip_prefix("changes-")
                            .and_then(|name| name.strip_suffix(".bin"))
                            .is_some_and(|id| uuid::Uuid::parse_str(id).is_ok())
                    {
                        fs::remove_file(entry.path()).map_err(|_| FAILURE)?;
                    }
                }
                state.roots.insert(directory.to_owned());
            }
            let id = if let Target::Archive { job, .. } = &target {
                job.clone()
            } else {
                uuid::Uuid::new_v4().to_string()
            };
            if state.files.contains_key(&id) {
                return Err(FAILURE.into());
            }
            let path = directory.join(format!("changes-{id}.bin"));
            let file = OpenOptions::new()
                .read(true)
                .write(true)
                .create_new(true)
                .open(&path)
                .map_err(|_| FAILURE)?;
            state.files.insert(
                id.clone(),
                OwnedUpload {
                    scope,
                    upload: Arc::new(Mutex::new(Upload {
                        path,
                        file: Some(file),
                        expected,
                        bytes,
                        written: 0,
                        sha256,
                        hash: Sha256::new(),
                        target,
                        sealed: None,
                    })),
                },
            );
            Ok(json!({"id":id}))
        }
        Request::Write {
            scope,
            id,
            offset,
            bytes,
        } => {
            if bytes.len() > PART_BYTES.div_ceil(3) * 4 {
                return Err("REPLICA_CHANGESET_CAPACITY: 变化流分片超过预算".into());
            }
            let bytes = STANDARD
                .decode(bytes)
                .map_err(|_| "REPLICA_CHANGESET_INVALID: 变化流分片编码无效")?;
            let file = owned(&scope, &id)?;
            let mut upload = file.lock().map_err(|_| FAILURE)?;
            let end = offset.checked_add(bytes.len() as u64).ok_or(FAILURE)?;
            if bytes.is_empty()
                || bytes.len() > PART_BYTES
                || offset > upload.written
                || end > upload.bytes
                || (offset < upload.written && end > upload.written)
            {
                return Err("REPLICA_CHANGESET_INVALID: 变化流分片越界".into());
            }
            let duplicate = offset < upload.written;
            let file = upload.file.as_mut().ok_or(FAILURE)?;
            file.seek(SeekFrom::Start(offset)).map_err(|_| FAILURE)?;
            if duplicate {
                let mut original = vec![0; bytes.len()];
                file.read_exact(&mut original).map_err(|_| FAILURE)?;
                if original != bytes {
                    return Err("REPLICA_CHANGESET_DAMAGED: 重复分片字节不符".into());
                }
            } else {
                file.write_all(&bytes).map_err(|_| FAILURE)?;
                upload.hash.update(&bytes);
                upload.written = end;
            }
            Ok(json!({"offset":upload.written}))
        }
        Request::Commit { scope, id } => {
            let file = owned(&scope, &id)?;
            let mut upload = file.lock().map_err(|_| FAILURE)?;
            upload.prepare_commit(db, &scope, directory)?;
            let Upload {
                file,
                expected,
                bytes,
                sha256,
                target,
                ..
            } = &mut *upload;
            let mut changes = replica_native::ChangesetSource::new(
                file.as_mut().ok_or(FAILURE)?,
                *bytes,
                sha256,
            )?;
            let existed = db
                .query_row("SELECT EXISTS(SELECT 1 FROM replica_state)", [], |row| {
                    row.get::<_, bool>(0)
                })
                .map_err(|_| FAILURE)?;
            let upgrading = matches!(target, Target::Upgrade { .. });
            let result = match target {
                Target::Capture {
                    receipts,
                    witness,
                    recovery: Some(digest),
                    isolation,
                } => {
                    if !receipts.is_empty() {
                        return Err(FAILURE.into());
                    }
                    super::inline_capture::commit(
                        db,
                        &recovery_root()?,
                        &scope,
                        expected,
                        super::replica_commit::Changes::Stream(&mut changes),
                        digest,
                        witness.as_deref(),
                        isolation.as_ref(),
                    )
                }
                Target::Capture {
                    receipts,
                    witness,
                    recovery: None,
                    isolation: _,
                } => super::capture_exchange::commit_stream(
                    db,
                    &scope,
                    expected,
                    &mut changes,
                    receipts,
                    witness.as_deref(),
                ),
                Target::Archive { proof, .. } => {
                    // 归档只切换复制元数据，不向业务队列广播全库变更。
                    *received_tables = Some(Vec::new());
                    proof.commit(db, &scope, expected, &mut changes)
                }
                Target::Receive { sequences } => super::replica_exchange::commit_stream(
                    db,
                    &scope,
                    expected,
                    &mut changes,
                    sequences,
                    index,
                    received_tables.get_or_insert_with(Vec::new),
                ),
                Target::Bootstrap {
                    join,
                    preparation,
                    metadata_storage,
                } => replica_bootstrap::commit_stream(
                    db,
                    &scope.configuration,
                    expected,
                    &mut changes,
                    *metadata_storage,
                    join.as_ref(),
                    preparation.as_deref(),
                ),
                Target::Upgrade { plan, .. } => {
                    super::replica_upgrade::commit_stream(db, &scope, expected, plan, &mut changes)
                        .map(Some)
                }
            };
            if !existed || upgrading || result.is_err() {
                let (action, token, error) = match &result {
                    Ok(Some(token)) => ("installed", Some(token.as_str()), None),
                    Ok(None) => ("stale", None, None),
                    Err(_) => ("rollback", None, Some("REPLICA_TRANSACTION_ABORTED")),
                };
                super::replica_diagnostics::record(
                    &scope.configuration,
                    "commit",
                    action,
                    usize::try_from(*bytes).unwrap_or(usize::MAX),
                    token,
                    error,
                    &scope.configuration.tables,
                );
            }
            let result = result?;
            if upgrading && result.is_some() {
                if let Some(path) = upload.sealed.take() {
                    material::retire(&path);
                }
            }
            Ok(json!(result))
        }
        Request::Release { .. } => unreachable!(),
    }
}

#[cfg(test)]
pub(crate) fn seal_for_validation(
    db: &rusqlite::Connection,
    scope: &CaptureScope,
    id: &str,
    directory: &Path,
) -> Result<(), String> {
    let upload = owned(scope, id)?;
    let mut upload = upload.lock().map_err(|_| FAILURE)?;
    if !matches!(upload.target, Target::Upgrade { .. }) {
        return Err(FAILURE.into());
    }
    upload.prepare_commit(db, scope, directory)
}

#[tauri::command]
pub async fn replica_changeset_transfer(
    app: AppHandle,
    window: WebviewWindow,
    payload: Request,
) -> Result<Value, String> {
    crate::plugin_transport::window_allowed(&window)?;
    if let Request::Release { scope, id } = &payload {
        release(scope, id.as_deref())?;
        return Ok(Value::Null);
    }
    tauri::async_runtime::spawn_blocking(move || {
        let scope=payload.scope().clone();
        let commit=matches!(payload,Request::Commit {..});
        let directory=app.path().app_cache_dir().map_err(|_|FAILURE)?.join("replica-changes");
        let db=super::schema::open_active_replica_database(&app)?;
        if db.database_name()!=scope.database { return Err("DATABASE_REPLACED: 变化流资料库已切换".into()); }
        let mut index = super::reconcile::IndexScope::default();
        let mut received_tables = None;
        let proof=upgrade_proof(&payload);
        let result=execute_scoped(&db,payload,&directory,|| crate::setting::resolve_app_dir(&app),&mut index,&mut received_tables)?;
        let tables = received_tables.as_ref().unwrap_or(&scope.configuration.tables);
        drop(db);
        if let (Some((next,proof)),Some(token))=(proof,result.as_str()){
            if let Ok(directory)=super::replica_snapshot::receipt::directory(&app){
                let _=proof.persist(next,token,&directory,||{
                    let active=super::schema::open_active_replica_database(&app)?;
                    if active.database_name()!=scope.database{return Err("DATABASE_REPLACED".into())}
                    Ok(active)
                });
            }
        }
        if commit && result.is_string() && !tables.is_empty() {
            let _=app.emit("database:replica-committed",json!({"database":scope.database,"generation":scope.configuration.generation,"tables":tables}));
            super::reconcile::enqueue(&app,&scope.database,index);
        }
        Ok(result)
    }).await.map_err(|_|FAILURE.to_owned())?
}

#[cfg(test)]
pub(crate) fn active_count() -> usize {
    uploads().unwrap().files.len()
}
