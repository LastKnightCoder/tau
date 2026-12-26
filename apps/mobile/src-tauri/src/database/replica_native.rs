//! Internal SQLite replication primitives; not registered as Tauri commands.

use rusqlite::hooks::{AuthAction, AuthContext, Authorization};
use rusqlite::{ffi, session::Session, Connection, Transaction};
use serde::Serialize;
use std::cmp::Ordering;
use std::collections::BTreeSet;
use std::ffi::CStr;
use std::os::raw::{c_int, c_void};
use std::sync::{Arc, Mutex};
use std::{ptr, slice};

#[path = "replica_native_stream.rs"]
mod stream;
pub(crate) use stream::{apply_stream, visit_stream, ChangesetSource};

struct ReadScope<'a>(&'a mut Connection);

impl Drop for ReadScope<'_> {
    fn drop(&mut self) {
        if let Err(error) = self
            .0
            .authorizer(None::<fn(AuthContext<'_>) -> Authorization>)
        {
            eprintln!("清理复制查询依赖作用域失败: {error}");
        }
    }
}

pub fn read_dependencies<T>(
    connection: &mut Connection,
    mut authorize: impl for<'a> FnMut(AuthContext<'a>) -> Authorization + Send + 'static,
    query: impl FnOnce(&Connection) -> rusqlite::Result<T>,
) -> rusqlite::Result<(T, Vec<String>)> {
    let dependencies = Arc::new(Mutex::new(BTreeSet::new()));
    let observed = dependencies.clone();
    // 作用域持有独占连接，authorizer 清理前句柄始终有效。
    let handle = unsafe { connection.handle() } as usize;
    connection.authorizer(Some(move |context: AuthContext<'_>| {
        if let AuthAction::Read { table_name, .. } = &context.action {
            let Ok(mut tables) = observed.lock() else {
                return Authorization::Deny;
            };
            if let Some(database) = context.database_name {
                tables.insert(format!("{database}.{table_name}"));
            } else {
                let mut index = 0;
                loop {
                    let name = unsafe { ffi::sqlite3_db_name(handle as *mut ffi::sqlite3, index) };
                    if name.is_null() {
                        break;
                    }
                    let database = unsafe { CStr::from_ptr(name) }.to_string_lossy();
                    tables.insert(format!("{database}.{table_name}"));
                    index += 1;
                }
            }
        }
        authorize(context)
    }))?;
    let scope = ReadScope(connection);
    let value = query(scope.0)?;
    drop(scope);
    let tables = dependencies
        .lock()
        .map_err(|_| rusqlite::Error::InvalidQuery)?
        .iter()
        .cloned()
        .collect();
    Ok((value, tables))
}

