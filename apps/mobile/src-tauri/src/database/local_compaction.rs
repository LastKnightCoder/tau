//! 本机物理编码与共用引擎的 packet-storage / document-storage 对应。
use flate2::{read::ZlibDecoder, write::ZlibEncoder, Compression};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use std::collections::BTreeMap;
type Pending = BTreeMap<Vec<u8>, Vec<u8>>;
use sha2::{Digest, Sha256};
use std::io::{Read, Write};

const INVALID: &str = "REPLICA_STORAGE_DAMAGED: 本机压缩原件校验失败，原材料保留";
const PACKET: &[u8] = b"\xffTP\x01";
const DOCUMENT: &[u8] = b"\xff\xff\xff\xff\xff\xff\xff\xff\xff\xffTD\x01";
const MAX_STATE: usize = 8 * 1024 * 1024;
const BLOCK: usize = 65536;
const MIN: usize = 8192;
const MAX_PACKET: usize = 16 * 1024 * 1024;

fn inflate(input: &[u8], limit: usize) -> Result<Vec<u8>, String> {
    let mut output = Vec::new();
    let mut stream = ZlibDecoder::new(input);
    (&mut stream)
        .take(limit as u64 + 1)
        .read_to_end(&mut output)
        .map_err(|_| INVALID)?;
    if output.len() > limit || stream.total_in() != input.len() as u64 {
        return Err(INVALID.into());
    }
    Ok(output)
}
fn deflate(input: &[u8]) -> Result<Vec<u8>, String> {
    let mut stream = ZlibEncoder::new(Vec::new(), Compression::new(3));
    stream.write_all(input).map_err(|_| INVALID)?;
    stream.finish().map_err(|_| INVALID.into())
}

pub(crate) fn document(input: Vec<u8>) -> Result<Vec<u8>, String> {
    let Some(body) = input.strip_prefix(DOCUMENT) else {
        return Ok(input);
    };
    if body.len() <= 36 || input.len() > MAX_STATE {
        return Err(INVALID.into());
    }
    let size = u32::from_be_bytes(body[..4].try_into().map_err(|_| INVALID)?) as usize;
    if size == 0 || size > MAX_STATE {
        return Err(INVALID.into());
    }
    let raw = inflate(&body[36..], size)?;
    if raw.len() != size || Sha256::digest(&raw)[..] != body[4..36] {
        return Err(INVALID.into());
    }
    Ok(raw)
}
fn stored_document(raw: &[u8]) -> Result<Option<Vec<u8>>, String> {
    if !(512..=MAX_STATE).contains(&raw.len()) {
        return Ok(None);
    }
    let compressed = deflate(raw)?;
    if compressed.len() + DOCUMENT.len() + 36 >= raw.len() {
        return Ok(None);
    }
    let mut stored = DOCUMENT.to_vec();
    stored.extend((raw.len() as u32).to_be_bytes());
    stored.extend(Sha256::digest(raw));
    stored.extend(compressed);
    if document(stored.clone())? != raw {
        return Err(INVALID.into());
    }
    Ok(Some(stored))
}

