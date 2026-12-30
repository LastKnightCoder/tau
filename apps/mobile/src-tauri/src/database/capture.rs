use super::common::digest_hex;
use ring::digest::{self, SHA256};
use rusqlite::{
    params, session::Session, Connection, OptionalExtension, Transaction, TransactionBehavior,
};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{self, Write};
use std::ops::{Deref, DerefMut};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock, Weak};

const PART_BYTES: usize = 512 * 1024;
const MAX_BYTES: usize = 64 * 1024 * 1024;

type CommitWake = Mutex<Box<dyn Fn(String) + Send>>;
static COMMIT_WAKES: OnceLock<Mutex<HashMap<PathBuf, Vec<Weak<CommitWake>>>>> = OnceLock::new();

fn database_path(db: &Connection) -> Option<PathBuf> {
    std::fs::canonicalize(db.path()?).ok()
}

pub(crate) fn on_committed(
    db: &Connection,
    wake: impl Fn(String) + Send + 'static,
) -> rusqlite::Result<()> {
    let wake: Arc<CommitWake> = Arc::new(Mutex::new(Box::new(wake)));
    let callback = wake.clone();
    db.create_scalar_function(
        "tau_replica_capture_wake",
        1,
        rusqlite::functions::FunctionFlags::SQLITE_UTF8,
        move |context| {
            if let Ok(wake) = callback.lock() {
                wake(context.get(0)?);
            }
            Ok(0_i64)
        },
    )?;
    if let Some(path) = database_path(db) {
        let mut registry = COMMIT_WAKES
            .get_or_init(Mutex::default)
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        registry.retain(|_, callbacks| {
            callbacks.retain(|callback| callback.strong_count() > 0);
            !callbacks.is_empty()
        });
        registry
            .entry(path)
            .or_default()
            .push(Arc::downgrade(&wake));
    }
    Ok(())
}

fn notify_committed(db: &Connection, generation: String) {
    // AI/PDF 等独立写连接复用活动资料库的通知，连接关闭后弱引用不再保留回调。
    let wake = database_path(db).and_then(|path| {
        let mut registry = COMMIT_WAKES
            .get()?
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let callbacks = registry.get_mut(&path)?;
        callbacks.retain(|callback| callback.strong_count() > 0);
        callbacks.iter().rev().find_map(Weak::upgrade)
    });
    if let Some(wake) = wake {
        let _ = std::panic::catch_unwind(move || {
            if let Ok(wake) = wake.lock() {
                wake(generation);
            }
        });
    } else {
        let _ = db.query_row("SELECT tau_replica_capture_wake(?1)", [generation], |row| {
            row.get::<_, i64>(0)
        });
    }
}

#[path = "capture_layout.rs"]
pub(crate) mod layout;

