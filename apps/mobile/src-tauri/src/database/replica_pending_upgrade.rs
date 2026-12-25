//! 业务迁移与捕获边界同事务提交。边界以前的原件只按旧布局解释。
use super::{capture, capture_registration, migrator, replica_commit, CaptureScope};
use crate::database::capture::CaptureConfiguration;
use crate::database::replica_snapshot;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::fs::{self, File, OpenOptions};
use std::io::Read;
use std::path::PathBuf;

const KEY: &str = "replica:mobile-pending-upgrade";
const STALE: &str = "REPLICA_UPGRADE_STALE: 本机升级边界已变化，原件和编辑队列保留";

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Boundary {
    pub(super) id: String,
    revision: i64,
    pub through: i64,
    pub original: CaptureConfiguration,
    tables: Vec<String>,
    archive: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    rules: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) layout: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) replay: Option<capture::layout::Replay>,
}

pub(crate) fn read(db: &Connection) -> Result<Option<Boundary>, String> {
    let raw: Option<String> = db
        .query_row(
            "SELECT CASE WHEN length(value)<=65536 THEN value END FROM schema_meta WHERE key=?1",
            [KEY],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let Some(raw) = raw else { return Ok(None) };
    let value: Boundary = serde_json::from_str(&raw).map_err(|_| STALE)?;
    if uuid::Uuid::parse_str(&value.id)
        .map_err(|_| STALE)?
        .to_string()
        != value.id
        || value.revision <= 0
        || value.revision > migrator::main_schema_version()
        || migrator::get_meta(db, "main_schema_version")?.as_deref()
            != Some(&value.revision.to_string())
        || value
            .archive
            .as_deref()
            .is_some_and(|s| !capture::layout::valid_hash(s))
        || value
            .layout
            .as_deref()
            .is_some_and(|s| !capture::layout::valid_hash(s))
        || value
            .rules
            .as_deref()
            .is_some_and(|s| !capture::layout::valid_hash(s))
        || value.through < 0
        || (value.through > 0) != value.archive.is_some()
        || value
            .original
            .tables
            .iter()
            .any(|name| !value.tables.contains(name))
    {
        return Err(STALE.into());
    }
    let writer:Option<String>=db.query_row(
        "SELECT json_extract(configuration,'$.writeLayout.id') FROM replica_capture_state WHERE id='main'",
        [],|r|r.get(0)).optional().map_err(|_|STALE)?.flatten();
    if writer != value.layout || (value.replay.is_some() && writer.is_none()) {
        return Err(STALE.into());
    }
    Ok(Some(value))
}

impl Boundary {
    pub fn configuration(&self) -> CaptureConfiguration {
        CaptureConfiguration {
            tables: self.tables.clone(),
            ..self.original.clone()
        }
    }
    pub fn verify_current(&self, db: &Connection) -> Result<(), String> {
        let config = self.configuration();
        capture::verify_configuration(db, &config)?;
        if let Some(id) = self.layout.as_deref() {
            capture::layout::verify(db, id, &config)?;
        }
        Ok(())
    }
    pub fn profile(&self) -> &str {
        self.replay
            .as_ref()
            .map_or(&self.original.profile_hash, |r| &r.profile)
    }
    pub fn check(&self, config: &CaptureConfiguration) -> Result<(), String> {
        if self.layout.is_some() {
            return Err("REPLICA_UPGRADE_PENDING: 多代原件已保存在本机，等待分代回放".into());
        }
        self.check_writer(config)
    }
    pub fn check_writer(&self, config: &CaptureConfiguration) -> Result<(), String> {
        if self.revision != migrator::main_schema_version() || &self.configuration() != config {
            return Err(STALE.into());
        }
        Ok(())
    }
    pub fn has_originals(&self, db: &Connection) -> Result<bool, String> {
        db.query_row(
            "SELECT EXISTS(SELECT 1 FROM replica_capture_batches WHERE id<=?1)",
            [self.through],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())
    }
    fn reservation(&self, db: &Connection) -> Result<PathBuf, String> {
        let path = std::path::Path::new(db.path().filter(|p| !p.is_empty()).ok_or(STALE)?);
        Ok(path.with_file_name(format!(
            "{}{}",
            reservation_prefix(db, &self.original)?,
            self.id
        )))
    }
    fn file(&self, db: &Connection) -> Result<PathBuf, String> {
        let path = std::path::Path::new(db.path().ok_or(STALE)?);
        Ok(path.with_file_name(format!(".replica-original-{}.db", self.id)))
    }
    pub fn original_file(&self, db: &Connection) -> Result<PathBuf, String> {
        let file = self.file(db)?;
        if self.archive.as_ref() != Some(&digest(&file)?) {
            return Err(STALE.into());
        }
        Ok(file)
    }
    pub fn cleanup(&self, db: &Connection) {
        if self.archive.is_some() {
            if let Ok(path) = self.file(db) {
                replica_snapshot::discard_private_snapshot(&path);
                if !path.exists() {
                    if let Ok(owner) = self.reservation(db) {
                        let _ = fs::remove_file(owner);
                    }
                }
            }
        }
    }
}

fn reservation_prefix(db: &Connection, config: &CaptureConfiguration) -> Result<String, String> {
    let hash = crate::database::replica_json::canonical_hash(&serde_json::json!([
        db.path(),
        config.generation
    ]))?;
    Ok(format!(".replica-preparing-{hash}-"))
}

// 只在本库无活动标记时回收未完成的副本。旧客户端没有归属文件的原件仍保留。
fn discard_preparations(db: &Connection, config: &CaptureConfiguration) -> Result<(), String> {
    let Some(parent) = db
        .path()
        .and_then(|file| std::path::Path::new(file).parent())
    else {
        return Ok(());
    };
    let Ok(entries) = fs::read_dir(parent) else {
        return Ok(());
    };
    let prefix = reservation_prefix(db, config)?;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(id) = name.to_str().and_then(|s| s.strip_prefix(&prefix)) else {
            continue;
        };
        if !entry.file_type().is_ok_and(|t| t.is_file())
            || !uuid::Uuid::parse_str(id).is_ok_and(|v| v.to_string() == id)
        {
            continue;
        }
        if read(db)?.is_some() {
            return Err(STALE.into());
        }
        let path = parent.join(format!(".replica-original-{id}.db"));
        replica_snapshot::discard_private_snapshot(&path);
        if !path.exists() {
            let _ = fs::remove_file(entry.path());
        }
    }
    Ok(())
}

