//! 已装配的托管原件按需校验分片。PDFium 只能读到与清单一致的字节。
use super::*;
use crate::{
    chunked_sync::{hash, protocol, Manifest},
    replica_resource_cache, replica_resource_files,
};
use std::{
    collections::VecDeque,
    fs::File,
    io::{Read, Seek, SeekFrom},
    os::raw::{c_ulong, c_void},
};

pub(super) struct Source {
    file: File,
    managed: Option<(std::path::PathBuf, Manifest)>,
    cache: VecDeque<(usize, Vec<u8>)>,
    failed: bool,
}

impl Source {
    pub(super) fn new(
        path: &Path,
        managed: Option<(std::path::PathBuf, Manifest)>,
    ) -> Result<Self, String> {
        let file = File::open(path).map_err(|e| e.to_string())?;
        Ok(Self {
            file,
            managed,
            cache: VecDeque::new(),
            failed: false,
        })
    }
    pub(super) fn access(source: &std::cell::RefCell<Self>) -> Result<FPDF_FILEACCESS, String> {
        let len = source
            .borrow()
            .file
            .metadata()
            .map_err(|e| e.to_string())?
            .len();
        if len == 0 || len > u32::MAX as u64 {
            return Err("PDF_INVALID_SIZE".into());
        }
        Ok(FPDF_FILEACCESS {
            m_FileLen: len as _,
            m_GetBlock: Some(get_block),
            m_Param: std::ptr::from_ref(source).cast_mut().cast(),
        })
    }
    pub(super) fn fingerprint(&self) -> Result<String, String> {
        let mut file = self.file.try_clone().map_err(|e| e.to_string())?;
        file.rewind().map_err(|e| e.to_string())?;
        hash_stream(&mut file)
    }
    pub(super) fn check(&self) -> Result<(), String> {
        if self.failed {
            Err("RESOURCE_CORRUPT".into())
        } else {
            Ok(())
        }
    }
    fn read(&mut self, mut offset: u64, mut out: &mut [u8]) -> Option<()> {
        let Some((root, manifest)) = &self.managed else {
            self.file.seek(SeekFrom::Start(offset)).ok()?;
            return self.file.read_exact(out).ok();
        };
        let block = protocol().chunk_bytes as u64;
        while !out.is_empty() {
            let index = (offset / block) as usize;
            let start = (offset % block) as usize;
            let entry = if let Some(pos) = self.cache.iter().position(|(i, _)| *i == index) {
                self.cache.remove(pos)?
            } else {
                let chunk = manifest.chunks.get(index)?;
                let mut bytes = vec![0; chunk.size as usize];
                self.file.seek(SeekFrom::Start(index as u64 * block)).ok()?;
                if self.file.read_exact(&mut bytes).is_err() || hash(&bytes) != chunk.sha256 {
                    // 原件落盘后可能损坏。沿用资源层校验过的分片，绝不返回坏字节。
                    bytes = replica_resource_files::read_chunk(root, chunk, &|| Ok(())).ok()??;
                }
                if self.cache.len() == 3 {
                    self.cache.pop_back();
                }
                (index, bytes)
            };
            let n = out.len().min(entry.1.len().checked_sub(start)?);
            if n == 0 {
                return None;
            }
            out[..n].copy_from_slice(&entry.1[start..start + n]);
            self.cache.push_front(entry);
            out = &mut out[n..];
            offset += n as u64;
        }
        Some(())
    }
}

unsafe extern "C" fn get_block(
    param: *mut c_void,
    offset: c_ulong,
    buf: *mut u8,
    len: c_ulong,
) -> i32 {
    // SAFETY: 指针来自会话固定持有的 Box。PDFium 同步调用并提供 len 字节的可写缓冲区。
    let Ok(mut source) = (&*param.cast::<std::cell::RefCell<Source>>()).try_borrow_mut() else {
        return 0;
    };
    let out = std::slice::from_raw_parts_mut(buf, len as usize);
    if source.failed || source.read(offset as u64, out).is_none() {
        source.failed = true;
        0
    } else {
        1
    }
}

pub(super) fn managed(
    app: &AppHandle,
    context: &DatabaseCommandContext,
    reference: &str,
) -> Result<Source, String> {
    let scope = resource_scope(context);
    let (source, manifest) = {
        let db = open_scoped_database(app, Some(context))?;
        (
            library_resources::scope(&db, &scope)?,
            library_resources::read_manifest(&db, reference)?.ok_or("RESOURCE_PENDING")?,
        )
    };
    let base = crate::setting::resolve_app_dir(app)?;
    let root = library_resources::directory(&base, &source);
    let pins = replica_resource_cache::pins(&root)?;
    let mut pinned = pins.lock().map_err(|_| "RESOURCE_CACHE_INVALID")?;
    let path = replica_resource_files::file_path(&root, &manifest);
    if !replica_resource_files::complete_file(&root, &manifest)? {
        drop(pinned);
        let restored = library_resources::resolve_local_file(app, &scope, reference)?
            .ok_or("RESOURCE_PENDING")?;
        return Source::new(&restored, Some((root, manifest)));
    }
    let db = open_scoped_database(app, Some(context))?;
    if library_resources::scope(&db, &scope)? != source {
        return Err("DATABASE_REPLACED".into());
    }
    pinned.insert(manifest.root_hash.clone());
    replica_resource_cache::touch(&db, &root, &manifest.root_hash);
    Source::new(&path, Some((root, manifest)))
}
