use rusqlite::params;
use tauri::AppHandle;

use super::pomodoro_common::{
    format_db_error, now_millis, query_preset_by_id, refresh_binding, resolve_binding,
    validate_active_context, with_active, MIN_FOCUS_MS,
};
use super::pomodoro_cycle::{enter_phase, settle, skip_break, PhaseStep};
use super::pomodoro_types::{
    ActivePomodoro, PomodoroCommandContext, PomodoroCycleState, PomodoroPauseSpan, PomodoroPhase,
    PomodoroSession, StartPomodoroSessionPayload, StopPomodoroSessionPayload,
    UpdatePomodoroBindingPayload,
};
use crate::database::calendar_time::CalendarTimeZone;
use crate::database::schema;

fn log_session(event: &str, session: &PomodoroSession) {
    crate::logger::info(format!(
        "[pomodoro] {event} session_id={} start_at={} expected_ms={:?} pause_total_ms={} status={} cycle_id={:?} phase={:?} round={:?} waiting={}",
        session.id,
        session.start_time,
        session.expected_ms,
        session.pause_total_ms,
        session.status,
        session.cycle.as_ref().map(|cycle| cycle.cycle_id),
        session.cycle.as_ref().map(|cycle| cycle.phase),
        session.cycle.as_ref().map(|cycle| cycle.round),
        session.cycle.as_ref().is_some_and(|cycle| cycle.waiting.is_some()),
    ));
}

/// 倒计时到点后在同一事务里落库，成功后才推进槽位。
/// 落库失败时槽位不变，下次调用重试，不会重复记。
pub(crate) fn settle_active(
    app: &AppHandle,
    slot: &mut Option<ActivePomodoro>,
    time_zone: CalendarTimeZone,
) -> Result<Option<PomodoroSession>, String> {
    settle_active_at(app, slot, time_zone, now_millis())
}

pub(super) fn settle_active_at(
    app: &AppHandle,
    slot: &mut Option<ActivePomodoro>,
    time_zone: CalendarTimeZone,
    now: i64,
) -> Result<Option<PomodoroSession>, String> {
    if let Some(active) = slot.as_mut() {
        let conn = schema::open_active_database(app)?;
        if conn.database_name() != active.db_name
            || schema::database_generation(&conn)? != active.generation
        {
            return Err("DATABASE_REPLACED: 专注所属资料库已变化".into());
        }
        refresh_binding(&conn, &mut active.session);
    }
    let Some(active) = slot.as_ref() else {
        return Ok(None);
    };
    let (next, mut records) = settle(&active.session, now);
    let changed = next.as_ref() != Some(&active.session);
    if changed {
        let due_at = active.session.start_time
            + active.session.pause_total_ms
            + active.session.expected_ms.unwrap_or(0);
        log_session("settle-start", &active.session);
        crate::logger::info(format!(
            "[pomodoro] settle-timing due_at={due_at} processed_at={now} delay_ms={} records={}",
            now - due_at,
            records.len(),
        ));
    }
    if !records.is_empty() {
        if let Err(error) = insert_finished_sessions(
            app,
            &mut records,
            time_zone,
            &active.db_name,
            &active.generation,
            None,
        ) {
            crate::logger::warn(format!("[pomodoro] settle-failed: {error}"));
            return Err(error);
        }
    }
    if changed {
        match &next {
            Some(session) => log_session("settle-complete", session),
            None => crate::logger::info("[pomodoro] cycle-completed"),
        }
    }
    match next {
        Some(session) => slot.as_mut().unwrap().session = session,
        None => *slot = None,
    }
    Ok(records.pop())
}

// ── 会话命令 ──

#[tauri::command]
pub async fn pomodoro_get_active_session(
    app: AppHandle,
    time_zone: CalendarTimeZone,
    context: Option<PomodoroCommandContext>,
) -> Result<Option<PomodoroSession>, String> {
    // 前台轮询会校验库代次，不能在窗口线程等待写入或增量捕获释放连接。
    tauri::async_runtime::spawn_blocking(move || read_active_session(app, time_zone, context))
        .await
        .map_err(|error| error.to_string())?
}

