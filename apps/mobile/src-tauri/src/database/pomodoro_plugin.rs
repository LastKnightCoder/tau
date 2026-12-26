use super::{
    pomodoro_active::*, pomodoro_common::*, pomodoro_history, pomodoro_presets, pomodoro_types::*,
};
use crate::database::{calendar_time::CalendarTimeZone, capture, plugin_events};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use tauri::{AppHandle, WebviewWindow};

fn error(e: impl std::fmt::Display) -> String {
    e.to_string()
}
fn number(input: &Value, key: &str) -> Result<i64, String> {
    input[key].as_i64().ok_or_else(|| "专注参数无效".into())
}
fn decode<T: serde::de::DeserializeOwned>(v: &Value) -> Result<T, String> {
    serde_json::from_value(v.clone()).map_err(error)
}
const CONFLICT: &str = "POMODORO_CONFLICT";

pub(super) fn check_timer(
    active: &Option<ActivePomodoro>,
    check: Option<&TimerCheck>,
) -> Result<(), String> {
    if let Some(check) = check {
        let row = &active.as_ref().ok_or(CONFLICT)?.session;
        if check.run != row.create_time
            || check.phase_id != row.id
            || check.updated != row.update_time
        {
            return Err(CONFLICT.into());
        }
    }
    Ok(())
}

pub(super) fn check_target(
    conn: &Connection,
    target: Option<&PomodoroBindTarget>,
    created: Option<i64>,
) -> Result<(), String> {
    let Some(created) = created else {
        return Ok(());
    };
    let (sql, id) = match target.ok_or("专注目标无效")? {
        PomodoroBindTarget::Todo { todo_id } => {
            ("SELECT create_time FROM todo_item WHERE id=?1", todo_id)
        }
        PomodoroBindTarget::Event { event_id } => (
            "SELECT create_time FROM calendar_event WHERE id=?1
             AND NOT EXISTS(SELECT 1 FROM pomodoro_calendar_mapping WHERE calendar_event_id=?1)",
            event_id,
        ),
    };
    if conn
        .query_row(sql, [id], |r| r.get::<_, i64>(0))
        .optional()
        .map_err(error)?
        != Some(created)
    {
        return Err("专注目标不可用".into());
    }
    Ok(())
}

