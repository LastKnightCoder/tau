//! 只整理手动空间优化留下的独立副本。活动库仅用于确认身份和判断完全重复。
use super::*;
use replica_snapshot::pages;
use std::collections::BTreeMap;
use std::time::Duration;

const DEFER: &str = "SPACE_RECOVERY_DEFER";
const READ: OpenFlags = OpenFlags::SQLITE_OPEN_READ_ONLY.union(OpenFlags::SQLITE_OPEN_NOFOLLOW);

fn defer_unless(ok: bool) -> Result<()> {
    if ok {
        Ok(())
    } else {
        Err(DEFER.into())
    }
}

#[derive(PartialEq, Eq, Clone)]
pub(super) struct Stamp {
    #[cfg(unix)]
    id: (u64, u64, i64, i64),
    len: u64,
    time: std::time::SystemTime,
}

pub(super) fn stamp(path: &Path) -> Result<Stamp> {
    from_metadata(fs::symlink_metadata(path).map_err(|_| FAILED)?)
}

pub(super) fn file_stamp(file: &fs::File) -> Result<Stamp> {
    from_metadata(file.metadata().map_err(|_| FAILED)?)
}

fn from_metadata(meta: fs::Metadata) -> Result<Stamp> {
    check(meta.is_file())?;
    #[cfg(unix)]
    let id = {
        use std::os::unix::fs::MetadataExt;
        check(meta.nlink() == 1)?;
        (meta.dev(), meta.ino(), meta.ctime(), meta.ctime_nsec())
    };
    Ok(Stamp {
        #[cfg(unix)]
        id,
        len: meta.len(),
        time: meta.modified().map_err(|_| FAILED)?,
    })
}

impl Stamp {
    pub(super) fn same_file(&self, other: &Self) -> bool {
        #[cfg(unix)]
        {
            self.id.0 == other.id.0 && self.id.1 == other.id.1
        }
        #[cfg(not(unix))]
        {
            self == other
        }
    }
}

pub(super) fn open_copy(path: &Path) -> Result<fs::File> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(
            (rustix::fs::OFlags::NOFOLLOW | rustix::fs::OFlags::NONBLOCK).bits() as i32,
        );
    }
    let file = options.open(path).map_err(|_| FAILED)?;
    check(file.metadata().is_ok_and(|m| m.is_file()))?;
    Ok(file)
}
pub(super) fn validate_length(db: &Connection, path: &Path) -> Result<()> {
    let len = stamp(path)?.len;
    check(len > 0 && number(db, "page_count")?.checked_mul(number(db, "page_size")?) == Some(len))
}

pub(super) fn remove_duplicate(dir: &Path, verify: impl FnOnce() -> Result<()>) -> Result<()> {
    let file = dir.join("snapshot.db");
    let before = stamp(&file)?;
    let marker = dir.join("owner");
    let owner = stamp(&marker)?;
    let mut sides = Vec::new();
    for suffix in ["-wal", "-journal", "-shm"] {
        let path = dir.join(format!("snapshot.db{suffix}"));
        if path.try_exists().map_err(|_| FAILED)? {
            sides.push((stamp(&path)?, path));
        }
    }
    verify()?;
    sealed_size(dir)?;
    check(stamp(&marker)? == owner && stamp(&file)? == before)?;
    // 先移除已证实冗余的主件。发现迟到日志时保留现场，不删除尚未核对的日志。
    fs::remove_file(&file).map_err(|_| FAILED)?;
    check(!has_log(&file))?;
    for (expected, path) in sides {
        check(stamp(&path)? == expected)?;
        fs::remove_file(path).map_err(|_| FAILED)?;
    }
    check(stamp(&marker)? == owner && fs::read_dir(dir).map_err(|_| FAILED)?.count() == 1)?;
    fs::remove_file(marker).map_err(|_| FAILED)?;
    fs::remove_dir(dir).map_err(|_| FAILED.into())
}

fn snapshot_key(dir: &Path, len: u64) -> Result<(u64, [u8; 100])> {
    use std::io::Read;
    let mut header = [0; 100];
    open_copy(&dir.join("snapshot.db"))?
        .read_exact(&mut header)
        .map_err(|_| FAILED)?;
    Ok((len, header))
}
fn source_header(db: &Connection) -> Result<[u8; 100]> {
    let reader = pages::open_reader(db)?;
    sql(reader.busy_timeout(Duration::ZERO))?;
    let size = number(&reader, "page_size")? as usize;
    check((512..=65536).contains(&size))?;
    let mut header = [0; 100];
    pages::visit_pages(&reader, size, 1, 1, |_, bytes| {
        header.copy_from_slice(&bytes[..100])
    })?;
    Ok(header)
}