pub(super) fn read_active_session(
    app: AppHandle,
    time_zone: CalendarTimeZone,
    context: Option<PomodoroCommandContext>,
) -> Result<Option<PomodoroSession>, String> {
    with_active(&app, |slot, _| {
        validate_active_context(&app, slot, context.as_ref())?;
        settle_active(&app, slot, time_zone)?;
        super::pomodoro_plugin::check_timer(
            slot,
            context.as_ref().and_then(|ctx| ctx.check.as_ref()),
        )?;
        Ok(slot.as_ref().map(|a| a.session.clone()))
    })
}

#[tauri::command]
pub fn pomodoro_start_session(
    app: AppHandle,
    time_zone: CalendarTimeZone,
    payload: StartPomodoroSessionPayload,
) -> Result<PomodoroSession, String> {
    let conn = schema::open_active_database(&app)?;
    let generation = schema::database_generation(&conn)?;
    if conn.database_name() != payload.expected_database_name
        || generation != payload.expected_generation
    {
        return Err("DATABASE_REPLACED: 专注目标所属资料库已变化".into());
    }
    let preset = query_preset_by_id(&conn, payload.preset_id)?
        .ok_or_else(|| "POMODORO_PRESET_NOT_FOUND: 预设不存在".to_string())?;
    if preset.archived {
        return Err("POMODORO_PRESET_ARCHIVED: 预设已归档".to_string());
    }
    let binding = resolve_binding(&conn, payload.target.as_ref())?;
    drop(conn);
    let now = now_millis();
    let expected_ms = payload.expected_ms.filter(|v| *v > 0);
    let minute = 60_000;
    // 倒计时且轮数 ≥ 2 才是循环；预设快照进会话，运行中改预设不影响这一组
    let cycle = expected_ms
        .filter(|_| preset.mode == "countdown" && preset.rounds > 1)
        .map(|focus_ms| PomodoroCycleState {
            cycle_id: now,
            rounds: preset.rounds,
            round: 1,
            phase: PomodoroPhase::Focus,
            focus_ms,
            break_ms: preset.break_min * minute,
            long_break_ms: preset.long_break_min * minute,
            auto_advance: preset.auto_advance,
            waiting: None,
        });
    let session = PomodoroSession {
        id: now,
        preset_id: preset.id,
        start_time: now,
        end_time: None,
        expected_ms,
        focus_ms: 0,
        pause_total_ms: 0,
        pause_count: 0,
        pauses: vec![],
        status: "running".to_string(),
        create_time: now,
        update_time: now,
        bound_event_id: binding.bound_event_id,
        bound_todo_id: binding.bound_todo_id,
        bound_title: binding.bound_title,
        cycle_id: None,
        cycle_round: None,
        cycle,
    };
    // "无活动会话"检查与放入在同一临界区：并发 start 只有一个能成功
    with_active(&app, |slot, db_name| {
        let conn = schema::open_active_database(&app)?;
        if conn.database_name() != payload.expected_database_name
            || schema::database_generation(&conn)? != generation
        {
            return Err("DATABASE_REPLACED: 资料库已切换".into());
        }
        if let Some(expected) = &payload.expected_preset_revision {
            let actual = query_preset_by_id(&conn, preset.id)?.ok_or("POMODORO_CONFLICT")?;
            if actual != preset
                || *expected != format!("{}:{}", actual.create_time, actual.update_time)
            {
                return Err("POMODORO_CONFLICT".into());
            }
            super::pomodoro_plugin::check_target(
                &conn,
                payload.target.as_ref(),
                payload.target_created_at,
            )?;
        }
        drop(conn);
        settle_active(&app, slot, time_zone)?;
        if slot.is_some() {
            return Err("POMODORO_ACTIVE_EXISTS: 已有进行中的专注".to_string());
        }
        *slot = Some(ActivePomodoro {
            db_name: db_name.to_string(),
            generation,
            preset_name: preset.name.clone(),
            session: session.clone(),
        });
        log_session("session-started", &session);
        Ok(session)
    })
}

