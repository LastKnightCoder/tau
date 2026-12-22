use super::{cache_revision, session_id, session_store, CACHE_WRITE_LOCK};
use crate::database::{self, ContentCacheConfirmation};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tauri::AppHandle;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalCachePreparationPayload {
    pub expected_database_name: String,
    pub expected_generation: String,
    pub after: String,
    pub limit: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalCachePreparationEntry {
    cache_id: String,
    content_id: i64,
    library_source_id: String,
    document_id: String,
    created_at: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalCachePreparationPage {
    entries: Vec<LocalCachePreparationEntry>,
    after: String,
    has_more: bool,
}

impl LocalCachePreparationPayload {
    fn validate(&self, cursor_limit: usize) -> Result<(), String> {
        if !(1..=64).contains(&self.limit) || self.after.len() > cursor_limit {
            return Err("CONTENT_PREPARATION_INVALID: 缓存准备分页超过预算".into());
        }
        Ok(())
    }

    fn empty_page(self, cursor_limit: usize) -> Result<LocalCachePreparationPage, String> {
        self.validate(cursor_limit)?;
        Ok(LocalCachePreparationPage {
            entries: Vec::new(),
            after: self.after,
            has_more: false,
        })
    }
}

#[tauri::command]
pub async fn collab_local_cache_preparation_page(
    app: AppHandle,
    payload: LocalCachePreparationPayload,
) -> Result<LocalCachePreparationPage, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let Some(source) = database::content_preparation_scope(
            &app,
            &payload.expected_database_name,
            &payload.expected_generation,
        )?
        else {
            return payload.empty_page(256);
        };
        // 主库作用域检查先释放连接，再进入缓存锁，避免两个持久存储互相等待。
        let _lock = CACHE_WRITE_LOCK.lock().map_err(|_| "缓存保存锁不可用")?;
        read_page(&session_store(&app)?, &payload, &source)
    })
    .await
    .map_err(|_| "CONTENT_PREPARATION_FAILED: 本机缓存准备分页读取中断".to_owned())?
}

pub(super) fn read_page(
    conn: &Connection,
    payload: &LocalCachePreparationPayload,
    source: &str,
) -> Result<LocalCachePreparationPage, String> {
    payload.validate(256)?;
    let mut query = conn.prepare(
        "WITH local AS (
           SELECT id,CASE WHEN json_valid(metadata) THEN metadata ELSE '{}' END AS m FROM sessions
           WHERE id>?1 AND length(CAST(id AS BLOB)) BETWEEN 1 AND 256
         ) SELECT id,json_extract(m,'$.source.contentId'),json_extract(m,'$.source.contentDocumentId'),json_extract(m,'$.source.contentCreatedAt')
         FROM local WHERE json_extract(m,'$.mode')='local'
         AND json_extract(m,'$.source.databaseName')=?2 AND json_extract(m,'$.source.librarySourceId')=?3
         AND coalesce(json_extract(m,'$.source.generation'),?4)=?4
         AND json_type(m,'$.source.contentId')='integer' AND json_extract(m,'$.source.contentId') BETWEEN 1 AND 9007199254740991
         AND json_type(m,'$.source.contentCreatedAt')='integer'
         AND json_type(m,'$.source.contentDocumentId')='text' AND length(json_extract(m,'$.source.contentDocumentId'))>0
         AND (json_extract(m,'$.pending')=1
           OR EXISTS(SELECT 1 FROM input_drafts d WHERE d.document_id=local.id AND d.applied=0)
           OR EXISTS(SELECT 1 FROM document_drafts d WHERE d.document_id=local.id AND d.applied=0))
         ORDER BY id LIMIT ?5",
    ).map_err(|e|e.to_string())?;
    let mut entries = query
        .query_map(
            params![
                payload.after,
                payload.expected_database_name,
                source,
                payload.expected_generation,
                payload.limit + 1
            ],
            |row| {
                Ok(LocalCachePreparationEntry {
                    cache_id: row.get(0)?,
                    content_id: row.get(1)?,
                    library_source_id: source.into(),
                    document_id: row.get(2)?,
                    created_at: row.get(3)?,
                })
            },
        )
        .map_err(|e| e.to_string())?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|e| e.to_string())?;
    let has_more = entries.len() > payload.limit;
    entries.truncate(payload.limit);
    Ok(LocalCachePreparationPage {
        after: entries
            .last()
            .map(|entry| entry.cache_id.clone())
            .unwrap_or_else(|| payload.after.clone()),
        entries,
        has_more,
    })
}

