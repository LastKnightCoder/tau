use std::fs;
use std::ops::{Deref, DerefMut};
use std::sync::{Mutex, MutexGuard, OnceLock};

use rusqlite::{Connection, OpenFlags};
use tauri::{AppHandle, Emitter};

use super::index_db;
use super::main_connection::MainConnection;
use super::migrator;
use super::replica_snapshot::receipt;
use crate::setting::{get_active_database_name, load_or_init_setting, resolve_database_path};

pub fn ensure_database_file(app: &AppHandle, db_name: &str) -> Result<(), String> {
    let root = crate::setting::resolve_app_dir(app)?;
    crate::ai::install::recover(&root, db_name)?;
    let conn = ensure_main_file(&root, db_name)?;
    super::actor_replacement::finish(app, db_name, &conn)?;
    index_db::ensure_index_database(app, db_name, &conn)?;
    Ok(())
}

impl Drop for CachedConnection {
    fn drop(&mut self) {
        super::replica_snapshot::pages::release_database(&self.db_name);
    }
}

pub(super) fn ensure_main_file(root: &std::path::Path, name: &str) -> Result<Connection, String> {
    super::delete_database::check_available(root, name)?;
    fs::create_dir_all(root).map_err(|e| e.to_string())?;
    let initial = crate::setting::resolve_database_path_at(root, name)?;
    // 新建与候选发布共用库名租约；现有普通库连接不受候选安装阻塞。
    let _creation = if fs::symlink_metadata(&initial).is_err() {
        Some(super::replica_library_lock::acquire(root, name)?)
    } else {
        None
    };
    let path = crate::setting::resolve_database_path_at(root, name)?;
    let published = super::replica_library_publication::reservation(root, name)?.is_some();
    let conn = if published {
        Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_WRITE)
    } else {
        Connection::open(&path)
    }
    .map_err(|e| format!("DB_OPEN_FAILED: {e}"))?;
    super::replica_metadata_pack::pack(&conn, false)?;
    super::replica_library_publication::validate_existing(root, name, &conn)?;
    if super::replica_upgrade::required(&conn)? {
        return Err("REPLICA_UPGRADE_REQUIRED: 已有同步资料库须先完成本机升级，原材料保留".into());
    }
    migrator::ensure_main_schema(&conn)?;
    migrator::finish_main_schema_data_migrations(&conn)?;
    super::operation_counts::maintain(&conn, chrono::Utc::now().timestamp_millis(), true)?;
    Ok(conn)
}

pub fn open_database_by_name(app: &AppHandle, db_name: &str) -> Result<MainConnection, String> {
    ensure_database_file(app, db_name)?;
    let path = resolve_database_path(app, db_name)
        .map_err(|e| format!("DB_OPEN_FAILED: Failed to resolve database path: {e}"))?;
    let connection =
        MainConnection::open_existing(path).map_err(|e| format!("DB_OPEN_FAILED: {e}"))?;
    bind_capture_wakeup(&connection, app, db_name)?;
    import_legacy_covers(&connection);
    Ok(connection)
}

fn import_legacy_covers(connection: &Connection) {
    if let Err(error) = super::whiteboards::import_legacy_covers(connection) {
        eprintln!("[whiteboard] 旧封面补录未完成，原图保留: {error}");
    }
}

fn bind_capture_wakeup(
    connection: &Connection,
    app: &AppHandle,
    database: &str,
) -> Result<(), String> {
    receipt::tail::observe_open(connection, database, || receipt::directory(app).ok());
    let app = app.clone();
    let database = database.to_owned();
    super::capture::on_committed(connection, move |generation| {
        let _ = app.emit(
            "database:replica-captured",
            serde_json::json!({"database":database,"generation":generation}),
        );
    })
    .map_err(|_| "REPLICA_CAPTURE_WAKE_UNAVAILABLE".to_owned())
}

pub fn open_active_database(app: &AppHandle) -> Result<ActiveConnection, String> {
    open_active_connection(app, false)
}

pub(crate) fn open_active_replica_database(app: &AppHandle) -> Result<ActiveConnection, String> {
    open_active_connection(app, true)
}

