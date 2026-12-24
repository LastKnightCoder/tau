use crate::chunked_sync::{hash, protocol, Chunk, Manifest};
use crate::plugin_files::TemporaryFile;
use serde_json::{json, Value};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

pub(crate) fn unavailable_material(source: &str, reference: &str) -> Value {
    let reason = if reference.starts_with("tau-collab-local:")
        || reference.starts_with("tau-collab-asset:")
    {
        "legacy-source-unresolved"
    } else {
        "legacy-original-missing"
    };
    let mut value = json!({"format":"tau-resource-unavailable","version":1,"sourceId":source,"referenceHash":hash(reference.as_bytes()),"reason":reason});
    let digest = hash(value.to_string().as_bytes());
    value["rootHash"] = json!(digest);
    value
}

pub(crate) fn unavailable(raw: &str, expected: &str) -> Result<bool, String> {
    let mut value: Value =
        serde_json::from_str(raw).map_err(|_| "RESOURCE_INVALID: 资源清单不是JSON")?;
    if value["format"] != "tau-resource-unavailable" {
        return Ok(false);
    }
    let valid_hash = |v: &str| {
        v.len() == 64
            && v.bytes()
                .all(|v| v.is_ascii_digit() || (b'a'..=b'f').contains(&v))
    };
    if value.as_object().is_none_or(|v| v.len() != 6)
        || value["version"] != 1
        || !matches!(
            value["reason"].as_str(),
            Some("legacy-original-missing" | "legacy-source-unresolved")
        )
        || !value["sourceId"]
            .as_str()
            .is_some_and(|v| !v.is_empty() && v.encode_utf16().count() <= 4096 && !v.contains('\0'))
        || !value["referenceHash"].as_str().is_some_and(valid_hash)
        || value["rootHash"] != expected
        || !valid_hash(expected)
    {
        return Err("RESOURCE_INVALID: 历史缺件描述身份无效".into());
    }
    value
        .as_object_mut()
        .ok_or("RESOURCE_INVALID: 历史缺件描述无效")?
        .remove("rootHash");
    if hash(value.to_string().as_bytes()) != expected {
        return Err("RESOURCE_INVALID: 历史缺件描述摘要无效".into());
    }
    Ok(true)
}

pub(crate) fn id(reference: &str) -> Result<&str, String> {
    let value = reference
        .strip_prefix("tau-resource:")
        .ok_or("RESOURCE_INVALID: 资源引用无效")?;
    if value.len() != 64
        || !value
            .bytes()
            .all(|v| v.is_ascii_digit() || (b'a'..=b'f').contains(&v))
    {
        return Err("RESOURCE_INVALID: 资源身份无效".into());
    }
    Ok(value)
}

pub(crate) fn manifest(raw: &str, expected: &str) -> Result<Manifest, String> {
    if unavailable(raw, expected)? {
        return Err("RESOURCE_ORIGINAL_UNAVAILABLE: 历史资源原件暂不可用，旧引用已保留".into());
    }
    let parsed = Manifest::parse(raw.as_bytes())?;
    let value: serde_json::Value = serde_json::from_str(raw).map_err(|e| e.to_string())?;
    if parsed.name != "resource"
        || parsed.root_hash != expected
        || serde_json::to_value(&parsed).map_err(|e| e.to_string())? != value
    {
        return Err("RESOURCE_INVALID: 资源清单与身份不一致".into());
    }
    Ok(parsed)
}

fn directory(root: &Path, check: &impl Fn() -> Result<(), String>) -> Result<(), String> {
    for path in [root.to_owned(), root.join("chunks"), root.join("blobs")] {
        check()?;
        fs::create_dir_all(&path).map_err(|e| e.to_string())?;
        let info = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
        if !info.is_dir() || info.file_type().is_symlink() {
            return Err("RESOURCE_INVALID: 缓存目录不是普通目录".into());
        }
    }
    Ok(())
}

pub(crate) fn file_path(root: &Path, manifest: &Manifest) -> PathBuf {
    root.join("blobs")
        .join(format!("{}.bin", manifest.root_hash))
}
fn chunk_path(root: &Path, digest: &str) -> PathBuf {
    root.join("chunks").join(format!("{digest}.part"))
}

fn ordinary_file(path: &Path, size: u64) -> Result<bool, String> {
    match fs::symlink_metadata(path) {
        Ok(info) => Ok(info.is_file() && !info.file_type().is_symlink() && info.len() == size),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.to_string()),
    }
}

pub(crate) fn read_chunk(
    root: &Path,
    chunk: &Chunk,
    check: &impl Fn() -> Result<(), String>,
) -> Result<Option<Vec<u8>>, String> {
    let path = chunk_path(root, &chunk.sha256);
    for candidate in [&path, &path.with_extension("part.quarantine")] {
        if let Some(bytes) = verified_chunk(candidate, chunk, check)? {
            return Ok(Some(bytes));
        }
    }
    Ok(None)
}

