use super::capture::CaptureConfiguration;
use rusqlite::Connection;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::sync::{Mutex, OnceLock};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

static RECENT: OnceLock<Mutex<VecDeque<Value>>> = OnceLock::new();
fn hash(value: &[u8]) -> String {
    crate::chunked_sync::hash(value)[..16].to_owned()
}
pub(super) fn context(configuration: &CaptureConfiguration, token: Option<&str>) -> Value {
    let library =
        serde_json::to_vec(&(&configuration.source_id, &configuration.epoch)).unwrap_or_default();
    json!({"library":hash(&library),"actor":hash(configuration.actor.as_bytes()),"syncRound":token.map(|value|format!("native-{}",hash(value.as_bytes()))).unwrap_or_else(||"native".into())})
}
pub(super) fn record(
    configuration: &CaptureConfiguration,
    phase: &'static str,
    action: &'static str,
    bytes: usize,
    event: Option<&str>,
    error: Option<&'static str>,
    tables: &[String],
) {
    emit(
        phase,
        event_detail(configuration, phase, action, bytes, event, error, tables),
    );
}
fn event_detail(
    configuration: &CaptureConfiguration,
    phase: &'static str,
    action: &'static str,
    bytes: usize,
    event: Option<&str>,
    error: Option<&'static str>,
    tables: &[String],
) -> Value {
    let mut value = context(configuration, if phase == "commit" { event } else { None });
    value["version"] = json!(1);
    value["phase"] = json!(phase);
    value["action"] = json!(action);
    value["role"] = json!("source");
    value["count"] = json!(1);
    value["bytes"] = json!(bytes);
    if !tables.is_empty() {
        value["tables"] = json!(tables.iter().take(16).collect::<Vec<_>>());
    }
    if phase == "commit" {
        if let Some(token) = event {
            value["commitHash"] = json!(hash(token.as_bytes()));
        }
    }
    if let Some(event) = event {
        if phase == "commit" {
            value["eventHash"] = json!(hash(event.as_bytes()));
        } else if event.len() == 64 && event.bytes().all(|value| value.is_ascii_hexdigit()) {
            value["eventHash"] = json!(&event[..16]);
        }
    }
    if let Some(error) = error {
        value["errorCode"] = json!(error);
    }
    value
}

pub(super) fn upgrade_phase(
    configuration: &CaptureConfiguration,
    reason: &'static str,
    elapsed: std::time::Duration,
) {
    let mut value = context(configuration, None);
    value["version"] = json!(1);
    value["phase"] = json!("lifecycle");
    value["action"] = json!("upgrade");
    value["role"] = json!("candidate");
    value["reason"] = json!(reason);
    value["state"] = json!(if reason == "started" {
        "requested"
    } else {
        "complete"
    });
    value["durationMs"] = json!(elapsed.as_secs_f64() * 1000.0);
    emit("lifecycle", value);
}

fn emit(phase: &'static str, mut value: Value) {
    value["time"] = json!(SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64);
    if let Ok(mut recent) = RECENT.get_or_init(|| Mutex::new(VecDeque::new())).lock() {
        recent.push_back(value.clone());
        if recent.len() > 128 {
            recent.pop_front();
        }
    }
    let _ = std::panic::catch_unwind(|| crate::logger::info(format!("[replica:{phase}] {value}")));
}
fn identity(db: &Connection) -> Option<(String, String)> {
    let identity = db.query_row(
        "SELECT source_id,epoch,actor_id FROM replica_state WHERE id='main'",
        [],
        |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        },
    );
    let (source, epoch, actor) = match identity {
        Ok(identity) => identity,
        Err(_) => {
            let raw: Result<String, _> = db.query_row(
                "SELECT configuration FROM replica_capture_state WHERE id='main'",
                [],
                |row| row.get(0),
            );
            let Some(configuration) = raw
                .ok()
                .and_then(|raw| serde_json::from_str::<CaptureConfiguration>(&raw).ok())
            else {
                return None;
            };
            (
                configuration.source_id,
                configuration.epoch,
                configuration.actor,
            )
        }
    };
    let library = hash(&serde_json::to_vec(&(source, epoch)).unwrap_or_default());
    Some((library, hash(actor.as_bytes())))
}

