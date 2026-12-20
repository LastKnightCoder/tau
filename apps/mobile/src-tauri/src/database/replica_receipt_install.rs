//! 受管收件与捕获转换的提交证明。已提交的标记只用于选择文件，恢复仍核验整库。
use super::{
    pages, verified, wal, CapturePrefix, CaptureScope, CommitReceipt, Receipt, INVALID, LIMIT,
};
use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};
use std::{
    cell::RefCell,
    fs,
    path::{Path, PathBuf},
    rc::Rc,
};

const MARKER: &str = "replica:commit-pages";

fn slot(db: &Connection) -> rusqlite::Result<Option<u8>> {
    let marker: Option<String> = db
        .query_row(
            "SELECT value FROM main.schema_meta WHERE key=?",
            [MARKER],
            |r| r.get(0),
        )
        .optional()?;
    Ok(marker.and_then(|text| match text.as_bytes() {
        [b'0', b'/', ..] => Some(0),
        [b'1', b'/', ..] => Some(1),
        _ => None,
    }))
}

fn pending(anchor: &Path, slot: u8) -> PathBuf {
    anchor.with_extension(format!("prepared-{slot}"))
}

pub(super) fn candidate(db: &Connection, anchor: &Path) -> Option<Receipt> {
    let path = pending(anchor, slot(db).ok()??);
    super::load(&path)
}

// 进程可能在 COMMIT 和主回执发布之间退出。恢复时也要保留从旧检查点到当前映像的连续证明。
pub(super) fn promote(db: &Connection, anchor: &Path, receipt: &Receipt) -> bool {
    let Some(index) = slot(db).ok().flatten() else {
        return false;
    };
    let path = pending(anchor, index);
    if super::load(&path).as_ref() != Some(receipt) {
        return false;
    }
    publish(&path, anchor, receipt);
    true
}

fn publish(path: &Path, anchor: &Path, receipt: &Receipt) {
    let _ = super::history::advance(anchor, receipt);
    let _ = fs::rename(path, anchor);
}

pub(crate) struct Install<'a> {
    proof: &'a CommitReceipt,
    scope: &'a CaptureScope,
    capture: bool,
    owner: &'a str,
    anchor: PathBuf,
    context: String,
    saved: Rc<RefCell<Option<Saved>>>,
    started: std::time::Instant,
}
struct Saved {
    path: PathBuf,
    receipt: Receipt,
    hashes: Vec<[u8; 32]>,
    upgrade_pages: Option<Vec<u32>>,
    revision: i64,
    bytes: usize,
    size: usize,
}

impl<'a> Install<'a> {
    pub(crate) fn new(
        proof: &'a CommitReceipt,
        scope: &'a CaptureScope,
        owner: &'a str,
        directory: &Path,
        capture: bool,
    ) -> Option<Self> {
        if proof.context.is_empty() || proof.context.len() > 4096 {
            return None;
        }
        let key = super::receipt_key(scope).ok()?;
        Some(Self {
            proof,
            scope,
            capture,
            owner,
            anchor: directory.join(&key),
            context: super::receipt_context("tau-page-receipt", &key, &proof.context).ok()?,
            saved: Rc::default(),
            started: std::time::Instant::now(),
        })
    }