fn digest(path: &std::path::Path) -> Result<String, String> {
    let mut file = File::open(path).map_err(|e| e.to_string())?;
    let mut hash = ring::digest::Context::new(&ring::digest::SHA256);
    let mut bytes = vec![0; 512 * 1024];
    loop {
        let n = file.read(&mut bytes).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        hash.update(&bytes[..n]);
    }
    Ok(hash
        .finish()
        .as_ref()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect())
}

pub(crate) const RESERVE: u64 = 64 * 1024 * 1024;
#[cfg(unix)]
pub(crate) fn has_space(db: &Connection, copies: u64) -> Result<bool, String> {
    let Some(file) = db.path().filter(|p| !p.is_empty()) else {
        return Ok(true);
    };
    let Ok(disk) = rustix::fs::statvfs(file) else {
        return Ok(false);
    };
    let bytes: u64 = db
        .query_row(
            "SELECT page_count * page_size FROM pragma_page_count,pragma_page_size",
            [],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    Ok(disk.f_bavail.saturating_mul(disk.f_frsize)
        >= bytes.saturating_mul(copies).saturating_add(RESERVE))
}
#[cfg(not(unix))]
pub(crate) fn has_space(_: &Connection, _: u64) -> Result<bool, String> {
    Ok(true)
}

pub(crate) fn begin(
    db: &Connection,
    scope: &CaptureScope,
    tables: Vec<String>,
    policies: &serde_json::Value,
) -> Result<(), String> {
    begin_with_budget(db, scope, tables, policies, false)
}

fn begin_with_budget(
    db: &Connection,
    scope: &CaptureScope,
    tables: Vec<String>,
    policies: &serde_json::Value,
    avoid_copy: bool,
) -> Result<(), String> {
    let saved = read(db)?;
    if saved.is_none() {
        discard_preparations(db, &scope.configuration)?;
    }
    if let Some(boundary) = &saved {
        if boundary.configuration() != scope.configuration {
            return Err(STALE.into());
        }
        boundary.verify_current(db)?;
        if boundary.revision == migrator::main_schema_version() {
            return Ok(());
        }
    }
    if !super::required(db)? {
        return Err(STALE.into());
    }
    let current = capture_registration::inspect(db, &scope.configuration)?;
    if current.configuration != scope.configuration {
        return Err(STALE.into());
    }
    let mut config = current.configuration.clone();
    config.tables.extend(tables);
    config.tables.sort();
    config.tables.dedup();
    let through: i64 = db
        .query_row(
            "SELECT coalesce(max(id),0) FROM replica_capture_batches",
            [],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    let raw = migrator::get_meta(db, KEY)?;
    let large = through > 0
        && db
            .query_row(
                "SELECT page_count*page_size>=?1 FROM pragma_page_count,pragma_page_size",
                [RESERVE],
                |row| row.get::<_, bool>(0),
            )
            .map_err(|e| e.to_string())?;
    let segmented = saved.is_some() || (through > 0 && (large || avoid_copy || !has_space(db, 1)?));
    let mut boundary = saved.unwrap_or_else(|| Boundary {
        id: uuid::Uuid::new_v4().to_string(),
        revision: migrator::main_schema_version(),
        through: if segmented { 0 } else { through },
        original: current.configuration.clone(),
        tables: config.tables.clone(),
        archive: None,
        rules: None,
        layout: None,
        replay: None,
    });
    let seal = if segmented {
        let revision = migrator::get_meta(db, "main_schema_version")?
            .ok_or(STALE)?
            .parse::<i64>()
            .map_err(|_| STALE)?;
        if revision <= 0 || revision > migrator::main_schema_version() {
            return Err(STALE.into());
        }
        Some(capture::layout::seal(
            db,
            &current.configuration,
            raw.clone(),
            boundary.layout.as_deref(),
            revision,
        )?)
    } else {
        None
    };
    // 写入代可能在首次回放前再次升级。规则以构建时指纹为准，不从后续版本的声明推断。
    let baseline: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../../packages/db-schema/schema/replication-baseline.json"
    ))
    .map_err(|_| STALE)?;
    if !policies.is_object() || baseline["schemaRevision"] != migrator::main_schema_version() {
        return Err(STALE.into());
    }
    let rules = serde_json::json!({
        "revision": baseline["schemaRevision"],
        "profile": baseline["profile"]["hash"],
        "policies": policies
    });
    let hash = crate::database::replica_json::canonical_hash(&rules)?;
    let material = String::from_utf8(crate::database::replica_json::canonical_bytes(&rules)?)
        .map_err(|_| STALE)?;
    if material.len() > 4 * 1024 * 1024 {
        return Err(STALE.into());
    }
    boundary.rules = Some(hash.clone());
    boundary.revision = migrator::main_schema_version();
    boundary.tables = config.tables.clone();
    // 表与列的例外只从内置规则读取，不能由调用端声明哪些事实可跳过。
    let facts: std::collections::HashMap<_, _> = baseline["profile"]["tables"]
        .as_array()
        .ok_or(STALE)?
        .iter()
        .map(|table| Ok((table["name"].as_str().ok_or(STALE)?, table)))
        .collect::<Result<_, &str>>()?;
    let non_fact_column =
        |scope: &serde_json::Value| matches!(scope.as_str(), Some("projection" | "local"));
    let projections: Vec<_> = config
        .tables
        .iter()
        .filter_map(|name| {
            if let Some(table) = facts.get(name.as_str()) {
                let columns: Vec<_> = table["columnScopes"]
                    .as_object()?
                    .iter()
                    .filter_map(|(name, scope)| non_fact_column(scope).then_some(name.as_str()))
                    .collect();
                (!columns.is_empty()).then_some((name.as_str(), Some(columns)))
            } else {
                matches!(
                    policies[name]["scope"].as_str(),
                    Some("projection" | "local")
                )
                .then_some((name.as_str(), None))
            }
        })
        .collect();
    let mut changes = if segmented {
        let mut session = rusqlite::session::Session::new(db).map_err(|e| e.to_string())?;
        for name in &current.configuration.tables {
            if projections
                .iter()
                .any(|(table, columns)| table == name && columns.is_none())
            {
                continue;
            }
            session
                .attach(Some(name.as_str()))
                .map_err(|e| e.to_string())?;
        }
        Some(session)
    } else {
        None
    };
    let mut created = None;
    let result = (|| {
        if !segmented && boundary.through > 0 {
            let path = boundary.file(db)?;
            File::create_new(boundary.reservation(db)?)
                .and_then(|file| file.sync_all())
                .map_err(|e| e.to_string())?;
            let file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)
                .map_err(|e| e.to_string())?;
            created = Some(path.clone());
            let tx = db.unchecked_transaction().map_err(|e| e.to_string())?;
            let image = Connection::open(&path).map_err(|e| e.to_string())?;
            image
                .execute_batch("PRAGMA journal_mode=OFF;PRAGMA synchronous=OFF")
                .map_err(|e| e.to_string())?;
            replica_snapshot::copy_snapshot_pages(&tx, &image)?;
            drop(image);
            tx.commit().map_err(|e| e.to_string())?;
            file.sync_all().map_err(|e| e.to_string())?;
            boundary.archive = Some(digest(&path)?);
        }
        migrator::upgrade_main_schema(
            db,
            |tx| {
                if replica_commit::token(tx)? != current.stamp {
                    return Err(STALE.into());
                }
                Ok(())
            },
            |tx| {
                capture::validate(tx, &config).map_err(|e| e.to_string())?;
                if let Some(session) = &mut changes {
                    replica_commit::visit_migration(session, |row| {
                        let table = facts.get(row.table()).ok_or(STALE)?;
                        let columns = table["columns"].as_array().ok_or(STALE)?;
                        if row.operation() != "update"
                            || row.primary_key().len() != columns.len()
                            || columns.iter().enumerate().any(|(i, c)| {
                                row.changes_column(i)
                                    && (row.primary_key()[i]
                                        || c["name"].as_str().is_none_or(|name| {
                                            !non_fact_column(&table["columnScopes"][name])
                                        }))
                            })
                        {
                            return Err(
                                "REPLICA_UPGRADE_STALE: 结构迁移改变了旧业务值，原库保留".into()
                            );
                        }
                        Ok(())
                    })?;
                }
                if let Some(seal) = seal {
                    boundary.layout = Some(seal.install(tx, &config, &projections)?);
                } else {
                    let updated=tx.execute(
                        "UPDATE replica_capture_state SET configuration=?1,schema_cookie=(SELECT schema_version FROM pragma_schema_version) WHERE id='main'",
                        [serde_json::to_string(&config).map_err(|e|e.to_string())?],
                    ).map_err(|e|e.to_string())?;
                    if updated != 1 {
                        return Err(STALE.into());
                    }
                }
                migrator::set_meta(
                    tx,
                    &format!("replica:capture-layout:rules:{hash}"),
                    &material,
                )?;
                let next = serde_json::to_string(&boundary).map_err(|_| STALE)?;
                if next.len() > 65536 {
                    return Err(STALE.into());
                }
                let now = crate::database::common::now_millis();
                let updated = if let Some(raw) = raw {
                    tx.execute(
                        "UPDATE schema_meta SET value=?2,updated_at=?3 WHERE key=?1 AND value=?4",
                        params![KEY, next, now, raw],
                    )
                } else {
                    tx.execute(
                        "INSERT INTO schema_meta(key,value,updated_at) VALUES(?1,?2,?3)",
                        params![KEY, next, now],
                    )
                }
                .map_err(|e| e.to_string())?;
                if updated != 1 {
                    return Err(STALE.into());
                }
                Ok(())
            },
        )
    })();
    if result.is_err() && matches!(read(db), Ok(None)) {
        if let Some(path) = created {
            let deleted = fs::remove_file(path).is_ok();
            if deleted {
                if let Ok(owner) = boundary.reservation(db) {
                    let _ = fs::remove_file(owner);
                }
            }
            if deleted
                && boundary.archive.is_none()
                && result
                    .as_ref()
                    .is_err_and(|e| e.starts_with("REPLICA_STORAGE_FULL"))
            {
                return begin_with_budget(db, scope, config.tables, policies, true);
            }
        }
    }
    result
}

