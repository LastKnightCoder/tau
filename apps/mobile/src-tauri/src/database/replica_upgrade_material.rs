use super::{Target, Upload, FAILURE, PART_BYTES};
use crate::database::{
    capture_exchange::CaptureScope, migrator, replica_commit, replica_json, replica_native,
    replica_snapshot, replica_upgrade,
};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Material {
    version: u8,
    schema_revision: i64,
    scope: CaptureScope,
    expected: String,
    source_sha256: String,
    upload_name: String,
    bytes: u64,
    sha256: String,
    plan: replica_upgrade::UpgradePlan,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Envelope {
    material: Material,
    sha256: String,
}

fn material_hash(material: &Material) -> Result<String, String> {
    replica_json::canonical_hash(&serde_json::to_value(material).map_err(|_| FAILURE)?)
}

fn read(path: &Path) -> Option<Material> {
    let metadata = fs::symlink_metadata(path).ok()?;
    if !metadata.is_file() || metadata.len() > 64 * 1024 * 1024 {
        return None;
    }
    let envelope: Envelope = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
    (envelope.material.version == 1 && material_hash(&envelope.material).ok()? == envelope.sha256)
        .then_some(envelope.material)
}

fn paths(directory: &Path) -> Result<Vec<PathBuf>, String> {
    let entries = match fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(_) => return Err(FAILURE.into()),
    };
    let mut result = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|_| FAILURE)?;
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name
            .strip_prefix("upgrade-")
            .and_then(|name| name.strip_suffix(".json"))
            .is_some_and(|id| uuid::Uuid::parse_str(id).is_ok())
        {
            result.push(entry.path());
        }
    }
    result.sort();
    Ok(result)
}

pub(super) fn save(
    db: &Connection,
    scope: &CaptureScope,
    upload: &Upload,
    directory: &Path,
) -> Result<PathBuf, String> {
    let Target::Upgrade { plan, .. } = &upload.target else {
        return Err(FAILURE.into());
    };
    if replica_commit::token(db)? != upload.expected {
        return Err("REPLICA_UPGRADE_STALE: 来源已变化，原封口材料保留".into());
    }
    let (expected, source_sha256) =
        replica_snapshot::source_witness(db, scope, &directory.join("source-witnesses"))?;
    if expected != upload.expected {
        return Err("REPLICA_UPGRADE_STALE: 来源已变化，原封口材料保留".into());
    }
    let material = Material {
        version: 1,
        schema_revision: migrator::main_schema_version(),
        scope: scope.clone(),
        expected,
        source_sha256,
        upload_name: upload
            .path
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or(FAILURE)?
            .to_owned(),
        bytes: upload.bytes,
        sha256: upload.sha256.clone(),
        plan: (**plan).clone(),
    };
    let envelope = Envelope {
        sha256: material_hash(&material)?,
        material,
    };
    upload
        .file
        .as_ref()
        .ok_or(FAILURE)?
        .sync_all()
        .map_err(|_| FAILURE)?;
    let path = directory.join(format!("upgrade-{}.json", uuid::Uuid::new_v4()));
    let binary = path.with_extension("bin");
    if fs::hard_link(&upload.path, &binary).is_err() {
        fs::copy(&upload.path, &binary).map_err(|_| FAILURE)?;
    }
    let temporary = path.with_extension("tmp");
    let result = (|| {
        OpenOptions::new()
            .read(true)
            .write(true)
            .open(&binary)
            .map_err(|_| FAILURE)?
            .sync_all()
            .map_err(|_| FAILURE)?;
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temporary).map_err(|_| FAILURE)?;
        file.write_all(&serde_json::to_vec(&envelope).map_err(|_| FAILURE)?)
            .map_err(|_| FAILURE)?;
        file.sync_all().map_err(|_| FAILURE)?;
        fs::rename(&temporary, &path).map_err(|_| FAILURE)?;
        Ok(path.clone())
    })();
    if result.is_err() {
        let _ = fs::remove_file(binary);
        let _ = fs::remove_file(temporary);
    }
    result
}

