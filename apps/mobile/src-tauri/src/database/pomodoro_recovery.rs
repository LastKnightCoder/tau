use super::pomodoro_common::now_millis;
use crate::database::{calendar, capture::CapturedTransaction, plugin_data};
use rusqlite::{params, Connection, Transaction};
use serde_json::{json, Value};
use std::collections::BTreeMap;

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}
fn number(row: &Value, col: &str) -> Result<i64, String> {
    row[col].as_i64().ok_or_else(|| "专注恢复快照无效".into())
}
fn created(conn: &Connection, table: &str, id: i64) -> Result<i64, String> {
    conn.query_row(
        &format!("SELECT create_time FROM {table} WHERE id=?1"),
        [id],
        |row| row.get(0),
    )
    .map_err(err)
}

pub(super) fn delete(
    tx: &CapturedTransaction<'_>,
    plugin: &str,
    table: &str,
    id: i64,
    confirmed: bool,
) -> Result<(), String> {
    let row = plugin_data::row_snapshot(tx, table, id)?;
    let session = table == "pomodoro_sessions";
    let mut segments = vec![];
    let mut preset_created = None;
    if session {
        preset_created = Some(created(tx, "pomodoro_presets", number(&row, "preset_id")?)?);
        let mut stmt=tx.prepare("SELECT calendar_event_id FROM pomodoro_calendar_mapping WHERE pomodoro_session_id=?1 ORDER BY calendar_event_id").map_err(err)?;
        for result in stmt.query_map([id], |r| r.get::<_, i64>(0)).map_err(err)? {
            let event = result.map_err(err)?;
            let linked:bool=tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM calendar_event_note_link WHERE event_id=?1
                 UNION ALL SELECT 1 FROM calendar_event_exception WHERE event_id=?1 OR override_event_id=?1)",
                [event],|row|row.get(0),
            ).map_err(err)?;
            if linked {
                return Err("此记录还有其他日历关联，请在番茄专注中处理".into());
            }
            let record = plugin_data::row_snapshot(tx, "calendar_event_records", event)?;
            let content = record["detail_content_id"].as_i64().unwrap_or(0);
            if content > 0 && !confirmed {
                return Err("POMODORO_CONFIRM_NOTES".into());
            }
            let content_created = if content > 0 {
                Some(created(tx, "contents", content)?)
            } else {
                None
            };
            let calendar_created = created(tx, "calendar", number(&record, "calendar_id")?)?;
            segments.push(json!({"record":record,"calendarCreatedAt":calendar_created,"contentCreatedAt":content_created}));
        }
    }
    let entity = if session {
        "pomodoro-session"
    } else {
        "pomodoro-preset"
    };
    let title = if session {
        chrono::DateTime::from_timestamp_millis(number(&row, "start_time")?)
            .ok_or("无效专注时间")?
            .to_rfc3339()
    } else {
        row["name"].as_str().unwrap_or_default().to_owned()
    };
    let mut payload = json!({"row":row,"segments":segments,"presetCreatedAt":preset_created});
    if !session {
        payload["deletionKey"] = json!(super::pomodoro_presets::mark_deleted(tx, id)?);
    }
    tx.execute(
        "INSERT INTO plugin_operations(plugin_id,action,entity,entity_id,title,payload,create_time)
         VALUES(?1,'delete',?2,?3,?4,?5,?6)",
        params![
            plugin,
            entity,
            id.to_string(),
            title,
            payload.to_string(),
            now_millis()
        ],
    )
    .map_err(err)?;
    if session {
        calendar::delete_calendar_events_for_session(tx, id)?;
        tx.execute("DELETE FROM pomodoro_sessions WHERE id=?1", [id])
            .map_err(err)?;
    }
    Ok(())
}