fn generation(db: &Connection) -> Result<String> {
    sql(db.query_row(
        "SELECT value FROM schema_meta WHERE key='local_generation'",
        [],
        |row| row.get(0),
    ))
}

pub(super) fn same_library(copy: &Connection, source: &Connection) -> Result<()> {
    let token = generation(copy)?;
    check(!token.is_empty() && token == generation(source)?)?;
    let origin = |db: &Connection| {
        sql(db
            .query_row(
                "SELECT source_id,baseline_id FROM library_identity WHERE id=1",
                [],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .optional())
    };
    check(origin(copy)? == origin(source)?)
}

fn has_log(path: &Path) -> bool {
    ["-wal", "-journal"].iter().any(|ext| {
        match fs::symlink_metadata(format!("{}{ext}", path.display())) {
            Ok(m) => !m.is_file() || m.len() != 0,
            Err(err) => err.kind() != std::io::ErrorKind::NotFound,
        }
    })
}

// 使用 SQLite 的只读分页连接，避免按文件读取活动库破坏进程内的锁。
fn source_hash(source: &Connection, expected: u64, control: &AtomicU8) -> Result<Vec<u8>> {
    let reader = pages::open_reader(source)?;
    sql(reader.busy_timeout(Duration::ZERO))?;
    let size = number(&reader, "page_size")?;
    let count = number(&reader, "page_count")?;
    defer_unless(size > 0 && size.checked_mul(count) == Some(expected) && count < u32::MAX as u64)?;
    let mut digest = ring::digest::Context::new(&ring::digest::SHA256);
    let mut first = 1;
    let version = number(&reader, "data_version")?;
    while first <= count as u32 {
        defer_unless(control.load(Ordering::Acquire) == 0)?;
        let tx = sql(reader.unchecked_transaction())?;
        defer_unless(number(&tx, "data_version")? == version)?;
        let length = ((256 * 1024 / size) as u32).min(count as u32 + 1 - first);
        pages::visit_pages(&tx, size as usize, first, length, |_, bytes| {
            digest.update(bytes)
        })?;
        sql(tx.commit())?;
        first += length;
    }
    Ok(digest.finish().as_ref().to_vec())
}

struct Backup {
    dir: PathBuf,
    stamp: Stamp,
    key: (u64, [u8; 100]),
    pending: bool,
}

impl Backup {
    fn file(&self) -> PathBuf {
        self.dir.join("snapshot.db")
    }
    fn verify(&self) -> Result<()> {
        sealed_size(&self.dir)?;
        defer_unless(stamp(&self.file())? == self.stamp)
    }
    fn inspect(
        &self,
        source: &Connection,
        control: &Arc<AtomicU8>,
        duplicate: bool,
    ) -> Result<u64> {
        self.verify()?;
        let mut db = sql(Connection::open_with_flags(self.file(), READ))?;
        sql(db.busy_timeout(Duration::ZERO))?;
        sql(db.execute_batch(
            "PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA cache_size=-2048",
        ))?;
        let flag = control.clone();
        sql(db.progress_handler(2000, Some(move || flag.load(Ordering::Acquire) != 0)))?;
        same_library(&db, source)?;
        validate_length(&db, &self.file())?;
        check(local::safe(&db)?)?;
        let free = number(&db, "freelist_count")?;
        if duplicate || self.pending && free == 0 {
            integrity(&db)?;
            evidence(&db, control)?;
        }
        if !duplicate && free > 0 {
            check(number(&db, "auto_vacuum")? == 2)?;
            #[cfg(unix)]
            {
                let stat = rustix::fs::statvfs(self.file()).map_err(|_| FAILED)?;
                let available = (stat.f_bavail as u64).saturating_mul(stat.f_frsize as u64);
                let bytes = self.stamp.len;
                defer_unless(
                    available
                        >= bytes
                            .saturating_add(bytes / 8)
                            .saturating_add(64 * 1024 * 1024),
                )?;
            }
        }
        Ok(free)
    }
}

#[cfg(test)]
pub(super) fn recover(file: &Path, token: &str, control: &Arc<AtomicU8>) -> Result<&'static str> {
    recover_if_current(file, token, control, || true)
}

pub(super) fn recover_if_current(
    file: &Path,
    token: &str,
    control: &Arc<AtomicU8>,
    current: impl Fn() -> bool,
) -> Result<&'static str> {
    let result = run(file, token, control, &current);
    match result {
        _ if control.load(Ordering::Acquire) != 0 => Ok("deferred"),
        Err(e) if e == DEFER || e == "SPACE_BUSY" => Ok("deferred"),
        Err(_) => Ok("attention"),
        ok => ok,
    }
}