pub(crate) fn applied_profile(
    db: &Connection,
    configuration: &CaptureConfiguration,
) -> Result<String, String> {
    if let Some(saved) = read(db)? {
        if saved.layout.is_some() {
            if saved.configuration() != *configuration {
                return Err(STALE.into());
            }
            return Ok(saved.profile().to_owned());
        }
    }
    Ok(configuration.profile_hash.clone())
}

// 仅已持久核准当前写入代的规则可移交。回执丢失时依据主库标记恢复。
pub(crate) fn handoff(db: &Connection, scope: &CaptureScope, id: &str) -> Result<bool, String> {
    let tx = rusqlite::Transaction::new_unchecked(db, rusqlite::TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let Some(boundary) = read(&tx)? else {
        return Ok(false);
    };
    if boundary.id != id {
        return Err(STALE.into());
    }
    boundary.check_writer(&scope.configuration)?;
    let writer = boundary.layout.as_deref().ok_or(STALE)?;
    let Some(replay) = boundary
        .replay
        .as_ref()
        .filter(|item| item.segment == writer)
    else {
        return Ok(true);
    };
    if boundary.has_originals(&tx)? {
        return Err(STALE.into());
    }
    capture_registration::inspect(&tx, &scope.configuration)?;
    let next = CaptureConfiguration {
        profile_hash: replay.profile.clone(),
        ..scope.configuration.clone()
    };
    capture::validate(&tx, &next).map_err(|e| e.to_string())?;
    capture::layout::handoff(&tx, writer, &scope.configuration, &next)?;
    if tx
        .execute("DELETE FROM schema_meta WHERE key=?1", [KEY])
        .map_err(|e| e.to_string())?
        != 1
    {
        return Err(STALE.into());
    }
    clear_rules(&tx)?;
    tx.commit().map_err(|e| e.to_string())?;
    boundary.cleanup(db);
    Ok(false)
}

fn clear_rules(tx: &Connection) -> Result<(), String> {
    tx.execute(
        "DELETE FROM schema_meta WHERE key GLOB 'replica:capture-layout:rules:*'",
        [],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub(super) fn install_window(
    tx: &Connection,
    window: &capture::layout::Window,
    next: &CaptureConfiguration,
    profile: &serde_json::Value,
) -> Result<bool, String> {
    let mut boundary = read(tx)?.ok_or(STALE)?;
    let writer = boundary.layout.as_deref().ok_or(STALE)?;
    let replay = capture::layout::admit(tx, writer, window, next, profile)?;
    if let Some(replay) = replay {
        boundary.replay = Some(replay);
        let value = serde_json::to_string(&boundary).map_err(|_| STALE)?;
        if value.len() > 65536
            || tx
                .execute(
                    "UPDATE schema_meta SET value=?2,updated_at=?3 WHERE key=?1",
                    params![KEY, value, crate::database::common::now_millis()],
                )
                .map_err(|e| e.to_string())?
                != 1
        {
            return Err(STALE.into());
        }
        return Ok(false);
    }
    if tx
        .execute("DELETE FROM schema_meta WHERE key=?1", [KEY])
        .map_err(|e| e.to_string())?
        != 1
    {
        return Err(STALE.into());
    }
    clear_rules(tx)?;
    Ok(true)
}

// 只允许同一连接上逐笔可追溯的本机捕获跨过快照。不明写入、重开或未知列回填均要求重新规划。
pub(crate) fn check_stamp(
    db: &Connection,
    expected: &str,
    allow_tail: bool,
) -> Result<String, String> {
    let actual = replica_commit::token(db)?;
    if actual == expected {
        return Ok(actual);
    }
    if allow_tail {
        if let (Some(boundary), Some(ids)) =
            (read(db)?, capture::continuation_batches(expected, &actual))
        {
            if ids.iter().all(|id| *id > boundary.through) {
                return Ok(actual);
            }
        }
    }
    Err(STALE.into())
}

pub(super) fn finish(
    tx: &Connection,
    previous: &CaptureConfiguration,
    next: &CaptureConfiguration,
) -> Result<(), String> {
    let Some(boundary) = read(tx)? else {
        return Ok(());
    };
    boundary.check(previous)?;
    if boundary.has_originals(tx)? {
        return Err(STALE.into());
    }
    let raw = serde_json::to_string(previous).map_err(|e| e.to_string())?;
    let invalid: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM replica_capture_batches WHERE configuration<>?1)",
            [&raw],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    if invalid {
        return Err(STALE.into());
    }
    tx.execute(
        "UPDATE replica_capture_batches SET configuration=?1",
        [serde_json::to_string(next).map_err(|e| e.to_string())?],
    )
    .map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM schema_meta WHERE key=?1", [KEY])
        .map_err(|e| e.to_string())?;
    clear_rules(tx)
}

impl Boundary {
    // 分批确认或重开后，从主库已提交的复制元数据继续。旧业务表、批次和布局只取自原件。
    pub fn refresh_queue(&self, live: &Connection, path: &std::path::Path) -> Result<(), String> {
        let image = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE)
            .map_err(|e| e.to_string())?;
        let head = |db: &Connection| {
            db.query_row(
                "SELECT min(id) FROM replica_capture_batches WHERE id<=?1",
                [self.through],
                |row| row.get::<_, i64>(0),
            )
            .map_err(|_| STALE)
        };
        let first = head(live)?;
        let initial = head(&image)?;
        if first < initial {
            return Err(STALE.into());
        }
        if first == initial {
            return Ok(());
        }
        image.execute_batch("PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; PRAGMA foreign_keys=OFF; PRAGMA cache_size=-4096").map_err(|e|e.to_string())?;
        let tx = image.unchecked_transaction().map_err(|e| e.to_string())?;
        for &name in crate::database::capture_exchange::METADATA {
            if !tx.table_exists(None, name).map_err(|e| e.to_string())? {
                continue;
            }
            let columns = tx
                .prepare(&format!("SELECT * FROM {name} LIMIT 0"))
                .map_err(|e| e.to_string())?
                .column_names()
                .map(|key| format!("\"{}\"", key.replace('"', "\"\"")))
                .collect::<Vec<_>>();
            let mut source = live
                .prepare(&format!("SELECT {} FROM {name}", columns.join(",")))
                .map_err(|e| e.to_string())?;
            let mut rows = source.query([]).map_err(|e| e.to_string())?;
            tx.execute(&format!("DELETE FROM {name}"), [])
                .map_err(|e| e.to_string())?;
            let mut insert = tx
                .prepare(&format!(
                    "INSERT INTO {name} VALUES({})",
                    vec!["?"; columns.len()].join(",")
                ))
                .map_err(|e| e.to_string())?;
            while let Some(row) = rows.next().map_err(|e| e.to_string())? {
                for i in 0..columns.len() {
                    insert
                        .raw_bind_parameter(
                            i + 1,
                            rusqlite::types::ToSqlOutput::Borrowed(
                                row.get_ref(i).map_err(|e| e.to_string())?,
                            ),
                        )
                        .map_err(|e| e.to_string())?;
                }
                insert.raw_execute().map_err(|e| e.to_string())?;
            }
        }
        tx.execute(
            "DELETE FROM replica_capture_parts WHERE batch_id<?1",
            [first],
        )
        .map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM replica_capture_batches WHERE id<?1", [first])
            .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())
    }
}