#[derive(Debug)]
struct RecoveryCandidate {
    record: String,
    document: String,
    birth: i64,
}
fn recovery_candidates(
    conn: &Connection,
    source: &str,
    payload: &LocalCachePreparationPayload,
) -> Result<(Vec<RecoveryCandidate>, bool), String> {
    payload.validate(64)?;
    let mut query=conn.prepare("SELECT s.record_id,s.document_id,s.created_at FROM cache_recovery_sources s JOIN cache_recovery_batches b ON b.id=s.batch_id WHERE s.library_source_id=?1 AND s.record_id>?2 AND b.status='pending' ORDER BY s.record_id LIMIT ?3").map_err(|e|e.to_string())?;
    let mut rows = query
        .query_map(params![source, payload.after, payload.limit + 1], |row| {
            Ok(RecoveryCandidate {
                record: row.get(0)?,
                document: row.get(1)?,
                birth: row.get(2)?,
            })
        })
        .map_err(|e| e.to_string())?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|e| e.to_string())?;
    let has_more = rows.len() > payload.limit;
    rows.truncate(payload.limit);
    Ok((rows, has_more))
}
fn resolve_recovery_page(
    main: &Connection,
    payload: &LocalCachePreparationPayload,
    source: &str,
    rows: Vec<RecoveryCandidate>,
    has_more: bool,
) -> Result<LocalCachePreparationPage, String> {
    if database::history_generation(main)? != payload.expected_generation {
        return Err("DATABASE_REPLACED: 原件发现上下文已失效".into());
    }
    let current: String = main
        .query_row(
            "SELECT source_id FROM library_identity WHERE id=1",
            [],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    if current != source {
        return Err("CONTENT_SOURCE_CONFLICT: 原件发现资料库已变化".into());
    }
    let after = rows
        .last()
        .map(|row| row.record.clone())
        .unwrap_or_else(|| payload.after.clone());
    let mut entries = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut query = main
        .prepare(include_str!(
            "../../../../../packages/db-schema/schema/collaboration-recovery-target.sql"
        ))
        .map_err(|e| e.to_string())?;
    for row in rows {
        let content: Option<i64> = query
            .query_row(params![row.document, row.birth, source], |record| {
                record.get(0)
            })
            .optional()
            .map_err(|e| e.to_string())?;
        if let Some(content_id) = content {
            if content_id <= 0 || content_id > 9007199254740991 || !seen.insert(content_id) {
                continue;
            }
            entries.push(LocalCachePreparationEntry {
                cache_id: format!(
                    "local:{}:{}:{}",
                    source, row.document, payload.expected_generation
                ),
                content_id,
                library_source_id: source.into(),
                document_id: row.document,
                created_at: row.birth,
            });
        }
    }
    Ok(LocalCachePreparationPage {
        entries,
        after,
        has_more,
    })
}
#[cfg(test)]
pub(super) fn recovery_page(
    cache: &Connection,
    main: &Connection,
    payload: &LocalCachePreparationPayload,
) -> Result<LocalCachePreparationPage, String> {
    let source: String = main
        .query_row(
            "SELECT source_id FROM library_identity WHERE id=1",
            [],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    let (rows, has_more) = recovery_candidates(cache, &source, payload)?;
    resolve_recovery_page(main, payload, &source, rows, has_more)
}
#[tauri::command]
pub async fn collab_local_recovery_preparation_page(
    app: AppHandle,
    payload: LocalCachePreparationPayload,
) -> Result<LocalCachePreparationPage, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let Some(source) = database::content_preparation_scope(
            &app,
            &payload.expected_database_name,
            &payload.expected_generation,
        )?
        else {
            return payload.empty_page(64);
        };
        let (rows, has_more) = {
            let _lock = CACHE_WRITE_LOCK.lock().map_err(|_| "缓存保存锁不可用")?;
            recovery_candidates(&session_store(&app)?, &source, &payload)?
        };
        let mut main = database::open_active_database(&app)?;
        if main.database_name() != payload.expected_database_name {
            return Err("DATABASE_REPLACED: 原件发现资料库已切换".into());
        }
        let tx = main.transaction().map_err(|e| e.to_string())?;
        let page = resolve_recovery_page(&tx, &payload, &source, rows, has_more)?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(page)
    })
    .await
    .map_err(|_| "CONTENT_PREPARATION_FAILED: 本机缓存准备分页读取中断".to_owned())?
}

