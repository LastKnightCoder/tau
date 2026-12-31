//! 仅 pending 可回滚。设置与删除凭据一起原子提交后，暂存目录才可进入清扫区。
use super::{DELETING_DIR_NAME, RECOVERY};
use crate::database::replica_library::{claim_file, directory, sync_directory};
use serde::{Deserialize, Serialize};
use std::{
    fs, io,
    path::{Component, Path, PathBuf},
};
use uuid::Uuid;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    id: String,
    name: String,
    paths: Vec<PathBuf>,
}

pub(super) struct Pending {
    pub id: String,
    pub directory: PathBuf,
}

fn move_new(from: &Path, to: &Path) -> Result<(), String> {
    #[cfg(any(target_vendor = "apple", target_os = "android", target_os = "linux"))]
    {
        use rustix::fs::{renameat_with, RenameFlags, CWD};
        renameat_with(CWD, from, CWD, to, RenameFlags::NOREPLACE).map_err(|e| e.to_string())?;
    }
    #[cfg(not(any(target_vendor = "apple", target_os = "android", target_os = "linux")))]
    {
        if to.try_exists().map_err(|e| e.to_string())? {
            return Err(RECOVERY.into());
        }
        fs::rename(from, to).map_err(|e| e.to_string())?;
    }
    sync_directory(to.parent().ok_or(RECOVERY)?)?;
    if from.parent() != to.parent() {
        sync_directory(from.parent().ok_or(RECOVERY)?)?;
    }
    Ok(())
}

fn exists(path: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(path) {
        Ok(meta) if !meta.is_symlink() => Ok(true),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        _ => Err(RECOVERY.into()),
    }
}

pub(super) fn original_path(root: &Path, relative: &Path) -> Result<PathBuf, String> {
    if relative.as_os_str().is_empty()
        || relative.starts_with(DELETING_DIR_NAME)
        || relative
            .components()
            .any(|c| !matches!(c, Component::Normal(_)))
    {
        return Err(RECOVERY.into());
    }
    let path = root.join(relative);
    for parent in path.ancestors().skip(1).take_while(|p| *p != root) {
        if !fs::symlink_metadata(parent).is_ok_and(|meta| meta.is_dir()) {
            return Err(RECOVERY.into());
        }
    }
    Ok(path)
}

pub(super) fn stage(root: &Path, name: &str, paths: &[PathBuf]) -> Result<Pending, String> {
    let trash = root.join(DELETING_DIR_NAME);
    directory(&trash)?;
    sync_directory(root)?;
    let manifest = Manifest {
        id: Uuid::new_v4().to_string(),
        name: name.into(),
        paths: paths
            .iter()
            .map(|p| {
                p.strip_prefix(root)
                    .map(Path::to_owned)
                    .map_err(|e| e.to_string())
            })
            .collect::<Result<_, _>>()?,
    };
    for relative in &manifest.paths {
        original_path(root, relative)?;
    }
    let new = trash.join(&manifest.id);
    fs::create_dir(&new).map_err(|e| e.to_string())?;
    let bytes = serde_json::to_vec(&manifest).map_err(|e| e.to_string())?;
    claim_file(&new, "manifest.json", &bytes)?;
    let pending = trash.join("pending");
    move_new(&new, &pending)?;
    for (index, relative) in manifest.paths.iter().enumerate() {
        let original = original_path(root, relative)?;
        move_new(&original, &pending.join(index.to_string()))?;
    }
    Ok(Pending {
        id: manifest.id,
        directory: pending,
    })
}

impl Pending {
    pub(super) fn finish(self, root: &Path) -> Result<(), String> {
        // 先确保持久化设置替换，再丢弃恢复所需的路径清单。
        sync_directory(root)?;
        let released = root.join(DELETING_DIR_NAME).join(self.id);
        move_new(&self.directory, &released)?;
        fs::remove_dir_all(released).map_err(|e| e.to_string())
    }
}

fn valid_id(name: &str) -> bool {
    Uuid::try_parse(name).is_ok_and(|id| id.to_string() == name)
}

fn read_manifest(pending: &Path) -> Result<Manifest, String> {
    let file = pending.join("manifest.json");
    if !fs::symlink_metadata(&file).is_ok_and(|m| m.is_file()) {
        return Err(RECOVERY.into());
    }
    let manifest: Manifest =
        serde_json::from_slice(&fs::read(file).map_err(|_| RECOVERY)?).map_err(|_| RECOVERY)?;
    if !valid_id(&manifest.id)
        || manifest.paths.is_empty()
        || crate::setting::stored_database_name(&manifest.name)? != manifest.name
    {
        return Err(RECOVERY.into());
    }
    Ok(manifest)
}

pub(crate) fn check_available(root: &Path, name: &str) -> Result<(), String> {
    let trash = root.join(DELETING_DIR_NAME);
    if !exists(&trash)? || !trash.is_dir() {
        return Ok(());
    }
    let pending = trash.join("pending");
    if exists(&pending)? && read_manifest(&pending)?.name == name {
        return Err(RECOVERY.into());
    }
    Ok(())
}

fn resolve_pending(root: &Path, pending: PathBuf) -> Result<(), String> {
    let manifest = read_manifest(&pending)?;
    // 不能用设置自愈产生的默认空列表推断注销已完成。
    let raw = fs::read(root.join("setting.json")).map_err(|_| RECOVERY)?;
    let setting: serde_json::Value = serde_json::from_slice(&raw).map_err(|_| RECOVERY)?;
    if setting
        .pointer("/database/lastDeletion")
        .and_then(|v| v.as_str())
        != Some(&manifest.id)
    {
        if !crate::setting::get_database_items(&setting)
            .iter()
            .any(|d| d.name == manifest.name)
        {
            return Err(RECOVERY.into());
        }
        for (index, relative) in manifest.paths.iter().enumerate().rev() {
            let original = original_path(root, relative)?;
            let staged = pending.join(index.to_string());
            match (exists(&staged)?, exists(&original)?) {
                (true, false) => move_new(&staged, &original)?,
                (false, true) => {}
                _ => return Err(RECOVERY.into()),
            }
        }
        if fs::read_dir(&pending)
            .map_err(|_| RECOVERY)?
            .any(|e| !e.is_ok_and(|f| f.file_name() == "manifest.json"))
        {
            return Err(RECOVERY.into());
        }
    }
    Pending {
        id: manifest.id,
        directory: pending,
    }
    .finish(root)
}

pub(super) fn recover(root: &Path) -> Result<(), String> {
    let trash = root.join(DELETING_DIR_NAME);
    if !exists(&trash)? || !trash.is_dir() {
        return Ok(());
    }
    let pending = trash.join("pending");
    if exists(&pending)? {
        resolve_pending(root, pending).map_err(|e| format!("{RECOVERY}: {e}"))?;
    }
    for entry in fs::read_dir(&trash).map_err(|_| RECOVERY)? {
        let entry = entry.map_err(|_| RECOVERY)?;
        if valid_id(&entry.file_name().to_string_lossy())
            && entry.file_type().is_ok_and(|m| m.is_dir())
        {
            if let Err(error) = fs::remove_dir_all(entry.path()) {
                crate::logger::warn(format!("[database] 删除暂存清理延后: {error}"));
            }
        }
    }
    let _ = fs::remove_dir(trash);
    Ok(())
}
