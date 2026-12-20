use super::common::now_millis;
use rusqlite::{params, Connection, Transaction, TransactionBehavior};
use serde_json::{json, Value};
use std::collections::BTreeMap;

pub(super) fn install(conn: &Connection) -> rusqlite::Result<()> {
    let exists: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM main.sqlite_schema WHERE name='plugin_event_log')",
        [],
        |r| r.get(0),
    )?;
    let installed: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_temp_schema WHERE name='pe_cards_ins')",
        [],
        |r| r.get(0),
    )?;
    // 旧库确认捕获队列也会安装元数据，依赖新列的临时触发器须等本机结构就绪。
    if exists && !installed && super::migrator::nullable_columns_ready(conn)? {
        conn.execute_batch("CREATE TEMP TABLE IF NOT EXISTS tau_plugin_event_context(id INTEGER PRIMARY KEY CHECK(id=1),plugin_id TEXT);")?;
        conn.execute_batch(include_str!("plugin_events.sql"))?;
    }
    Ok(())
}

pub(super) fn with_plugin<T>(
    conn: &mut Connection,
    plugin: &str,
    write: impl FnOnce(&mut Connection) -> Result<T, String>,
) -> Result<T, String> {
    conn.execute(
        "INSERT INTO tau_plugin_event_context(id,plugin_id)VALUES(1,?1) ON CONFLICT(id) DO UPDATE SET plugin_id=excluded.plugin_id",
        [plugin],
    )
    .map_err(|e| e.to_string())?;
    let result = write(conn);
    conn.execute(
        "UPDATE tau_plugin_event_context SET plugin_id=NULL WHERE id=1",
        [],
    )
    .map_err(|e| e.to_string())?;
    result
}

pub(super) fn head(conn: &Connection) -> Result<i64, String> {
    conn.query_row("SELECT MAX(COALESCE((SELECT seq FROM main.sqlite_sequence WHERE name='plugin_event_log'),0),COALESCE((SELECT MAX(seq) FROM plugin_event_log),0))", [], |r| r.get(0)).map_err(|e| e.to_string())
}

