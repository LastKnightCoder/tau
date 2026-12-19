use super::{
    capture_exchange::{CaptureScope, METADATA},
    replica_commit, replica_exchange, replica_registration, replica_snapshot,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::Connection;
use std::path::{Path, PathBuf};

pub(super) fn protect(
    db: &Connection,
    root: &Path,
    scope: &CaptureScope,
) -> Result<PathBuf, String> {
    save_protected(db, root, scope, &uuid::Uuid::new_v4().to_string())
}

// 首次隔离的副本保留不动。后续副本通过 quick_check 后原子轮替，不随队列摘要累积。
pub(super) fn protect_capture(
    db: &Connection,
    root: &Path,
    scope: &CaptureScope,
    entering_isolation: bool,
) -> Result<PathBuf, String> {
    let key = crate::chunked_sync::hash(&serde_json::to_vec(scope).map_err(|_| INVALID)?);
    let first = format!("{key}-first");
    if entering_isolation
        && !backup_directory(root, scope)
            .join(format!("before-recovery-{first}.db"))
            .try_exists()
            .map_err(|_| "REPLICA_BACKUP_FAILED")?
    {
        return save_protected(db, root, scope, &first);
    }
    save_protected(db, root, scope, &format!("{key}-latest"))
}

fn backup_directory(root: &Path, scope: &CaptureScope) -> PathBuf {
    root.join("backup")
        .join(crate::chunked_sync::hash(scope.database.as_bytes()))
}

fn save_protected(
    db: &Connection,
    root: &Path,
    scope: &CaptureScope,
    key: &str,
) -> Result<PathBuf, String> {
    replica_snapshot::validate_generation(db, scope)?;
    replica_exchange::validate_identity(db, scope)?;
    let directory = backup_directory(root, scope);
    let name = format!("before-recovery-{key}.db");
    let stamp = replica_commit::token(db)?;
    replica_registration::save_backup(db, &directory, &name, Some(scope))?;
    if replica_commit::token(db)? != stamp {
        return Err("REPLICA_PLAN_STALE".into());
    }
    Ok(directory.join(name))
}

const STALE: &str = "REPLICA_PLAN_STALE";
const INVALID: &str = "REPLICA_REPAIR_INVALID";

struct RepairPlan {
    token: String,
    owner: String,
    scope: CaptureScope,
    expected: String,
    changes: Vec<u8>,
}

// 同时只有一个活动资料库，新预览替换上一次未确认的方案。
static PLAN: std::sync::Mutex<Option<RepairPlan>> = std::sync::Mutex::new(None);

fn validate(db: &Connection, scope: &CaptureScope) -> Result<(), String> {
    replica_snapshot::validate_generation(db, scope)?;
    replica_exchange::validate_state(db, scope)?;
    if db
        .prepare("SELECT 1 FROM replica_capture_parts LIMIT 1")
        .and_then(|mut stmt| stmt.exists([]))
        .map_err(|e| e.to_string())?
    {
        return Err("REPLICA_CAPTURE_PENDING".into());
    }
    Ok(())
}

pub(super) fn preview(
    db: &Connection,
    scope: &CaptureScope,
    owner: &str,
    expected: &str,
    encoded: &str,
    digest: &str,
) -> Result<(String, Vec<String>), String> {
    const LIMIT: usize = 8 * 1024 * 1024;
    validate(db, scope)?;
    if replica_commit::token(db)? != expected {
        return Err(STALE.into());
    }
    if encoded.len() > LIMIT.div_ceil(3) * 4 {
        return Err(INVALID.into());
    }
    let changes = STANDARD.decode(encoded).map_err(|_| INVALID)?;
    if changes.is_empty() || changes.len() > LIMIT || crate::chunked_sync::hash(&changes) != digest
    {
        return Err(INVALID.into());
    }
    let mut affected = Vec::new();
    replica_commit::Changes::Flat(&changes).prepare(|row| {
        if affected.len() >= 1024
            || row.operation() != "update"
            || row.indirect()
            || METADATA.contains(&row.table())
            || !scope
                .configuration
                .tables
                .iter()
                .any(|table| table == row.table())
        {
            return Err(INVALID.into());
        }
        affected.push(row.table().to_owned());
        Ok(())
    })?;
    if affected.is_empty() {
        return Err(INVALID.into());
    }
    let token = uuid::Uuid::new_v4().to_string();
    *PLAN.lock().map_err(|_| STALE)? = Some(RepairPlan {
        token: token.clone(),
        owner: owner.to_owned(),
        scope: scope.clone(),
        expected: expected.to_owned(),
        changes,
    });
    Ok((token, affected))
}

pub(super) fn repair(
    db: &Connection,
    root: &Path,
    scope: &CaptureScope,
    owner: &str,
    token: &str,
) -> Result<PathBuf, String> {
    let plan = {
        let mut slot = PLAN.lock().map_err(|_| STALE)?;
        let plan = slot.as_ref().ok_or(STALE)?;
        if plan.token != token
            || plan.owner != owner
            || plan.scope.database != scope.database
            || plan.scope.configuration != scope.configuration
        {
            return Err(STALE.into());
        }
        slot.take().ok_or(STALE)?
    };
    if replica_commit::token(db)? != plan.expected {
        return Err(STALE.into());
    }
    validate(db, scope)?;
    let backup = protect(db, root, scope)?;
    let prepared = replica_commit::Changes::Flat(&plan.changes).prepare(|_| Ok(()))?;
    let mut observed = scope.configuration.tables.clone();
    observed.extend(METADATA.iter().map(|n| n.to_string()));
    prepared
        .commit(
            db,
            &plan.expected,
            &Default::default(),
            &observed,
            || validate(db, scope),
            || {
                validate(db, scope)?;
                if db
                    .prepare("PRAGMA foreign_key_check")
                    .and_then(|mut s| s.exists([]))
                    .map_err(|e| e.to_string())?
                {
                    return Err(INVALID.into());
                }
                Ok(())
            },
        )?
        .ok_or(STALE)?;
    Ok(backup)
}

// 附件由本机共用资源池保存，AI 会话文件随库名隔离。
pub(super) fn copy_sessions(root: &Path, name: &str, target: &Path) -> Result<(), String> {
    fn copy(from: &Path, to: &Path) -> std::io::Result<()> {
        if !from.symlink_metadata()?.is_dir() {
            return Err(std::io::ErrorKind::InvalidData.into());
        }
        std::fs::create_dir(to)?;
        for item in std::fs::read_dir(from)? {
            let item = item?;
            let output = to.join(item.file_name());
            let kind = item.file_type()?;
            if kind.is_dir() {
                copy(&item.path(), &output)?;
            } else if kind.is_file() {
                std::fs::copy(item.path(), output)?;
            } else {
                return Err(std::io::ErrorKind::InvalidData.into());
            }
        }
        Ok(())
    }
    let source = crate::library_files::auxiliary_path(
        root,
        name,
        "sessions",
        name.strip_suffix(".db").unwrap_or(name),
    );
    if source.try_exists().map_err(|e| e.to_string())? {
        copy(
            &source,
            &target
                .parent()
                .ok_or("RECOVERY_UNAVAILABLE")?
                .join("sessions"),
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}
