mod journal;
mod plan;

pub(crate) use journal::check_available;

use crate::models::{DatabaseDeleteInfo, DatabaseItem, DatabaseSyncState, DeleteDatabaseResponse};
use crate::setting::{
    get_active_database_name, get_database_items, load_or_init_setting_at, mutate_setting_value_at,
    remove_database_entry, stored_database_name,
};
#[cfg(test)]
use std::{fs, path::PathBuf};
use std::{
    path::Path,
    sync::{Mutex, MutexGuard},
};
use tauri::AppHandle;

const DELETING_DIR_NAME: &str = ".deleting";
const UNAVAILABLE: &str = "DB_DELETE_UNAVAILABLE";
const RECOVERY: &str = "DB_DELETE_RECOVERY";
const CHANGED: &str = "DB_DELETE_CHANGED";

// 发布和启动补登记都可能在核对共享来源后改变本机目录。
pub(crate) fn lock_catalog() -> Result<MutexGuard<'static, ()>, String> {
    static CATALOG: Mutex<()> = Mutex::new(());
    CATALOG.lock().map_err(|_| RECOVERY.into())
}

pub(crate) fn recover_pending(root: &Path) -> Result<(), String> {
    journal::recover(root)
}

fn target<'a>(items: &'a [DatabaseItem], name: &str) -> Result<&'a DatabaseItem, String> {
    let name = stored_database_name(name)?;
    items
        .iter()
        .find(|db| db.name == name)
        .ok_or_else(|| "DB_NOT_FOUND".into())
}

pub(super) fn list_database_sync_states_at(root: &Path) -> Result<Vec<DatabaseSyncState>, String> {
    let _catalog = lock_catalog()?;
    let items = get_database_items(&load_or_init_setting_at(root)?);
    Ok(items
        .iter()
        .filter_map(|item| {
            plan::sync_state(root, item)
                .map_err(|e| {
                    crate::logger::warn(format!("[database] 无法读取同步状态: {e}"));
                })
                .ok()
        })
        .collect())
}

fn inspect(root: &Path, item: &DatabaseItem, items: &[DatabaseItem]) -> Result<plan::Plan, String> {
    plan::inspect(root, item, items).map_err(|e| format!("{UNAVAILABLE}: {e}"))
}

pub(crate) fn inspect_database_delete_at(
    root: &Path,
    name: &str,
) -> Result<DatabaseDeleteInfo, String> {
    let _catalog = lock_catalog()?;
    check_available(root, name)?;
    let items = get_database_items(&load_or_init_setting_at(root)?);
    Ok(inspect(root, target(&items, name)?, &items)?.info)
}

fn check_target(setting: &serde_json::Value, name: &str) -> Result<Vec<DatabaseItem>, String> {
    let items = get_database_items(setting);
    let item = target(&items, name)?;
    if get_active_database_name(setting) == item.name {
        return Err("DB_DELETE_ACTIVE".into());
    }
    if items.len() <= 1 {
        return Err("DB_DELETE_LAST".into());
    }
    Ok(items)
}

