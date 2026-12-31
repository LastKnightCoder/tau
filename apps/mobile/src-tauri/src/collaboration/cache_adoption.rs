use super::{session_id, session_store, CACHE_WRITE_LOCK};
use crate::database::recovery_rows::RecoveryRowStore;
use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::AppHandle;

const PART_BYTES: usize = 16 * 1024;
const PAGE_BYTES: usize = 16 * PART_BYTES;
const DOCUMENT_BYTES: usize = 8 * 1024 * 1024;
const TABLES: [&str; 4] = ["sessions", "updates", "document_drafts", "input_drafts"];
fn corrupt(reason: impl std::fmt::Display) -> String {
    format!("CACHE_RECOVERY_CORRUPT: {reason}")
}
fn sql(error: rusqlite::Error) -> String {
    format!("CACHE_RECOVERY_STORAGE: {error}")
}
fn digest(value: &[u8]) -> String {
    format!("{:x}", Sha256::digest(value))
}
fn record_id(id: &str) -> Result<(), String> {
    if id.len() != 64
        || !id
            .bytes()
            .all(|v| v.is_ascii_digit() || (b'a'..=b'f').contains(&v))
    {
        return Err(corrupt("原件身份无效"));
    }
    Ok(())
}
#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum CacheRecoveryRead {
    Discovery {
        after: String,
        limit: usize,
    },
    Batches {
        cache_id: Option<String>,
        after: String,
    },
    Materials {
        batch_id: String,
        after: String,
        table: String,
    },
    Setting {
        batch_id: String,
        key: String,
    },
    Parts {
        batch_id: String,
        record_id: String,
        after: usize,
        key: Option<String>,
    },
    Adoptions {
        cache_id: Option<String>,
        source_key: String,
        baseline_id: String,
        epoch: i64,
        after: String,
    },
    AdoptionParts {
        id: String,
        offset: usize,
    },
    AdoptionMaterials {
        id: String,
        after: String,
    },
    Pending {
        document_id: Option<String>,
    },
    InputSequence {
        document_id: String,
        baseline_id: String,
        epoch: i64,
        view: String,
        node: String,
        field: String,
    },
}

#[tauri::command]
pub fn collab_cache_recovery_read(
    app: AppHandle,
    window: tauri::WebviewWindow,
    payload: CacheRecoveryRead,
) -> Result<Value, String> {
    crate::plugin_transport::window_allowed(&window)?;
    let _lock = CACHE_WRITE_LOCK.lock().map_err(|_| "缓存保存锁不可用")?;
    read(&session_store(&app)?, payload)
}

