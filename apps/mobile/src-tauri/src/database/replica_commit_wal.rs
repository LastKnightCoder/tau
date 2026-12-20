//! 只在本连接同步 COMMIT 期间观察 WAL 的页写入，提交帧的页数据交给 VFS 前先持久化证明。
use ring::digest::{digest, SHA256};
use rusqlite::{ffi, Connection};
use std::{
    cell::Cell,
    collections::BTreeMap,
    ffi::c_void,
    panic::{catch_unwind, AssertUnwindSafe},
    ptr,
    rc::Rc,
};

pub(super) const MAX_FRAMES: usize = 1024;
const MAX_BYTES: usize = 4 * 1024 * 1024;

pub(crate) fn fits(size: usize, frames: usize) -> bool {
    frames <= MAX_FRAMES && frames.saturating_mul(size) <= MAX_BYTES
}
pub(super) type Pages = BTreeMap<u32, [u8; 32]>;
type Publish = Box<dyn FnOnce(Pages, u32) -> Result<(), String>>;

// 只对受管主库提高提前写出阈值。常规缓存大小不变，显式禁止溢出的连接保持原设置。
pub(crate) fn begin(db: &Connection) -> Option<i32> {
    let size: usize = db
        .pragma_query_value(None, "page_size", |r| r.get(0))
        .ok()?;
    if !size.is_power_of_two() || !(512..=65536).contains(&size) {
        return None;
    }
    let threshold = MAX_FRAMES.min(MAX_BYTES / size);
    let current: usize = db
        .pragma_query_value(None, "cache_spill", |r| r.get(0))
        .ok()?;
    if current > 0 && current < threshold {
        db.pragma_update(Some("main"), "cache_spill", threshold)
            .ok()?;
    }
    spills(db)
}

// SQLite 在 COMMIT 之前就可能把部分脏页写入日志。这种事务不能只凭提交阶段观察到的帧签发证明。
pub(crate) fn spills(db: &Connection) -> Option<i32> {
    let (mut value, mut high) = (0, 0);
    let rc = unsafe {
        ffi::sqlite3_db_status(
            db.handle(),
            ffi::SQLITE_DBSTATUS_CACHE_SPILL,
            &mut value,
            &mut high,
            0,
        )
    };
    (rc == ffi::SQLITE_OK).then_some(value)
}

pub(crate) struct Evidence {
    size: usize,
    publish: Option<Publish>,
    overflow: Option<Rc<Cell<bool>>>,
    frame: Option<(i64, u32, u32)>,
    changes: Pages,
    buffer: Vec<u8>,
    next: Option<i64>,
}

impl Evidence {
    pub(super) fn new(
        size: usize,
        publish: impl FnOnce(Pages, u32) -> Result<(), String> + 'static,
    ) -> Self {
        Self {
            size,
            publish: Some(Box::new(publish)),
            overflow: None,
            frame: None,
            changes: Pages::new(),
            buffer: Vec::new(),
            next: None,
        }
    }

    pub(super) fn required(mut self, overflow: Rc<Cell<bool>>) -> Self {
        self.overflow = Some(overflow);
        self
    }

    fn invalidate(&mut self) -> Result<(), String> {
        self.publish = None;
        if self.overflow.is_some() {
            Err(super::INVALID.into())
        } else {
            Ok(())
        }
    }

    // SQLite 可能在扇区边界拆分页写入。改写旧帧、未知布局和超预算写入不能拼成证明。
    fn observe(&mut self, at: i64, bytes: &[u8]) -> Result<(), String> {
        if self.publish.is_none() {
            return Ok(());
        }
        if at == 0 && bytes.len() == 32 && self.frame.is_none() && self.next.is_none() {
            return Ok(());
        }
        if let Some((offset, number, count)) = self.frame {
            if at != offset + self.buffer.len() as i64
                || self.buffer.len() + bytes.len() > self.size
            {
                return self.invalidate();
            }
            self.buffer.extend_from_slice(bytes);
            if self.buffer.len() != self.size {
                return Ok(());
            }
            let hash = digest(&SHA256, &self.buffer);
            self.changes.insert(
                number,
                hash.as_ref().try_into().map_err(|_| super::INVALID)?,
            );
            self.buffer.clear();
            self.next = Some(offset + self.size as i64);
            self.frame = None;
            if count != 0 {
                if self.changes.keys().any(|page| *page > count) {
                    return self.invalidate();
                }
                if let Some(save) = self.publish.take() {
                    save(std::mem::take(&mut self.changes), count)?;
                }
            }
        } else if bytes.len() == 24
            && at >= 32
            && (at - 32) % (self.size as i64 + 24) == 0
            && self.next.is_none_or(|offset| offset == at)
        {
            if !fits(self.size, self.changes.len() + 1) {
                if let Some(overflow) = &self.overflow {
                    overflow.set(true);
                }
                return self.invalidate();
            }
            let number = u32::from_be_bytes(bytes[..4].try_into().map_err(|_| super::INVALID)?);
            let count = u32::from_be_bytes(bytes[4..8].try_into().map_err(|_| super::INVALID)?);
            if number == 0 || self.changes.contains_key(&number) {
                return self.invalidate();
            }
            self.frame = Some((at + 24, number, count));
        } else {
            return self.invalidate();
        }
        Ok(())
    }
}

