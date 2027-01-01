use super::{DatabaseDeleteInfo, DatabaseItem, DatabaseSyncState, UNAVAILABLE};
use crate::database::{manual_space, replica_library_publication as publication};
use crate::{library_files, library_resources, setting};
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use std::{
    collections::HashSet,
    fs, io,
    path::{Path, PathBuf},
};

pub(super) struct Plan {
    pub info: DatabaseDeleteInfo,
    pub paths: Vec<PathBuf>,
    pub resources: Option<PathBuf>,
}

enum Layout {
    Managed(PathBuf),
    Published(PathBuf),
    Legacy,
}

struct Library {
    main: PathBuf,
    layout: Layout,
    state: DatabaseSyncState,
    source: Option<String>,
    generation: Option<String>,
}

fn metadata(path: &Path) -> Result<Option<fs::Metadata>, String> {
    match fs::symlink_metadata(path) {
        Ok(meta) if !meta.is_symlink() => Ok(Some(meta)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        _ => Err(UNAVAILABLE.into()),
    }
}

fn read_library(root: &Path, item: &DatabaseItem) -> Result<Library, String> {
    let name = &item.name;
    let main = setting::resolve_database_path_at(root, name)?;
    let published = publication::reservation(root, name)?;
    let layout = if let Some(record) = &published {
        Layout::Published(publication::publication_namespace_dir(
            root,
            &record.request.name,
        )?)
    } else if main == root.join(name) {
        Layout::Legacy
    } else {
        let dir = library_files::library_dir(root, name);
        if !metadata(&root.join("libraries"))?.is_some_and(|m| m.is_dir())
            || !metadata(&dir)?.is_some_and(|m| m.is_dir())
            || !metadata(&dir.join("name"))?
                .is_some_and(|m| m.is_file() && m.len() == name.len() as u64)
            || fs::read(dir.join("name")).map_err(|_| UNAVAILABLE)? != name.as_bytes()
        {
            return Err(UNAVAILABLE.into());
        }
        Layout::Managed(dir)
    };
    if !metadata(&main)?.is_some_and(|m| m.is_file()) {
        return Err(UNAVAILABLE.into());
    }
    let db = Connection::open_with_flags(
        root.canonicalize()
            .map_err(|e| e.to_string())?
            .join(main.strip_prefix(root).map_err(|_| UNAVAILABLE)?),
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )
    .map_err(|e| e.to_string())?;
    db.execute_batch("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN;")
        .map_err(|e| e.to_string())?;
    let table = |name| db.table_exists(None, name).map_err(|e| e.to_string());
    if !table("cards")? {
        return Err(UNAVAILABLE.into());
    }
    let source = if table("library_identity")? {
        db.query_row(
            "SELECT source_id FROM library_identity WHERE id=1",
            [],
            |r| r.get::<_, String>(0),
        )
        .optional()
        .map_err(|e| e.to_string())?
        .filter(|id| !id.is_empty())
    } else {
        None
    };
    let generation = if table("schema_meta")? {
        db.query_row(
            "SELECT value FROM schema_meta WHERE key='local_generation'",
            [],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?
    } else {
        None
    };
    let incremental = table("replica_state")?
        && db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM replica_state WHERE id='main')",
                [],
                |r| r.get::<_, bool>(0),
            )
            .map_err(|e| e.to_string())?;
    // 退出增量后发布记录仍定位原目录，本机建好基线也不能证明云端收到了它。
    let paired = if let Some(record) = published {
        publication::validate_existing(root, name, &db)?;
        incremental && !publication::overwrite_location(&db, &record)?
    } else {
        false
    };
    Ok(Library {
        main,
        layout,
        source,
        generation,
        state: DatabaseSyncState {
            name: name.clone(),
            version: item.version,
            is_incremental_synced: incremental,
            is_synced: item.version > 0 || paired,
        },
    })
}

pub(super) fn sync_state(root: &Path, item: &DatabaseItem) -> Result<DatabaseSyncState, String> {
    Ok(read_library(root, item)?.state)
}