#[path = "capture_trail.rs"]
mod trail;
pub(crate) fn continuation_batches(before: &str, after: &str) -> Option<Vec<i64>> {
    trail::chain(before, after)
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CaptureConfiguration {
    pub source_id: String,
    pub generation: String,
    pub epoch: String,
    pub actor: String,
    pub profile_hash: String,
    pub tables: Vec<String>,
}
fn failure(message: impl Into<String>) -> rusqlite::Error {
    rusqlite::Error::SqliteFailure(
        rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_ABORT),
        Some(message.into()),
    )
}
pub(super) fn validate(
    db: &Connection,
    configuration: &CaptureConfiguration,
) -> rusqlite::Result<()> {
    validate_scope(db, configuration, false)
}
pub(super) fn validate_bootstrap(
    db: &Connection,
    configuration: &CaptureConfiguration,
) -> rusqlite::Result<()> {
    validate_scope(db, configuration, true)
}
fn validate_scope(
    db: &Connection,
    configuration: &CaptureConfiguration,
    allow_missing_source: bool,
) -> rusqlite::Result<()> {
    if [
        &configuration.source_id,
        &configuration.generation,
        &configuration.epoch,
        &configuration.actor,
    ]
    .iter()
    .any(|v| v.is_empty() || v.len() > 256)
        || configuration.profile_hash.len() != 64
        || !configuration
            .profile_hash
            .bytes()
            .all(|v| v.is_ascii_digit() || (b'a'..=b'f').contains(&v))
        || configuration.tables.is_empty()
        || configuration.tables.len() > 256
        || configuration.tables.windows(2).any(|p| p[0] >= p[1])
    {
        return Err(failure("REPLICA_CAPTURE_INVALID: 捕获作用域或表清单无效"));
    }
    let matches: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM schema_meta WHERE key='local_generation' AND value=?2) AND (EXISTS(SELECT 1 FROM library_identity WHERE id=1 AND source_id=?1) OR (?3 AND NOT EXISTS(SELECT 1 FROM library_identity)))",
        params![configuration.source_id, configuration.generation, allow_missing_source],
        |row| row.get(0),
    )?;
    if !matches {
        return Err(failure(
            "DATABASE_REPLACED: 捕获来源或代次已变化，原事务保留",
        ));
    }
    for name in &configuration.tables {
        if name.starts_with("replica_")
            || name.starts_with("sqlite_")
            || name.is_empty()
            || name.len() > 128
            || !name.bytes().all(|v| v.is_ascii_alphanumeric() || v == b'_')
        {
            return Err(failure("REPLICA_CAPTURE_INVALID: 捕获表身份无效"));
        }
    }
    // 同一次观察只遍历一次目录，仍从当前事务逐表读取主键，不能凭 schema_version 跨回滚复用。
    let tables =
        serde_json::to_string(&configuration.tables).map_err(|e| failure(e.to_string()))?;
    let mut statement = db.prepare_cached(
        "SELECT name,instr(upper(sql),'VIRTUAL TABLE')=0
         FROM main.sqlite_schema
         WHERE type='table' AND name IN (SELECT value FROM json_each(?1))
         ORDER BY name COLLATE BINARY",
    )?;
    let mut rows = statement.query([&tables])?;
    for expected in &configuration.tables {
        let Some(row) = rows.next()? else {
            return Err(failure("REPLICA_CAPTURE_INVALID: 捕获表缺失或不是普通表"));
        };
        if row.get_ref(0)?.as_str().ok() != Some(expected.as_str())
            || row.get::<_, Option<bool>>(1)? != Some(true)
        {
            return Err(failure("REPLICA_CAPTURE_INVALID: 捕获表缺失或不是普通表"));
        }
    }
    if rows.next()?.is_some() {
        return Err(failure("REPLICA_CAPTURE_INVALID: 捕获表身份无效"));
    }
    let invalid:bool=db.prepare_cached(
        r#"SELECT EXISTS(
            SELECT 1 FROM json_each(?1) requested
            WHERE EXISTS(SELECT 1 FROM temp.sqlite_schema WHERE type IN ('table','view') AND name=requested.value COLLATE NOCASE)
               OR NOT (SELECT count(*)>0 AND
                    (min(p."notnull")=1 OR (count(*)=1 AND upper(min(p.type))='INTEGER'))
                  FROM pragma_table_info(requested.value,'main') p WHERE p.pk>0)
        )"#,
    )?.query_row([tables], |row|row.get(0))?;
    if invalid {
        return Err(failure(
            "REPLICA_CAPTURE_INVALID: 捕获表需要非空显式主键且不能被临时对象遮蔽",
        ));
    }
    Ok(())
}

