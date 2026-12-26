use super::capture::CaptureConfiguration;
use rusqlite::Connection;
use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

pub(super) const INSTALL_METADATA: &[&str] = &[
    "replica_events",
    "replica_field_objects",
    "replica_inbox",
    "replica_applications",
    "replica_publications",
    "replica_publication_members",
    "replica_publication_links",
    "replica_schema_versions",
    "replica_rollup_state",
];

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RollupWitness {
    pub id: String,
    pub manifest: String,
    pub payload: Option<String>,
}
fn invalid() -> String {
    "REPLICA_ROLLUP_INVALID: 滚动见证与实际安装不符，原材料保留".into()
}
fn hash(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|v| v.is_ascii_digit() || (b'a'..=b'f').contains(&v))
}
fn counter(value: &Value) -> Result<i64, String> {
    let text = value.as_str().ok_or_else(invalid)?;
    let number = text.parse::<i64>().map_err(|_| invalid())?;
    if number < 0 || number.to_string() != text {
        return Err(invalid());
    }
    Ok(number)
}

fn known_profiles(
    db: &Connection,
    material: &Value,
    protocol_epoch: u64,
) -> Result<BTreeSet<String>, String> {
    let mut profiles = material["profiles"]
        .as_array()
        .ok_or_else(invalid)?
        .iter()
        .map(|value| value.as_str().map(str::to_owned).ok_or_else(invalid))
        .collect::<Result<BTreeSet<_>, _>>()?;
    let version: Value = serde_json::from_str(include_str!(
        "../../../../../packages/db-schema/schema/replication-version.json"
    ))
    .map_err(|_| invalid())?;
    let mut epochs = BTreeSet::from([protocol_epoch]);
    for epoch in version["compatibleReadEpochs"]
        .as_array()
        .ok_or_else(invalid)?
    {
        epochs.insert(epoch.as_u64().ok_or_else(invalid)?);
    }
    let mut query=db.prepare("SELECT profile_hash,protocol_epoch,schema_revision,material FROM replica_schema_versions").map_err(|_|invalid())?;
    let mut rows = query.query([]).map_err(|_| invalid())?;
    while let Some(row) = rows.next().map_err(|_| invalid())? {
        let hash: String = row.get(0).map_err(|_| invalid())?;
        let epoch: i64 = row.get(1).map_err(|_| invalid())?;
        let revision: i64 = row.get(2).map_err(|_| invalid())?;
        let bytes: Vec<u8> = row.get(3).map_err(|_| invalid())?;
        if epoch <= 0
            || !epochs.contains(&(epoch as u64))
            || revision <= 0
            || bytes.len() > 64 * 1024 * 1024
        {
            return Err(invalid());
        }
        let saved: Value = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
        if saved.as_object().is_none_or(|value| value.len() != 4)
            || saved["version"] != 1
            || !saved["tables"].is_array()
            || !saved["schemaNames"].is_array()
            || saved["fingerprint"]["version"] != 1
            || super::replica_json::canonical_hash(&saved["fingerprint"]).map_err(|_| invalid())?
                != hash
        {
            return Err(invalid());
        }
        profiles.insert(hash);
    }
    Ok(profiles)
}
fn manifest(
    witness: &RollupWitness,
    configuration: &CaptureConfiguration,
    protocol_epoch: u64,
) -> Result<Value, String> {
    if witness.manifest.len() > 4 * 1024 * 1024
        || !hash(&witness.id)
        || format!("{:x}", Sha256::digest(witness.manifest.as_bytes())) != witness.id
    {
        return Err(invalid());
    }
    let value: Value = serde_json::from_str(&witness.manifest).map_err(|_| invalid())?;
    if value
        .as_object()
        .is_none_or(|obj| obj.len() != 14 + usize::from(obj.contains_key("fieldRoots")))
        || value.to_string() != witness.manifest
        || value["format"] != "tau-replica-rollup"
        || value["version"] != 1
        || protocol_epoch < 1
        || value["protocolEpoch"].as_u64() != Some(protocol_epoch)
        || value["schemaRevision"].as_u64().is_none_or(|v| v == 0)
        || value["source"] != configuration.source_id
        || value["epoch"] != configuration.epoch
    {
        return Err(invalid());
    }
    let profiles = value["profiles"].as_array().ok_or_else(invalid)?;
    let mut unique = BTreeSet::new();
    for item in profiles {
        let profile = item.as_str().ok_or_else(invalid)?;
        if !hash(profile) || !unique.insert(profile) {
            return Err(invalid());
        }
    }
    if profiles.last().and_then(Value::as_str) != Some(configuration.profile_hash.as_str())
        || !profiles.contains(&value["original"]["profile"])
    {
        return Err(invalid());
    }
    for header in [&value["original"], &value["current"]] {
        if header.as_object().is_none_or(|value| value.len() != 6)
            || header["protocol"] != 1
            || header["source"] != configuration.source_id
            || header["epoch"] != configuration.epoch
            || header["id"].as_str().is_none_or(str::is_empty)
            || header["rows"]
                .as_array()
                .is_none_or(|rows| !rows.is_empty())
        {
            return Err(invalid());
        }
    }
    if value["original"]["id"] != value["current"]["id"]
        || value["current"]["profile"] != configuration.profile_hash
    {
        return Err(invalid());
    }
    counter(&value["clock"])?;
    for field in ["baselineRowCount", "currentRowCount"] {
        if value[field]
            .as_u64()
            .is_none_or(|v| v > 9_007_199_254_740_991)
        {
            return Err(invalid());
        }
    }
    let mut counts = BTreeMap::<&str, u64>::new();
    let mut parts = BTreeSet::new();
    for part in value["parts"].as_array().ok_or_else(invalid)? {
        if part.as_object().is_none_or(|value| value.len() != 5) {
            return Err(invalid());
        }
        let kind = part["kind"].as_str().ok_or_else(invalid)?;
        let digest = part["hash"].as_str().ok_or_else(invalid)?;
        if ![
            "anchor", "profiles", "current", "origins", "metadata", "frames",
        ]
        .contains(&kind)
            || !hash(digest)
            || !parts.insert((kind, digest))
        {
            return Err(invalid());
        }
        let items = part["items"]
            .as_u64()
            .filter(|v| *v > 0 && *v <= 1000)
            .ok_or_else(invalid)?;
        if part["rawBytes"]
            .as_u64()
            .is_none_or(|v| v == 0 || v > 65 * 1024 * 1024)
            || part["bytes"]
                .as_u64()
                .is_none_or(|v| v == 0 || v > 128 * 1024 * 1024)
        {
            return Err(invalid());
        }
        *counts.entry(kind).or_default() += items;
    }
    if counts.get("anchor") != Some(&1)
        || counts.get("profiles").copied().unwrap_or(0) != profiles.len() as u64
        || counts.get("current").copied().unwrap_or(0)
            != value["currentRowCount"].as_u64().ok_or_else(invalid)?
    {
        return Err(invalid());
    }
    Ok(value)
}