pub(super) fn mark_plugin(conn: &Connection, plugin: &str, after: i64) -> Result<(), String> {
    conn.execute(
        "UPDATE plugin_event_log SET plugin_id=?1 WHERE seq>?2 AND origin='app'",
        params![plugin, after],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// 整库安装和重置标记共同提交；同步审计只观察同步事实，不观察本机日志。
pub(super) fn reset(conn: &Connection) -> Result<(), String> {
    conn.execute_batch("DELETE FROM plugin_event_log;
      INSERT INTO plugin_event_log(domain,entity_id,action,origin) VALUES('workspace','','reset','sync');
      UPDATE plugin_event_state SET reset_seq=(SELECT MAX(seq) FROM plugin_event_log),pruned_through=(SELECT MAX(seq)-1 FROM plugin_event_log) WHERE id='main';").map_err(|e|e.to_string())
}

pub(super) fn read(conn: &Connection, after: Option<i64>) -> Result<Value, String> {
    if !conn.is_autocommit() {
        return Err("插件通知不能读取未提交事务".into());
    }
    if after.is_some_and(|n| !(0..=9_007_199_254_740_991).contains(&n)) {
        return Err("插件事件水位无效".into());
    }
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Deferred)
        .map_err(|e| e.to_string())?;
    let head = head(&tx)?;
    let Some(after) = after else {
        return Ok(json!({"cursor":head,"events":[],"hasMore":false,"reset":false}));
    };
    let (floor, reset_seq):(i64,i64) = tx.query_row("SELECT MAX(pruned_through,?1-retention,COALESCE((SELECT MIN(seq)-1 FROM plugin_event_log),?1)),reset_seq FROM plugin_event_state WHERE id='main'", [head], |r|Ok((r.get(0)?,r.get(1)?))).map_err(|e|e.to_string())?;
    if after < reset_seq || after < floor || after > head {
        return Ok(
            json!({"cursor":head,"events":[],"hasMore":false,"reset":true,"origin":{"kind":if reset_seq>0 && (after<reset_seq || after>head) {"sync"} else {"app"}}}),
        );
    }
    let mut stmt=tx.prepare("SELECT seq,domain,entity_id,action,owner,subtype,origin,plugin_id FROM plugin_event_log WHERE seq>?1 AND seq<=?2 ORDER BY seq LIMIT 200").map_err(|e|e.to_string())?;
    let rows = stmt
        .query_map([after, head], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, Option<String>>(4)?,
                r.get::<_, Option<String>>(5)?,
                r.get::<_, String>(6)?,
                r.get::<_, Option<String>>(7)?,
            ))
        })
        .map_err(|e| e.to_string())?;
    let mut pending = BTreeMap::<(String, String, Option<String>), (i64, String, Value)>::new();
    let mut cursor = head;
    let at = now_millis();
    for row in rows {
        let (seq, domain, id, action, owner, subtype, origin, plugin) =
            row.map_err(|e| e.to_string())?;
        cursor = seq;
        let key = (domain.clone(), id.clone(), owner.clone());
        let previous = pending.get(&key);
        let merged = match (previous.map(|v| v.1.as_str()), action.as_str()) {
            (_, "deleted") => "deleted",
            (Some("created"), _) => "created",
            (Some("deleted"), "created") => "updated",
            (Some("deleted"), _) => "deleted",
            _ => action.as_str(),
        }
        .to_owned();
        let subtype_field = if domain == "record" {
            "collection"
        } else {
            "kind"
        };
        let subtype = subtype
            .or_else(|| previous.and_then(|v| v.2[subtype_field].as_str().map(str::to_owned)));
        let origin = if origin == "sync" {
            json!({"kind":"sync"})
        } else if let Some(plugin) = plugin {
            json!({"kind":"plugin","pluginId":plugin})
        } else {
            json!({"kind":"app"})
        };
        let mut event =
            json!({"type":format!("{domain}.{merged}"),"id":id,"at":at,"origin":origin});
        if let Some(owner) = owner {
            event["ownerPluginId"] = json!(owner);
        }
        if let Some(subtype) = subtype {
            event[if domain == "record" {
                "collection"
            } else {
                "kind"
            }] = json!(subtype);
        }
        pending.insert(key, (seq, merged, event));
    }
    let mut events = pending.into_values().collect::<Vec<_>>();
    events.sort_by_key(|event| event.0);
    Ok(
        json!({"cursor":cursor,"events":events.into_iter().map(|e|e.2).collect::<Vec<_>>(),"hasMore":cursor<head,"reset":false}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::database::{migrator, replica_commit, replica_native};

    fn database() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        migrator::ensure_main_schema(&db).unwrap();
        db
    }

    fn replay(source: &mut Connection, target: &Connection, tables: &[&str], sql: &str) {
        let (_, bytes) = replica_native::capture_transaction(
            source,
            tables,
            |tx| tx.execute_batch(sql),
            |_, _| Ok(()),
        )
        .unwrap();
        // commit 的 same_effects 检查必须继续覆盖所有输入事实，不能包含本机通知表。
        assert!(replica_commit::commit(
            target,
            &replica_commit::token(target).unwrap(),
            &bytes,
            &BTreeMap::new(),
            || {}
        )
        .unwrap()
        .is_some());
    }

    #[test]
    fn remote_entities_and_records_emit_owned_actions_without_operation_event_rows() {
        let mut source = database();
        let target = database();
        let tables = ["plugin_entities", "plugin_records"];
        replay(&mut source, &target, &tables, "INSERT INTO plugin_entities(id,plugin_id,kind,key,content_id,create_time,update_time) VALUES(7,'owner','note','key',0,1,1);INSERT INTO plugin_records(id,plugin_id,collection,data,create_time,update_time) VALUES('r','owner','notes','{}',1,1)");
        let created = read(&target, Some(0)).unwrap();
        for kind in ["entity.created", "record.created"] {
            let event = created["events"]
                .as_array()
                .unwrap()
                .iter()
                .find(|event| event["type"] == kind)
                .unwrap();
            assert_eq!(event["origin"], json!({"kind":"sync"}));
            assert_eq!(event["ownerPluginId"], "owner");
        }
        replay(&mut source, &target, &tables, "UPDATE plugin_entities SET title='changed' WHERE id=7;UPDATE plugin_records SET data='{\"value\":1}' WHERE id='r'");
        let updated = read(&target, created["cursor"].as_i64()).unwrap();
        assert_eq!(updated["events"][0]["type"], "entity.updated");
        assert_eq!(updated["events"][1]["type"], "record.updated");
        replay(
            &mut source,
            &target,
            &tables,
            "DELETE FROM plugin_entities WHERE id=7;DELETE FROM plugin_records WHERE id='r'",
        );
        let deleted = read(&target, updated["cursor"].as_i64()).unwrap();
        for event in deleted["events"].as_array().unwrap() {
            assert_eq!(event["origin"], json!({"kind":"sync"}));
            assert_eq!(event["ownerPluginId"], "owner");
            assert!(event["type"].as_str().unwrap().ends_with(".deleted"));
        }
        assert_eq!(deleted["events"][0]["kind"], "note");
        assert_eq!(deleted["events"][1]["collection"], "notes");
    }

    #[test]
    fn lower_remote_operation_ids_cannot_hide_cards_articles_or_documents() {
        let mut source = database();
        let target = database();
        target.execute_batch("INSERT INTO operation(id,operation_time,operation_id,operation_content_type,operation_action) VALUES(800,1,1,'card','update')").unwrap();
        let cursor = head(&target).unwrap();
        replay(&mut source,&target,&["cards","articles","project_item","operation"],"INSERT INTO cards(id,create_time,update_time,tags) VALUES(1,1,1,'[]');INSERT INTO articles(id,title,create_time,update_time,tags,is_delete) VALUES(2,'article',1,1,'[]',0);INSERT INTO project_item(id,title,create_time,update_time) VALUES(3,'document',1,1)");
        let page = read(&target, Some(cursor)).unwrap();
        for kind in ["card.created", "article.created", "document.created"] {
            assert!(page["events"]
                .as_array()
                .unwrap()
                .iter()
                .any(|event| event["type"] == kind && event["origin"] == json!({"kind":"sync"})));
        }
        assert_eq!(
            target
                .query_row("SELECT max(id) FROM operation", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            800
        );
    }

    #[test]
    fn link_cleanup_after_entity_deletion_keeps_the_deleted_identity_and_kind() {
        let mut source = database();
        let target = database();
        let tables = ["plugin_entities", "plugin_links"];
        replay(&mut source,&target,&tables,"INSERT INTO plugin_entities(id,plugin_id,kind,key,content_id,create_time,update_time)VALUES(7,'owner','note','key',0,1,1);INSERT INTO plugin_links(id,plugin_id,from_id,to_kind,to_id,to_created_at,sort_index,create_time)VALUES('link','owner',7,'card','1',1,0,1)");
        let before = head(&target).unwrap();
        // 原生回放可能先删实体，再清理关联，关联失效不能把删除重新合并成 updated。
        replay(
            &mut source,
            &target,
            &tables,
            "DELETE FROM plugin_entities WHERE id=7;DELETE FROM plugin_links WHERE id='link'",
        );
        let page = read(&target, Some(before)).unwrap();
        assert_eq!(
            page["events"],
            json!([{"type":"entity.deleted","id":"7","kind":"note","ownerPluginId":"owner","at":page["events"][0]["at"],"origin":{"kind":"sync"}}])
        );
    }

    #[test]
    fn schedule_objects_distinguish_local_and_native_sync_and_use_the_last_writer() {
        let mut source = database();
        let target = database();
        replay(&mut source,&target,&["todo_group","todo_item","calendar","calendar_event","calendar_event_origins","operation"],"INSERT INTO todo_group(id,title,create_time,update_time)VALUES(1,'group',1,1);INSERT INTO calendar(id,title,color,create_time,update_time)VALUES(1,'calendar','blue',1,1);INSERT INTO todo_item(id,group_id,title,create_time,update_time)VALUES(3,1,'todo',1,1);INSERT INTO calendar_event(id,calendar_id,title,start_date,create_time,update_time)VALUES(4,1,'event',0,1,1)");
        let local = crate::database::data_change_events::read(&source, Some(0)).unwrap();
        let remote = crate::database::data_change_events::read(&target, Some(0)).unwrap();
        for kind in [
            "todo-list.created",
            "calendar.created",
            "todo.created",
            "event.created",
        ] {
            assert!(local["events"]
                .as_array()
                .unwrap()
                .iter()
                .any(|event| event["type"] == kind && event["origin"] == json!({"kind":"app"})));
            assert!(remote["events"]
                .as_array()
                .unwrap()
                .iter()
                .any(|event| event["type"] == kind && event["origin"] == json!({"kind":"sync"})));
        }
        target
            .execute("UPDATE todo_item SET title='local last' WHERE id=3", [])
            .unwrap();
        let merged = crate::database::data_change_events::read(&target, Some(0)).unwrap();
        assert!(merged["events"]
            .as_array()
            .unwrap()
            .iter()
            .any(|event| event["id"] == "todo:3:1" && event["origin"] == json!({"kind":"app"})));
    }

    #[test]
    fn local_plugin_identity_and_rollback_are_transactional_and_sync_takes_precedence() {
        let mut db = database();
        with_plugin(&mut db,"writer",|db| {
            db.execute_batch("BEGIN;INSERT INTO plugin_records(id,plugin_id,collection,data,create_time,update_time) VALUES('r','owner','notes','{}',1,1);COMMIT").map_err(|e|e.to_string())
        }).unwrap();
        let local = read(&db, Some(0)).unwrap();
        assert_eq!(
            local["events"][0]["origin"],
            json!({"kind":"plugin","pluginId":"writer"})
        );
        assert_eq!(local["events"][0]["ownerPluginId"], "owner");
        with_plugin(&mut db, "writer", |db| {
            db.execute_batch(
                "BEGIN;UPDATE plugin_records SET data='{\"value\":1}' WHERE id='r';ROLLBACK",
            )
            .map_err(|e| e.to_string())
        })
        .unwrap();
        assert!(read(&db, local["cursor"].as_i64()).unwrap()["events"]
            .as_array()
            .unwrap()
            .is_empty());
        db.execute_batch("BEGIN;UPDATE replica_install_context SET active=1;UPDATE plugin_records SET data='{\"value\":2}' WHERE id='r';UPDATE replica_install_context SET active=0;COMMIT").unwrap();
        assert_eq!(
            read(&db, local["cursor"].as_i64()).unwrap()["events"][0]["origin"],
            json!({"kind":"sync"})
        );
    }

    #[test]
    fn pruning_and_whole_library_installation_request_a_reset_and_rollback_preserves_history() {
        let db = database();
        db.execute_batch("UPDATE plugin_event_state SET retention=1;INSERT INTO cards(id,create_time,update_time,tags)VALUES(1,1,1,'[]'),(2,1,1,'[]')").unwrap();
        assert_eq!(read(&db, Some(0)).unwrap()["reset"], true);
        let cursor = head(&db).unwrap();
        db.execute_batch("BEGIN").unwrap();
        reset(&db).unwrap();
        db.execute_batch("ROLLBACK").unwrap();
        assert_eq!(read(&db, Some(cursor)).unwrap()["reset"], false);
        db.execute_batch("BEGIN").unwrap();
        reset(&db).unwrap();
        db.execute_batch("COMMIT").unwrap();
        let reset = read(&db, Some(cursor)).unwrap();
        assert_eq!(reset["reset"], true);
        assert_eq!(reset["origin"], json!({"kind":"sync"}));
        assert!(reset["events"].as_array().unwrap().is_empty());
    }
}
