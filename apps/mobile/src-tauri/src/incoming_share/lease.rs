use std::fs::{File, OpenOptions};
use std::io;
use std::path::Path;

/// 与扩展的 flock 共用批次内锁；进程退出会自动释放，不留下永久 claimed 标记。
#[derive(Debug)]
pub(super) struct DirectoryLease {
    _file: File,
}

impl DirectoryLease {
    fn open(dir: &Path) -> io::Result<File> {
        OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(dir.join(".lease"))
    }

    pub(super) fn acquire(dir: &Path) -> io::Result<Self> {
        let file = Self::open(dir)?;
        // Android 的标准库文件锁返回 Unsupported，直接使用系统 flock。
        #[cfg(target_os = "android")]
        rustix::fs::flock(&file, rustix::fs::FlockOperation::LockShared)?;
        #[cfg(not(target_os = "android"))]
        file.lock_shared()?;
        Ok(Self { _file: file })
    }

    #[cfg(any(target_os = "ios", test))]
    pub(super) fn try_acquire(dir: &Path) -> io::Result<Option<Self>> {
        let file = Self::open(dir)?;
        #[cfg(target_os = "android")]
        match rustix::fs::flock(&file, rustix::fs::FlockOperation::NonBlockingLockExclusive) {
            Ok(()) => Ok(Some(Self { _file: file })),
            Err(rustix::io::Errno::WOULDBLOCK) => Ok(None),
            Err(error) => Err(error.into()),
        }
        #[cfg(not(target_os = "android"))]
        match file.try_lock() {
            Ok(()) => Ok(Some(Self { _file: file })),
            Err(std::fs::TryLockError::WouldBlock) => Ok(None),
            Err(std::fs::TryLockError::Error(error)) => Err(error),
        }
    }
}