#[tauri::command]
pub fn plugin_pomodoro(
    app: AppHandle,
    window: WebviewWindow,
    token: String,
    database: String,
    generation: String,
    plugin_id: String,
    time_zone: CalendarTimeZone,
    request: Value,
) -> Result<Value, String> {
    crate::plugin_transport::window_allowed(&window)?;
    crate::provider_settings::validate_plugin_id(&plugin_id)?;
    crate::plugin_transport::with_database(&token, &database, || {
        let mut context = PomodoroCommandContext {
            database: database.clone(),
            generation,
            session_id: None,
            check: None,
            plugin_id: Some(plugin_id.clone()),
        };
        let mut conn = open_pomodoro_database(&app, Some(&context))?;
        let action = request["action"].as_str().ok_or("专注操作无效")?;
        match action {
            "presets" => return Ok(json!(pomodoro_presets::list_in(&conn)?)),
            "history" => return history(&conn, &request["query"]),
            "totals" => return totals(&conn, &request["ranges"]),
            "notes" => {
                return Ok(json!(pomodoro_history::list_notes(
                    &conn,
                    decode(&request)?
                )?))
            }
            "target" => {
                let event = request["eventId"].as_i64();
                let id = event
                    .or_else(|| request["todoId"].as_i64())
                    .ok_or("专注目标无效")?;
                let sql = if event.is_some() {
                    "SELECT create_time FROM calendar_event WHERE id=?1"
                } else {
                    "SELECT create_time FROM todo_item WHERE id=?1"
                };
                return Ok(conn
                    .query_row(sql, [id], |row| {
                        let created: i64 = row.get(0)?;
                        Ok(if event.is_some() {
                            json!({"kind":"event","id":format!("{id}:{created}")})
                        } else {
                            json!({"kind":"todo","id":format!("todo:{id}:{created}")})
                        })
                    })
                    .optional()
                    .map_err(error)?
                    .unwrap_or(Value::Null));
            }
            "note" => {
                let content = conn
                    .query_row(
                        "SELECT r.detail_content_id FROM calendar_event_records r
                     JOIN pomodoro_calendar_mapping m ON m.calendar_event_id=r.id
                     JOIN pomodoro_sessions s ON s.id=m.pomodoro_session_id
                     WHERE s.id=?1 AND r.id=?2 AND r.detail_content_id>0",
                        params![number(&request, "sessionId")?, number(&request, "noteId")?],
                        |row| row.get(0),
                    )
                    .map_err(error)?;
                return Ok(crate::database::query::query_content_detail(&conn, content)?.content);
            }
            "write" => {
                return with_active(&app, |slot, _| {
                    plugin_events::with_plugin(&mut conn, &plugin_id, |conn| {
                        let tx = capture::transaction_with_behavior(
                            conn,
                            TransactionBehavior::Immediate,
                        )
                        .map_err(error)?;
                        let result = write(
                            &tx,
                            &plugin_id,
                            slot.as_ref().map(|a| a.session.preset_id),
                            &request["write"],
                            time_zone,
                        )?;
                        tx.commit().map_err(error)?;
                        Ok(result)
                    })
                })
            }
            "start" => {
                let preset =
                    query_preset_by_id(&conn, number(&request, "presetId")?)?.ok_or(CONFLICT)?;
                let expected = if preset.mode == "countdown" {
                    Some(
                        preset
                            .duration_min
                            .checked_mul(60_000)
                            .ok_or("预设时长无效")?,
                    )
                } else {
                    None
                };
                drop(conn);
                return Ok(json!(pomodoro_start_session(
                    app,
                    time_zone,
                    StartPomodoroSessionPayload {
                        expected_database_name: context.database,
                        expected_generation: context.generation,
                        preset_id: preset.id,
                        expected_ms: expected,
                        expected_preset_revision: Some(decode(&request["expectedPresetRevision"])?),
                        target: decode(&request["target"])?,
                        target_created_at: request["target"]["createdAt"].as_i64()
                    }
                )?));
            }
            "active" => {}
            _ => context.check = Some(decode(&request["check"])?),
        }
        drop(conn);
        let result = match action {
            "active" => pomodoro_get_active_session(app, time_zone, Some(context)),
            "pause" => pomodoro_pause_session(app, time_zone, Some(context)),
            "resume" => pomodoro_resume_session(app, time_zone, Some(context)),
            "skipBreak" => pomodoro_skip_break(app, time_zone, Some(context)),
            "advance" => pomodoro_advance_phase(app, time_zone, Some(context)),
            "stop" => pomodoro_stop_session(
                app,
                StopPomodoroSessionPayload {
                    as_complete: false,
                    discard: request["discard"] == true,
                    check: None,
                },
                time_zone,
                Some(context),
            ),
            "setTarget" => pomodoro_update_binding(
                app,
                UpdatePomodoroBindingPayload {
                    check: context.check,
                    expected_database_name: context.database,
                    expected_generation: context.generation,
                    target: decode(&request["target"])?,
                    target_created_at: request["target"]["createdAt"].as_i64(),
                },
                time_zone,
            ),
            _ => return Err("专注操作无效".into()),
        }?;
        Ok(json!(result))
    })
}

fn history(conn: &Connection, q: &Value) -> Result<Value, String> {
    let time = if q["basis"] == "start" {
        "start_time"
    } else {
        "end_time"
    };
    let target: Option<PomodoroBindTarget> = decode(&q["target"])?;
    check_target(conn, target.as_ref(), q["target"]["createdAt"].as_i64())?;
    let mut stmt = conn
        .prepare(&format!(
            "SELECT {SESSION_COLUMNS} FROM pomodoro_sessions WHERE end_time IS NOT NULL
 AND (?1 IS NULL OR id=?1) AND (?2 IS NULL OR preset_id=?2)
 AND (?3 IS NULL OR cycle_id=?3) AND (?4 IS NULL OR status=?4)
 AND (?5 IS NULL OR bound_todo_id=?5) AND (?6 IS NULL OR bound_event_id=?6
  OR (?12=1 AND bound_todo_id=(SELECT coalesce(todo_item_id,(SELECT todo_item_id FROM todo_calendar_mapping WHERE calendar_event_id=?6 LIMIT 1)) FROM calendar_event WHERE id=?6)))
 AND (?7 IS NULL OR {time}>=?7) AND (?8 IS NULL OR {time}<?8)
 AND (?9 IS NULL OR ({time},id)<(?9,?10)) ORDER BY {time} DESC,id DESC LIMIT ?11"
        ))
        .map_err(error)?;
    let rows = stmt
        .query_map(
            params![
                q["id"].as_i64(),
                q["presetId"].as_i64(),
                q["cycleId"].as_i64(),
                q["status"].as_str(),
                q["target"]["todoId"].as_i64(),
                q["target"]["eventId"].as_i64(),
                q["from"].as_i64(),
                q["to"].as_i64(),
                q["before"].as_i64(),
                q["beforeId"].as_i64(),
                number(q, "limit")?.clamp(1, 101),
                q["includeLinkedTodo"] == true
            ],
            parse_session_row,
        )
        .map_err(error)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(error)?;
    Ok(json!(rows))
}
fn totals(conn: &Connection, ranges: &Value) -> Result<Value, String> {
    let mut stmt = conn
        .prepare(
            "SELECT COUNT(*),COALESCE(SUM(focus_ms),0) FROM pomodoro_sessions
         WHERE end_time>=?1 AND end_time<?2",
        )
        .map_err(error)?;
    let mut rows = vec![];
    for r in ranges.as_array().ok_or("统计范围无效")? {
        rows.push(
            stmt.query_row(
                params![
                    r["from"].as_i64().unwrap_or(i64::MIN),
                    r["to"].as_i64().unwrap_or(i64::MAX)
                ],
                |row| Ok(json!({"count":row.get::<_,i64>(0)?,"focusMs":row.get::<_,i64>(1)?})),
            )
            .map_err(error)?,
        )
    }
    Ok(Value::Array(rows))
}

