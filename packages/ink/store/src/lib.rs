//! Transactional local recovery for one active ink document at a time.
//! Only the caller owns the database path and maps host pages to stable keys.
mod compact;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use sha2::{Digest, Sha256};
use std::path::Path;
use tau_ink_document::{decode, encode, Change, Document, Frame, MAX_FRAME_BYTES};

const FORMAT: i64 = 2;
const RESERVE_BYTES: i64 = 256 * 1024;
const MAX_BACKLOG: i64 = 1024;
const MAX_BACKLOG_BYTES: usize = 64 * 1024 * 1024;
const MAX_DELTAS: i64 = 128;
const MAX_LOG_BYTES: usize = 1024 * 1024;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("不是当前版本的手写库，原件已保留")]
    Unsupported,
    #[error("手写记录缺失或损坏，已停止写入")]
    Corrupt,
    #[error("手写稿已变化，请保留当前页面并核对")]
    Conflict,
    #[error("手写库空间不足，请腾出空间后重试")]
    Full,
    #[error("手写库仍需整理，请稍后重试")]
    Maintenance,
    #[error(transparent)]
    Document(#[from] tau_ink_document::Error),
    #[error("手写库读写失败")]
    Database(#[from] rusqlite::Error),
}

type Result<T> = std::result::Result<T, Error>;

#[derive(Debug, PartialEq)]
struct Head {
    revision: i64,
    token: String,
}

pub struct Page {
    key: String,
    head: Head,
    document: Document,
    deltas: i64,
    bytes: usize,
}

impl Page {
    pub fn document(&self) -> &Document {
        &self.document
    }
    pub fn token(&self) -> &str {
        &self.head.token
    }
    pub fn revision(&self) -> i64 {
        self.head.revision
    }
    pub fn snapshot_revision(&self) -> i64 {
        self.head.revision - self.deltas
    }
}

pub struct Receipt {
    pub token: String,
    pub revision: i64,
    pub bytes: usize,
    pub checkpoint: bool,
    pub low_space: bool,
}

pub struct Store {
    db: Connection,
    active: Option<Page>,
    worker: Option<compact::Worker>,
}

fn digest(key: &str, revision: i64, parent: &str, token: &str, payload: &[u8]) -> String {
    let mut hash = Sha256::new();
    hash.update((key.len() as u64).to_le_bytes());
    hash.update(key.as_bytes());
    hash.update(revision.to_le_bytes());
    hash.update(parent.as_bytes());
    hash.update(token.as_bytes());
    hash.update(payload);
    format!("{:x}", hash.finalize())
}

fn edit_token(key: &str, base: Option<&str>, payload: &[u8]) -> String {
    digest(key, 0, base.unwrap_or_default(), "", payload)
}

fn head(db: &Connection, key: &str) -> Result<Option<Head>> {
    if key.is_empty() || key.len() > 512 {
        return Err(Error::Conflict);
    }
    if db.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))? != FORMAT {
        return Err(Error::Unsupported);
    }
    Ok(db
        .query_row(
            "SELECT revision,token FROM pages WHERE id=?1",
            [key],
            |row| {
                Ok(Head {
                    revision: row.get(0)?,
                    token: row.get(1)?,
                })
            },
        )
        .optional()?)
}