/// 运行或暂停中的会话改绑/解除绑定目标（仅修改内存活动会话，落库时一并写入）。
#[tauri::command]
pub fn pomodoro_update_binding(
    app: AppHandle,
    payload: UpdatePomodoroBindingPayload,
    time_zone: CalendarTimeZone,
) -> Result<Option<PomodoroSession>, String> {
    let conn = schema::open_active_database(&app)?;
    if conn.database_name() != payload.expected_database_name
        || schema::database_generation(&conn)? != payload.expected_generation
    {
        return Err("DATABASE_REPLACED: 专注目标所属资料库已变化".into());
    }
    let binding = resolve_binding(&conn, payload.target.as_ref())?;
    drop(conn);
    with_active(&app, |slot, _| {
        let conn = schema::open_active_database(&app)?;
        if conn.database_name() != payload.expected_database_name
            || schema::database_generation(&conn)? != payload.expected_generation
        {
            return Err("DATABASE_REPLACED: 专注目标所属资料库已变化".into());
        }
        super::pomodoro_plugin::check_target(
            &conn,
            payload.target.as_ref(),
            payload.target_created_at,
        )?;
        drop(conn);
        settle_active(&app, slot, time_zone)?;
        super::pomodoro_plugin::check_timer(slot, payload.check.as_ref())?;
        let Some(active) = slot.as_mut() else {
            return Err("POMODORO_NO_ACTIVE: 没有进行中的专注".to_string());
        };
        if active.db_name != payload.expected_database_name
            || active.generation != payload.expected_generation
        {
            return Err("DATABASE_REPLACED: 专注目标所属资料库已变化".into());
        }
        active.session.bound_event_id = binding.bound_event_id;
        active.session.bound_todo_id = binding.bound_todo_id;
        active.session.bound_title = binding.bound_title;
        active.session.update_time = now_millis().max(active.session.update_time + 1);
        log_session("binding-updated", &active.session);
        Ok(Some(active.session.clone()))
    })
}

#[tauri::command]
pub fn pomodoro_pause_session(
    app: AppHandle,
    time_zone: CalendarTimeZone,
    context: Option<PomodoroCommandContext>,
) -> Result<Option<PomodoroSession>, String> {
    with_active(&app, |slot, _| {
        validate_active_context(&app, slot, context.as_ref())?;
        settle_active(&app, slot, time_zone)?;
        super::pomodoro_plugin::check_timer(
            slot,
            context.as_ref().and_then(|ctx| ctx.check.as_ref()),
        )?;
        let Some(active) = slot.as_mut() else {
            return Err("POMODORO_NO_ACTIVE: 没有进行中的专注".to_string());
        };
        let waiting = active
            .session
            .cycle
            .as_ref()
            .is_some_and(|c| c.waiting.is_some());
        if active.session.status != "running" || waiting {
            return Err("POMODORO_NOT_RUNNING: 专注不在运行状态".to_string());
        }
        let now = now_millis();
        active.session.pauses.push(PomodoroPauseSpan {
            start: now,
            end: None,
        });
        active.session.pause_count += 1;
        active.session.status = "paused".to_string();
        active.session.update_time = now.max(active.session.update_time + 1);
        log_session("session-paused", &active.session);
        Ok(Some(active.session.clone()))
    })
}

#[tauri::command]
pub fn pomodoro_resume_session(
    app: AppHandle,
    time_zone: CalendarTimeZone,
    context: Option<PomodoroCommandContext>,
) -> Result<Option<PomodoroSession>, String> {
    with_active(&app, |slot, _| {
        validate_active_context(&app, slot, context.as_ref())?;
        settle_active(&app, slot, time_zone)?;
        super::pomodoro_plugin::check_timer(
            slot,
            context.as_ref().and_then(|ctx| ctx.check.as_ref()),
        )?;
        let Some(active) = slot.as_mut() else {
            return Err("POMODORO_NO_ACTIVE: 没有进行中的专注".to_string());
        };
        if active.session.status != "paused" {
            return Err("POMODORO_NOT_PAUSED: 专注不在暂停状态".to_string());
        }
        let now = now_millis();
        if let Some(last) = active.session.pauses.last_mut() {
            if last.end.is_none() {
                last.end = Some(now);
            }
        }
        active.session.pause_total_ms = active
            .session
            .pauses
            .iter()
            .map(|p| p.end.unwrap_or(now) - p.start)
            .sum::<i64>()
            .max(0);
        active.session.status = "running".to_string();
        active.session.update_time = now.max(active.session.update_time + 1);
        log_session("session-resumed", &active.session);
        Ok(Some(active.session.clone()))
    })
}