pub(crate) fn verify_configuration(
    db: &Connection,
    configuration: &CaptureConfiguration,
) -> Result<(), String> {
    validate(db, configuration).map_err(|e| e.to_string())?;
    let (raw, cookie): (String, i64) = db
        .query_row(
            "SELECT configuration,schema_cookie FROM replica_capture_state WHERE id='main'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(|_| "REPLICA_CAPTURE_STOPPED: 原生捕获尚未配置")?;
    let stored = layout::configuration(&raw)?;
    if stored != *configuration
        || cookie
            != db
                .pragma_query_value(None, "schema_version", |row| row.get::<_, i64>(0))
                .map_err(|e| e.to_string())?
    {
        return Err("REPLICA_CAPTURE_CONFLICT: 捕获来源或结构已变化".into());
    }
    Ok(())
}

pub(crate) fn replica_writes_allowed(db: &Connection, tables: &[&str]) -> Result<bool, String> {
    replica_writes_allowed_for(db, tables, None)
}

pub(crate) fn replica_scoped_writes_allowed(
    db: &Connection,
    configuration: &CaptureConfiguration,
    tables: &[&str],
) -> Result<bool, String> {
    replica_writes_allowed_for(db, tables, Some(configuration))
}

fn replica_writes_allowed_for(
    db: &Connection,
    tables: &[&str],
    expected: Option<&CaptureConfiguration>,
) -> Result<bool, String> {
    let replicated: bool = db
        .query_row("SELECT EXISTS(SELECT 1 FROM replica_state)", [], |row| {
            row.get(0)
        })
        .map_err(|e| e.to_string())?;
    if !replicated && expected.is_none() {
        return Ok(true);
    }
    let owned;
    let configuration = if let Some(expected) = expected {
        expected
    } else {
        let raw: Option<String> = db
            .query_row(
                "SELECT configuration FROM replica_capture_state WHERE id='main'",
                [],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let Some(raw) = raw else { return Ok(false) };
        owned = layout::configuration(&raw)?;
        &owned
    };
    verify_configuration(db, configuration)?;
    if tables.iter().any(|name| {
        !configuration
            .tables
            .iter()
            .any(|configured| configured == name)
    }) {
        return Ok(false);
    }
    let profile = super::replica_upgrade::pending::applied_profile(db, configuration)?;
    let allowed = if replicated {
        "SELECT EXISTS(SELECT 1 FROM replica_state WHERE id='main' AND source_id=?1 AND epoch=?2 AND actor_id=?3 AND profile_hash=?4)"
    } else {
        "SELECT NOT EXISTS(SELECT 1 FROM replica_state) OR EXISTS(SELECT 1 FROM replica_state WHERE id='main' AND source_id=?1 AND epoch=?2 AND actor_id=?3 AND profile_hash=?4)"
    };
    db.query_row(
        allowed,
        params![
            configuration.source_id,
            configuration.epoch,
            configuration.actor,
            profile
        ],
        |row| row.get(0),
    )
    .map_err(|e| e.to_string())
}

/** 仅由已校验profile的宿主启用；未转换的旧复制日志或捕获队列不能隐式换代。 */
#[cfg(test)]
pub(crate) fn configure(
    db: &mut Connection,
    configuration: &CaptureConfiguration,
) -> rusqlite::Result<()> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    validate(&tx, configuration)?;
    if tx.query_row("SELECT EXISTS(SELECT 1 FROM replica_state)", [], |row| {
        row.get::<_, bool>(0)
    })? {
        return Err(failure(
            "REPLICA_CAPTURE_MIGRATION_REQUIRED: 旧复制日志须先显式迁移",
        ));
    }
    let raw = serde_json::to_string(configuration).map_err(|e| failure(e.to_string()))?;
    let current: Option<String> = tx
        .query_row(
            "SELECT configuration FROM replica_capture_state WHERE id='main'",
            [],
            |row| row.get(0),
        )
        .optional()?;
    let schema: i64 = tx.pragma_query_value(None, "schema_version", |row| row.get(0))?;
    if current.as_deref() == Some(raw.as_str()) {
        let cookie: i64 = tx.query_row(
            "SELECT schema_cookie FROM replica_capture_state WHERE id='main'",
            [],
            |row| row.get(0),
        )?;
        if cookie != schema {
            return Err(failure(
                "REPLICA_CAPTURE_MIGRATION_REQUIRED: 捕获结构已变化",
            ));
        }
        return Ok(());
    }
    if tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM replica_capture_batches)",
        [],
        |row| row.get::<_, bool>(0),
    )? {
        return Err(failure(
            "REPLICA_CAPTURE_PENDING: 未转换增量不能更换捕获作用域",
        ));
    }
    tx.execute("INSERT INTO replica_capture_state(id,configuration,schema_cookie)VALUES('main',?1,?2) ON CONFLICT(id)DO UPDATE SET configuration=excluded.configuration,schema_cookie=excluded.schema_cookie",params![raw,schema])?;
    tx.commit()?;
    super::replica_diagnostics::record(configuration, "capture", "takeover", 0, None, None, &[]);
    Ok(())
}

struct Capture<'a> {
    session: Session<'a>,
    metadata: Session<'a>,
    observation: trail::Observation,
    configuration: String,
    schema_cookie: i64,
}
// 后台核验只读取这个信号，业务事务不等待核验线程或共享数据库锁。
static WRITERS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
static LAST_WRITE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
fn monotonic_ms() -> u64 {
    static START: OnceLock<std::time::Instant> = OnceLock::new();
    START
        .get_or_init(std::time::Instant::now)
        .elapsed()
        .as_millis() as u64
        + 1
}
pub(super) fn writing() -> bool {
    use std::sync::atomic::Ordering;
    let last = LAST_WRITE.load(Ordering::Relaxed);
    WRITERS.load(Ordering::Relaxed) > 0 || (last != 0 && monotonic_ms().saturating_sub(last) < 120)
}
pub(super) fn note_interaction() {
    LAST_WRITE.store(monotonic_ms(), std::sync::atomic::Ordering::Relaxed);
}
struct WriteActivity;
impl WriteActivity {
    fn enter() -> Self {
        WRITERS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        Self
    }
}
impl Drop for WriteActivity {
    fn drop(&mut self) {
        use std::sync::atomic::Ordering;
        note_interaction();
        WRITERS.fetch_sub(1, Ordering::Relaxed);
    }
}