pub(crate) fn delete_database_at(
    root: &Path,
    name: &str,
    target_id: &str,
) -> Result<DeleteDatabaseResponse, String> {
    let _catalog = lock_catalog()?;
    journal::recover(root)?;
    let name = stored_database_name(name)?;
    let items = check_target(&load_or_init_setting_at(root)?, &name)?;
    let _lease = super::replica_library_lock::acquire(root, &name)?;
    super::schema::evict_cached_connection(&name);
    let plan = inspect(root, target(&items, &name)?, &items)?;
    if plan.info.target_id != target_id {
        return Err(CHANGED.into());
    }
    let pins = plan
        .resources
        .as_deref()
        .map(crate::replica_resource_cache::pins)
        .transpose()?;
    let _guard = if let Some(pins) = &pins {
        let guard = pins.lock().map_err(|_| UNAVAILABLE)?;
        if !guard.is_empty() {
            return Err("SYNC_BUSY".into());
        }
        Some(guard)
    } else {
        None
    };
    let index = super::reconcile::idle_for_delete(&name)?;
    let commit = mutate_setting_value_at(root, |current| {
        let current_items = check_target(current, &name)?;
        if !current_items
            .iter()
            .map(|i| (&i.name, i.version))
            .eq(items.iter().map(|i| (&i.name, i.version)))
            || !remove_database_entry(current, &name)
        {
            return Err(CHANGED.into());
        }
        let pending = journal::stage(root, &name, &plan.paths)?;
        current["database"]["lastDeletion"] = serde_json::json!(pending.id);
        Ok((
            pending,
            get_active_database_name(current),
            get_database_items(current),
        ))
    });
    let (pending, active_database, databases) = match commit {
        Ok(result) => result,
        Err(error) => {
            journal::recover(root).map_err(|e| format!("{RECOVERY}: {e}"))?;
            return Err(match error.as_str() {
                CHANGED | "DB_DELETE_ACTIVE" | "DB_DELETE_LAST" | "DB_NOT_FOUND" => error,
                _ => format!("DB_DELETE_FAILED: {error}"),
            });
        }
    };
    drop(index);
    if let Err(error) = crate::data_change_scope::invalidate(root, &name) {
        crate::logger::warn(format!("[database] 变更作用域清理失败: {error}"));
    }
    let freed_bytes = match pending.finish(root) {
        Ok(()) => plan.info.estimated_bytes,
        Err(error) => {
            crate::logger::warn(format!("[database] 删除已提交，清理延后: {error}"));
            0
        }
    };
    Ok(DeleteDatabaseResponse {
        deleted_database: name,
        freed_bytes,
        shared_resources_kept: plan.info.shared_resources,
        active_database,
        databases,
    })
}

#[tauri::command]
pub async fn list_database_sync_states(app: AppHandle) -> Result<Vec<DatabaseSyncState>, String> {
    let root = crate::setting::resolve_app_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || list_database_sync_states_at(&root))
        .await
        .map_err(|_| UNAVAILABLE.to_string())?
}

#[tauri::command]
pub async fn inspect_database_delete(
    app: AppHandle,
    name: String,
) -> Result<DatabaseDeleteInfo, String> {
    let root = crate::setting::resolve_app_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || inspect_database_delete_at(&root, &name))
        .await
        .map_err(|_| UNAVAILABLE.to_string())?
}