#[tauri::command]
pub fn pomodoro_stop_session(
    app: AppHandle,
    payload: StopPomodoroSessionPayload,
    time_zone: CalendarTimeZone,
    context: Option<PomodoroCommandContext>,
) -> Result<Option<PomodoroSession>, String> {
    with_active(&app, |slot, _| {
        validate_active_context(&app, slot, context.as_ref())?;
        super::pomodoro_plugin::check_timer(slot, payload.check.as_ref())?;
        let single = slot
            .as_ref()
            .is_some_and(|active| active.session.cycle.is_none());
        let had_session = slot.is_some();
        let completed = settle_active(&app, slot, time_zone)?;
        let plugin_check = context.as_ref().and_then(|ctx| ctx.check.as_ref());
        super::pomodoro_plugin::check_timer(slot, plugin_check)?;
        if had_session && slot.is_none() {
            return Ok(if single { completed } else { None });
        }
        super::pomodoro_plugin::check_timer(slot, payload.check.as_ref())?;
        let plugin = context.as_ref().and_then(|c| c.plugin_id.as_deref());
        finish_active(
            slot,
            &payload,
            plugin_check.is_some(),
            now_millis(),
            |active, row| {
                insert_finished_sessions(
                    &app,
                    std::slice::from_mut(row),
                    time_zone,
                    &active.db_name,
                    &active.generation,
                    plugin,
                )
            },
        )
    })
}

// 原始暂停区间和修订留在槽位中，写入失败时可以用同一快照重试。
fn finish_active(
    slot: &mut Option<ActivePomodoro>,
    payload: &StopPomodoroSessionPayload,
    plugin_command: bool,
    now: i64,
    save: impl FnOnce(&ActivePomodoro, &mut PomodoroSession) -> Result<(), String>,
) -> Result<Option<PomodoroSession>, String> {
    let active = slot
        .as_ref()
        .ok_or("POMODORO_NO_ACTIVE: 没有进行中的专注")?;
    let mut session = active.session.clone();
    log_session("session-stop-request", &session);
    if payload.discard {
        *slot = None;
        return Ok(None);
    }
    // 休息中或停住等确认时结束只收组，没有要记的专注
    if let Some(cycle) = &session.cycle {
        if cycle.phase != PomodoroPhase::Focus || cycle.waiting.is_some() {
            crate::logger::info("[pomodoro] session-stopped saved=false reason=rest-or-waiting");
            *slot = None;
            return Ok(None);
        }
    }
    if session.status == "paused" {
        if let Some(last) = session.pauses.last_mut() {
            if last.end.is_none() {
                last.end = Some(now);
            }
        }
    }
    let pause_total_ms = session
        .pauses
        .iter()
        .map(|p| p.end.unwrap_or(now) - p.start)
        .sum::<i64>()
        .max(0);
    let mut focus_ms = (now - session.start_time - pause_total_ms).max(0);
    let mut end_time = now;
    // 倒计时在后台到点时 WebView 已挂起，回到前台才收尾：专注时长与结束时刻按到点那一刻记，
    // 不把锁屏后多出的时间算进去
    if let Some(expected) = session.expected_ms.filter(|value| focus_ms > *value) {
        focus_ms = expected;
        end_time = session.start_time + pause_total_ms + expected;
    }
    // 对齐桌面端：不足 5 分钟不落库，直接丢弃
    if focus_ms < MIN_FOCUS_MS {
        crate::logger::info(format!(
            "[pomodoro] session-stopped session_id={} saved=false reason=too-short focus_ms={focus_ms}",
            session.id,
        ));
        *slot = None;
        return Ok(None);
    }
    session.end_time = Some(end_time);
    session.focus_ms = focus_ms;
    session.pause_total_ms = pause_total_ms;
    session.status = if payload.as_complete || (plugin_command && session.expected_ms.is_none()) {
        "completed"
    } else {
        "stopped"
    }
    .to_string();
    session.update_time = now;
    crate::logger::info(format!(
        "[pomodoro] session-stop-timing session_id={} ended_at={end_time} processed_at={now} delay_ms={} as_complete={}",
        session.id,
        now - end_time,
        payload.as_complete,
    ));
    session.cycle_id = session.cycle.as_ref().map(|c| c.cycle_id);
    session.cycle_round = session.cycle.as_ref().map(|c| c.round);
    session.cycle = None;
    save(active, &mut session)?;
    *slot = None;
    Ok(Some(session))
}

