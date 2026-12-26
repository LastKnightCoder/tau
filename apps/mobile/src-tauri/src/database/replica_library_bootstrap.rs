use super::{
    capture::CaptureConfiguration,
    main_connection::MainConnection,
    replica_bootstrap,
    replica_library::{self, ReplicaLibraryRequest},
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Deserialize;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use tauri::Manager;
use tauri::{AppHandle, WebviewWindow};

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CandidateBootstrapScope {
    pub candidate: ReplicaLibraryRequest,
    pub configuration: CaptureConfiguration,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CandidateLease {
    pub lease: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CandidateBootstrapRequest {
    #[serde(rename = "metadataStorage", default)]
    pub metadata_storage: Option<u8>,
    pub lease: String,
    pub expected: String,
    pub bytes: String,
    pub join: replica_bootstrap::JoinBootstrap,
}

struct Lease {
    opened: std::time::Instant,
    id: String,
    root: PathBuf,
    scope: CandidateBootstrapScope,
    db: MainConnection,
    ownership: Option<super::replica_library_lock::CandidateOwnership>,
}

impl Drop for Lease {
    fn drop(&mut self) {
        let scope = super::capture_exchange::CaptureScope {
            database: self.scope.candidate.name.clone(),
            configuration: self.scope.configuration.clone(),
        };
        super::replica_storage::release_candidate(&scope);
        let _ = super::replica_changeset_transfer::release(&scope, None);
        if let Ok(request) = serde_json::from_value(
            serde_json::json!({"scope":{"database":scope.database,"configuration":scope.configuration}}),
        ) {
            let _ = super::replica_snapshot::release(&request);
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CandidatePlanningRequest {
    lease: String,
    command: String,
    payload: serde_json::Value,
}

pub(crate) fn planning(
    root: &Path,
    owner: &str,
    payload: CandidatePlanningRequest,
    directory: &Path,
) -> Result<serde_json::Value, String> {
    let candidate = leases()
        .lock()
        .map_err(|_| "REPLICA_CANDIDATE_BUSY")?
        .get(owner)
        .filter(|lease| lease.id == payload.lease && lease.root == root)
        .map(|lease| lease.scope.candidate.clone())
        .ok_or("REPLICA_CANDIDATE_CLOSED: 原候选租约已结束")?;
    let rejoin = candidate.name == format!("rejoin-{}.db", candidate.id);
    let database = candidate.name;
    let is_open = payload.command == "replica_snapshot_open";
    let result = with_lease(root, owner, &payload.lease, |db, configuration| {
        let mut input = payload.payload;
        let object = input
            .as_object_mut()
            .ok_or("REPLICA_REQUEST_INVALID: 候选规划请求无效")?;
        object.insert(
            "scope".into(),
            serde_json::json!({"database":database,"configuration":configuration}),
        );
        match payload.command.as_str() {
            "replica_storage" => {
                let request =
                    serde_json::from_value(input).map_err(|_| "REPLICA_REQUEST_INVALID")?;
                super::replica_storage::session(&directory.join("storage"), owner, request)
            }
            "replica_capture_registration" if rejoin => {
                serde_json::to_value(super::capture_registration::inspect(db, configuration)?)
                    .map_err(|_| "REPLICA_REQUEST_INVALID".to_string())
            }
            "replica_capture_observe" if rejoin => {
                serde_json::to_value(super::capture_exchange::observe(db, configuration)?)
                    .map_err(|_| "REPLICA_REQUEST_INVALID".to_string())
            }
            "replica_endpoint" if rejoin => Ok(super::replica_exchange::execute_with_receipt(
                db,
                &serde_json::from_value(input).map_err(|_| "REPLICA_REQUEST_INVALID")?,
                None,
            )?
            .value),
            "replica_snapshot_open" => {
                if rejoin && matches!(input["purpose"].as_str(), Some("receive" | "capture")) {
                    return super::replica_snapshot::pages::open(
                        &*db,
                        &serde_json::from_value(input).map_err(|_| "REPLICA_REQUEST_INVALID")?,
                        owner,
                    );
                }
                if input["purpose"] != "bootstrap" {
                    return Err("REPLICA_REQUEST_INVALID: 候选只能打开首次规划快照".into());
                }
                super::replica_snapshot::open(
                    db,
                    &serde_json::from_value(input).map_err(|_| "REPLICA_REQUEST_INVALID")?,
                    &directory.join("snapshots"),
                )
            }
            "replica_snapshot_read" => super::replica_snapshot::read(
                db,
                &serde_json::from_value(input).map_err(|_| "REPLICA_REQUEST_INVALID")?,
            ),
            "replica_snapshot_release" => {
                super::replica_snapshot::release(
                    &serde_json::from_value(input).map_err(|_| "REPLICA_REQUEST_INVALID")?,
                )?;
                Ok(serde_json::Value::Null)
            }
            "replica_changeset_transfer" => {
                if input["command"] == "open"
                    && !(rejoin && input["target"]["kind"] == "receive")
                    && (input["target"]["kind"] != "bootstrap"
                        || input["target"].get("join").is_none()
                        || input["target"].get("preparation").is_some())
                {
                    return Err("REPLICA_REQUEST_INVALID: 独立候选只接受加入基线".into());
                }
                super::replica_changeset_transfer::execute(
                    db,
                    serde_json::from_value(input).map_err(|_| "REPLICA_REQUEST_INVALID")?,
                    &directory.join("changes"),
                )
            }
            _ => Err("REPLICA_REQUEST_INVALID: 候选规划命令无效".into()),
        }
    })?;
    if is_open && result["status"] != "pages" {
        super::replica_snapshot::seal(result)
    } else {
        Ok(result)
    }
}

#[tauri::command]
pub async fn replica_library_bootstrap_planning(
    app: AppHandle,
    window: WebviewWindow,
    payload: CandidatePlanningRequest,
) -> Result<serde_json::Value, String> {
    crate::plugin_transport::window_allowed(&window)?;
    let owner = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        planning(
            &crate::setting::resolve_app_dir(&app)?,
            &owner,
            payload,
            &app.path()
                .app_cache_dir()
                .map_err(|_| "REPLICA_SNAPSHOT_FAILED")?
                .join("replica-candidates"),
        )
    })
    .await
    .map_err(|_| "REPLICA_BOOTSTRAP_FAILED: 候选规划中断，原材料保留".to_owned())?
}

fn leases() -> &'static Mutex<BTreeMap<String, Lease>> {
    static LEASES: OnceLock<Mutex<BTreeMap<String, Lease>>> = OnceLock::new();
    LEASES.get_or_init(|| Mutex::new(BTreeMap::new()))
}

pub(crate) fn acquire(
    root: &Path,
    owner: &str,
    scope: CandidateBootstrapScope,
) -> Result<String, String> {
    if scope.configuration.generation != scope.candidate.id {
        return Err("DATABASE_REPLACED: 基线候选代次与原登记不符".into());
    }
    let mut current = leases()
        .lock()
        .map_err(|_| "REPLICA_CANDIDATE_BUSY: 候选租约不可用")?;
    if current.iter().any(|(window, lease)| {
        window != owner && lease.root == root && lease.scope.candidate.id == scope.candidate.id
    }) {
        return Err("REPLICA_CANDIDATE_BUSY: 候选仍由另一窗口持有".into());
    }
    let reuse = current
        .get(owner)
        .is_some_and(|lease| lease.root == root && lease.scope.candidate == scope.candidate);
    let ownership = if reuse {
        None
    } else {
        Some(super::replica_library_lock::acquire_candidate(
            root,
            &scope.candidate,
        )?)
    };
    let db = replica_library::open(root, &scope.candidate)?;
    let ownership = ownership
        .or_else(|| {
            current
                .get_mut(owner)
                .and_then(|lease| lease.ownership.take())
        })
        .ok_or("REPLICA_CANDIDATE_CLOSED: 原候选排他凭据已结束")?;
    ownership.verify()?;
    let id = uuid::Uuid::new_v4().to_string();
    current.insert(
        owner.into(),
        Lease {
            opened: std::time::Instant::now(),
            id: id.clone(),
            root: root.into(),
            scope,
            db,
            ownership: Some(ownership),
        },
    );
    Ok(id)
}

pub(super) fn with_lease<T>(
    root: &Path,
    owner: &str,
    id: &str,
    apply: impl FnOnce(&mut MainConnection, &CaptureConfiguration) -> Result<T, String>,
) -> Result<T, String> {
    let mut current = leases()
        .lock()
        .map_err(|_| "REPLICA_CANDIDATE_BUSY: 候选租约不可用")?;
    let lease = current
        .get_mut(owner)
        .filter(|lease| lease.id == id && lease.root == root)
        .ok_or("REPLICA_CANDIDATE_CLOSED: 原候选租约已结束")?;
    lease
        .ownership
        .as_ref()
        .ok_or("REPLICA_CANDIDATE_CLOSED: 原候选排他凭据已结束")?
        .verify()?;
    replica_library::verify_connection(root, &lease.scope.candidate, &lease.db)?;
    apply(&mut lease.db, &lease.scope.configuration)
}

pub(crate) fn observe_candidate(
    root: &Path,
    owner: &str,
    request: &ReplicaLibraryRequest,
) -> Result<super::replica_registration::RegistrationObservation, String> {
    let current = leases()
        .lock()
        .map_err(|_| "REPLICA_CANDIDATE_BUSY: 候选租约不可用")?;
    if let Some(lease) = current
        .get(owner)
        .filter(|lease| lease.root == root && lease.scope.candidate == *request)
    {
        lease
            .ownership
            .as_ref()
            .ok_or("REPLICA_CANDIDATE_CLOSED: 原候选排他凭据已结束")?
            .verify()?;
        replica_library::verify_connection(root, request, &lease.db)?;
        return super::replica_registration::observe(&lease.db, &request.id);
    }
    let _ownership = super::replica_library_lock::acquire_candidate(root, request)?;
    let db = replica_library::open(root, request)?;
    super::replica_registration::observe(&db, &request.id)
}

pub(crate) fn release(root: &Path, owner: &str, id: &str) -> Result<(), String> {
    let mut current = leases()
        .lock()
        .map_err(|_| "REPLICA_CANDIDATE_BUSY: 候选租约不可用")?;
    if current.get(owner).is_some_and(|lease| lease.id == id) {
        if current[owner].root != root {
            return Err("DATABASE_REPLACED: 原候选租约归属已变化".into());
        }
        current.remove(owner);
    }
    Ok(())
}

pub(crate) fn release_window(owner: &str, destroyed: std::time::Instant) -> Result<(), String> {
    leases()
        .lock()
        .map_err(|_| "REPLICA_CANDIDATE_BUSY: 候选租约不可用")?
        .retain(|label, lease| label != owner || lease.opened > destroyed);
    Ok(())
}

pub(crate) fn observe(
    root: &Path,
    owner: &str,
    payload: &CandidateLease,
) -> Result<replica_bootstrap::BootstrapObservation, String> {
    with_lease(root, owner, &payload.lease, |db, configuration| {
        replica_bootstrap::observe(db, configuration)
    })
}

pub(crate) fn commit(
    root: &Path,
    owner: &str,
    payload: &CandidateBootstrapRequest,
) -> Result<Option<String>, String> {
    if payload.bytes.len() > super::capture_exchange::MAX_BYTES.div_ceil(3) * 4 {
        return Err("REPLICA_BOOTSTRAP_CAPACITY: 首次登记候选超过预算".into());
    }
    let bytes = STANDARD.decode(&payload.bytes).map_err(|e| e.to_string())?;
    with_lease(root, owner, &payload.lease, |db, configuration| {
        replica_bootstrap::commit_join(
            db,
            configuration,
            &payload.expected,
            &bytes,
            payload.metadata_storage,
            &payload.join,
        )
    })
}

#[tauri::command]
pub async fn replica_library_bootstrap_open(
    app: AppHandle,
    window: WebviewWindow,
    payload: CandidateBootstrapScope,
) -> Result<String, String> {
    crate::plugin_transport::window_allowed(&window)?;
    let owner = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        acquire(&crate::setting::resolve_app_dir(&app)?, &owner, payload)
    })
    .await
    .map_err(|_| "REPLICA_BOOTSTRAP_FAILED: 候选租约打开中断，原材料保留".to_string())?
}

#[tauri::command]
pub async fn replica_library_bootstrap_close(
    app: AppHandle,
    window: WebviewWindow,
    payload: CandidateLease,
) -> Result<(), String> {
    crate::plugin_transport::window_allowed(&window)?;
    let owner = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        release(
            &crate::setting::resolve_app_dir(&app)?,
            &owner,
            &payload.lease,
        )
    })
    .await
    .map_err(|_| "REPLICA_BOOTSTRAP_FAILED: 候选租约关闭中断，原材料保留".to_string())?
}

#[tauri::command]
pub async fn replica_library_bootstrap_observe(
    app: AppHandle,
    window: WebviewWindow,
    payload: CandidateLease,
) -> Result<replica_bootstrap::BootstrapObservation, String> {
    crate::plugin_transport::window_allowed(&window)?;
    let owner = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        observe(&crate::setting::resolve_app_dir(&app)?, &owner, &payload)
    })
    .await
    .map_err(|_| "REPLICA_BOOTSTRAP_FAILED: 候选基线读取中断，原材料保留".to_string())?
}

#[tauri::command]
pub async fn replica_library_bootstrap_commit(
    app: AppHandle,
    window: WebviewWindow,
    payload: CandidateBootstrapRequest,
) -> Result<Option<String>, String> {
    crate::plugin_transport::window_allowed(&window)?;
    let owner = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        commit(&crate::setting::resolve_app_dir(&app)?, &owner, &payload)
    })
    .await
    .map_err(|_| "REPLICA_BOOTSTRAP_FAILED: 候选基线提交中断，原材料保留".to_string())?
}