pub(crate) fn restore(
    tx: &Transaction<'_>,
    entity: &str,
    operation: i64,
    payload: &Value,
) -> Result<i64, String> {
    let mut row = payload["row"].clone();
    if entity == "pomodoro-preset" {
        if let Some(key) = payload["deletionKey"].as_str() {
            let id = number(&row, "id")?;
            let changed = tx.execute(
                "UPDATE pomodoro_presets SET deletion_key=NULL, update_time=max(update_time+1,?1)
                 WHERE id=?2 AND create_time=?3 AND deletion_key=?4",
                params![now_millis(),id,number(&row, "create_time")?,key],
            ).map_err(err)?;
            if changed != 1 {
                return Err("原预设已变化".into());
            }
            return Ok(id);
        }
        return plugin_data::insert_snapshot(tx, "pomodoro_presets", &row);
    }
    let previous_id = number(&row, "preset_id")?;
    let mut stmt = tx
        .prepare(
            "SELECT id FROM pomodoro_presets WHERE create_time=?1 AND (id=?2 OR id IN (
         SELECT json_extract(payload,'$.restoredRow.id') FROM plugin_operations
         WHERE entity='pomodoro-preset' AND entity_id=?3 AND restored_time IS NOT NULL
         AND json_extract(payload,'$.row.create_time')=?1)) LIMIT 2",
        )
        .map_err(err)?;
    let presets = stmt
        .query_map(
            params![
                number(payload, "presetCreatedAt")?,
                previous_id,
                previous_id.to_string()
            ],
            |r| r.get::<_, i64>(0),
        )
        .map_err(err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(err)?;
    if entity != "pomodoro-session" || presets.len() != 1 {
        return Err("原专注预设已变化".into());
    }
    row["preset_id"] = json!(presets[0]);
    let mut map = BTreeMap::new();
    let mut restored = vec![];
    for segment in payload["segments"].as_array().ok_or("专注时段快照无效")? {
        let event = &segment["record"];
        let previous = number(event, "id")?;
        let occupied: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM calendar_event_records WHERE id=?1
             UNION ALL SELECT 1 FROM pomodoro_calendar_mapping WHERE calendar_event_id=?1
             UNION ALL SELECT 1 FROM calendar_event WHERE id=?1)",
                [previous],
                |row| row.get(0),
            )
            .map_err(err)?;
        if occupied
            || created(tx, "calendar", number(event, "calendar_id")?)?
                != number(segment, "calendarCreatedAt")?
        {
            return Err("原日历或时段已变化".into());
        }
        if let Some(content) = event["detail_content_id"].as_i64().filter(|id| *id > 0) {
            if created(tx, "contents", content)? != number(segment, "contentCreatedAt")? {
                return Err("原专注备注已变化".into());
            }
            tx.execute(
                "UPDATE contents SET ref_count=ref_count+1 WHERE id=?1",
                [content],
            )
            .map_err(err)?;
            tx.execute(
                "DELETE FROM content_pending_releases WHERE content_id=?1",
                [content],
            )
            .map_err(err)?;
        }
        let current = plugin_data::insert_snapshot(tx, "calendar_event", event)?;
        if map.insert(previous.to_string(), current).is_some() {
            return Err("重复专注时段".into());
        }
        restored.push(json!({"table":"calendar_event_records","id":current,"previousId":previous}));
    }
    if let Some(raw) = row["calendar_plan"].as_str() {
        let mut plan: Value = serde_json::from_str(raw).map_err(err)?;
        for span in plan.as_array_mut().ok_or("专注显示计划无效")? {
            let id = map
                .get(span["eventId"].as_str().ok_or("日历时段地址无效")?)
                .ok_or("专注时段已变化")?;
            span["eventId"] = json!(id.to_string());
        }
        row["calendar_plan"] = json!(plan.to_string());
    }
    let id = plugin_data::insert_snapshot(tx, "pomodoro_sessions", &row)?;
    for event in map.values() {
        tx.execute(
            "INSERT INTO pomodoro_calendar_mapping(pomodoro_session_id,calendar_event_id,create_time)
             VALUES(?1,?2,?3)",
            params![id,event,now_millis()],
        ).map_err(err)?;
    }
    calendar::materialize_session_plan(tx, id)?;
    // 日历重新持有备注后，恢复快照不再保留同一正文。
    tx.execute(
        "UPDATE plugin_operations SET payload=json_set(payload,'$.segments',json('[]'),
         '$.restoredRows',json(?1)) WHERE id=?2",
        params![json!(restored).to_string(), operation],
    )
    .map_err(err)?;
    Ok(id)
}