fn page(mut entries: Vec<Value>, after: &str, key: &str, limit: usize) -> Value {
    let has_more = entries.len() > limit;
    entries.truncate(limit);
    json!({"after":entries.last().and_then(|v|v[key].as_str()).unwrap_or(after),"entries":entries,"hasMore":has_more})
}
fn materials(conn: &Connection, batch: &str, after: &str, table: &str) -> Result<Value, String> {
    session_id(batch)?;
    let position = if after.is_empty() {
        -1
    } else {
        after.parse::<i64>().map_err(|_| corrupt("原件游标无效"))?
    };
    let mut query=conn.prepare("SELECT r.id,r.component_id,r.table_name,r.source_id,r.reason_code,r.byte_length,r.part_count,m.position
      FROM cache_recovery_members m JOIN recovery_records r ON r.id=m.record_id
      WHERE m.batch_id=?1 AND m.position>?2 AND r.table_name=?3 ORDER BY m.position LIMIT 17").map_err(sql)?;
    let entries=query.query_map(params![batch,position,table],|row|Ok(json!({"id":row.get::<_,String>(0)?,"batchId":row.get::<_,String>(1)?,"table":row.get::<_,String>(2)?,"source":row.get::<_,String>(3)?,"reason":row.get::<_,String>(4)?,"bytes":row.get::<_,i64>(5)?,"parts":row.get::<_,i64>(6)?,"position":row.get::<_,i64>(7)?.to_string()}))).map_err(sql)?.collect::<rusqlite::Result<Vec<_>>>().map_err(sql)?;
    Ok(page(entries, after, "position", 16))
}
fn material(conn: &Connection, batch: &str, id: &str) -> Result<(String, String), String> {
    session_id(batch)?;
    record_id(id)?;
    conn.query_row("SELECT r.table_name,r.source_id FROM cache_recovery_members m JOIN recovery_records r ON r.id=m.record_id WHERE m.batch_id=?1 AND m.record_id=?2 AND r.component_id=m.batch_id",params![batch,id],|row|Ok((row.get(0)?,row.get(1)?))).optional().map_err(sql)?.ok_or(corrupt("原件不属于该批次"))
}
fn material_error(reason: String) -> String {
    if reason.starts_with("RECOVERY_STORAGE:") {
        reason
    } else {
        corrupt(reason)
    }
}

pub(super) fn read(conn: &Connection, payload: CacheRecoveryRead) -> Result<Value, String> {
    match payload {
        CacheRecoveryRead::Discovery{after,limit} => super::cache_discovery::unindexed(conn,&after,limit),
        CacheRecoveryRead::InputSequence{document_id,baseline_id,epoch,view,node,field} => {
            for value in [&document_id,&baseline_id,&view,&node,&field] {session_id(value).map_err(corrupt)?;}
            if epoch<0 {return Err(corrupt("草稿代次无效"));}
            conn.query_row("SELECT sequence FROM input_drafts WHERE document_id=?1 AND baseline_id=?2 AND epoch=?3 AND view_id=?4 AND node_id=?5 AND field=?6",params![document_id,baseline_id,epoch,view,node,field],|row|row.get::<_,i64>(0)).optional().map(|value|json!(value.map(|v|v.to_string()))).map_err(sql)
        },
        CacheRecoveryRead::Pending{document_id}=>conn.query_row("SELECT EXISTS(SELECT 1 FROM cache_recovery_batches WHERE status='pending') OR EXISTS(SELECT 1 FROM cache_recovery_adoptions) OR EXISTS(SELECT 1 FROM input_drafts WHERE document_id=?1 AND applied=0) OR EXISTS(SELECT 1 FROM document_drafts WHERE document_id=?1 AND applied=0)",[document_id],|row|row.get::<_,bool>(0)).map(|value|json!(value)).map_err(sql),
        CacheRecoveryRead::Batches{after,cache_id}=>{
            if after.len()>256{return Err(corrupt("批次游标过大"));}
            let pending:bool=conn.query_row("SELECT EXISTS(SELECT 1 FROM cache_recovery_batches WHERE status='pending')",[],|row|row.get(0)).map_err(sql)?;
            if !pending {return Ok(json!({"entries":[],"after":after,"hasMore":false}));}
            let mut query=conn.prepare("SELECT r.id,b.id,b.scope_kind,r.source_id,r.reason_code,r.byte_length,r.part_count,b.document_id FROM cache_recovery_members m JOIN recovery_records r ON r.id=m.record_id JOIN cache_recovery_batches b ON b.id=m.batch_id WHERE b.status='pending' AND r.table_name='sessions' AND r.component_id=m.batch_id AND r.id>?1 ORDER BY r.id LIMIT 17").map_err(sql)?;
            let mut rows=query.query_map([&after],|row|{
                let record:String=row.get(0)?;let batch:String=row.get(1)?;
                Ok(json!({"cursor":record,"id":batch,"scope":row.get::<_,String>(2)?,"scopeId":row.get::<_,String>(7)?,"witness":{"id":record,"batchId":batch,"table":"sessions","source":row.get::<_,String>(3)?,"reason":row.get::<_,String>(4)?,"bytes":row.get::<_,i64>(5)?,"parts":row.get::<_,i64>(6)?}}))
            }).map_err(sql)?.collect::<rusqlite::Result<Vec<_>>>().map_err(sql)?;
            let more=rows.len()>16;rows.truncate(16);let cursor=rows.last().and_then(|row|row["cursor"].as_str()).unwrap_or(&after).to_owned();
            if let Some(cache_id) = cache_id {
                session_id(&cache_id).map_err(corrupt)?;
                // 发现索引可能尚未补齐。按会话原件做预筛，实际接纳仍须核对完整字节。
                let mut matching = Vec::new();
                for row in rows {
                    let source = row["witness"]["source"].as_str().ok_or(corrupt("会话来源无效"))?;
                    let id = row["cursor"].as_str().ok_or(corrupt("会话游标无效"))?;
                    let store = RecoveryRowStore::new(conn, source, &["sessions"]).map_err(material_error)?;
                    match store.peek_text(id, "id", 256) {
                        Ok(Some(value)) if value == cache_id => matching.push(row),
                        Err(reason) if reason.starts_with("RECOVERY_STORAGE:") => return Err(reason),
                        _ => {}
                    }
                }
                rows = matching;
            }
            for row in &mut rows {row.as_object_mut().unwrap().remove("cursor");}
            Ok(json!({"entries":rows,"after":cursor,"hasMore":more}))
        },
        CacheRecoveryRead::Materials{batch_id,after,table}=>{
            if !TABLES.contains(&table.as_str()){return Err(corrupt("原件类型未获准读取"));}
            materials(conn,&batch_id,&after,&table)
        },
        CacheRecoveryRead::Setting{batch_id,key}=>{
            if !key.starts_with("input-base:")||key.len()>256{return Err(corrupt("禁止读取凭据或执行设置"));}
            let mut after=String::new();
            loop {
                let page=materials(conn,&batch_id,&after,"settings")?;
                for entry in page["entries"].as_array().ok_or(corrupt("设置页无效"))?{
                    let id=entry["id"].as_str().ok_or(corrupt("设置身份无效"))?;
                    let source=entry["source"].as_str().ok_or(corrupt("设置来源无效"))?;
                    let store=RecoveryRowStore::new(conn,source,&["settings"]).map_err(material_error)?;
                    match store.peek_text(id,"key",256) {
                        Ok(Some(value)) if value==key=>{
                            store.verify(id).map_err(material_error)?;
                            return Ok(entry.clone());
                        },
                        Err(reason) if reason.starts_with("RECOVERY_STORAGE:")=>return Err(reason),
                        _=>{},
                    }
                }
                if page["hasMore"]!=true{return Ok(Value::Null);}
                after=page["after"].as_str().ok_or(corrupt("设置游标无效"))?.to_owned();
            }
        },
        CacheRecoveryRead::Parts{batch_id,record_id:id,after,key}=>{
            if after>i32::MAX as usize{return Err(corrupt("分片游标过大"));}
            let (table,source)=material(conn,&batch_id,&id)?;
            if table=="settings"{
                let key=key.filter(|key|key.starts_with("input-base:")&&key.len()<=256).ok_or(corrupt("设置读取缺少准确基准键"))?;
                let store=RecoveryRowStore::new(conn,&source,&["settings"]).map_err(material_error)?;
                if store.peek_text(&id,"key",256).map_err(material_error)?.as_deref()!=Some(&key){return Err(corrupt("设置原件归属不符"));}
            }else if !TABLES.contains(&table.as_str()){return Err(corrupt("原件类型未获准读取"));}
            let mut query=conn.prepare("SELECT p.part_index,CASE WHEN typeof(p.data)='blob' AND length(p.data)<=?4 THEN p.data END FROM recovery_record_parts p WHERE p.record_id=?1 AND p.part_index>=?2 ORDER BY p.part_index LIMIT ?3").map_err(sql)?;
            let rows=query.query_map(params![id,after,16,PART_BYTES],|row|Ok((row.get::<_,usize>(0)?,row.get::<_,Option<Vec<u8>>>(1)?))).map_err(sql)?.collect::<rusqlite::Result<Vec<_>>>().map_err(sql)?;
            let entries=rows.into_iter().enumerate().map(|(offset,(index,data))|{
                let bytes=data.ok_or(corrupt("分片不是合法长度的字节"))?;
                if index!=after+offset{return Err(corrupt("原件分片不连续"));}Ok(STANDARD.encode(bytes))
            }).collect::<Result<Vec<_>,String>>()?;
            Ok(json!(entries))
        },
        CacheRecoveryRead::Adoptions{source_key,baseline_id,epoch,after,cache_id}=>{
            if let Some(id) = &cache_id { session_id(id).map_err(corrupt)?; }
            if source_key.len()>16384||baseline_id.len()>256||after.len()>64||epoch<0{return Err(corrupt("接纳回执范围无效"));}
            let entry=conn.query_row("SELECT id,batch_id,state_hash,length(state),paths FROM cache_recovery_adoptions WHERE source_key=?1 AND baseline_id=?2 AND epoch=?3 AND id>?4 AND (?5 IS NULL OR cache_id=?5) ORDER BY id LIMIT 1",params![source_key,baseline_id,epoch,after,cache_id],|row|Ok(json!({"id":row.get::<_,String>(0)?,"batchId":row.get::<_,String>(1)?,"hash":row.get::<_,String>(2)?,"bytes":row.get::<_,i64>(3)?,"paths":row.get::<_,String>(4)?}))).optional().map_err(sql)?;
            Ok(entry.unwrap_or(Value::Null))
        },
        CacheRecoveryRead::AdoptionParts{id,offset}=>{
            record_id(&id)?;
            if offset>DOCUMENT_BYTES{return Err(corrupt("接纳回执游标过大"));}
            let bytes:Option<Vec<u8>>=conn.query_row("SELECT CASE WHEN typeof(state)='blob' AND length(state)<=?4 THEN substr(state,?2,?3) END FROM cache_recovery_adoptions WHERE id=?1",params![id,offset+1,PAGE_BYTES,DOCUMENT_BYTES],|row|row.get(0)).map_err(sql)?;
            Ok(json!(STANDARD.encode(bytes.ok_or(corrupt("接纳回执大小无效"))?)))
        },
        CacheRecoveryRead::AdoptionMaterials{id,after}=>{
            record_id(&id)?;
            if after.len()>64{return Err(corrupt("接纳成员游标过大"));}
            let mut query=conn.prepare("SELECT record_id FROM cache_recovery_adoption_materials WHERE adoption_id=?1 AND record_id>?2 ORDER BY record_id LIMIT 129").map_err(sql)?;
            let entries=query.query_map(params![id,after],|row|Ok(json!({"id":row.get::<_,String>(0)?}))).map_err(sql)?.collect::<rusqlite::Result<Vec<_>>>().map_err(sql)?;
            Ok(page(entries,&after,"id",128))
        },
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheAdoption {
    id: String,
    batch_id: String,
    source_key: String,
    baseline_id: String,
    epoch: i64,
    records: Vec<String>,
    #[serde(default)]
    pub(super) recovered_input: bool,
}
pub(super) fn source_key(metadata: &Value) -> Result<String, String> {
    let value = if metadata["mode"] == "local" {
        let source = &metadata["source"];
        if !source["librarySourceId"].is_string()
            || !source["contentDocumentId"].is_string()
            || source["contentCreatedAt"].as_i64().is_none()
        {
            return Err("CONTENT_SOURCE_CONFLICT: 恢复来源缺失".into());
        }
        json!([
            "local",
            "",
            source["librarySourceId"],
            source["contentDocumentId"],
            source["contentCreatedAt"]
        ])
    } else {
        json!([
            "shared",
            metadata["serverUrl"],
            Value::Null,
            metadata["id"],
            Value::Null
        ])
    };
    Ok(value.to_string())
}

// 同一基线可存在于多个副本，追加增量和确认草稿都要在写事务内复核活动缓存。
pub(super) fn assert_local_binding(previous: &Value, next: &Value) -> Result<(), String> {
    if previous["mode"] != "local" && next["mode"] != "local" {
        return Ok(());
    }
    let old = &previous["source"];
    let new = &next["source"];
    let mismatch = ["mode", "id"]
        .into_iter()
        .find(|&key| previous[key] != next[key])
        .or_else(|| {
            [
                "databaseName",
                "generation",
                "librarySourceId",
                "contentDocumentId",
                "contentId",
                "contentCreatedAt",
            ]
            .into_iter()
            .find(|&key| !(key == "generation" && old[key].is_null()) && old[key] != new[key])
        });
    if let Some(field) = mismatch {
        crate::logger::warn(format!("[local-content] 本机缓存来源冲突 field={field}"));
        return Err("CONTENT_SOURCE_CONFLICT: 活动缓存属于另一份资料".into());
    }
    Ok(())
}

pub(super) fn assert_binding(conn: &Connection, metadata: &Value) -> Result<(), String> {
    let previous: Option<String> = conn
        .query_row(
            "SELECT metadata FROM sessions WHERE id=?1",
            [metadata["id"].as_str()],
            |row| row.get(0),
        )
        .optional()
        .map_err(sql)?;
    if let Some(previous) = previous {
        let old: Value = serde_json::from_str(&previous).map_err(corrupt)?;
        assert_local_binding(&old, metadata)?;
        if source_key(&old)? != source_key(metadata)? {
            return Err("CONTENT_SOURCE_CONFLICT: 活动缓存属于另一份资料".into());
        }
    }
    Ok(())
}

pub(super) fn commit(
    conn: &Connection,
    metadata: &Value,
    state: &[u8],
    adoption: &CacheAdoption,
) -> Result<(), String> {
    if conn.is_autocommit() {
        return Err("接纳回执需要原缓存事务".into());
    }
    let mut records = adoption.records.clone();
    records.sort();
    records.dedup();
    if records.is_empty()
        || records.len() != adoption.records.len()
        || records.iter().any(|id| record_id(id).is_err())
        || adoption.epoch < 0
    {
        return Err(corrupt("接纳材料身份无效"));
    }
    let expected = digest(
        json!([
            adoption.batch_id,
            adoption.source_key,
            adoption.baseline_id,
            adoption.epoch,
            records
        ])
        .to_string()
        .as_bytes(),
    );
    if expected != adoption.id
        || source_key(metadata)? != adoption.source_key
        || metadata["baselineId"] != adoption.baseline_id
        || metadata["epoch"] != adoption.epoch
    {
        return Err("CONTENT_SOURCE_CONFLICT: 接纳来源或基线已变化".into());
    }
    let paths = metadata["resourcePaths"]
        .as_object()
        .map(|paths| {
            paths
                .iter()
                .map(|(key, value)| json!([key, value]))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    conn.execute("INSERT INTO cache_recovery_adoptions(id,batch_id,cache_id,source_key,baseline_id,epoch,state,state_hash,paths) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)",params![adoption.id,adoption.batch_id,metadata["id"].as_str(),adoption.source_key,adoption.baseline_id,adoption.epoch,state,digest(state),json!(paths).to_string()]).map_err(sql)?;
    for id in &records {
        if conn.execute("INSERT INTO cache_recovery_adoption_materials(adoption_id,record_id) SELECT ?1,record_id FROM cache_recovery_members WHERE batch_id=?2 AND record_id=?3",params![adoption.id,adoption.batch_id,id]).map_err(sql)?!=1{return Err(corrupt("接纳原件已变化"));}
    }
    if adoption.recovered_input {
        crate::content_history::record_cache_recovery(conn, metadata, state, &adoption.id)?;
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheAdoptionPayload {
    write: super::SessionCacheWrite,
    adoption: Option<CacheAdoption>,
    draft_revision: Option<String>,
}

pub(super) fn write_scoped(
    main: Option<&mut Connection>,
    cache: &mut Connection,
    payload: CacheAdoptionPayload,
) -> Result<String, String> {
    let metadata = &payload.write.metadata;
    if metadata["status"] != "active"
        || metadata["frozen"] == true
        || metadata["leaving"] == true
        || ![Some("owner"), Some("editor")].contains(&metadata["role"].as_str())
    {
        return Err("COLLAB_SESSION_CHANGED: 当前正文不可恢复".into());
    }
    if metadata["mode"] == "local" {
        let main = main.ok_or("CONTENT_SOURCE_CONFLICT: 本机恢复缺少当前资料库")?;
        let tx = main
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(sql)?;
        crate::database::cache_adoption_scope(&tx, metadata)?;
        super::write_cache_snapshot_with_adoption(
            cache,
            payload.write,
            payload.adoption.as_ref(),
            payload.draft_revision.as_deref(),
        )
    } else {
        super::write_cache_snapshot_with_adoption(
            cache,
            payload.write,
            payload.adoption.as_ref(),
            payload.draft_revision.as_deref(),
        )
    }
}

#[tauri::command]
pub fn collab_cache_adopt(
    app: AppHandle,
    window: tauri::WebviewWindow,
    payload: CacheAdoptionPayload,
) -> Result<String, String> {
    crate::plugin_transport::window_allowed(&window)?;
    let _lock = CACHE_WRITE_LOCK.lock().map_err(|_| "缓存保存锁不可用")?;
    let mut cache = session_store(&app)?;
    if payload.write.metadata["mode"] == "local" {
        let mut main = crate::database::open_active_database(&app)?;
        if payload.write.metadata["source"]["databaseName"] != main.database_name() {
            return Err("DATABASE_REPLACED: 正文资料库已切换".into());
        }
        write_scoped(Some(&mut main), &mut cache, payload)
    } else {
        write_scoped(None, &mut cache, payload)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn cache() -> Connection {
        let mut db = Connection::open_in_memory().unwrap();
        super::super::cache_schema::prepare(&mut db).unwrap();
        crate::content_history::prepare(&db).unwrap();
        db.pragma_update(None, "foreign_keys", true).unwrap();
        db
    }
    fn metadata() -> Value {
        json!({"id":"local:library:document:generation","mode":"local","status":"active","role":"owner","baselineId":"baseline","epoch":0,"source":{"databaseName":"library","generation":"generation","librarySourceId":"library","contentDocumentId":"document","contentId":7,"contentCreatedAt":1}})
    }
    fn main() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(include_str!(
            "../../../../../packages/db-schema/schema/main.sql"
        ))
        .unwrap();
        db.execute_batch("INSERT INTO schema_meta VALUES('local_generation','generation',1); INSERT INTO library_identity VALUES(1,'library','base',NULL,1); INSERT INTO contents(id,create_time,update_time,content) VALUES(7,1,1,'[]'); INSERT INTO content_documents(content_id,document_id,format_version,contract_ids,revision) VALUES(7,'document',2,'[]','revision');").unwrap();
        db
    }
    fn write(db: &Connection, state: &[u8]) -> super::super::SessionCacheWrite {
        serde_json::from_value(json!({"documentId":metadata()["id"],"metadata":metadata(),"resources":[],"references":[],"state":STANDARD.encode(state),"expectedRevision":super::super::cache_revision(db,metadata()["id"].as_str().unwrap()).ok()})).unwrap()
    }
    fn fixture() -> (Connection, Connection, String) {
        let mut db = cache();
        super::super::write_cache_snapshot(&mut db, write(&cache(), &[1])).unwrap();
        db.execute(
            "INSERT INTO settings VALUES('device-credentials','\"private fixture\"')",
            [],
        )
        .unwrap();
        db.execute("INSERT INTO settings VALUES('input-base:source','{\"sequence\":1,\"value\":\"基准\"}')",[]).unwrap();
        let id = metadata()["id"].as_str().unwrap().to_owned();
        super::super::discard_cache(&mut db, &id, "readmission fixture").unwrap();
        let request = write(&db, &[1]);
        super::super::write_cache_snapshot(&mut db, request).unwrap();
        let batch = db
            .query_row("SELECT id FROM cache_recovery_batches", [], |row| {
                row.get(0)
            })
            .unwrap();
        (main(), db, batch)
    }
    fn payload(db: &Connection, batch: &str) -> CacheAdoptionPayload {
        let records=db.prepare("SELECT r.id FROM recovery_records r JOIN cache_recovery_members m ON m.record_id=r.id WHERE m.batch_id=?1 AND r.table_name='sessions' ORDER BY r.id").unwrap().query_map([batch],|row|row.get::<_,String>(0)).unwrap().collect::<rusqlite::Result<Vec<_>>>().unwrap();
        let source = "[\"local\",\"\",\"library\",\"document\",1]";
        let id = digest(
            json!([batch, source, "baseline", 0, records])
                .to_string()
                .as_bytes(),
        );
        CacheAdoptionPayload {
            draft_revision: None,
            write: write(db, &[2, 3]),
            adoption: Some(CacheAdoption {
                id,
                batch_id: batch.into(),
                source_key: source.into(),
                baseline_id: "baseline".into(),
                epoch: 0,
                records,
                recovered_input: true,
            }),
        }
    }
    #[test]
    fn old_utf16_keys_are_read_without_converting_the_preserved_packet() {
        for encoding in ["UTF-16le", "UTF-16be"] {
            let mut db = Connection::open_in_memory().unwrap();
            db.pragma_update(None, "encoding", encoding).unwrap();
            db.execute_batch(
                "CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT NOT NULL,future BLOB);",
            )
            .unwrap();
            db.execute_batch(include_str!(
                "../../../../../packages/db-schema/schema/main/57_recovery_records.sql"
            ))
            .unwrap();
            db.execute(
                "INSERT INTO settings VALUES(?1,?2,zeroblob(20000))",
                params!["input-base:原基准", "{\"value\":\"多端🧭\"}"],
            )
            .unwrap();
            let tx = db.transaction().unwrap();
            let store = RecoveryRowStore::new(&tx, "source", &["settings"]).unwrap();
            let packet = store
                .capture(
                    "settings",
                    &[rusqlite::types::Value::Text("input-base:原基准".into())],
                    "legacy",
                    "batch",
                )
                .unwrap();
            assert_eq!(
                store.peek_text(&packet.id, "key", 256).unwrap(),
                Some("input-base:原基准".into())
            );
            assert_eq!(
                store.peek_text(&packet.id, "value", 1024).unwrap(),
                Some("{\"value\":\"多端🧭\"}".into())
            );
            assert!(store.peek_text(&packet.id, "key", 1).is_err());
            store.verify(&packet.id).unwrap();
        }
    }

    #[test]
    fn raw_parts_cannot_export_credentials_or_another_setting_and_obey_byte_budgets() {
        let (_main, db, batch) = fixture();
        assert!(read(
            &db,
            CacheRecoveryRead::Setting {
                batch_id: batch.clone(),
                key: "device-credentials".into()
            }
        )
        .unwrap_err()
        .contains("禁止读取"));
        let found = read(
            &db,
            CacheRecoveryRead::Setting {
                batch_id: batch.clone(),
                key: "input-base:source".into(),
            },
        )
        .unwrap();
        let id = found["id"].as_str().unwrap().to_owned();
        let keyless = read(
            &db,
            CacheRecoveryRead::Parts {
                batch_id: batch.clone(),
                record_id: id.clone(),
                after: 0,
                key: None,
            },
        );
        assert!(keyless.is_err());
        assert!(read(
            &db,
            CacheRecoveryRead::Parts {
                batch_id: batch.clone(),
                record_id: id.clone(),
                after: 0,
                key: Some("input-base:other".into())
            }
        )
        .is_err());
        let chunks = read(
            &db,
            CacheRecoveryRead::Parts {
                batch_id: batch.clone(),
                record_id: id.clone(),
                after: 0,
                key: Some("input-base:source".into()),
            },
        )
        .unwrap();
        assert!(chunks.as_array().unwrap().iter().all(|value| STANDARD
            .decode(value.as_str().unwrap())
            .unwrap()
            .len()
            <= PART_BYTES));
        db.execute(
            "UPDATE recovery_record_parts SET data=zeroblob(?2) WHERE record_id=?1",
            params![id, PART_BYTES + 1],
        )
        .unwrap();
        assert!(read(
            &db,
            CacheRecoveryRead::Parts {
                batch_id: batch,
                record_id: id,
                after: 0,
                key: Some("input-base:source".into())
            }
        )
        .unwrap_err()
        .contains("CORRUPT"));
    }
    #[test]
    fn rejoin_only_reads_batch_witnesses_and_adoptions_for_the_current_cache() {
        let (mut main, mut db, old_batch) = fixture();
        let old = payload(&db, &old_batch);
        write_scoped(Some(&mut main), &mut db, old).unwrap();
        let previous = metadata()["id"].as_str().unwrap().to_owned();
        let next = "local:library:document:fresh";
        let batches = |db: &Connection, cache_id: Option<&str>| {
            let reply = read(
                db,
                CacheRecoveryRead::Batches {
                    cache_id: cache_id.map(str::to_string),
                    after: String::new(),
                },
            )
            .unwrap();
            reply["entries"]
                .as_array()
                .unwrap()
                .iter()
                .map(|entry| entry["id"].as_str().unwrap().to_owned())
                .collect::<Vec<_>>()
        };
        let receipt = |db: &Connection, cache_id: Option<&str>| {
            read(
                db,
                CacheRecoveryRead::Adoptions {
                    source_key: source_key(&metadata()).unwrap(),
                    baseline_id: "baseline".into(),
                    epoch: 0,
                    cache_id: cache_id.map(str::to_string),
                    after: String::new(),
                },
            )
            .unwrap()
        };
        assert_eq!(batches(&db, None), [old_batch.clone()]);
        assert_eq!(receipt(&db, None)["batchId"], old_batch);
        assert!(batches(&db, Some(next)).is_empty());
        assert!(receipt(&db, Some(next)).is_null());
        // 用相同来源、同一正文和基线创建新代草稿；发现索引尚未建立。
        main.execute(
            "UPDATE schema_meta SET value='fresh' WHERE key='local_generation'",
            [],
        )
        .unwrap();
        let fresh = |db: &Connection| {
            let mut request = write(db, &[7]);
            request.document_id = next.to_string();
            request.metadata["id"] = json!(next);
            request.metadata["source"]["generation"] = json!("fresh");
            request.expected_revision = super::super::cache_revision(db, next).ok();
            request
        };
        let current = fresh(&db);
        super::super::write_cache_snapshot(&mut db, current).unwrap();
        super::super::discard_cache(&mut db, next, "fresh draft").unwrap();
        let batch: String = db
            .query_row(
                "SELECT id FROM cache_recovery_batches WHERE document_id=?1",
                [next],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(batches(&db, Some(next)), [batch.clone()]);
        let current = fresh(&db);
        super::super::write_cache_snapshot(&mut db, current).unwrap();
        let mut current = payload(&db, &batch);
        current.write = fresh(&db);
        write_scoped(Some(&mut main), &mut db, current).unwrap();
        assert_eq!(receipt(&db, Some(next))["batchId"], batch);
        assert_eq!(receipt(&db, Some(&previous))["batchId"], old_batch);
    }

    #[test]
    fn adoption_commit_failure_rolls_back_snapshot_history_and_receipt_then_retries() {
        let (mut main, mut db, batch) = fixture();
        let old = super::super::cache_revision(&db, metadata()["id"].as_str().unwrap()).unwrap();
        db.execute_batch("CREATE TABLE cache_recovery_fault_parent(id TEXT PRIMARY KEY);CREATE TABLE cache_recovery_fault_child(id TEXT REFERENCES cache_recovery_fault_parent(id) DEFERRABLE INITIALLY DEFERRED);CREATE TEMP TRIGGER fail_commit AFTER INSERT ON cache_recovery_adoption_materials BEGIN INSERT INTO cache_recovery_fault_child VALUES('missing');END;").unwrap();
        let request = payload(&db, &batch);
        assert!(write_scoped(Some(&mut main), &mut db, request)
            .unwrap_err()
            .contains("FOREIGN KEY"));
        assert_eq!(
            super::super::cache_revision(&db, metadata()["id"].as_str().unwrap()).unwrap(),
            old
        );
        assert_eq!(
            db.query_row("SELECT count(*) FROM cache_recovery_adoptions", [], |row| {
                row.get::<_, i64>(0)
            })
            .unwrap(),
            0
        );
        db.execute_batch("DROP TRIGGER fail_commit").unwrap();
        let request = payload(&db, &batch);
        write_scoped(Some(&mut main), &mut db, request).unwrap();
        let state: Vec<u8> = db
            .query_row("SELECT state FROM sessions", [], |row| row.get(0))
            .unwrap();
        assert_eq!(state, vec![2, 3]);
        let recovered:i64=db.query_row("SELECT count(*) FROM local_content_history WHERE json_extract(metadata,'$.kind')='restore' AND json_extract(metadata,'$.source')='cache-recovery'",[],|row|row.get(0)).unwrap();
        assert_eq!(recovered, 1);
        assert_eq!(
            db.query_row(
                "SELECT status FROM cache_recovery_batches WHERE id=?1",
                [batch],
                |row| row.get::<_, String>(0)
            )
            .unwrap(),
            "pending"
        );
    }
    #[test]
    fn late_append_without_revision_cannot_overwrite_rebound_cache_or_confirm_its_draft() {
        use super::super::{read_cache, write_cache_snapshot, write_cache_update};
        for field in ["databaseName", "generation"] {
            let mut db = cache();
            let snapshot = write(&db, &[1]);
            let id = snapshot.document_id.clone();
            write_cache_snapshot(&mut db, snapshot).unwrap();
            let mut current = write(&db, &[2]);
            current.expected_revision = None;
            write_cache_update(&mut db, current).unwrap();
            db.execute("INSERT INTO input_drafts VALUES('library',?1,'baseline',0,'view','node','code','draft','rev',1,0,1)", [&id]).unwrap();
            let mut late = write(&db, &[3]);
            late.expected_revision = None;
            late.confirmed_drafts =
                serde_json::from_value(read_cache(&mut db, &id).unwrap()["inputDrafts"].clone())
                    .unwrap();
            assert_eq!(late.confirmed_drafts[0].value, "draft");

            // 打开后同键缓存归属变化，旧视图仍携带匹配的基线和草稿回执。
            db.execute(
                "UPDATE sessions SET metadata=json_set(metadata,?1,'other') WHERE id=?2",
                params![format!("$.source.{field}"), id],
            )
            .unwrap();
            let before = read_cache(&mut db, &id).unwrap();
            assert!(write_cache_update(&mut db, late)
                .unwrap_err()
                .starts_with("CONTENT_SOURCE_CONFLICT"));
            assert_eq!(read_cache(&mut db, &id).unwrap(), before);
        }
    }

    #[test]
    fn stale_cache_prefix_deleted_source_and_replaced_generation_keep_original_material() {
        let (mut main, mut db, batch) = fixture();
        let stale = payload(&db, &batch);
        let old = super::super::cache_revision(&db, metadata()["id"].as_str().unwrap()).unwrap();
        let request = write(&db, &[9]);
        super::super::write_cache_update(&mut db, request).unwrap();
        assert!(write_scoped(Some(&mut main), &mut db, stale)
            .unwrap_err()
            .contains("COLLAB_CACHE_CONFLICT"));
        let update: Vec<u8> = db
            .query_row("SELECT state FROM updates", [], |row| row.get(0))
            .unwrap();
        assert_eq!(update, vec![9]);
        assert!(super::super::discard_cache_with_revision(
            &mut db,
            metadata()["id"].as_str().unwrap(),
            "late input",
            Some(&old),
            None
        )
        .unwrap_err()
        .contains("COLLAB_CACHE_CONFLICT"));
        main.execute(
            "UPDATE schema_meta SET value='replaced' WHERE key='local_generation'",
            [],
        )
        .unwrap();
        let request = payload(&db, &batch);
        assert!(write_scoped(Some(&mut main), &mut db, request)
            .unwrap_err()
            .contains("DATABASE_REPLACED"));
        main.execute_batch("UPDATE schema_meta SET value='generation' WHERE key='local_generation'; DELETE FROM content_documents;").unwrap();
        let request = payload(&db, &batch);
        assert!(write_scoped(Some(&mut main), &mut db, request)
            .unwrap_err()
            .contains("CONTENT_SOURCE_CONFLICT"));
        assert_eq!(
            db.query_row("SELECT state FROM updates", [], |row| row
                .get::<_, Vec<u8>>(0))
                .unwrap(),
            vec![9]
        );
        assert_eq!(
            db.query_row("SELECT count(*) FROM cache_recovery_adoptions", [], |row| {
                row.get::<_, i64>(0)
            })
            .unwrap(),
            0
        );
    }

    #[test]
    #[ignore = "TAU_CACHE_RECOVERY_DIRECTORY 提供隔离缓存，通过 stdin 使用真实原生字节与事务端口"]
    fn native_cache_recovery_ports() {
        use std::io::BufRead;
        let directory =
            std::path::PathBuf::from(std::env::var("TAU_CACHE_RECOVERY_DIRECTORY").unwrap());
        let mut cache = super::super::open_session_store(&directory).unwrap();
        let mut main = std::env::var("TAU_CACHE_RECOVERY_MAIN")
            .ok()
            .map(|path| Connection::open(path).unwrap());
        for line in std::io::stdin().lock().lines() {
            let input: Value = serde_json::from_str(&line.unwrap()).unwrap();
            if input["action"] == "stop" {
                break;
            }
            let result: Result<Value, String> = (|| match input["action"]
                .as_str()
                .ok_or("missing action")?
            {
                "read" => read(
                    &cache,
                    serde_json::from_value(input["payload"].clone()).map_err(|e| e.to_string())?,
                ),
                "discoveryPage" => super::super::local_preparation::recovery_page(
                    &cache,
                    main.as_ref().ok_or("missing main")?,
                    &serde_json::from_value(input["payload"].clone()).map_err(|e| e.to_string())?,
                )
                .and_then(|value| serde_json::to_value(value).map_err(|e| e.to_string())),
                "index" => super::super::cache_discovery::index(
                    &mut cache,
                    serde_json::from_value(input["payload"].clone()).map_err(|e| e.to_string())?,
                )
                .map(|_| Value::Null),
                "cache" => super::super::read_cache(
                    &mut cache,
                    input["id"].as_str().ok_or("missing cache")?,
                ),
                "snapshot" => super::super::write_cache_snapshot(
                    &mut cache,
                    serde_json::from_value(input["payload"].clone()).map_err(|e| e.to_string())?,
                )
                .map(|value| json!(value)),
                "append" => super::super::write_cache_update(
                    &mut cache,
                    serde_json::from_value(input["payload"].clone()).map_err(|e| e.to_string())?,
                )
                .map(|value| json!(value)),
                "history" => {
                    let db = main.as_mut().ok_or("missing main")?;
                    let document = input["document"].as_str().ok_or("missing document")?;
                    let sequence = input["sequence"].as_i64();
                    crate::history_archive::capture(
                        db,
                        std::path::Path::new(cache.path().ok_or("missing cache")?),
                        Some(document),
                        false,
                        sequence,
                    )?;
                    crate::history_archive::read_versions(db, document, None, sequence)
                }
                "discard" => {
                    super::super::discard_cache_with_revision(
                        &mut cache,
                        input["id"].as_str().ok_or("missing cache")?,
                        "native recovery port",
                        input["expectedRevision"].as_str(),
                        input["draftRevision"].as_str(),
                    )?;
                    Ok(Value::Null)
                }
                "adopt" => {
                    let value = write_scoped(
                        main.as_mut(),
                        &mut cache,
                        serde_json::from_value(input["payload"].clone())
                            .map_err(|e| e.to_string())?,
                    )?;
                    if input["crashAfter"] == true {
                        std::fs::write(
                            directory.join("writer-killed.json"),
                            "{\"phase\":\"adoption-after-commit\"}",
                        )
                        .map_err(|e| e.to_string())?;
                        std::process::exit(88);
                    }
                    Ok(json!(value))
                }
                "promote" => {
                    let value = super::super::cache_drafts::promote_scoped(
                        main.as_mut(),
                        &mut cache,
                        serde_json::from_value(input["payload"].clone())
                            .map_err(|e| e.to_string())?,
                    )?;
                    if input["crashAfter"] == true {
                        std::fs::write(
                            directory.join("writer-killed.json"),
                            "{\"phase\":\"promotion-after-commit\"}",
                        )
                        .map_err(|e| e.to_string())?;
                        std::process::exit(88);
                    }
                    Ok(json!(value))
                }
                "input" => {
                    let tx = cache
                        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
                        .map_err(sql)?;
                    super::super::save_input_draft(
                        &tx,
                        serde_json::from_value(input["payload"].clone())
                            .map_err(|e| e.to_string())?,
                    )?;
                    tx.commit().map_err(sql)?;
                    Ok(Value::Null)
                }
                "crashBefore" => {
                    let marker = directory.join("writer-killed.json");
                    let promotion = input["phase"] == "promotion";
                    let phase = if promotion {
                        "promotion-before-commit"
                    } else {
                        "adoption-before-commit"
                    };
                    cache
                        .create_scalar_function(
                            "adoption_crash",
                            0,
                            rusqlite::functions::FunctionFlags::SQLITE_UTF8,
                            move |_| {
                                std::fs::write(&marker, json!({"phase":phase}).to_string())
                                    .unwrap();
                                std::process::exit(89);
                                #[allow(unreachable_code)]
                                Ok(0)
                            },
                        )
                        .map_err(sql)?;
                    let table = if promotion {
                        "cache_recovery_drafts"
                    } else {
                        "cache_recovery_adoption_materials"
                    };
                    cache.execute_batch(&format!("CREATE TEMP TRIGGER crash_adoption BEFORE INSERT ON {table} BEGIN SELECT adoption_crash();END;")).map_err(sql)?;
                    Ok(Value::Null)
                }
                "mainSQL" => {
                    main.as_mut()
                        .ok_or("missing main")?
                        .execute_batch(input["sql"].as_str().ok_or("missing sql")?)
                        .map_err(sql)?;
                    Ok(Value::Null)
                }
                "sql" => {
                    cache
                        .execute_batch(input["sql"].as_str().ok_or("missing sql")?)
                        .map_err(sql)?;
                    Ok(Value::Null)
                }
                "backup" => {
                    cache
                        .execute(
                            "VACUUM INTO ?1",
                            [input["path"].as_str().ok_or("missing backup")?],
                        )
                        .map_err(sql)?;
                    Ok(Value::Null)
                }
                _ => Err("unknown recovery fixture request".into()),
            })();
            println!(
                "TAU_CACHE_RESULT:{}",
                match result {
                    Ok(value) => json!({"id":input["request"],"ok":value}),
                    Err(error) => json!({"id":input["request"],"error":error}),
                }
            );
        }
    }
}
