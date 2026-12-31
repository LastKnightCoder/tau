use crate::chunked_sync::{hash, Manifest};
use crate::replica_resource_files as files;
use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, WebviewWindow};

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResourceScope {
    pub expected_database_name: String,
    pub expected_generation: String,
    pub expected_source_id: Option<String>,
}
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ResourceAction {
    Prepare,
    Archive,
    ArchiveLegacy,
    VerifyLegacy,
    Resolve,
    ResolveSession,
    ReadChunk,
    ReadSyncInput,
    ReadSyncState,
    InstallChunk,
    QuarantineChunk,
    CacheInventory,
    RetentionPins,
    EvictCache,
}
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResourceRequest {
    pub scope: ResourceScope,
    pub action: ResourceAction,
    pub reference: String,
    pub chunk: Option<usize>,
    pub bytes: Option<String>,
    #[serde(default)]
    pub background: bool,
}

fn check_sync_input(request: &ResourceRequest) -> Result<(), String> {
    if request.bytes.is_some() || request.chunk.is_some_and(|chunk| chunk != 0) {
        return Err("RESOURCE_INVALID: 资源同步首片请求无效".into());
    }
    Ok(())
}

// 后台发布只消费已校验的字节。iOS 覆盖安装会更换容器前缀，不能为核对旧原件逐条重写本机路径。
pub(crate) enum SyncInput {
    Evicted,
    Recorded,
    Resolve,
}

impl SyncInput {
    pub(crate) fn inspect(db: &Connection, request: &ResourceRequest) -> Result<Self, String> {
        if !matches!(request.action, ResourceAction::ReadSyncInput) || !request.background {
            return Ok(Self::Resolve);
        }
        check_sync_input(request)?;
        let id = files::id(&request.reference)?;
        db.query_row(
            "SELECT EXISTS(SELECT 1 FROM replica_resource_cache WHERE blob_id=?1 AND evicted=1),
                    EXISTS(SELECT 1 FROM resource_local_files WHERE blob_id=?1)",
            [id],
            |row| {
                Ok(if row.get::<_, bool>(0)? {
                    Self::Evicted
                } else if row.get::<_, bool>(1)? {
                    Self::Recorded
                } else {
                    Self::Resolve
                })
            },
        )
        .map_err(|e| e.to_string())
    }

    pub(crate) fn ready(
        self,
        request: &ResourceRequest,
        root: &Path,
        manifest: &Manifest,
    ) -> Result<Option<Value>, String> {
        match self {
            Self::Evicted => return Ok(Some(json!({"evicted":true,"path":null,"chunk":null}))),
            Self::Recorded if manifest.size <= 64 * 1024 && manifest.chunks.len() == 1 => {}
            _ => return Ok(None),
        }
        // 仅在来源检查之间做有界只读核验。缺件和损坏都交回带逐步检查的原装配流程。
        crate::replica_resource_cache::safe_root(root)?;
        if !files::verify(root, manifest, &|| Ok(()))? {
            return Ok(None);
        }
        let chunk = if request.chunk.is_some() {
            let Some(bytes) = files::read_chunk(root, &manifest.chunks[0], &|| Ok(()))? else {
                return Ok(None);
            };
            Some(STANDARD.encode(bytes))
        } else {
            None
        };
        Ok(Some(
            json!({"path":files::file_path(root, manifest), "chunk":chunk}),
        ))
    }
}

pub(crate) fn read_sync_input(
    request: &ResourceRequest,
    mut read: impl FnMut(&ResourceRequest) -> Result<Value, String>,
) -> Result<Value, String> {
    check_sync_input(request)?;
    let mut part = ResourceRequest {
        scope: request.scope.clone(),
        action: ResourceAction::Resolve,
        reference: request.reference.clone(),
        chunk: None,
        bytes: None,
        background: request.background,
    };
    let path = read(&part)?;
    if !path.is_null() && !path.is_string() {
        return Err("RESOURCE_INVALID: 资源定位回执无效".into());
    }
    let chunk = if request.chunk.is_some() {
        part.action = ResourceAction::ReadChunk;
        part.chunk = Some(0);
        read(&part)?
    } else {
        Value::Null
    };
    if !chunk.is_null() && !chunk.is_string() {
        return Err("RESOURCE_INVALID: 资源首片回执无效".into());
    }
    Ok(json!({"path":path,"chunk":chunk}))
}