fn physical_names(root: &Path, items: &[DatabaseItem]) -> Result<HashSet<String>, String> {
    let mut names: HashSet<_> = items.iter().map(|i| i.name.clone()).collect();
    names.extend(library_files::managed_names(root)?);
    let retained = root.join("replica-libraries");
    if metadata(&retained)?.is_some() {
        for entry in fs::read_dir(retained).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            let filename = entry.file_name();
            let name = filename.to_str().ok_or(UNAVAILABLE)?;
            if publication::reservation(root, name)?.is_none() {
                return Err(UNAVAILABLE.into());
            }
        }
    }
    // 已落位但尚未补登记的配对库和旧平面库也可能持有原件。
    for (dir, suffix) in [
        (root.join("replica-publications"), ".json"),
        (root.to_owned(), ""),
    ] {
        if metadata(&dir)?.is_none() {
            continue;
        }
        for entry in fs::read_dir(dir).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            let filename = entry.file_name();
            let Some(name) = filename
                .to_str()
                .and_then(|s| s.strip_suffix(suffix))
                .filter(|n| n.ends_with(".db"))
            else {
                continue;
            };
            if setting::stored_database_name(name)?.as_str() != name {
                return Err(UNAVAILABLE.into());
            }
            if suffix.is_empty() {
                if library_files::main_path(root, name) != entry.path() {
                    return Err(UNAVAILABLE.into());
                }
            } else {
                // 同名的其他物理库和保留代不能被按名称去重后漏掉。
                if metadata(&root.join(name))?.is_some()
                    || metadata(&library_files::library_dir(root, name))?.is_some()
                    || fs::read_dir(publication::publication_namespace_dir(root, name)?)
                        .map_err(|e| e.to_string())?
                        .count()
                        != 1
                {
                    return Err(UNAVAILABLE.into());
                }
            }
            names.insert(name.to_owned());
        }
    }
    Ok(names)
}

fn shared(
    root: &Path,
    target: &Library,
    names: &HashSet<String>,
    source: &str,
) -> Result<bool, String> {
    for name in names {
        if name == &target.state.name {
            continue;
        }
        let other = read_library(
            root,
            &DatabaseItem {
                name: name.clone(),
                version: 0,
            },
        )?;
        if other.source.as_deref().is_none_or(|id| id == source) {
            return Ok(true);
        }
    }
    Ok(false)
}

fn sqlite_files(main: &Path, paths: &mut Vec<PathBuf>) -> Result<(), String> {
    for ext in ["", "-wal", "-shm", "-journal"] {
        let mut path = main.as_os_str().to_owned();
        path.push(ext);
        let path = PathBuf::from(path);
        if let Some(meta) = metadata(&path)? {
            if !meta.is_file() {
                return Err(UNAVAILABLE.into());
            }
            paths.push(path);
        }
    }
    Ok(())
}