pub(super) fn packet(db: &Connection, input: Vec<u8>) -> Result<Vec<u8>, String> {
    restore_packet(db, input, &Pending::new())
}
fn restore_packet(db: &Connection, input: Vec<u8>, pending: &Pending) -> Result<Vec<u8>, String> {
    if !input.starts_with(PACKET) {
        return Ok(input);
    }
    if input.len() < 76
        || !(input.len() - 44).is_multiple_of(32)
        || !input[4..12].iter().all(u8::is_ascii_digit)
    {
        return Err(INVALID.into());
    }
    let size = std::str::from_utf8(&input[4..12])
        .map_err(|_| INVALID)?
        .parse::<usize>()
        .map_err(|_| INVALID)?;
    let count = (input.len() - 44) / 32;
    if !(1..=MAX_PACKET).contains(&size) || count > size.div_ceil(MIN) || size > count * BLOCK {
        return Err(INVALID.into());
    }
    let mut raw = Vec::with_capacity(size);
    let mut query=db.prepare_cached("SELECT bytes FROM replica_payload_chunks WHERE hash=?1 AND length(bytes) BETWEEN 2 AND 65537").map_err(|_|INVALID)?;
    for hash in input[44..].chunks_exact(32) {
        let chunk: Vec<u8> = match pending.get(hash) {
            Some(data) => data.clone(),
            None => query.query_row([hash], |r| r.get(0)).map_err(|_| INVALID)?,
        };
        let bytes = match chunk[0] {
            0 => chunk[1..].to_vec(),
            1 => inflate(&chunk[1..], BLOCK)?,
            _ => return Err(INVALID.into()),
        };
        if bytes.is_empty() || raw.len() + bytes.len() > size || Sha256::digest(&bytes)[..] != *hash
        {
            return Err(INVALID.into());
        }
        raw.extend(bytes);
    }
    if raw.len() != size || Sha256::digest(&raw)[..] != input[12..44] {
        return Err(INVALID.into());
    }
    Ok(raw)
}
fn store_packet(
    db: &Connection,
    raw: &[u8],
    gear: &[u32; 256],
    pending: &mut Pending,
) -> Result<Vec<u8>, String> {
    let mut refs = PACKET.to_vec();
    refs.extend(format!("{:08}", raw.len()).as_bytes());
    refs.extend(Sha256::digest(raw));
    let mut exists = db
        .prepare_cached("SELECT 1 FROM replica_payload_chunks WHERE hash=?1")
        .map_err(|_| INVALID)?;
    let mut rolling = 0u32;
    let mut start = 0;
    for (i, &byte) in raw.iter().enumerate() {
        rolling = (rolling << 1).wrapping_add(gear[byte as usize]);
        let size = i + 1 - start;
        if i + 1 < raw.len() && size < BLOCK && (size < MIN || rolling & 16383 != 0) {
            continue;
        }
        let part = &raw[start..=i];
        start = i + 1;
        let hash = Sha256::digest(part);
        refs.extend_from_slice(&hash);
        if !pending.contains_key(&hash[..]) && !exists.exists([&hash[..]]).map_err(|_| INVALID)? {
            let compressed = deflate(part)?;
            let mut stored = Vec::with_capacity(part.len() + 1);
            if compressed.len() < part.len() {
                stored.push(1);
                stored.extend(compressed)
            } else {
                stored.push(0);
                stored.extend(part)
            }
            pending.insert(hash.to_vec(), stored);
        }
    }
    if restore_packet(db, refs.clone(), pending)? != raw {
        return Err(INVALID.into());
    }
    Ok(refs)
}