pub(crate) struct CapturedTransaction<'a> {
    database: &'a Connection,
    transaction: Transaction<'a>,
    capture: Option<Capture<'a>>,
    diagnostic: Option<super::replica_diagnostics::CaptureDiagnostic>,
    activity: WriteActivity,
}
impl<'a> Deref for CapturedTransaction<'a> {
    type Target = Transaction<'a>;
    fn deref(&self) -> &Self::Target {
        &self.transaction
    }
}
impl DerefMut for CapturedTransaction<'_> {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.transaction
    }
}

#[track_caller]
pub(crate) fn transaction(db: &Connection) -> rusqlite::Result<CapturedTransaction<'_>> {
    transaction_with_behavior(db, TransactionBehavior::Deferred)
}
#[track_caller]
pub(crate) fn transaction_with_behavior(
    db: &Connection,
    behavior: TransactionBehavior,
) -> rusqlite::Result<CapturedTransaction<'_>> {
    let activity = WriteActivity::enter();
    let transaction = Transaction::new_unchecked(db, behavior)?;
    let exists:bool=transaction.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='replica_capture_state' AND type='table')",[],|row|row.get(0))?;
    let configuration: Option<(String, i64)> = if exists {
        transaction
            .query_row(
                "SELECT configuration,schema_cookie FROM replica_capture_state WHERE id='main'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?
    } else {
        None
    };
    let mut diagnostic = None;
    let capture = if let Some((raw, schema_cookie)) = configuration {
        let configuration = layout::configuration(&raw)
            .map_err(|e| failure(format!("REPLICA_CAPTURE_INVALID: {e}")))?;
        validate(&transaction, &configuration)?;
        let actual: i64 =
            transaction.pragma_query_value(None, "schema_version", |row| row.get(0))?;
        if actual != schema_cookie {
            return Err(failure(
                "REPLICA_CAPTURE_MIGRATION_REQUIRED: 捕获结构已变化，原队列保留",
            ));
        }
        diagnostic = Some(super::replica_diagnostics::CaptureDiagnostic::new(
            configuration.clone(),
        ));
        let mut session = Session::new(db)?;
        for table in &configuration.tables {
            session.attach(Some(table.as_str()))?;
        }
        let mut metadata = Session::new(db)?;
        let tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name GLOB 'replica_*' AND name NOT GLOB 'replica_capture_*' ORDER BY name")?.query_map([], |row| row.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
        for table in tables {
            metadata.attach(Some(table.as_str()))?;
        }
        Some(Capture {
            session,
            metadata,
            observation: trail::observe(db).map_err(failure)?,
            configuration: raw,
            schema_cookie,
        })
    } else {
        None
    };
    Ok(CapturedTransaction {
        database: db,
        activity,
        transaction,
        capture,
        diagnostic,
    })
}

