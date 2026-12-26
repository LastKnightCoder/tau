use super::{replica_native, CaptureScope};
use crate::database::{capture_exchange::METADATA, replica_commit, replica_exchange};
use crate::database::{replica_reference_storage, replica_row_reencoding};
use rusqlite::Connection;
use serde::Deserialize;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

const INVALID: &str = "REPLICA_ARCHIVE_INVALID: 原资料与归档范围不符";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Proof {
    #[serde(default)]
    collect: bool,
    witness: Option<String>,
    root: String,
    target: String,
    checkpoint: String,
    covered: BTreeMap<String, String>,
}

fn counter(value: &str) -> Option<i64> {
    let number = value.parse::<i64>().ok()?;
    (number >= 0 && number.to_string() == value).then_some(number)
}

fn verified_keyed_tables(
    db: &Connection,
    profile: &str,
    witness: Option<&str>,
) -> Result<BTreeMap<String, Vec<String>>, String> {
    let rules = crate::database::replica_field_capture::verified_profile(db, profile, witness)
        .map_err(|_| INVALID)?;
    let mut tables = BTreeMap::new();
    for table in rules["tables"].as_array().ok_or(INVALID)? {
        let name = table["name"].as_str().ok_or(INVALID)?;
        if table["allocator"] != name
            || table["appendOnly"] == true
            || (table["identity"] == "allocated" && !table["slotKey"].is_string())
            || table["fields"]
                .as_array()
                .ok_or(INVALID)?
                .iter()
                .any(|f| f.get("codec").is_some())
        {
            continue;
        }
        let keys: Vec<String> =
            serde_json::from_value(table["keyFields"].clone()).map_err(|_| INVALID)?;
        if !keys.is_empty() {
            tables.insert(name.to_owned(), keys);
        }
    }
    Ok(tables)
}