    pub(crate) fn stage(
        &self,
        db: &Connection,
        expected: &str,
    ) -> Result<Option<wal::Evidence>, String> {
        let Ok(revision) = self.proof.revision(self.capture) else {
            return Ok(None);
        };
        let current: i64 = db
            .query_row(
                "SELECT revision FROM replica_state WHERE id='main'",
                [],
                |r| r.get(0),
            )
            .map_err(|_| INVALID)?;
        if current.to_string() != revision
            || pages::check_receipt(self.owner, self.scope, &self.proof.id, None, self.capture)
                .is_err()
        {
            return Ok(None);
        }
        if self.capture {
            super::replica_exchange::validate_identity(db, self.scope)?;
        } else {
            super::replica_exchange::validate_state(db, self.scope)?;
        }
        let safe:bool = db.query_row(
            "SELECT active=0
                AND NOT EXISTS(SELECT 1 FROM main.sqlite_schema WHERE type='trigger' AND tbl_name='schema_meta' COLLATE NOCASE)
                AND NOT EXISTS(SELECT 1 FROM temp.sqlite_schema WHERE type='trigger' AND tbl_name='schema_meta' COLLATE NOCASE)
                FROM replica_install_context WHERE id='main'",
            [], |row|row.get(0)
        ).map_err(|_|INVALID)?;
        if !safe
            || db
                .pragma_query_value(None, "journal_mode", |r| r.get::<_, String>(0))
                .as_deref()
                != Ok("wal")
        {
            return Ok(None);
        }
        super::verify_file(db)?;
        let mut receipt = Receipt {
            context: self.context.clone(),
            material: self.proof.material.clone(),
            digest: String::new(),
        };
        if self.capture {
            let last: i64 = db
                .query_row(
                    "SELECT coalesce(max(id),0) FROM replica_capture_batches",
                    [],
                    |r| r.get(0),
                )
                .map_err(|_| INVALID)?;
            if last > 0 {
                receipt.material = serde_json::to_string(&CapturePrefix {
                    capture_through: last,
                    proof: receipt.material,
                })
                .map_err(|_| INVALID)?;
                if receipt.material.len() > LIMIT {
                    return Ok(None);
                }
            }
        }
        let Some((size, hashes, scanned)) = verified::before_install(db, expected, &self.context)
        else {
            return Ok(None);
        };
        self.stage_pages(db, receipt, current, size, hashes, scanned, false)
            .map(Some)
    }

    pub(super) fn stage_pages(
        &self,
        db: &Connection,
        mut receipt: Receipt,
        current: i64,
        size: usize,
        mut hashes: Vec<[u8; 32]>,
        scanned: bool,
        required: bool,
    ) -> Result<wal::Evidence, String> {
        let slot = if slot(db).map_err(|_| INVALID)? == Some(0) {
            1
        } else {
            0
        };
        let path = pending(&self.anchor, slot);
        db.execute("INSERT INTO main.schema_meta(key,value,updated_at) VALUES(?,?,0) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=0",
            rusqlite::params![MARKER,format!("{slot}/{}",uuid::Uuid::new_v4())]).map_err(|e|e.to_string())?;
        let saved = self.saved.clone();
        Ok(wal::Evidence::new(size, move |changed, count| {
            let old = hashes.len();
            if count > verified::MAX_PAGES
                || (count as usize) < old
                || count as usize - old > wal::MAX_FRAMES
                || (old as u32 + 1..=count).any(|p| !changed.contains_key(&p))
            {
                return if required {
                    Err(INVALID.into())
                } else {
                    Ok(())
                };
            }
            let bytes = if scanned {
                size * count as usize
            } else {
                size * changed.len()
            };
            let upgrade_pages = required.then(|| changed.keys().copied().collect());
            hashes.resize(count as usize, [0; 32]);
            for (page, hash) in changed {
                hashes[page as usize - 1] = hash;
            }
            let mut root = super::root(&receipt, size, count);
            root.update(hashes.as_flattened());
            receipt.digest = super::hex(root.finish());
            super::prepare_file(&path, &receipt)?;
            *saved.borrow_mut() = Some(Saved {
                path,
                receipt,
                hashes,
                upgrade_pages,
                revision: current,
                bytes,
                size,
            });
            Ok(())
        }))
    }

    pub(crate) fn finish(&self, db: &Connection, token: &str) -> Option<Value> {
        let saved = self.saved.take()?;
        if super::replica_commit::token(db).ok()? != token {
            return None;
        }
        let count = saved.hashes.len();
        // 即便进程在这里被终止，重开也能找到事务所选的备用证明。
        publish(&saved.path, &self.anchor, &saved.receipt);
        super::tail::activate(db, &self.anchor, saved.revision);
        verified::remember_install(
            token,
            &self.context,
            saved.size,
            saved.hashes,
            saved.upgrade_pages,
        );
        Some(
            json!({"status":"saved","bytes":saved.bytes,"rootPages":count,"fullScan":saved.bytes==count*saved.size,"durationMs":self.started.elapsed().as_millis()}),
        )
    }
}
