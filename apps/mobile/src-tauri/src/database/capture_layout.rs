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

#[derive(Deserialize, Serialize)]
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
    let through = last.as_ref().map_or(Ok(0), |v| {
        v["id"]
            .as_str()
            .ok_or(STALE)?
            .parse::<i64>()
            .map_err(|_| STALE)
    })?;
    if head.is_some_and(|c| c.last != through.to_string()) {
        return Err(STALE.into());
    }
    Ok(Seal {
        previous,
        marker,
        revision,
        prior: columns(db, config)?,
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
            "last":self.last,"prior":self.prior,"capture":config,"columns":after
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
