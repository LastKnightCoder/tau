use super::{
    capture::CaptureConfiguration,
    capture_registration,
    main_connection::MainConnection,
    replica_library::{self, ReplicaLibraryRequest},
    replica_registration,
};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, WebviewWindow};

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Publication {
    format: String,
    version: u32,
    pub request: ReplicaLibraryRequest,
    pub source_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PublishRequest {
    pub candidate: ReplicaLibraryRequest,
    pub configuration: CaptureConfiguration,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PublishedLibrary {
    database: String,
    generation: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PublicationObservation {
    #[serde(flatten)]
    observation: replica_registration::RegistrationObservation,
    published: bool,
}

fn records(root: &Path) -> PathBuf {
    root.join("replica-publications")
}
fn namespace(root: &Path, name: &str) -> PathBuf {
    root.join("replica-libraries").join(name)
}
fn target(root: &Path, publication: &Publication) -> PathBuf {
    namespace(root, &publication.request.name).join(&publication.request.id)
}

pub(crate) fn publication_record_path(root: &Path, name: &str) -> Result<PathBuf, String> {
    let name = crate::setting::normalize_database_name(name)?;
    Ok(records(root).join(format!("{name}.json")))
}

pub(crate) fn publication_namespace_dir(root: &Path, name: &str) -> Result<PathBuf, String> {
    let name = crate::setting::normalize_database_name(name)?;
    Ok(namespace(root, &name))
}

fn existing_directory(path: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Ok(info) if info.is_dir() => Ok(true),
        _ => Err("REPLICA_PUBLICATION_DAMAGED: 发布目录无效，原材料保留".into()),
    }
}

// 托管库可用短文件名保存超长名称，这种名称在部分文件系统上没有对应的平铺发布路径。
fn missing_name(error: &std::io::Error, name: &str) -> bool {
    #[cfg(unix)]
    if name.len() > 255
        && error.raw_os_error() == Some(rustix::io::Errno::NAMETOOLONG.raw_os_error())
    {
        return true;
    }
    #[cfg(not(unix))]
    let _ = name;
    error.kind() == std::io::ErrorKind::NotFound
}

pub(crate) fn reservation(root: &Path, name: &str) -> Result<Option<Publication>, String> {
    let name = crate::setting::normalize_database_name(name)?;
    let directory = records(root);
    match fs::symlink_metadata(&directory) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Ok(info) if info.is_dir() => {}
        _ => return Err("REPLICA_PUBLICATION_DAMAGED: 发布登记目录无效".into()),
    }
    let record = format!("{name}.json");
    let filename = directory.join(&record);
    match fs::symlink_metadata(&filename) {
        Err(error) if missing_name(&error, &record) => return Ok(None),
        Ok(info) if info.is_file() && info.len() <= 32 * 1024 => {}
        _ => return Err("REPLICA_PUBLICATION_DAMAGED: 发布登记文件无效".into()),
    }
    let publication: Publication =
        serde_json::from_slice(&fs::read(filename).map_err(|e| e.to_string())?)
            .map_err(|_| "REPLICA_PUBLICATION_DAMAGED: 发布登记损坏，原材料保留")?;
    replica_library::candidate_path(root, &publication.request)?;
    if publication.format != "tau-replica-publication"
        || publication.version != 1
        || publication.request.name != name
        || publication.source_id.is_empty()
        || publication.source_id.len() > 256
        || publication.source_id.contains('\0')
    {
        return Err("REPLICA_PUBLICATION_DAMAGED: 发布归属无效，原材料保留".into());
    }
    Ok(Some(publication))
}

fn verify_target(root: &Path, publication: &Publication) -> Result<PathBuf, String> {
    for path in [
        root.join("replica-libraries"),
        namespace(root, &publication.request.name),
        target(root, publication),
    ] {
        if !fs::symlink_metadata(path)
            .map_err(|_| "REPLICA_PUBLICATION_PENDING: 发布材料尚未落位或已缺失")?
            .is_dir()
        {
            return Err("REPLICA_PUBLICATION_DAMAGED: 正式库目录不能是链接或其他文件".into());
        }
    }
    let directory = target(root, publication);
    replica_library::verify_ready_directory(&directory, &publication.request)?;
    Ok(directory)
}

fn is_ready(directory: &Path, publication: &Publication) -> Result<bool, String> {
    let ready = directory.join("publication.ready");
    match fs::symlink_metadata(&ready) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Ok(info) if info.is_file() && info.len() <= 32 * 1024 => {}
        _ => return Err("REPLICA_PUBLICATION_DAMAGED: 发布确认文件无效".into()),
    }
    if serde_json::from_slice::<Publication>(&fs::read(ready).map_err(|e| e.to_string())?)
        .map_err(|_| "REPLICA_PUBLICATION_DAMAGED: 发布确认损坏")?
        != *publication
    {
        return Err("REPLICA_PUBLICATION_DAMAGED: 发布确认与原归属不符".into());
    }
    Ok(true)
}