/// 跳过休息：普通休息进下一轮专注，长休息直接收组
#[tauri::command]
pub fn pomodoro_skip_break(
    app: AppHandle,
    time_zone: CalendarTimeZone,
    context: Option<PomodoroCommandContext>,
) -> Result<Option<PomodoroSession>, String> {
    with_active(&app, |slot, _| {
        validate_active_context(&app, slot, context.as_ref())?;
        settle_active(&app, slot, time_zone)?;
        super::pomodoro_plugin::check_timer(
            slot,
            context.as_ref().and_then(|ctx| ctx.check.as_ref()),
        )?;
        let Some(active) = slot.as_mut() else {
            return Err("POMODORO_NO_ACTIVE: 没有进行中的专注".to_string());
        };
        let step = active
            .session
            .cycle
            .as_ref()
            .and_then(skip_break)
            .ok_or_else(|| "POMODORO_NOT_IN_BREAK: 当前不在休息".to_string())?;
        match step {
            PhaseStep::Done => *slot = None,
            PhaseStep::Phase { phase, round } => {
                enter_phase(&mut active.session, phase, round, now_millis())
            }
        }
        match slot.as_ref() {
            Some(active) => log_session("break-skipped", &active.session),
            None => crate::logger::info("[pomodoro] break-skipped cycle_completed=true"),
        }
        Ok(slot.as_ref().map(|a| a.session.clone()))
    })
}

/// 停住等确认时继续：进入待开始的阶段
#[tauri::command]
pub fn pomodoro_advance_phase(
    app: AppHandle,
    time_zone: CalendarTimeZone,
    context: Option<PomodoroCommandContext>,
) -> Result<Option<PomodoroSession>, String> {
    with_active(&app, |slot, _| {
        validate_active_context(&app, slot, context.as_ref())?;
        settle_active(&app, slot, time_zone)?;
        super::pomodoro_plugin::check_timer(
            slot,
            context.as_ref().and_then(|ctx| ctx.check.as_ref()),
        )?;
        let Some(active) = slot.as_mut() else {
            return Err("POMODORO_NO_ACTIVE: 没有进行中的专注".to_string());
        };
        let Some(cycle) = active.session.cycle.as_ref() else {
            return Err("POMODORO_NOT_WAITING: 没有待开始的阶段".to_string());
        };
        let Some(next) = cycle.waiting.as_ref().map(|w| w.next) else {
            return Err("POMODORO_NOT_WAITING: 没有待开始的阶段".to_string());
        };
        // 停在专注结束后时 round 还是上一轮，进入专注要 +1
        let round = if next == PomodoroPhase::Focus {
            cycle.round + 1
        } else {
            cycle.round
        };
        enter_phase(&mut active.session, next, round, now_millis());
        log_session("phase-advanced", &active.session);
        Ok(Some(active.session.clone()))
    })
}