fn open_active_connection(app: &AppHandle, replica: bool) -> Result<ActiveConnection, String> {
    super::local_compaction::yield_to_foreground();
    let setting = load_or_init_setting(app)?;
    let db_name = get_active_database_name(&setting);
    if db_name.is_empty() {
        return Err("DB_NOT_INITIALIZED: 尚未创建数据库".to_string());
    }
    let cache = ACTIVE_CONNECTION_CACHE.get_or_init(|| Mutex::new(None));
    let mut guard = match cache.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    if let Some(cached) = guard.as_mut() {
        if cached.db_name == db_name {
            super::replica_metadata_pack::pack(&cached.conn, false)?;
            if !replica && !cached.prepared {
                ensure_database_file(app, &db_name)?;
                import_legacy_covers(&cached.conn);
                cached.prepared = true;
            }
            return Ok(ActiveConnection { _guard: guard });
        }
    }
    let conn = if replica {
        let root = crate::setting::resolve_app_dir(app)?;
        let path = crate::setting::resolve_database_path_at(&root, &db_name)?;
        let connection = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)
            .map_err(|e| e.to_string())?;
        super::replica_library_publication::validate_existing(&root, &db_name, &connection)?;
        super::actor_replacement::finish(app, &db_name, &connection)?;
        connection
            .execute_batch("PRAGMA foreign_keys=ON;PRAGMA busy_timeout=5000;")
            .map_err(|e| e.to_string())?;
        super::replica_metadata_pack::pack(&connection, false)?;
        if !super::replica_registration::has_replica_material(&connection)? {
            return Err("REPLICA_UPGRADE_INVALID: 原资料库没有可接管的复制材料".into());
        }
        bind_capture_wakeup(&connection, app, &db_name)?;
        MainConnection::new(connection)
    } else {
        open_database_by_name(app, &db_name)?
    };
    let retention_name = (!replica).then(|| db_name.clone());
    *guard = Some(CachedConnection {
        db_name,
        conn,
        prepared: !replica,
    });
    if let Some(name) = retention_name {
        crate::history_retention::request(app.clone(), name);
    }
    Ok(ActiveConnection { _guard: guard })
}

struct CachedConnection {
    db_name: String,
    conn: MainConnection,
    prepared: bool,
}

/// 每次查询重开连接会连带重跑迁移检查（ensure_database_file），是 IPC 延迟的大头；
/// 按 active 库名缓存单连接，守卫持有期间序列化并发访问（SQLite 单写者本就串行）。
static ACTIVE_CONNECTION_CACHE: OnceLock<Mutex<Option<CachedConnection>>> = OnceLock::new();

pub(super) fn try_idle(name: &str) -> Option<ActiveConnection> {
    let guard = ACTIVE_CONNECTION_CACHE.get()?.try_lock().ok()?;
    if guard.as_ref()?.db_name != name {
        return None;
    }
    Some(ActiveConnection { _guard: guard })
}

pub(super) fn evict_cached_connection(name: &str) {
    let Some(cache) = ACTIVE_CONNECTION_CACHE.get() else {
        return;
    };
    let mut guard = match cache.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    if guard.as_ref().is_some_and(|cached| cached.db_name == name) {
        *guard = None;
    }
}

pub struct ActiveConnection {
    _guard: MutexGuard<'static, Option<CachedConnection>>,
}

impl ActiveConnection {
    pub(super) fn invalidate(mut self) {
        *self._guard = None;
    }

    pub fn database_name(&self) -> &str {
        &self
            ._guard
            .as_ref()
            .expect("缓存连接在守卫存续期间必在")
            .db_name
    }
}

impl Deref for ActiveConnection {
    type Target = MainConnection;

    fn deref(&self) -> &MainConnection {
        &self
            ._guard
            .as_ref()
            .expect("缓存连接在守卫存续期间必在")
            .conn
    }
}

impl DerefMut for ActiveConnection {
    fn deref_mut(&mut self) -> &mut MainConnection {
        &mut self
            ._guard
            .as_mut()
            .expect("缓存连接在守卫存续期间必在")
            .conn
    }
}

/// 当前激活数据库文件大小（字节）：主库 + WAL/SHM 附属文件一并计入
pub fn active_database_size_bytes(app: &AppHandle) -> Result<u64, String> {
    let setting = load_or_init_setting(app)?;
    let db_name = get_active_database_name(&setting);
    if db_name.is_empty() {
        return Err("DB_NOT_INITIALIZED: 尚未创建数据库".to_string());
    }
    let path = resolve_database_path(app, &db_name)
        .map_err(|e| format!("DB_SIZE_FAILED: Failed to resolve database path: {e}"))?;
    let mut total = path.metadata().map(|m| m.len()).unwrap_or(0);
    for ext in ["-wal", "-shm"] {
        let mut side = path.clone().into_os_string();
        side.push(ext);
        if let Ok(meta) = std::path::PathBuf::from(side).metadata() {
            total += meta.len();
        }
    }
    Ok(total)
}

