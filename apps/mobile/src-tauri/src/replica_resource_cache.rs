use crate::chunked_sync::Manifest;
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

type Pins = Arc<Mutex<HashSet<String>>>;
static USES: OnceLock<Mutex<HashMap<PathBuf, Pins>>> = OnceLock::new();

pub(crate) fn pins(root: &Path) -> Result<Pins, String> {
    let mut uses = USES
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .map_err(|_| "RESOURCE_CACHE_INVALID")?;
    Ok(uses.entry(root.to_owned()).or_default().clone())
}

const MAX_RECENT: usize = 2048;
type AccessTimes = BTreeMap<String, i64>;

fn access_path(db: &Connection, root: &Path) -> Option<PathBuf> {
    let generation: String = db.query_row(
        "SELECT value FROM schema_meta WHERE key='local_generation' AND EXISTS(SELECT 1 FROM replica_state)",
        [], |row| row.get(0)
    ).ok()?;
    let key = crate::chunked_sync::hash(generation.as_bytes());
    Some(root.join(format!("access-{key}.json")))
}

// 访问时间只参与排序。丢失或损坏时沿用旧库的访问顺序，不能影响保护和淘汰资格。
fn read_access(path: &Path) -> Option<AccessTimes> {
    let info = fs::symlink_metadata(path).ok()?;
    if !info.is_file() || info.len() > (MAX_RECENT * 96) as u64 {
        return None;
    }
    let entries: AccessTimes = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
    (entries.len() <= MAX_RECENT
        && entries.iter().all(|(id, time)| {
            *time >= 0
                && id.len() == 64
                && id
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        }))
    .then_some(entries)
}

// 调用方持有资源目录的 pins 锁，独立缓存写入失败也不应阻塞打开已经核验的文件。
pub(crate) fn touch(db: &Connection, root: &Path, id: &str) {
    let Some(path) = access_path(db, root) else {
        return;
    };
    if safe_root(root).is_err() {
        return;
    }
    let mut recent = read_access(&path).unwrap_or_default();
    recent.insert(id.to_owned(), chrono::Utc::now().timestamp_millis());
    if recent.len() > MAX_RECENT {
        if let Some(oldest) = recent
            .iter()
            .min_by_key(|(_, at)| **at)
            .map(|(id, _)| id.clone())
        {
            recent.remove(&oldest);
        }
    }
    let Ok(bytes) = serde_json::to_vec(&recent) else {
        return;
    };
    let Ok(tmp) = crate::plugin_files::TemporaryFile::new_in(root) else {
        return;
    };
    if fs::write(&tmp.path, bytes).is_ok() {
        let _ = fs::rename(&tmp.path, path);
    }
}

pub(crate) fn retention_pins(db: &Connection, pinned: &HashSet<String>) -> Result<Value, String> {
    let mut ids: Vec<_> = pinned.iter().cloned().collect();
    ids.sort();
    Ok(json!({"stamp":crate::database::replica_commit::token(db)?,"ids":ids,"complete":true}))
}

// 本机副本沿用来源目录。只有当前库的云端原件已经核验，不能替其他库授权删除。
fn sharing_libraries(
    db: &Connection,
    app_root: &Path,
    root: &Path,
) -> Result<Vec<Connection>, String> {
    let mut libraries = Vec::new();
    let mut names: HashSet<_> = crate::library_files::managed_names(app_root)?
        .into_iter()
        .collect();
    // 原库也可能位于旧版根目录或配对发布目录，副本重新开启同步后仍要保护原库。
    let settings = app_root.join("setting.json");
    if settings.try_exists().map_err(|e| e.to_string())? {
        let bytes = fs::read(settings).map_err(|e| e.to_string())?;
        let setting = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
        names.extend(
            crate::setting::get_database_items(&setting)
                .into_iter()
                .map(|item| item.name),
        );
    }
    // SQLite 返回规范化路径，系统临时目录和应用目录可能经由别名访问。
    let current = db
        .path()
        .filter(|path| !path.is_empty())
        .map(fs::canonicalize)
        .transpose()
        .map_err(|e| e.to_string())?;
    for name in names {
        let path = crate::setting::resolve_database_path_at(app_root, &name)?;
        if !path.symlink_metadata().is_ok_and(|info| info.is_file()) {
            return Err("RESOURCE_CACHE_INVALID".into());
        }
        if let Some(active) = &current {
            if &path.canonicalize().map_err(|e| e.to_string())? == active {
                continue;
            }
        }
        let other = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|e| e.to_string())?;
        other
            .execute_batch("PRAGMA trusted_schema=OFF;PRAGMA query_only=ON")
            .map_err(|e| e.to_string())?;
        if !other
            .table_exists(None, "library_identity")
            .map_err(|e| e.to_string())?
            || !other
                .table_exists(None, "resource_blobs")
                .map_err(|e| e.to_string())?
        {
            continue;
        }
        let source: Option<String> = other
            .query_row(
                "SELECT source_id FROM library_identity WHERE id=1",
                [],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if source.is_some_and(|id| crate::library_resources::directory(app_root, &id) == root) {
            libraries.push(other);
        }
    }
    Ok(libraries)
}