fn recover(db: &Connection, key: &str) -> Result<Option<Page>> {
    let expected = head(db, key)?;
    let mut query = db.prepare(
        "SELECT revision,token,checksum,length(body),body FROM frames WHERE page=?1 ORDER BY revision"
    )?;
    let mut rows = query.query([key])?;
    let mut page: Option<Page> = None;
    while let Some(row) = rows.next()? {
        let revision: i64 = row.get(0)?;
        let token: String = row.get(1)?;
        let checksum: String = row.get(2)?;
        let size = usize::try_from(row.get::<_, i64>(3)?).map_err(|_| Error::Corrupt)?;
        if expected.is_none() || revision <= 0 || token.len() != 64 || size > MAX_FRAME_BYTES {
            return Err(Error::Corrupt);
        }
        let bytes: Vec<u8> = row.get(4)?;
        let parent = page.as_ref().map_or("", Page::token);
        if checksum != digest(key, revision, parent, &token, &bytes) {
            return Err(Error::Corrupt);
        }
        let head = Head { revision, token };
        match (&mut page, decode(&bytes)?) {
            (None, Frame::Snapshot(document)) => {
                page = Some(Page {
                    key: key.to_owned(),
                    head,
                    document,
                    deltas: 0,
                    bytes: 0,
                });
            }
            (Some(prior), Frame::Delta(change))
                if prior.revision().checked_add(1) == Some(revision)
                    && prior.deltas < MAX_BACKLOG
                    && prior.bytes + size <= MAX_BACKLOG_BYTES =>
            {
                prior.document = prior.document.apply(&change)?;
                prior.head = head;
                prior.deltas += 1;
                prior.bytes += size;
            }
            _ => return Err(Error::Corrupt),
        }
    }
    if expected.as_ref() != page.as_ref().map(|p| &p.head) {
        return Err(Error::Corrupt);
    }
    Ok(page)
}

fn storage_error(error: rusqlite::Error) -> Error {
    if error.sqlite_error_code() == Some(rusqlite::ErrorCode::DiskFull) {
        Error::Full
    } else {
        Error::Database(error)
    }
}