pub(super) fn slow_install(
    db: &Connection,
    token: &str,
    elapsed: std::time::Duration,
    queue: std::time::Duration,
    apply: std::time::Duration,
    verify: std::time::Duration,
    commit: std::time::Duration,
) {
    let Some((library, actor)) = identity(db) else {
        return;
    };
    let commit_hash = hash(token.as_bytes());
    let ms = |value: std::time::Duration| value.as_secs_f64() * 1000.0;
    emit(
        "commit",
        json!({
            "version":1,"phase":"commit","action":"summary","role":"source",
            "library":library,"actor":actor,"syncRound":format!("native-{commit_hash}"),
            "commitHash":commit_hash,"durationMs":ms(elapsed),"queueMs":ms(queue),
            "applyMs":ms(apply),"verifyMs":ms(verify),"commitMs":ms(commit)
        }),
    );
}

pub(crate) fn record_history(
    db: &Connection,
    payload: &crate::history_preparation::HistoryPreparationPayload,
    step: &'static str,
    outcome: &'static str,
    code: Option<&'static str>,
    sqlite: Option<i32>,
    elapsed: std::time::Duration,
) {
    // 同一正文只记录阻塞变化、低频样本和首次恢复，避免挤掉同步传输事件。
    static BLOCKED: OnceLock<Mutex<VecDeque<(String, String, std::time::Instant)>>> =
        OnceLock::new();
    let key = hash(
        &serde_json::to_vec(&(
            db.path(),
            &payload.expected_generation,
            &payload.expected_source_id,
            &payload.expected_document_id,
        ))
        .unwrap_or_default(),
    );
    let now = std::time::Instant::now();
    let Ok(mut blocked) = BLOCKED.get_or_init(Default::default).lock() else {
        return;
    };
    let previous = blocked.iter().position(|(id, _, _)| id == &key);
    if outcome == "applied" {
        let Some(i) = previous else { return };
        blocked.remove(i);
    } else {
        let signature = format!("{step}:{outcome}:{code:?}:{sqlite:?}");
        if let Some(i) = previous {
            if blocked[i].1 == signature && blocked[i].2.elapsed().as_secs() < 60 {
                return;
            }
            blocked.remove(i);
        }
        if blocked.len() >= 128 {
            blocked.pop_front();
        }
        blocked.push_back((key, signature, now));
    }
    drop(blocked);
    let mut event = json!({
        "version":1, "phase":"capture", "action":"prepared", "role":"source",
        "syncRound":"native", "table":"contents", "reason":"history",
        "documentHash":hash(payload.expected_document_id.as_bytes()),
        "step":step, "outcome":outcome,"durationMs":elapsed.as_millis() as u64,
    });
    if let Some(code) = code {
        event["errorCode"] = json!(code);
    }
    if let Some(number) = sqlite {
        event["sqliteCode"] = json!(number);
    }
    if let Some((library, actor)) = identity(db) {
        event["library"] = json!(library);
        event["actor"] = json!(actor);
        emit("capture", event);
    } else {
        crate::logger::info(format!("[history-preparation] {event}"));
    }
}

pub(super) fn recent(db: &Connection) -> Vec<Value> {
    let Some((library, actor)) = identity(db) else {
        return Vec::new();
    };
    RECENT
        .get_or_init(|| Mutex::new(VecDeque::new()))
        .lock()
        .map(|recent| {
            recent
                .iter()
                .filter(|event| event["library"] == library && event["actor"] == actor)
                .cloned()
                .collect()
        })
        .unwrap_or_default()
}