/// 用下载的库文件替换本机库：先合并 WAL 并把旧库复制进 backup/，再丢弃该库的编辑器缓存后原子替换。
pub(crate) fn install_download(
    app: &AppHandle,
    name: &str,
    local_version: u64,
    download: &std::path::PathBuf,
    downloaded_sessions: Option<&std::path::Path>,
) -> Result<(), String> {
    let root = crate::setting::resolve_app_dir(app)?;
    let _ownership = super::replica_library_lock::acquire(&root, name)?;
    super::replica_library_publication::assert_legacy_install(&root, name)?;
    super::replica_registration::assert_legacy_sync(&root, name)?;
    crate::data_change_scope::invalidate(&root, name)?;
    let result = crate::plugin_transport::replace_database(name, || {
        install_download_locked(app, name, local_version, download, downloaded_sessions)
    });
    use tauri::Emitter;
    // 替换失败也要重建已终结的插件会话。
    let _ = app.emit("plugin-workspace-reset", name);
    result
}
fn install_download_locked(
    app: &AppHandle,
    name: &str,
    local_version: u64,
    download: &std::path::PathBuf,
    downloaded_sessions: Option<&std::path::Path>,
) -> Result<(), String> {
    let _cache_lock = crate::collaboration::CACHE_WRITE_LOCK
        .lock()
        .map_err(|_| "缓存保存锁不可用")?;
    let mut connections = ACTIVE_CONNECTION_CACHE
        .get_or_init(|| Mutex::new(None))
        .lock()
        .map_err(|_| "数据库连接锁不可用")?;
    let _install_guard = crate::ai::install::lock()?;
    let existing_path = resolve_database_path(app, name)?;
    if existing_path.exists() {
        let cache = crate::collaboration::session_store(app)?;
        let mut existing = Connection::open(&existing_path).map_err(|e| e.to_string())?;
        migrator::ensure_main_schema(&existing)?;
        crate::history_archive::capture(
            &mut existing,
            std::path::Path::new(cache.path().ok_or("本机历史路径缺失")?),
            None,
            true,
            None,
        )?;
    }
    *connections = None;
    let destination = resolve_database_path(app, name)?;
    let candidate = Connection::open(download).map_err(|e| e.to_string())?;
    if !candidate
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='cards')",
            [],
            |row| row.get::<_, bool>(0),
        )
        .map_err(|e| e.to_string())?
    {
        return Err("下载文件不是 Tau 资料库".into());
    }
    migrator::ensure_main_schema(&candidate)?;
    let integrity: String = candidate
        .pragma_query_value(None, "quick_check", |row| row.get(0))
        .map_err(|e| e.to_string())?;
    if integrity != "ok" {
        return Err("下载的资料库未通过完整性检查".into());
    }
    candidate.execute(
        "INSERT INTO schema_meta(key,value,updated_at) VALUES('local_generation',?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
        rusqlite::params![uuid::Uuid::new_v4().to_string(),chrono::Utc::now().timestamp_millis()],
    ).map_err(|e| e.to_string())?;
    super::replica_library_publication::mark_overwrite(
        &crate::setting::resolve_app_dir(app)?,
        name,
        &candidate,
    )?;
    drop(candidate);
    let mut workspace = None;
    if destination.exists() {
        let main = Connection::open(&destination).map_err(|e| e.to_string())?;
        workspace = main
            .query_row(
                "SELECT source_id FROM library_identity WHERE id=1",
                [],
                |row| row.get::<_, String>(0),
            )
            .ok();
        main.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)")
            .map_err(|e| e.to_string())?;
        drop(main);
        let backup = crate::setting::resolve_app_dir(app)?
            .join("backup")
            .join(crate::chunked_sync::hash(name.as_bytes()));
        fs::create_dir_all(&backup).map_err(|e| e.to_string())?;
        fs::write(backup.join("name"), name).map_err(|e| e.to_string())?;
        fs::copy(
            &destination,
            backup.join(format!(
                "version-{local_version}-{}.db",
                uuid::Uuid::new_v4()
            )),
        )
        .map_err(|e| format!("备份本地数据库失败: {e}"))?;
    }
    let registered = crate::setting::get_database_items(&load_or_init_setting(app)?);
    crate::collaboration::release_library_sessions(
        &crate::collaboration::session_store(app)?,
        name,
        workspace.as_deref(),
        &registered,
    )?;
    let root = crate::setting::resolve_app_dir(app)?;
    crate::ai::install::prepare(&root, name, true)?;
    let installed = (|| {
        replace_database_file(download, &destination).map_err(|e| e.to_string())?;
        crate::ai::install::install_sessions(&root, name, downloaded_sessions)?;
        crate::ai::install::finish(&root, name)
    })();
    if let Err(error) = installed {
        crate::ai::install::recover_locked(&root, name)?;
        return Err(error);
    }
    for suffix in ["-wal", "-shm"] {
        let _ = fs::remove_file(format!("{}{suffix}", destination.to_string_lossy()));
    }
    Ok(())
}
fn replace_database_file(
    download: &std::path::PathBuf,
    destination: &std::path::PathBuf,
) -> std::io::Result<()> {
    let previous = destination.with_file_name(format!("{}.previous", uuid::Uuid::new_v4()));
    let existed = destination.exists();
    if existed {
        fs::rename(destination, &previous)?;
    }
    if let Err(error) = fs::rename(download, destination) {
        if existed {
            fs::rename(&previous, destination)?;
        }
        return Err(error);
    }
    if existed {
        let _ = fs::remove_file(previous);
    }
    Ok(())
}