fn verified_chunk(
    path: &Path,
    chunk: &Chunk,
    check: &impl Fn() -> Result<(), String>,
) -> Result<Option<Vec<u8>>, String> {
    check()?;
    if !ordinary_file(path, chunk.size)? {
        return Ok(None);
    }
    let bytes = fs::read(path).map_err(|e| e.to_string())?;
    check()?;
    Ok((bytes.len() as u64 == chunk.size && hash(&bytes) == chunk.sha256).then_some(bytes))
}

pub(crate) fn install_chunk(
    root: &Path,
    chunk: &Chunk,
    bytes: &[u8],
    check: &impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    persist_chunk(root, chunk, bytes, false, check)
}

pub(crate) fn persist_chunk(
    root: &Path,
    chunk: &Chunk,
    bytes: &[u8],
    quarantine: bool,
    check: &impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    let mut path = chunk_path(root, &chunk.sha256);
    if quarantine {
        path.set_extension("part.quarantine");
    }
    if bytes.len() as u64 != chunk.size || hash(bytes) != chunk.sha256 {
        return Err("RESOURCE_CORRUPT: 资源分片校验失败".into());
    }
    directory(root, check)?;
    if verified_chunk(&path, chunk, check)?.is_none() {
        let temporary = TemporaryFile::new_in(root)?;
        let mut file = File::options()
            .write(true)
            .truncate(true)
            .open(&temporary.path)
            .map_err(|e| e.to_string())?;
        file.write_all(bytes)
            .and_then(|_| file.sync_all())
            .map_err(|e| e.to_string())?;
        drop(file);
        check()?;
        fs::rename(&temporary.path, &path).map_err(|e| e.to_string())?;
    }
    if quarantine {
        if verified_chunk(&path, chunk, check)?.is_none() {
            return Err("RESOURCE_CORRUPT: 隔离分片校验失败".into());
        }
        #[cfg(unix)]
        for directory in [root.join("chunks"), root.to_path_buf()] {
            File::open(directory)
                .and_then(|file| file.sync_all())
                .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

#[cfg(native_pdf)]
pub(crate) fn complete_file(root: &Path, manifest: &Manifest) -> Result<bool, String> {
    directory(root, &|| Ok(()))?;
    ordinary_file(&file_path(root, manifest), manifest.size)
}

pub(crate) fn verify(
    root: &Path,
    manifest: &Manifest,
    check: &impl Fn() -> Result<(), String>,
) -> Result<bool, String> {
    check()?;
    let path = file_path(root, manifest);
    if !ordinary_file(&path, manifest.size)? {
        return Ok(false);
    }
    let mut file = File::open(path).map_err(|e| e.to_string())?;
    for chunk in &manifest.chunks {
        check()?;
        let mut bytes = vec![0; chunk.size as usize];
        if let Err(error) = file.read_exact(&mut bytes) {
            if error.kind() == std::io::ErrorKind::UnexpectedEof {
                return Ok(false);
            }
            return Err(error.to_string());
        }
        if hash(&bytes) != chunk.sha256 {
            return Ok(false);
        }
    }
    let mut trailing = [0];
    check()?;
    Ok(file.read(&mut trailing).map_err(|e| e.to_string())? == 0)
}

pub(crate) fn recover_chunk(
    root: &Path,
    manifest: &Manifest,
    index: usize,
    check: &impl Fn() -> Result<(), String>,
) -> Result<Option<Vec<u8>>, String> {
    let chunk = manifest
        .chunks
        .get(index)
        .ok_or("RESOURCE_INVALID: 分片位置无效")?;
    if let Some(bytes) = read_chunk(root, chunk, check)? {
        return Ok(Some(bytes));
    }
    let path = file_path(root, manifest);
    if !ordinary_file(&path, manifest.size)? {
        return Ok(None);
    }
    let offset = manifest
        .chunks
        .iter()
        .take(index)
        .map(|chunk| chunk.size)
        .sum();
    let mut file = File::open(path).map_err(|e| e.to_string())?;
    file.seek(SeekFrom::Start(offset))
        .map_err(|e| e.to_string())?;
    let mut bytes = vec![0; chunk.size as usize];
    if let Err(error) = file.read_exact(&mut bytes) {
        if error.kind() == std::io::ErrorKind::UnexpectedEof {
            return Ok(None);
        }
        return Err(error.to_string());
    }
    if hash(&bytes) != chunk.sha256 {
        return Ok(None);
    }
    install_chunk(root, chunk, &bytes, check)?;
    Ok(Some(bytes))
}

/** 只从已校验分片装配；中断时保留分片，完整原件落盘前不记可用回执。 */
pub(crate) fn assemble(
    root: &Path,
    manifest: &Manifest,
    check: &impl Fn() -> Result<(), String>,
) -> Result<bool, String> {
    directory(root, check)?;
    if verify(root, manifest, check)? {
        return Ok(true);
    }
    let temporary = TemporaryFile::new_in(root)?;
    let mut file = File::options()
        .write(true)
        .truncate(true)
        .open(&temporary.path)
        .map_err(|e| e.to_string())?;
    for chunk in &manifest.chunks {
        let Some(bytes) = read_chunk(root, chunk, check)? else {
            return Ok(false);
        };
        file.write_all(&bytes).map_err(|e| e.to_string())?;
    }
    file.sync_all().map_err(|e| e.to_string())?;
    drop(file);
    check()?;
    fs::rename(&temporary.path, file_path(root, manifest)).map_err(|e| e.to_string())?;
    Ok(true)
}

fn read_parts(
    root: Option<&Path>,
    file: &mut impl Read,
    size: u64,
    check: &impl Fn() -> Result<(), String>,
) -> Result<Manifest, String> {
    if let Some(root) = root {
        directory(root, check)?;
    }
    if size > 9_007_199_254_740_991 {
        return Err("RESOURCE_CAPACITY: 来源超过清单合法容量".into());
    }
    let mut manifest = Manifest {
        format: protocol().format.clone(),
        version: protocol().version,
        name: "resource".into(),
        size,
        root_hash: String::new(),
        chunks: vec![],
    };
    let mut offset = 0;
    while offset < size {
        check()?;
        let mut bytes =
            vec![0; std::cmp::min(protocol().chunk_bytes as u64, size - offset) as usize];
        file.read_exact(&mut bytes)
            .map_err(|_| "RESOURCE_CHANGED: 导入期间来源长度变化，原件保留")?;
        let chunk = Chunk {
            size: bytes.len() as u64,
            sha256: hash(&bytes),
        };
        if let Some(root) = root {
            install_chunk(root, &chunk, &bytes, check)?;
        }
        offset += chunk.size;
        manifest.chunks.push(chunk);
        if manifest.chunks.len() * 100 > protocol().manifest_bytes {
            return Err("RESOURCE_CAPACITY: 资源清单超过预算".into());
        }
    }
    let mut trailing = [0];
    if file.read(&mut trailing).map_err(|e| e.to_string())? != 0 {
        return Err("RESOURCE_CHANGED: 导入期间来源变化，原件保留".into());
    }
    manifest.root_hash = hash(&manifest.root_payload());
    let raw = serde_json::to_value(&manifest)
        .map_err(|e| e.to_string())?
        .to_string();
    self::manifest(&raw, &manifest.root_hash)?;
    Ok(manifest)
}

fn finish_import(
    root: &Path,
    manifest: Manifest,
    check: &impl Fn() -> Result<(), String>,
) -> Result<Manifest, String> {
    check()?;
    if !assemble(root, &manifest, check)? {
        return Err("RESOURCE_CORRUPT: 本机分片不完整".into());
    }
    Ok(manifest)
}

pub(crate) fn import(
    root: &Path,
    source: &Path,
    check: &impl Fn() -> Result<(), String>,
) -> Result<Manifest, String> {
    finish_import(root, inspect_original(Some(root), source, check)?, check)
}

pub(crate) fn inspect_original(
    root: Option<&Path>,
    source: &Path,
    check: &impl Fn() -> Result<(), String>,
) -> Result<Manifest, String> {
    let mut file = File::open(source).map_err(|e| e.to_string())?;
    let before = file.metadata().map_err(|e| e.to_string())?;
    if !before.is_file() {
        return Err("RESOURCE_INVALID: 来源不是普通文件".into());
    }
    let manifest = read_parts(root, &mut file, before.len(), check)?;
    let after = file.metadata().map_err(|e| e.to_string())?;
    if before.len() != after.len()
        || before.modified().map_err(|e| e.to_string())?
            != after.modified().map_err(|e| e.to_string())?
    {
        return Err("RESOURCE_CHANGED: 导入期间来源变化，原件保留".into());
    }
    Ok(manifest)
}

pub(crate) fn import_range(
    root: &Path,
    source: &Path,
    offset: u64,
    length: u64,
    check: &impl Fn() -> Result<(), String>,
) -> Result<Manifest, String> {
    let mut file = File::open(source).map_err(|e| e.to_string())?;
    let before = file.metadata().map_err(|e| e.to_string())?;
    if !before.is_file()
        || offset
            .checked_add(length)
            .is_none_or(|end| end > before.len())
    {
        return Err("RESOURCE_INVALID: 来源字节范围无效".into());
    }
    file.seek(SeekFrom::Start(offset))
        .map_err(|e| e.to_string())?;
    let manifest = read_parts(Some(root), &mut (&mut file).take(length), length, check)?;
    let after = file.metadata().map_err(|e| e.to_string())?;
    if before.len() != after.len()
        || before.modified().map_err(|e| e.to_string())?
            != after.modified().map_err(|e| e.to_string())?
    {
        return Err("RESOURCE_CHANGED: 导入期间来源变化，原件保留".into());
    }
    finish_import(root, manifest, check)
}

#[cfg(test)]
#[path = "replica_resource_files_tests.rs"]
mod tests;