pub(crate) fn resolve(root: &Path, name: &str) -> Result<PathBuf, String> {
    let name = crate::setting::stored_database_name(name)?;
    let Some(publication) = reservation(root, &name)? else {
        if existing_directory(&root.join("replica-libraries"))? {
            match fs::symlink_metadata(namespace(root, &name)) {
                Err(error) if missing_name(&error, &name) => {}
                _ => {
                    return Err(
                        "REPLICA_PUBLICATION_DAMAGED: 正式库仍存在但发布登记缺失，不能补建空库"
                            .into(),
                    )
                }
            }
        }
        return Ok(crate::library_files::main_path(root, &name));
    };
    let directory = verify_target(root, &publication)?;
    if !is_ready(&directory, &publication)? {
        return Err("REPLICA_PUBLICATION_PENDING: 发布尚未确认或确认材料缺失".into());
    }
    Ok(directory.join("data.db"))
}

pub(super) fn assert_candidate_unpublished(
    root: &Path,
    request: &ReplicaLibraryRequest,
) -> Result<(), String> {
    for (directory, journals) in [
        (records(root), true),
        (root.join("replica-libraries"), false),
    ] {
        if !existing_directory(&directory)? {
            continue;
        }
        let entries = fs::read_dir(&directory).map_err(|e| e.to_string())?;
        for entry in entries {
            let entry = entry.map_err(|e| e.to_string())?;
            if journals {
                let filename = entry.file_name();
                let Some(name) = filename
                    .to_str()
                    .and_then(|name| name.strip_suffix(".json"))
                else {
                    continue;
                };
                if reservation(root, name)?.is_some_and(|record| record.request.id == request.id) {
                    return Err(
                        "REPLICA_CANDIDATE_PUBLISHING: 原候选id已进入发布，不能另建可写副本".into(),
                    );
                }
            } else if fs::symlink_metadata(entry.path().join(&request.id)).is_ok() {
                return Err("REPLICA_CANDIDATE_PUBLISHING: 原候选id已落位，不能重建旧路径".into());
            }
        }
    }
    resolve(root, &request.name)?;
    Ok(())
}

pub(crate) fn validate_existing(root: &Path, name: &str, db: &Connection) -> Result<(), String> {
    if let Some(publication) = reservation(root, name)? {
        if overwrite_location(db, &publication)? {
            return Ok(());
        }
        replica_library::verify_generation(db, &publication.request.id)?;
        let source: String = db
            .query_row(
                "SELECT source_id FROM library_identity WHERE id=1",
                [],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        if source != publication.source_id {
            return Err("DATABASE_REPLACED: 正式库来源与发布归属不符".into());
        }
    }
    Ok(())
}

// 配对发布记录仍负责定位目录。退出后允许覆盖下载换代，不再用原候选身份校验新库。
pub(super) fn overwrite_location(
    db: &Connection,
    publication: &Publication,
) -> Result<bool, String> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM schema_meta WHERE key='overwrite_publication' AND value=?1)",
        [&publication.request.id],
        |row| row.get(0),
    )
    .map_err(|e| e.to_string())
}
pub(super) fn mark_overwrite(root: &Path, name: &str, db: &Connection) -> Result<(), String> {
    if let Some(publication) = reservation(root, name)? {
        db.execute("INSERT OR REPLACE INTO schema_meta(key,value,updated_at) VALUES('overwrite_publication',?1,0)",[publication.request.id]).map_err(|e|e.to_string())?;
    }
    Ok(())
}
pub(crate) fn assert_legacy_install(root: &Path, name: &str) -> Result<(), String> {
    if let Some(publication) = reservation(root, name)? {
        if let Ok(path) = resolve(root, name) {
            let db = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
                .map_err(|e| e.to_string())?;
            let registered=db.query_row(
                "SELECT EXISTS(SELECT 1 FROM schema_meta WHERE key='replica_registration_generation')",
                [], |row| row.get::<_,bool>(0)
            ).map_err(|e|e.to_string())?;
            if !registered
                && overwrite_location(&db, &publication)?
                && !replica_registration::has_replica_material(&db)?
            {
                return Ok(());
            }
        }
        return Err(
            "REPLICA_OVERWRITE_BLOCKED: 增量发布资料库不能用整库下载覆盖，原库和队列保留".into(),
        );
    }
    Ok(())
}

