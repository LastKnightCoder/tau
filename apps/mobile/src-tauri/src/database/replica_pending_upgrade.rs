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
        || value.revision != migrator::main_schema_version()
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
    Ok(Some(value))
}

impl Boundary {
    pub fn configuration(&self) -> CaptureConfiguration {
        CaptureConfiguration {
            tables: self.tables.clone(),
            ..self.original.clone()
        }
    }
    pub fn check(&self, config: &CaptureConfiguration) -> Result<(), String> {
        if &self.configuration() != config {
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
                let _ = fs::remove_file(path);
            }
        }
    }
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

pub(crate) fn begin(
    db: &Connection,
    scope: &CaptureScope,
    tables: Vec<String>,
) -> Result<(), String> {
    if let Some(saved) = read(db)? {
        capture::verify_configuration(db, &scope.configuration)?;
        return saved.check(&scope.configuration);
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
    let mut boundary = Boundary {
        id: uuid::Uuid::new_v4().to_string(),
        revision: migrator::main_schema_version(),
        through: db
            .query_row(
                "SELECT coalesce(max(id),0) FROM replica_capture_batches",
                [],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?,
        original: current.configuration,
        tables: config.tables.clone(),
        archive: None,
    };
    let mut created = None;
    let result = (|| {
        if boundary.through > 0 {
            let path = boundary.file(db)?;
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
                let updated=tx.execute(
                    "UPDATE replica_capture_state SET configuration=?1,schema_cookie=(SELECT schema_version FROM pragma_schema_version) WHERE id='main'",
                    [serde_json::to_string(&config).map_err(|e|e.to_string())?],
                ).map_err(|e|e.to_string())?;
                if updated != 1 {
                    return Err(STALE.into());
                }
                tx.execute(
                    "INSERT INTO schema_meta(key,value,updated_at) VALUES(?1,?2,?3)",
                    params![
                        KEY,
                        serde_json::to_string(&boundary).map_err(|e| e.to_string())?,
                        crate::database::common::now_millis()
                    ],
                )
                .map_err(|e| e.to_string())?;
                Ok(())
            },
        )
    })();
    if result.is_err() && matches!(read(db), Ok(None)) {
        if let Some(path) = created {
            let _ = fs::remove_file(path);
        }
    }
    result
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
    Ok(())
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
