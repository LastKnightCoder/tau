use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContentPreparationPagePayload {
    pub expected_database_name: String,
    pub expected_generation: String,
    pub after: i64,
    pub limit: usize,
    pub pending_only: bool,
    #[serde(default)]
    resource_content_ids: Vec<i64>,
    #[serde(default)]
    waiting_resources: std::collections::HashMap<String, String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContentPreparationPage {
    pub content_ids: Vec<i64>,
    history: Vec<SavedHistoryHead>,
    pub after: i64,
    pub has_more: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total: Option<i64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SavedHistoryHead {
    content_id: i64,
    create_time: i64,
    library_source_id: String,
    document_id: String,
    revision: String,
    state_hash: String,
    resource_target: Option<String>,
    resource_arrived: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContentCacheConfirmation {
    pub expected_database_name: String,
    pub expected_generation: String,
    pub content_id: i64,
    pub expected_created_at: i64,
    pub expected_source_id: String,
    pub expected_document_id: String,
    pub expected_revision: String,
    pub expected_state_hash: String,
    pub cache_id: String,
    pub cache_revision: String,
}

fn source(conn: &Connection, generation: &str) -> Result<Option<String>, String> {
    if generation.is_empty()
        || super::migrator::get_meta(conn, "local_generation")?.as_deref() != Some(generation)
    {
        return Err("DATABASE_REPLACED: 正文准备上下文已失效".into());
    }
    let id = conn
        .query_row(
            "SELECT source_id FROM library_identity WHERE id=1",
            [],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(|e| format!("CONTENT_SOURCE_CONFLICT: {e}"))?;
    if id.as_deref().is_some_and(|value| value.trim().is_empty()) {
        return Err("CONTENT_SOURCE_CONFLICT: 资料库来源无效".into());
    }
    Ok(id)
}

pub(super) fn scope(conn: &Connection, generation: &str) -> Result<String, String> {
    source(conn, generation)?.ok_or_else(|| "CONTENT_SOURCE_CONFLICT: 资料库来源缺失".into())
}

pub(super) fn scan_scope(conn: &Connection, generation: &str) -> Result<Option<String>, String> {
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    if let Some(id) = source(&tx, generation)? {
        return Ok(Some(id));
    }
    // 纯本地库可以先有待办、后有正文。扫描不能创建来源，也不能把已丢失的来源视为空库。
    let established: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM contents)
                 OR EXISTS(SELECT 1 FROM content_documents)
                 OR EXISTS(SELECT 1 FROM entity_identities)
                 OR EXISTS(SELECT 1 FROM content_history_versions)
                 OR EXISTS(SELECT 1 FROM content_document_intents)
                 OR EXISTS(SELECT 1 FROM schema_meta WHERE key='replica_registration_generation'
                                                          OR key GLOB 'replica:*')",
            [],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    if established || super::replica_registration::has_replica_material(&tx)? {
        return Err("CONTENT_SOURCE_CONFLICT: 已有资料缺少来源身份，原输入已保留".into());
    }
    Ok(None)
}

pub(super) fn receipt_matches(
    conn: &Connection,
    payload: &ContentCacheConfirmation,
) -> Result<bool, String> {
    if scope(conn, &payload.expected_generation)? != payload.expected_source_id
        || payload.cache_id
            != format!(
                "local:{}:{}:{}",
                payload.expected_source_id,
                payload.expected_document_id,
                payload.expected_generation
            )
    {
        return Ok(false);
    }
    let found = conn
        .query_row(
            "SELECT 1 FROM content_document_cache_receipts r
         JOIN content_documents d ON d.content_id=r.content_id
         JOIN contents c ON c.id=d.content_id
         JOIN content_document_states s ON s.content_id=d.content_id
         WHERE r.content_id=?1 AND r.cache_id=?2 AND r.cache_revision=?3 AND r.state_hash=?4
         AND s.state_hash=r.state_hash AND s.projection_revision=?5 AND d.revision=?5
         AND c.create_time=?6 AND d.document_id=?7
         AND NOT EXISTS(SELECT 1 FROM content_document_intents i WHERE i.content_id=d.content_id)
         AND NOT EXISTS(SELECT 1 FROM collaboration_bindings b WHERE b.content_id=d.content_id)",
            params![
                payload.content_id,
                payload.cache_id,
                payload.cache_revision,
                payload.expected_state_hash,
                payload.expected_revision,
                payload.expected_created_at,
                payload.expected_document_id
            ],
            |_| Ok(()),
        )
        .optional()
        .map_err(|e| e.to_string())?
        .is_some();
    if !found {
        return Ok(false);
    }
    let state = super::content_state::read_current(
        conn,
        &super::content_state::ReadContentStatePayload {
            content_id: payload.content_id,
            expected_database_name: payload.expected_database_name.clone(),
            expected_generation: payload.expected_generation.clone(),
            expected_source_id: payload.expected_source_id.clone(),
            expected_document_id: payload.expected_document_id.clone(),
            expected_revision: payload.expected_revision.clone(),
        },
    )?;
    Ok(
        matches!(state, Some(super::content_state::ContentStateReadResponse::Checkpoint(state))
        if state.hash == payload.expected_state_hash && state.intents.is_empty()),
    )
}

// 只复用同一连接、同一提交水位上从头核对过的空队列。续页和指定资源必须重新读。
pub(super) fn read_current_page(
    conn: &mut super::main_connection::MainConnection,
    payload: &ContentPreparationPagePayload,
) -> Result<ContentPreparationPage, String> {
    static EMPTY: std::sync::Mutex<Option<(String, i64)>> = std::sync::Mutex::new(None);
    let generation = super::schema::database_generation(conn)?;
    let token = |db: &Connection| -> Result<(String, i64), String> {
        let temp = db
            .query_row("PRAGMA temp.schema_version", [], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        Ok((super::replica_commit::token(db)?, temp))
    };
    let before = (payload.pending_only
        && payload.after == 0
        && (1..=64).contains(&payload.limit)
        && payload.resource_content_ids.is_empty()
        && payload.waiting_resources.is_empty()
        && generation == payload.expected_generation
        && conn.is_autocommit())
    .then(|| token(conn))
    .transpose()?;
    if let Some(key) = &before {
        if EMPTY.lock().is_ok_and(|saved| saved.as_ref() == Some(key)) {
            return Ok(ContentPreparationPage {
                content_ids: vec![],
                history: vec![],
                after: 0,
                has_more: false,
                total: None,
            });
        }
    }
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let result = read_page(&tx, payload)?;
    tx.commit().map_err(|e| e.to_string())?;
    if let Some(key) = before {
        if result.content_ids.is_empty() && token(conn)? == key {
            if let Ok(mut saved) = EMPTY.lock() {
                *saved = Some(key);
            }
        }
    }
    Ok(result)
}

pub(super) fn read_page(
    conn: &Connection,
    payload: &ContentPreparationPagePayload,
) -> Result<ContentPreparationPage, String> {
    if payload.after < 0
        || payload.limit == 0
        || payload.limit > 64
        || payload.resource_content_ids.len() > payload.limit
        || (!payload.resource_content_ids.is_empty()
            && (!payload.pending_only || payload.after != 0))
        || payload
            .resource_content_ids
            .iter()
            .any(|id| !(1..=9_007_199_254_740_991).contains(id))
        || payload.waiting_resources.len() > 256
        || payload
            .waiting_resources
            .values()
            .any(|id| id.len() != 64 || !id.bytes().all(|b| b.is_ascii_hexdigit()))
    {
        return Err("CONTENT_PREPARATION_INVALID: 正文准备分页超过预算".into());
    }
    if super::schema::database_generation(conn)? != payload.expected_generation {
        return Err("DATABASE_REPLACED: 正文准备上下文已失效".into());
    }
    let mut cursor = rusqlite::types::Value::Integer(payload.after);
    let sql = if payload.pending_only {
        let pending = if !payload.resource_content_ids.is_empty() {
            // 收尾只重查本轮已保存的正文，不能启动全库发现。
            cursor = rusqlite::types::Value::Text(
                serde_json::json!(payload.resource_content_ids).to_string(),
            );
            "SELECT DISTINCT value AS content_id FROM json_each(?1)
             WHERE NOT EXISTS(SELECT 1 FROM collaboration_bindings b WHERE b.content_id=value)
             ORDER BY content_id LIMIT ?2"
        } else {
            "SELECT content_id FROM (SELECT DISTINCT i.content_id FROM content_document_intents i
         WHERE i.content_id>?1 AND NOT EXISTS(SELECT 1 FROM collaboration_bindings b WHERE b.content_id=i.content_id)
         UNION SELECT d.content_id FROM content_documents d LEFT JOIN content_document_states s USING(content_id)
         WHERE d.content_id>?1 AND d.state_established=0 AND s.content_id IS NULL
         AND NOT EXISTS(SELECT 1 FROM collaboration_bindings b WHERE b.content_id=d.content_id)
         AND EXISTS(SELECT 1 FROM replica_capture_state r, json_each(r.configuration,'$.tables') t
           WHERE r.id='main' AND t.value='content_document_states'
           AND json_extract(r.configuration,'$.sourceId')=(SELECT source_id FROM library_identity WHERE id=1)
           AND json_extract(r.configuration,'$.generation')=(SELECT value FROM schema_meta WHERE key='local_generation'))
         UNION SELECT d.content_id FROM content_documents d JOIN content_document_states s USING(content_id) LEFT JOIN content_document_history_receipts h USING(content_id)
         WHERE d.content_id>?1 AND s.projection_revision=d.revision AND h.state_hash IS NOT s.state_hash
         AND (h.content_id IS NOT NULL
              OR EXISTS(SELECT 1 FROM content_document_cache_receipts cr WHERE cr.content_id=d.content_id)
              OR NOT EXISTS(SELECT 1 FROM replica_capture_state WHERE id='main'))
         AND NOT EXISTS(SELECT 1 FROM collaboration_bindings b WHERE b.content_id=d.content_id)
         UNION SELECT d.content_id FROM content_documents d JOIN content_history_versions v ON v.document_id=d.document_id LEFT JOIN content_history_resources r ON r.version_id=v.id
         WHERE d.content_id>?1 AND r.version_id IS NULL AND NOT EXISTS(SELECT 1 FROM collaboration_bindings b WHERE b.content_id=d.content_id))
         ORDER BY content_id LIMIT ?2"
        };
        format!("WITH pending AS ({pending})
         SELECT p.content_id,c.create_time,l.source_id,d.document_id,d.revision,s.state_hash,
           h.state_hash IS s.state_hash
         FROM pending p LEFT JOIN contents c ON c.id=p.content_id
         LEFT JOIN content_documents d ON d.content_id=p.content_id
         LEFT JOIN library_identity l ON l.id=1
         LEFT JOIN content_document_states s ON s.content_id=p.content_id AND s.projection_revision=d.revision
           AND NOT EXISTS(SELECT 1 FROM content_document_intents i WHERE i.content_id=p.content_id)
         LEFT JOIN content_document_history_receipts h ON h.content_id=p.content_id
         ORDER BY p.content_id")
    } else {
        "SELECT c.id FROM contents c WHERE c.id>?1
         AND NOT EXISTS(SELECT 1 FROM collaboration_bindings b WHERE b.content_id=c.id)
         ORDER BY c.id LIMIT ?2"
            .to_owned()
    };
    let mut statement = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let mut history = Vec::new();
    let mut ids = statement
        .query_map(params![cursor, payload.limit + 1], |row| {
            let content_id: i64 = row.get(0)?;
            if payload.pending_only {
                if let (Some(library_source_id), Some(state_hash)) = (
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, Option<String>>(5)?,
                ) {
                    let document_id: String = row.get(3)?;
                    let resource_target = if row.get::<_, bool>(6)? {
                        crate::history_resources::next_resource_target(conn, &document_id)?
                            .map(|(_, target)| target)
                    } else {
                        None
                    };
                    history.push(SavedHistoryHead {
                        content_id,
                        create_time: row.get(1)?,
                        library_source_id,
                        document_id,
                        revision: row.get(4)?,
                        state_hash,
                        resource_arrived: match payload
                            .waiting_resources
                            .get(&content_id.to_string())
                        {
                            Some(id) => conn.query_row(
                                "SELECT EXISTS(SELECT 1 FROM resource_blobs WHERE id=?1)",
                                [id],
                                |row| row.get(0),
                            )?,
                            None => false,
                        },
                        resource_target,
                    });
                }
            }
            Ok(content_id)
        })
        .map_err(|e| e.to_string())?
        .collect::<rusqlite::Result<Vec<i64>>>()
        .map_err(|e| e.to_string())?;
    let has_more = ids.len() > payload.limit;
    ids.truncate(payload.limit);
    if let Some(after) = ids.last() {
        history.retain(|head| head.content_id <= *after);
    }
    let total = if !payload.pending_only && payload.after == 0 {
        Some(
            conn.query_row(
                "SELECT count(*) FROM contents c WHERE c.id>0
             AND NOT EXISTS(SELECT 1 FROM collaboration_bindings b WHERE b.content_id=c.id)",
                [],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?,
        )
    } else {
        None
    };
    Ok(ContentPreparationPage {
        total,
        history,
        after: ids.last().copied().unwrap_or(payload.after),
        content_ids: ids,
        has_more,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn database() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.pragma_update(None, "foreign_keys", true).unwrap();
        db.execute_batch(include_str!(
            "../../../../../packages/db-schema/schema/main.sql"
        ))
        .unwrap();
        db.execute(
            "INSERT INTO library_identity VALUES(1,'source','base',NULL,1)",
            [],
        )
        .unwrap();
        for id in [7, 11, 27] {
            db.execute("INSERT INTO contents(id,create_time,update_time,content,count,ref_count) VALUES(?1,1,1,'[]',0,1)", [id]).unwrap();
            db.execute("INSERT INTO content_documents(content_id,document_id,format_version,contract_ids,revision) VALUES(?1,?2,4,'[]','original')", params![id,format!("doc-{id}")]).unwrap();
            for suffix in [1, 2] {
                db.execute("INSERT INTO content_document_intents(intent_id,content_id,base_hash,kind,payload) VALUES(?1,?2,?3,'title','{\"before\":\"\",\"after\":\"new\"}')", params![format!("{id:016x}{suffix:016x}"),id,format!("initial:[\"source\",\"doc-{id}\"]")]).unwrap();
            }
        }
        db
    }

    fn payload(db: &Connection) -> ContentPreparationPagePayload {
        ContentPreparationPagePayload {
            expected_database_name: "library".into(),
            expected_generation: super::super::schema::database_generation(db).unwrap(),
            after: 0,
            limit: 1,
            pending_only: true,
            resource_content_ids: Vec::new(),
            waiting_resources: Default::default(),
        }
    }

    fn enable_capture(db: &mut Connection, generation: &str) {
        super::super::capture::configure(
            db,
            &super::super::capture::CaptureConfiguration {
                source_id: "source".into(),
                generation: generation.to_owned(),
                epoch: "background".into(),
                actor: "mobile".into(),
                profile_hash: "a".repeat(64),
                tables: vec![
                    "content_document_states".into(),
                    "content_documents".into(),
                    "contents".into(),
                ],
            },
        )
        .unwrap();
    }

    #[test]
    fn scanning_before_first_registration_does_not_create_or_cache_a_source() {
        let db = Connection::open_in_memory().unwrap();
        super::super::migrator::ensure_main_schema(&db).unwrap();
        let generation = payload(&db).expected_generation;
        // 旧版仅建待办的本地库没有正文身份，缓存扫描不能反复报来源冲突。
        db.execute_batch(
            "INSERT INTO todo_group(id,title,create_time,update_time) VALUES(91,'group',1,1);
             INSERT INTO todo_item(group_id,title,create_time,update_time) VALUES(91,'kept',1,1);",
        )
        .unwrap();
        assert!(scan_scope(&db, "other")
            .unwrap_err()
            .starts_with("DATABASE_REPLACED"));
        assert_eq!(scan_scope(&db, &generation).unwrap(), None);
        assert!(scope(&db, &generation)
            .unwrap_err()
            .starts_with("CONTENT_SOURCE_CONFLICT"));

        super::super::replica_registration::prepare_registration(&db, &generation).unwrap();
        let registered = scope(&db, &generation).unwrap();
        assert_eq!(scan_scope(&db, &generation).unwrap(), Some(registered));
    }

    #[test]
    fn missing_source_cannot_hide_existing_documents_or_unconfirmed_input() {
        let db = database();
        let generation = payload(&db).expected_generation;
        db.execute("DELETE FROM library_identity", []).unwrap();
        assert!(scan_scope(&db, &generation)
            .unwrap_err()
            .starts_with("CONTENT_SOURCE_CONFLICT"));

        let pending = Connection::open_in_memory().unwrap();
        super::super::migrator::ensure_main_schema(&pending).unwrap();
        let generation = payload(&pending).expected_generation;
        pending.execute("INSERT INTO replica_inbox(encoding_id,payload,status) VALUES('original',X'CAFE','received')", []).unwrap();
        assert!(scan_scope(&pending, &generation)
            .unwrap_err()
            .starts_with("CONTENT_SOURCE_CONFLICT"));
        let bytes: Vec<u8> = pending
            .query_row(
                "SELECT payload FROM replica_inbox WHERE encoding_id='original'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(bytes, [0xca, 0xfe]);
    }

    #[test]
    fn newly_created_closed_content_is_discovered_without_an_edit_intent() {
        let mut db = database();
        let id = super::super::todo::create_content_in(
            &mut db,
            serde_json::from_value(serde_json::json!({
                "content": [], "contracts": {}, "count": 0
            }))
            .unwrap(),
            "library",
        )
        .unwrap();
        assert!(!db.query_row(
            "SELECT EXISTS(SELECT 1 FROM content_document_states WHERE content_id=?1) OR EXISTS(SELECT 1 FROM content_document_intents WHERE content_id=?1)",
            [id], |row| row.get::<_,bool>(0),
        ).unwrap());
        let mut request = payload(&db);
        request.limit = 64;
        assert!(!read_page(&db, &request).unwrap().content_ids.contains(&id));
        enable_capture(&mut db, &request.expected_generation);
        let page = read_page(&db, &request).unwrap();
        assert!(
            page.content_ids.contains(&id),
            "closed native producer was omitted from background preparation"
        );

        db.execute("INSERT INTO collaboration_bindings(content_id,content_created_at,server_url,document_id) SELECT id,create_time,'http://shared','room' FROM contents WHERE id=?1", [id]).unwrap();
        assert!(!read_page(&db, &request).unwrap().content_ids.contains(&id));
        db.execute(
            "DELETE FROM collaboration_bindings WHERE content_id=?1",
            [id],
        )
        .unwrap();
        db.execute(
            "UPDATE content_documents SET state_established=1 WHERE content_id=?1",
            [id],
        )
        .unwrap();
        assert!(!read_page(&db, &request).unwrap().content_ids.contains(&id));
    }

    #[test]
    fn empty_queue_never_hides_a_new_intent_or_a_different_generation() {
        let mut db = super::super::main_connection::MainConnection::new(database());
        let mut request = payload(&db);
        db.execute_batch("DELETE FROM content_document_intents")
            .unwrap();
        for _ in 0..2 {
            assert!(read_current_page(&mut db, &request)
                .unwrap()
                .content_ids
                .is_empty());
        }
        request.expected_generation.push('x');
        assert!(read_current_page(&mut db, &request)
            .unwrap_err()
            .contains("DATABASE_REPLACED"));
        request.expected_generation.pop();
        db.execute_batch(r#"INSERT INTO content_document_intents(intent_id,content_id,base_hash,kind,payload)
            VALUES('12345678123456781234567812345678',7,'initial:["source","doc-7"]','title','{"before":"","after":"new"}')"#).unwrap();
        assert_eq!(
            read_current_page(&mut db, &request).unwrap().content_ids,
            [7]
        );
    }

    #[test]
    fn pages_unique_documents_and_retry_sweep_retains_unfinished_intents() {
        let db = database();
        let mut request = payload(&db);
        let first = read_page(&db, &request).unwrap();
        assert_eq!(first.content_ids, [7]);
        assert!(first.has_more);
        request.after = first.after;
        db.execute("DELETE FROM contents WHERE id=11", []).unwrap();
        let last = read_page(&db, &request).unwrap();
        assert_eq!(last.content_ids, [27]);
        assert!(!last.has_more);
        request.after = last.after;
        assert!(read_page(&db, &request).unwrap().content_ids.is_empty());
        request.after = 0;
        assert_eq!(read_page(&db, &request).unwrap().content_ids, [7]);
    }

    #[test]
    fn stale_generation_and_unbounded_requests_are_rejected() {
        let db = database();
        let mut request = payload(&db);
        request.expected_generation = "old".into();
        assert!(read_page(&db, &request)
            .unwrap_err()
            .contains("DATABASE_REPLACED"));
        for limit in [0, 65] {
            request.limit = limit;
            assert!(read_page(&db, &request)
                .unwrap_err()
                .contains("CONTENT_PREPARATION_INVALID"));
        }
    }

    #[test]
    fn full_scan_covers_uninitialized_content_but_excludes_shared_authority() {
        let db = database();
        db.execute("INSERT INTO contents(id,create_time,update_time,content,count,ref_count) VALUES(42,1,1,'[]',0,1)", []).unwrap();
        db.execute("INSERT INTO collaboration_bindings(content_id,content_created_at,server_url,document_id) VALUES(11,1,'http://shared','room')", []).unwrap();
        let mut request = payload(&db);
        request.limit = 64;
        assert_eq!(read_page(&db, &request).unwrap().content_ids, [7, 27]);
        request.pending_only = false;
        let all = read_page(&db, &request).unwrap();
        assert_eq!(all.content_ids, [7, 27, 42]);
        request.limit = 1;
        let first = read_page(&db, &request).unwrap();
        assert_eq!(first.total, Some(all.content_ids.len() as i64));
    }

    #[test]
    fn saved_heads_waiting_for_history_remain_in_the_bounded_preparation_sweep() {
        let mut db = database();
        db.execute_batch("DELETE FROM content_document_intents;
          INSERT INTO content_document_states(content_id,projection_revision,state_hash,state) VALUES(7,'original','saved-7',x'01'),(11,'original','saved-11',x'01'),(27,'original','saved-27',x'01');
          INSERT INTO content_document_history_receipts VALUES(7,'older-7'),(11,'saved-11');").unwrap();
        let mut request = payload(&db);
        let first = read_page(&db, &request).unwrap();
        assert_eq!(first.content_ids, [7]);
        assert!(first.has_more);
        request.after = first.after;
        assert_eq!(read_page(&db, &request).unwrap().content_ids, [27]);

        db.execute(
            "UPDATE content_document_history_receipts SET state_hash='saved-7' WHERE content_id=7",
            [],
        )
        .unwrap();
        request.after = 0;
        assert_eq!(read_page(&db, &request).unwrap().content_ids, [27]);
        db.execute("INSERT INTO collaboration_bindings(content_id,content_created_at,server_url,document_id) VALUES(27,1,'http://shared','room')", []).unwrap();
        assert!(read_page(&db, &request).unwrap().content_ids.is_empty());
        db.execute(
            "UPDATE content_document_states SET state_hash='newer-11' WHERE content_id=11",
            [],
        )
        .unwrap();
        assert_eq!(read_page(&db, &request).unwrap().content_ids, [11]);

        // 进程重启后，已保存但历史回执过期的正文仍需由前端补齐缓存前缀证明。
        enable_capture(&mut db, &request.expected_generation);
        assert_eq!(read_page(&db, &request).unwrap().content_ids, [11]);
    }

    #[test]
    fn archived_resource_gaps_remain_discoverable_after_body_intents_are_confirmed() {
        let db = database();
        db.execute_batch("DELETE FROM content_document_intents;
          INSERT INTO content_history_versions(id,document_id,sequence,version_key,previous_id,target_id,checkpoint,metadata,state,retired) VALUES('[\"doc-7\",\"base\"]','doc-7',0,'base',NULL,NULL,1,'{\"kind\":\"baseline\"}',x'01',0);").unwrap();
        let mut request = payload(&db);
        assert_eq!(read_page(&db, &request).unwrap().content_ids, [7]);
        db.execute_batch("INSERT INTO content_document_states(content_id,projection_revision,state_hash,state) VALUES(7,'original','saved',x'01');
          INSERT INTO content_document_history_receipts VALUES(7,'saved');").unwrap();
        let target = || {
            read_page(&db, &request).unwrap().history[0]
                .resource_target
                .clone()
                .unwrap()
        };
        let live = target();
        db.execute("UPDATE content_history_versions SET retired=1", [])
            .unwrap();
        let retired = target();
        assert_ne!(live, retired);
        db.execute("UPDATE content_history_versions SET state=NULL", [])
            .unwrap();
        assert_ne!(retired, target());
        let missing = "b".repeat(64);
        request
            .waiting_resources
            .insert("7".into(), missing.clone());
        assert!(!read_page(&db, &request).unwrap().history[0].resource_arrived);
        db.execute(
            "INSERT INTO resource_blobs VALUES(?1,json_object('rootHash',?1))",
            [missing],
        )
        .unwrap();
        request.resource_content_ids = vec![7];
        assert!(read_page(&db, &request).unwrap().history[0].resource_arrived);
        request.resource_content_ids = vec![11];
        assert_eq!(read_page(&db, &request).unwrap().content_ids, [11]);
        request.resource_content_ids.clear();
        db.execute(
            "UPDATE content_document_history_receipts SET state_hash='older'",
            [],
        )
        .unwrap();
        assert!(read_page(&db, &request).unwrap().history[0]
            .resource_target
            .is_none());
        db.execute_batch("UPDATE content_document_history_receipts SET state_hash='saved';
          INSERT INTO content_document_intents(intent_id,content_id,base_hash,kind,payload) VALUES('12345678901234567890123456789012',7,'saved','title','{}');").unwrap();
        assert!(read_page(&db, &request).unwrap().history.is_empty());
        db.execute("DELETE FROM content_document_intents", [])
            .unwrap();
        db.execute(
            "INSERT INTO content_history_resources VALUES('[\"doc-7\",\"base\"]','{}')",
            [],
        )
        .unwrap();
        let changes = db.total_changes();
        assert!(read_page(&db, &request).unwrap().content_ids.is_empty());
        assert_eq!(db.total_changes(), changes);
    }
}
