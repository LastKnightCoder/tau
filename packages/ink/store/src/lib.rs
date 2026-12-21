//! Transactional local recovery for one active ink document at a time.
//! Only the caller owns the database path and maps host pages to stable keys.
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use sha2::{Digest, Sha256};
use std::path::Path;
use tau_ink_document::{decode, encode, Change, Document, Frame, MAX_FRAME_BYTES};

const FORMAT: i64 = 1;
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
}

pub struct Receipt {
    pub token: String,
    pub revision: i64,
    pub bytes: usize,
    pub checkpoint: bool,
}

pub struct Store {
    db: Connection,
    active: Option<Page>,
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
                    && prior.deltas < MAX_DELTAS
                    && prior.bytes + size <= MAX_LOG_BYTES =>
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
            tx.pragma_update(None, "user_version", FORMAT)?;
        } else if version != FORMAT {
            return Err(Error::Unsupported);
        }
        tx.commit()?;
        db.pragma_update(None, "foreign_keys", true)?;
        db.pragma_update_and_check(None, "journal_mode", "WAL", |r| r.get::<_, String>(0))?;
        db.pragma_update(None, "synchronous", "FULL")?;
        Ok(Self { db, active: None })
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
        Ok(self.active.as_ref())
    }

    pub fn commit(&mut self, key: &str, base: Option<&str>, change: Change) -> Result<Receipt> {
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
        let delta = Frame::Delta(change);
        let payload = encode(&delta)?;
        let parent = base.unwrap_or_default();
        let token = digest(key, 0, parent, "", &payload);
        if let Some(page) = prior {
            if page.token() == token {
                return Ok(Receipt {
                    token,
                    revision: page.revision(),
                    bytes: 0,
                    checkpoint: false,
                });
            }
        }
        if base != prior.map(Page::token) {
            return Err(Error::Conflict);
        }
        let Frame::Delta(change) = delta else {
            return Err(Error::Corrupt);
        };
        let next = document.apply(&change)?;
        let revision = prior
            .map_or(0, Page::revision)
            .checked_add(1)
            .ok_or(Error::Corrupt)?;
        let checkpoint =
            prior.is_none_or(|p| p.deltas >= MAX_DELTAS || p.bytes + payload.len() > MAX_LOG_BYTES);
        let (body, deltas, bytes) = if checkpoint {
            // A cached page must never replace damaged recovery material.
            if let Some(page) = prior {
                if recover(&tx, key)?.as_ref().map(|p| &p.document) != Some(&page.document) {
                    return Err(Error::Corrupt);
                }
            }
            let snapshot = encode(&Frame::Snapshot(next.clone()))?;
            if !matches!(decode(&snapshot)?, Frame::Snapshot(check) if check == next) {
                return Err(Error::Corrupt);
            }
            (snapshot, 0, 0)
        } else {
            let page = prior.ok_or(Error::Corrupt)?;
            let bytes = page.bytes + payload.len();
            (payload, page.deltas + 1, bytes)
        };
        let checksum = digest(
            key,
            revision,
            if checkpoint { "" } else { parent },
            &token,
            &body,
        );
        tx.execute(
            "INSERT INTO pages VALUES(?1,?2,?3) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,token=excluded.token",
            params![key, revision, token],
        )?;
        tx.execute(
            "INSERT INTO frames VALUES(?1,?2,?3,?4,?5)",
            params![key, revision, token, checksum, body],
        )?;
        if checkpoint {
            tx.execute(
                "DELETE FROM frames WHERE page=?1 AND revision<?2",
                params![key, revision],
            )?;
        }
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

    #[test]
    fn interrupted_rollover_preserves_the_last_edit_and_a_bad_tail_stops_writes() {
        let mut store = Store::open(":memory:").unwrap();
        let mut last = store.commit("a", None, settings(2.0)).unwrap();
        loop {
            let next = store.commit("a", Some(&last.token), settings(6.0)).unwrap();
            last = next;
            if last.checkpoint {
                break;
            }
            assert!(last.revision <= MAX_DELTAS + 1);
        }
        let mut token = last.token;
        for _ in 0..MAX_DELTAS {
            token = store
                .commit("a", Some(&token), settings(9.0))
                .unwrap()
                .token;
        }
        store.db.execute_batch("CREATE TEMP TRIGGER stop BEFORE DELETE ON frames BEGIN SELECT RAISE(ABORT,'fail'); END").unwrap();
        assert!(matches!(
            store.commit("a", Some(&token), settings(12.0)),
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
