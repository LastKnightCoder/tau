//! Native snapshot/CAS boundary. Planning runs outside the writer transaction.
use super::{replica_native, replica_snapshot::receipt::Install};
use rusqlite::{ffi, params, session::Session, Connection};
use serde_json::Value;
use std::collections::BTreeMap;
use std::slice;
use std::time::{Duration, Instant};

#[path = "replica_commit_stream.rs"]
mod stream;
pub(crate) use stream::visit_migration;
use stream::PreparedStream;

#[cfg(test)]
mod installation_tests {
    use super::*;

    #[test]
    fn legacy_invalid_utf8_removal_preserves_raw_text_type_in_installation_audit() {
        let original = |value: &str| {
            let db = Connection::open_in_memory().unwrap();
            db.execute_batch(&format!("CREATE TABLE old_text(id INTEGER PRIMARY KEY,value TEXT);INSERT INTO old_text VALUES(1,{value})")).unwrap();
            db
        };
        let deletion = |value: &str| {
            let mut db = original(value);
            replica_native::capture_transaction(
                &mut db,
                &["old_text"],
                |tx| tx.execute("DELETE FROM old_text", []),
                |_, _| Ok(()),
            )
            .unwrap()
            .1
        };
        let bytes = deletion("CAST(x'61FF0062' AS TEXT)");
        let expected =
            replica_native::ExpectedEffects::new(replica_native::inspect(&bytes).unwrap());
        assert!(replica_native::same_effects(&expected, &bytes).unwrap());
        assert!(
            !replica_native::same_effects(&expected, &deletion("CAST(x'61FE0062' AS TEXT)"))
                .unwrap()
        );
        assert!(!replica_native::same_effects(&expected, &deletion("x'61FF0062'")).unwrap());
        let target = original("CAST(x'61FF0062' AS TEXT)");
        assert!(commit(
            &target,
            &token(&target).unwrap(),
            &bytes,
            &BTreeMap::new(),
            || {}
        )
        .unwrap()
        .is_some());
        assert_eq!(
            target
                .query_row("SELECT count(*) FROM old_text", [], |row| row
                    .get::<_, i64>(0))
                .unwrap(),
            0
        );
        let changed = original("CAST(x'61FE0062' AS TEXT)");
        assert!(commit(
            &changed,
            &token(&changed).unwrap(),
            &bytes,
            &BTreeMap::new(),
            || {}
        )
        .is_err());
        assert_eq!(
            changed
                .query_row("SELECT hex(CAST(value AS BLOB)) FROM old_text", [], |row| {
                    row.get::<_, String>(0)
                })
                .unwrap(),
            "61FE0062"
        );
    }

    fn database() -> Connection {
        let connection = Connection::open_in_memory().unwrap();
        crate::database::migrator::ensure_main_schema(&connection).unwrap();
        connection
            .execute_batch(
                "INSERT INTO todo_group(id,title,create_time,update_time) VALUES(1,'group',1,1);
          INSERT INTO todo_item(id,group_id,title,create_time,update_time) VALUES(7,1,'task',2,2);",
            )
            .unwrap();
        connection
    }

    #[test]
    fn native_installation_preserves_unobserved_reminder_and_restores_scope_after_failure() {
        let mut source = database();
        let (_, bytes) = replica_native::capture_transaction(
            &mut source,
            &["todo_item", "item_reminder"],
            |tx| tx.execute("UPDATE todo_item SET remind_before=60000 WHERE id=7", []),
            |_, _| Ok(()),
        )
        .unwrap();
        let target = database();
        target
            .execute("INSERT INTO item_reminder VALUES('todo',7,120000)", [])
            .unwrap();
        let notification: i64 = target
            .query_row("SELECT max(seq) FROM data_change_log", [], |row| row.get(0))
            .unwrap();
        let stamp = token(&target).unwrap();
        assert!(commit(&target, &stamp, &bytes, &BTreeMap::new(), || {})
            .unwrap()
            .is_some());
        assert_eq!(
            target
                .query_row("SELECT offset_ms FROM item_reminder", [], |row| row
                    .get::<_, i64>(0))
                .unwrap(),
            120000
        );
        assert_eq!(
            target
                .query_row("SELECT active FROM replica_install_context", [], |row| row
                    .get::<_, i64>(
                    0
                ))
                .unwrap(),
            0
        );
        assert!(
            target
                .query_row("SELECT max(seq) FROM data_change_log", [], |row| row
                    .get::<_, i64>(0))
                .unwrap()
                > notification
        );
        // 同一个旧值 changeset 再次强行安装发生冲突，作用域与原事实都必须保全。
        let stamp = token(&target).unwrap();
        assert!(commit(&target, &stamp, &bytes, &BTreeMap::new(), || {}).is_err());
        assert_eq!(
            target
                .query_row("SELECT active FROM replica_install_context", [], |row| row
                    .get::<_, i64>(
                    0
                ))
                .unwrap(),
            0
        );
        assert_eq!(
            target
                .query_row("SELECT offset_ms FROM item_reminder", [], |row| row
                    .get::<_, i64>(0))
                .unwrap(),
            120000
        );
        target
            .execute("UPDATE todo_item SET remind_before=300000 WHERE id=7", [])
            .unwrap();
        assert_eq!(
            target
                .query_row("SELECT count(*) FROM item_reminder", [], |row| row
                    .get::<_, i64>(0))
                .unwrap(),
            0
        );
        assert_eq!(
            target
                .query_row("PRAGMA integrity_check", [], |row| row.get::<_, String>(0))
                .unwrap(),
            "ok"
        );
    }