#[cfg(test)]
mod replacement_tests {
    use super::*;
    #[test]
    fn replacement_failure_restores_original_file() {
        let dir = std::env::temp_dir().join(format!("tau-replace-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        let original = dir.join("data.db");
        fs::write(&original, b"original").unwrap();
        assert!(replace_database_file(&dir.join("missing.db"), &original).is_err());
        assert_eq!(fs::read(&original).unwrap(), b"original");
        fs::remove_dir_all(dir).unwrap();
    }
}

pub(crate) fn database_generation(conn: &Connection) -> Result<String, String> {
    use rusqlite::OptionalExtension;
    let stored = conn
        .query_row(
            "SELECT value FROM schema_meta WHERE key='local_generation'",
            [],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if let Some(generation) = stored {
        return Ok(generation);
    }
    conn.execute(
        "INSERT OR IGNORE INTO schema_meta(key,value,updated_at) VALUES('local_generation',?1,?2)",
        rusqlite::params![
            uuid::Uuid::new_v4().to_string(),
            chrono::Utc::now().timestamp_millis()
        ],
    )
    .map_err(|e| e.to_string())?;
    conn.query_row(
        "SELECT value FROM schema_meta WHERE key='local_generation'",
        [],
        |row| row.get(0),
    )
    .map_err(|e| e.to_string())
}

pub(super) struct ReadOnlyGuard(Option<String>);
pub(super) fn hold_read_only(db: ActiveConnection) -> Result<ReadOnlyGuard, String> {
    if !db.is_autocommit()
        || db
            .pragma_query_value(None, "query_only", |r| r.get::<_, bool>(0))
            .map_err(|e| e.to_string())?
    {
        return Err("SPACE_BUSY".into());
    }
    db.pragma_update(None, "query_only", true)
        .map_err(|e| e.to_string())?;
    Ok(ReadOnlyGuard(Some(db.database_name().to_owned())))
}
impl ReadOnlyGuard {
    fn restore(&mut self) -> Result<(), String> {
        let Some(name) = self.0.take() else {
            return Ok(());
        };
        let mut guard = ACTIVE_CONNECTION_CACHE
            .get()
            .ok_or("SPACE_REPLACED")?
            .lock()
            .map_err(|_| "SPACE_REPLACED")?;
        let db = guard
            .as_ref()
            .filter(|db| db.db_name == name)
            .ok_or("SPACE_REPLACED")?;
        if let Err(err) = db.conn.pragma_update(None, "query_only", false) {
            *guard = None;
            return Err(err.to_string());
        }
        Ok(())
    }
    pub(super) fn release(mut self) -> Result<(), String> {
        self.restore()
    }
}
impl Drop for ReadOnlyGuard {
    fn drop(&mut self) {
        let _ = self.restore();
    }
}