fn sync_tree(path: &Path) -> Result<(), String> {
    let info = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    if info.is_dir() {
        for entry in fs::read_dir(path).map_err(|e| e.to_string())? {
            sync_tree(&entry.map_err(|e| e.to_string())?.path())?;
        }
        replica_library::sync_directory(path)
    } else if info.is_file() {
        fs::File::open(path)
            .and_then(|file| file.sync_all())
            .map_err(|e| e.to_string())
    } else {
        Err("REPLICA_PUBLICATION_DAMAGED: 候选包含链接或特殊文件，原材料保留".into())
    }
}

fn validate(db: &Connection, payload: &PublishRequest) -> Result<(), String> {
    replica_library::verify_initialized(db, &payload.candidate.id)?;
    capture_registration::inspect(db, &payload.configuration)?;
    Ok(())
}

pub(crate) fn observe(
    root: &Path,
    request: &ReplicaLibraryRequest,
) -> Result<PublicationObservation, String> {
    let _ownership = super::replica_library_lock::acquire_candidate(root, request)?;
    let publication = reservation(root, &request.name)?;
    let (db, published) = if let Some(publication) = publication {
        if publication.request != *request {
            return Err("REPLICA_PUBLICATION_CHANGED: 发布意图已变化".into());
        }
        let moved = target(root, &publication);
        if fs::symlink_metadata(&moved).is_ok() {
            verify_target(root, &publication)?;
            let db =
                MainConnection::open_existing(moved.join("data.db")).map_err(|e| e.to_string())?;
            validate_existing(root, &request.name, &db)?;
            (db, is_ready(&moved, &publication)?)
        } else {
            (replica_library::open_prepared(root, request)?, false)
        }
    } else {
        (replica_library::open_prepared(root, request)?, false)
    };
    Ok(PublicationObservation {
        observation: replica_registration::observe(&db, &request.id)?,
        published,
    })
}

pub(crate) fn publish(root: &Path, payload: &PublishRequest) -> Result<PublishedLibrary, String> {
    publish_registered(root, payload, |_| Ok(()))
}

fn publish_with(
    root: &Path,
    payload: &PublishRequest,
    after: impl Fn(&str) -> Result<(), String>,
) -> Result<PublishedLibrary, String> {
    let _ownership = super::replica_library_lock::acquire_candidate(root, &payload.candidate)?;
    if payload.configuration.generation != payload.candidate.id {
        return Err("DATABASE_REPLACED: 发布代次不符".into());
    }
    replica_library::candidate_path(root, &payload.candidate)?;
    let expected = Publication {
        format: "tau-replica-publication".into(),
        version: 1,
        request: payload.candidate.clone(),
        source_id: payload.configuration.source_id.clone(),
    };
    if let Some(original) = reservation(root, &payload.candidate.name)? {
        if original != expected {
            return Err("REPLICA_PUBLICATION_CHANGED: 原发布归属不符，原材料保留".into());
        }
    } else {
        if crate::library_files::main_path(root, &payload.candidate.name)
            != root.join(&payload.candidate.name)
        {
            return Err("REPLICA_PUBLICATION_CONFLICT: 已有同名本机资料，不能覆盖".into());
        }
        if fs::symlink_metadata(namespace(root, &payload.candidate.name)).is_ok() {
            return Err("REPLICA_PUBLICATION_CONFLICT: 未认领的正式目标已存在，不能覆盖".into());
        }
        if fs::symlink_metadata(
            root.join("ai-installs")
                .join(format!("{}.json", payload.candidate.name)),
        )
        .is_ok()
        {
            return Err("REPLICA_PUBLICATION_CONFLICT: 同名旧安装尚未恢复，原材料保留".into());
        }
        for suffix in ["", "-wal", "-shm", "-journal"] {
            if fs::symlink_metadata(root.join(format!("{}{suffix}", payload.candidate.name)))
                .is_ok()
            {
                return Err("REPLICA_PUBLICATION_CONFLICT: 已有同名本机资料，不能覆盖".into());
            }
        }
        let mut db = replica_library::open_prepared(root, &payload.candidate)?;
        validate(&db, payload)?;
        if payload
            .configuration
            .tables
            .iter()
            .any(|t| t == "content_document_history_receipts")
        {
            let _lock = crate::collaboration::CACHE_WRITE_LOCK
                .lock()
                .map_err(|_| "缓存保存锁不可用")?;
            let directory = root.join("collaboration");
            fs::create_dir_all(&directory).map_err(|e| e.to_string())?;
            let cache = crate::collaboration::open_session_store(&directory)?;
            let path = Path::new(cache.path().ok_or("历史缓存路径缺失")?);
            crate::history_preparation::prepare_candidate(
                &mut db,
                path,
                &payload.candidate.name,
                &payload.candidate.id,
            )?;
            validate(&db, payload)?;
        }
        drop(db);
        sync_tree(&replica_library::candidate_path(root, &payload.candidate)?)?;
        replica_library::directory(&records(root))?;
        replica_library::claim_file(
            &records(root),
            &format!("{}.json", payload.candidate.name),
            &serde_json::to_vec(&expected).map_err(|e| e.to_string())?,
        )?;
        if reservation(root, &payload.candidate.name)? != Some(expected.clone()) {
            return Err("REPLICA_PUBLICATION_CHANGED: 发布归属竞争，原材料保留".into());
        }
        replica_library::sync_directory(root)?;
    }
    after("reserved")?;
    let destination = target(root, &expected);
    if fs::symlink_metadata(&destination).is_ok() {
        verify_target(root, &expected)?;
        if fs::symlink_metadata(replica_library::candidate_path(root, &payload.candidate)?).is_ok()
        {
            return Err(
                "REPLICA_PUBLICATION_CONFLICT: 原候选与正式目标同时存在，不能猜测归属".into(),
            );
        }
    } else {
        let source = replica_library::candidate_path(root, &payload.candidate)?;
        let db = replica_library::open_prepared(root, &payload.candidate)?;
        validate(&db, payload)?;
        drop(db);
        sync_tree(&source)?;
        replica_library::directory(&root.join("replica-libraries"))?;
        replica_library::sync_directory(root)?;
        let parent = namespace(root, &payload.candidate.name);
        replica_library::directory(&parent)?;
        replica_library::sync_directory(&root.join("replica-libraries"))?;
        fs::rename(&source, &destination).map_err(|e| e.to_string())?;
        replica_library::sync_directory(&root.join("replica-candidates"))?;
        replica_library::sync_directory(&parent)?;
    }
    after("moved")?;
    let db =
        MainConnection::open_existing(destination.join("data.db")).map_err(|e| e.to_string())?;
    validate(&db, payload)?;
    drop(db);
    replica_library::claim_file_in(
        &destination,
        "publication.ready",
        &serde_json::to_vec(&expected).map_err(|e| e.to_string())?,
        &records(root),
    )?;
    resolve(root, &payload.candidate.name)?;
    after("ready")?;
    Ok(PublishedLibrary {
        database: payload.candidate.name.clone(),
        generation: payload.candidate.id.clone(),
    })
}

