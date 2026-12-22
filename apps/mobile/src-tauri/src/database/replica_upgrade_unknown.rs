//! 原生安装只允许已保存原事件能解释的行及重放结果。
use super::{
    capture, replica_json, replica_native::RowChange, replica_reference_storage,
    replica_row_reencoding::encode_sql_key,
};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

const INVALID: &str = "REPLICA_UPGRADE_INVALID: 未知字段重放与原事件或行身份不符";
type Reference = [String; 3];

fn reference(value: &Value) -> Result<Reference, String> {
    Ok([
        value["table"].as_str().ok_or(INVALID)?.to_owned(),
        value["key"].as_str().ok_or(INVALID)?.to_owned(),
        value["birth"].as_str().ok_or(INVALID)?.to_owned(),
    ])
}

pub(super) fn read_event_raw(
    db: &Connection,
    id: &str,
    scope: &capture::CaptureConfiguration,
) -> Result<Value, String> {
    let raw: Vec<u8> = db
        .query_row(
            "SELECT payload FROM replica_events WHERE id=?1 AND equivocated=0",
            [id],
            |r| r.get(0),
        )
        .map_err(|_| INVALID)?;
    let raw = super::local_compaction::packet(db, raw)?;
    let event: Value = serde_json::from_slice(&raw).map_err(|_| INVALID)?;
    if event["id"] != id
        || event["source"] != scope.source_id
        || event["epoch"] != scope.epoch
        || event["protocol"] != 1
    {
        return Err(INVALID.into());
    }
    Ok(event)
}

fn read_event(
    db: &Connection,
    id: &str,
    scope: &capture::CaptureConfiguration,
) -> Result<Value, String> {
    let mut event = read_event_raw(db, id, scope)?;
    let bytes = super::replica_row_reencoding::json_bytes(&event)? as usize;
    super::replica_field_objects::inflate(db, &mut event, bytes)?;
    Ok(event)
}

pub(super) fn bind_sql(value: &Value) -> Result<rusqlite::types::Value, String> {
    use rusqlite::types::Value as Sql;
    let text = || value["value"].as_str().ok_or(INVALID);
    Ok(match value["kind"].as_str() {
        Some("null") => Sql::Null,
        Some("integer") => Sql::Integer(text()?.parse().map_err(|_| INVALID)?),
        Some("real") => Sql::Real(
            value["value"]
                .as_f64()
                .filter(|n| n.is_finite())
                .ok_or(INVALID)?,
        ),
        Some("text") => Sql::Text(text()?.into()),
        Some("blob") => {
            let hex = text()?;
            if !hex.is_ascii() || hex.len() % 2 != 0 {
                return Err(INVALID.into());
            }
            Sql::Blob(
                (0..hex.len())
                    .step_by(2)
                    .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).map_err(|_| INVALID))
                    .collect::<Result<_, _>>()?,
            )
        }
        _ => return Err(INVALID.into()),
    })
}
fn quoted(name: &Value) -> Result<String, String> {
    Ok(format!(
        "\"{}\"",
        name.as_str().ok_or(INVALID)?.replace('"', "\"\"")
    ))
}

