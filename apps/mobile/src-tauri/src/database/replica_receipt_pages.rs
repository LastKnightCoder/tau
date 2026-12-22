//! 只为同一活动连接签发下一份回执复用页摘要。读取持久回执仍独立核验完整映像。
use super::{pages, verify_file};
use ring::digest::{self, SHA256};
use rusqlite::{Connection, Transaction};
use std::{
    collections::BTreeMap,
    fs::File,
    io::Read,
    sync::{Arc, Mutex},
};

type Hash = [u8; 32];
pub(super) const MAX_PAGES: u32 = 327680; // 每个映像最多保留 10 MiB 的 SHA-256。
const MAX_WAL: u64 = 16 * 1024 * 1024;
static PREVIOUS: Mutex<Option<VerifiedPages>> = Mutex::new(None);

pub(super) struct VerifiedPages {
    connection: String,
    stamp: String,
    context: String,
    size: usize,
    position: Option<pages::WalPosition>,
    pub hashes: Arc<Vec<Hash>>,
}

pub(super) fn frame_count(db: &Connection) -> Option<u32> {
    let (busy, frames): (i32, u32) = db
        .query_row("PRAGMA main.wal_checkpoint(NOOP)", [], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .ok()?;
    (busy == 0 && frames > 0).then_some(frames)
}

impl VerifiedPages {
    pub fn new(
        tx: &Transaction<'_>,
        stamp: &str,
        context: &str,
        size: usize,
        count: u32,
    ) -> Option<Self> {
        if count > MAX_PAGES {
            return None;
        }
        // 只有本连接自身的 total_changes 可以前进，外部写入和结构改变都要求重读。
        let (connection, _) = stamp.rsplit_once(':')?;
        Some(Self {
            connection: connection.into(),
            stamp: stamp.into(),
            context: context.into(),
            size,
            position: pages::WalPosition::get(tx).ok()?,
            hashes: Arc::default(),
        })
    }

    pub fn publish(self, verified: Option<(&str, &str)>) {
        if let Some((id, stamp)) = verified {
            pages::bind_verified_base(id, stamp, self.hashes.clone());
        }
        if let Ok(mut prior) = PREVIOUS.lock() {
            *prior = Some(self);
        }
    }

    pub fn extend(&mut self, tx: &Transaction<'_>, count: u32, frames: u32) -> Option<u64> {
        let wal_bytes = 32 + u64::from(frames) * (24 + self.size as u64);
        if wal_bytes > MAX_WAL || wal_bytes >= u64::from(count) * self.size as u64 {
            return None;
        }
        let mut previous = PREVIOUS.lock().ok()?.take()?;
        if previous.connection != self.connection
            || previous.context != self.context
            || previous.size != self.size
            || previous.hashes.len() > count as usize
        {
            return None;
        }
        let probe = pages::open_reader(tx).ok()?;
        probe
            .query_row("SELECT 1 FROM sqlite_schema LIMIT 1", [], |_| Ok(()))
            .ok()?;
        let pinned = probe.unchecked_transaction().ok()?;
        previous.position.as_mut()?.reopen(&pinned).ok()?;
        verify_file(&pinned).ok()?;

        // SQLite 确认旧位置可读后，同一 WAL 覆盖这段变化。只信 pager 返回的实际页面。
        let changed = wal_pages(tx, frames, self.size, count)?;
        for page in (previous.hashes.len() as u32 + 1)..=count {
            if !changed.contains_key(&page) {
                return None;
            }
        }
        let hashes = Arc::make_mut(&mut previous.hashes);
        hashes.reserve_exact(count as usize - hashes.len());
        hashes.resize(count as usize, [0; 32]);
        let mut valid = true;
        pages::visit_numbers(tx, self.size, changed.keys().copied(), |number, bytes| {
            let current = digest::digest(&SHA256, bytes);
            if current.as_ref() != changed[&number] {
                valid = false;
            }
            hashes[number as usize - 1].copy_from_slice(current.as_ref());
        })
        .ok()?;
        if !valid {
            return None;
        }
        self.hashes = previous.hashes;
        Some(wal_bytes + changed.len() as u64 * self.size as u64)
    }
}

// 普通提交只生成持久候选。升级必须已有完整页摘要，尚未核实的提交页逐页复核，限原连接交接一次。
struct CommitIndex {
    stamp: String,
    context: String,
    size: usize,
    hashes: Vec<Hash>,
    upgrade_pages: Option<Vec<u32>>,
}
static INSTALL: Mutex<Option<CommitIndex>> = Mutex::new(None);
pub(super) fn remember_install(
    stamp: &str,
    context: &str,
    size: usize,
    hashes: Vec<Hash>,
    upgrade_pages: Option<Vec<u32>>,
) {
    if let Ok(mut slot) = INSTALL.lock() {
        *slot = Some(CommitIndex {
            stamp: stamp.into(),
            context: context.into(),
            size,
            hashes,
            upgrade_pages,
        });
    }
}

// 只接续这条连接真实提交的批次，不把事务内收集的候选摘要当作已核验的读取凭据。
pub(super) fn advance_capture(before: &str, after: &str, pages: super::wal::Pages, count: u32) {
    if count > MAX_PAGES {
        return;
    }
    let Ok(mut slot) = INSTALL.lock() else { return };
    let mut current = match slot.take().filter(|p| p.stamp == before) {
        Some(current) => current,
        None => {
            let Ok(previous) = PREVIOUS.lock() else {
                return;
            };
            let Some(prior) = previous.as_ref().filter(|p| p.stamp == before) else {
                return;
            };
            CommitIndex {
                stamp: before.into(),
                context: prior.context.clone(),
                size: prior.size,
                hashes: prior.hashes.as_ref().clone(),
                upgrade_pages: None,
            }
        }
    };
    let old = current.hashes.len() as u32;
    if old > count
        || count - old > super::wal::MAX_FRAMES as u32
        || (old + 1..=count).any(|page| !pages.contains_key(&page))
    {
        return;
    }
    current.hashes.resize(count as usize, [0; 32]);
    for (page, hash) in pages {
        current.hashes[page as usize - 1] = hash;
    }
    current.upgrade_pages = None;
    current.stamp = after.into();
    *slot = Some(current);
}

impl VerifiedPages {
    pub(super) fn take_upgrade(&mut self, tx: &Transaction<'_>, count: u32) -> Option<u64> {
        let (numbers, hashes) = {
            let mut slot = INSTALL.lock().ok()?;
            let prior = slot.as_mut()?;
            if self.stamp != prior.stamp
                || self.size != prior.size
                || self.context != prior.context
                || prior.hashes.len() != count as usize
            {
                return None;
            }
            let pages = prior.upgrade_pages.take()?;
            (pages, slot.take()?.hashes)
        };
        let mut valid = true;
        pages::visit_numbers(tx, self.size, numbers.iter().copied(), |number, page| {
            if digest::digest(&SHA256, page).as_ref() != hashes[number as usize - 1] {
                valid = false;
            }
        })
        .ok()?;
        if !valid {
            return None;
        }
        self.hashes = Arc::new(hashes);
        Some((numbers.len() * self.size) as u64)
    }
}

pub(super) fn take_verified(expected: &str, context: &str) -> Option<(usize, Vec<Hash>)> {
    let mut slot = PREVIOUS.lock().ok()?;
    let prior = slot.as_ref()?;
    if prior.stamp != expected || prior.context != context {
        return None;
    }
    let current = slot.take()?;
    Some((current.size, Arc::unwrap_or_clone(current.hashes)))
}

pub(super) fn before_install(
    db: &Connection,
    expected: &str,
    context: &str,
) -> Option<(usize, Vec<Hash>, bool)> {
    if let Some(prior) = INSTALL
        .lock()
        .ok()?
        .as_ref()
        .filter(|p| p.stamp == expected && p.context == context)
    {
        return Some((prior.size, prior.hashes.clone(), false));
    }
    if let Some(prior) = PREVIOUS
        .lock()
        .ok()?
        .as_ref()
        .filter(|p| p.stamp == expected && p.context == context)
    {
        return Some((prior.size, prior.hashes.as_ref().clone(), false));
    }
    let reader = pages::open_reader(db).ok()?;
    let frames = frame_count(&reader);
    let tx = reader.unchecked_transaction().ok()?;
    let count: u32 = tx
        .pragma_query_value(None, "page_count", |r| r.get(0))
        .ok()?;
    if count == 0 || count > MAX_PAGES {
        return None;
    }
    let size = tx
        .pragma_query_value(None, "page_size", |r| r.get(0))
        .ok()?;
    let mut cache = VerifiedPages::new(&tx, expected, context, size, count)?;
    if frames
        .and_then(|frames| cache.extend(&tx, count, frames))
        .is_some()
    {
        return Some((size, cache.hashes.as_ref().clone(), false));
    }
    if !super::inline_scan_allowed(size, count) {
        return None;
    }
    let mut hashes = Vec::with_capacity(count as usize);
    pages::visit_pages(&tx, size, 1, count, |_, page| {
        let mut hash = [0; 32];
        hash.copy_from_slice(digest::digest(&SHA256, page).as_ref());
        hashes.push(hash);
    })
    .ok()?;
    verify_file(&tx).ok()?;
    Some((size, hashes, true))
}

// 首笔受管写入前旧读者仍在原版本，提交后旧事务仍固定着 WAL，才能接续空日志的冷开映像。
pub(super) fn before_first_write(stamp: &str) -> Option<String> {
    let cache = PREVIOUS.try_lock().ok()?;
    let prior = cache.as_ref()?;
    (prior.position.is_none() && prior.stamp == stamp && pages::unchanged_base(stamp))
        .then(|| stamp.to_owned())
}

pub(super) fn after_first_write(current: &Connection, stamp: &str) {
    if let Ok(mut cache) = PREVIOUS.try_lock() {
        if let Some(prior) = cache.as_mut() {
            if prior.position.is_none() && prior.stamp == stamp {
                prior.position = pages::WalPosition::get(current).ok().flatten();
            }
        }
    }
}

// 空日志重开后，第一笔也可能是同伴水位或收件安装，并不经过业务捕获。
pub(crate) struct FirstCommit {
    old: Connection,
    stamp: String,
}

impl FirstCommit {
    pub(crate) fn pin(db: &Connection, expected: &str) -> Option<Self> {
        let stamp = before_first_write(expected)?;
        verify_file(db).ok()?;
        let old = pages::open_reader(db).ok()?;
        old.execute_batch("PRAGMA busy_timeout=0;BEGIN;SELECT 1 FROM sqlite_schema LIMIT 1")
            .ok()?;
        let mode: String = old
            .pragma_query_value(None, "journal_mode", |row| row.get(0))
            .ok()?;
        if mode != "wal" || !pages::unchanged_base(expected) {
            return None;
        }
        Some(Self { old, stamp })
    }

    pub(crate) fn committed(self, db: &Connection, expected: &str) -> Option<()> {
        let reader = pages::open_reader(db).ok()?;
        reader
            .execute_batch("PRAGMA busy_timeout=0;BEGIN;SELECT 1 FROM sqlite_schema LIMIT 1")
            .ok()?;
        verify_file(&self.old).ok()?;
        verify_file(&reader).ok()?;
        verify_file(db).ok()?;
        if super::replica_commit::token(db).ok()? != expected {
            return None;
        }
        after_first_write(&reader, &self.stamp);
        Some(())
    }
}

fn word(bytes: &[u8]) -> u32 {
    u32::from_be_bytes(bytes[..4].try_into().unwrap())
}

// SQLite WAL 对头部前 24 字节、各帧前 8 字节与页内容连续计算两字校验和。
fn checksum(sum: &mut [u32; 2], bytes: &[u8], big: bool) {
    for pair in bytes.chunks_exact(8) {
        let read = |p: &[u8]| if big { word(p) } else { word(p).swap_bytes() };
        sum[0] = sum[0].wrapping_add(read(pair)).wrapping_add(sum[1]);
        sum[1] = sum[1].wrapping_add(read(&pair[4..])).wrapping_add(sum[0]);
    }
}

fn wal_pages(db: &Connection, frames: u32, size: usize, count: u32) -> Option<BTreeMap<u32, Hash>> {
    let mut file = File::open(format!("{}-wal", db.path()?)).ok()?;
    let mut header = [0; 32];
    file.read_exact(&mut header).ok()?;
    let big = match word(&header) {
        0x377f0682 => false,
        0x377f0683 => true,
        _ => return None,
    };
    if word(&header[4..]) != 3007000 || word(&header[8..]) != size as u32 {
        return None;
    }
    let mut sum = [0; 2];
    checksum(&mut sum, &header[..24], big);
    if sum != [word(&header[24..]), word(&header[28..])] {
        return None;
    }
    let mut changes = BTreeMap::new();
    let mut frame = vec![0; 24 + size];
    for i in 1..=frames {
        file.read_exact(&mut frame).ok()?;
        let number = word(&frame);
        let committed = word(&frame[4..]);
        if number == 0
            || number > count
            || (i == frames && committed != count)
            || header[16..24] != frame[8..16]
        {
            return None;
        }
        checksum(&mut sum, &frame[..8], big);
        checksum(&mut sum, &frame[24..], big);
        if sum != [word(&frame[16..]), word(&frame[20..])] {
            return None;
        }
        changes.insert(
            number,
            digest::digest(&SHA256, &frame[24..])
                .as_ref()
                .try_into()
                .ok()?,
        );
    }
    Some(changes)
}