    #[test]
    fn native_confirmation_keeps_binary_wide_integer_and_sql_types_and_rejects_trigger_rewrites() {
        let schema = "CREATE TABLE native_effect_facts(id INTEGER PRIMARY KEY,payload BLOB,wide INTEGER,mixed,note TEXT,nullable);INSERT INTO native_effect_facts VALUES(1,x'01',1,NULL,'before','present');";
        let mut source = Connection::open_in_memory().unwrap();
        source.execute_batch(schema).unwrap();
        let payload = vec![0_u8, 127, 128, 255, 0, 254];
        let (_, bytes) = replica_native::capture_transaction(
            &mut source, &["native_effect_facts"],
            |tx| tx.execute("UPDATE native_effect_facts SET payload=?1,wide=9007199254740993,mixed=17,note=?2,nullable=NULL", params![payload, "nul\0text"]),
            |_, _| Ok(()),
        ).unwrap();
        let target = Connection::open_in_memory().unwrap();
        target.execute_batch(schema).unwrap();
        target.execute_batch("CREATE TEMP TRIGGER rewrite_effect AFTER UPDATE ON main.native_effect_facts BEGIN UPDATE native_effect_facts SET mixed=CAST(NEW.mixed AS TEXT) WHERE id=NEW.id;END").unwrap();
        let stamp = token(&target).unwrap();
        assert!(commit(&target, &stamp, &bytes, &BTreeMap::new(), || {})
            .unwrap_err()
            .contains("Unexpected native side effects"));
        assert_eq!(
            target
                .query_row("SELECT payload FROM native_effect_facts", [], |row| row
                    .get::<_, Vec<u8>>(0))
                .unwrap(),
            vec![1]
        );
        assert_eq!(
            target
                .query_row("SELECT mixed IS NULL FROM native_effect_facts", [], |row| {
                    row.get::<_, bool>(0)
                })
                .unwrap(),
            true
        );
        target.execute_batch("DROP TRIGGER rewrite_effect").unwrap();
        let stamp = token(&target).unwrap();
        assert!(commit(&target, &stamp, &bytes, &BTreeMap::new(), || {})
            .unwrap()
            .is_some());
        let values = target
            .query_row(
                "SELECT payload,wide,mixed,note,nullable FROM native_effect_facts",
                [],
                |row| {
                    Ok((
                        row.get::<_, Vec<u8>>(0)?,
                        row.get::<_, i64>(1)?,
                        row.get::<_, rusqlite::types::Value>(2)?,
                        row.get::<_, String>(3)?,
                        row.get::<_, rusqlite::types::Value>(4)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(
            values,
            (
                payload,
                9007199254740993,
                rusqlite::types::Value::Integer(17),
                "nul\0text".into(),
                rusqlite::types::Value::Null
            )
        );
    }
}

pub fn token(connection: &Connection) -> Result<String, String> {
    // SQLite计数器在重开后可重复；连接函数的身份不随读取事务回滚。
    let registered: bool = connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_function_list WHERE name='tau_replica_connection_id' AND narg=0 AND builtin=0)",
        [], |row| row.get(0),
    ).map_err(|e| e.to_string())?;
    if !registered {
        let identity = uuid::Uuid::new_v4().to_string();
        connection
            .create_scalar_function(
                "tau_replica_connection_id",
                0,
                rusqlite::functions::FunctionFlags::SQLITE_UTF8,
                move |_| Ok(identity.clone()),
            )
            .map_err(|e| e.to_string())?;
    }
    let identity: String = connection
        .query_row("SELECT tau_replica_connection_id()", [], |row| row.get(0))
        .map_err(|e| e.to_string())?;
    let data: i64 = connection
        .query_row("PRAGMA data_version", [], |row| row.get(0))
        .map_err(|e| e.to_string())?;
    let schema: i64 = connection
        .query_row("PRAGMA schema_version", [], |row| row.get(0))
        .map_err(|e| e.to_string())?;
    let changes = unsafe { ffi::sqlite3_total_changes64(connection.handle()) };
    Ok(format!("{identity}:{data}:{schema}:{changes}"))
}

pub fn snapshot(connection: &Connection) -> Result<(String, Vec<u8>), String> {
    let before = token(connection)?;
    let mut length = 0i64;
    let data =
        unsafe { ffi::sqlite3_serialize(connection.handle(), c"main".as_ptr(), &mut length, 0) };
    if data.is_null() || length <= 0 {
        return Err("SQLite snapshot unavailable".into());
    }
    let bytes = unsafe {
        let bytes = slice::from_raw_parts(data, length as usize).to_vec();
        ffi::sqlite3_free(data.cast());
        bytes
    };
    if before != token(connection)? {
        return Err("SQLite snapshot became stale".into());
    }
    Ok((before, bytes))
}

pub fn commit(
    connection: &Connection,
    expected: &str,
    bytes: &[u8],
    sequences: &BTreeMap<String, i64>,
    before_commit: impl FnOnce(),
) -> Result<Option<String>, String> {
    commit_with(connection, expected, bytes, sequences, || {
        before_commit();
        Ok(())
    })
}

pub(crate) fn commit_with(
    connection: &Connection,
    expected: &str,
    bytes: &[u8],
    sequences: &BTreeMap<String, i64>,
    before_commit: impl FnOnce() -> Result<(), String>,
) -> Result<Option<String>, String> {
    commit_observed(connection, expected, bytes, sequences, &[], before_commit)
}

pub(crate) fn commit_observed(
    connection: &Connection,
    expected: &str,
    bytes: &[u8],
    sequences: &BTreeMap<String, i64>,
    observed_tables: &[String],
    before_commit: impl FnOnce() -> Result<(), String>,
) -> Result<Option<String>, String> {
    if token(connection)? != expected {
        return Ok(None);
    }
    Changes::Flat(bytes).prepare(|_| Ok(()))?.commit(
        connection,
        expected,
        sequences,
        observed_tables,
        || Ok(()),
        before_commit,
    )
}

pub(crate) fn allocator_counters(
    values: &BTreeMap<String, String>,
    allowed: &[String],
) -> Result<BTreeMap<String, i64>, String> {
    if values.len() > 256 {
        return Err("REPLICA_INSTALL_CAPACITY: 分配水位超过预算".into());
    }
    let mut counters = BTreeMap::new();
    for (table, value) in values {
        let sequence = value
            .parse::<i64>()
            .ok()
            .filter(|n| *n >= 0 && n.to_string() == *value)
            .ok_or("REPLICA_INSTALL_INVALID: 分配水位无效")?;
        if !allowed.contains(table) {
            return Err("REPLICA_INSTALL_INVALID: 分配表超出捕获范围".into());
        }
        counters.insert(table.clone(), sequence);
    }
    Ok(counters)
}

pub(crate) fn commit_transaction(
    connection: &Connection,
    expected: &str,
    receipt: Option<&Install<'_>>,
    apply: impl FnOnce() -> Result<(Duration, Duration), String>,
) -> Result<Option<String>, String> {
    let started = Instant::now();
    connection
        .execute_batch("BEGIN IMMEDIATE")
        .map_err(|e| e.to_string())?;
    let queue = started.elapsed();
    let result = (|| {
        if token(connection)? != expected {
            return Ok(None);
        }
        let prior = super::replica_snapshot::receipt::FirstCommit::pin(connection, expected);
        let spills = receipt.and_then(|_| super::replica_snapshot::receipt::wal::begin(connection));
        let timings = apply()?;
        let evidence = match receipt {
            Some(install)
                if spills.is_some()
                    && spills == super::replica_snapshot::receipt::wal::spills(connection) =>
            {
                install
                    .stage(connection, expected)?
                    .filter(|_| spills == super::replica_snapshot::receipt::wal::spills(connection))
            }
            _ => None,
        };
        Ok(Some((token(connection)?, timings, prior, evidence)))
    })();
    match result {
        Ok(Some((committed_token, (apply, verify), prior, evidence))) => {
            let guard = evidence.and_then(|value| value.install(connection));
            let committing = Instant::now();
            if let Err(error) = connection.execute_batch("COMMIT") {
                let _ = connection.execute_batch("ROLLBACK");
                return Err(error.to_string());
            }
            drop(guard);
            if let Some(prior) = prior {
                let _ = prior.committed(connection, &committed_token);
            }
            let elapsed = started.elapsed();
            if elapsed >= Duration::from_millis(100) {
                super::replica_diagnostics::slow_install(
                    connection,
                    &committed_token,
                    elapsed,
                    queue,
                    apply,
                    verify,
                    committing.elapsed(),
                );
            }
            Ok(Some(committed_token))
        }
        Ok(None) => {
            connection
                .execute_batch("ROLLBACK")
                .map_err(|e| e.to_string())?;
            Ok(None)
        }
        Err(error) => {
            let rollback = connection.execute_batch("ROLLBACK");
            if let Err(rollback) = rollback {
                return Err(format!("{error}; rollback failed: {rollback}"));
            }
            Err(error)
        }
    }
}

pub fn scalar(value: rusqlite::types::ValueRef<'_>) -> Result<Value, String> {
    use rusqlite::types::ValueRef;
    Ok(match value {
        ValueRef::Null => serde_json::json!({"kind":"null"}),
        ValueRef::Integer(value) => serde_json::json!({"kind":"integer","value":value.to_string()}),
        ValueRef::Real(value) => serde_json::json!({"kind":"real","value":value}),
        ValueRef::Text(value) => {
            serde_json::json!({"kind":"text","value":std::str::from_utf8(value).map_err(|e|e.to_string())?})
        }
        ValueRef::Blob(value) => {
            serde_json::json!({"kind":"blob","value":value.iter().map(|byte|format!("{byte:02x}")).collect::<String>()})
        }
    })
}

fn remember_key(
    keys: &mut BTreeMap<String, Vec<bool>>,
    row: &replica_native::RowChange,
) -> Result<(), String> {
    match keys.get(row.table()) {
        Some(key) if key != row.primary_key() => {
            return Err("Native schema changed; input retained".into())
        }
        Some(_) => {}
        None => {
            keys.insert(row.table().to_owned(), row.primary_key().to_vec());
        }
    }
    Ok(())
}

// 预检已逐行对账掩码，安装事务仍须按真实表结构复核每种主键。
fn verify_keys(
    connection: &Connection,
    observed_tables: &[String],
    keys: &BTreeMap<String, Vec<bool>>,
) -> Result<Vec<String>, String> {
    if connection.is_autocommit() {
        return Err("REPLICA_INSTALL_INVALID: 安装要求现有事务".into());
    }
    let mut tables = observed_tables.to_vec();
    for (table, expected) in keys {
        let quoted = format!("\"{}\"", table.replace('"', "\"\""));
        let mut statement = connection
            .prepare(&format!("PRAGMA main.table_info({quoted})"))
            .map_err(|e| e.to_string())?;
        let actual = statement
            .query_map([], |row| Ok(row.get::<_, i64>(5)? != 0))
            .map_err(|e| e.to_string())?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| e.to_string())?;
        if actual.is_empty() || &actual != expected {
            return Err("Native schema changed; input retained".into());
        }
        if !tables.contains(table) {
            tables.push(table.clone());
        }
    }
    Ok(tables)
}

pub(crate) enum Changes<'a, 'input> {
    Flat(&'a [u8]),
    Stream(&'a mut replica_native::ChangesetSource<'input>),
}
pub(crate) enum PreparedChanges<'a, 'input> {
    Flat(PreparedFlat<'a>),
    Stream(PreparedStream<'a, 'input>),
}
impl<'a, 'input> Changes<'a, 'input> {
    pub(crate) fn prepare(
        self,
        validate: impl FnMut(&replica_native::RowChange) -> Result<(), String>,
    ) -> Result<PreparedChanges<'a, 'input>, String> {
        match self {
            Self::Flat(bytes) => PreparedFlat::prepare(bytes, validate).map(PreparedChanges::Flat),
            Self::Stream(changes) => {
                PreparedStream::prepare(changes, validate).map(PreparedChanges::Stream)
            }
        }
    }
}

impl PreparedChanges<'_, '_> {
    pub(super) fn visit(
        &mut self,
        mut read: impl FnMut(&replica_native::RowChange) -> Result<(), String>,
    ) -> Result<(), String> {
        match self {
            Self::Flat(flat) => flat.effects.rows().iter().try_for_each(read),
            Self::Stream(stream) => stream.changes.visit(|row| read(&row)),
        }
    }

