//! Cross-check a portable scalar against the original SQLite transaction before acknowledging it.
use super::{
    capture_exchange::{read_batch, CaptureReceipt, CaptureScope},
    replica_field_objects::{self, Install},
    replica_json, replica_native, replica_reference_storage,
    replica_row_reencoding::{decode_sql_key, encode_sql_key},
};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

const INVALID: &str = "REPLICA_CAPTURE_FIELD_MISMATCH";
type Key = (String, Vec<u8>);
#[derive(Clone)]
struct Claims {
    keys: Vec<usize>,
    fields: BTreeMap<usize, BTreeSet<String>>,
}
pub(super) fn verified_profile(
    db: &Connection,
    profile_hash: &str,
    witness: Option<&str>,
) -> Result<Value, String> {
    let saved: Option<Vec<u8>> = db
        .query_row(
            "SELECT material FROM replica_schema_versions WHERE profile_hash=?1",
            [profile_hash],
            |r| r.get(0),
        )
        .optional()
        .map_err(|_| INVALID)?;
    let profile: Value = if let Some(bytes) = saved {
        let mut material: Value = serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
        material.get_mut("fingerprint").ok_or(INVALID)?.take()
    } else {
        serde_json::from_str(
            witness
                .filter(|s| s.len() <= 64 * 1024 * 1024)
                .ok_or(INVALID)?,
        )
        .map_err(|_| INVALID)?
    };
    if replica_json::canonical_hash(&profile)? != profile_hash {
        return Err(INVALID.into());
    }
    Ok(profile)
}

pub(super) fn verify(
    db: &Connection,
    scope: &CaptureScope,
    receipts: &[CaptureReceipt],
    install: &Install,
    witness: Option<&str>,
) -> Result<bool, String> {
    if install.claims.is_empty() {
        return Ok(false);
    }
    let config = &scope.configuration;
    let profile_hash = super::replica_upgrade::pending::applied_profile(db, config)?;
    let profile = verified_profile(db, &profile_hash, witness)?;
    let tables = profile["tables"].as_array().ok_or(INVALID)?;
    let basis = replica_reference_storage::basis(db)?;
    let mut events: BTreeMap<i64, BTreeMap<Key, Claims>> = BTreeMap::new();
    let prefix = format!("{}#", config.actor);
    let mut columns = BTreeMap::new();
    for (id, r, name, root) in &install.claims {
        let sequence = id
            .strip_prefix(&prefix)
            .and_then(|n| n.parse::<i64>().ok())
            .filter(|n| *n > 0 && format!("{prefix}{n}") == *id)
            .ok_or(INVALID)?;
        let table = tables.iter().find(|t| t["name"] == r[0]).ok_or(INVALID)?;
        let field = table["fields"]
            .as_array()
            .ok_or(INVALID)?
            .iter()
            .find(|f| f["id"] == *name)
            .ok_or(INVALID)?;
        let names = field["columns"].as_array().ok_or(INVALID)?;
        if names.len() != 1
            || ["codec", "reference", "jsonReferences", "codecReferences"]
                .iter()
                .any(|k| field.get(k).is_some())
        {
            continue;
        }
        if !columns.contains_key(&r[0]) {
            let mut query = db
                .prepare("SELECT name FROM pragma_table_info(?1) ORDER BY cid")
                .map_err(|_| INVALID)?;
            let cols = query
                .query_map([&r[0]], |row| row.get::<_, String>(0))
                .map_err(|_| INVALID)?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(|_| INVALID)?;
            columns.insert(r[0].clone(), cols);
        }
        let cols = &columns[&r[0]];
        let index = |name: &Value| {
            cols.iter()
                .position(|c| name.as_str() == Some(c.as_str()))
                .ok_or(INVALID)
        };
        let keys = table["primaryKey"]
            .as_array()
            .ok_or(INVALID)?
            .iter()
            .map(index)
            .collect::<Result<Vec<_>, _>>()?;
        let local:Vec<u8>=
            db.query_row("SELECT CAST(local_key AS BLOB) FROM replica_identity WHERE row_key=?1 AND table_name=?2",params![basis.encode([&r[0],&r[1],&r[2]])?,r[0]],|row|row.get(0)).map_err(|_|INVALID)?;
        let key = (r[0].clone(), encode_sql_key(&decode_sql_key(&local)?)?);
        events
            .entry(sequence)
            .or_default()
            .entry(key)
            .or_insert_with(|| Claims {
                keys,
                fields: BTreeMap::new(),
            })
            .fields
            .entry(index(&names[0])?)
            .or_default()
            .insert(replica_field_objects::root(db, root)?.1);
    }
    if events.is_empty() {
        return Ok(false);
    }
    for receipt in receipts {
        let bytes = read_batch(db, receipt, config)?;
        let Some((seq, next)) = events.first_key_value() else {
            continue;
        };
        let sequence = *seq;
        let mut claims = next.clone();
        replica_native::visit_stream(&mut bytes.as_slice(), |row| {
            if !columns.contains_key(row.table()) {
                return Ok(());
            }
            let Some(keys) = claims
                .range((row.table().to_owned(), vec![])..)
                .next()
                .filter(|((table, _), _)| table == row.table())
                .map(|(_, c)| &c.keys)
            else {
                return Ok(());
            };
            let key = keys
                .iter()
                .map(|i| row.logical_key(*i).ok_or(INVALID))
                .collect::<Result<Vec<_>, _>>()?;
            let key = (row.table().to_owned(), encode_sql_key(&Value::Array(key))?);
            if let Some(required) = claims.get_mut(&key) {
                for (index, values) in &mut required.fields {
                    if let Some(value) = row.new_scalar(*index) {
                        let expected = replica_json::canonical_hash(
                            &json!({"kind":"values","values":[value]}),
                        )?;
                        values.remove(&expected);
                    }
                }
                if required.fields.values().all(BTreeSet::is_empty) {
                    claims.remove(&key);
                }
            }
            Ok(())
        })?;
        if claims.is_empty() {
            events.remove(&sequence);
        }
    }
    if !events.is_empty() {
        return Err(INVALID.into());
    }
    Ok(true)
}