fn run(
    file: &Path,
    token: &str,
    control: &Arc<AtomicU8>,
    current: &dyn Fn() -> bool,
) -> Result<&'static str> {
    let dirs = snapshot_dirs(file)?;
    if dirs.is_empty() {
        return Ok("none");
    }
    defer_unless(current() && control.load(Ordering::Acquire) == 0)?;
    let original = stamp(file)?;
    for ext in ["-shm", "-wal", "-journal"] {
        let side = PathBuf::from(format!("{}{ext}", file.display()));
        if side.try_exists().map_err(|_| FAILED)? {
            let state = stamp(&side)?;
            defer_unless(ext != "-journal" || state.len == 0)?;
        }
    }
    let source = sql(Connection::open_with_flags(file, READ))?;
    sql(source.busy_timeout(Duration::ZERO))?;
    let version = number(&source, "data_version")?;
    check(!token.is_empty() && generation(&source)? == token)?;
    let verify = || {
        defer_unless(
            control.load(Ordering::Acquire) == 0
                && current()
                && stamp(file)? == original
                && number(&source, "data_version")? == version,
        )
    };
    let pending = PathBuf::from(format!("{}.tau-space", file.display()));
    let mut attention = false;
    let mut deferred = false;
    let mut sizes = BTreeMap::new();
    let mut copies = Vec::new();
    for dir in dirs {
        match sealed_size(&dir)
            .and_then(|len| snapshot_key(&dir, len))
            .and_then(|key| Ok((key, stamp(&dir.join("snapshot.db"))?)))
        {
            Ok((key, stamp)) => {
                *sizes.entry(key).or_insert(0usize) += 1;
                copies.push(Backup {
                    key,
                    pending: dir == pending,
                    dir,
                    stamp,
                });
            }
            Err(_) => attention = true,
        }
    }
    // 先去重，后缩页。缩页本身会改变文件摘要。
    copies.sort_by_key(|copy| copy.pending);
    let mut hashes = BTreeMap::<Vec<u8>, usize>::new();
    let mut retained: Vec<(Backup, u64)> = Vec::new();
    let mut main_hash = None;
    let mut header = None;
    for copy in copies {
        verify()?;
        let result = (|| -> Result<()> {
            let len = copy.stamp.len;
            if len == original.len && !has_log(file) && header.is_none() {
                header = Some(source_header(&source)?);
            }
            let compare_main = len == original.len && header == Some(copy.key.1) && !has_log(file);
            let hash = if compare_main || sizes[&copy.key] > 1 {
                Some(snapshot_digest(&copy.dir, control)?)
            } else {
                None
            };
            if compare_main && main_hash.is_none() {
                main_hash = Some(source_hash(&source, len, control)?);
            }
            let identical = compare_main && main_hash == hash;
            let other = hash.as_ref().and_then(|id| hashes.get(id)).copied();
            let free = copy.inspect(&source, control, identical || other.is_some())?;
            copy.verify()?;
            if identical || other.is_some() {
                remove_duplicate(&copy.dir, || {
                    verify()?;
                    if identical {
                        defer_unless(!has_log(file))?;
                    }
                    if let Some(index) = other {
                        retained[index].0.verify()?;
                    }
                    copy.verify()
                })?;
            } else {
                if let Some(id) = hash {
                    hashes.insert(id, retained.len());
                }
                retained.push((copy, free));
            }
            Ok(())
        })();
        if let Err(err) = result {
            if err == DEFER || err == "SPACE_BUSY" {
                deferred = true;
            } else {
                attention = true;
            }
        }
    }
    for (copy, free) in retained {
        verify()?;
        let result = (|| -> Result<()> {
            copy.verify()?;
            if free > 0 {
                trim_recovery(
                    &copy.dir,
                    &source,
                    control,
                    || {
                        verify()?;
                        check(copy.stamp.same_file(&stamp(&copy.file())?))
                    },
                    Some(control.clone()),
                )?;
            }
            if copy.pending {
                verify()?;
                sealed_size(&copy.dir)?;
                check(copy.stamp.same_file(&stamp(&copy.file())?))?;
                let destination = PathBuf::from(format!(
                    "{}.recovery-{}",
                    copy.dir.display(),
                    uuid::Uuid::new_v4()
                ));
                fs::rename(&copy.dir, destination).map_err(|_| FAILED)?;
            }
            Ok(())
        })();
        if let Err(err) = result {
            if err == DEFER || err == "SPACE_BUSY" {
                deferred = true;
            } else {
                attention = true;
            }
        }
    }
    Ok(if attention && deferred {
        "attention-retry"
    } else if attention {
        "attention"
    } else if deferred {
        "deferred"
    } else {
        "recovered"
    })
}