#[cfg(test)]
pub(super) fn publish_for_validation(
    root: &Path,
    payload: &PublishRequest,
    after: impl Fn(&str) -> Result<(), String>,
) -> Result<PublishedLibrary, String> {
    publish_registered(root, payload, after)
}

fn publish_registered(
    root: &Path,
    payload: &PublishRequest,
    after: impl Fn(&str) -> Result<(), String>,
) -> Result<PublishedLibrary, String> {
    let _catalog = super::delete_database::lock_catalog()?;
    super::delete_database::check_available(root, &payload.candidate.name)?;
    let setting = crate::setting::load_or_init_setting_at(root)?;
    if reservation(root, &payload.candidate.name)?.is_none()
        && crate::setting::get_database_items(&setting)
            .iter()
            .any(|item| item.name == payload.candidate.name)
    {
        return Err("REPLICA_PUBLICATION_CONFLICT: 已有同名资料库登记，不能接管".into());
    }
    let result = publish_with(root, payload, &after)?;
    crate::setting::mutate_setting_value_at(root, |setting| {
        crate::setting::ensure_database_entry(setting, &result.database);
        Ok(())
    })?;
    replica_library::sync_directory(root)?;
    after("registered")?;
    Ok(result)
}

#[tauri::command]
pub async fn replica_library_publication_observe(
    app: AppHandle,
    window: WebviewWindow,
    payload: ReplicaLibraryRequest,
) -> Result<PublicationObservation, String> {
    crate::plugin_transport::window_allowed(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        observe(&crate::setting::resolve_app_dir(&app)?, &payload)
    })
    .await
    .map_err(|_| "REPLICA_PUBLICATION_INTERRUPTED: 发布观察中断，原材料保留")?
}

#[tauri::command]
pub async fn replica_library_publish(
    app: AppHandle,
    window: WebviewWindow,
    payload: PublishRequest,
) -> Result<PublishedLibrary, String> {
    crate::plugin_transport::window_allowed(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let root = crate::setting::resolve_app_dir(&app)?;
        publish(&root, &payload)
    })
    .await
    .map_err(|_| "REPLICA_PUBLICATION_INTERRUPTED: 发布中断，固定目标保留")?
}

#[cfg(test)]
#[path = "replica_library_publication_tests.rs"]
mod tests;