    pub(crate) fn commit(
        mut self,
        connection: &Connection,
        expected: &str,
        sequences: &BTreeMap<String, i64>,
        observed_tables: &[String],
        before_apply: impl FnOnce() -> Result<(), String>,
        before_commit: impl FnOnce() -> Result<(), String>,
    ) -> Result<Option<String>, String> {
        commit_transaction(connection, expected, None, || {
            before_apply()?;
            let timing = self.apply_in_transaction(connection, sequences, observed_tables)?;
            before_commit()?;
            Ok(timing)
        })
    }

    pub(crate) fn apply_in_transaction(
        &mut self,
        connection: &Connection,
        sequences: &BTreeMap<String, i64>,
        observed_tables: &[String],
    ) -> Result<(Duration, Duration), String> {
        match self {
            Self::Flat(flat) => flat.apply_in_transaction(connection, sequences, observed_tables),
            Self::Stream(stream) => {
                stream.apply_in_transaction(connection, sequences, observed_tables)
            }
        }
    }
}

pub(crate) struct PreparedFlat<'a> {
    bytes: &'a [u8],
    effects: replica_native::ExpectedEffects,
    keys: BTreeMap<String, Vec<bool>>,
}

impl<'a> PreparedFlat<'a> {
    pub(crate) fn prepare(
        bytes: &'a [u8],
        mut validate: impl FnMut(&replica_native::RowChange) -> Result<(), String>,
    ) -> Result<Self, String> {
        let mut keys = BTreeMap::new();
        let rows = replica_native::inspect(bytes)?;
        for row in &rows {
            validate(row)?;
            remember_key(&mut keys, row)?;
        }
        Ok(Self {
            bytes,
            effects: replica_native::ExpectedEffects::new(rows),
            keys,
        })
    }