fn owned_paths(
    root: &Path,
    db: &Library,
    items: &[DatabaseItem],
    owners: Option<&HashSet<String>>,
) -> Result<Vec<PathBuf>, String> {
    let name = &db.state.name;
    let mut paths = Vec::new();
    if metadata(&library_files::install_journal(root, name))?.is_some() {
        return Err(UNAVAILABLE.into());
    }
    match &db.layout {
        Layout::Managed(dir) => paths.push(dir.clone()),
        Layout::Published(ns) => {
            let target = db.main.parent().ok_or(UNAVAILABLE)?;
            if target.parent() != Some(ns) {
                return Err(UNAVAILABLE.into());
            }
            paths.push(publication::publication_record_path(root, name)?);
            let mut entries = fs::read_dir(ns).map_err(|_| UNAVAILABLE)?;
            let first = entries
                .next()
                .ok_or(UNAVAILABLE)?
                .map_err(|_| UNAVAILABLE)?;
            // 仅在当前代是唯一内容时移走整个命名目录，以便以后重新配对。
            if first.path() == target && entries.next().is_none() {
                paths.push(ns.clone());
            } else {
                paths.push(target.to_owned());
            }
        }
        Layout::Legacy => {
            sqlite_files(&db.main, &mut paths)?;
            sqlite_files(&library_files::index_path(&db.main), &mut paths)?;
            paths.extend(manual_space::owned_snapshots(&db.main)?);
        }
    }
    let stem = name.strip_suffix(".db").ok_or(UNAVAILABLE)?;
    let key = setting::database_name_key(name);
    let ambiguous = items
        .iter()
        .any(|i| i.name != *name && setting::database_name_key(&i.name) == key);
    if ambiguous && matches!(db.layout, Layout::Legacy) {
        let identity = crate::data_change_scope::identity(&db.main)?;
        for other in items
            .iter()
            .filter(|i| i.name != *name && setting::database_name_key(&i.name) == key)
        {
            let path = setting::resolve_database_path_at(root, &other.name)?;
            if crate::data_change_scope::identity(&path)? == identity {
                return Err(UNAVAILABLE.into());
            }
        }
    }
    let Some(owners) = owners else {
        return Ok(paths);
    };
    if ambiguous
        || owners
            .iter()
            .any(|other| other != name && setting::database_name_key(other) == key)
    {
        return Ok(paths);
    }
    for group in ["sessions", "ai-journals", "vibe-learning"] {
        if group != "vibe-learning" && matches!(db.layout, Layout::Managed(_)) {
            continue;
        }
        let directory = if group == "vibe-learning" {
            // 旧版学习资料按去掉全部 .db 后缀的名字存放，和 AI 会话的规则不同。
            let learning = name.trim_end_matches(".db");
            if owners.iter().any(|other| {
                let folder = other.trim_end_matches(".db");
                other != name
                    && (matches!(folder, "" | "." | "..")
                        || folder.to_lowercase() == learning.to_lowercase())
            }) {
                continue;
            }
            learning
        } else {
            stem
        };
        if matches!(directory, "" | "." | "..") || directory.len() > 255 {
            continue;
        }
        let path = root.join(group).join(directory);
        if metadata(&path)?.is_some_and(|m| m.is_dir()) {
            paths.push(path);
        }
    }
    Ok(paths)
}

fn size(path: &Path) -> io::Result<u64> {
    let meta = fs::symlink_metadata(path)?;
    if meta.is_dir() {
        return fs::read_dir(path)?.try_fold(0u64, |bytes, entry| {
            Ok(bytes.saturating_add(size(&entry?.path())?))
        });
    }
    Ok(if meta.is_file() { meta.len() } else { 0 })
}

pub(super) fn inspect(
    root: &Path,
    item: &DatabaseItem,
    items: &[DatabaseItem],
) -> Result<Plan, String> {
    let db = read_library(root, item)?;
    let owners = physical_names(root, items)
        .map_err(|e| {
            crate::logger::warn(format!("[database] 无法核实全部库名，保留外围文件: {e}"));
        })
        .ok();
    let mut paths = owned_paths(root, &db, items, owners.as_ref())?;
    let mut shared_resources = false;
    let mut resources = None;
    if let Some(source) = &db.source {
        let dir = library_resources::directory(root, source);
        if metadata(&dir)?.is_some_and(|m| m.is_dir()) {
            shared_resources = owners.as_ref().is_none_or(|names| {
                shared(root, &db, names, source).unwrap_or_else(|error| {
                    crate::logger::warn(format!("[database] 无法核实附件归属，保留原件: {error}"));
                    true
                })
            });
            if !shared_resources {
                paths.push(dir.clone());
                resources = Some(dir);
            }
        }
    }
    paths.sort();
    let mut estimated_bytes = 0u64;
    let mut originals = Vec::new();
    for path in &paths {
        let relative = path.strip_prefix(root).map_err(|_| UNAVAILABLE)?;
        super::journal::original_path(root, relative)?;
        estimated_bytes = estimated_bytes.saturating_add(size(path).map_err(|e| e.to_string())?);
        originals.push((relative, crate::data_change_scope::identity(path)?));
    }
    let evidence = serde_json::to_vec(&(
        &db.state,
        db.source,
        db.generation,
        crate::data_change_scope::identity(&db.main)?,
        originals,
    ))
    .map_err(|e| e.to_string())?;
    Ok(Plan {
        paths,
        resources,
        info: DatabaseDeleteInfo {
            state: db.state,
            target_id: crate::chunked_sync::hash(&evidence),
            estimated_bytes,
            shared_resources,
        },
    })
}