pub(super) fn retire(path: &Path) {
    let Some(material) = read(path) else { return };
    if material
        .upload_name
        .strip_prefix("changes-")
        .and_then(|name| name.strip_suffix(".bin"))
        .is_some_and(|id| uuid::Uuid::parse_str(id).is_ok())
    {
        if let Some(parent) = path.parent() {
            let original = parent.join(&material.upload_name);
            if verified_file(&original, material.bytes, &material.sha256)
                .is_ok_and(|file| file.is_some())
            {
                let _ = fs::remove_file(original);
            }
        }
    }
    let _ = fs::remove_file(path.with_extension("bin"));
    let _ = fs::remove_file(path);
}

fn verified_file(path: &Path, bytes: u64, sha256: &str) -> Result<Option<File>, String> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_file() && metadata.len() == bytes => {}
        _ => return Ok(None),
    }
    let mut file = File::open(path).map_err(|_| FAILURE)?;
    let mut digest = Sha256::new();
    let mut buffer = vec![0; PART_BYTES];
    loop {
        let count = file.read(&mut buffer).map_err(|_| FAILURE)?;
        if count == 0 {
            break;
        }
        digest.update(&buffer[..count]);
    }
    Ok((format!("{:x}", digest.finalize()) == sha256).then_some(file))
}

pub(super) fn resume(
    db: &Connection,
    scope: &CaptureScope,
    directory: &Path,
) -> Result<Option<String>, String> {
    let candidates = paths(directory)?
        .into_iter()
        .filter_map(|path| read(&path).map(|material| (path, material)))
        .filter(|(_, material)| {
            super::owns(&material.scope, scope)
                && material.schema_revision == migrator::main_schema_version()
        })
        .collect::<Vec<_>>();
    if candidates.is_empty() || replica_upgrade::ready(db, scope).is_err() {
        return Ok(None);
    }
    let first = &candidates[0].1;
    for (_, candidate) in &candidates[1..] {
        if candidate.source_sha256 != first.source_sha256
            || candidate.bytes != first.bytes
            || candidate.sha256 != first.sha256
            || serde_json::to_value(&candidate.plan).map_err(|_| FAILURE)?
                != serde_json::to_value(&first.plan).map_err(|_| FAILURE)?
        {
            return Ok(None);
        }
    }
    let mut source = None;
    for (path, material) in &candidates {
        let binary = path.with_extension("bin");
        let Some(mut file) = verified_file(&binary, material.bytes, &material.sha256)? else {
            continue;
        };
        // 连接CAS跨重开不能复用；完整冻结来源相等后，仍用当前连接CAS安装。
        if source.is_none() {
            source = Some(replica_snapshot::source_witness(
                db,
                scope,
                &directory.join("source-witnesses"),
            )?);
        }
        let (expected, sha256) = source.as_ref().ok_or(FAILURE)?;
        if *sha256 != material.source_sha256 {
            continue;
        }
        let mut changes =
            replica_native::ChangesetSource::new(&mut file, material.bytes, &material.sha256)?;
        let token =
            match replica_upgrade::commit_stream(db, scope, expected, &material.plan, &mut changes)
            {
                Ok(token) => Some(token),
                // 已核验的缓存若不符合安装契约，交给当前版本重新规划，避免每次启动重试同一份无效材料。
                Err(error) if error.starts_with("REPLICA_UPGRADE_INVALID:") => None,
                Err(error) => return Err(error),
            };
        for (path, _) in &candidates {
            if verified_file(
                &path.with_extension("bin"),
                material.bytes,
                &material.sha256,
            )
            .is_ok_and(|file| file.is_some())
            {
                retire(path);
            }
        }
        return Ok(token);
    }
    Ok(None)
}