    pub(crate) fn apply_in_transaction(
        &self,
        connection: &Connection,
        sequences: &BTreeMap<String, i64>,
        observed_tables: &[String],
    ) -> Result<(Duration, Duration), String> {
        let tables = verify_keys(connection, observed_tables, &self.keys)?;
        let mut session = Session::new(connection).map_err(|e| e.to_string())?;
        for table in &tables {
            session
                .attach(Some(table.as_str()))
                .map_err(|e| e.to_string())?;
        }
        let started = Instant::now();
        let applied = replica_native::apply(connection, self.bytes)?;
        let applied_at = Instant::now();
        if applied.status != ffi::SQLITE_OK {
            return Err(format!("Native apply refused: {}", applied.status));
        }
        let mut actual = Vec::new();
        session
            .changeset_strm(&mut actual)
            .map_err(|e| e.to_string())?;
        drop(session);
        if !replica_native::same_effects(&self.effects, &actual)? {
            return Err("Unexpected native side effects; transaction rolled back".into());
        }
        let verified = applied_at.elapsed();
        apply_sequences(connection, sequences)?;
        Ok((applied_at.duration_since(started), verified))
    }
}
fn apply_sequences(
    connection: &Connection,
    sequences: &BTreeMap<String, i64>,
) -> Result<(), String> {
    for (table, sequence) in sequences {
        if *sequence < 0 {
            return Err("Invalid allocator sequence".into());
        }
        let schema: Option<String> = connection
            .query_row(
                "SELECT sql FROM sqlite_schema WHERE type='table' AND name=?1",
                [table],
                |row| row.get(0),
            )
            .ok();
        if !schema.is_some_and(|sql| sql.to_ascii_uppercase().contains("AUTOINCREMENT")) {
            return Err("Unknown allocator table".into());
        }
        let found: i64 = connection
            .query_row(
                "SELECT COUNT(*) FROM sqlite_sequence WHERE name=?1",
                [table],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        if found == 0 {
            connection
                .execute(
                    "INSERT INTO sqlite_sequence(name,seq) VALUES(?1,?2)",
                    params![table, sequence],
                )
                .map_err(|e| e.to_string())?;
        } else {
            connection
                .execute(
                    "UPDATE sqlite_sequence SET seq=MAX(seq,?2) WHERE name=?1",
                    params![table, sequence],
                )
                .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}
