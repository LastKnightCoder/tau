use super::{
    pdf_preparation::preparation_source, recovery_rows::RecoveryRowStore,
    replica_registration::RegistrationScope,
};
use crate::ai::store::{self, FileFingerprint, Store};
use crate::{chunked_sync::hash, library_resources, replica_resource_files as files};
use rusqlite::{
    params, types::Value, Connection, OptionalExtension, Transaction, TransactionBehavior,
};
use serde::Deserialize;
use serde_json::{json, Value as Json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

const PAGE: &str =
    include_str!("../../../../../packages/db-schema/src/replication/pdf-sessions-page.sql");
const MISSING_RECORD_RESOURCE: &str = "json_extract(r.material,'$.line.blob') IS NOT NULL AND NOT EXISTS(SELECT 1 FROM resource_local_files f WHERE f.blob_id=substr(json_extract(r.material,'$.line.blob'),14))";
#[path = "session_observation.rs"]
mod observation;
#[path = "session_resources.rs"]
mod resources;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SessionRequest {
    pub scope: RegistrationScope,
    source: String,
    capture: Option<super::capture::CaptureConfiguration>,
    request: Action,
}
#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Action {
    Observe,
    StageOpen,
    StageWrite {
        lease_id: String,
        upload_id: String,
        offset: usize,
        data: String,
    },
    StageClose {
        lease_id: String,
        upload_id: String,
    },
    Target {
        id: String,
    },
    Confirm {
        id: String,
        revision: String,
        records_revision: String,
    },
    Install {
        id: String,
        revision: String,
        records_revision: Option<String>,
        lease_id: String,
        upload_id: String,
    },
    Resource {
        reference: String,
        part: Option<usize>,
    },
    Page {
        after: Option<String>,
        #[serde(default)]
        history: bool,
    },
    Begin {
        id: String,
    },
    Records {
        id: String,
        revision: String,
        records_revision: Option<String>,
        records_proof: Option<String>,
        after: Option<String>,
    },
    Read {
        id: String,
        revision: String,
        offset: u64,
    },
    Archive {
        id: String,
        revision: String,
        offset: u64,
        length: u64,
    },
    Commit {
        id: String,
        revision: String,
        records: Vec<PreparedRecord>,
    },
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PreparedRecord {
    id: String,
    material: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Record {
    session: String,
    kind: String,
    native_id: String,
    parent: Option<String>,
    links: BTreeMap<String, String>,
    line: SessionLine,
    assets: BTreeMap<String, String>,
    unverified_assets: Vec<String>,
}
#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields)]
enum SessionLine {
    Inline(String),
    Overflow { blob: String },
}

const INLINE_BYTES: usize = 64 * 1024;
const RECORD_PAGE_BYTES: usize = 1024 * 1024;

struct Snapshot {
    row: String,
    path: PathBuf,
    witness: FileFingerprint,
    size: u64,
    revision: String,
}

fn records_revision(db: &Connection, id: &str) -> Result<String, String> {
    let mut query = db
        .prepare("SELECT CAST(id AS BLOB),CAST(material AS BLOB) FROM chat_session_records WHERE session_id=?1 ORDER BY id")
        .map_err(|e| e.to_string())?;
    let mut rows = query.query([id]).map_err(|e| e.to_string())?;
    let mut digest = Sha256::new();
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        for column in 0..2 {
            let bytes = row
                .get_ref(column)
                .map_err(|e| e.to_string())?
                .as_blob()
                .map_err(|e| e.to_string())?;
            digest.update((bytes.len() as u64).to_be_bytes());
            digest.update(bytes);
        }
    }
    Ok(format!("{:x}", digest.finalize()))
}

// 只为当前连接的同一读水位复用记录摘要，文件见证和最终安装仍独立核验。
fn records_token(db: &Connection) -> Result<String, String> {
    let temp: i64 = db
        .query_row("PRAGMA temp.schema_version", [], |row| row.get(0))
        .map_err(|e| e.to_string())?;
    Ok(format!("{}:{}", super::replica_commit::token(db)?, temp))
}

fn records_proof(token: &str, id: &str, revision: &str) -> String {
    use ring::hmac;
    static KEY: std::sync::OnceLock<hmac::Key> = std::sync::OnceLock::new();
    let key =
        KEY.get_or_init(|| hmac::Key::new(hmac::HMAC_SHA256, uuid::Uuid::new_v4().as_bytes()));
    let input = json!([token, id, revision]).to_string();
    crate::plugin_files::encode_chunk(hmac::sign(key, input.as_bytes()).as_ref())
}

// 整库摘要超限后仍逐文件核实，但同一只读水位不必为每页重算历史正文和附件就绪条件。
fn record_state(db: &Transaction<'_>, token: &str, id: &str) -> Result<(String, bool), String> {
    use std::{collections::VecDeque, sync::Mutex};
    type Revisions = BTreeMap<[u8; 32], (String, bool)>;
    static OBSERVED: Mutex<VecDeque<(String, Revisions)>> = Mutex::new(VecDeque::new());
    let key: [u8; 32] = Sha256::digest(id.as_bytes()).into();
    if let Ok(entries) = OBSERVED.lock() {
        if let Some(state) = entries
            .iter()
            .find(|entry| entry.0 == token)
            .and_then(|entry| entry.1.get(&key))
        {
            return Ok(state.clone());
        }
    }
    let state = (records_revision(db, id)?, records_ready(db, id)?);
    if let Ok(mut entries) = OBSERVED.lock() {
        if let Some((_, items)) = entries.iter_mut().find(|entry| entry.0 == token) {
            if items.len() < 4096 {
                items.insert(key, state.clone());
            }
        } else {
            if entries.len() >= 4 {
                entries.pop_front();
            }
            entries.push_back((token.into(), BTreeMap::from([(key, state.clone())])));
        }
    }
    Ok(state)
}

fn session_target(
    db: &Transaction<'_>,
    token: &str,
    id: &str,
    size: Option<u64>,
    revision: String,
) -> Result<Json, String> {
    let (records, ready) = record_state(db, token, id)?;
    Ok(json!({
        "size":size, "revision":revision, "recordsRevision":records,
        "recordsProof":records_proof(token,id,&records), "resourcesReady":ready
    }))
}

fn records_ready(db: &Connection, id: &str) -> Result<bool, String> {
    db.query_row(
        &format!("SELECT NOT EXISTS(SELECT 1 FROM chat_session_records r WHERE r.session_id=?1 AND {MISSING_RECORD_RESOURCE})"),
        [id],
        |row| row.get(0),
    )
    .map_err(|e| e.to_string())
}

fn target(
    db: &Connection,
    root: &Path,
    request: &SessionRequest,
    id: &str,
) -> Result<(PathBuf, Option<u64>, String), String> {
    if db.is_autocommit() {
        let tx = Transaction::new_unchecked(db, TransactionBehavior::Deferred)
            .map_err(|e| e.to_string())?;
        let result = target(&tx, root, request, id)?;
        tx.commit().map_err(|e| e.to_string())?;
        return Ok(result);
    }
    guard(db, root, request)?;
    target_observed(db, root, request, id)
}

fn target_observed(
    db: &Connection,
    root: &Path,
    request: &SessionRequest,
    id: &str,
) -> Result<(PathBuf, Option<u64>, String), String> {
    let (name, row) = row(db, root, request, id)?;
    let path = store::session_dir(root, &request.scope.database)?.join(name);
    let (size, digest) = match fs::symlink_metadata(&path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => (None, "missing".into()),
        Err(error) => return Err(error.to_string()),
        Ok(_) => (Some(witness(&path)?.1), store::file_hash(&path)?),
    };
    Ok((path, size, hash(format!("{row}:{digest}").as_bytes())))
}

fn projection_result(result: Result<Json, String>) -> Result<Json, String> {
    match result {
        Err(error)
            if error.starts_with("AI_SESSION_BUSY:") || error.starts_with("AI_LIBRARY_BUSY:") =>
        {
            Ok(json!({"applied":false}))
        }
        result => result,
    }
}

fn project(
    db: &Connection,
    root: &Path,
    request: &SessionRequest,
    id: &str,
    revision: &str,
    expected_records: Option<&str>,
    lease: &str,
    staged: Option<&Path>,
) -> Result<Json, String> {
    if request.capture.is_none() {
        return Err("PDF 对话接收缺少正式捕获归属".into());
    }
    crate::ai::lifecycle::with_session(lease, id, false, |owned| {
        if owned.database_name != request.scope.database {
            return Err("DATABASE_REPLACED: 接收租约不属于当前库".into());
        }
        let tx =
            crate::database::capture::transaction_with_behavior(db, TransactionBehavior::Immediate)
                .map_err(|e| e.to_string())?;
        let (path, _, current) = target(&tx, root, request, id)?;
        if current != revision
            || match expected_records {
                Some(expected) => records_revision(&tx, id)? != expected,
                None => false,
            }
        {
            return Ok(json!({"applied":false}));
        }
        let count = match staged {
            Some(staged) => store::install_projection(&path, staged, id)?,
            None => store::projected_count(&path, id)?,
        };
        let changed = tx
            .execute(
                "UPDATE chat_session SET message_count=?1 WHERE id=?2 AND message_count IS NOT ?1",
                params![count, id],
            )
            .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        let (_, _, revision) = target(db, root, request, id)?;
        Ok(json!({"applied":true,"revision":revision,"changed":staged.is_some() || changed!=0}))
    })
}

fn install(
    db: &Connection,
    root: &Path,
    request: &SessionRequest,
    id: &str,
    revision: &str,
    expected_records: Option<&str>,
    lease: &str,
    upload: &str,
) -> Result<Json, String> {
    if request.capture.is_none() {
        return Err("PDF 对话接收缺少正式捕获归属".into());
    }
    projection_result(crate::ai::with_staged_upload(lease, upload, |staged| {
        project(
            db,
            root,
            request,
            id,
            revision,
            expected_records,
            lease,
            Some(staged),
        )
    }))
}

fn confirm(
    db: &Connection,
    root: &Path,
    request: &SessionRequest,
    id: &str,
    revision: &str,
    expected_records: &str,
) -> Result<Json, String> {
    if request.capture.is_none() {
        return Err("PDF 对话接收缺少正式捕获归属".into());
    }
    let lease = crate::ai::lifecycle::acquire(&request.scope.database)?;
    let result = projection_result(project(
        db,
        root,
        request,
        id,
        revision,
        Some(expected_records),
        &lease.lease_id,
        None,
    ));
    let released = crate::ai::lifecycle::release(&lease.lease_id);
    let result = result?;
    released?;
    Ok(result)
}
fn guard_scope(db: &Connection, request: &SessionRequest) -> Result<(), String> {
    let source = if let Some(configuration) = &request.capture {
        if configuration.generation != request.scope.generation
            || ![
                "chat_session",
                "chat_session_records",
                "resource_blobs",
                "resource_local_files",
            ]
            .iter()
            .all(|name| configuration.tables.iter().any(|table| table == name))
            || !super::capture::replica_scoped_writes_allowed(
                db,
                configuration,
                &[
                    "chat_session_records",
                    "resource_blobs",
                    "resource_local_files",
                ],
            )?
        {
            return Err("PDF 对话原件尚未接入当前捕获范围，原文件和队列保留".into());
        }
        configuration.source_id.clone()
    } else {
        preparation_source(db, &request.scope.generation)?
    };
    if source != request.source {
        return Err("PDF 对话来源已变化，原文件和队列保留".into());
    }
    Ok(())
}
fn guard(db: &Connection, root: &Path, request: &SessionRequest) -> Result<(), String> {
    guard_scope(db, request)?;
    guard_material(root, request)
}
fn guard_material(root: &Path, request: &SessionRequest) -> Result<(), String> {
    if (Store {
        root: root.into(),
        database: request.scope.database.clone(),
    })
    .has_pending_material()?
    {
        return Err("PDF 对话仍有未恢复的文件日志，原日志和材料保留".into());
    }
    Ok(())
}
fn retained_file(root: &Path, database: &str, id: &str) -> Result<Option<String>, String> {
    let directory = store::session_dir(root, database)?;
    let entries = match fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.to_string()),
    };
    let mut found = None;
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        if !entry.file_type().map_err(|e| e.to_string())?.is_file()
            || entry
                .path()
                .extension()
                .is_none_or(|value| value != "jsonl")
        {
            continue;
        }
        let mut line = String::new();
        let mut reader = BufReader::new(File::open(entry.path()).map_err(|e| e.to_string())?);
        loop {
            line.clear();
            if reader.read_line(&mut line).map_err(|e| e.to_string())? == 0
                || !line.trim().trim_start_matches('\u{feff}').trim().is_empty()
            {
                break;
            }
        }
        let Ok(header) = serde_json::from_str::<Json>(line.trim().trim_start_matches('\u{feff}'))
        else {
            continue;
        };
        if header["type"] == "session" && header["id"] == id {
            if found.is_some() {
                return Err("同一会话有多份原文件，保留材料并拒绝选择".into());
            }
            found = Some(
                entry
                    .file_name()
                    .into_string()
                    .map_err(|_| "会话文件名损坏")?,
            );
        }
    }
    Ok(found)
}
fn row(
    db: &Connection,
    root: &Path,
    request: &SessionRequest,
    id: &str,
) -> Result<(String, String), String> {
    let historical = request.capture.is_some()
        && db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM chat_session_records WHERE session_id=?1)",
                [id],
                |r| r.get::<_, bool>(0),
            )
            .map_err(|e| e.to_string())?;
    let original: Option<(Vec<u8>, bool, bool)> = db.query_row(
        "SELECT CAST(session_file AS BLOB),typeof(session_file)<>'text',NOT ((scope='main-chat' AND s.domain_ref IS NULL) OR (scope='content-chat' AND EXISTS(SELECT 1 FROM contents WHERE 'content:'||CAST(contents.id AS TEXT)=s.domain_ref)) OR (scope='vibe-learning-chat' AND EXISTS(SELECT 1 FROM vibe_learning_project WHERE CAST(vibe_learning_project.id AS TEXT)=s.domain_ref)) OR (scope='pdf-chat' AND EXISTS(SELECT 1 FROM pdfs WHERE CAST(pdfs.id AS TEXT)=s.domain_ref)) OR (scope='audio-note-chat' AND EXISTS(SELECT 1 FROM audio_note_sources WHERE CAST(audio_note_sources.id AS TEXT)=s.domain_ref)) OR (scope='video-note-chat' AND EXISTS(SELECT 1 FROM video_notes WHERE CAST(video_notes.id AS TEXT)=s.domain_ref))) FROM chat_session s WHERE id=?1 AND scope IN ('pdf-chat','audio-note-chat','video-note-chat','main-chat','vibe-learning-chat','content-chat')",
        [id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    ).optional().map_err(|e|e.to_string())?;
    let Some((name, invalid, orphan)) = original else {
        if !historical
            || db
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM chat_session WHERE id=?1)",
                    [id],
                    |r| r.get::<_, bool>(0),
                )
                .map_err(|e| e.to_string())?
        {
            return Err("PDF 对话或拥有者已变化，原材料保留".into());
        }
        if !identity(id) {
            return Err("会话身份无效，原文件保留".into());
        }
        let name = retained_file(root, &request.scope.database, id)?
            .unwrap_or_else(|| format!("{id}.jsonl"));
        store::safe_file(&name)?;
        return Ok((name, format!("deleted:{id}")));
    };
    if orphan && !historical {
        return Err("PDF 对话或拥有者已变化，原材料保留".into());
    }
    if invalid {
        return Err("PDF 对话文件名不是文本，原行保留".into());
    }
    let name = String::from_utf8(name).map_err(|_| "PDF 对话文件名损坏，原行保留")?;
    store::safe_file(&name)?;
    let fingerprint = RecoveryRowStore::new(db, &request.source, &["chat_session"])?
        .fingerprint("chat_session", &[Value::Text(id.into())])?;
    Ok((name, fingerprint))
}
fn witness(path: &Path) -> Result<(FileFingerprint, u64), String> {
    let metadata = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
    if !metadata.is_file()
        || metadata.file_type().is_symlink()
        || metadata.len() > 9_007_199_254_740_991
    {
        return Err("PDF 对话来源不是合法普通文件，原件保留".into());
    }
    Ok((FileFingerprint::of(&metadata)?, metadata.len()))
}
fn assert_snapshot(
    db: &Connection,
    root: &Path,
    request: &SessionRequest,
    id: &str,
    snapshot: &Snapshot,
) -> Result<(), String> {
    if db.is_autocommit() {
        let tx = Transaction::new_unchecked(db, TransactionBehavior::Deferred)
            .map_err(|e| e.to_string())?;
        assert_snapshot(&tx, root, request, id, snapshot)?;
        return tx.commit().map_err(|e| e.to_string());
    }
    guard(db, root, request)?;
    let (name, fingerprint) = row(db, root, request, id)?;
    if fingerprint != snapshot.row
        || store::session_dir(root, &request.scope.database)?.join(name) != snapshot.path
        || witness(&snapshot.path)?.0 != snapshot.witness
    {
        return Err("PDF 对话准备期间原行或文件已变化，请重试；原件保留".into());
    }
    Ok(())
}
fn snapshot(
    db: &Connection,
    root: &Path,
    request: &SessionRequest,
    id: &str,
) -> Result<Snapshot, String> {
    let tx =
        Transaction::new_unchecked(db, TransactionBehavior::Deferred).map_err(|e| e.to_string())?;
    guard(&tx, root, request)?;
    let (name, row) = row(&tx, root, request, id)?;
    tx.commit().map_err(|e| e.to_string())?;
    let path = store::session_dir(root, &request.scope.database)?.join(name);
    let (witness, size) = witness(&path)?;
    let revision = hash(format!("{row}:{}", store::file_hash(&path)?).as_bytes());
    let snapshot = Snapshot {
        row,
        path,
        witness,
        size,
        revision,
    };
    assert_snapshot(db, root, request, id, &snapshot)?;
    Ok(snapshot)
}
fn identity(value: &str) -> bool {
    !value.is_empty()
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
}
fn digest(value: &str) -> bool {
    files::id(&format!("tau-resource:{value}")).is_ok()
}
fn validate_record(
    db: &Connection,
    id: &str,
    item: &PreparedRecord,
    legacy_source: Option<&str>,
) -> Result<Record, String> {
    let mut value: Json = serde_json::from_str(&item.material).map_err(|e| e.to_string())?;
    value.sort_all_objects();
    let record: Record = serde_json::from_value(value.clone()).map_err(|e| e.to_string())?;
    if value.as_object().is_none_or(|v| v.len() != 8)
        || value.to_string() != item.material
        || hash(item.material.as_bytes()) != item.id
        || record.session != id
        || !identity(id)
        || !identity(&record.native_id)
        || !matches!(record.kind.as_str(), "header" | "entry")
        || (record.kind != "entry" && (record.native_id != id || record.parent.is_some()))
        || record.parent.as_ref().is_some_and(|v| !digest(v))
        || record.links.values().any(|v| !digest(v))
    {
        return Err("PDF 对话记录摘要、身份或结构无效，原文件保留".into());
    }
    let mut unverified = HashSet::new();
    for path in &record.unverified_assets {
        if !record.assets.contains_key(path) || !unverified.insert(path) {
            return Err("PDF 对话附件见证无效".into());
        }
    }
    match &record.line {
        SessionLine::Inline(text) => {
            if text.len() > INLINE_BYTES || text.trim().is_empty() || text.contains('\n') {
                return Err("会话内联原行无效或超过预算".into());
            }
        }
        SessionLine::Overflow { blob } => {
            if library_resources::read_manifest(db, blob)?.is_none() {
                return Err("PDF 对话原字节或附件清单尚未准备，原文件保留".into());
            }
        }
    }
    // 只有首次准备的附件允许保留同源缺件，溢出行是会话原文，必须有真实清单。
    for reference in record.assets.values() {
        let ready = match legacy_source {
            Some(source) => {
                library_resources::has_material_for_source(db, reference, Some(source))?
            }
            None => library_resources::read_manifest(db, reference)?.is_some(),
        };
        if !ready {
            return Err("PDF 对话原字节或附件清单尚未准备，原文件保留".into());
        }
    }
    Ok(record)
}

