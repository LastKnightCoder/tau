//! 已落盘、单一来源且按顺序应用的发布历史，可逐事务证明与现有物化结果相同。
//! 工作库仅保存活跃身份与尚未到达最终值的行；不在这里裁决冲突或改写业务行。
use super::{capture::layout, capture_registration, pending, CaptureScope};
use crate::database::{
    main_connection::MainConnection,
    replica_commit, replica_json, replica_reference_storage,
    replica_snapshot::{self, receipt},
};
use rusqlite::{params, Connection, OpenFlags, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    fs,
    ops::Deref,
    path::{Path, PathBuf},
    time::Instant,
};

#[path = "replica_replay_rows.rs"]
mod rows;
#[path = "replica_replay_storage.rs"]
mod storage;

const FALLBACK: &str = "REPLICA_DISK_REPLAY_UNSUPPORTED";
const INVALID: &str = "REPLICA_REPLAY_INCONSISTENT: 历史与已安装的事实不一致，原件保留";
const STALE: &str = "REPLICA_UPGRADE_STALE";
fn sql(error: rusqlite::Error) -> String {
    error.to_string()
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Step {
    start: Option<Start>,
    verified: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Start {
    profile: Value,
    path: Value,
    zone: i32,
    build: String,
}

pub(crate) struct Session {
    replay: rows::Replay,
    window: Option<layout::Window>,
    start: Start,
    path: PathBuf,
    _lock: fs::File,
    total: i64,
    through: i64,
    pending: Option<(String, i64)>,
    revision: i64,
}

fn remove(path: &Path) {
    let _ = fs::remove_file(path);

    let _ = fs::remove_file(path.with_extension("db-journal"));
}

impl Session {
    fn open(
        file: &Path,
        scope: &CaptureScope,
        dir: &Path,
        mut start: Start,
    ) -> Result<Self, String> {
        let reader =
            Connection::open_with_flags(file, OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(sql)?;
        reader.execute_batch("PRAGMA query_only=ON; PRAGMA cache_size=-2048; PRAGMA mmap_size=0; PRAGMA temp_store=FILE").map_err(sql)?;
        let boundary = pending::read(&reader)?.ok_or(STALE)?;
        boundary.check_writer(&scope.configuration)?;
        let c = &scope.configuration;
        let baseline: Value = serde_json::from_str(include_str!(
            "../../../../../packages/db-schema/schema/replication-baseline.json"
        ))
        .map_err(|_| FALLBACK)?;
        let prior = &baseline["previous"];
        let target = &baseline["profile"];
        if prior["profile"] != c.profile_hash
            || start.profile["hash"] != target["hash"]
            || baseline["schemaRevision"] != super::migrator::main_schema_version()
            || prior["protocolEpoch"] != baseline["protocolEpoch"]
            || start.build.len() > 256
            || start.build.is_empty()
            || !(-840..=840).contains(&start.zone)
            || boundary.profile() != c.profile_hash
            || boundary.has_originals(&reader)?
            || !replica_reference_storage::completed(&reader)?
        {
            return Err(FALLBACK.into());
        }
        let expected = json!({"version":1,"sourceId":c.source_id,"generation":c.generation,"epoch":c.epoch,
        "actor":c.actor,"steps":[{"profile":c.profile_hash,"schemaRevision":prior["revision"]}]});
        let saved = super::migrator::get_meta(&reader, "replica:profile-path")?;
        if start.path != expected
            || saved.is_some_and(|s| serde_json::from_str::<Value>(&s).ok() != Some(expected))
        {
            return Err(FALLBACK.into());
        }
        start.path["steps"]
            .as_array_mut()
            .ok_or(INVALID)?
            .push(json!({"profile":target["hash"],"schemaRevision":baseline["schemaRevision"]}));
        let table = prior["table"].as_str().ok_or(FALLBACK)?;
        // 仅接续构建时记录的空表加列。已有行需要按创建/恢复来源补列，仍由完整规则迁移。
        if !baseline["nullableColumns"].as_array().is_some_and(|items| {
            items
                .iter()
                .any(|i| i["table"] == table && i["previousSql"] == prior["definition"])
        }) || !start.profile["definition"]["catalog"].is_array()
            || !start.profile["definition"]["policies"].is_object()
        {
            return Err(FALLBACK.into());
        }
        let mut compiled = std::mem::take(&mut start.profile);
        let definition = compiled
            .as_object_mut()
            .ok_or(INVALID)?
            .remove("definition")
            .ok_or(INVALID)?;
        let prior_definition =
            super::migrator::get_meta(&reader, &format!("replica:definition:{}", c.profile_hash))?
                .ok_or(FALLBACK)?;
        let mut original: Value = serde_json::from_str(&prior_definition).map_err(|_| INVALID)?;
        let previous = original["catalog"]
            .as_array_mut()
            .ok_or(INVALID)?
            .iter_mut()
            .find(|v| v["name"] == table)
            .ok_or(INVALID)?;
        let changed = definition["catalog"]
            .as_array()
            .ok_or(INVALID)?
            .iter()
            .find(|v| v["name"] == table)
            .ok_or(INVALID)?;
        if previous["sql"] != prior["definition"] && previous["sql"] != changed["sql"] {
            // 实际建表语句的排版可能不同，必须仍是相同的旧列集。
            if previous["columns"].as_array().is_none_or(|v| {
                changed["columns"]
                    .as_array()
                    .is_none_or(|n| n.len() != v.len() + 1 || !n.starts_with(v))
            }) {
                return Err(FALLBACK.into());
            }
        }
        *previous = changed.clone();
        if original != definition {
            return Err(FALLBACK.into());
        }
        drop(original);
        let mut original_sql = Vec::new();
        let tables = compiled["tables"].as_array_mut().ok_or(INVALID)?;
        for def in tables {
            let name = def["name"].as_str().ok_or(INVALID)?;
            let original = target["tables"]
                .as_array()
                .ok_or(INVALID)?
                .iter()
                .find(|t| t["name"] == name)
                .ok_or(FALLBACK)?;
            let actual: String = reader
                .query_row(
                    "SELECT sql FROM sqlite_schema WHERE type='table' AND name=?",
                    [name],
                    |r| r.get(0),
                )
                .map_err(sql)?;
            if def["sql"] != actual {
                return Err(FALLBACK.into());
            }
            original_sql.push(std::mem::replace(&mut def["sql"], original["sql"].clone()));
        }
        if compiled != *target {
            return Err(FALLBACK.into());
        }
        for (table, statement) in compiled["tables"]
            .as_array_mut()
            .ok_or(INVALID)?
            .iter_mut()
            .zip(original_sql)
        {
            table["sql"] = statement
        }
        compiled["definition"] = definition;
        start.profile = compiled;
        let window = match boundary.layout.as_deref() {
            Some(writer) => Some(
                layout::replay_window(
                    &reader,
                    writer,
                    c,
                    prior["revision"].as_i64().ok_or(FALLBACK)?,
                )?
                .ok_or(FALLBACK)?,
            ),
            None => None,
        };
        let reader = storage::original(reader, scope, file, window.as_ref(), &start.profile)?;
        let eligible:bool=reader.query_row("SELECT
     NOT EXISTS(SELECT 1 FROM replica_capture_batches)
     AND NOT EXISTS(SELECT 1 FROM replica_capture_parts)
     AND NOT EXISTS(SELECT 1 FROM replica_identity WHERE table_name=?1)
     AND NOT EXISTS(SELECT 1 FROM replica_unknown_state)
     AND NOT EXISTS(SELECT 1 FROM replica_inbox)
     AND NOT EXISTS(SELECT 1 FROM replica_publication_disputes)
     AND NOT EXISTS(SELECT 1 FROM replica_publication_pending)
     AND NOT EXISTS(SELECT 1 FROM replica_rollup_state)
     AND NOT EXISTS(SELECT 1 FROM replica_reference_index_state)
     AND NOT EXISTS(SELECT 1 FROM replica_reference_targets)
     AND NOT EXISTS(SELECT 1 FROM replica_reference_index)
     AND NOT EXISTS(SELECT 1 FROM replica_publication_links)
     AND NOT EXISTS(SELECT 1 FROM replica_rollup_frames)
     AND NOT EXISTS(SELECT 1 FROM replica_payload_chunks)
     AND NOT EXISTS(SELECT 1 FROM replica_field_objects WHERE length(bytes)>1048576)
     AND NOT EXISTS(SELECT 1 FROM replica_publications WHERE length(manifest)>4194304)
     AND NOT EXISTS(SELECT 1 FROM replica_schema_versions WHERE profile_hash<>?4)
     AND (SELECT count(*) FROM replica_identity)=(SELECT count(*) FROM replica_rows)
     AND NOT EXISTS(SELECT 1 FROM replica_rows WHERE baseline IS NULL AND materialized IS NULL)
     AND NOT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='trigger' AND (tbl_name LIKE 'replica_%' OR tbl_name='schema_meta' COLLATE NOCASE))
     AND NOT EXISTS(SELECT 1 FROM replica_events WHERE equivocated<>0 OR actor<>?2 OR length(payload)>4194304)
     AND NOT EXISTS(SELECT 1 FROM replica_applications WHERE status<>'applied')
     AND NOT EXISTS(SELECT 1 FROM replica_rows WHERE length(materialized)>4194304 OR length(baseline)>4194304)
     AND NOT EXISTS(SELECT 1 FROM schema_meta WHERE key GLOB 'migration:*' OR key IN ('replica:definition:'||?3,'replica:profile:'||?3))
     AND (SELECT count(*) FROM replica_events)=(SELECT count(*) FROM replica_publication_members)
     AND (SELECT count(*) FROM replica_events)=(SELECT count(*) FROM replica_publications)
     AND (SELECT count(*) FROM replica_events)=(SELECT count(*) FROM replica_applications)
     AND EXISTS(SELECT 1 FROM replica_install_context WHERE active=0 AND id='main')",
      params![table,c.actor,target["hash"].as_str(),c.profile_hash],|r|r.get(0)).map_err(sql)?;
        if !eligible {
            return Err(FALLBACK.into());
        }
        let (revision,total,sequence,clock):(i64,i64,i64,i64)=reader.query_row(
       "SELECT revision,(SELECT count(*) FROM replica_events),next_sequence,lamport FROM replica_state
        WHERE id='main' AND source_id=? AND epoch=? AND actor_id=? AND profile_hash=? AND materialized=CAST('replica-rows-v3' AS BLOB)",
       params![c.source_id,c.epoch,c.actor,c.profile_hash],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?))).map_err(sql)?;
        if total < 1 || total != sequence || clock != total {
            return Err(FALLBACK.into());
        }
        let (dictionary, profile) = super::row_basis(&reader)?;
        let expected = json!({"id":std::str::from_utf8(&dictionary).map_err(|_|INVALID)?,"profile":profile,"protocol":1,"epoch":c.epoch,"source":c.source_id,"rows":[]});
        let checkpoint: Vec<u8> = reader
            .query_row(
                "SELECT checkpoint FROM replica_state WHERE id='main'",
                [],
                |r| r.get(0),
            )
            .map_err(sql)?;
        if profile != c.profile_hash
            || dictionary.is_empty()
            || checkpoint != replica_json::canonical_bytes(&expected)?
        {
            return Err(FALLBACK.into());
        }
        let basis = replica_reference_storage::basis(&reader)?;
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        let path = dir.join(format!("replay-{}.db", boundary.id));
        let lock = fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(path.with_extension("lock"))
            .map_err(|e| e.to_string())?;
        if !receipt::lock_temporary(&lock) {
            return Err(STALE.into());
        }
        let context = json!([
            "replay-1",
            boundary.id,
            scope,
            target["hash"],
            start.zone,
            start.build
        ])
        .to_string();
        let key = storage::inputs(&reader, target, &context)?;
        let (work, through) = storage::open(&path, &key, total)?;
        let replay = rows::Replay::new(reader, work, basis, dictionary, target, scope, key)?;
        Ok(Self {
            replay,
            window,
            start,
            path,
            _lock: lock,
            total,
            through,
            pending: None,
            revision,
        })
    }

    fn advance(&mut self, verified: Option<String>) -> Result<Option<Value>, String> {
        let db = &self.replay.work;
        match (self.pending.take(), verified) {
            (Some((nonce, through)), Some(ack)) if nonce == ack => {
                storage::checkpoint(db, &self.replay.key, through)?;
                self.through = through;
            }
            (None, None) => {}
            _ => return Err(STALE.into()),
        }
        if self.through == self.total {
            self.replay.finish()?;
            return Ok(None);
        }
        let started = Instant::now();
        let mut jobs = rows::Jobs::default();
        db.execute_batch("BEGIN IMMEDIATE").map_err(sql)?;
        let mut next = self.through;
        if next < 0 {
            self.replay.seed(&mut jobs)?;
            next = 0;
        }
        while next < self.total && next - self.through < 256 && jobs.items.is_empty() {
            self.replay.apply(next + 1, &mut jobs)?;
            next += 1;
            if super::capture::writing() || started.elapsed().as_millis() >= 28 {
                break;
            }
        }
        let ticket = uuid::Uuid::new_v4().to_string();
        self.pending = Some((ticket.clone(), next));
        let mut response = json!({"status":"checking","completed":self.through.max(0),"total":self.total,"ticket":ticket});
        response["jobs"] = Value::Array(jobs.items);
        Ok(Some(response))
    }

    fn install(
        &self,
        db: &Connection,
        scope: &CaptureScope,
        stamp: &str,
    ) -> Result<Option<(CaptureScope, String, receipt::UpgradeProof)>, String> {
        let previous = &scope.configuration;
        let mut next = scope.clone();
        next.configuration.profile_hash = self.start.profile["hash"]
            .as_str()
            .ok_or(INVALID)?
            .to_owned();
        let revision = self.revision.checked_add(1).ok_or(INVALID)?;
        let path = String::from_utf8(replica_json::canonical_bytes(&self.start.path)?)
            .map_err(|_| INVALID)?;
        let tx = rusqlite::Transaction::new_unchecked(db, TransactionBehavior::Immediate)
            .map_err(sql)?;
        let boundary = pending::read(&tx)?.ok_or(STALE)?;
        if self.window.is_some() {
            super::ready_for_window(&tx, scope)?;
        } else {
            super::ready(&tx, scope)?;
        }
        pending::check_stamp(&tx, stamp, true)?;
        if tx.execute("UPDATE replica_state SET profile_hash=?,revision=? WHERE id='main' AND profile_hash=? AND revision=?",
        params![next.configuration.profile_hash,revision,previous.profile_hash,self.revision]).map_err(sql)?!=1{return Err(STALE.into())}
        super::capture::validate(&tx, &next.configuration).map_err(sql)?;
        super::migrator::set_meta(&tx, "replica:profile-path", &path)?;
        if let Some(window) = &self.window {
            // 这里只核准切换规则，队列仍由捕获规划器按旧水位逐笔确认。
            if pending::install_window(&tx, window, &next.configuration, &self.start.profile)? {
                return Err(STALE.into());
            }
            let key = format!("replica:definition:{}", next.configuration.profile_hash);
            let definition = String::from_utf8(replica_json::canonical_bytes(
                &self.start.profile["definition"],
            )?)
            .map_err(|_| INVALID)?;
            super::migrator::set_meta(&tx, &key, &definition)?;
            tx.commit().map_err(sql)?;
            return Ok(None);
        }
        tx.execute(
            "UPDATE replica_capture_state SET configuration=? WHERE id='main'",
            [serde_json::to_string(&next.configuration).map_err(|_| INVALID)?],
        )
        .map_err(sql)?;
        capture_registration::remember_profile(&tx, &next.configuration, &self.start.profile)?;
        pending::finish(&tx, previous, &next.configuration)?;
        tx.commit().map_err(sql)?;
        boundary.cleanup(db);
        Ok(Some((
            next,
            replica_commit::token(db)?,
            receipt::UpgradeProof::complete(revision, self.start.zone),
        )))
    }
}