fn confirm_codec_sources(
    db: &Connection,
    current: &Value,
    r: &Reference,
    field: &str,
    input: &str,
    scope: &capture::CaptureConfiguration,
) -> Result<(), String> {
    let sources = current["sources"]
        .as_array()
        .filter(|s| !s.is_empty())
        .ok_or(INVALID)?;
    let mut unique = BTreeSet::new();
    let mut covers = false;
    for source in sources {
        let source = source.as_str().ok_or(INVALID)?;
        if !unique.insert(source) {
            return Err(INVALID.into());
        }
        let applied:bool=db.query_row("SELECT EXISTS(SELECT 1 FROM replica_applications WHERE event_id=?1 AND status='applied')",[source],|row|row.get(0)).map_err(|_|INVALID)?;
        if !applied {
            if super::replica_upgrade::row_basis(db)?.0 == source.as_bytes() {
                continue;
            }
            return Err(INVALID.into());
        }
        let event = read_event(db, source, scope)?;
        if !event["mutations"]
            .as_array()
            .ok_or(INVALID)?
            .iter()
            .any(|m| {
                reference(&m["row"]).ok().as_ref() == Some(r) && m["fields"].get(field).is_some()
            })
        {
            return Err(INVALID.into());
        }
        if source == input {
            covers = true;
        }
    }
    if !covers {
        let mut queue: Vec<_> = unique.into_iter().map(str::to_owned).collect();
        let mut seen = BTreeSet::new();
        while let Some(id) = queue.pop() {
            if id == input {
                return Ok(());
            }
            if !seen.insert(id.clone()) {
                continue;
            }
            let raw: Option<Vec<u8>> = db
                .query_row(
                    "SELECT payload FROM replica_events WHERE id=?1 AND equivocated=0",
                    [id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|_| INVALID)?;
            let Some(raw) = raw else { continue };
            let event: Value = serde_json::from_slice(&super::local_compaction::packet(db, raw)?)
                .map_err(|_| INVALID)?;
            queue.extend(
                event["dependencies"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .map(str::to_owned),
            );
        }
        return Err(INVALID.into());
    }
    Ok(())
}

fn confirm_row(
    db: &Connection,
    scope: &capture::CaptureConfiguration,
    table: &Value,
    r: &Reference,
    field: &str,
    id: &str,
    basis: &super::replica_reference::Basis,
    dictionary: &mut Option<Vec<u8>>,
) -> Result<(), String> {
    let original = read_event(db, id, scope)?;
    let mutation = original["mutations"]
        .as_array()
        .ok_or(INVALID)?
        .iter()
        .find(|m| reference(&m["row"]).ok().as_ref() == Some(r))
        .ok_or(INVALID)?;
    let (stored,local):(Vec<u8>,Option<Vec<u8>>)=
        db.query_row("SELECT coalesce(r.materialized,r.baseline),CAST(i.local_key AS BLOB) FROM replica_identity i JOIN replica_rows r USING(id) WHERE i.row_key=?1 AND i.table_name=?2",params![basis.encode(r.each_ref().map(String::as_str))?,r[0]],|row|Ok((row.get(0)?,row.get(1)?))).map_err(|_|INVALID)?;
    if dictionary.is_none() {
        *dictionary = Some(super::replica_upgrade::row_basis(db)?.0);
    }
    let logical = super::replica_row_reencoding::decode_logical_row(
        &stored,
        r.each_ref().map(String::as_str),
        dictionary.as_deref().ok_or(INVALID)?,
    )?;
    if reference(&logical["ref"])? != *r {
        return Err(INVALID.into());
    }
    if logical["deleted"] == true {
        if logical["lifecycleEvent"] == id && mutation["kind"] == "delete" {
            return Ok(());
        }
        let winner = read_event(
            db,
            logical["lifecycleEvent"].as_str().ok_or(INVALID)?,
            scope,
        )?;
        if !winner["mutations"]
            .as_array()
            .ok_or(INVALID)?
            .iter()
            .any(|m| m["kind"] == "delete" && reference(&m["row"]).ok().as_ref() == Some(r))
        {
            return Err(INVALID.into());
        }
        return Ok(());
    }
    if logical["deleted"] != false {
        return Err(INVALID.into());
    }
    let keys = super::replica_row_reencoding::decode_sql_key(local.as_deref().ok_or(INVALID)?)?;
    let keys = keys
        .as_array()
        .ok_or(INVALID)?
        .iter()
        .map(bind_sql)
        .collect::<Result<Vec<_>, _>>()?;
    let pk = table["primaryKey"].as_array().ok_or(INVALID)?;
    if keys.is_empty() || pk.len() != keys.len() {
        return Err(INVALID.into());
    }
    let filter = pk
        .iter()
        .map(|k| Ok(format!("{} IS ?", quoted(k)?)))
        .collect::<Result<Vec<_>, String>>()?
        .join(" AND ");
    let mut columns = Vec::new();
    let mut values = Vec::new();
    for (name, original_value) in mutation["fields"]
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(name, _)| field == "*" || *name == field)
    {
        let definition = table["fields"]
            .as_array()
            .ok_or(INVALID)?
            .iter()
            .find(|f| f["id"] == *name)
            .ok_or(INVALID)?;
        let current = &logical["fields"][name];
        let winner = current["event"].as_str().ok_or(INVALID)?;
        let expected = if winner == id {
            original_value.clone()
        } else {
            let eligible:bool=db.query_row("SELECT EXISTS(SELECT 1 FROM replica_events newer JOIN replica_events old ON old.id=?2 JOIN replica_applications a ON a.event_id=newer.id WHERE newer.id=?1 AND a.status='applied' AND (newer.lamport,newer.actor,newer.sequence)>(old.lamport,old.actor,old.sequence))",params![winner,id],|row|row.get(0)).map_err(|_|INVALID)?;
            if !eligible {
                return Err(INVALID.into());
            }
            let other = read_event(db, winner, scope)?;
            let m = other["mutations"]
                .as_array()
                .ok_or(INVALID)?
                .iter()
                .find(|m| reference(&m["row"]).ok().as_ref() == Some(r))
                .ok_or(INVALID)?;
            m["fields"].get(name).ok_or(INVALID)?.clone()
        };
        if definition["codec"].is_string() {
            confirm_codec_sources(db, current, r, name, id, scope)?;
        } else if current["value"] != expected {
            return Err(INVALID.into());
        }
        if ["codec", "reference", "jsonReferences", "codecReferences"]
            .iter()
            .any(|k| definition.get(k).is_some())
        {
            continue;
        }
        let cols = definition["columns"].as_array().ok_or(INVALID)?;
        let vals = current["value"]["values"].as_array().ok_or(INVALID)?;
        if cols.len() != vals.len() {
            return Err(INVALID.into());
        }
        for (col, val) in cols.iter().zip(vals) {
            columns.push(quoted(col)?);
            values.push(val);
        }
    }
    let select = if columns.is_empty() {
        "1".to_owned()
    } else {
        columns.join(",")
    };
    let sql = format!(
        "SELECT {select} FROM {} WHERE {filter}",
        quoted(&table["name"])?
    );
    let mut statement = db.prepare(&sql).map_err(|_| INVALID)?;
    let mut rows = statement
        .query(rusqlite::params_from_iter(keys))
        .map_err(|_| INVALID)?;
    let row = rows.next().map_err(|_| INVALID)?.ok_or(INVALID)?;
    for (i, expected) in values.into_iter().enumerate() {
        if super::replica_commit::scalar(row.get_ref(i).map_err(|_| INVALID)?)? != *expected {
            return Err(INVALID.into());
        }
    }
    Ok(())
}
type Columns = Option<BTreeSet<String>>;
type Writes = BTreeMap<Reference, Columns>;

fn merge(target: &mut Columns, value: &Columns) {
    if let Some(target_cols) = target {
        if let Some(cols) = value {
            target_cols.extend(cols.iter().cloned());
        } else {
            *target = None;
        }
    }
}

fn effects(
    event: &Value,
    profile: &Value,
    boxed: Option<(&Reference, &str)>,
) -> Result<(Writes, BTreeSet<Reference>), String> {
    let mut written = Writes::new();
    let mut targets = BTreeSet::new();
    for mutation in event["mutations"].as_array().ok_or(INVALID)? {
        let r = reference(&mutation["row"])?;
        if boxed.is_some_and(|(row, _)| row != &r) {
            continue;
        }
        let Some(table) = profile["tables"]
            .as_array()
            .ok_or(INVALID)?
            .iter()
            .find(|t| t["name"] == r[0])
        else {
            continue;
        };
        let mut columns = BTreeSet::new();
        if let Some(previous) = mutation.get("previous") {
            targets.insert(reference(previous)?);
        }
        if let Some(fields) = mutation["fields"].as_object() {
            for (id, value) in fields {
                if boxed.is_some_and(|(_, f)| f != "*" && f != id) {
                    continue;
                }
                if let Some(field) = table["fields"]
                    .as_array()
                    .ok_or(INVALID)?
                    .iter()
                    .find(|f| f["id"] == *id)
                {
                    for column in field["columns"].as_array().ok_or(INVALID)? {
                        columns.insert(column.as_str().ok_or(INVALID)?.to_owned());
                    }
                }
                if value["kind"] == "reference" {
                    targets.insert(reference(&value["target"])?);
                }
                if let Some(references) = value["references"].as_array() {
                    for item in references {
                        targets.insert(reference(&item["target"])?);
                    }
                }
            }
        }
        let allowed = match mutation["kind"].as_str() {
            _ if boxed.is_some_and(|(_, f)| f != "*") => Some(columns),
            Some("update") => Some(columns),
            Some("create" | "restore" | "delete") => None,
            _ => return Err(INVALID.into()),
        };
        merge(
            written.entry(r).or_insert_with(|| Some(BTreeSet::new())),
            &allowed,
        );
    }
    Ok((written, targets))
}

#[derive(Default)]
pub(super) struct UnknownReplay {
    writes: Writes,
    related: BTreeSet<Reference>,
    entries: BTreeMap<(Reference, String, String), (bool, bool)>,
    changed_outcomes: BTreeSet<String>,
    facts: BTreeMap<(String, Vec<u8>), (String, Columns)>,
}
impl UnknownReplay {
    pub(super) fn load(
        db: &Connection,
        profile: &Value,
        scope: &capture::CaptureConfiguration,
    ) -> Result<Self, String> {
        let mut proof = Self::default();
        let mut query = db.prepare("SELECT table_name,global_key,birth,field_id,event_id,profile_hash,payload FROM replica_unknown_state ORDER BY event_id").map_err(|e|e.to_string())?;
        let mut rows = query.query([]).map_err(|e| e.to_string())?;
        let mut previous = None;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let text = |index| row.get::<_, String>(index).map_err(|_| INVALID);
            let r = [text(0)?, text(1)?, text(2)?];
            let Some(table) = profile["tables"]
                .as_array()
                .ok_or(INVALID)?
                .iter()
                .find(|t| t["name"] == r[0])
            else {
                continue;
            };
            let fields = table["fields"].as_array().ok_or(INVALID)?;
            let known = |id: &str| fields.iter().any(|f| f["id"] == id);
            let field = text(3)?;
            if field != "*" && !known(&field) {
                continue;
            }
            let id = text(4)?;
            if !previous
                .as_ref()
                .is_some_and(|(old, _, _): &(String, Value, Value)| *old == id)
            {
                let original = read_event_raw(db, &id, scope)?;
                let mut expanded = original.clone();
                let bytes = super::replica_row_reencoding::json_bytes(&expanded)? as usize;
                super::replica_field_objects::inflate(db, &mut expanded, bytes)?;
                previous = Some((id.clone(), original, expanded));
            }
            let (_, event, expanded) = previous.as_ref().ok_or(INVALID)?;
            if event["profile"] != text(5)? {
                return Err(INVALID.into());
            }
            let mutation = event["mutations"]
                .as_array()
                .ok_or(INVALID)?
                .iter()
                .find(|m| reference(&m["row"]).ok().as_ref() == Some(&r))
                .ok_or(INVALID)?;
            let material = if field == "*" {
                mutation
            } else {
                mutation["fields"].get(&field).ok_or(INVALID)?
            };
            let bytes: Vec<u8> = row.get(6).map_err(|_| INVALID)?;
            if replica_json::canonical_bytes(material)? != bytes {
                return Err(INVALID.into());
            }
            let complete = field != "*"
                || !mutation["fields"]
                    .as_object()
                    .is_some_and(|f| f.keys().any(|name| !known(name)));
            let (written, targets) = effects(expanded, profile, Some((&r, &field)))?;
            proof.related.extend(targets);
            proof.related.extend(written.keys().cloned());
            for (r, cols) in written {
                merge(
                    proof
                        .writes
                        .entry(r)
                        .or_insert_with(|| Some(BTreeSet::new())),
                    &cols,
                );
            }
            proof.entries.insert((r, field, id), (complete, false));
        }
        Ok(proof)
    }

    pub(super) fn fact(
        &mut self,
        row: &RowChange,
        table: &Value,
        columns: &[String],
    ) -> Result<(), String> {
        let mut key = Vec::new();
        for name in table["primaryKey"].as_array().ok_or(INVALID)? {
            let index = columns
                .iter()
                .position(|c| name.as_str() == Some(c.as_str()))
                .ok_or(INVALID)?;
            key.push(row.logical_key(index).ok_or(INVALID)?);
        }
        if key.is_empty() {
            return Err(INVALID.into());
        }
        let changed = (row.operation() == "update").then(|| {
            columns
                .iter()
                .enumerate()
                .filter(|(i, _)| row.changes_column(*i))
                .map(|(_, c)| c.clone())
                .collect()
        });
        if self
            .facts
            .insert(
                (row.table().to_owned(), encode_sql_key(&Value::Array(key))?),
                (row.operation().into(), changed),
            )
            .is_some()
        {
            return Err(INVALID.into());
        }
        Ok(())
    }
    pub(super) fn remove(&mut self, row: &RowChange) -> Result<(), String> {
        let key = |i| row.text_key(i).map(str::to_owned).ok_or(INVALID);
        let item = ([key(0)?, key(1)?, key(2)?], key(3)?, key(4)?);
        let (clearable, removed) = self.entries.get_mut(&item).ok_or(INVALID)?;
        if !*clearable {
            return Err(INVALID.into());
        }
        *removed = true;
        Ok(())
    }
    pub(super) fn outcome(&mut self, row: &RowChange) -> Result<(), String> {
        self.changed_outcomes
            .insert(row.text_key(0).ok_or(INVALID)?.to_owned());
        Ok(())
    }
    pub(super) fn prepare(
        &mut self,
        db: &Connection,
        scope: &capture::CaptureConfiguration,
        profile: &Value,
    ) -> Result<(), String> {
        let authorized = &mut self.writes;
        let related = &mut self.related;
        let mut outcomes = Vec::new();
        for id in std::mem::take(&mut self.changed_outcomes) {
            outcomes.push(effects(&read_event(db, &id, scope)?, profile, None)?);
        }
        while !outcomes.is_empty() {
            let before = outcomes.len();
            outcomes.retain(|(written, targets)| {
                if !written.keys().any(|r| related.contains(r)) && targets.is_disjoint(related) {
                    return true;
                }
                related.extend(targets.iter().cloned());
                for (r, cols) in written {
                    related.insert(r.clone());
                    merge(
                        authorized
                            .entry(r.clone())
                            .or_insert_with(|| Some(BTreeSet::new())),
                        cols,
                    );
                }
                false
            });
            if outcomes.len() == before {
                return Err(INVALID.into());
            }
        }
        self.check_facts(db, false)
    }
    pub(super) fn verify(
        &self,
        db: &Connection,
        scope: &capture::CaptureConfiguration,
        profile: &Value,
    ) -> Result<(), String> {
        let basis = replica_reference_storage::basis(db)?;
        let mut dictionary = None;
        for ((r, field, id), (clearable, removed)) in &self.entries {
            let applied:bool=db.query_row("SELECT EXISTS(SELECT 1 FROM replica_applications WHERE event_id=?1 AND status='applied')",[id],|r|r.get(0)).map_err(|e|e.to_string())?;
            if *removed {
                let table = profile["tables"]
                    .as_array()
                    .ok_or(INVALID)?
                    .iter()
                    .find(|t| t["name"] == r[0])
                    .ok_or(INVALID)?;
                confirm_row(db, scope, table, r, field, id, &basis, &mut dictionary)?;
            }
            if (applied && *clearable) != *removed {
                return Err(INVALID.into());
            }
        }
        self.check_facts(db, true)
    }
    fn check_facts(&self, db: &Connection, after: bool) -> Result<(), String> {
        let mut pending: BTreeMap<_, _> = self
            .facts
            .iter()
            .filter(|(_, (op, _))| {
                if after {
                    op != "delete"
                } else {
                    op != "insert"
                }
            })
            .map(|(k, (_, cols))| (k.clone(), cols))
            .collect();
        if pending.is_empty() {
            return Ok(());
        }
        let basis = replica_reference_storage::basis(db)?;
        for (r, allowed) in &self.writes {
            if pending.is_empty() {
                break;
            }
            let local:Option<Vec<u8>>=
                db.query_row("SELECT CAST(local_key AS BLOB) FROM replica_identity WHERE row_key=?1 AND table_name=?2 AND local_key IS NOT NULL",params![basis.encode(r.each_ref().map(String::as_str))?,r[0]],|row|row.get(0)).optional().map_err(|e|e.to_string())?;
            if let Some(local) = local {
                let key = (
                    r[0].clone(),
                    encode_sql_key(&super::replica_row_reencoding::decode_sql_key(&local)?)?,
                );
                if let Some(changes) = pending.get(&key) {
                    if allowed.is_none()
                        || changes
                            .as_ref()
                            .zip(allowed.as_ref())
                            .is_some_and(|(changed, columns)| changed.is_subset(columns))
                    {
                        pending.remove(&key);
                    }
                }
            }
        }
        if !pending.is_empty() {
            return Err(INVALID.into());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn codec_receipt_keeps_concurrent_inputs_until_a_same_field_descendant_covers_them() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE replica_events(id TEXT PRIMARY KEY,payload BLOB,equivocated INTEGER DEFAULT 0);CREATE TABLE replica_applications(event_id TEXT PRIMARY KEY,status TEXT)").unwrap();
        let scope = capture::CaptureConfiguration {
            source_id: "s".into(),
            generation: "g".into(),
            epoch: "e".into(),
            actor: "a".into(),
            profile_hash: "a".repeat(64),
            tables: vec!["facts".into()],
        };
        let r = ["facts".to_owned(), "key".to_owned(), "birth".to_owned()];
        for (id, field, deps) in [
            ("a", "value", vec![]),
            ("b", "value", vec![]),
            ("c", "value", vec!["a", "b"]),
            ("d", "other", vec!["c"]),
        ] {
            let packet = json!({"protocol":1,"id":id,"source":"s","epoch":"e","dependencies":deps,"mutations":[{"kind":"update","row":{"table":"facts","key":"key","birth":"birth"},"fields":{field:{"kind":"values","values":[]}}}]});
            db.execute(
                "INSERT INTO replica_events(id,payload)VALUES(?1,?2)",
                params![id, replica_json::canonical_bytes(&packet).unwrap()],
            )
            .unwrap();
            db.execute(
                "INSERT INTO replica_applications VALUES(?1,'applied')",
                [id],
            )
            .unwrap();
        }
        let verify = |ids: Vec<&str>| {
            confirm_codec_sources(&db, &json!({"sources":ids}), &r, "value", "a", &scope)
        };
        assert!(verify(vec!["a", "b"]).is_ok());
        assert!(verify(vec!["b"]).is_err());
        assert!(verify(vec!["c"]).is_ok());
        assert!(verify(vec!["d"]).is_err());
    }
}