fn held_by_copy(libraries: &[Connection], id: &str) -> Result<bool, String> {
    for db in libraries {
        if db
            .prepare_cached("SELECT 1 FROM resource_blobs WHERE id=?1")
            .and_then(|mut stmt| stmt.exists([id]))
            .map_err(|e| e.to_string())?
        {
            return Ok(true);
        }
    }
    Ok(false)
}

pub(crate) fn inventory(
    db: &Connection,
    root: &Path,
    pinned: &HashSet<String>,
    app_root: &Path,
) -> Result<Value, String> {
    safe_root(root)?;
    let held: bool = db
        .query_row(
            include_str!("../../../../packages/db-schema/schema/replica-resource-gc-held.sql"),
            [],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    let mut used = 0u64;
    let mut blobs = Vec::new();
    let mut chunks = Vec::new();
    for folder in ["blobs", "chunks"] {
        let entries = match fs::read_dir(root.join(folder)) {
            Ok(value) => value,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e.to_string()),
        };
        for entry in entries {
            let entry = entry.map_err(|e| e.to_string())?;
            let info = entry.path().symlink_metadata().map_err(|e| e.to_string())?;
            if info.is_file() && !info.file_type().is_symlink() {
                if !held
                    && folder == "chunks"
                    && entry
                        .file_name()
                        .to_str()
                        .and_then(|name| name.strip_suffix(".part.quarantine"))
                        .is_some_and(|hash| {
                            hash.len() == 64
                                && hash
                                    .bytes()
                                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                        })
                {
                    fs::remove_file(entry.path()).map_err(|e| e.to_string())?;
                } else {
                    used += info.len();
                    let name = entry.file_name();
                    let suffix = if folder == "blobs" { ".bin" } else { ".part" };
                    if let Some(id) = name.to_str().and_then(|name| name.strip_suffix(suffix)) {
                        if id.len() == 64
                            && id
                                .bytes()
                                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                        {
                            if folder == "blobs" {
                                blobs.push(id.to_owned());
                            } else {
                                chunks.push(id.to_owned());
                            }
                        }
                    }
                }
            }
        }
    }
    // 覆盖同步的平铺文件尚未打开时不在本机回执中，只接管当前库清单持有的原件。
    match fs::read_dir(app_root.join("resources")) {
        Ok(entries) => {
            let mut known: HashSet<_> = blobs.iter().cloned().collect();
            let mut owned = db
                .prepare("SELECT 1 FROM resource_blobs WHERE id=?1")
                .map_err(|e| e.to_string())?;
            for entry in entries {
                let entry = entry.map_err(|e| e.to_string())?;
                let name = entry.file_name();
                let Some(id) = name
                    .to_str()
                    .and_then(|name| name.strip_prefix("tau-blob-"))
                    .and_then(|name| name.strip_suffix(".bin"))
                else {
                    continue;
                };
                if id.len() == 64
                    && id
                        .bytes()
                        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                    && known.insert(id.to_owned())
                    && entry.file_type().map_err(|e| e.to_string())?.is_file()
                    && owned.exists([id]).map_err(|e| e.to_string())?
                {
                    blobs.push(id.to_owned());
                }
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
        Err(e) => return Err(e.to_string()),
    }
    let recent = access_path(db, root).and_then(|path| read_access(&path));
    let mut statement = db
        .prepare(
            "WITH recent AS MATERIALIZED (SELECT key AS id,value AS time FROM json_each(?1))
         SELECT b.id,b.manifest FROM resource_local_files f
         JOIN resource_blobs b ON b.id=f.blob_id
         LEFT JOIN replica_resource_cache c ON c.blob_id=b.id
         LEFT JOIN recent ON recent.id=b.id
         ORDER BY COALESCE(recent.time,c.last_access,0),b.id",
        )
        .map_err(|e| e.to_string())?;
    let rows = statement
        .query_map(
            [recent
                .as_ref()
                .and_then(|values| serde_json::to_string(values).ok())],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
        )
        .map_err(|e| e.to_string())?;
    // 其他库暂时不可读时暂停淘汰，仍允许当前库核对本机原件并继续传输。
    let Ok(libraries) = sharing_libraries(db, app_root, root) else {
        return Ok(
            json!({"usedBytes":used,"recent":recent,"candidates":[],"blobs":blobs,"chunks":chunks}),
        );
    };
    let mut candidates = Vec::new();
    for row in rows {
        let (id, raw) = row.map_err(|e| e.to_string())?;
        if pinned.contains(&id)
            || held_by_copy(&libraries, &id).unwrap_or(true)
            || crate::replica_resource_files::unavailable(&raw, &id)?
        {
            continue;
        }
        candidates.push(json!({ "id": id, "manifest": raw }));
        if candidates.len() == 16 {
            break;
        }
    }
    Ok(
        json!({"usedBytes": used, "recent": recent, "candidates": candidates, "blobs": blobs, "chunks": chunks}),
    )
}

pub(crate) fn evict(
    db: &mut Connection,
    app_root: &Path,
    root: &Path,
    manifest: &Manifest,
    pinned: &HashSet<String>,
    check: &dyn Fn() -> Result<(), String>,
) -> Result<u64, String> {
    check()?;
    let held: bool = db
        .query_row(
            include_str!("../../../../packages/db-schema/schema/replica-resource-gc-held.sql"),
            [],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    if held || pinned.contains(&manifest.root_hash) {
        return Ok(0);
    }
    // 清单列举和云端核验期间可能创建副本，在文件锁和活动库锁内重查。
    let Ok(libraries) = sharing_libraries(db, app_root, root) else {
        return Ok(0);
    };
    if held_by_copy(&libraries, &manifest.root_hash).unwrap_or(true) {
        return Ok(0);
    }
    safe_root(root)?;
    let mut tx = crate::database::capture::transaction(db).map_err(|e| e.to_string())?;
    // 盘点后缺件可能已由前台撤销路径，此时不能再把它标为主动淘汰。
    let removed = tx
        .execute(
            "DELETE FROM resource_local_files WHERE blob_id=?1",
            [&manifest.root_hash],
        )
        .map_err(|e| e.to_string())?;
    if removed == 0 {
        tx.rollback().map_err(|e| e.to_string())?;
        return Ok(0);
    }
    tx.set_resource_evicted(&manifest.root_hash, true)
        .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    let paths = std::iter::once(crate::replica_resource_files::file_path(root, manifest)).chain(
        manifest
            .chunks
            .iter()
            // 不同清单也能共享分片，其他库可能只有分片尚未组装原件。
            .filter(|_| libraries.is_empty())
            .map(|part| root.join("chunks").join(format!("{}.part", part.sha256))),
    );
    let mut freed = 0;
    for path in paths {
        check()?;
        let info = match fs::symlink_metadata(&path) {
            Ok(info) => info,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e.to_string()),
        };
        if !info.is_file() || info.file_type().is_symlink() {
            continue;
        }
        fs::remove_file(path).map_err(|e| e.to_string())?;
        freed += info.len();
    }
    Ok(freed)
}

pub(crate) fn safe_root(root: &Path) -> Result<(), String> {
    for path in [root.to_owned(), root.join("blobs"), root.join("chunks")] {
        match fs::symlink_metadata(path) {
            Ok(info) if info.is_dir() && !info.file_type().is_symlink() => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            _ => return Err("RESOURCE_CACHE_INVALID: 缓存目录不是普通目录".into()),
        }
    }
    Ok(())
}