pub(super) struct CaptureDiagnostic {
    caller: &'static std::panic::Location<'static>,
    started: Instant,
    capture: Option<Instant>,
    commit: Option<Instant>,
    finished: Option<Instant>,
    configuration: CaptureConfiguration,
    bytes: usize,
    hash: Option<String>,
    complete: bool,
    error: &'static str,
    sqlite_code: Option<i32>,
}
impl CaptureDiagnostic {
    #[track_caller]
    pub(super) fn new(configuration: CaptureConfiguration) -> Self {
        Self {
            caller: std::panic::Location::caller(),
            configuration,
            started: Instant::now(),
            capture: None,
            commit: None,
            finished: None,
            bytes: 0,
            hash: None,
            complete: false,
            error: "REPLICA_TRANSACTION_ABORTED",
            sqlite_code: None,
        }
    }
    pub(super) fn start_capture(&mut self) {
        self.capture = Some(Instant::now());
    }
    pub(super) fn start_commit(&mut self) {
        self.commit = Some(Instant::now());
    }
    pub(super) fn captured(&mut self, bytes: usize, hash: String) {
        self.bytes = bytes;
        self.hash = Some(hash);
    }
    pub(super) fn finish(&mut self, result: &rusqlite::Result<()>) {
        self.finished = Some(Instant::now());
        self.complete = result.is_ok();
        if let Err(rusqlite::Error::SqliteFailure(code, _)) = result {
            self.sqlite_code = Some(code.extended_code);
            self.error = match code.extended_code & 255 {
                rusqlite::ffi::SQLITE_IOERR => "SQLITE_IOERR",
                rusqlite::ffi::SQLITE_BUSY => "SQLITE_BUSY",
                rusqlite::ffi::SQLITE_LOCKED => "SQLITE_LOCKED",
                rusqlite::ffi::SQLITE_FULL => "SQLITE_FULL",
                rusqlite::ffi::SQLITE_READONLY => "SQLITE_READONLY",
                rusqlite::ffi::SQLITE_CORRUPT => "SQLITE_CORRUPT",
                rusqlite::ffi::SQLITE_CONSTRAINT => "SQLITE_CONSTRAINT",
                _ => "REPLICA_TRANSACTION_ABORTED",
            };
        }
    }
}
impl Drop for CaptureDiagnostic {
    fn drop(&mut self) {
        if !self.complete || self.bytes > 0 {
            let mut value = event_detail(
                &self.configuration,
                "capture",
                if self.complete {
                    "transaction"
                } else {
                    "rollback"
                },
                self.bytes,
                self.hash.as_deref(),
                if self.complete {
                    None
                } else {
                    Some(self.error)
                },
                &[],
            );
            if !self.complete {
                // 提交前提前返回也会触发回滚，只记录事务入口，不记录 SQL、路径或业务错误原文。
                let module = self
                    .caller
                    .file()
                    .rsplit(['/', '\\'])
                    .next()
                    .and_then(|name| name.strip_suffix(".rs"))
                    .filter(|name| {
                        name.len() <= 64
                            && name.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
                    });
                value["sourceModule"] = json!(module);
                value["sourceLine"] = json!(self.caller.line());
                value["rollbackStage"] = json!(match (self.commit, self.capture, self.finished) {
                    (Some(_), _, _) => "commit",
                    (_, Some(_), _) => "capture",
                    (_, _, Some(_)) => "rollback",
                    _ => "before-capture",
                });
            }
            if let Some(code) = self.sqlite_code {
                value["sqliteCode"] = json!(code);
            }
            let end = self.finished.unwrap_or_else(Instant::now);
            let ms = |start: Instant, stop: Instant| {
                json!(stop.duration_since(start).as_secs_f64() * 1000.0)
            };
            value["durationMs"] = ms(self.started, end);
            if let Some(start) = self.capture {
                value["captureMs"] = ms(start, self.commit.unwrap_or(end));
            }
            if let Some(start) = self.commit {
                value["commitMs"] = ms(start, end);
            }
            emit("capture", value);
        }
    }
}