#[derive(Debug, Serialize)]
#[serde(tag = "kind", content = "value", rename_all = "lowercase")]
pub enum SqlValue {
    Missing,
    Null,
    Integer(String),
    Real(f64),
    Text(String),
    TextBytes(Vec<u8>),
    Blob(Vec<u8>),
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RowChange {
    table: String,
    operation: &'static str,
    indirect: bool,
    primary_key: Vec<bool>,
    old_values: Vec<SqlValue>,
    new_values: Vec<SqlValue>,
}

impl SqlValue {
    fn compare(&self, other: &Self) -> Ordering {
        let kind = |value: &Self| match value {
            Self::Missing => 0,
            Self::Null => 1,
            Self::Integer(_) => 2,
            Self::Real(_) => 3,
            Self::Text(_) => 4,
            Self::Blob(_) => 5,
            Self::TextBytes(_) => 6,
        };
        match (self, other) {
            (Self::Missing, Self::Missing) | (Self::Null, Self::Null) => Ordering::Equal,
            (Self::Integer(a), Self::Integer(b)) | (Self::Text(a), Self::Text(b)) => a.cmp(b),
            (Self::Real(a), Self::Real(b)) => a.total_cmp(b),
            (Self::Blob(a), Self::Blob(b)) | (Self::TextBytes(a), Self::TextBytes(b)) => a.cmp(b),
            _ => kind(self).cmp(&kind(other)),
        }
    }
}
impl RowChange {
    pub(super) fn changed_text(&self, column: usize) -> Option<(&str, &str)> {
        match (self.old_values.get(column)?, self.new_values.get(column)?) {
            (SqlValue::Text(old), SqlValue::Text(new)) => Some((old, new)),
            _ => None,
        }
    }
    pub(super) fn new_blob(&self, column: usize) -> Option<&[u8]> {
        match self.new_values.get(column)? {
            SqlValue::Blob(bytes) => Some(bytes),
            _ => None,
        }
    }
    pub(super) fn new_scalar(&self, column: usize) -> Option<serde_json::Value> {
        Self::typed_scalar(self.new_values.get(column)?)
    }
    fn typed_scalar(value: &SqlValue) -> Option<serde_json::Value> {
        Some(match value {
            SqlValue::Missing | SqlValue::TextBytes(_) => return None,
            SqlValue::Null => serde_json::json!({"kind":"null"}),
            SqlValue::Integer(n) => serde_json::json!({"kind":"integer","value":n}),
            SqlValue::Real(n) => serde_json::json!({"kind":"real","value":n}),
            SqlValue::Text(v) => serde_json::json!({"kind":"text","value":v}),
            SqlValue::Blob(bytes) => {
                let mut text = String::with_capacity(bytes.len() * 2);
                for &b in bytes {
                    const HEX: &[u8; 16] = b"0123456789abcdef";
                    text.push(HEX[(b >> 4) as usize] as char);
                    text.push(HEX[(b & 15) as usize] as char);
                }
                serde_json::json!({"kind":"blob","value":text})
            }
        })
    }
    pub(crate) fn logical_key(&self, column: usize) -> Option<serde_json::Value> {
        if self.primary_key.get(column) != Some(&true) {
            return None;
        }
        self.old_values
            .get(column)
            .into_iter()
            .chain(self.new_values.get(column))
            .find_map(Self::typed_scalar)
    }
    pub(crate) fn integer_key(&self, column: usize) -> Option<i64> {
        if self.primary_key.get(column) != Some(&true) {
            return None;
        }
        self.old_values
            .get(column)
            .into_iter()
            .chain(self.new_values.get(column))
            .find_map(|value| match value {
                SqlValue::Integer(value) => value.parse().ok(),
                _ => None,
            })
    }
    pub(super) fn old_integer(&self, column: usize) -> Option<i64> {
        match self.old_values.get(column)? {
            SqlValue::Integer(value) => value.parse().ok(),
            _ => None,
        }
    }
    pub(crate) fn old_text(&self, column: usize) -> Option<&str> {
        match self.old_values.get(column)? {
            SqlValue::Text(value) => Some(value),
            _ => None,
        }
    }
    pub(crate) fn new_is_null(&self, column: usize) -> bool {
        matches!(self.new_values.get(column), Some(SqlValue::Null))
    }
    pub(crate) fn text_key(&self, column: usize) -> Option<&str> {
        if self.primary_key.get(column) != Some(&true) {
            return None;
        }
        self.old_values
            .get(column)
            .into_iter()
            .chain(self.new_values.get(column))
            .find_map(|value| match value {
                SqlValue::Text(value) => Some(value.as_str()),
                _ => None,
            })
    }
    pub(crate) fn changes_column(&self, column: usize) -> bool {
        match (self.old_values.get(column), self.new_values.get(column)) {
            (_, Some(SqlValue::Missing) | None) => false,
            (Some(old), Some(new)) => old.compare(new) != Ordering::Equal,
            _ => true,
        }
    }
    pub(crate) fn reencoded_bytes(&self, column: usize) -> Option<(&[u8], &[u8])> {
        let old = match self.old_values.get(column)? {
            SqlValue::Blob(value) | SqlValue::TextBytes(value) => value.as_slice(),
            SqlValue::Text(value) => value.as_bytes(),
            _ => return None,
        };
        let SqlValue::Blob(new) = self.new_values.get(column)? else {
            return None;
        };
        Some((old, new))
    }
    pub(super) fn indirect(&self) -> bool {
        self.indirect
    }
    pub(crate) fn operation(&self) -> &str {
        self.operation
    }
    pub(crate) fn table(&self) -> &str {
        &self.table
    }
    pub(crate) fn primary_key(&self) -> &[bool] {
        &self.primary_key
    }
    fn compare_effect(&self, other: &Self) -> Ordering {
        let values = |left: &[SqlValue], right: &[SqlValue]| {
            left.iter()
                .zip(right)
                .map(|(a, b)| a.compare(b))
                .find(|order| *order != Ordering::Equal)
                .unwrap_or_else(|| left.len().cmp(&right.len()))
        };
        self.table
            .cmp(&other.table)
            .then_with(|| self.operation.cmp(other.operation))
            .then_with(|| self.primary_key.cmp(&other.primary_key))
            .then_with(|| values(&self.old_values, &other.old_values))
            .then_with(|| values(&self.new_values, &other.new_values))
    }
}

pub(crate) struct ExpectedEffects(Vec<RowChange>);

impl ExpectedEffects {
    pub(super) fn rows(&self) -> &[RowChange] {
        &self.0
    }