impl Store {
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        let mut db = Connection::open(path)?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let version: i64 = tx.pragma_query_value(None, "user_version", |r| r.get(0))?;
        if version == 0
            && !tx.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_schema)", [], |r| {
                r.get::<_, bool>(0)
            })?
        {
            tx.execute_batch(
                "CREATE TABLE pages(id TEXT PRIMARY KEY NOT NULL,revision INTEGER NOT NULL,token TEXT NOT NULL);
                 CREATE TABLE frames(page TEXT NOT NULL REFERENCES pages(id),revision INTEGER NOT NULL,
                   token TEXT NOT NULL,checksum TEXT NOT NULL,body BLOB NOT NULL,PRIMARY KEY(page,revision)) WITHOUT ROWID;"
            )?;
        } else if version != FORMAT && version != 1 {
            return Err(Error::Unsupported);
        }
        if version < FORMAT {
            // Reject unrelated databases before upgrading an older Lab journal.
            tx.prepare("SELECT id,revision,token FROM pages LIMIT 0")?;
            tx.prepare("SELECT page,revision,checksum,token,body FROM frames LIMIT 0")?;
            tx.execute(
                "CREATE TABLE reserve(id INTEGER PRIMARY KEY CHECK(id=1),space BLOB NOT NULL)",
                [],
            )?;
            tx.pragma_update(None, "user_version", FORMAT)?;
        }
        tx.commit()?;
        db.pragma_update(None, "foreign_keys", true)?;
        db.pragma_update_and_check(None, "journal_mode", "WAL", |r| r.get::<_, String>(0))?;
        db.pragma_update(None, "synchronous", "FULL")?;
        let worker = db
            .path()
            .filter(|name| !name.is_empty())
            .map(|name| compact::Worker::start(name.into()))
            .transpose()?;
        let mut store = Self {
            db,
            active: None,
            worker,
        };
        match store.rearm() {
            Ok(()) | Err(Error::Full) => Ok(store),
            Err(error) => Err(error),
        }
    }

    pub fn contains(&self, key: &str) -> Result<bool> {
        Ok(head(&self.db, key)?.is_some())
    }

    /// A page switch always reconstructs from a consistent on-disk view.
    pub fn read(&mut self, key: &str) -> Result<Option<&Page>> {
        self.active = None;
        let tx = self.db.transaction()?;
        let page = recover(&tx, key)?;
        tx.commit()?;
        self.active = page;
        self.schedule();
        Ok(self.active.as_ref())
    }

    /// A late WebView outbox can predate the last receipt. Only a retained frame
    /// in the verified page may acknowledge an edit without appending it again.
    pub fn confirm_edit(
        &mut self,
        key: &str,
        current: &str,
        revision: i64,
        base: Option<&str>,
        change: Change,
    ) -> Result<String> {
        let tx = self.db.transaction()?;
        let page = self.active.as_ref().ok_or(Error::Conflict)?;
        if page.key != key
            || page.token() != current
            || Some(&page.head) != head(&tx, key)?.as_ref()
            || revision < page.snapshot_revision()
            || revision > page.revision()
        {
            return Err(Error::Conflict);
        }
        let token = edit_token(key, base, &encode(&Frame::Delta(change))?);
        let retained: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM frames WHERE page=?1 AND revision=?2 AND token=?3)",
            params![key, revision, token],
            |row| row.get(0),
        )?;
        if !retained {
            return Err(Error::Conflict);
        }
        Ok(token)
    }

    fn rearm(&mut self) -> Result<()> {
        self.db
            .execute(
                "INSERT INTO reserve SELECT 1,zeroblob(?1) WHERE NOT EXISTS(SELECT 1 FROM reserve)",
                [RESERVE_BYTES],
            )
            .map_err(storage_error)?;
        Ok(())
    }

    pub fn low_space(&self) -> Result<bool> {
        Ok(self
            .db
            .query_row("SELECT NOT EXISTS(SELECT 1 FROM reserve)", [], |r| r.get(0))?)
    }

    fn schedule(&self) {
        if let (Some(worker), Some(page)) = (&self.worker, &self.active) {
            if page.deltas >= MAX_DELTAS || page.bytes >= MAX_LOG_BYTES {
                worker.schedule(&page.key);
            }
        }
    }

    pub fn drain(&self) -> Result<()> {
        self.worker.as_ref().map_or(Ok(()), compact::Worker::drain)
    }

    pub fn commit(&mut self, key: &str, base: Option<&str>, change: Change) -> Result<Receipt> {
        let delta = Frame::Delta(change);
        let payload = encode(&delta)?;
        let Frame::Delta(change) = delta else {
            return Err(Error::Corrupt);
        };
        let result = self.append(key, base, &change, &payload, false);
        let result = match result {
            Err(Error::Database(db))
                if db.sqlite_error_code() == Some(rusqlite::ErrorCode::DiskFull) =>
            {
                // Free preallocated pages and append the very same edit atomically.
                self.append(key, base, &change, &payload, true)
                    .map_err(|e| match e {
                        Error::Database(db) => storage_error(db),
                        other => other,
                    })
            }
            other => other,
        };
        self.schedule();
        result
    }

    fn append(
        &mut self,
        key: &str,
        base: Option<&str>,
        change: &Change,
        payload: &[u8],
        release: bool,
    ) -> Result<Receipt> {
        let tx = self
            .db
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current = head(&tx, key)?;
        let cached = self
            .active
            .as_ref()
            .filter(|p| p.key == key && Some(&p.head) == current.as_ref());
        let loaded;
        let prior = if let Some(page) = cached {
            Some(page)
        } else {
            loaded = recover(&tx, key)?;
            loaded.as_ref()
        };
        if base.is_some_and(|token| token.len() != 64) {
            return Err(Error::Conflict);
        }
        let empty;
        let document = if let Some(page) = prior {
            &page.document
        } else {
            empty = Document::new(change.config, Vec::new())?;
            &empty
        };
        let parent = base.unwrap_or_default();
        let token = edit_token(key, base, payload);
        if let Some(page) = prior {
            if page.token() == token {
                return Ok(Receipt {
                    token,
                    revision: page.revision(),
                    bytes: 0,
                    checkpoint: false,
                    low_space: tx.query_row(
                        "SELECT NOT EXISTS(SELECT 1 FROM reserve)",
                        [],
                        |r| r.get(0),
                    )?,
                });
            }
        }
        if base != prior.map(Page::token) {
            return Err(Error::Conflict);
        }
        if release {
            if tx.execute("DELETE FROM reserve WHERE id=1", [])? != 1 {
                return Err(Error::Full);
            }
        } else if tx.query_row("SELECT NOT EXISTS(SELECT 1 FROM reserve)", [], |r| {
            r.get::<_, bool>(0)
        })? {
            tx.execute(
                "INSERT INTO reserve VALUES(1,zeroblob(?1))",
                [RESERVE_BYTES],
            )
            .map_err(storage_error)?;
        }
        let next = document.apply(change)?;
        let revision = prior
            .map_or(0, Page::revision)
            .checked_add(1)
            .ok_or(Error::Corrupt)?;
        let checkpoint = prior.is_none();
        let initial;
        let (body, deltas, bytes) = if let Some(page) = prior {
            // A background fold advances the first revision without changing the tip.
            let first: i64 = tx.query_row(
                "SELECT min(revision) FROM frames WHERE page=?1",
                [key],
                |row| row.get(0),
            )?;
            let count = page.revision() - first;
            if count < 0 || count > page.deltas {
                return Err(Error::Corrupt);
            }
            let old_bytes = if count == page.deltas {
                page.bytes
            } else {
                let n:i64=tx.query_row("SELECT coalesce(sum(length(body)),0) FROM frames WHERE page=?1 AND revision>?2",params![key,first],|r|r.get(0))?;
                usize::try_from(n).map_err(|_| Error::Corrupt)?
            };
            if count >= MAX_BACKLOG || old_bytes + payload.len() > MAX_BACKLOG_BYTES {
                return Err(Error::Maintenance);
            }
            (payload, count + 1, old_bytes + payload.len())
        } else {
            initial = encode(&Frame::Snapshot(next.clone()))?;
            if !matches!(decode(&initial)?, Frame::Snapshot(check) if check == next) {
                return Err(Error::Corrupt);
            }
            (initial.as_slice(), 0, 0)
        };
        let checksum = digest(
            key,
            revision,
            if checkpoint { "" } else { parent },
            &token,
            body,
        );
        tx.execute(
            "INSERT INTO pages VALUES(?1,?2,?3) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,token=excluded.token",
            params![key, revision, token],
        )?;
        tx.execute(
            "INSERT INTO frames VALUES(?1,?2,?3,?4,?5)",
            params![key, revision, token, checksum, body],
        )?;
        tx.commit()?;
        self.active = Some(Page {
            key: key.to_owned(),
            head: Head {
                revision,
                token: token.clone(),
            },
            document: next,
            deltas,
            bytes,
        });
        Ok(Receipt {
            token,
            revision,
            bytes: body.len(),
            checkpoint,
            low_space: release,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tau_ink_document::Brush;

    fn settings(width: f64) -> Change {
        Change {
            config: Brush {
                mode: 2,
                width,
                beta: 0.1,
                response: 0.8,
                curve: 1,
            },
            remove: vec![],
            insert: vec![],
            edit: vec![],
        }
    }

    #[test]
    fn lost_reply_is_idempotent_but_a_different_stale_edit_cannot_commit() {
        let mut store = Store::open(":memory:").unwrap();
        let first = store.commit("a", None, settings(4.0)).unwrap();
        let saved = store
            .commit("a", Some(&first.token), settings(8.0))
            .unwrap();
        assert!(store.read("b").unwrap().is_none());
        let retry = store
            .commit("a", Some(&first.token), settings(8.0))
            .unwrap();
        assert_eq!(retry.revision, saved.revision);
        assert_eq!(retry.token, saved.token);
        assert!(matches!(
            store.commit("a", Some(&first.token), settings(7.0)),
            Err(Error::Conflict)
        ));
        assert_eq!(
            store.read("a").unwrap().unwrap().document().config().width,
            8.0
        );
    }

    // Android restored an old pending edit after eight later edits were durable.
    #[test]
    fn old_outbox_must_match_the_recorded_edit_and_revision_without_replacing_the_head() {
        let mut store = Store::open(":memory:").unwrap();
        let first = store.commit("a", None, settings(4.0)).unwrap();
        let second = store
            .commit("a", Some(&first.token), settings(8.0))
            .unwrap();
        let latest = store
            .commit("a", Some(&second.token), settings(5.0))
            .unwrap();
        store.read("a").unwrap();
        let mut confirm = |revision, width| {
            store.confirm_edit(
                "a",
                &latest.token,
                revision,
                Some(&first.token),
                settings(width),
            )
        };
        assert_eq!(confirm(second.revision, 8.0).unwrap(), second.token);
        assert!(matches!(
            confirm(second.revision, 7.0),
            Err(Error::Conflict)
        ));
        assert!(matches!(
            confirm(latest.revision, 8.0),
            Err(Error::Conflict)
        ));
        assert_eq!(store.read("a").unwrap().unwrap().token(), latest.token);
    }

    #[test]
    fn last_edit_uses_the_reserve_then_blocks_until_room_is_available() {
        let mut store = Store::open(":memory:").unwrap();
        let mut receipt = store.commit("paper", None, settings(3.0)).unwrap();
        let pages: i64 = store
            .db
            .pragma_query_value(None, "page_count", |r| r.get(0))
            .unwrap();
        store
            .db
            .pragma_update_and_check(None, "max_page_count", pages, |r| r.get::<_, i64>(0))
            .unwrap();
        while !receipt.low_space {
            receipt = store
                .commit("paper", Some(&receipt.token), settings(7.0))
                .unwrap();
        }
        assert!(matches!(
            store.commit("paper", Some(&receipt.token), settings(8.0)),
            Err(Error::Full)
        ));
        assert_eq!(store.read("paper").unwrap().unwrap().token(), receipt.token);
        store
            .db
            .pragma_update_and_check(None, "max_page_count", pages * 2, |r| r.get::<_, i64>(0))
            .unwrap();
        let next = store
            .commit("paper", Some(&receipt.token), settings(8.0))
            .unwrap();
        assert_eq!(next.revision, receipt.revision + 1);
        assert!(!next.low_space);
    }

    #[test]
    fn interrupted_rollover_preserves_the_last_edit_and_a_bad_tail_stops_writes() {
        let mut store = Store::open(":memory:").unwrap();
        let first = store.commit("a", None, settings(2.0)).unwrap();
        let edit = store
            .commit("a", Some(&first.token), settings(6.0))
            .unwrap();
        let plan = compact::plan(&mut store.db, "a").unwrap().unwrap();
        let token = store
            .commit("a", Some(&edit.token), settings(9.0))
            .unwrap()
            .token;
        assert!(compact::install(&mut store.db, plan).unwrap());
        let plan = compact::plan(&mut store.db, "a").unwrap().unwrap();
        store.db.execute_batch("CREATE TEMP TRIGGER stop BEFORE DELETE ON frames BEGIN SELECT RAISE(ABORT,'fail'); END").unwrap();
        assert!(matches!(
            compact::install(&mut store.db, plan),
            Err(Error::Database(_))
        ));
        let page = store.read("a").unwrap().unwrap();
        assert_eq!(page.token(), token);
        assert_eq!(page.document().config().width, 9.0);
        store
            .db
            .execute("UPDATE frames SET body=x'00' WHERE token=?1", [&token])
            .unwrap();
        assert!(matches!(store.read("a"), Err(Error::Corrupt)));
        assert!(matches!(
            store.commit("a", Some(&token), settings(8.0)),
            Err(Error::Corrupt)
        ));
    }
}