fn generation(db: &Connection, scope: &ResourceScope) -> Result<(), String> {
    if scope.expected_database_name.is_empty()
        || scope.expected_database_name.len() > 256
        || scope.expected_generation.is_empty()
        || scope.expected_generation.len() > 256
    {
        return Err("RESOURCE_INVALID: 资源资料库上下文无效".into());
    }
    if crate::database::history_generation(db)? != scope.expected_generation {
        return Err("DATABASE_REPLACED: 资源准备上下文已失效".into());
    }
    Ok(())
}
pub(crate) fn scope(db: &Connection, scope: &ResourceScope) -> Result<String, String> {
    generation(db, scope)?;
    let source: String = db
        .query_row(
            "SELECT source_id FROM library_identity WHERE id=1",
            [],
            |row| row.get(0),
        )
        .map_err(|_| "CONTENT_SOURCE_CONFLICT: 资源资料库身份缺失")?;
    if scope
        .expected_source_id
        .as_ref()
        .is_some_and(|expected| expected != &source)
    {
        return Err("CONTENT_SOURCE_CONFLICT: 资源资料库来源已变化".into());
    }
    Ok(source)
}

pub(crate) fn read_sync_state(
    db: &Connection,
    scope_value: &ResourceScope,
    reference: &str,
) -> Result<Value, String> {
    let id = if reference.is_empty() {
        ""
    } else {
        files::id(reference)?
    };
    let tx = db.unchecked_transaction().map_err(|e| e.to_string())?;
    scope(&tx, scope_value)?;
    let held: bool = tx
        .query_row(
            include_str!("../../../../packages/db-schema/schema/replica-resource-gc-held.sql"),
            [],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    let evicted: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM replica_resource_cache WHERE blob_id=?1 AND evicted=1)",
            [id],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(json!({"held":held,"evicted":evicted}))
}

pub(crate) fn check_write_scope(
    db: &Connection,
    name: &str,
    request: Option<&ResourceScope>,
) -> Result<(), String> {
    if let Some(request) = request {
        if request.expected_database_name != name {
            return Err("DATABASE_REPLACED: 资源输入资料库已切换".into());
        }
        generation(db, request)?;
        if request.expected_source_id.is_some() {
            scope(db, request)?;
        }
    }
    Ok(())
}

pub(crate) fn directory(app_root: &Path, source: &str) -> PathBuf {
    app_root
        .join("replica-resources")
        .join(hash(source.as_bytes()))
}

pub(crate) fn restore_local(
    app_root: &Path,
    root: &Path,
    manifest: &Manifest,
    check: &impl Fn() -> Result<(), String>,
) -> Result<bool, String> {
    if files::assemble(root, manifest, check)? {
        return Ok(true);
    }
    let flat = app_root
        .join("resources")
        .join(format!("tau-blob-{}.bin", manifest.root_hash));
    if !std::fs::symlink_metadata(&flat)
        .is_ok_and(|info| info.is_file() && info.len() == manifest.size)
    {
        return Ok(false);
    }
    Ok(files::import(root, &flat, check)?.root_hash == manifest.root_hash)
}