    pub(crate) fn new(mut rows: Vec<RowChange>) -> Self {
        rows.sort_unstable_by(RowChange::compare_effect);
        Self(rows)
    }
}

/** 对账保留原始类型和字节，只忽略来源／回放的间接标记及行输出顺序。 */
pub(crate) fn same_effects(expected: &ExpectedEffects, actual: &[u8]) -> Result<bool, String> {
    let rows = &expected.0;
    let mut consumed = vec![0usize; rows.len()];
    let mut matched = 0usize;
    let mut unexpected = false;
    // 对同值只消费对应的连续区间，不能用一份实际变化抵消两份预期。
    if !actual.is_empty() {
        visit_stream(&mut std::io::Cursor::new(actual), |row| {
            let first = rows.partition_point(|item| item.compare_effect(&row).is_lt());
            if first < rows.len()
                && rows
                    .get(first + consumed[first])
                    .is_some_and(|item| item.compare_effect(&row).is_eq())
            {
                consumed[first] += 1;
                matched += 1;
            } else {
                unexpected = true;
            }
            Ok(())
        })?;
    }
    Ok(!unexpected && matched == rows.len())
}

#[derive(Debug, Serialize)]
pub struct Conflict {
    pub kind: i32,
    pub table: String,
}

#[derive(Debug, Serialize)]
pub struct ApplyResult {
    pub status: i32,
    pub conflicts: Vec<Conflict>,
}

pub fn capture_transaction<T>(
    connection: &mut Connection,
    tables: &[&str],
    write: impl FnOnce(&Transaction<'_>) -> rusqlite::Result<T>,
    persist: impl FnOnce(&Transaction<'_>, &[u8]) -> rusqlite::Result<()>,
) -> rusqlite::Result<(T, Vec<u8>)> {
    let transaction = connection.transaction()?;
    let mut session = Session::new(&transaction)?;
    for table in tables {
        session.attach(Some(*table))?;
    }
    let result = write(&transaction)?;
    let mut bytes = Vec::new();
    session.changeset_strm(&mut bytes)?;
    drop(session);
    persist(&transaction, &bytes)?;
    transaction.commit()?;
    Ok((result, bytes))
}

struct Changeset(*mut ffi::sqlite3_changeset_iter);

impl Drop for Changeset {
    fn drop(&mut self) {
        unsafe { ffi::sqlite3changeset_finalize(self.0) };
    }
}

unsafe fn value(input: *mut ffi::sqlite3_value) -> Result<SqlValue, String> {
    if input.is_null() {
        return Ok(SqlValue::Missing);
    }
    Ok(match ffi::sqlite3_value_type(input) {
        ffi::SQLITE_NULL => SqlValue::Null,
        ffi::SQLITE_INTEGER => SqlValue::Integer(ffi::sqlite3_value_int64(input).to_string()),
        ffi::SQLITE_FLOAT => SqlValue::Real(ffi::sqlite3_value_double(input)),
        ffi::SQLITE_TEXT => {
            let data = ffi::sqlite3_value_text(input);
            let length = ffi::sqlite3_value_bytes(input) as usize;
            let bytes = if length == 0 {
                &[]
            } else if data.is_null() {
                return Err("SQLite returned a null text pointer".into());
            } else {
                slice::from_raw_parts(data, length)
            };
            match std::str::from_utf8(bytes) {
                Ok(text) => SqlValue::Text(text.to_owned()),
                Err(_) => SqlValue::TextBytes(bytes.to_vec()),
            }
        }
        ffi::SQLITE_BLOB => {
            let data = ffi::sqlite3_value_blob(input);
            let length = ffi::sqlite3_value_bytes(input) as usize;
            let bytes = if length == 0 {
                Vec::new()
            } else if data.is_null() {
                return Err("SQLite returned a null blob pointer".into());
            } else {
                slice::from_raw_parts(data.cast::<u8>(), length).to_vec()
            };
            SqlValue::Blob(bytes)
        }
        other => return Err(format!("Unknown SQLite value type: {other}")),
    })
}

fn checked(status: i32) -> Result<(), String> {
    if status == ffi::SQLITE_OK {
        Ok(())
    } else {
        Err(format!("SQLite changeset error: {status}"))
    }
}

pub fn inspect(bytes: &[u8]) -> Result<Vec<RowChange>, String> {
    let length = c_int::try_from(bytes.len()).map_err(|error| error.to_string())?;
    let mut handle = ptr::null_mut();
    unsafe {
        checked(ffi::sqlite3changeset_start(
            &mut handle,
            length,
            bytes.as_ptr().cast_mut().cast(),
        ))?;
        let changeset = Changeset(handle);
        let mut rows = Vec::new();
        loop {
            let status = ffi::sqlite3changeset_next(changeset.0);
            if status == ffi::SQLITE_DONE {
                break;
            }
            if status != ffi::SQLITE_ROW {
                return Err(format!("Invalid changeset: {status}"));
            }
            rows.push(read_row(handle)?);
        }
        Ok(rows)
    }
}

unsafe fn read_row(handle: *mut ffi::sqlite3_changeset_iter) -> Result<RowChange, String> {
    let (mut table, mut count, mut code, mut indirect) = (ptr::null(), 0, 0, 0);
    checked(ffi::sqlite3changeset_op(
        handle,
        &mut table,
        &mut count,
        &mut code,
        &mut indirect,
    ))?;
    let (mut primary_key, mut pk_count) = (ptr::null_mut(), 0);
    checked(ffi::sqlite3changeset_pk(
        handle,
        &mut primary_key,
        &mut pk_count,
    ))?;
    if table.is_null() || primary_key.is_null() || count < 1 || pk_count != count {
        return Err("Invalid changeset table definition".into());
    }
    let mut old_values = Vec::new();
    let mut new_values = Vec::new();
    for column in 0..count {
        let (mut before, mut after) = (ptr::null_mut(), ptr::null_mut());
        if code != ffi::SQLITE_INSERT {
            checked(ffi::sqlite3changeset_old(handle, column, &mut before))?;
        }
        if code != ffi::SQLITE_DELETE {
            checked(ffi::sqlite3changeset_new(handle, column, &mut after))?;
        }
        old_values.push(value(before)?);
        new_values.push(value(after)?);
    }
    Ok(RowChange {
        table: CStr::from_ptr(table)
            .to_str()
            .map_err(|error| error.to_string())?
            .to_owned(),
        operation: match code {
            ffi::SQLITE_INSERT => "insert",
            ffi::SQLITE_UPDATE => "update",
            ffi::SQLITE_DELETE => "delete",
            _ => return Err("Unknown changeset operation".into()),
        },
        indirect: indirect != 0,
        primary_key: slice::from_raw_parts(primary_key, count as usize)
            .iter()
            .map(|flag| *flag != 0)
            .collect(),
        old_values,
        new_values,
    })
}

unsafe extern "C" fn abort_conflict(
    context: *mut c_void,
    kind: c_int,
    iterator: *mut ffi::sqlite3_changeset_iter,
) -> c_int {
    let conflicts = &mut *context.cast::<Vec<Conflict>>();
    let (mut table, mut columns, mut operation, mut indirect) = (ptr::null(), 0, 0, 0);
    if kind != ffi::SQLITE_CHANGESET_FOREIGN_KEY {
        ffi::sqlite3changeset_op(
            iterator,
            &mut table,
            &mut columns,
            &mut operation,
            &mut indirect,
        );
    }
    conflicts.push(Conflict {
        kind,
        table: if table.is_null() {
            String::new()
        } else {
            CStr::from_ptr(table).to_string_lossy().into_owned()
        },
    });
    ffi::SQLITE_CHANGESET_ABORT
}

pub fn apply(connection: &Connection, bytes: &[u8]) -> Result<ApplyResult, String> {
    let length = c_int::try_from(bytes.len()).map_err(|error| error.to_string())?;
    apply_with(connection, |context| unsafe {
        ffi::sqlite3changeset_apply_v2(
            connection.handle(),
            length,
            bytes.as_ptr().cast_mut().cast(),
            None,
            Some(abort_conflict),
            context,
            ptr::null_mut(),
            ptr::null_mut(),
            ffi::SQLITE_CHANGESETAPPLY_FKNOACTION,
        )
    })
}

fn apply_with(
    connection: &Connection,
    apply: impl FnOnce(*mut c_void) -> c_int,
) -> Result<ApplyResult, String> {
    if connection.is_autocommit() {
        return Err("Apply requires an outer transaction".into());
    }
    crate::database::plugin_events::install(connection).map_err(|e| e.to_string())?;
    let guarded:bool=connection.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='replica_install_context')",[],|row|row.get(0)).map_err(|e|e.to_string())?;
    if guarded {
        let active: i64 = connection
            .query_row(
                "SELECT active FROM replica_install_context WHERE id='main'",
                [],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        if active != 0 {
            return Err("Invalid replication installation scope; input retained".into());
        }
        connection
            .execute(
                "UPDATE replica_install_context SET active=1 WHERE id='main'",
                [],
            )
            .map_err(|e| e.to_string())?;
    }
    let mut conflicts = Vec::new();
    let status = apply((&mut conflicts as *mut Vec<Conflict>).cast());
    if guarded {
        connection
            .execute(
                "UPDATE replica_install_context SET active=0 WHERE id='main'",
                [],
            )
            .map_err(|e| e.to_string())?;
    }
    Ok(ApplyResult { status, conflicts })
}