struct Parts<'a> {
    db: &'a Connection,
    batch: i64,
    buffer: Vec<u8>,
    count: usize,
    total: usize,
    digest: digest::Context,
    error: Option<rusqlite::Error>,
}
impl Parts<'_> {
    fn finish_part(&mut self) -> rusqlite::Result<()> {
        if self.buffer.is_empty() {
            return Ok(());
        }
        self.digest.update(&self.buffer);
        // 第一片也是整批的前缀，单片事务无需重复扫描载荷。
        let part_hash = if self.count == 0 {
            self.digest.clone().finish()
        } else {
            digest::digest(&SHA256, &self.buffer)
        };
        self.db.execute(
            "INSERT INTO replica_capture_parts(batch_id,part,bytes,sha256)VALUES(?1,?2,?3,?4)",
            params![
                self.batch,
                self.count as i64,
                self.buffer,
                digest_hex(part_hash)
            ],
        )?;
        self.count += 1;
        self.buffer.clear();
        Ok(())
    }
}
impl Write for Parts<'_> {
    fn write(&mut self, mut bytes: &[u8]) -> io::Result<usize> {
        let length = bytes.len();
        if self.total.saturating_add(length) > MAX_BYTES {
            return Err(io::Error::other(
                "REPLICA_CAPTURE_CAPACITY: 单事务增量超过64MiB，原事务回滚",
            ));
        }
        self.total += length;
        while !bytes.is_empty() {
            let take = (PART_BYTES - self.buffer.len()).min(bytes.len());
            self.buffer.extend_from_slice(&bytes[..take]);
            bytes = &bytes[take..];
            if self.buffer.len() == PART_BYTES {
                if let Err(error) = self.finish_part() {
                    self.error = Some(error);
                    return Err(io::Error::other("REPLICA_CAPTURE_FAILED: 捕获分片写入失败"));
                }
            }
        }
        Ok(length)
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl CapturedTransaction<'_> {
    // 只有这两条本机淘汰标记语句可与文件路径一起续证。触发器或其他元数据变化仍使证明失效。
    pub(crate) fn set_resource_evicted(&mut self, id: &str, evicted: bool) -> rusqlite::Result<()> {
        let isolated: bool = self.transaction.query_row(
            "SELECT NOT EXISTS(SELECT 1 FROM main.sqlite_schema WHERE type='trigger' AND tbl_name='replica_resource_cache' COLLATE NOCASE)
             AND NOT EXISTS(SELECT 1 FROM temp.sqlite_schema WHERE type='trigger' AND tbl_name='replica_resource_cache' COLLATE NOCASE)",
            [], |row| row.get(0),
        )?;
        let mut metadata = self
            .capture
            .as_mut()
            .map(|capture| &mut capture.metadata)
            .filter(|session| isolated && session.is_enabled());
        if let Some(session) = metadata.as_deref_mut() {
            session.set_enabled(false);
        }
        let sql = if evicted {
            "INSERT INTO main.replica_resource_cache VALUES(?1,0,1) ON CONFLICT(blob_id) DO UPDATE SET evicted=1 WHERE evicted<>1"
        } else {
            "UPDATE main.replica_resource_cache SET evicted=0 WHERE blob_id=?1 AND evicted<>0"
        };
        let result = self.transaction.execute(sql, [id]);
        if let Some(session) = metadata {
            session.set_enabled(true);
        }
        result.map(|_| ())
    }

    pub fn commit(self) -> rusqlite::Result<()> {
        let Self {
            database,
            transaction,
            capture,
            mut diagnostic,
            activity: _activity,
        } = self;
        if let Some(diagnostic) = diagnostic.as_mut() {
            diagnostic.start_capture();
        }
        let last_insert = transaction.last_insert_rowid();
        let rollback = capture.as_ref().map(|capture| capture.observation.clone());
        let mut wake_generation = None;
        let prepared = (|| {
            let mut confirmation = None;
            if let Some(mut capture) = capture {
                if !capture.session.is_empty() {
                    let expected: CaptureConfiguration =
                        layout::configuration(&capture.configuration)
                            .map_err(|e| failure(e.to_string()))?;
                    validate(&transaction, &expected)?;
                    let current: String = transaction.query_row(
                        "SELECT configuration FROM replica_capture_state WHERE id='main'",
                        [],
                        |row| row.get(0),
                    )?;
                    if current != capture.configuration {
                        return Err(failure("REPLICA_CAPTURE_CONFLICT: 捕获配置在事务内变化"));
                    }
                    let schema: i64 =
                        transaction.pragma_query_value(None, "schema_version", |row| row.get(0))?;
                    if schema != capture.schema_cookie {
                        return Err(failure(
                            "REPLICA_CAPTURE_MIGRATION_REQUIRED: 业务事务改变了捕获结构",
                        ));
                    }
                    if expected
                        .tables
                        .iter()
                        .any(|name| name == "operation_daily_actor_counts")
                    {
                        super::operation_counts::settle_captured(&transaction)?;
                    }
                    let transaction_id = uuid::Uuid::new_v4().to_string();
                    transaction.execute("INSERT INTO replica_capture_batches(transaction_id,configuration,byte_length,part_count,payload_hash)VALUES(?1,?2,0,0,?3)",params![transaction_id,capture.configuration,"0".repeat(64)])?;
                    let batch = transaction.last_insert_rowid();
                    let mut sink = Parts {
                        db: &transaction,
                        batch,
                        buffer: Vec::new(),
                        count: 0,
                        total: 0,
                        digest: digest::Context::new(&SHA256),
                        error: None,
                    };
                    let result = capture.session.changeset_strm(&mut sink);
                    if let Some(error) = sink.error.take() {
                        return Err(error);
                    }
                    result?;
                    sink.finish_part()?;
                    if sink.total == 0 {
                        transaction
                            .execute("DELETE FROM replica_capture_batches WHERE id=?1", [batch])?;
                    } else {
                        let hash = digest_hex(sink.digest.finish());
                        transaction.execute("UPDATE replica_capture_batches SET byte_length=?1,part_count=?2,payload_hash=?3 WHERE id=?4",params![sink.total as i64,sink.count as i64,hash,batch])?;
                        layout::advance(
                            &transaction,
                            &capture.configuration,
                            batch,
                            &transaction_id,
                            &hash,
                        )
                        .map_err(failure)?;
                        if let Some(diagnostic) = diagnostic.as_mut() {
                            diagnostic.captured(sink.total, hash);
                        }
                        if capture.metadata.is_empty() {
                            wake_generation = Some(expected.generation.clone());
                            confirmation = Some(
                                capture
                                    .observation
                                    .prepare(&transaction, batch)
                                    .map_err(failure)?,
                            );
                        }
                    }
                }
                drop(capture);
            }
            Ok(confirmation)
        })();
        let mut confirmation = match prepared {
            Ok(confirmation) => confirmation,
            Err(error) => {
                let failed = Err(error);
                if let Some(diagnostic) = diagnostic.as_mut() {
                    diagnostic.finish(&failed);
                }
                transaction.rollback()?;
                if let Some(rollback) = rollback {
                    rollback.rolled_back(database);
                }
                return failed;
            }
        };
        // 捕获元数据插入不能改变原业务在提交后读取的实体编号回执。
        unsafe { rusqlite::ffi::sqlite3_set_last_insert_rowid(transaction.handle(), last_insert) };
        if let Some(diagnostic) = diagnostic.as_mut() {
            diagnostic.start_commit();
        }
        let guard = confirmation
            .as_mut()
            .and_then(|value| value.prepare_commit(&transaction));
        let committed = transaction.commit();
        drop(guard);
        if let Some(diagnostic) = diagnostic.as_mut() {
            diagnostic.finish(&committed);
        }
        committed?;
        if let Some(confirmation) = confirmation {
            confirmation.committed(database);
        }
        if let Some(generation) = wake_generation {
            notify_committed(database, generation);
        }
        Ok(())
    }
    pub fn rollback(self) -> rusqlite::Result<()> {
        let Self {
            database,
            transaction,
            capture,
            mut diagnostic,
            activity: _activity,
        } = self;
        let rollback = capture.as_ref().map(|capture| capture.observation.clone());
        drop(capture);
        let result = transaction.rollback();
        // 主动放弃未就绪的候选是正常等待，回滚本身失败仍需报告。
        if let Some(diagnostic) = diagnostic.as_mut() {
            diagnostic.finish(&result);
        }
        result?;
        if let Some(rollback) = rollback {
            rollback.rolled_back(database);
        }
        Ok(())
    }
}

#[cfg(test)]
pub(crate) fn enable_for_test(db: &mut Connection, tables: &[&str]) {
    db.execute_batch(
        "INSERT OR IGNORE INTO library_identity VALUES(1,'source','baseline',NULL,1);
        INSERT OR IGNORE INTO schema_meta VALUES('local_generation','generation',1)",
    )
    .unwrap();
    let source_id = db
        .query_row(
            "SELECT source_id FROM library_identity WHERE id=1",
            [],
            |r| r.get(0),
        )
        .unwrap();
    configure(
        db,
        &CaptureConfiguration {
            source_id,
            generation: super::schema::database_generation(db).unwrap(),
            epoch: "epoch".into(),
            actor: "native".into(),
            profile_hash: "a".repeat(64),
            tables: tables.iter().map(|s| s.to_string()).collect(),
        },
    )
    .unwrap();
}

#[cfg(test)]
pub(crate) fn pending_for_test(db: &Connection) -> i64 {
    db.query_row("SELECT count(*) FROM replica_capture_batches", [], |r| {
        r.get(0)
    })
    .unwrap()
}

#[cfg(test)]
#[path = "capture_tests.rs"]
mod tests;
