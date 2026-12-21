//! Only the final prefix swap runs inside a write transaction.
use super::{digest, head, recover, Connection, Error, Result, TransactionBehavior};
use rusqlite::{params, OpenFlags, OptionalExtension};
use std::{path::PathBuf, sync::mpsc, thread};
use tau_ink_document::{decode, encode, Frame};

pub(super) struct Plan {
    key: String,
    revision: i64,
    token: String,
    previous: String,
    snapshot: Vec<u8>,
    checksum: String,
}

pub(super) fn plan(db: &mut Connection, key: &str) -> Result<Option<Plan>> {
    let tx = db.transaction()?;
    let Some(page) = recover(&tx, key)? else {
        return Ok(None);
    };
    if page.deltas == 0 {
        return Ok(None);
    }
    let revision = page.revision();
    let previous = tx.query_row(
        "SELECT checksum FROM frames WHERE page=?1 AND revision=?2",
        params![key, revision],
        |row| row.get(0),
    )?;
    tx.commit()?;
    let snapshot = encode(&Frame::Snapshot(page.document.clone()))?;
    if !matches!(decode(&snapshot)?, Frame::Snapshot(check) if check == page.document) {
        return Err(Error::Corrupt);
    }
    Ok(Some(Plan {
        key: key.into(),
        revision,
        checksum: digest(key, revision, "", page.token(), &snapshot),
        token: page.head.token,
        previous,
        snapshot,
    }))
}

pub(super) fn install(db: &mut Connection, plan: Plan) -> Result<bool> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let current = head(&tx, &plan.key)?.ok_or(Error::Corrupt)?;
    if current.revision < plan.revision {
        return Err(Error::Conflict);
    }
    let matching = tx
        .query_row(
            "SELECT 1 FROM frames WHERE page=?1 AND revision=?2 AND token=?3 AND checksum=?4",
            params![plan.key, plan.revision, plan.token, plan.previous],
            |_| Ok(()),
        )
        .optional()?;
    if matching.is_none() {
        return Ok(false);
    }
    // The revision and token of the folded prefix stay unchanged for newer edits.
    tx.execute(
        "DELETE FROM frames WHERE page=?1 AND revision<?2",
        params![plan.key, plan.revision],
    )?;
    let written = tx.execute(
        "UPDATE frames SET body=?3,checksum=?4 WHERE page=?1 AND revision=?2",
        params![plan.key, plan.revision, plan.snapshot, plan.checksum],
    )?;
    if written != 1 {
        return Err(Error::Conflict);
    }
    tx.commit()?;
    Ok(true)
}

enum Job {
    Fold(String),
    Drain(mpsc::Sender<Result<()>>),
}

pub(super) struct Worker {
    queue: mpsc::SyncSender<Job>,
    thread: Option<thread::JoinHandle<()>>,
}

impl Worker {
    pub(super) fn start(path: PathBuf) -> Result<Self> {
        let (queue, requests) = mpsc::sync_channel(1);
        let thread = thread::Builder::new()
            .name("ink-checkpoint".into())
            .spawn(move || {
                let mut error = None;
                while let Ok(job) = requests.recv() {
                    match job {
                        Job::Fold(key) => {
                            if let Err(e) = fold(&path, &key) {
                                error = Some(e);
                            }
                        }
                        Job::Drain(done) => {
                            let _ = done.send(error.take().map_or(Ok(()), Err));
                        }
                    }
                }
            })
            .map_err(|_| Error::Maintenance)?;
        Ok(Self {
            queue,
            thread: Some(thread),
        })
    }

    pub(super) fn schedule(&self, key: &str) {
        // Repeated hot writes must not queue full-page snapshots.
        let _ = self.queue.try_send(Job::Fold(key.into()));
    }

    pub(super) fn drain(&self) -> Result<()> {
        let (done, result) = mpsc::channel();
        self.queue
            .send(Job::Drain(done))
            .map_err(|_| Error::Maintenance)?;
        result.recv().map_err(|_| Error::Maintenance)?
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        let (closed, _) = mpsc::sync_channel(0);
        drop(std::mem::replace(&mut self.queue, closed));
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

fn fold(path: &PathBuf, key: &str) -> Result<()> {
    let mut db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    db.pragma_update(None, "synchronous", "FULL")?;
    let (count, bytes): (i64, i64) = db.query_row(
        "SELECT count(*),coalesce(sum(length(body)),0) FROM frames WHERE page=?1
         AND revision > (SELECT min(revision) FROM frames WHERE page=?1)",
        [key],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    if count < super::MAX_DELTAS && bytes < super::MAX_LOG_BYTES as i64 {
        return Ok(());
    }
    if let Some(candidate) = plan(&mut db, key)? {
        install(&mut db, candidate)?;
    }
    Ok(())
}