impl Proof {
    pub(super) fn validate(&self, db: &Connection, scope: &CaptureScope) -> Result<(), String> {
        replica_exchange::validate_state(db, scope)?;
        for hash in [&self.root, &self.target] {
            if hash.len() != 64
                || !hash
                    .bytes()
                    .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
            {
                return Err(INVALID.into());
            }
        }
        if self.checkpoint.is_empty()
            || self.covered.is_empty()
            || self.covered.iter().any(|(actor, seq)| {
                actor.is_empty() || actor.contains('#') || counter(seq).is_none()
            })
        {
            return Err(INVALID.into());
        }
        Ok(())
    }
    fn covers(&self, id: &str) -> bool {
        let Some((actor, raw)) = id.rsplit_once('#') else {
            return false;
        };
        counter(raw).is_some_and(|n| {
            n > 0
                && self
                    .covered
                    .get(actor)
                    .and_then(|limit| counter(limit))
                    .is_some_and(|limit| n <= limit)
        })
    }
    fn allowed(&self, row: &replica_native::RowChange) -> bool {
        match (row.table(), row.operation()) {
            ("replica_state", "update") => {
                row.text_key(0) == Some("main")
                    && (1..row.primary_key().len()).all(|i| {
                        i == 7 || i == 8 || (i == 9 && !self.collect) || !row.changes_column(i)
                    })
            }
            (
                "replica_payload_chunks" | "replica_field_objects" | "replica_row_origins",
                "delete",
            ) if self.collect => true,
            ("replica_peer_records", "delete") if self.collect => {
                row.old_text(2) == Some("known") && row.old_text(6) == Some("watermark")
            }
            _ if self.collect => false,
            ("replica_reference_index", "delete") => {
                row.text_key(0).is_some_and(|id| self.covers(id))
                    && row
                        .text_key(1)
                        .is_some_and(|target| target.starts_with("#release:"))
            }
            ("replica_rows", "update")
            | ("replica_row_origins", "insert" | "delete")
            | ("replica_rollup_state", "delete")
            | ("replica_rollup_frames", "delete" | "insert") => true,
            ("replica_events" | "replica_outbox" | "replica_publication_members", "delete") => {
                row.text_key(0).is_some_and(|id| self.covers(id))
            }
            ("replica_applications", "delete") => {
                row.old_text(1) == Some("applied")
                    && row.text_key(0).is_some_and(|id| self.covers(id))
            }
            ("replica_inbox", "delete") => {
                row.old_text(3) == Some("known")
                    && row.old_text(2).is_some_and(|id| self.covers(id))
            }
            ("replica_publications", "delete") => row
                .old_text(1)
                .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
                .is_some_and(|group| {
                    group["events"].as_array().is_some_and(|events| {
                        !events.is_empty()
                            && events
                                .iter()
                                .all(|id| id.as_str().is_some_and(|id| self.covers(id)))
                    })
                }),
            _ => false,
        }
    }
    pub(super) fn commit(
        &self,
        db: &Connection,
        scope: &CaptureScope,
        expected: &str,
        changes: &mut replica_native::ChangesetSource<'_>,
    ) -> Result<Option<String>, String> {
        if replica_commit::token(db)? != expected {
            return Ok(None);
        }
        self.validate(db, scope)?;
        let mut superseded=db.prepare_cached(
            "SELECT 1 FROM replica_peer_records p WHERE p.digest=?1 AND p.published=1
               AND EXISTS(SELECT 1 FROM replica_peer_records n WHERE n.issuer_id=p.issuer_id AND n.status='known'
                 AND n.published=1 AND n.kind='watermark' AND n.sequence>p.sequence)
               AND NOT EXISTS(SELECT 1 FROM replica_peer_records f WHERE f.issuer_id=p.issuer_id AND f.status='known'
                 AND f.sequence=p.sequence AND f.digest<>p.digest)"
        ).map_err(|_|INVALID)?;
        let mut unbound = BTreeSet::new();
        let mut erased = BTreeSet::new();
        let prepared = replica_commit::Changes::Stream(changes).prepare(|row| {
            if !self.collect && row.operation() == "delete" {
                match row.table() {
                    "replica_identity" => {
                        unbound.insert(row.old_integer(1).ok_or(INVALID)?);
                        return Ok(());
                    }
                    "replica_rows" => {
                        erased.insert(row.integer_key(0).ok_or(INVALID)?);
                        return Ok(());
                    }
                    _ => {}
                }
            }
            if row.table() == "replica_peer_records"
                && !superseded
                    .exists([row.text_key(0).ok_or(INVALID)?])
                    .map_err(|_| INVALID)?
            {
                return Err(INVALID.into());
            }
            if self.allowed(row) {
                Ok(())
            } else {
                Err(INVALID.into())
            }
        })?;
        if unbound != erased {
            return Err(INVALID.into());
        }
        if !erased.is_empty() {
            let mut lookup = replica_reference_storage::ReferenceLookup::new(db)?;
            let mut current = db
                .prepare("SELECT COALESCE(materialized,baseline) FROM replica_rows WHERE id=?1")
                .map_err(|_| INVALID)?;
            let mut keyed_tables = None;
            for id in erased {
                let [table, key, birth] = lookup.reference(id)?;
                if birth == "keyed" {
                    if keyed_tables.is_none() {
                        keyed_tables = Some(verified_keyed_tables(
                            db,
                            &scope.configuration.profile_hash,
                            self.witness.as_deref(),
                        )?);
                    }
                    let names = keyed_tables
                        .as_ref()
                        .and_then(|tables| tables.get(&table))
                        .ok_or(INVALID)?;
                    let parts: Vec<(String, Value)> =
                        serde_json::from_str(&key).map_err(|_| INVALID)?;
                    if parts.len() != names.len()
                        || parts
                            .iter()
                            .zip(names)
                            .any(|((name, value), expected)| name != expected || !value.is_object())
                    {
                        return Err(INVALID.into());
                    }
                } else if !self.covers(&birth)
                    || !key
                        .parse::<uuid::Uuid>()
                        .is_ok_and(|value| value.get_version_num() == 4)
                {
                    return Err(INVALID.into());
                }
                let Some(bytes): Option<Vec<u8>> =
                    current.query_row([id], |r| r.get(0)).map_err(|_| INVALID)?
                else {
                    continue;
                };
                let row = replica_row_reencoding::decode_logical_row(
                    &bytes,
                    [&table, &key, &birth],
                    self.checkpoint.as_bytes(),
                )?;
                if row["deleted"] != true
                    || !self.covers(row["lifecycleEvent"].as_str().ok_or(INVALID)?)
                {
                    return Err(INVALID.into());
                }
            }
        }
        let state = || -> Result<(i64, i64, i64, Value), String> {
            let (revision,seq,clock,raw):(i64,i64,i64,Vec<u8>)=db
                .query_row(
                   "SELECT revision,next_sequence,lamport,checkpoint FROM replica_state WHERE id='main'",
                   [],
                   |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?)),
                 )
                .map_err(|_|INVALID)?;
            let header: Value = serde_json::from_slice(&raw).map_err(|_| INVALID)?;
            if header["id"] != self.checkpoint
                || header["source"] != scope.configuration.source_id
                || header["epoch"] != scope.configuration.epoch
            {
                return Err(INVALID.into());
            }
            Ok((revision, seq, clock, header))
        };
        drop(superseded);
        let (revision, seq, clock, mut old) = state()?;
        if self.collect {
            let prior = old.get("archive").ok_or(INVALID)?;
            if prior["root"] != self.root
                || prior["target"] != self.target
                || prior["covered"] != serde_json::json!(self.covered)
                || prior.get("cleaned").is_some()
            {
                return Err(INVALID.into());
            }
            old["archive"]["cleaned"] = Value::Bool(true);
        } else if let Some(prior) = old.get("archive") {
            if prior["target"] != self.target
                || prior["root"] == self.root
                || prior["covered"]
                    .as_object()
                    .ok_or(INVALID)?
                    .iter()
                    .any(|(actor, n)| {
                        n.as_str().and_then(counter).is_none_or(|n| {
                            n > self
                                .covered
                                .get(actor)
                                .and_then(|v| counter(v))
                                .unwrap_or(0)
                        })
                    })
            {
                return Err(INVALID.into());
            }
        }
        let mut observed = scope.configuration.tables.clone();
        observed.extend(METADATA.iter().map(|table| table.to_string()));
        prepared.commit(
            db,
            expected,
            &BTreeMap::new(),
            &observed,
            || self.validate(db, scope),
            || {
                self.validate(db, scope)?;
                let (next_revision, next_sequence, next_clock, header) = state()?;
                let boundary = &header["archive"];
                let cut = boundary["clock"]
                    .as_str()
                    .and_then(counter)
                    .ok_or(INVALID)?;
                if !replica_reference_storage::archived(db)?
                    || revision.checked_add(1) != Some(next_revision)
                    || (self.collect && old != header)
                    || (!self.collect && boundary.get("cleaned").is_some())
                    || seq != next_sequence
                    || clock != next_clock
                    || cut <= 0
                    || cut > clock
                    || boundary["target"] != self.target
                    || boundary["root"] != self.root
                    || boundary["covered"] != serde_json::json!(self.covered)
                    || header["profile"] != scope.configuration.profile_hash
                {
                    return Err(INVALID.into());
                }
                Ok(())
            },
        )
    }
}