fn compact_identity(db: &Connection) -> Result<(), String> {
    let schema = include_str!("../../../../../packages/db-schema/schema/main/54_replication.sql");
    let (_, tail) = schema
        .split_once("CREATE TABLE IF NOT EXISTS replica_identity ")
        .ok_or(INVALID)?;
    let (columns, _) = tail.split_once(';').ok_or(INVALID)?;
    let definition = format!("CREATE TABLE replica_identity {columns}");
    let known:bool=db.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='replica_identity' AND sql=?1) AND NOT EXISTS(SELECT 1 FROM sqlite_schema WHERE tbl_name='replica_identity' AND type<>'table' AND sql IS NOT NULL)",[format!("{definition} WITHOUT ROWID")],|row|row.get(0)).map_err(|e|e.to_string())?;
    if !known || db.prepare("SELECT 1 FROM sqlite_schema s,pragma_foreign_key_list(s.name) f WHERE s.type='table' AND f.[table]='replica_identity' COLLATE NOCASE LIMIT 1").and_then(|mut stmt|stmt.exists([])).map_err(|e|e.to_string())? {return Ok(())}
    db.execute_batch(&format!("CREATE TEMP TABLE tau_identity_copy AS SELECT * FROM main.replica_identity;
 DROP TABLE main.replica_identity;
 {definition};
 INSERT INTO main.replica_identity SELECT * FROM temp.tau_identity_copy;
 DROP TABLE temp.tau_identity_copy;
 UPDATE replica_capture_state SET schema_cookie=(SELECT schema_version FROM pragma_schema_version) WHERE id='main';")).map_err(|e|e.to_string())
}

const CURSOR: &str = "replica:compression-cursor-v1";

fn cursor(db: &Connection) -> Result<Option<String>, String> {
    db.query_row(
        "SELECT value FROM schema_meta WHERE key=?1",
        [CURSOR],
        |row| row.get(0),
    )
    .optional()
    .map_err(|e| e.to_string())
}
pub(super) fn safe(db: &Connection) -> Result<bool, String> {
    db.query_row("SELECT EXISTS(SELECT 1 FROM replica_install_context WHERE id='main' AND active=0)
 AND NOT EXISTS(SELECT 1 FROM replica_capture_batches) AND NOT EXISTS(SELECT 1 FROM replica_capture_parts)
 AND NOT EXISTS(SELECT 1 FROM content_document_intents)
 AND NOT EXISTS(SELECT 1 FROM schema_meta WHERE key='replica:metadata-pack')
 AND NOT EXISTS(SELECT 1 FROM replica_capture_state WHERE schema_cookie<>(SELECT schema_version FROM pragma_schema_version))
 AND NOT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='trigger' AND tbl_name IN ('replica_events','replica_inbox','replica_payload_chunks','content_document_states') AND name<>'content_document_state_established')",[],|row|row.get(0)).map_err(|e|e.to_string())
}
fn version(db: &Connection) -> Result<i64, String> {
    db.pragma_query_value(None, "data_version", |r| r.get(0))
        .map_err(|e| e.to_string())
}

pub(super) fn compact_payloads(
    db: &Connection,
    revision: i64,
    cancelled: impl Fn() -> bool,
    progress: impl Fn(usize),
) -> Result<(), String> {
    if db.is_autocommit() || !safe(db)? || !super::replica_reference_storage::completed(db)? {
        return Err(INVALID.into());
    }
    if let Some(raw) = cursor(db)? {
        let parts = raw
            .split(':')
            .map(str::parse::<u64>)
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| INVALID)?;
        if !matches!(parts.as_slice(), [0..=4, _, _]) {
            return Err(INVALID.into());
        }
    }
    db.execute("DELETE FROM schema_meta WHERE key=?1", [CURSOR])
        .map_err(|e| e.to_string())?;
    let mut count = 0;
    loop {
        let result = batch(db, revision, false, &cancelled)?;
        count += 1;
        if count % 8 == 1 || result == "idle" {
            progress(count)
        }
        match result {
            "idle" => return Ok(()),
            "more" => (),
            _ => return Err(INVALID.into()),
        }
    }
}