/// 已结束的专注落库（同一事务）：会话与日历联动一起提交，失败时整体回滚
fn insert_finished_sessions(
    app: &AppHandle,
    sessions: &mut [PomodoroSession],
    time_zone: CalendarTimeZone,
    database_name: &str,
    generation: &str,
    plugin: Option<&str>,
) -> Result<(), String> {
    let mut conn = schema::open_active_database(app)?;
    if conn.database_name() != database_name || schema::database_generation(&conn)? != generation {
        return Err("DATABASE_REPLACED: 专注所属资料库已变化".into());
    }
    let mut commit = |db: &mut rusqlite::Connection| {
        let tx = crate::database::capture::transaction(&db)
            .map_err(|e| format_db_error("POMODORO_STOP_FAILED", "begin transaction", e))?;
        for session in sessions.iter_mut() {
            insert_finished_session(&tx, session, time_zone)?;
        }
        tx.commit()
            .map_err(|e| format_db_error("POMODORO_STOP_FAILED", "commit session", e))?;
        Ok(())
    };
    match plugin {
        Some(id) => crate::database::plugin_events::with_plugin(&mut conn, id, commit),
        None => commit(&mut conn),
    }
}

fn insert_finished_session(
    tx: &rusqlite::Transaction,
    session: &mut PomodoroSession,
    time_zone: CalendarTimeZone,
) -> Result<(), String> {
    refresh_binding(tx, session);
    tx.execute(
        "INSERT INTO pomodoro_sessions \
         (preset_id, start_time, end_time, expected_ms, focus_ms, pause_total_ms, pause_count, pauses, status, \
          create_time, update_time, bound_event_id, bound_todo_id, bound_title, cycle_id, cycle_round) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)",
        params![
            session.preset_id,
            session.start_time,
            session.end_time,
            session.expected_ms,
            session.focus_ms,
            session.pause_total_ms,
            session.pause_count,
            serde_json::to_string(&session.pauses)
                .map_err(|e| format_db_error("POMODORO_STOP_FAILED", "serialize pauses", e))?,
            session.status,
            session.create_time,
            session.update_time,
            session.bound_event_id,
            session.bound_todo_id,
            session.bound_title,
            session.cycle_id,
            session.cycle_round,
        ],
    )
    .map_err(|e| format_db_error("POMODORO_STOP_FAILED", "insert session", e))?;
    session.id = tx.last_insert_rowid();
    let preset_name = query_preset_by_id(tx, session.preset_id)
        .ok()
        .flatten()
        .map(|preset| preset.name)
        .unwrap_or_else(|| "未知".to_string());
    let calendar_title = session
        .bound_title
        .as_deref()
        .map(str::trim)
        .filter(|title| !title.is_empty())
        .unwrap_or(&preset_name);
    let session_end = session.end_time.unwrap_or(session.start_time);
    crate::database::calendar::create_calendar_events_for_session(
        tx,
        session.id,
        calendar_title,
        session.start_time,
        session_end,
        time_zone,
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::super::pomodoro_common::{parse_session_row, SESSION_COLUMNS};
    use super::super::pomodoro_types::PomodoroBindTarget;
    use super::*;
    use rusqlite::Connection;

    #[test]
    fn 停止写入失败保留暂停快照并允许原版本重试() {
        let session: PomodoroSession = serde_json::from_value(serde_json::json!({
            "id":1,"presetId":1,"startTime":0,"focusMs":0,"pauseTotalMs":0,
            "pauseCount":1,"pauses":[{"start":310000}],"status":"paused",
            "createTime":1,"updateTime":310000
        }))
        .unwrap();
        let mut slot = Some(ActivePomodoro {
            db_name: "test".into(),
            generation: "a".into(),
            preset_name: "work".into(),
            session: session.clone(),
        });
        let payload = StopPomodoroSessionPayload {
            as_complete: false,
            discard: false,
            check: None,
        };
        let result = finish_active(&mut slot, &payload, true, 320000, |_, _| {
            Err("rollback".into())
        });
        assert!(result.is_err());
        assert_eq!(slot.as_ref().unwrap().session, session);
        let saved = finish_active(&mut slot, &payload, true, 340000, |_, _| Ok(()))
            .unwrap()
            .unwrap();
        assert_eq!((saved.focus_ms, saved.pause_total_ms), (310000, 30000));
        assert!(slot.is_none());
        slot = Some(ActivePomodoro {
            db_name: "test".into(),
            generation: "a".into(),
            preset_name: "work".into(),
            session,
        });
        let discard = StopPomodoroSessionPayload {
            discard: true,
            ..payload
        };
        assert!(
            finish_active(&mut slot, &discard, true, 350000, |_, _| panic!(
                "确认放弃后不应落库"
            ))
            .unwrap()
            .is_none()
        );
        assert!(slot.is_none());
    }

    fn test_db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        crate::database::migrator::ensure_main_schema(&conn).unwrap();
        conn
    }

    #[test]
    fn binding_resolves_todo_backed_event_refreshes_title_and_writes_calendar_title() {
        let mut conn = test_db();
        conn.execute(
            "INSERT INTO pomodoro_presets (id, name, mode, duration_min, sort_order, archived, create_time, update_time)
             VALUES (1, '深度专注', 'countdown', 25, 0, 0, 1, 1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO todo_group (id, title, sort_index, is_archived, create_time, update_time)
             VALUES (1, '默认', 0, 0, 1, 1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO todo_item (id, group_id, title, is_completed, is_archived, create_time, update_time)
             VALUES (42, 1, '整理发版说明', 0, 0, 1, 1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO calendar (id, create_time, update_time, title, color, archived)
             VALUES (1, 1, 1, '日程', '#000', 0)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO calendar_event (id, create_time, update_time, calendar_id, title, start_date, todo_item_id)
             VALUES (11, 1, 1, 1, '整理发版说明（初版）', 1700000000000, 42)",
            [],
        )
        .unwrap();

        let binding =
            resolve_binding(&conn, Some(&PomodoroBindTarget::Event { event_id: 11 })).unwrap();
        assert_eq!(binding.bound_event_id, Some(11));
        assert_eq!(binding.bound_todo_id, Some(42));
        assert_eq!(binding.bound_title.as_deref(), Some("整理发版说明（初版）"));

        // 专注期间日程改名，落库前应刷新为最新标题并写入番茄日历事件
        conn.execute(
            "UPDATE calendar_event SET title = '整理发版说明（终稿）' WHERE id = 11",
            [],
        )
        .unwrap();

        let mut session = PomodoroSession {
            id: 0,
            preset_id: 1,
            start_time: 1_700_000_000_000,
            end_time: Some(1_700_001_500_000),
            expected_ms: Some(1_500_000),
            focus_ms: 1_500_000,
            pause_total_ms: 0,
            pause_count: 0,
            pauses: vec![],
            status: "completed".to_string(),
            create_time: 1_700_000_000_000,
            update_time: 1_700_001_500_000,
            bound_event_id: binding.bound_event_id,
            bound_todo_id: binding.bound_todo_id,
            bound_title: binding.bound_title,
            cycle_id: None,
            cycle_round: None,
            cycle: None,
        };

        let tx = conn.transaction().unwrap();
        insert_finished_session(&tx, &mut session, CalendarTimeZone(chrono_tz::UTC)).unwrap();
        tx.commit().unwrap();

        let loaded = conn
            .query_row(
                &format!("SELECT {SESSION_COLUMNS} FROM pomodoro_sessions WHERE id = ?1"),
                params![session.id],
                parse_session_row,
            )
            .unwrap();
        assert_eq!(loaded.bound_event_id, Some(11));
        assert_eq!(loaded.bound_todo_id, Some(42));
        assert_eq!(loaded.bound_title.as_deref(), Some("整理发版说明（终稿）"));

        let cal_title: String = conn
            .query_row(
                "SELECT e.title FROM pomodoro_calendar_mapping m
                 JOIN calendar_event e ON e.id = m.calendar_event_id
                 WHERE m.pomodoro_session_id = ?1",
                params![session.id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(cal_title, "🍅 整理发版说明（终稿）");
    }
}