pub(crate) fn run<D: Deref<Target = MainConnection>>(
    scope: &CaptureScope,
    id: &str,
    step: Step,
    dir: &Path,
    acquire: impl Fn() -> Result<D, String>,
) -> Result<Value, String> {
    let mut installed = None;
    let result = replica_snapshot::replay_snapshot(scope, id, |file, stamp, slot| {
        if let Some(start) = step.start {
            if slot.is_some() || step.verified.is_some() {
                return Err(STALE.into());
            }
            let session = Session::open(file, scope, dir, start)?;
            let reply = json!({"status":"started","completed":session.through.max(0),"total":session.total});
            *slot = Some(session);
            return Ok(reply);
        }
        let state = slot.as_mut().ok_or(STALE)?;
        if super::capture::writing() {
            return Ok(json!({"status":"busy"}));
        }
        if let Some(reply) = state.advance(step.verified)? {
            return Ok(reply);
        }
        let state = slot.take().ok_or(STALE)?;
        let path = state.path.clone();
        let active = acquire()?;
        installed = state.install(&active, scope, stamp)?;
        drop(active);
        drop(state.replay);
        remove(&path);
        let _ = fs::remove_file(path.with_extension("lock"));
        Ok(json!({"status":"installed"}))
    });
    if let Some((next, stamp, proof)) = installed {
        let _ = proof.persist(next, &stamp, dir, acquire);
        // 交接给离线规划器之前，归还回放解码器已经释放的临时页，不在业务连接锁内清理。
        storage::release_unused();
        return Ok(json!({"status":"installed"}));
    }
    match result {
        Err(code) if code == FALLBACK => Ok(json!({"status":"unsupported"})),
        other => other,
    }
}