fn batch(
    db: &Connection,
    revision: i64,
    idle: bool,
    cancelled: impl Fn() -> bool,
) -> Result<&'static str, String> {
    let start = version(db)?;
    let before = cursor(db)?;
    let (stage, mut after, watermark) = match &before {
        None => (0, 0, revision),
        Some(text) => {
            let parts = text
                .split(':')
                .map(str::parse::<i64>)
                .collect::<Result<Vec<_>, _>>()
                .map_err(|_| INVALID)?;
            match parts.as_slice() {
                [4, _, mark]
                    if super::replica_metadata_pack::resume_reclaim(db, *mark == revision)? =>
                {
                    (3, 0, *mark)
                }
                [4, _, mark] if *mark == revision => return Ok("done"),
                [4, _, mark] => {
                    let last: i64 = db
                        .query_row(
                            "SELECT updated_at FROM schema_meta WHERE key=?1",
                            [CURSOR],
                            |row| row.get(0),
                        )
                        .map_err(|e| e.to_string())?;
                    if (0..120000)
                        .contains(&chrono::Utc::now().timestamp_millis().saturating_sub(last))
                        && revision.saturating_sub(*mark) < 32
                    {
                        return Ok("done");
                    }
                    (0, 0, revision)
                }
                [phase @ 0..=3, pos, mark] if *pos >= 0 && *mark >= 0 => (*phase, *pos, *mark),
                _ => return Err(INVALID.into()),
            }
        }
    };
    if cancelled() || !safe(db)? {
        return Ok("defer");
    }
    let stale = || -> Result<bool, String> {
        Ok(cancelled() || version(db)? != start || cursor(db)? != before)
    };
    if stage == 3 {
        if !idle {
            return Ok("idle");
        }
        let epoch = activity();
        let tx = rusqlite::Transaction::new_unchecked(db, TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        if stale()? || !safe(&tx)? {
            return Ok("defer");
        }
        compact_identity(&tx)?;
        if cancelled() {
            return Ok("defer");
        }
        tx.commit().map_err(|e| e.to_string())?;
        if cancelled() || !safe(db)? {
            return Ok("defer");
        }
        let result = super::replica_metadata_pack::compact_idle(db, epoch)?;
        if result != "done" {
            return Ok(result);
        }
        db.execute(
            "UPDATE schema_meta SET value=?1,updated_at=?2 WHERE key=?3 AND value=?4",
            params![
                format!("4:0:{watermark}"),
                chrono::Utc::now().timestamp_millis(),
                CURSOR,
                before
            ],
        )
        .map_err(|e| e.to_string())?;
        return Ok("done");
    }
    let (table, column, key, filter) = match stage {
        0 => ("replica_events", "payload", "id", "equivocated=0"),
        1 => (
            "replica_inbox",
            "payload",
            "encoding_id",
            "status='known' AND event_id IS NOT NULL",
        ),
        _ => ("content_document_states", "state", "state_hash", "1"),
    };
    let predicate = if stage == 2 {
        "length(state) BETWEEN 512 AND 8388608 AND substr(state,1,13)<>x'ffffffffffffffffffff544401'"
    } else {
        "length(payload) BETWEEN 4096 AND 16777216 AND substr(payload,1,1)=x'7b'"
    };
    let mut select=db.prepare(&format!("SELECT rowid,{column},{key} FROM {table} WHERE rowid>?1 AND {filter} AND {predicate} ORDER BY rowid LIMIT 1")).map_err(|e|e.to_string())?;
    static GEAR: std::sync::OnceLock<[u32; 256]> = std::sync::OnceLock::new();
    let gear = GEAR.get_or_init(|| {
        std::array::from_fn(|i| {
            let h = Sha256::digest([i as u8]);
            u32::from_be_bytes([h[0], h[1], h[2], h[3]])
        })
    });
    let mut pending = Pending::new();
    let mut updates = Vec::new();
    let mut bytes = 0;
    let mut finished = false;
    for _ in 0..32 {
        if cancelled() {
            return Ok("defer");
        }
        let row: Option<(i64, Vec<u8>, String)> = select
            .query_row([after], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .optional()
            .map_err(|e| e.to_string())?;
        let Some((pos, raw, identity)) = row else {
            finished = true;
            break;
        };
        if bytes > 0 && bytes + raw.len() > 512 * 1024 {
            break;
        }
        after = pos;
        bytes += raw.len();
        if stage != 0 && format!("{:x}", Sha256::digest(&raw)) != identity {
            return Err(INVALID.into());
        }
        let stored = if stage == 2 {
            stored_document(&raw)?
        } else {
            Some(store_packet(db, &raw, gear, &mut pending)?)
        };
        if let Some(stored) = stored {
            updates.push((pos, raw, identity, stored))
        }
        if bytes >= 512 * 1024 {
            break;
        }
    }
    drop(select);
    if stale()? {
        return Ok("defer");
    }
    // 手动操作由外层事务统一核验与回滚，单批接口仍独立提交。
    let own = db
        .is_autocommit()
        .then(|| rusqlite::Transaction::new_unchecked(db, TransactionBehavior::Immediate))
        .transpose()
        .map_err(|e| e.to_string())?;
    let tx = own.as_deref().unwrap_or(db);
    if stale()? || !safe(tx)? {
        return Ok("defer");
    }
    {
        let mut insert = tx
            .prepare("INSERT INTO replica_payload_chunks(hash,bytes) VALUES(?1,?2)")
            .map_err(|e| e.to_string())?;
        for (hash, chunk) in pending {
            insert
                .execute(params![hash, chunk])
                .map_err(|e| e.to_string())?;
        }
        let mut update=tx.prepare(&format!("UPDATE {table} SET {column}=?1 WHERE rowid=?2 AND {key}=?3 AND {column}=?4 AND {filter}")).map_err(|e|e.to_string())?;
        for (pos, raw, identity, stored) in updates {
            if cancelled() {
                return Ok("defer");
            }
            if update
                .execute(params![stored, pos, identity, raw])
                .map_err(|e| e.to_string())?
                != 1
            {
                return Err(INVALID.into());
            }
        }
    }
    let phase = if finished {
        after = 0;
        stage + 1
    } else {
        stage
    };
    tx.execute("INSERT INTO schema_meta(key,value,updated_at) VALUES(?1,?2,?3) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",params![CURSOR,format!("{phase}:{after}:{watermark}"),chrono::Utc::now().timestamp_millis()]).map_err(|e|e.to_string())?;
    if cancelled() {
        return Ok("defer");
    }
    if let Some(tx) = own {
        tx.commit().map_err(|e| e.to_string())?;
    }
    Ok(if phase == 3 { "idle" } else { "more" })
}

use std::sync::atomic::{AtomicU64, Ordering};
static ACTIVITY: AtomicU64 = AtomicU64::new(0);
pub(super) fn activity() -> u64 {
    ACTIVITY.load(Ordering::Acquire)
}
pub(super) fn yield_to_foreground() {
    ACTIVITY.fetch_add(1, Ordering::AcqRel);
}

#[derive(serde::Deserialize)]
pub struct Request {
    scope: super::capture_exchange::CaptureScope,
    idle: bool,
    cancel: bool,
}

#[tauri::command]
pub async fn replica_compact_batch(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    payload: Request,
) -> Result<&'static str, String> {
    crate::plugin_transport::window_allowed(&window)?;
    if payload.cancel {
        yield_to_foreground();
        return Ok("defer");
    }
    let epoch = activity();
    tauri::async_runtime::spawn_blocking(move || run_batch(app, payload, epoch))
        .await
        .map_err(|_| "REPLICA_COMPACTION_INTERRUPTED".to_string())?
}