#[tauri::command]
pub async fn delete_database(
    app: AppHandle,
    name: String,
    target_id: String,
) -> Result<DeleteDatabaseResponse, String> {
    let root = crate::setting::resolve_app_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let _switch = crate::ai::lifecycle::begin_switch()?;
        delete_database_at(&root, &name, &target_id)
    })
    .await
    .map_err(|_| RECOVERY.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::setting::{
        ensure_database_entry, get_active_database_name, get_database_items, get_database_version,
        load_or_init_setting_at, mutate_setting_value_at, remove_database_entry,
        set_active_database_name,
    };
    use rusqlite::Connection;

    struct TempRoot(PathBuf);

    impl TempRoot {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("tau-del-db-{}", uuid::Uuid::new_v4()));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }

    impl Drop for TempRoot {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn seed_setting(root: &Path, active: &str, all: &[(&str, u64)]) {
        mutate_setting_value_at(root, |setting| {
            for (name, version) in all {
                ensure_database_entry(setting, name);
                crate::setting::set_database_version(setting, name, *version);
            }
            set_active_database_name(setting, active);
            Ok(())
        })
        .unwrap();
    }

    fn init_db_file(path: &Path, source_id: Option<&str>, with_replica_state: bool) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        let conn = Connection::open(path).unwrap();
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS cards (id INTEGER PRIMARY KEY);
             CREATE TABLE IF NOT EXISTS library_identity (id INTEGER PRIMARY KEY, source_id TEXT NOT NULL);
             CREATE TABLE IF NOT EXISTS replica_state (id TEXT PRIMARY KEY);",
        )
        .unwrap();
        if let Some(sid) = source_id {
            conn.execute(
                "INSERT OR REPLACE INTO library_identity (id, source_id) VALUES (1, ?1)",
                [sid],
            )
            .unwrap();
        }
        if with_replica_state {
            conn.execute(
                "INSERT OR REPLACE INTO replica_state (id) VALUES ('main')",
                [],
            )
            .unwrap();
        }
    }

    fn init_managed(root: &Path, name: &str, source: Option<&str>, replica: bool) -> PathBuf {
        crate::library_files::create(
            root,
            name,
            |path| {
                init_db_file(path, source, replica);
                Ok(())
            },
            || Ok(()),
        )
        .unwrap();
        crate::library_files::library_dir(root, name)
    }

    #[test]
    fn deletes_managed_non_active_database_and_preserves_active() {
        let root = TempRoot::new();
        let active_dir = init_managed(&root.0, "工作资料.db", None, false);
        let target_dir = init_managed(&root.0, "临时.db", None, false);
        let shadow = root.0.join("临时.db");
        fs::write(&shadow, b"unrelated").unwrap();
        fs::create_dir_all(target_dir.join("sessions")).unwrap();
        fs::write(target_dir.join("sessions/chat.jsonl"), b"hello world").unwrap();
        seed_setting(
            &root.0,
            "工作资料.db",
            &[("工作资料.db", 3), ("临时.db", 0)],
        );

        let info = inspect_database_delete_at(&root.0, "临时.db").unwrap();
        assert!(!info.state.is_synced);
        assert!(info.estimated_bytes > 0);

        let res = delete_database_at(&root.0, "临时.db", &info.target_id).unwrap();
        assert_eq!(res.deleted_database, "临时.db");
        assert!(res.freed_bytes > 0);
        assert_eq!(res.active_database, "工作资料.db");
        assert_eq!(
            res.databases
                .iter()
                .map(|db| (db.name.as_str(), db.version))
                .collect::<Vec<_>>(),
            [("工作资料.db", 3)]
        );
        assert_eq!(fs::read(shadow).unwrap(), b"unrelated");
        assert!(!target_dir.exists());
        assert!(active_dir.exists());
    }

    #[test]
    fn deletes_legacy_database_and_preserves_global_resources() {
        let root = TempRoot::new();
        let active_dir = init_managed(&root.0, "work.db", None, false);
        init_db_file(&root.0.join("data.db"), None, false);
        fs::write(root.0.join("data.db-wal"), b"wal").unwrap();
        fs::write(root.0.join("data.db-shm"), b"shm").unwrap();
        fs::create_dir_all(root.0.join("indexes")).unwrap();
        fs::write(root.0.join("indexes/data.db"), b"idx").unwrap();
        fs::create_dir_all(root.0.join("sessions/data")).unwrap();
        fs::write(root.0.join("sessions/data/s1.jsonl"), b"s1").unwrap();
        fs::create_dir_all(root.0.join("vibe-learning/data")).unwrap();
        fs::write(root.0.join("vibe-learning/data/a.txt"), b"a").unwrap();
        fs::create_dir_all(root.0.join("resources")).unwrap();
        fs::write(root.0.join("resources/shared.png"), b"png").unwrap();

        seed_setting(&root.0, "work.db", &[("work.db", 1), ("data.db", 0)]);

        let info = inspect_database_delete_at(&root.0, "data.db").unwrap();
        let install = root.0.join("ai-installs/data.db.json");
        fs::create_dir_all(install.parent().unwrap()).unwrap();
        fs::write(&install, b"{}").unwrap();
        assert!(delete_database_at(&root.0, "data.db", &info.target_id).is_err());
        assert_eq!(fs::read(&install).unwrap(), b"{}");
        assert!(root.0.join("data.db").is_file());
        fs::remove_file(install).unwrap();

        let info = inspect_database_delete_at(&root.0, "data.db").unwrap();
        delete_database_at(&root.0, "data.db", &info.target_id).unwrap();
        assert!(!root.0.join("data.db").exists());
        assert!(!root.0.join("data.db-wal").exists());
        assert!(!root.0.join("data.db-shm").exists());
        assert!(!root.0.join("indexes/data.db").exists());
        assert!(!root.0.join("sessions/data").exists());
        assert!(!root.0.join("vibe-learning/data").exists());
        assert!(root.0.join("resources/shared.png").exists());
        assert!(active_dir.exists());
    }

    #[test]
    #[cfg(unix)]
    fn legacy_sessions_cannot_be_deleted_through_a_symlinked_parent() {
        let root = TempRoot::new();
        let outside = TempRoot::new();
        init_managed(&root.0, "work.db", None, false);
        let main = root.0.join("data.db");
        init_db_file(&main, None, false);
        let original = fs::read(&main).unwrap();
        seed_setting(&root.0, "work.db", &[("work.db", 1), ("data.db", 7)]);
        let sessions = root.0.join("sessions");
        fs::create_dir_all(sessions.join("data")).unwrap();
        fs::write(sessions.join("data/chat.jsonl"), b"original chat").unwrap();
        let info = inspect_database_delete_at(&root.0, "data.db").unwrap();

        // 保持会话目录本身的身份不变，只有上级路径在预检后换成链接。
        let moved = outside.0.join("sessions");
        fs::rename(&sessions, &moved).unwrap();
        std::os::unix::fs::symlink(&moved, &sessions).unwrap();
        assert!(inspect_database_delete_at(&root.0, "data.db").is_err());
        assert!(delete_database_at(&root.0, "data.db", &info.target_id).is_err());
        assert!(!root.0.join(DELETING_DIR_NAME).join("pending").exists());
        assert_eq!(fs::read(main).unwrap(), original);
        assert_eq!(
            fs::read(moved.join("data/chat.jsonl")).unwrap(),
            b"original chat"
        );
        let setting = load_or_init_setting_at(&root.0).unwrap();
        assert_eq!(get_database_version(&setting, "data.db"), 7);
    }

    #[test]
    fn protects_shared_replica_resources_and_removes_unshared() {
        let root = TempRoot::new();
        let shared_sid = "source-shared";
        let unique_sid = "source-unique";
        let shared_res = crate::library_resources::directory(&root.0, shared_sid);
        let unique_res = crate::library_resources::directory(&root.0, unique_sid);
        fs::create_dir_all(&shared_res).unwrap();
        fs::write(shared_res.join("blob.bin"), b"shared").unwrap();
        fs::create_dir_all(&unique_res).unwrap();
        fs::write(unique_res.join("blob.bin"), b"unique").unwrap();

        init_managed(&root.0, "main.db", Some(shared_sid), true);
        init_managed(&root.0, "copy.db", Some(shared_sid), true);
        init_managed(&root.0, "solo.db", Some(unique_sid), true);
        seed_setting(
            &root.0,
            "main.db",
            &[("main.db", 0), ("copy.db", 0), ("solo.db", 0)],
        );

        let copy_info = inspect_database_delete_at(&root.0, "copy.db").unwrap();
        assert!(copy_info.state.is_incremental_synced);
        assert!(!copy_info.state.is_synced);
        assert!(copy_info.shared_resources);

        let copy_res = delete_database_at(&root.0, "copy.db", &copy_info.target_id).unwrap();
        assert!(copy_res.shared_resources_kept);
        assert!(shared_res.exists());

        let solo = inspect_database_delete_at(&root.0, "solo.db").unwrap();
        assert!(!solo.shared_resources);
        let solo_res = delete_database_at(&root.0, "solo.db", &solo.target_id).unwrap();
        assert!(!solo_res.shared_resources_kept);
        assert!(!unique_res.exists());
        assert_eq!(fs::read(shared_res.join("blob.bin")).unwrap(), b"shared");
    }

    #[test]
    fn retained_generation_without_publication_still_owns_shared_resources() {
        let root = TempRoot::new();
        init_managed(&root.0, "work.db", Some("work"), false);
        let copy = init_managed(&root.0, "copy.db", Some("shared"), true);
        seed_setting(&root.0, "work.db", &[("work.db", 1), ("copy.db", 0)]);
        // 删除发布代后，其他代仍在原目录，但发布记录已经移除。
        let retained = root.0.join("replica-libraries/old.db/retained/data.db");
        init_db_file(&retained, Some("shared"), true);
        let cache = crate::library_resources::directory(&root.0, "shared");
        fs::create_dir_all(&cache).unwrap();
        fs::write(cache.join("original"), b"shared bytes").unwrap();

        let info = inspect_database_delete_at(&root.0, "copy.db").unwrap();
        assert!(info.shared_resources);
        let result = delete_database_at(&root.0, "copy.db", &info.target_id).unwrap();
        assert!(result.shared_resources_kept);
        assert!(!copy.exists());
        assert!(retained.is_file());
        assert_eq!(fs::read(cache.join("original")).unwrap(), b"shared bytes");
    }

    #[test]
    fn legacy_learning_material_survives_until_the_last_owner_is_deleted() {
        let root = TempRoot::new();
        init_managed(&root.0, "work.db", None, false);
        for name in ["X.db", "X.db.db"] {
            init_db_file(&root.0.join(name), None, false);
        }
        // 已有活动库时，磁盘上的旧平铺库 X.db.db 可能尚未登记。
        seed_setting(&root.0, "work.db", &[("work.db", 1), ("X.db", 0)]);
        let learning = root.0.join("vibe-learning/X");
        fs::create_dir_all(&learning).unwrap();
        fs::write(learning.join("lesson.txt"), b"original lesson").unwrap();

        // 旧版学习资料路径去掉全部连续的 .db 后缀，两个合法库名指向同一目录。
        let first = inspect_database_delete_at(&root.0, "X.db").unwrap();
        delete_database_at(&root.0, "X.db", &first.target_id).unwrap();
        let source = crate::library_resources::managed_source_for_library(
            &root.0,
            "~/.editor/vibe-learning/X/lesson.txt",
            "X.db.db",
        )
        .unwrap();
        assert_eq!(fs::read(source).unwrap(), b"original lesson");
        seed_setting(&root.0, "work.db", &[("X.db.db", 0)]);
        let last = inspect_database_delete_at(&root.0, "X.db.db").unwrap();
        delete_database_at(&root.0, "X.db.db", &last.target_id).unwrap();
        assert!(!learning.exists());
    }

    #[test]
    fn enforces_active_last_and_missing_guards() {
        let root = TempRoot::new();
        init_managed(&root.0, "only.db", None, false);
        seed_setting(&root.0, "only.db", &[("only.db", 0)]);

        assert!(delete_database_at(&root.0, "only.db", "")
            .unwrap_err()
            .starts_with("DB_DELETE_ACTIVE"));
        assert!(delete_database_at(&root.0, "missing.db", "")
            .unwrap_err()
            .starts_with("DB_NOT_FOUND"));

        // 已有配对目录时，合法的长库名仍须能按托管路径删除。
        fs::create_dir(root.0.join("replica-publications")).unwrap();
        fs::create_dir(root.0.join("replica-libraries")).unwrap();
        let name = format!("{}.db", "库".repeat(120));
        let target = init_managed(&root.0, &name, None, false);
        seed_setting(&root.0, "only.db", &[("only.db", 0), (&name, 0)]);
        let info = inspect_database_delete_at(&root.0, &name).unwrap();
        let result = delete_database_at(&root.0, &name, &info.target_id).unwrap();
        assert_eq!(result.deleted_database, name);
        assert!(!target.exists());
        assert!(delete_database_at(&root.0, "only.db", "")
            .unwrap_err()
            .starts_with("DB_DELETE_ACTIVE"));
    }

    #[test]
    fn sweeps_leftover_deleting_directories() {
        let root = TempRoot::new();
        let leftover = root
            .0
            .join(DELETING_DIR_NAME)
            .join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(&leftover).unwrap();
        fs::write(leftover.join("0"), b"stale").unwrap();

        journal::recover(&root.0).unwrap();
        assert!(!root.0.join(DELETING_DIR_NAME).exists());
    }

    #[test]
    fn rolls_back_setting_and_files_when_staging_dir_cannot_be_created() {
        let root = TempRoot::new();
        init_managed(&root.0, "active.db", None, false);
        let target_dir = init_managed(&root.0, "keep.db", None, false);
        seed_setting(&root.0, "active.db", &[("active.db", 1), ("keep.db", 7)]);

        let info = inspect_database_delete_at(&root.0, "keep.db").unwrap();
        assert!(info.state.is_synced);
        // 用普通文件占用 .deleting 路径，触发 create_dir_all 失败以验证 setting.json 回滚
        fs::write(root.0.join(DELETING_DIR_NAME), b"blocker").unwrap();

        let err = delete_database_at(&root.0, "keep.db", &info.target_id).unwrap_err();
        assert!(err.starts_with("DB_DELETE_FAILED"));
        assert!(target_dir.exists());

        let setting = load_or_init_setting_at(&root.0).unwrap();
        let items = get_database_items(&setting);
        let kept = items.iter().find(|d| d.name == "keep.db").unwrap();
        assert_eq!(kept.version, 7);
        assert_eq!(get_active_database_name(&setting), "active.db");
    }

    #[test]
    fn preflight_cannot_authorize_a_switched_or_replaced_database() {
        let root = TempRoot::new();
        let name = "项目.db";
        init_managed(&root.0, "active.db", Some("active"), false);
        let original = init_managed(&root.0, name, Some("original"), false);
        seed_setting(&root.0, "active.db", &[("active.db", 1), (name, 2)]);
        let info = inspect_database_delete_at(&root.0, name).unwrap();

        seed_setting(&root.0, name, &[]);
        assert!(delete_database_at(&root.0, name, &info.target_id)
            .unwrap_err()
            .starts_with("DB_DELETE_ACTIVE"));
        seed_setting(&root.0, "active.db", &[]);
        fs::rename(original, root.0.join("backup")).unwrap();
        let replacement = init_managed(&root.0, name, Some("replacement"), false).join(name);
        let bytes = fs::read(&replacement).unwrap();
        assert!(delete_database_at(&root.0, name, &info.target_id).is_err());
        assert_eq!(fs::read(replacement).unwrap(), bytes);
        assert_eq!(
            get_database_version(&load_or_init_setting_at(&root.0).unwrap(), name),
            2
        );
    }

    #[test]
    fn interrupted_staging_restores_files_without_losing_the_original_version() {
        let root = TempRoot::new();
        seed_setting(&root.0, "active.db", &[("active.db", 1), ("keep.db", 7)]);
        let main = root.0.join("keep.db");
        let sessions = root.0.join("sessions/keep");
        fs::create_dir_all(&sessions).unwrap();
        fs::write(sessions.join("chat"), b"chat").unwrap();
        fs::write(&main, b"original").unwrap();
        let pending =
            journal::stage(&root.0, "keep.db", &[main.clone(), sessions.clone()]).unwrap();
        // 模拟进程在第一项移走后停止，第二项仍留在原位。
        fs::rename(pending.directory.join("1"), &sessions).unwrap();
        drop(pending);
        for _ in 0..2 {
            journal::recover(&root.0).unwrap();
            assert_eq!(fs::read(&main).unwrap(), b"original");
            assert_eq!(fs::read(sessions.join("chat")).unwrap(), b"chat");
            let setting = load_or_init_setting_at(&root.0).unwrap();
            assert_eq!(get_database_version(&setting, "keep.db"), 7);
            assert_eq!(get_active_database_name(&setting), "active.db");
        }
    }

    #[test]
    fn recovery_keeps_both_files_on_conflict_and_can_resume() {
        let root = TempRoot::new();
        seed_setting(&root.0, "active.db", &[("active.db", 1), ("keep.db", 7)]);
        let main = root.0.join("keep.db");
        fs::write(&main, b"original").unwrap();
        journal::stage(&root.0, "keep.db", std::slice::from_ref(&main)).unwrap();
        fs::write(&main, b"new file").unwrap();
        assert!(journal::recover(&root.0).is_err());
        assert_eq!(fs::read(&main).unwrap(), b"new file");
        fs::rename(&main, root.0.join("saved")).unwrap();
        assert!(super::super::schema::ensure_main_file(&root.0, "keep.db").is_err());
        assert!(!main.exists());
        journal::recover(&root.0).unwrap();
        assert_eq!(fs::read(&main).unwrap(), b"original");
        assert_eq!(fs::read(root.0.join("saved")).unwrap(), b"new file");
    }

    #[test]
    fn committed_deletion_never_restores_old_material_over_new_files() {
        let root = TempRoot::new();
        seed_setting(&root.0, "active.db", &[("active.db", 1), ("old.db", 7)]);
        let main = root.0.join("old.db");
        let wal = root.0.join("old.db-wal");
        fs::write(&main, b"original").unwrap();
        fs::write(&wal, b"old wal").unwrap();
        let pending = journal::stage(&root.0, "old.db", &[main.clone(), wal.clone()]).unwrap();
        mutate_setting_value_at(&root.0, |setting| {
            remove_database_entry(setting, "old.db");
            setting["database"]["lastDeletion"] = serde_json::json!(pending.id);
            Ok(())
        })
        .unwrap();
        fs::write(&main, b"new file").unwrap();
        for _ in 0..2 {
            journal::recover(&root.0).unwrap();
            assert_eq!(fs::read(&main).unwrap(), b"new file");
            assert!(!wal.exists());
            assert!(!pending.directory.exists());
            let setting = load_or_init_setting_at(&root.0).unwrap();
            assert!(get_database_items(&setting)
                .iter()
                .all(|item| item.name != "old.db"));
        }
    }
}