pub(crate) fn read_manifest(db: &Connection, reference: &str) -> Result<Option<Manifest>, String> {
    let id = files::id(reference)?;
    let raw: Option<String> = db
        .query_row(
            "SELECT manifest FROM resource_blobs WHERE id=?1",
            [id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    raw.map(|raw| files::manifest(&raw, id)).transpose()
}

pub(crate) fn has_material(db: &Connection, reference: &str) -> Result<bool, String> {
    has_material_for_source(db, reference, None)
}

pub(crate) fn has_material_for_source(
    db: &Connection,
    reference: &str,
    source: Option<&str>,
) -> Result<bool, String> {
    let id = files::id(reference)?;
    let raw: Option<String> = db
        .query_row(
            "SELECT manifest FROM resource_blobs WHERE id=?1",
            [id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let Some(raw) = raw else {
        return Ok(false);
    };
    if !files::unavailable(&raw, id)? {
        files::manifest(&raw, id)?;
    } else if let Some(source) = source {
        let material: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
        if material["sourceId"] != source {
            return Err("RESOURCE_INVALID: 历史缺件描述不属于当前资料库".into());
        }
    }
    Ok(true)
}

pub(crate) fn remember_unavailable(
    db: &Connection,
    scope_value: &ResourceScope,
    reference: &str,
) -> Result<String, String> {
    if reference.is_empty() {
        return Err("RESOURCE_INVALID: 历史缺件引用为空".into());
    }
    let tx =
        crate::database::capture::transaction_with_behavior(db, TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
    let source = scope(&tx, scope_value)?;
    if crate::database::has_replica_material(&tx)? {
        return Err("RESOURCE_MIGRATION_REQUIRED: 原复制材料尚未接管，旧引用保留".into());
    }
    let material = files::unavailable_material(&source, reference);
    let id = material["rootHash"]
        .as_str()
        .ok_or("RESOURCE_INVALID: 缺件身份无效")?;
    let raw = material.to_string();
    files::unavailable(&raw, id)?;
    tx.execute(
        "INSERT OR IGNORE INTO resource_blobs(id,manifest)VALUES(?1,?2)",
        params![id, raw],
    )
    .map_err(|e| e.to_string())?;
    let known: String = tx
        .query_row(
            "SELECT manifest FROM resource_blobs WHERE id=?1",
            [id],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    if known != raw {
        return Err("RESOURCE_CONFLICT: 原缺件描述不一致，未覆盖原材料".into());
    }
    let result = format!("tau-resource:{id}");
    tx.commit().map_err(|e| e.to_string())?;
    Ok(result)
}

pub(crate) fn check_managed_reference(db: &Connection, reference: &str) -> Result<(), String> {
    if reference.starts_with("tau-resource:") && !has_material(db, reference)? {
        return Err("RESOURCE_PENDING: 资料库资源缺少原始清单".into());
    }
    Ok(())
}

pub(crate) fn check_content_references(
    db: &Connection,
    content: &Value,
    contracts: &Value,
) -> Result<bool, String> {
    fn reference(db: &Connection, value: &Value) -> Result<bool, String> {
        if let Some(value) = value.as_str() {
            check_managed_reference(db, value)?;
            if value.starts_with("tau-resource:") {
                let raw: String = db
                    .query_row(
                        "SELECT manifest FROM resource_blobs WHERE id=?1",
                        [files::id(value)?],
                        |r| r.get(0),
                    )
                    .map_err(|e| e.to_string())?;
                return files::unavailable(&raw, files::id(value)?);
            }
        }
        Ok(false)
    }
    fn resource(
        db: &Connection,
        node: &Value,
        parts: &[&str],
        preview: Option<&str>,
    ) -> Result<bool, String> {
        let Some((part, rest)) = parts.split_first() else {
            return Ok(false);
        };
        let mut unavailable = false;
        if rest.is_empty() {
            unavailable |= reference(db, &node[*part])?;
            if let Some(preview) = preview {
                unavailable |= reference(db, &node[preview])?;
            }
            return Ok(unavailable);
        }
        if let Some(key) = part.strip_suffix("[]") {
            if let Some(values) = node[key].as_array() {
                for value in values {
                    unavailable |= resource(db, value, rest, preview)?;
                }
            }
        } else {
            unavailable |= resource(db, &node[*part], rest, preview)?;
        }
        Ok(unavailable)
    }
    fn visit(
        db: &Connection,
        nodes: &Value,
        contracts: &Value,
        depth: usize,
    ) -> Result<bool, String> {
        if depth > 64 {
            return Err("CONTENT_CONTRACT_INVALID: 正文资源层级过深".into());
        }
        let Some(nodes) = nodes.as_array() else {
            return Ok(false);
        };
        let mut unavailable = false;
        for node in nodes {
            if !node["children"].is_array() {
                continue;
            }
            let contract = &contracts[node["tauContract"]
                .as_str()
                .ok_or("CONTENT_CONTRACT_INVALID: 资源节点缺少契约")?];
            if let Some(specs) = contract["resources"].as_array() {
                for spec in specs {
                    let path = spec["path"]
                        .as_str()
                        .ok_or("CONTENT_CONTRACT_INVALID: 资源声明无路径")?;
                    unavailable |= resource(
                        db,
                        node,
                        &path.split('.').collect::<Vec<_>>(),
                        spec["preview"].as_str(),
                    )?;
                }
            }
            unavailable |= visit(db, &node["children"], contracts, depth + 1)?;
        }
        Ok(unavailable)
    }
    visit(db, content, contracts, 0)
}

pub(crate) fn remember(
    db: &mut Connection,
    scope_value: &ResourceScope,
    source: &str,
    manifest: &Manifest,
    path: &Path,
    importing: bool,
) -> Result<(), String> {
    if !importing {
        let tx = db.unchecked_transaction().map_err(|e| e.to_string())?;
        if scope(&tx, scope_value)? != source {
            return Err("CONTENT_SOURCE_CONFLICT: 资源所属库已变化".into());
        }
        let raw = serde_json::to_value(manifest)
            .map_err(|e| e.to_string())?
            .to_string();
        let unchanged: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM resource_blobs b JOIN resource_local_files f ON f.blob_id=b.id WHERE b.id=?1 AND b.manifest=?2 AND f.file_path=?3) AND NOT EXISTS(SELECT 1 FROM replica_resource_cache WHERE blob_id=?1 AND evicted<>0)",
                params![manifest.root_hash, raw, path.to_string_lossy()],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        if unchanged {
            return Ok(());
        }
    }
    remember_checked(db, scope_value, source, manifest, path, importing, |_| {
        Ok(())
    })
}

pub(crate) fn remember_resolution(
    db: &mut Connection,
    request: &ResourceRequest,
    source: &str,
    manifest: &Manifest,
    root: &Path,
    pinned: &mut std::collections::HashSet<String>,
) -> Result<PathBuf, String> {
    let path = files::file_path(root, manifest);
    remember(db, &request.scope, source, manifest, &path, false)?;
    if !request.background {
        pinned.insert(manifest.root_hash.clone());
        // 自动恢复也保护在用文件，只有用户打开才改变清理顺序。
        if matches!(request.action, ResourceAction::Resolve) {
            crate::replica_resource_cache::touch(db, root, &manifest.root_hash);
        }
    }
    Ok(path)
}

pub(crate) fn forget_missing(db: &Connection, id: &str) -> Result<(), String> {
    let tx = crate::database::capture::transaction(db).map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM resource_local_files WHERE blob_id=?1", [id])
        .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())
}

pub(crate) fn remember_checked(
    db: &Connection,
    scope_value: &ResourceScope,
    source: &str,
    manifest: &Manifest,
    path: &Path,
    importing: bool,
    check: impl FnOnce(&Connection) -> Result<(), String>,
) -> Result<(), String> {
    let mut tx =
        crate::database::capture::transaction_with_behavior(db, TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
    if scope(&tx, scope_value)? != source {
        return Err("CONTENT_SOURCE_CONFLICT: 资源所属库已变化".into());
    }
    check(&tx)?;
    if importing
        && !crate::database::capture::replica_writes_allowed(
            &tx,
            &["resource_blobs", "resource_local_files"],
        )?
    {
        return Err("RESOURCE_MIGRATION_REQUIRED: 资源捕获尚未接管旧复制日志".into());
    }
    let raw = serde_json::to_value(manifest)
        .map_err(|e| e.to_string())?
        .to_string();
    if importing {
        tx.execute(
            "INSERT OR IGNORE INTO resource_blobs(id,manifest)VALUES(?1,?2)",
            params![manifest.root_hash, raw],
        )
        .map_err(|e| e.to_string())?;
    }
    let known: Option<String> = tx
        .query_row(
            "SELECT manifest FROM resource_blobs WHERE id=?1",
            [&manifest.root_hash],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if known.as_deref() != Some(raw.as_str()) {
        return Err("RESOURCE_CONFLICT: 同一资源清单矛盾或已移除".into());
    }
    tx.execute("INSERT INTO resource_local_files(blob_id,file_path)VALUES(?1,?2) ON CONFLICT(blob_id)DO UPDATE SET file_path=excluded.file_path WHERE file_path<>excluded.file_path",params![manifest.root_hash,path.to_string_lossy()]).map_err(|e|e.to_string())?;
    // 缺省LRU行等价于未访问且未淘汰，资源确认无需为每份原件补写元数据。
    tx.set_resource_evicted(&manifest.root_hash, false)
        .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())
}

pub(crate) fn guard_plugin<T>(
    token: Option<&str>,
    database: &str,
    operation: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    match token {
        Some(token) => crate::plugin_transport::with_database(token, database, operation),
        None => operation(),
    }
}

fn active_source(
    app: &AppHandle,
    request: &ResourceScope,
    token: Option<&str>,
) -> Result<String, String> {
    guard_plugin(token, &request.expected_database_name, || {
        let db = crate::database::open_active_database(app)?;
        if db.database_name() != request.expected_database_name {
            return Err("DATABASE_REPLACED: 资源资料库已切换".into());
        }
        scope(&db, request)
    })
}

fn with_active<T>(
    app: &AppHandle,
    request: &ResourceScope,
    source: &str,
    token: Option<&str>,
    operation: impl FnOnce(&mut Connection) -> Result<T, String>,
) -> Result<T, String> {
    guard_plugin(token, &request.expected_database_name, || {
        let mut db = crate::database::open_active_database(app)?;
        if db.database_name() != request.expected_database_name {
            return Err("DATABASE_REPLACED: 资源资料库已切换".into());
        }
        if scope(&db, request)? != source {
            return Err("CONTENT_SOURCE_CONFLICT: 资源所属库已变化".into());
        }
        operation(&mut db)
    })
}

pub(crate) fn managed_source(root: &Path, reference: &str) -> Result<PathBuf, String> {
    let source = crate::collaboration_assets::local_path_in(root, reference)?;
    let resources = root
        .join("resources")
        .canonicalize()
        .map_err(|_| "RESOURCE_INVALID: 托管资源目录不存在")?;
    if !source.starts_with(&resources) || source == resources {
        return Err("RESOURCE_INVALID: 来源尚未导入托管资源".into());
    }
    Ok(source)
}

pub(crate) fn managed_source_for_library(
    root: &Path,
    reference: &str,
    database: &str,
) -> Result<PathBuf, String> {
    if let Ok(path) = managed_source(root, reference) {
        return Ok(path);
    }
    if database.contains('/')
        || database.contains('\\')
        || ["", ".", "..", ".db"].contains(&database)
    {
        return Err("RESOURCE_INVALID: 资料库名称无效".into());
    }
    let source = crate::collaboration_assets::local_path_in(root, reference)?;
    let directory = root
        .join("vibe-learning")
        .join(database.trim_end_matches(".db"))
        .canonicalize()
        .map_err(|_| "RESOURCE_INVALID: 学习资料目录不存在")?;
    if !directory.starts_with(
        root.canonicalize()
            .map_err(|_| "RESOURCE_INVALID: 资料库目录不存在")?,
    ) || !source.starts_with(&directory)
        || source == directory
    {
        return Err("RESOURCE_INVALID: 来源不属于当前学习资料库".into());
    }
    Ok(source)
}

pub(crate) fn legacy_missing_source(
    root: &Path,
    reference: &str,
    database: &str,
) -> Result<bool, String> {
    let root = root.canonicalize().map_err(|e| e.to_string())?;
    let reference = reference.replace('\\', "/");
    let path = if let Some(relative) = reference
        .strip_prefix("~/.editor/")
        .or_else(|| reference.strip_prefix("~.editor/"))
    {
        root.join(relative)
    } else if reference.starts_with("file:") {
        url::Url::parse(&reference)
            .map_err(|e| e.to_string())?
            .to_file_path()
            .map_err(|_| "RESOURCE_INVALID: 本地资源地址无效")?
    } else {
        PathBuf::from(reference)
    };
    let Ok(relative) = path.strip_prefix(&root) else {
        return Ok(false);
    };
    if relative
        .components()
        .any(|v| !matches!(v, std::path::Component::Normal(_)))
    {
        return Ok(false);
    }
    let owned_learning = !database.is_empty()
        && !database.contains(['/', '\\'])
        && relative.starts_with(Path::new("vibe-learning").join(database.trim_end_matches(".db")));
    if !(relative.starts_with("resources") || owned_learning) {
        return Ok(false);
    }
    match std::fs::symlink_metadata(&path) {
        Ok(_) => return Ok(false),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.to_string()),
    }
    let mut parent = path.parent();
    while let Some(path) = parent {
        match std::fs::symlink_metadata(path) {
            Ok(_) => {
                return Ok(path
                    .canonicalize()
                    .map_err(|e| e.to_string())?
                    .starts_with(&root))
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => parent = path.parent(),
            Err(e) => return Err(e.to_string()),
        }
    }
    Ok(false)
}

pub(crate) fn capture_resource_scope(app: &AppHandle, name: &str) -> Result<ResourceScope, String> {
    let db = crate::database::open_active_database(app)?;
    if db.database_name() != name {
        return Err("DATABASE_REPLACED: 资源资料库已切换".into());
    }
    Ok(ResourceScope {
        expected_database_name: name.to_owned(),
        expected_generation: crate::database::history_generation(&db)?,
        expected_source_id: None,
    })
}

pub(crate) fn resolve_local_file(
    app: &AppHandle,
    scope: &ResourceScope,
    reference: &str,
) -> Result<Option<PathBuf>, String> {
    let request = ResourceRequest {
        scope: scope.clone(),
        action: ResourceAction::Resolve,
        reference: reference.to_owned(),
        chunk: None,
        bytes: None,
        background: false,
    };
    serde_json::from_value(run(app, &request, None)?).map_err(|e| e.to_string())
}

fn run(app: &AppHandle, request: &ResourceRequest, token: Option<&str>) -> Result<Value, String> {
    process_resource(app, request, token, None)
}

/// 只有宿主创建的上传临时文件和录音可直接导入，前端地址仍受本库目录限制。
pub(crate) async fn import_owned_file(
    app: &AppHandle,
    scope: ResourceScope,
    path: &Path,
) -> Result<String, String> {
    let app = app.clone();
    let path = path.to_owned();
    let token = crate::plugin_transport::host_token(&scope.expected_database_name)?;
    tauri::async_runtime::spawn_blocking(move || {
        let value = process_resource(
            &app,
            &ResourceRequest {
                scope,
                action: ResourceAction::Prepare,
                reference: String::new(),
                chunk: None,
                bytes: None,
                background: true,
            },
            Some(&token),
            Some(&path),
        )?;
        value
            .as_str()
            .map(str::to_owned)
            .ok_or_else(|| "RESOURCE_INVALID: 资源登记未返回引用".into())
    })
    .await
    .map_err(|_| "资源导入任务中断".to_string())?
}

fn process_resource(
    app: &AppHandle,
    request: &ResourceRequest,
    token: Option<&str>,
    owned: Option<&Path>,
) -> Result<Value, String> {
    if matches!(request.action, ResourceAction::ReadSyncInput) {
        check_sync_input(request)?;
    }
    if matches!(
        request.action,
        ResourceAction::Prepare | ResourceAction::Archive | ResourceAction::ArchiveLegacy
    ) && request.scope.expected_source_id.is_none()
    {
        guard_plugin(token, &request.scope.expected_database_name, || {
            let mut db = crate::database::open_active_database(app)?;
            check_write_scope(&db, db.database_name(), Some(&request.scope))?;
            if !db
                .query_row("SELECT EXISTS(SELECT 1 FROM library_identity)", [], |row| {
                    row.get::<_, bool>(0)
                })
                .map_err(|e| e.to_string())?
            {
                crate::database::ensure_resource_source(&mut db)?;
            }
            Ok(())
        })?;
    }
    let source = active_source(app, &request.scope, token)?;
    if matches!(request.action, ResourceAction::ReadSyncState) {
        return with_active(app, &request.scope, &source, token, |db| {
            read_sync_state(db, &request.scope, &request.reference)
        });
    }
    let app_root = crate::setting::resolve_app_dir(app)?;
    let root = directory(&app_root, &source);
    let cache = crate::replica_resource_cache::pins(&root)?;
    let mut pinned = cache.lock().map_err(|_| "RESOURCE_CACHE_INVALID")?;
    let check = || {
        if active_source(app, &request.scope, token)? != source {
            return Err("CONTENT_SOURCE_CONFLICT: 资源资料库来源已变化".into());
        }
        Ok(())
    };
    if matches!(request.action, ResourceAction::VerifyLegacy) {
        // 旧历史只能引用已经入库的原件或同源缺件描述，核验不导入文件。
        let missing = files::unavailable_material(&source, &request.reference);
        let id = missing["rootHash"].as_str().ok_or("RESOURCE_INVALID")?;
        if with_active(app, &request.scope, &source, token, |db| {
            db.query_row(
                "SELECT EXISTS(SELECT 1 FROM resource_blobs WHERE id=? AND manifest=?)",
                params![id, missing.to_string()],
                |r| r.get::<_, bool>(0),
            )
            .map_err(|e| e.to_string())
        })? {
            return Ok(json!(format!("tau-resource:{id}")));
        }
        let path = managed_source_for_library(
            &app_root,
            &request.reference,
            &request.scope.expected_database_name,
        )?;
        let manifest = files::inspect_original(None, &path, &check)?;
        let reference = format!("tau-resource:{}", manifest.root_hash);
        return with_active(app, &request.scope, &source, token, |db| {
            read_manifest(db, &reference)?.ok_or("RESOURCE_PENDING: 原件清单缺失")?;
            Ok(json!(reference))
        });
    }
    if matches!(
        request.action,
        ResourceAction::Prepare | ResourceAction::Archive | ResourceAction::ArchiveLegacy
    ) {
        if request.reference.starts_with("tau-resource:") {
            if !with_active(app, &request.scope, &source, token, |db| {
                has_material(db, &request.reference)
            })? {
                return Err("RESOURCE_PENDING: 资源清单尚未接收".into());
            }
            return Ok(json!(request.reference));
        }
        if matches!(request.action, ResourceAction::ArchiveLegacy)
            && token.is_none()
            && (request.reference.starts_with("tau-collab-local:")
                || request.reference.starts_with("tau-collab-asset:")
                || legacy_missing_source(
                    &app_root,
                    &request.reference,
                    &request.scope.expected_database_name,
                )?)
        {
            check()?;
            return with_active(app, &request.scope, &source, token, |db| {
                remember_unavailable(db, &request.scope, &request.reference).map(Value::String)
            });
        }
        let path = match owned {
            Some(path) => path.to_owned(),
            None => managed_source_for_library(
                &app_root,
                &request.reference,
                &request.scope.expected_database_name,
            )?,
        };
        let manifest = files::import(&root, &path, &check)?;
        check()?;
        with_active(app, &request.scope, &source, token, |db| {
            remember_checked(
                db,
                &request.scope,
                &source,
                &manifest,
                &files::file_path(&root, &manifest),
                true,
                |tx| {
                    if owned.is_none()
                        && matches!(request.action, ResourceAction::Prepare)
                        && path.parent() == Some(app_root.join("resources").as_path())
                    {
                        if let Some(name) = path.file_name().and_then(|value| value.to_str()) {
                            tx.execute("UPDATE resource_sync_blacklist SET resource_id=?1 WHERE file_name=?2 AND resource_id IS NULL",params![manifest.root_hash,name]).map_err(|e|e.to_string())?;
                        }
                    }
                    Ok(())
                },
            )
        })?;
        return Ok(json!(format!("tau-resource:{}", manifest.root_hash)));
    }
    if matches!(request.action, ResourceAction::CacheInventory) {
        return with_active(app, &request.scope, &source, token, |db| {
            crate::replica_resource_cache::inventory(db, &root, &pinned, &app_root)
        });
    }
    if matches!(request.action, ResourceAction::RetentionPins) {
        return with_active(app, &request.scope, &source, token, |db| {
            crate::replica_resource_cache::retention_pins(db, &pinned)
        });
    }
    let (manifest, input) = with_active(app, &request.scope, &source, token, |db| {
        Ok((
            read_manifest(db, &request.reference)?,
            SyncInput::inspect(db, request)?,
        ))
    })?;
    let Some(manifest) = manifest else {
        return if matches!(request.action, ResourceAction::ReadSyncInput) {
            Ok(json!({"path":null,"chunk":null}))
        } else {
            Ok(Value::Null)
        };
    };
    if let Some(value) = input.ready(request, &root, &manifest)? {
        check()?;
        return Ok(value);
    }
    let mut execute = |request: &ResourceRequest| -> Result<Value, String> {
        match request.action {
            ResourceAction::Resolve | ResourceAction::ResolveSession => {
                if !restore_local(&app_root, &root, &manifest, &check)? {
                    check()?;
                    with_active(app, &request.scope, &source, token, |db| {
                        forget_missing(db, &manifest.root_hash)
                    })?;
                    return Ok(Value::Null);
                }
                check()?;
                let path = with_active(app, &request.scope, &source, token, |db| {
                    remember_resolution(db, request, &source, &manifest, &root, &mut pinned)
                })?;
                Ok(json!(path.to_string_lossy()))
            }
            ResourceAction::EvictCache => {
                if pinned.contains(&manifest.root_hash) {
                    return Ok(json!(0));
                }
                with_active(app, &request.scope, &source, token, |db| {
                    crate::replica_resource_cache::evict(
                        db,
                        &app_root,
                        &root,
                        &manifest,
                        &pinned,
                        &|| Ok(()),
                    )
                })
                .map(|freed| json!(freed))
            }
            ResourceAction::ReadChunk
            | ResourceAction::InstallChunk
            | ResourceAction::QuarantineChunk => {
                let chunk = manifest
                    .chunks
                    .get(request.chunk.ok_or("RESOURCE_INVALID: 缺少分片位置")?)
                    .ok_or("RESOURCE_INVALID: 分片位置无效")?;
                match request.action {
                    ResourceAction::ReadChunk => Ok(files::recover_chunk(
                        &root,
                        &manifest,
                        request.chunk.ok_or("RESOURCE_INVALID: 缺少分片位置")?,
                        &check,
                    )?
                    .map(|bytes| json!(STANDARD.encode(bytes)))
                    .unwrap_or(Value::Null)),
                    _ => {
                        let raw = request
                            .bytes
                            .as_ref()
                            .ok_or("RESOURCE_INVALID: 缺少分片原件")?;
                        if raw.len() > (crate::chunked_sync::protocol().chunk_bytes / 3 + 1) * 4 {
                            return Err("RESOURCE_INVALID: 分片超过预算".into());
                        }
                        let bytes = STANDARD
                            .decode(raw)
                            .map_err(|_| "RESOURCE_INVALID: 分片编码无效")?;
                        files::persist_chunk(
                            &root,
                            chunk,
                            &bytes,
                            matches!(request.action, ResourceAction::QuarantineChunk),
                            &check,
                        )?;
                        Ok(json!(true))
                    }
                }
            }
            ResourceAction::Prepare
            | ResourceAction::Archive
            | ResourceAction::ArchiveLegacy
            | ResourceAction::VerifyLegacy
            | ResourceAction::ReadSyncInput
            | ResourceAction::ReadSyncState
            | ResourceAction::RetentionPins
            | ResourceAction::CacheInventory => {
                unreachable!()
            }
        }
    };
    if matches!(request.action, ResourceAction::ReadSyncInput) {
        read_sync_input(request, |part| {
            check()?;
            execute(part)
        })
    } else {
        execute(request)
    }
}

pub(crate) async fn archive_remote(
    reference: &str,
    root: &Path,
    check: &impl Fn() -> Result<(), String>,
) -> Result<crate::plugin_files::TemporaryFile, String> {
    use std::io::Write;
    let mut response = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(60))
        .build()
        .map_err(|_| "资源下载客户端不可用")?
        .get(reference)
        .header(reqwest::header::ACCEPT_ENCODING, "identity")
        .send()
        .await
        .map_err(|_| "资源下载失败，原引用保留")?
        .error_for_status()
        .map_err(|_| "资源来源拒绝下载，原引用保留")?;
    check()?;
    if response.status() != reqwest::StatusCode::OK
        || response
            .headers()
            .contains_key(reqwest::header::CONTENT_RANGE)
    {
        return Err("资源来源未返回完整原件，原引用保留".into());
    }
    if response
        .headers()
        .get(reqwest::header::CONTENT_ENCODING)
        .is_some_and(|value| !value.as_bytes().eq_ignore_ascii_case(b"identity"))
    {
        return Err("资源来源使用了未解码传输编码，原引用保留".into());
    }
    let expected = response.content_length();
    let input = crate::plugin_files::TemporaryFile::new_in(root)?;
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .truncate(true)
        .open(&input.path)
        .map_err(|e| e.to_string())?;
    let mut received = 0_u64;
    while let Some(bytes) = response
        .chunk()
        .await
        .map_err(|_| "资源来源未完整下载，原引用保留")?
    {
        check()?;
        received = received
            .checked_add(bytes.len() as u64)
            .ok_or("资源长度超过容量")?;
        if expected.is_some_and(|size| received > size) {
            return Err("资源长度不符，原引用保留".into());
        }
        file.write_all(&bytes).map_err(|e| e.to_string())?;
    }
    if expected.is_some_and(|size| size != received) {
        return Err("资源来源未完整下载，原引用保留".into());
    }
    file.sync_all().map_err(|e| e.to_string())?;
    drop(file);
    check()?;
    Ok(input)
}

#[tauri::command]
pub async fn library_resource(
    app: AppHandle,
    mut payload: ResourceRequest,
) -> Result<Value, String> {
    let mut temporary = None;
    if matches!(
        payload.action,
        ResourceAction::Archive | ResourceAction::ArchiveLegacy
    ) {
        let source = active_source(&app, &payload.scope, None)?;
        let check = || -> Result<(), String> {
            if active_source(&app, &payload.scope, None)? != source {
                return Err("CONTENT_SOURCE_CONFLICT: 资源准备来源已变化".into());
            }
            Ok(())
        };
        if reqwest::Url::parse(&payload.reference)
            .is_ok_and(|url| matches!(url.scheme(), "http" | "https"))
        {
            let input = archive_remote(
                &payload.reference,
                &crate::setting::resolve_app_dir(&app)?.join("resources"),
                &check,
            )
            .await?;
            payload.reference = input.path.to_string_lossy().into_owned();
            temporary = Some(input);
        }
    }
    let result = tauri::async_runtime::spawn_blocking(move || run(&app, &payload, None))
        .await
        .map_err(|_| "RESOURCE_FAILED: 原生资源任务中断，原件保留".to_string())?;
    drop(temporary);
    result
}

#[tauri::command]
pub async fn plugin_library_resource(
    app: AppHandle,
    window: WebviewWindow,
    token: String,
    database: String,
    plugin_id: String,
    reference: String,
) -> Result<String, String> {
    crate::plugin_transport::window_allowed(&window)?;
    crate::provider_settings::validate_plugin_id(&plugin_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let scope = guard_plugin(Some(&token), &database, || {
            capture_resource_scope(&app, &database)
        })?;
        let value = run(
            &app,
            &ResourceRequest {
                scope,
                action: ResourceAction::Prepare,
                reference,
                chunk: None,
                bytes: None,
                background: true,
            },
            Some(&token),
        )?;
        value
            .as_str()
            .map(str::to_owned)
            .ok_or_else(|| "RESOURCE_INVALID: 插件资源准备未返回规范引用".into())
    })
    .await
    .map_err(|_| "RESOURCE_FAILED: 插件资源任务中断，原件保留".to_string())?
}
