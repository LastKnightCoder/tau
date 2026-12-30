use super::capture::{self, CapturedTransaction};
use rusqlite::{Connection, Params, TransactionBehavior};
use std::ops::{Deref, DerefMut};
use std::path::Path;

/** 主库来源事务和独立SQL提交共用同一捕获边界；原生安装继续显式使用裸连接。 */
pub struct MainConnection(Connection);

impl MainConnection {
    #[cfg(test)]
    pub(crate) fn open(path: impl AsRef<Path>) -> rusqlite::Result<Self> {
        Self::configure(Connection::open(path)?)
    }
    pub(crate) fn open_existing(path: impl AsRef<Path>) -> rusqlite::Result<Self> {
        Self::configure(Connection::open_with_flags(
            path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE,
        )?)
    }
    fn configure(connection: Connection) -> rusqlite::Result<Self> {
        connection.execute_batch("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;")?;
        crate::database::plugin_events::install(&connection)?;
        Ok(Self::new(connection))
    }
    pub(crate) fn new(connection: Connection) -> Self {
        Self(connection)
    }
    #[track_caller]
    pub(crate) fn transaction(&mut self) -> rusqlite::Result<CapturedTransaction<'_>> {
        capture::transaction(&self.0)
    }
    #[track_caller]
    pub(crate) fn transaction_with_behavior(
        &mut self,
        behavior: TransactionBehavior,
    ) -> rusqlite::Result<CapturedTransaction<'_>> {
        capture::transaction_with_behavior(&self.0, behavior)
    }
    #[track_caller]
    pub(crate) fn execute<P: Params>(&self, sql: &str, params: P) -> rusqlite::Result<usize> {
        if !self.0.is_autocommit() {
            return self.0.execute(sql, params);
        }
        let tx = capture::transaction(&self.0)?;
        let changed = tx.execute(sql, params)?;
        tx.commit()?;
        Ok(changed)
    }
}

impl Deref for MainConnection {
    type Target = Connection;
    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

impl DerefMut for MainConnection {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.0
    }
}

#[cfg(test)]
#[path = "main_connection_tests.rs"]
mod tests;