fn write(
    tx: &capture::CapturedTransaction<'_>,
    plugin: &str,
    active: Option<i64>,
    input: &Value,
    zone: CalendarTimeZone,
) -> Result<Value, String> {
    let action = input["action"].as_str().ok_or("无效操作")?;
    if action == "create" {
        return Ok(json!(pomodoro_presets::create_in(
            tx,
            decode(&input["input"])?
        )?));
    }
    if action == "reorder" {
        let items: Vec<_> = pomodoro_presets::list_in(tx)?
            .into_iter()
            .filter(|p| !p.archived)
            .collect();
        let ids: Vec<i64> = decode(&input["ids"])?;
        let revision = items
            .iter()
            .map(|r| format!("{}:{}:{}", r.id, r.create_time, r.update_time))
            .collect::<Vec<_>>()
            .join(",");
        if input["revision"] != revision
            || ids.len() != items.len()
            || items.iter().any(|r| !ids.contains(&r.id))
        {
            return Err(CONFLICT.into());
        }
        let now = now_millis();
        for (i, id) in ids.iter().enumerate() {
            tx.execute(
                "UPDATE pomodoro_presets SET sort_order=?1,update_time=max(update_time+1,?2) WHERE id=?3",
                params![(i+1)*1024,now,id],
            ).map_err(error)?;
        }
        return Ok(Value::Null);
    }
    let id = number(input, "id")?;
    let table = if action == "duration" || action == "deleteSession" {
        "pomodoro_sessions"
    } else {
        "pomodoro_presets"
    };
    if table == "pomodoro_presets" && query_preset_by_id(tx, id)?.is_none() {
        return Err(CONFLICT.into());
    }
    let revision: String = tx
        .query_row(
            &format!("SELECT create_time||':'||update_time FROM {table} WHERE id=?1"),
            [id],
            |r| r.get(0),
        )
        .optional()
        .map_err(error)?
        .ok_or(CONFLICT)?;
    if input["revision"] != revision {
        return Err(CONFLICT.into());
    }
    match action {
        "duration" => Ok(json!(pomodoro_history::update_session_in_transaction(
            tx,
            id,
            number(input, "focusMs")?,
            zone
        )?)),
        "update" => {
            let mut patch = input["patch"].clone();
            patch["id"] = json!(id);
            Ok(json!(pomodoro_presets::update_in(tx, decode(&patch)?)?))
        }
        "archive" => {
            let archived: bool = decode(&input["archived"])?;
            if archived && active == Some(id) {
                return Err(CONFLICT.into());
            }
            tx.execute(
                "UPDATE pomodoro_presets SET archived=?1,update_time=max(update_time+1,?2) WHERE id=?3",
                params![archived, now_millis(), id],
            ).map_err(error)?;
            Ok(json!(query_preset_by_id(tx, id)?))
        }
        "deletePreset" | "deleteSession" => {
            if action == "deletePreset" {
                let deletable:bool = tx.query_row(
                  "SELECT archived=1 AND NOT EXISTS(SELECT 1 FROM pomodoro_sessions WHERE preset_id=?1)
                   FROM pomodoro_presets WHERE id=?1",
                   [id],|row|row.get(0)
                ).map_err(error)?;
                if active == Some(id) || !deletable {
                    return Err(CONFLICT.into());
                }
            }
            super::pomodoro_recovery::delete(tx, plugin, table, id, input["confirmed"] == true)?;
            Ok(Value::Null)
        }
        _ => Err("专注操作无效".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::database::plugin_data;

    #[test]
    fn 恢复预设保留活动计时引用且删除期间不能启动() {
        let mut db = Connection::open_in_memory().unwrap();
        crate::database::migrator::ensure_main_schema(&db).unwrap();
        db.execute_batch("INSERT INTO pomodoro_presets(id,name,mode,archived,create_time,update_time) VALUES(1,'focus','countup',1,1,1)").unwrap();
        let tx = capture::transaction(&db).unwrap();
        write(
            &tx,
            "test.focus",
            None,
            &json!({"action":"deletePreset","id":1,"revision":"1:1"}),
            CalendarTimeZone(chrono_tz::UTC),
        )
        .unwrap();
        tx.commit().unwrap();
        assert!(query_preset_by_id(&db, 1).unwrap().is_none());
        assert!(pomodoro_presets::list_in(&db).unwrap().is_empty());
        let id: i64 = db
            .query_row("SELECT id FROM plugin_operations", [], |r| r.get(0))
            .unwrap();
        plugin_data::restore(&mut db, "test.focus", id, None).unwrap();
        let restored = query_preset_by_id(&db, 1).unwrap().unwrap();
        assert!(restored.archived && restored.update_time > 1);
    }

    #[test]
    fn plugin_restores_hidden_focus_notes_atomically() {
        let mut db = Connection::open_in_memory().unwrap();
        crate::database::migrator::ensure_main_schema(&db).unwrap();
        db.execute_batch("INSERT INTO calendar(id,title,color,create_time,update_time) VALUES(1,'focus','red',1,1);
 INSERT INTO contents(id,content,ref_count,create_time,update_time) VALUES(5,'[]',1,1,1);
 INSERT INTO pomodoro_presets(id,name,mode,create_time,update_time) VALUES(1,'focus','countup',1,1);
 INSERT INTO pomodoro_sessions(id,preset_id,start_time,end_time,status,create_time,update_time,calendar_plan) VALUES(1,1,0,1,'completed',1,2,'[]');
 INSERT INTO calendar_event(id,calendar_id,title,detail_content_id,start_date,create_time,update_time) VALUES(10,1,'note',5,0,1,1);
 INSERT INTO pomodoro_calendar_mapping(pomodoro_session_id,calendar_event_id,create_time) VALUES(1,10,1);").unwrap();
        let tx = capture::transaction(&db).unwrap();
        let zone = CalendarTimeZone(chrono_tz::UTC);
        crate::database::calendar::materialize_session_plan(&tx, 1).unwrap();
        let mut request = json!({"action":"deleteSession","id":1,"revision":"1:1"});
        assert_eq!(
            write(&tx, "test.pomodoro", None, &request, zone).unwrap_err(),
            CONFLICT
        );
        request["revision"] = json!("1:2");
        assert_eq!(
            write(&tx, "test.pomodoro", None, &request, zone).unwrap_err(),
            "POMODORO_CONFIRM_NOTES"
        );
        request["confirmed"] = json!(true);
        write(&tx, "test.pomodoro", None, &request, zone).unwrap();
        tx.commit().unwrap();
        let id = db
            .query_row(
                "SELECT id FROM plugin_operations WHERE plugin_id='test.pomodoro'",
                [],
                |row| row.get::<_, i64>(0),
            )
            .unwrap();
        db.execute(
            "INSERT INTO calendar_event(id,calendar_id,title,start_date,create_time,update_time)
          VALUES(10,1,'replacement',0,2,2)",
            [],
        )
        .unwrap();
        assert!(plugin_data::restore(&mut db, "test.pomodoro", id, None).is_err());
        let untouched: (String,i64)=db.query_row(
          "SELECT title,(SELECT COUNT(*) FROM pomodoro_sessions) FROM calendar_event WHERE id=10",
          [],|row|Ok((row.get(0)?,row.get(1)?))
        ).unwrap();
        assert_eq!(untouched, ("replacement".into(), 0));
        db.execute("DELETE FROM calendar_event WHERE id=10", [])
            .unwrap();
        plugin_data::restore(&mut db, "test.pomodoro", id, None).unwrap();
        let state = db.query_row(
            "SELECT r.detail_content_id,c.ref_count,EXISTS(SELECT 1 FROM calendar_event WHERE id=r.id)
             FROM pomodoro_calendar_mapping m JOIN calendar_event_records r ON r.id=m.calendar_event_id
             JOIN contents c ON c.id=r.detail_content_id WHERE m.pomodoro_session_id=1",
            [],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,i64>(1)?,r.get::<_,bool>(2)?))
        ).unwrap();
        assert_eq!(state, (5, 1, false));
    }
}