#[tauri::command]
pub fn collab_cache_confirm_prepared(
    app: AppHandle,
    payload: ContentCacheConfirmation,
) -> Result<bool, String> {
    session_id(&payload.cache_id)?;
    if !database::content_cache_receipt_matches(&app, &payload)? {
        return Ok(false);
    }
    let _lock = CACHE_WRITE_LOCK.lock().map_err(|_| "缓存保存锁不可用")?;
    confirm_cache(&mut session_store(&app)?, &payload)
}

pub(crate) fn confirm_cache(
    conn: &mut Connection,
    payload: &ContentCacheConfirmation,
) -> Result<bool, String> {
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let row = tx
        .query_row(
            "SELECT metadata,state,state_hash FROM sessions WHERE id=?1",
            [&payload.cache_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Vec<u8>>(1)?,
                    row.get::<_, Option<String>>(2)?,
                ))
            },
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let Some((raw, state, hash)) = row else {
        return Ok(false);
    };
    if cache_revision(&tx, &payload.cache_id)? != payload.cache_revision {
        return Ok(false);
    }
    if hash.as_deref() != Some(format!("{:x}", Sha256::digest(&state)).as_str()) {
        return Err("COLLAB_CACHE_CORRUPT: 本机快照校验失败，原文件已保留".into());
    }
    let mut query = tx
        .prepare("SELECT state,hash FROM updates WHERE document_id=?1")
        .map_err(|e| e.to_string())?;
    let updates = query
        .query_map([&payload.cache_id], |row| {
            Ok((row.get::<_, Vec<u8>>(0)?, row.get::<_, Option<String>>(1)?))
        })
        .map_err(|e| e.to_string())?;
    for update in updates {
        let (bytes, hash) = update.map_err(|e| e.to_string())?;
        if hash.as_deref() != Some(format!("{:x}", Sha256::digest(&bytes)).as_str()) {
            return Err("COLLAB_CACHE_CORRUPT: 本机增量校验失败，原文件已保留".into());
        }
    }
    drop(query);
    let metadata: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    let binding = &metadata["source"];
    if metadata["mode"] != "local"
        || metadata["id"] != payload.cache_id
        || binding["databaseName"] != payload.expected_database_name
        || binding["librarySourceId"] != payload.expected_source_id
        || binding["contentDocumentId"] != payload.expected_document_id
        || binding["contentId"].as_i64() != Some(payload.content_id)
        || binding["contentCreatedAt"].as_i64() != Some(payload.expected_created_at)
        || binding
            .get("generation")
            .is_some_and(|generation| generation != &payload.expected_generation)
    {
        return Ok(false);
    }
    let drafts: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM input_drafts WHERE document_id=?1 AND applied=0 UNION ALL SELECT 1 FROM document_drafts WHERE document_id=?1 AND applied=0)",
        [&payload.cache_id], |row|row.get(0),
    ).map_err(|e|e.to_string())?;
    if drafts {
        return Ok(false);
    }
    if metadata["pending"] != false {
        tx.execute(
            "UPDATE sessions SET metadata=json_set(metadata,'$.pending',json('false')) WHERE id=?1",
            [&payload.cache_id],
        )
        .map_err(|e| e.to_string())?;
    }
    let revision = cache_revision(&tx, &payload.cache_id)?;
    tx.execute("INSERT INTO settings(key,value)VALUES(?1,?2) ON CONFLICT(key)DO UPDATE SET value=excluded.value WHERE value<>excluded.value",params![format!("history-cache-prefix:{}",payload.cache_id),serde_json::json!([revision,payload.expected_state_hash]).to_string()]).map_err(|e|e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn database() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(include_str!(
            "../../../../../packages/db-schema/schema/collaboration.sql"
        ))
        .unwrap();
        db
    }

    fn insert(db: &Connection, document: &str, content: i64, pending: bool) -> String {
        let id = format!("local:source:{document}:generation");
        let metadata = json!({"id":id,"mode":"local","pending":pending,"baselineId":"original","epoch":0,
            "resourcePaths":{"asset":"retained/path"},"unknown":{"retained":true},
            "source":{"databaseName":"library","librarySourceId":"source","contentDocumentId":document,
                "contentId":content,"contentCreatedAt":1,"generation":"generation","projectionRevision":"old"}});
        db.execute(
            "INSERT INTO sessions VALUES(?1,?2,?3,?4)",
            params![
                id,
                metadata.to_string(),
                b"snapshot",
                format!("{:x}", Sha256::digest(b"snapshot"))
            ],
        )
        .unwrap();
        db.execute(
            "INSERT INTO updates(document_id,state,hash) VALUES(?1,?2,?3)",
            params![id, b"update", format!("{:x}", Sha256::digest(b"update"))],
        )
        .unwrap();
        id
    }

    fn confirmation(db: &Connection, id: &str) -> ContentCacheConfirmation {
        ContentCacheConfirmation {
            expected_database_name: "library".into(),
            expected_generation: "generation".into(),
            content_id: 7,
            expected_created_at: 1,
            expected_source_id: "source".into(),
            expected_document_id: "document".into(),
            expected_revision: "committed".into(),
            expected_state_hash: "main-checkpoint".into(),
            cache_id: id.into(),
            cache_revision: cache_revision(db, id).unwrap(),
        }
    }

    fn page(after: &str) -> LocalCachePreparationPayload {
        LocalCachePreparationPayload {
            expected_database_name: "library".into(),
            expected_generation: "generation".into(),
            after: after.into(),
            limit: 1,
        }
    }

    fn draft(db: &Connection, id: &str, kind: &str) {
        if kind == "input" {
            db.execute("INSERT INTO input_drafts VALUES('source',?1,'another-baseline',9,'view','node','text','draft','rev',2,0,1)",[id]).unwrap();
        } else {
            db.execute("INSERT INTO document_drafts VALUES('view','source',?1,'another-baseline',9,X'CAFE','retained',2,0)",[id]).unwrap();
        }
    }

    #[test]
    fn discovery_pages_cache_only_work_and_unapplied_drafts_without_touching_invalid_rows() {
        let db = database();
        let a = insert(&db, "a", 7, true);
        let b = insert(&db, "b", 8, false);
        let c = insert(&db, "c", 9, false);
        let clean = insert(&db, "clean", 10, false);
        draft(&db, &b, "input");
        draft(&db, &c, "document");
        db.execute(
            "INSERT INTO sessions VALUES('broken','{broken',X'FF','bad')",
            [],
        )
        .unwrap();
        let other = insert(&db, "elsewhere", 11, true);
        db.execute("UPDATE sessions SET metadata=json_set(metadata,'$.source.databaseName','other') WHERE id=?1",[other]).unwrap();
        let shared = insert(&db, "shared", 12, true);
        db.execute(
            "UPDATE sessions SET metadata=json_set(metadata,'$.mode','shared') WHERE id=?1",
            [shared],
        )
        .unwrap();
        let mut request = page("");
        let mut found = Vec::new();
        loop {
            let result = read_page(&db, &request, "source").unwrap();
            found.extend(result.entries.into_iter().map(|entry| entry.cache_id));
            if !result.has_more {
                break;
            }
            request.after = result.after;
        }
        assert_eq!(found, vec![a, b, c]);
        assert!(!found.contains(&clean));
        assert_eq!(
            db.query_row(
                "SELECT metadata FROM sessions WHERE id='broken'",
                [],
                |row| row.get::<_, String>(0)
            )
            .unwrap(),
            "{broken"
        );
        for limit in [0, 65] {
            request.limit = limit;
            assert!(read_page(&db, &request, "source")
                .unwrap_err()
                .contains("CONTENT_PREPARATION_INVALID"));
        }
    }

    #[test]
    fn invalid_cached_identity_does_not_prevent_paging_to_later_documents() {
        let db = database();
        let malformed = insert(&db, "a\nbad", 7, true);
        let oversized = insert(&db, &"b".repeat(300), 8, true);
        let valid = insert(&db, "z-valid", 9, true);
        let first = read_page(&db, &page(""), "source").unwrap();
        assert_eq!(first.entries[0].cache_id, malformed);
        assert!(first.has_more);
        let second = read_page(&db, &page(&first.after), "source").unwrap();
        assert_eq!(second.entries[0].cache_id, valid);
        assert!(!second.has_more);
        assert!(db
            .query_row("SELECT 1 FROM sessions WHERE id=?1", [oversized], |row| row
                .get::<_, i64>(0))
            .is_ok());
    }

    #[test]
    fn confirmed_prefix_only_clears_hint_preserving_snapshot_updates_and_resource_metadata() {
        let mut db = database();
        let id = insert(&db, "document", 7, true);
        let proof = confirmation(&db, &id);
        let before = super::super::read_cache(&mut db, &id).unwrap();
        db.execute(
            "INSERT INTO resources VALUES('asset',?1,'name','mime','path',0)",
            [&id],
        )
        .unwrap();
        assert!(confirm_cache(&mut db, &proof).unwrap());
        let after = super::super::read_cache(&mut db, &id).unwrap();
        let mut metadata = before["metadata"].clone();
        metadata["pending"] = json!(false);
        assert_eq!(after["metadata"], metadata);
        for field in ["state", "updates", "inputDrafts"] {
            assert_eq!(before[field], after[field]);
        }
        assert_ne!(after["revision"], before["revision"]);
        assert_eq!(
            db.query_row("SELECT path FROM resources", [], |row| row
                .get::<_, String>(0))
                .unwrap(),
            "path"
        );
        assert!(!confirm_cache(&mut db, &proof).unwrap());
        let retry = confirmation(&db, &id);
        assert!(confirm_cache(&mut db, &retry).unwrap());
    }

    #[test]
    fn late_cache_updates_metadata_and_both_draft_kinds_cannot_be_confirmed_by_old_prefix() {
        for change in ["update", "metadata", "input", "document"] {
            let mut db = database();
            let id = insert(&db, "document", 7, true);
            let proof = confirmation(&db, &id);
            match change {
                "update" => {
                    db.execute(
                        "INSERT INTO updates(document_id,state,hash) VALUES(?1,?2,?3)",
                        params![id, b"late", format!("{:x}", Sha256::digest(b"late"))],
                    )
                    .unwrap();
                }
                "metadata" => {
                    db.execute("UPDATE sessions SET metadata=json_set(metadata,'$.updatedAt',2) WHERE id=?1",[&id]).unwrap();
                }
                kind => draft(&db, &id, kind),
            }
            let before = super::super::read_cache(&mut db, &id).unwrap();
            assert!(!confirm_cache(&mut db, &proof).unwrap(), "{change}");
            assert_eq!(super::super::read_cache(&mut db, &id).unwrap(), before);
            assert_eq!(
                read_page(&db, &page(""), "source").unwrap().entries.len(),
                1
            );
            for table in ["input_drafts", "document_drafts"] {
                let count: i64 = db
                    .query_row(
                        &format!("SELECT COUNT(*) FROM {table} WHERE applied=0"),
                        [],
                        |row| row.get(0),
                    )
                    .unwrap();
                assert_eq!(
                    count,
                    i64::from(
                        (change == "input" && table == "input_drafts")
                            || (change == "document" && table == "document_drafts")
                    )
                );
            }
        }
    }

    #[test]
    fn corrupt_prefix_cannot_clear_pending_even_when_recorded_revision_matches() {
        for kind in ["snapshot", "update"] {
            let mut db = database();
            let id = insert(&db, "document", 7, true);
            let proof = confirmation(&db, &id);
            let table = if kind == "snapshot" {
                "sessions"
            } else {
                "updates"
            };
            db.execute(&format!("UPDATE {table} SET state=X'FF'"), [])
                .unwrap();
            assert!(confirm_cache(&mut db, &proof)
                .unwrap_err()
                .contains("COLLAB_CACHE_CORRUPT"));
            assert!(db
                .query_row(
                    "SELECT json_extract(metadata,'$.pending') FROM sessions",
                    [],
                    |row| row.get::<_, bool>(0)
                )
                .unwrap());
            assert_eq!(
                db.query_row(&format!("SELECT state FROM {table}"), [], |row| row
                    .get::<_, Vec<u8>>(0))
                    .unwrap(),
                vec![255]
            );
        }
    }
}