struct Watch {
    file: *mut ffi::sqlite3_file,
    original: *const ffi::sqlite3_io_methods,
    methods: ffi::sqlite3_io_methods,
    evidence: Evidence,
    header: Option<(i64, [u8; 24])>,
}

thread_local! {
    static ACTIVE: Cell<*mut Watch> = const { Cell::new(ptr::null_mut()) };
}

impl Drop for Watch {
    fn drop(&mut self) {
        if !ptr::eq(ACTIVE.get(), self) {
            return;
        }
        ACTIVE.set(ptr::null_mut());
        if !self.file.is_null() {
            unsafe {
                (*self.file).pMethods = self.original;
            }
        }
    }
}

// rusqlite 的写连接不共享。回调只在安装它的线程内同步触发，不在回调中重入写连接。
unsafe extern "C" fn write(
    file: *mut ffi::sqlite3_file,
    data: *const c_void,
    len: i32,
    at: i64,
) -> i32 {
    let watch = ACTIVE.get();
    if watch.is_null() || (*watch).file != file || len <= 0 || data.is_null() {
        return ffi::SQLITE_IOERR_WRITE;
    }
    let Some(forward) = (*(*watch).original).xWrite else {
        return ffi::SQLITE_IOERR_WRITE;
    };
    let bytes = std::slice::from_raw_parts(data.cast::<u8>(), len as usize);
    if !matches!(
        catch_unwind(AssertUnwindSafe(|| (*watch).evidence.observe(at, bytes))),
        Ok(Ok(()))
    ) {
        return ffi::SQLITE_IOERR_WRITE;
    }
    // 日志复用时旧页字节可能恰好与本帧相同。先暂存提交帧头，证明写好后按原顺序下发两次写入。
    if let Some((offset, header)) = (*watch).header.take() {
        if at != offset + 24 || len as usize != (*watch).evidence.size {
            return ffi::SQLITE_IOERR_WRITE;
        }
        let rc = forward(file, header.as_ptr().cast(), 24, offset);
        if rc != ffi::SQLITE_OK {
            return rc;
        }
    } else if matches!((*watch).evidence.frame,Some((_,_,count)) if count!=0)
        && len == 24
        && (*watch).evidence.publish.is_some()
    {
        let mut header = [0; 24];
        header.copy_from_slice(bytes);
        (*watch).header = Some((at, header));
        return ffi::SQLITE_OK;
    }
    forward(file, data, len, at)
}

unsafe extern "C" fn sync(file: *mut ffi::sqlite3_file, flags: i32) -> i32 {
    let watch = ACTIVE.get();
    // 当前 SQLite 只在完整提交帧之后同步。拒绝对尚未转发的帧报告同步成功。
    if watch.is_null() || (*watch).file != file || (*watch).header.is_some() {
        return ffi::SQLITE_IOERR_FSYNC;
    }
    match (*(*watch).original).xSync {
        Some(sync) => sync(file, flags),
        None => ffi::SQLITE_IOERR_FSYNC,
    }
}

unsafe extern "C" fn close(file: *mut ffi::sqlite3_file) -> i32 {
    let watch = ACTIVE.get();
    if watch.is_null() || (*watch).file != file {
        return ffi::SQLITE_IOERR_CLOSE;
    }
    (*file).pMethods = (*watch).original;
    (*watch).file = ptr::null_mut();
    match (*(*file).pMethods).xClose {
        Some(close) => close(file),
        None => ffi::SQLITE_IOERR_CLOSE,
    }
}

impl Evidence {
    pub(crate) fn install(self, db: &Connection) -> Option<impl Drop> {
        if !ACTIVE.get().is_null() || db.is_autocommit() {
            return None;
        }
        // JOURNAL_POINTER 在 WAL 模式下是本连接的日志文件。只替换该文件的私有方法指针，
        // 不改共享 VFS、不改数据和写入顺序。xClose 或守卫析构时恢复，指针不跨 COMMIT。
        unsafe {
            let mut file = ptr::null_mut::<ffi::sqlite3_file>();
            if ffi::sqlite3_file_control(
                db.handle(),
                c"main".as_ptr(),
                ffi::SQLITE_FCNTL_JOURNAL_POINTER,
                ptr::addr_of_mut!(file).cast(),
            ) != ffi::SQLITE_OK
                || file.is_null()
            {
                return None;
            }
            let original = (*file).pMethods;
            if original.is_null()
                || (*original).iVersion != 3
                || (*original).xSync.is_none()
                || (*original).xWrite.is_none()
                || (*original).xClose.is_none()
            {
                return None;
            }
            let mut guard = Box::new(Watch {
                header: None,
                file,
                original,
                methods: *original,
                evidence: self,
            });
            guard.methods.xSync = Some(sync);
            guard.methods.xWrite = Some(write);
            guard.methods.xClose = Some(close);
            (*file).pMethods = ptr::addr_of!(guard.methods);
            ACTIVE.set(ptr::addr_of_mut!(*guard));
            Some(guard)
        }
    }
}