pub(super) fn verify(
    db: &Connection,
    witness: &RollupWitness,
    configuration: &CaptureConfiguration,
) -> Result<(), String> {
    let version: Value = serde_json::from_str(include_str!(
        "../../../../../packages/db-schema/schema/replication-version.json"
    ))
    .map_err(|_| invalid())?;
    verify_readable(db, witness, configuration, &version)
}
fn verify_readable(
    db: &Connection,
    witness: &RollupWitness,
    configuration: &CaptureConfiguration,
    version: &Value,
) -> Result<(), String> {
    if witness.manifest.len() > 4 * 1024 * 1024 {
        return Err(invalid());
    }
    let value: Value = serde_json::from_str(&witness.manifest).map_err(|_| invalid())?;
    let current = version["protocolEpoch"].as_u64().ok_or_else(invalid)?;
    if value["format"] == "tau-replica-archive" {
        return verify_archive(db, witness, configuration, current, &value);
    }
    if witness.payload.is_some() {
        return Err(invalid());
    }
    let epoch = value["protocolEpoch"].as_u64().ok_or_else(invalid)?;
    if epoch != current
        && !(version["compatibleReadEpochs"]
            .as_array()
            .is_some_and(|all| all.contains(&Value::from(epoch))))
    {
        return Err(invalid());
    }
    verify_for_epoch(db, witness, configuration, epoch)
}
fn verify_for_epoch(
    db: &Connection,
    witness: &RollupWitness,
    configuration: &CaptureConfiguration,
    protocol_epoch: u64,
) -> Result<(), String> {
    let material = manifest(witness, configuration, protocol_epoch)?;
    super::replica_field_objects::verify_rollup(db, protocol_epoch, material.get("fieldRoots"))?;
    let profiles = known_profiles(db, &material, protocol_epoch)?;
    let (saved_hash, saved): (String, Vec<u8>) = db
        .query_row(
            "SELECT manifest_hash,manifest FROM replica_rollup_state WHERE id='main'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(|_| invalid())?;
    if saved_hash != witness.id || saved != witness.manifest.as_bytes() {
        return Err(invalid());
    }
    if db
        .prepare("SELECT 1 FROM replica_rollup_frames LIMIT 1")
        .map_err(|_| invalid())?
        .exists([])
        .map_err(|_| invalid())?
    {
        return Err(invalid());
    }
    verify_material(
        db,
        configuration,
        &material,
        &profiles,
        material["original"].clone(),
        None,
    )
}

fn verify_archive_profile(
    db: &Connection,
    task: &Value,
    configuration: &CaptureConfiguration,
) -> Result<(), String> {
    if task["profile"] == configuration.profile_hash {
        return Ok(());
    }
    let raw = super::migrator::get_meta(db, "replica:profile-path")?.ok_or_else(invalid)?;
    if raw.len() > 65536 {
        return Err(invalid());
    }
    let path: Value = serde_json::from_str(&raw).map_err(|_| invalid())?;
    let steps = path["steps"].as_array().ok_or_else(invalid)?;
    if path["version"] != 1
        || path["sourceId"] != configuration.source_id
        || path["generation"] != configuration.generation
        || path["actor"] != configuration.actor
        || path["epoch"] != configuration.epoch
        || !steps
            .last()
            .is_some_and(|v| v["profile"] == configuration.profile_hash)
    {
        return Err(invalid());
    }
    let mut previous = 0;
    let mut seen = BTreeSet::new();
    for step in steps {
        let revision = step["schemaRevision"].as_u64().ok_or_else(invalid)?;
        let key = step["profile"].as_str().ok_or_else(invalid)?;
        if revision <= previous
            || !hash(key)
            || !seen.insert(key)
            || (step["profile"] == task["profile"]
                && revision > task["schemaRevision"].as_u64().ok_or_else(invalid)?)
        {
            return Err(invalid());
        }
        previous = revision;
    }
    if !seen.contains(task["profile"].as_str().ok_or_else(invalid)?) {
        return Err(invalid());
    }
    Ok(())
}

fn verify_archive(
    db: &Connection,
    witness: &RollupWitness,
    configuration: &CaptureConfiguration,
    epoch: u64,
    value: &Value,
) -> Result<(), String> {
    let task = &value["task"];
    let body;
    let content = match (&witness.payload, value["version"].as_u64()) {
        (None, Some(1)) if task.get("objects").is_none() => value,
        (Some(raw), Some(2)) if task["objects"] == true && raw.len() <= 256 * 1024 => {
            body = serde_json::from_str::<Value>(raw).map_err(|_| invalid())?;
            if value["payload"] != format!("{:x}", Sha256::digest(raw.as_bytes()))
                || value["payload"] != super::replica_json::canonical_hash(&body)?
                || value["frames"] != body["pages"]["frames"]
                || value["covered"] != body["header"]["covered"]
                || !body["basis"].as_str().is_some_and(hash)
                || !value["files"]["hash"].as_str().is_some_and(hash)
            {
                return Err(invalid());
            }
            &body
        }
        _ => return Err(invalid()),
    };
    let header = &content["header"];
    let pages = &content["pages"];
    let cut = counter(&value["clock"])?;
    if !super::replica_reference_storage::archived(db)? {
        return Err(invalid());
    }
    if witness.manifest.len() > 256 * 1024
        || !hash(&witness.id)
        || format!("{:x}", Sha256::digest(witness.manifest.as_bytes())) != witness.id
        || super::replica_json::canonical_hash(value)? != witness.id
        || epoch != 1
        || task["protocolEpoch"] != epoch
        || task["source"] != configuration.source_id
        || task["epoch"] != configuration.epoch
        || !task["target"].as_str().is_some_and(hash)
        || task["checkpoint"] != header["original"]["id"]
        || header["source"] != task["source"]
        || header["epoch"] != task["epoch"]
        || header["protocolEpoch"] != epoch
        || header["schemaRevision"] != task["schemaRevision"]
        || header["original"] != header["current"]
        || header["original"]["source"] != configuration.source_id
        || header["original"]["epoch"] != configuration.epoch
        || header["original"]["profile"] != task["profile"]
        || header["profiles"].as_array().and_then(|v| v.last()) != Some(&task["profile"])
        || cut == 0
        || cut > counter(&header["clock"])?
    {
        return Err(invalid());
    }
    verify_archive_profile(db, task, configuration)?;
    let frames: u64 = pages["frames"]["count"].as_u64().ok_or_else(invalid)?;
    let count: u64 = db
        .query_row("SELECT count(*) FROM replica_rollup_frames", [], |row| {
            row.get(0)
        })
        .map_err(|_| invalid())?;
    if count>frames || (count==0)!=(frames==0) || db.query_row("SELECT EXISTS(SELECT 1 FROM replica_rollup_state) OR EXISTS(SELECT 1 FROM replica_rollup_frames WHERE manifest_hash<>unhex(?1) OR length(encoding_hash)<>32)",[&witness.id],|row|row.get::<_,bool>(0)).map_err(|_|invalid())? {
      return Err(invalid());
    }
    super::replica_field_objects::verify_archive(
        db,
        pages["fields"]["count"].as_u64().ok_or_else(invalid)?,
    )?;
    let profiles = known_profiles(db, header, epoch)?;
    let mut original = header["original"].clone();
    original["archive"] = serde_json::json!({"root":witness.id,"target":task["target"],"clock":value["clock"],"covered":task["candidate"]});
    verify_material(
        db,
        configuration,
        header,
        &profiles,
        original,
        Some((cut, &task["candidate"])),
    )
}

fn verify_material(
    db: &Connection,
    configuration: &CaptureConfiguration,
    material: &Value,
    profiles: &BTreeSet<String>,
    original: Value,
    archive: Option<(i64, &Value)>,
) -> Result<(), String> {
    let (checkpoint, clock, sequence, actor): (Vec<u8>, i64, i64, String) = db
        .query_row(
            "SELECT checkpoint,lamport,next_sequence,actor_id FROM replica_state WHERE id='main'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .map_err(|_| invalid())?;
    if serde_json::from_slice::<Value>(&checkpoint).map_err(|_| invalid())? != original
        || clock != counter(&material["clock"])?
        || actor != configuration.actor
    {
        return Err(invalid());
    }
    let (rows, baseline): (u64, u64) = db
        .query_row(
            "SELECT count(COALESCE(materialized,baseline)),count(baseline) FROM replica_rows",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(|_| invalid())?;
    if Some(rows) != material["currentRowCount"].as_u64()
        || Some(baseline) != material["baselineRowCount"].as_u64()
    {
        return Err(invalid());
    }
    for table in [
        "replica_outbox",
        "replica_capture_batches",
        "replica_publication_pending",
        "replica_publication_links",
        "replica_publication_disputes",
        "replica_unknown_state",
    ] {
        if db
            .prepare(&format!("SELECT 1 FROM {table} LIMIT 1"))
            .map_err(|_| invalid())?
            .exists([])
            .map_err(|_| invalid())?
        {
            return Err(invalid());
        }
    }
    let covered = material["covered"].as_object().ok_or_else(invalid)?;
    if db.prepare("SELECT 1 FROM replica_inbox i WHERE status<>'known' OR detail IS NOT NULL OR event_id IS NULL OR NOT EXISTS(SELECT 1 FROM replica_events e WHERE e.id=i.event_id) LIMIT 1").map_err(|_|invalid())?.exists([]).map_err(|_|invalid())? {return Err(invalid());}
    let mut expected = BTreeMap::new();
    for (actor, value) in covered {
        if actor.is_empty() || actor.len() > 256 || actor.contains('#') {
            return Err(invalid());
        }
        expected.insert(actor.clone(), counter(value)?);
    }
    let settled =
        include_str!("../../../../../packages/db-schema/src/replication/replica-event-settled.sql");
    let mut query = db.prepare(&format!("SELECT e.actor,e.sequence,e.lamport,e.id,e.payload,e.equivocated,{settled} FROM replica_events e LEFT JOIN replica_applications a ON a.event_id=e.id ORDER BY e.actor,e.sequence")).map_err(|_|invalid())?;
    let mut rows = query.query([]).map_err(|_| invalid())?;
    let mut actual = BTreeMap::<String, i64>::new();
    let mut floor = 0;
    if let Some((cut, candidate)) = archive {
        floor = cut;
        for (actor, sequence) in candidate.as_object().ok_or_else(invalid)? {
            let sequence = counter(sequence)?;
            if sequence > 0 && actor == &configuration.actor {
                return Err(invalid());
            }
            actual.insert(actor.clone(), sequence);
        }
    }
    while let Some(row) = rows.next().map_err(|_| invalid())? {
        let actor: String = row.get(0).map_err(|_| invalid())?;
        let sequence: i64 = row.get(1).map_err(|_| invalid())?;
        let lamport: i64 = row.get(2).map_err(|_| invalid())?;
        let id: String = row.get(3).map_err(|_| invalid())?;
        let payload = super::local_compaction::packet(db, row.get(4).map_err(|_| invalid())?)?;
        let equivocated: i64 = row.get(5).map_err(|_| invalid())?;
        let settled: Option<bool> = row.get(6).map_err(|_| invalid())?;
        let event: Value = serde_json::from_slice(&payload).map_err(|_| invalid())?;
        let next = actual
            .get(&actor)
            .copied()
            .unwrap_or(0)
            .checked_add(1)
            .ok_or_else(invalid)?;
        if sequence != next
            || equivocated != 0
            || settled != Some(true)
            || id != format!("{actor}#{sequence}")
            || event["id"] != id
            || event["actor"] != actor
            || event["source"] != configuration.source_id
            || event["epoch"] != configuration.epoch
            || counter(&event["sequence"])? != sequence
            || counter(&event["clock"])? != lamport
            || lamport <= floor
            || lamport > clock
            || !profiles.contains(event["profile"].as_str().ok_or_else(invalid)?)
        {
            return Err(invalid());
        }
        actual.insert(actor, sequence);
    }
    if actual
        .iter()
        .any(|(actor, sequence)| expected.get(actor).copied().unwrap_or(0) != *sequence)
        || expected
            .iter()
            .any(|(actor, sequence)| actual.get(actor).copied().unwrap_or(0) != *sequence)
        || actual.get(&configuration.actor).copied().unwrap_or(0) != sequence
    {
        return Err(invalid());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::params;

    #[test]
    fn schema_fingerprint_matches_javascript_numeric_and_utf16_key_order() {
        let value: Value = serde_json::from_str(
            "{\"\u{e000}\":2,\"😀\":1,\"z\":1e21,\"a\":0.000001,\"zero\":-0.0}",
        )
        .unwrap();
        let expected = "{\"a\":0.000001,\"z\":1e+21,\"zero\":0,\"😀\":1,\"\u{e000}\":2}";
        assert_eq!(
            super::super::replica_json::canonical_hash(&value).unwrap(),
            format!("{:x}", Sha256::digest(expected.as_bytes()))
        );
    }

    #[test]
    fn archive_install_requires_the_exact_payload_bound_to_the_root() {
        use super::super::replica_json::{canonical_bytes, canonical_hash};
        use serde_json::json;
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(include_str!(
            "../../../../../packages/db-schema/schema/main/54_replication.sql"
        ))
        .unwrap();
        let configuration = CaptureConfiguration {
            source_id: "library".into(),
            generation: "generation".into(),
            epoch: "epoch".into(),
            actor: "joined".into(),
            profile_hash: "a".repeat(64),
            tables: vec!["facts".into()],
        };
        let mut anchor = json!({
            "protocol":1,"source":"library","epoch":"epoch","profile":configuration.profile_hash,
            "id":"original-baseline","rows":[]
        });
        let target = "b".repeat(64);
        let covered = json!({"writer":"1"});
        let frames = json!({"count":1,"height":0,"hash":"c".repeat(64)});
        let mut payload = json!({
            "basis":"d".repeat(64),
            "header":{
                "format":"tau-replica-rollup","version":1,"protocolEpoch":1,
                "source":"library","epoch":"epoch","schemaRevision":52,"clock":"1",
                "original":anchor,"current":anchor,"profiles":[configuration.profile_hash],
                "covered":covered,"currentRowCount":0,"baselineRowCount":0
            },
            "pages":{"frames":frames,"fields":{"height":0,"count":0,"hash":"e".repeat(64)}}
        });
        let root = json!({
            "format":"tau-replica-archive","version":2,"clock":"1","covered":covered,
            "frames":frames,"files":{"height":0,"count":3,"hash":"f".repeat(64)},
            "payload":canonical_hash(&payload).unwrap(),
            "task":{
                "source":"library","epoch":"epoch","profile":configuration.profile_hash,
                "schemaRevision":52,"protocolEpoch":1,"target":target,"candidate":covered,
                "objects":true,"checkpoint":"original-baseline"
            }
        });
        let mut witness = RollupWitness {
            id: canonical_hash(&root).unwrap(),
            manifest: String::from_utf8(canonical_bytes(&root).unwrap()).unwrap(),
            payload: Some(String::from_utf8(canonical_bytes(&payload).unwrap()).unwrap()),
        };
        anchor["archive"] =
            json!({"root":witness.id,"target":target,"clock":"1","covered":covered});
        db.execute(
            "INSERT INTO replica_state VALUES('main','library','epoch',?1,'joined',0,1,0,?2,CAST('replica-rows-v3-archive-v1' AS BLOB))",
            params![configuration.profile_hash, canonical_bytes(&anchor).unwrap()],
        ).unwrap();
        db.execute(
            "INSERT INTO replica_rollup_frames VALUES(unhex(?1),zeroblob(32))",
            [&witness.id],
        )
        .unwrap();
        verify(&db, &witness, &configuration).unwrap();
        // 正文结构和行数仍相同，仅替换边界摘要也必须拒绝。
        payload["basis"] = json!("a".repeat(64));
        witness.payload = Some(String::from_utf8(canonical_bytes(&payload).unwrap()).unwrap());
        assert!(verify(&db, &witness, &configuration).is_err());
        witness.payload = None;
        assert!(verify(&db, &witness, &configuration).is_err());
    }

    #[test]
    fn rollup_witness_requires_explicit_epoch_and_exact_installed_originals() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(include_str!(
            "../../../../../packages/db-schema/schema/main/54_replication.sql"
        ))
        .unwrap();
        let configuration = CaptureConfiguration {
            source_id: "library".into(),
            generation: "generation".into(),
            epoch: "epoch".into(),
            actor: "joined".into(),
            profile_hash: "a".repeat(64),
            tables: vec!["facts".into()],
        };
        let header = serde_json::json!({"protocol":1,"source":"library","epoch":"epoch","profile":configuration.profile_hash,"id":"original-baseline","rows":[]});
        let material = serde_json::json!({"format":"tau-replica-rollup","version":1,"protocolEpoch":1,"source":"library","epoch":"epoch","schemaRevision":52,"original":header,"current":header,"baselineRowCount":0,"currentRowCount":0,"profiles":[configuration.profile_hash],"covered":{"other":"1"},"clock":"1","parts":[{"kind":"anchor","hash":"b".repeat(64),"items":1,"rawBytes":10,"bytes":10},{"kind":"profiles","hash":"c".repeat(64),"items":1,"rawBytes":10,"bytes":10}]});
        let text = material.to_string();
        let witness = RollupWitness {
            id: format!("{:x}", Sha256::digest(text.as_bytes())),
            manifest: text,
            payload: None,
        };
        db.execute(
            "INSERT INTO replica_rollup_state VALUES('main',?1,?2)",
            params![witness.id, witness.manifest.as_bytes()],
        )
        .unwrap();
        db.execute(
            "INSERT INTO replica_state VALUES('main','library','epoch',?1,'joined',0,1,0,?2,x'01')",
            params![configuration.profile_hash, header.to_string().as_bytes()],
        )
        .unwrap();
        let event = serde_json::json!({"id":"other#1","actor":"other","sequence":"1","clock":"1","source":"library","epoch":"epoch","profile":configuration.profile_hash});
        db.execute(
            "INSERT INTO replica_events VALUES('other#1','other',1,1,?1,0)",
            [event.to_string().as_bytes()],
        )
        .unwrap();
        let outcome = |reason: &str, subject: &str| {
            serde_json::json!({
                "event":"other#1","status":"conflict","reason":reason,
                "conflictId":serde_json::json!(["constraint",subject,reason]).to_string()
            })
            .to_string()
        };
        db.execute(
            "INSERT INTO replica_applications VALUES('other#1','conflict',?1)",
            [outcome("noncausal-dependency", "other#1")],
        )
        .unwrap();
        assert!(verify_for_epoch(&db, &witness, &configuration, 1).is_err());
        db.execute(
            "UPDATE replica_applications SET detail=?1",
            [outcome("SQLITE_CONSTRAINT_UNIQUE", "wrong#1")],
        )
        .unwrap();
        assert!(verify_for_epoch(&db, &witness, &configuration, 1).is_err());
        db.execute(
            "UPDATE replica_applications SET detail=?1",
            [outcome("SQLITE_CONSTRAINT_UNIQUE", "other#1")],
        )
        .unwrap();
        verify_for_epoch(&db, &witness, &configuration, 1).unwrap();
        verify_readable(
            &db,
            &witness,
            &configuration,
            &serde_json::json!({"protocolEpoch":2,"compatibleReadEpochs":[1]}),
        )
        .unwrap();
        assert!(verify_readable(
            &db,
            &witness,
            &configuration,
            &serde_json::json!({"protocolEpoch":2,"compatibleReadEpochs":[]})
        )
        .is_err());
        let fingerprint = serde_json::json!({"version":1,"tables":[]});
        let profile_hash = super::super::replica_json::canonical_hash(&fingerprint).unwrap();
        let public =
            serde_json::json!({"version":1,"tables":[],"schemaNames":[],"fingerprint":fingerprint});
        db.execute(
            "INSERT INTO replica_schema_versions VALUES(?1,1,2,?2)",
            params![profile_hash, public.to_string().as_bytes()],
        )
        .unwrap();
        verify_for_epoch(&db, &witness, &configuration, 1).unwrap();
        db.execute_batch(
            "SAVEPOINT unsupported_material;UPDATE replica_schema_versions SET protocol_epoch=2",
        )
        .unwrap();
        assert!(verify_for_epoch(&db, &witness, &configuration, 1)
            .unwrap_err()
            .contains("ROLLUP_INVALID"));
        db.execute_batch("ROLLBACK TO unsupported_material;RELEASE unsupported_material")
            .unwrap();
        db.execute_batch(
            "SAVEPOINT damaged_material;UPDATE replica_schema_versions SET material=x'7B7D'",
        )
        .unwrap();
        assert!(verify_for_epoch(&db, &witness, &configuration, 1)
            .unwrap_err()
            .contains("ROLLUP_INVALID"));
        db.execute_batch("ROLLBACK TO damaged_material;RELEASE damaged_material")
            .unwrap();
        verify_for_epoch(&db, &witness, &configuration, 1).unwrap();
        let before: Vec<u8> = db
            .query_row("SELECT checkpoint FROM replica_state", [], |row| row.get(0))
            .unwrap();
        db.execute_batch("SAVEPOINT damage;UPDATE replica_state SET checkpoint=x'7B7D'")
            .unwrap();
        assert!(verify_for_epoch(&db, &witness, &configuration, 1)
            .unwrap_err()
            .contains("ROLLUP_INVALID"));
        db.execute_batch("ROLLBACK TO damage;RELEASE damage")
            .unwrap();
        assert_eq!(
            db.query_row("SELECT checkpoint FROM replica_state", [], |row| row
                .get::<_, Vec<u8>>(0))
                .unwrap(),
            before
        );
        verify_for_epoch(&db, &witness, &configuration, 1).unwrap();
        db.execute_batch("DELETE FROM replica_rollup_state")
            .unwrap();
        assert!(verify_for_epoch(&db, &witness, &configuration, 1)
            .unwrap_err()
            .contains("ROLLUP_INVALID"));
    }
}