fn run_batch(app: tauri::AppHandle, payload: Request, epoch: u64) -> Result<&'static str, String> {
    let name = &payload.scope.database;
    let root = crate::setting::resolve_maintenance_root(&app)?;
    let _lease = super::replica_library_lock::acquire(&root, name)?;
    if activity() != epoch
        || crate::setting::get_active_database_name(&crate::setting::load_or_init_setting(&app)?)
            != *name
        || super::replica_snapshot::pages::receiving(name)
    {
        return Ok("defer");
    }
    let path = crate::setting::resolve_database_path_at(&root, name)?;
    let mut db = Connection::open_with_flags(
        path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE | rusqlite::OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )
    .map_err(|e| e.to_string())?;
    db.busy_timeout(std::time::Duration::ZERO)
        .map_err(|e| e.to_string())?;
    db.execute_batch("PRAGMA foreign_keys=ON")
        .map_err(|e| e.to_string())?;
    let revision:Option<i64>=db.query_row("SELECT revision FROM replica_state WHERE id='main' AND materialized IN (CAST('replica-rows-v3' AS BLOB), CAST('replica-rows-v3-archive-v1' AS BLOB))
        AND EXISTS(SELECT 1 FROM sqlite_schema WHERE name='replica_payload_chunks')",[],|row|row.get(0)).optional().map_err(|e|e.to_string())?;
    let Some(revision) = revision else {
        return Ok("defer");
    };
    if !super::replica_reference_storage::completed(&db)? || !safe(&db)? {
        return Ok("defer");
    }
    super::replica_exchange::validate_state(&db, &payload.scope)?;
    let idle = payload.idle
        && match cursor(&db)?.as_deref() {
            Some(v) if v.starts_with("4:") => {
                super::replica_metadata_pack::resume_reclaim(&db, v == format!("4:0:{revision}"))?
            }
            Some(v) => v.starts_with("3:"),
            None => false,
        };
    let _guard = if idle {
        let Some(guard) = super::schema::try_idle(name) else {
            return Ok("defer");
        };
        db.progress_handler(2000, Some(move || activity() != epoch))
            .map_err(|e| e.to_string())?;
        Some(guard)
    } else {
        None
    };
    let result = batch(&db, revision, idle, || activity() != epoch);
    if idle && result.is_err() {
        db.progress_handler(0, None::<fn() -> bool>)
            .map_err(|e| e.to_string())?;
        super::replica_metadata_pack::pack(&db, false)?;
    }
    if activity() != epoch {
        Ok("defer")
    } else {
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn invalid_document_preserves_previous_batches_and_retry_resumes() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(include_str!(
            "../../../../../packages/db-schema/schema/main/54_replication.sql"
        ))
        .unwrap();
        db.execute_batch("CREATE TABLE schema_meta(key TEXT PRIMARY KEY,value TEXT,updated_at INTEGER);CREATE TABLE content_document_intents(id INTEGER);CREATE TABLE content_document_states(content_id INTEGER PRIMARY KEY,state BLOB,state_hash TEXT);").unwrap();
        let raw = format!("{{\"body\":\"{}\"}}", "abc".repeat(25000)).into_bytes();
        db.execute(
            "INSERT INTO replica_events VALUES('a#1','a',1,1,?1,0)",
            [&raw],
        )
        .unwrap();
        db.execute(
            "INSERT INTO content_document_states VALUES(1,?1,'invalid')",
            [&raw],
        )
        .unwrap();
        assert_eq!(batch(&db, 1, false, || true).unwrap(), "defer");
        assert!(cursor(&db).unwrap().is_none());
        assert_eq!(batch(&db, 1, false, || false).unwrap(), "more");
        assert_eq!(batch(&db, 1, false, || false).unwrap(), "more");
        let progress = cursor(&db).unwrap();
        assert!(batch(&db, 1, false, || false).is_err());
        assert_eq!(cursor(&db).unwrap(), progress);
        let payload = || {
            db.query_row("SELECT payload FROM replica_events", [], |r| {
                r.get::<_, Vec<u8>>(0)
            })
            .unwrap()
        };
        assert_eq!(packet(&db, payload()).unwrap(), raw);
        db.execute(
            "UPDATE content_document_states SET state_hash=?1",
            [format!("{:x}", Sha256::digest(&raw))],
        )
        .unwrap();
        assert_eq!(batch(&db, 1, false, || false).unwrap(), "idle");
        assert_eq!(batch(&db, 1, false, || false).unwrap(), "idle");
        let state = db
            .query_row("SELECT state FROM content_document_states", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(document(state).unwrap(), raw);
        assert_eq!(packet(&db, payload()).unwrap(), raw);
        db.execute("DELETE FROM replica_payload_chunks", [])
            .unwrap();
        assert!(packet(&db, payload()).is_err());
    }
}