pub(crate) fn prepare(
    db: &Connection,
    root: &Path,
    request: &SessionRequest,
) -> Result<Json, String> {
    if matches!(&request.request, Action::Page { .. }) {
        guard_scope(db, request)?;
        let store = Store {
            root: root.into(),
            database: request.scope.database.clone(),
        };
        if store.has_pending_material()? {
            if !db.is_autocommit() {
                return Err("会话文件日志恢复不能持有业务事务".into());
            }
            let _maintenance = crate::ai::lifecycle::maintenance(&request.scope.database)?;
            store.recover()?;
        }
    }
    match &request.request {
        Action::Observe => {
            return serde_json::to_value(observation::observe(db, root, request)?)
                .map_err(|e| e.to_string())
        }
        Action::StageOpen => {
            guard(db, root, request)?;
            if request.capture.is_none() {
                return Err("PDF 对话接收缺少正式捕获归属".into());
            }
            let lease = crate::ai::lifecycle::acquire(&request.scope.database)?;
            return match crate::ai::stage_open(root, &lease.lease_id) {
                Ok(upload) => Ok(json!({"leaseId":lease.lease_id,"uploadId":upload})),
                Err(error) => {
                    let _ = crate::ai::lifecycle::release(&lease.lease_id);
                    Err(error)
                }
            };
        }
        Action::StageWrite {
            lease_id,
            upload_id,
            offset,
            data,
        } => {
            guard(db, root, request)?;
            crate::ai::stage_write(lease_id, upload_id, *offset, data)?;
            return Ok(Json::Null);
        }
        Action::StageClose {
            lease_id,
            upload_id,
        } => {
            let _ = crate::ai::with_staged_upload(lease_id, upload_id, |_| Ok(()));
            crate::ai::lifecycle::release(lease_id)?;
            return Ok(Json::Null);
        }
        Action::Resource { reference, part } => {
            return resources::one(db, root, request, reference, *part)
        }
        Action::Target { id } => {
            let tx = Transaction::new_unchecked(db, TransactionBehavior::Deferred)
                .map_err(|e| e.to_string())?;
            let (_, size, revision) = target(&tx, root, request, id)?;
            let details = session_target(&tx, &records_token(&tx)?, id, size, revision)?;
            tx.commit().map_err(|e| e.to_string())?;
            return Ok(details);
        }
        Action::Confirm {
            id,
            revision,
            records_revision,
        } => return confirm(db, root, request, id, revision, records_revision.as_str()),
        Action::Install {
            id,
            revision,
            records_revision,
            lease_id,
            upload_id,
        } => {
            return install(
                db,
                root,
                request,
                id,
                revision,
                records_revision.as_deref(),
                lease_id,
                upload_id,
            )
        }
        Action::Records {
            id,
            revision,
            records_revision: expected_records,
            records_proof: prior,
            after,
        } => {
            let tx = Transaction::new_unchecked(db, TransactionBehavior::Deferred)
                .map_err(|e| e.to_string())?;
            if target(&tx, root, request, id)?.2 != *revision {
                return Err("PDF 对话准备见证已过期，请重试；原文件保留".into());
            }
            let proof = if let Some(expected) = expected_records {
                let proof = records_proof(&records_token(&tx)?, id, expected);
                if prior.as_ref() != Some(&proof) && records_revision(&tx, id)? != *expected {
                    return Err("PDF 对话准备见证已过期，请重试；原文件保留".into());
                }
                Some(proof)
            } else {
                None
            };
            let mut records = Vec::new();
            let mut budget = RECORD_PAGE_BYTES - 2;
            {
                let sql = if after.is_some() {
                    "SELECT id,material FROM chat_session_records WHERE session_id=?1 AND id>?2 ORDER BY id LIMIT 64"
                } else {
                    "SELECT id,material FROM chat_session_records WHERE session_id=?1 ORDER BY id LIMIT 64"
                };
                let mut query = tx.prepare(sql).map_err(|e| e.to_string())?;
                let rows = query
                    .query_map(
                        rusqlite::params_from_iter(std::iter::once(id).chain(after.iter())),
                        |r| {
                            Ok(json!({"id":r.get::<_,String>(0)?,"material":r.get::<_,String>(1)?}))
                        },
                    )
                    .map_err(|e| e.to_string())?;
                for row in rows {
                    let item = row.map_err(|e| e.to_string())?;
                    let size = item.to_string().len() + 1;
                    if size > budget {
                        if records.is_empty() {
                            return Err("会话记录超过读取预算，原文件保留".into());
                        }
                        break;
                    }
                    records.push(item);
                    budget -= size;
                }
            }
            tx.commit().map_err(|e| e.to_string())?;
            return Ok(json!({"records":records,"recordsProof":proof}));
        }
        _ => (),
    }
    if let Action::Page { after, history } = &request.request {
        let tx = Transaction::new_unchecked(db, TransactionBehavior::Deferred)
            .map_err(|e| e.to_string())?;
        guard(&tx, root, request)?;
        let rows = tx
            .prepare(PAGE)
            .map_err(|e| e.to_string())?
            .query_map(rusqlite::named_params! {":after":after, ":limit":16, ":history":*history && request.capture.is_some()}, |r| {
                Ok((
                    r.get::<_, Vec<u8>>(0)?,
                    r.get::<_, Option<Vec<u8>>>(1)?,
                    r.get::<_, bool>(2)?,
                    r.get::<_, bool>(3)?,
                ))
            })
            .map_err(|e| e.to_string())?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| e.to_string())?;
        let mut ids = Vec::new();
        let mut targets = BTreeMap::new();
        let token = records_token(&tx)?;
        for (id, name, invalid, orphan) in rows {
            let id = String::from_utf8(id).map_err(|_| "PDF 对话编号损坏")?;
            let historical = request.capture.is_some()
                && tx
                    .query_row(
                        "SELECT EXISTS(SELECT 1 FROM chat_session_records WHERE session_id=?1)",
                        [&id],
                        |r| r.get::<_, bool>(0),
                    )
                    .map_err(|e| e.to_string())?;
            if invalid || (orphan && !historical) {
                return Err("PDF 对话目录损坏或缺少拥有者，原材料保留".into());
            }
            if let Some(name) = name {
                let name = String::from_utf8(name).map_err(|_| "PDF 对话文件名损坏")?;
                store::safe_file(&name)?;
            }
            if !identity(&id) {
                return Err("PDF 对话编号无效".into());
            }
            let (_, size, revision) = target_observed(&tx, root, request, &id)?;
            targets.insert(
                id.clone(),
                session_target(&tx, &token, &id, size, revision)?,
            );
            ids.push(id);
        }
        tx.commit().map_err(|e| e.to_string())?;
        return Ok(json!({"ids":ids,"targets":targets}));
    }
    let (id, expected) = match &request.request {
        Action::Begin { id } => (id, None),
        Action::Read { id, revision, .. }
        | Action::Archive { id, revision, .. }
        | Action::Commit { id, revision, .. } => (id, Some(revision)),
        _ => unreachable!(),
    };
    if matches!(&request.request, Action::Begin { .. }) && request.capture.is_some() {
        let tx = Transaction::new_unchecked(db, TransactionBehavior::Deferred)
            .map_err(|e| e.to_string())?;
        guard(&tx, root, request)?;
        let (name, _) = row(&tx, root, request, id)?;
        let path = store::session_dir(root, &request.scope.database)?.join(name);
        if fs::symlink_metadata(&path).is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
            && tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM chat_session_records WHERE session_id=?1)",
                    [id],
                    |r| r.get::<_, bool>(0),
                )
                .map_err(|e| e.to_string())?
        {
            tx.commit().map_err(|e| e.to_string())?;
            return Ok(Json::Null);
        }
        tx.commit().map_err(|e| e.to_string())?;
    }
    let snapshot = snapshot(db, root, request, id)?;
    if expected.is_some_and(|v| v != &snapshot.revision) {
        return Err("PDF 对话准备见证已过期，请重试；原文件保留".into());
    }
    match &request.request {
        Action::Begin { .. } => Ok(json!({"revision":snapshot.revision,"size":snapshot.size})),
        Action::Read { offset, .. } => {
            if *offset > snapshot.size {
                return Err("PDF 对话读取范围无效".into());
            }
            let mut file = File::open(&snapshot.path).map_err(|e| e.to_string())?;
            file.seek(SeekFrom::Start(*offset))
                .map_err(|e| e.to_string())?;
            let mut bytes = vec![
                0;
                (snapshot.size - offset).min(crate::plugin_files::CHUNK_BYTES as u64 / 2)
                    as usize
            ];
            file.read_exact(&mut bytes).map_err(|e| e.to_string())?;
            assert_snapshot(db, root, request, id, &snapshot)?;
            let next = offset + bytes.len() as u64;
            Ok(
                json!({"data":crate::plugin_files::encode_chunk(&bytes),"nextOffset":next,"eof":next==snapshot.size}),
            )
        }
        Action::Archive { offset, length, .. } => {
            if *length <= INLINE_BYTES as u64 {
                return Err("会话普通原行必须内联".into());
            }
            let directory = library_resources::directory(root, &request.source);
            let check = || assert_snapshot(db, root, request, id, &snapshot);
            let manifest =
                files::import_range(&directory, &snapshot.path, *offset, *length, &check)?;
            library_resources::remember_checked(
                db,
                &library_resources::ResourceScope {
                    expected_database_name: request.scope.database.clone(),
                    expected_generation: request.scope.generation.clone(),
                    expected_source_id: Some(request.source.clone()),
                },
                &request.source,
                &manifest,
                &files::file_path(&directory, &manifest),
                true,
                |tx| assert_snapshot(tx, root, request, id, &snapshot),
            )?;
            Ok(json!(format!("tau-resource:{}", manifest.root_hash)))
        }
        Action::Commit { records, .. } => {
            if records.len() > 64
                || records
                    .iter()
                    .map(|item| item.material.len())
                    .sum::<usize>()
                    > RECORD_PAGE_BYTES
            {
                return Err("PDF 对话记录提交超过分页预算".into());
            }
            let tx = crate::database::capture::transaction_with_behavior(
                db,
                TransactionBehavior::Immediate,
            )
            .map_err(|e| e.to_string())?;
            assert_snapshot(&tx, root, request, id, &snapshot)?;
            let legacy_source = request.capture.is_none().then_some(request.source.as_str());
            let mut prepared = 0;
            for item in records {
                let record = validate_record(&tx, id, item, legacy_source)?;
                for target in record.parent.iter().chain(record.links.values()) {
                    let raw: String = tx.query_row("SELECT material FROM chat_session_records WHERE id=?1 AND session_id=?2", params![target,id], |r|r.get(0)).map_err(|_|"PDF 对话缺少同会话历史引用")?;
                    let parent: Record = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
                    if parent.kind != "entry"
                        || parent.session != *id
                        || hash(raw.as_bytes()) != *target
                    {
                        return Err("PDF 对话历史引用拥有者无效".into());
                    }
                }
                let known: Option<(String, String)> = tx
                    .query_row(
                        "SELECT session_id,material FROM chat_session_records WHERE id=?1",
                        [&item.id],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .optional()
                    .map_err(|e| e.to_string())?;
                if let Some((session, material)) = known {
                    if session != *id || material != item.material {
                        return Err("PDF 对话同一记录的原材料矛盾".into());
                    }
                } else {
                    tx.execute(
                        "INSERT INTO chat_session_records(id,session_id,material)VALUES(?1,?2,?3)",
                        params![item.id, id, item.material],
                    )
                    .map_err(|e| e.to_string())?;
                    prepared += 1;
                }
            }
            tx.commit().map_err(|e| e.to_string())?;
            Ok(json!({"prepared":prepared}))
        }
        _ => unreachable!(),
    }
}
