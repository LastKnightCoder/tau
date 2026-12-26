//! 写前游标随每份原件保存，当前游标与分片一起提交。旧配置仍由原解码器严格核验。
use super::CaptureConfiguration;
use crate::database::{migrator, replica_json};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

const SQL: &str =
    include_str!("../../../../../packages/db-schema/src/replication/capture-layout.sql");
const STALE: &str = "REPLICA_UPGRADE_STALE: 写入代与资料库或捕获范围不符，保留原件";
const VERSION: &str =
    include_str!("../../../../../packages/db-schema/schema/replication-version.json");

#[derive(Clone, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Cursor {
    id: String,
    last: String,
    count: u64,
    digest: String,
}

pub(crate) fn valid_hash(text: &str) -> bool {
    text.len() == 64
        && text
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn parse(raw: &str) -> Result<(CaptureConfiguration, Option<Cursor>), String> {
    if !raw.contains("\"writeLayout\":") {
        return serde_json::from_str(raw)
            .map(|c| (c, None))
            .map_err(|_| STALE.into());
    }
    let mut value: Value = serde_json::from_str(raw).map_err(|_| STALE)?;
    let head: Cursor = serde_json::from_value(
        value
            .as_object_mut()
            .and_then(|o| o.remove("writeLayout"))
            .ok_or(STALE)?,
    )
    .map_err(|_| STALE)?;
    if !valid_hash(&head.id)
        || !valid_hash(&head.digest)
        || head
            .last
            .parse::<i64>()
            .map_or(true, |id| id < 0 || id.to_string() != head.last)
    {
        return Err(STALE.into());
    }
    Ok((
        serde_json::from_value(value).map_err(|_| STALE)?,
        Some(head),
    ))
}

pub(crate) fn configuration(raw: &str) -> Result<CaptureConfiguration, String> {
    parse(raw).map(|(c, _)| c)
}

fn encoded(config: &CaptureConfiguration, head: Cursor) -> Result<String, String> {
    let mut value = json!(config);
    value["writeLayout"] = json!(head);
    serde_json::to_string(&value).map_err(|e| e.to_string())
}

fn columns(
    db: &Connection,
    config: &CaptureConfiguration,
) -> Result<Vec<(String, String, Vec<Value>)>, String> {
    let raw: String = db
        .query_row(SQL, [json!(config.tables).to_string()], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    let rows: Vec<(String, String, Vec<Value>)> = serde_json::from_str(&raw).map_err(|_| STALE)?;
    if rows.len() != config.tables.len()
        || rows
            .iter()
            .zip(&config.tables)
            .any(|((table, _, fields), name)| {
                table != name || !fields.iter().any(|f| f[4].as_i64().unwrap_or(0) > 0)
            })
    {
        return Err(STALE.into());
    }
    Ok(rows)
}
fn key(id: &str) -> String {
    format!("replica:capture-layout:{id}")
}
fn epoch() -> Result<Value, String> {
    Ok(serde_json::from_str::<Value>(VERSION).map_err(|_| STALE)?["protocolEpoch"].clone())
}
fn state(db: &Connection) -> Result<String, String> {
    db.query_row("SELECT configuration FROM replica_capture_state WHERE id='main' AND schema_cookie=(SELECT schema_version FROM pragma_schema_version)",[],|r|r.get(0)).map_err(|_|STALE.into())
}

pub(crate) fn verify(
    db: &Connection,
    id: &str,
    config: &CaptureConfiguration,
) -> Result<(), String> {
    let (actual, cursor) = parse(&state(db)?)?;
    if actual != *config || cursor.ok_or(STALE)?.id != id {
        return Err(STALE.into());
    }
    let raw = migrator::get_meta(db, &key(id))?.ok_or(STALE)?;
    if format!("{:x}", Sha256::digest(raw.as_bytes())) != id {
        return Err(STALE.into());
    }
    let record: Value = serde_json::from_str(&raw).map_err(|_| STALE)?;
    if record["protocolEpoch"] != epoch()?
        || record["capture"] != json!(config)
        || record["columns"] != json!(columns(db, config)?)
    {
        return Err(STALE.into());
    }
    Ok(())
}

pub(crate) struct Seal {
    previous: String,
    marker: Option<String>,
    revision: i64,
    prior: Vec<(String, String, Vec<Value>)>,
    prior_catalog: Vec<Value>,
    prior_views: Value,
    first: Option<Value>,
    last: Option<Value>,
    through: i64,
}

pub(crate) fn seal(
    db: &Connection,
    config: &CaptureConfiguration,
    marker: Option<String>,
    layout: Option<&str>,
    revision: i64,
) -> Result<Seal, String> {
    let previous = state(db)?;
    let (actual, head) = parse(&previous)?;
    if actual != *config || head.as_ref().map(|h| h.id.as_str()) != layout {
        return Err(STALE.into());
    }
    if let Some(id) = layout {
        verify(db, id, config)?;
    }
    let edge = |order: &str| {
        db.query_row(&format!("SELECT id,transaction_id,payload_hash FROM replica_capture_batches ORDER BY id {order} LIMIT 1"),[],|r|{
        Ok(json!({"id":r.get::<_,i64>(0)?.to_string(),"tx":r.get::<_,String>(1)?,"digest":r.get::<_,String>(2)?}))
    }).optional().map_err(|e|e.to_string())
    };
    let first = edge("ASC")?;
    let last = edge("DESC")?;
    // 上一段确认和最终清理之间可能再次升级，空队列也要延续已确认的批次号。
    let through = match &last {
        Some(v) => v["id"]
            .as_str()
            .ok_or(STALE)?
            .parse::<i64>()
            .map_err(|_| STALE)?,
        None if head.is_some() => {
            prefix(db)?.map_or(Ok(0), |p| p.last.parse::<i64>().map_err(|_| STALE))?
        }
        None => 0,
    };
    if head.is_some_and(|c| c.last != through.to_string()) {
        return Err(STALE.into());
    }
    Ok(Seal {
        previous,
        marker,
        revision,
        prior: columns(db, config)?,
        prior_catalog: crate::database::replica_registration::catalog(db).map_err(|_| STALE)?,
        prior_views: serde_json::from_str(&db.query_row(
            "SELECT json_group_array(json_object('name',name,'sql',sql)) FROM (SELECT name,sql FROM sqlite_schema WHERE type='view' ORDER BY name)", [],|row|row.get::<_,String>(0)).map_err(|_| STALE)?).map_err(|_| STALE)?,

        first,
        last,
        through,
    })
}

impl Seal {
    pub(crate) fn install(
        &self,
        tx: &Connection,
        config: &CaptureConfiguration,
        projections: &[(&str, Option<Vec<&str>>)],
    ) -> Result<String, String> {
        let after = columns(tx, config)?;
        for (name, _, fields) in &self.prior {
            if !after
                .iter()
                .any(|(table, _, next)| name == table && next.starts_with(fields))
            {
                return Err(STALE.into());
            }
        }
        let material = replica_json::canonical_bytes(&json!({
            "version":1,"protocolEpoch":epoch()?,"marker":self.marker,"revision":self.revision,
            "target":migrator::main_schema_version(),"previous":self.previous,"first":self.first,
            "last":self.last,"prior":self.prior,"priorCatalog":self.prior_catalog,"priorViews":self.prior_views,"projections":projections,"capture":config,"columns":after
        }))?;
        let id = format!("{:x}", Sha256::digest(&material));
        tx.execute(
            "INSERT INTO schema_meta(key,value,updated_at) VALUES(?1,?2,?3)",
            params![
                key(&id),
                std::str::from_utf8(&material).map_err(|_| STALE)?,
                crate::database::common::now_millis()
            ],
        )
        .map_err(|e| e.to_string())?;
        let raw = encoded(
            config,
            Cursor {
                id: id.clone(),
                count: 0,
                last: self.through.to_string(),
                digest: id.clone(),
            },
        )?;
        if tx.execute("UPDATE replica_capture_state SET configuration=?1,schema_cookie=(SELECT schema_version FROM pragma_schema_version) WHERE id='main' AND configuration=?2",params![raw,self.previous]).map_err(|e|e.to_string())?!=1 {return Err(STALE.into());}
        Ok(id)
    }
}

pub(super) fn advance(
    db: &Connection,
    raw: &str,
    batch: i64,
    transaction: &str,
    payload: &str,
) -> Result<(), String> {
    if !raw.contains("\"writeLayout\":") {
        return Ok(());
    }
    let (config, head) = parse(raw)?;
    let mut head = head.ok_or(STALE)?;
    if head.last.parse::<i64>().map_err(|_| STALE)? >= batch {
        return Err(STALE.into());
    }
    let boundary = crate::database::replica_upgrade::pending::read(db)?.ok_or(STALE)?;
    if boundary.layout.as_deref() != Some(&head.id) || boundary.configuration() != config {
        return Err(STALE.into());
    }
    head.last = batch.to_string();
    head.digest = replica_json::canonical_hash(&json!([
        head.id,
        head.digest,
        head.last,
        transaction,
        payload
    ]))?;
    head.count = head.count.checked_add(1).ok_or(STALE)?;
    if db.execute("UPDATE replica_capture_state SET configuration=?1 WHERE id='main' AND configuration=?2",params![encoded(&config,head)?,raw]).map_err(|e|e.to_string())?!=1{return Err(STALE.into());}
    Ok(())
}

const PREFIX: &str = "replica:layout-prefix";
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Window {
    writer: String,
    segment: String,
    through: String,
    revision: i64,
}

impl Window {
    pub(crate) fn is_writer(&self) -> bool {
        self.segment == self.writer
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Replay {
    pub segment: String,
    pub profile: String,
    through: String,
    configuration: CaptureConfiguration,
}

fn prefix(db: &Connection) -> Result<Option<Cursor>, String> {
    migrator::get_meta(db, PREFIX)?
        .map(|s| serde_json::from_str(&s).map_err(|_| STALE.into()))
        .transpose()
}

pub(crate) fn confirmed_archive(db: &Connection, through: i64) -> Result<bool, String> {
    let Some(cursor) = prefix(db)? else {
        return Ok(false);
    };
    if !cursor.id.is_empty()
        || cursor.last != through.to_string()
        || cursor.count == 0
        || !valid_hash(&cursor.digest)
    {
        return Ok(false);
    }
    db.query_row(
        "SELECT NOT EXISTS (SELECT 1 FROM replica_capture_parts WHERE batch_id<=?1)",
        [through],
        |r| r.get(0),
    )
    .map_err(|_| STALE.into())
}

fn save_prefix(db: &Connection, cursor: &Cursor) -> Result<(), String> {
    db.execute("INSERT INTO schema_meta(key,value,updated_at) VALUES(?1,?2,?3) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
        params![PREFIX,json!(cursor).to_string(),crate::database::common::now_millis()]).map_err(|e|e.to_string())?;
    Ok(())
}

fn header(db: &Connection, id: i64) -> Result<(CaptureConfiguration, Option<Cursor>), String> {
    let raw: String = db
        .query_row(
            "SELECT configuration FROM replica_capture_batches WHERE id=?1",
            [id],
            |r| r.get(0),
        )
        .map_err(|_| STALE)?;
    parse(&raw)
}

impl Replay {
    pub fn verify_batch(&self, raw: &str, id: i64) -> Result<(), String> {
        let (configuration, cursor) = parse(raw)?;
        if configuration != self.configuration
            || cursor.as_ref().map_or("", |c| c.id.as_str()) != self.segment
            || id > self.through.parse::<i64>().map_err(|_| STALE)?
        {
            return Err(STALE.into());
        }
        Ok(())
    }
}

// 快照固定后用户还会保存，提交前重新核对本机写入的保留空间。
fn check_reserve(db: &Connection) -> Result<(), String> {
    if !crate::database::replica_upgrade::pending::has_space(db, 0)? {
        return Err("REPLICA_STORAGE_FULL: 后台升级空间不足，已保存的本机编辑保留".into());
    }
    Ok(())
}

// 依赖实际队首和本机封口材料判定段归属，不能仅凭 Worker 传来的规则版本删除原件。
pub(crate) fn admit(
    db: &Connection,
    writer: &str,
    window: &Window,
    next: &CaptureConfiguration,
    profile: &Value,
) -> Result<Option<Replay>, String> {
    check_reserve(db)?;
    let (active, tail) = parse(&state(db)?)?;
    let tail = tail.ok_or(STALE)?;
    if window.writer != writer || writer != tail.id || next.tables != active.tables {
        return Err(STALE.into());
    }
    let head: Option<i64> = db
        .query_row("SELECT min(id) FROM replica_capture_batches", [], |r| {
            r.get(0)
        })
        .map_err(|_| STALE)?;
    let (configuration, cursor) = match head {
        Some(id) => header(db, id)?,
        None => (active.clone(), Some(tail.clone())),
    };
    if cursor.as_ref().map_or("", |c| c.id.as_str()) != window.segment {
        return Err(STALE.into());
    }
    let through = window.through.parse::<i64>().map_err(|_| STALE)?;
    if through < 0 {
        return Err(STALE.into());
    }
    // 空末段固定后只允许从已确认位置连续追加。核准不消费这些原件，交接事务会再次验链。
    if head.is_some_and(|id| id > through) {
        let confirmed = prefix(db)?;
        if window.segment != writer
            || window.through
                != confirmed
                    .as_ref()
                    .map_or("0", |cursor| cursor.last.as_str())
            || verify_queue(db, writer, &active, &tail)?.is_none()
        {
            return Err(STALE.into());
        }
    }
    let mut chain = std::collections::BTreeSet::new();
    let mut current = tail.clone();
    let mut expected = active;
    let (revision, layout) = loop {
        if !chain.insert(current.id.clone()) {
            return Err(STALE.into());
        }
        let text = migrator::get_meta(db, &key(&current.id))?.ok_or(STALE)?;
        if format!("{:x}", Sha256::digest(text.as_bytes())) != current.id {
            return Err(STALE.into());
        }
        let record: Value = serde_json::from_str(&text).map_err(|_| STALE)?;
        if record["capture"] != json!(expected)
            || record["protocolEpoch"] != epoch()?
            || record["version"] != 1
        {
            return Err(STALE.into());
        }
        if current.id == window.segment {
            if configuration != expected
                || through > current.last.parse::<i64>().map_err(|_| STALE)?
                || (current.id != writer && window.through != current.last)
            {
                return Err(STALE.into());
            }
            break (record["target"].clone(), record["columns"].clone());
        }
        let (prior, parent) = parse(record["previous"].as_str().ok_or(STALE)?)?;
        let marker = record["marker"]
            .as_str()
            .map(serde_json::from_str::<Value>)
            .transpose()
            .map_err(|_| STALE)?;
        if marker.as_ref().and_then(|m| m["layout"].as_str())
            != parent.as_ref().map(|c| c.id.as_str())
            || prior.source_id != expected.source_id
            || prior.epoch != expected.epoch
            || prior.actor != expected.actor
            || prior.generation != expected.generation
        {
            return Err(STALE.into());
        }
        if let Some(parent) = parent {
            current = parent;
            expected = prior;
        } else {
            if !window.segment.is_empty()
                || prior != configuration
                || record["last"]["id"] != window.through
            {
                return Err(STALE.into());
            }
            break (record["revision"].clone(), record["prior"].clone());
        }
    };
    if revision != window.revision {
        return Err(STALE.into());
    }
    let catalog = profile["definition"]["catalog"].as_array().ok_or(STALE)?;
    for table in layout.as_array().ok_or(STALE)? {
        let columns = catalog
            .iter()
            .find(|t| t["name"] == table[0])
            .and_then(|t| t["columns"].as_array())
            .ok_or(STALE)?;
        let fields = table[2].as_array().ok_or(STALE)?;
        if columns.len() != fields.len()
            || columns.iter().zip(fields).any(|(col, field)| {
                col["name"] != field[0] || col["type"] != field[1] || col["primaryKey"] != field[4]
            })
        {
            return Err(STALE.into());
        }
    }
    if head.is_some() {
        return Ok(Some(Replay {
            profile: next.profile_hash.clone(),
            configuration,
            segment: window.segment.clone(),
            through: window.through.clone(),
        }));
    }
    if window.segment != writer
        || window.through != tail.last
        || (tail.count > 0 && prefix(db)?.as_ref() != Some(&tail))
        || db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM replica_capture_parts)",
                [],
                |r| r.get::<_, bool>(0),
            )
            .map_err(|_| STALE)?
    {
        return Err(STALE.into());
    }
    clear_layout(db, writer)?;
    Ok(None)
}

fn clear_layout(db: &Connection, writer: &str) -> Result<(), String> {
    let mut id = Some(writer.to_string());
    while let Some(layout) = id {
        let raw = migrator::get_meta(db, &key(&layout))?.ok_or(STALE)?;
        if format!("{:x}", Sha256::digest(raw.as_bytes())) != layout {
            return Err(STALE.into());
        }
        let record: Value = serde_json::from_str(&raw).map_err(|_| STALE)?;
        id = record["previous"]
            .as_str()
            .map(parse)
            .transpose()?
            .and_then(|(_, c)| c.map(|c| c.id));
        db.execute("DELETE FROM schema_meta WHERE key=?1", [key(&layout)])
            .map_err(|e| e.to_string())?;
    }
    db.execute("DELETE FROM schema_meta WHERE key=?1", [PREFIX])
        .map_err(|e| e.to_string())?;
    Ok(())
}

// 只撤掉写入代的封装。每个事务仍须由常规捕获按原件和摘要核验后确认。
pub(crate) fn handoff(
    db: &Connection,
    writer: &str,
    config: &CaptureConfiguration,
    next: &CaptureConfiguration,
) -> Result<(), String> {
    check_reserve(db)?;
    verify(db, writer, config)?;
    let (_, cursor) = parse(&state(db)?)?;
    let tail = cursor.ok_or(STALE)?;
    let count = verify_queue(db, writer, config, &tail)?.ok_or(STALE)?;
    let raw = serde_json::to_string(next).map_err(|_| STALE)?;
    let before = db.total_changes();
    if db
        .execute(
            "UPDATE replica_capture_batches SET configuration=?1",
            [&raw],
        )
        .map_err(|e| e.to_string())? as u64
        != count
        || db
            .execute(
                "UPDATE replica_capture_state SET configuration=?1 WHERE id='main'",
                [&raw],
            )
            .map_err(|e| e.to_string())?
            != 1
        || db.total_changes() != before + count + 1
    {
        return Err(STALE.into());
    }
    clear_layout(db, writer)
}

// 按写前游标核对当前代的全部原件，跨多层布局仍交给分代规划器。
pub(crate) fn replay_window(
    db: &Connection,
    writer: &str,
    config: &CaptureConfiguration,
    revision: i64,
) -> Result<Option<Window>, String> {
    verify(db, writer, config)?;
    let raw = migrator::get_meta(db, &key(writer))?.ok_or(STALE)?;
    let record: Value = serde_json::from_str(&raw).map_err(|_| STALE)?;
    let (previous, parent) = parse(record["previous"].as_str().ok_or(STALE)?)?;
    if parent.is_some() || previous != *config || record["revision"] != revision {
        return Ok(None);
    }
    let (_, cursor) = parse(&state(db)?)?;
    let tail = cursor.ok_or(STALE)?;
    let start = prefix(db)?;
    match &start {
        Some(old)
            if old.id.is_empty()
                && record["last"]["id"] == old.last
                && record["last"]["digest"] == old.digest => {}
        None if record["last"].is_null() => {}
        _ => return Ok(None),
    }
    if tail.count == 0 {
        return Ok(None);
    }
    if verify_queue(db, writer, config, &tail)?.is_none() {
        return Ok(None);
    }
    Ok(Some(Window {
        writer: writer.into(),
        segment: writer.into(),
        through: tail.last,
        revision: migrator::main_schema_version(),
    }))
}

fn verify_queue(
    db: &Connection,
    writer: &str,
    config: &CaptureConfiguration,
    tail: &Cursor,
) -> Result<Option<u64>, String> {
    let start = prefix(db)?;
    let mut statement = db.prepare("SELECT CAST(id AS TEXT),transaction_id,payload_hash,configuration FROM replica_capture_batches ORDER BY id").map_err(|_|STALE)?;
    let mut rows = statement.query([]).map_err(|_| STALE)?;
    let mut expected = match start {
        Some(cursor) if cursor.id == writer => cursor,
        prefix => Cursor {
            id: writer.to_owned(),
            count: 0,
            last: prefix.map_or_else(|| "0".into(), |c| c.last),
            digest: writer.to_owned(),
        },
    };
    let confirmed = expected.count;
    while let Some(row) = rows.next().map_err(|_| STALE)? {
        let receipt = crate::database::capture_exchange::CaptureReceipt {
            id: row.get(0).map_err(|_| STALE)?,
            transaction_id: row.get(1).map_err(|_| STALE)?,
            payload_hash: row.get(2).map_err(|_| STALE)?,
        };
        let id = receipt.id.parse::<i64>().map_err(|_| STALE)?;
        let (actual, before) = parse(
            row.get_ref(3)
                .map_err(|_| STALE)?
                .as_str()
                .map_err(|_| STALE)?,
        )?;
        if actual != *config
            || before.as_ref() != Some(&expected)
            || id <= expected.last.parse::<i64>().map_err(|_| STALE)?
        {
            return Ok(None);
        }
        advance_cursor(&mut expected, &receipt)?;
    }
    if &expected != tail {
        return Err(STALE.into());
    }
    Ok(Some(tail.count.checked_sub(confirmed).ok_or(STALE)?))
}

fn advance_cursor(
    current: &mut Cursor,
    receipt: &crate::database::capture_exchange::CaptureReceipt,
) -> Result<(), String> {
    current.digest = replica_json::canonical_hash(&json!([
        current.id,
        current.digest,
        receipt.id,
        receipt.transaction_id,
        receipt.payload_hash
    ]))?;
    current.last = receipt.id.clone();
    current.count = current.count.checked_add(1).ok_or(STALE)?;
    Ok(())
}

pub(crate) fn confirm(
    db: &Connection,
    receipts: &[crate::database::capture_exchange::CaptureReceipt],
) -> Result<(), String> {
    check_reserve(db)?;
    let mut prior = prefix(db)?;
    for receipt in receipts {
        let batch = receipt.id.parse::<i64>().map_err(|_| STALE)?;
        let (_, cursor) = header(db, batch)?;
        let mut current = cursor.unwrap_or_else(|| Cursor {
            id: String::new(),
            count: prior.as_ref().map_or(0, |c| c.count),
            last: "0".into(),
            digest: String::new(),
        });
        if let Some(old) = &prior {
            if batch <= old.last.parse().map_err(|_| STALE)? {
                return Err(STALE.into());
            }
        }
        if !current.id.is_empty() {
            if prior.as_ref().is_some_and(|p| p.id == current.id) {
                if prior.as_ref() != Some(&current) {
                    return Err(STALE.into());
                }
            } else if current.count != 0
                || current.id != current.digest
                || prior.as_ref().is_some_and(|p| p.last != current.last)
            {
                return Err(STALE.into());
            }
            advance_cursor(&mut current, receipt)?;
        } else {
            current.digest = receipt.payload_hash.clone();
            current.last = receipt.id.clone();
            current.count = current.count.checked_add(1).ok_or(STALE)?;
        }
        prior = Some(current);
    }
    save_prefix(db, &prior.ok_or(STALE)?)
}
