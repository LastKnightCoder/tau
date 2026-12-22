//! 在冻结副本逐组检查只有单一线性顺序的事件。大字段不跨组保留，当前值相同后只存身份。
use super::{sql, CaptureScope, FALLBACK, INVALID};
use crate::database::{
    replica_field_objects, replica_json, replica_reference::Basis,
    replica_row_reencoding as stored, replica_upgrade_unknown::bind_sql,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::{params, params_from_iter, types::ValueRef, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

const LIMIT: usize = 4 * 1024 * 1024;
fn text(value: &Value) -> Result<&str, String> {
    value.as_str().ok_or_else(|| INVALID.into())
}
fn list(value: &Value) -> Result<&[Value], String> {
    value
        .as_array()
        .map(Vec::as_slice)
        .ok_or_else(|| INVALID.into())
}
pub(super) fn quoted(value: &Value) -> Result<String, String> {
    Ok(format!("\"{}\"", text(value)?.replace('"', "\"\"")))
}
fn scalar(value: ValueRef<'_>) -> Result<Value, String> {
    Ok(match value {
        ValueRef::Integer(i) => json!({"kind":"integer","value":i.to_string()}),
        ValueRef::Real(v) if v.is_finite() => json!({"kind":"real","value":v}),
        ValueRef::Null => json!({"kind":"null"}),
        ValueRef::Text(v) if v.len() <= LIMIT => {
            json!({"kind":"text","value":std::str::from_utf8(v).map_err(|_|INVALID)?})
        }
        ValueRef::Blob(v) if v.len() <= LIMIT => {
            let mut result = String::with_capacity(v.len() * 2);
            for b in v {
                let digits = b"0123456789abcdef";
                result.push(digits[(b >> 4) as usize] as char);
                result.push(digits[(b & 15) as usize] as char);
            }
            json!({"kind":"blob","value":result})
        }
        _ => return Err(FALLBACK.into()),
    })
}

// 同时限制一批需要交给编解码器的内容，单行上限无法限制展开后的引用与物理值总量。
#[derive(Default)]
pub(super) struct Jobs {
    pub items: Vec<Value>,
    bytes: usize,
}

impl Jobs {
    fn reserve(&mut self, value: &Value) -> Result<(), String> {
        match value {
            Value::String(s) => self.bytes += s.len(),
            Value::Object(fields) => {
                for v in fields.values() {
                    self.bytes += 32;
                    self.reserve(v)?
                }
            }
            Value::Array(items) => {
                for v in items {
                    self.bytes += 8;
                    self.reserve(v)?
                }
            }
            _ => self.bytes += 8,
        }
        if self.bytes > LIMIT || self.items.len() >= 256 {
            return Err(FALLBACK.into());
        }
        Ok(())
    }
    fn push(&mut self, value: Value) -> Result<(), String> {
        self.reserve(&value)?;
        self.items.push(value);
        Ok(())
    }
}

struct Table {
    def: Value,
    query: String,
    columns: Vec<String>,
}
struct Binding {
    id: i64,
    local: Value,
}

pub(super) struct Replay {
    pub work: Connection,
    pub key: Vec<u8>,
    db: Connection,
    basis: Basis,
    dictionary: Vec<u8>,
    tables: HashMap<String, Table>,
    scope: CaptureScope,
}
impl Replay {
    pub(super) fn new(
        db: Connection,
        work: Connection,
        basis: Basis,
        dictionary: Vec<u8>,
        profile: &Value,
        scope: &CaptureScope,
        key: Vec<u8>,
    ) -> Result<Self, String> {
        let mut tables = HashMap::new();
        for def in list(&profile["tables"])? {
            let name = text(&def["name"])?;
            let columns = list(&def["columns"])?
                .iter()
                .filter(|c| {
                    def["columnScopes"]
                        .get(c["name"].as_str().unwrap_or(""))
                        .is_none()
                })
                .map(|c| Ok(text(&c["name"])?.to_owned()))
                .collect::<Result<Vec<_>, String>>()?;
            let selected = columns
                .iter()
                .map(|n| quoted(&json!(n)))
                .collect::<Result<Vec<_>, _>>()?
                .join(",");
            let filter = list(&def["primaryKey"])?
                .iter()
                .map(|k| Ok(format!("{} IS ?", quoted(k)?)))
                .collect::<Result<Vec<_>, String>>()?
                .join(" AND ");
            let query = format!(
                "SELECT {selected} FROM {} WHERE {filter}",
                quoted(&def["name"])?
            );
            tables.insert(
                name.to_owned(),
                Table {
                    def: def.clone(),
                    query,
                    columns,
                },
            );
        }
        Ok(Self {
            work,
            db,
            basis,
            dictionary,
            tables,
            scope: scope.clone(),
            key,
        })
    }
    fn binding(&self, r: &Value) -> Result<Binding, String> {
        let table = text(&r["table"])?;
        let encoded = self
            .basis
            .encode([table, text(&r["key"])?, text(&r["birth"])?])?;
        let (id, key): (i64, Vec<u8>) = self
            .db
            .prepare_cached(
                "SELECT id,local_key FROM replica_identity WHERE row_key=? AND table_name=?",
            )
            .map_err(sql)?
            .query_row(params![encoded, table], |v| Ok((v.get(0)?, v.get(1)?)))
            .map_err(|_| FALLBACK)?;
        let local = stored::decode_sql_key(&key)?;
        if stored::encode_sql_key(&local)? != key {
            return Err(FALLBACK.into());
        }
        Ok(Binding { id, local })
    }
    fn read(&self, t: &Table, b: &Binding) -> Result<Value, String> {
        let keys = list(&b.local)?
            .iter()
            .map(bind_sql)
            .collect::<Result<Vec<_>, _>>()?;
        let mut statement = self.db.prepare_cached(&t.query).map_err(sql)?;
        let mut cursor = statement.query(params_from_iter(keys)).map_err(sql)?;
        let row = cursor.next().map_err(sql)?.ok_or(INVALID)?;
        let mut result = json!({});
        let mut remaining = LIMIT;
        for (i, name) in t.columns.iter().enumerate() {
            let source = row.get_ref(i).map_err(sql)?;
            if let ValueRef::Text(bytes) | ValueRef::Blob(bytes) = source {
                remaining = remaining.checked_sub(bytes.len()).ok_or(FALLBACK)?;
            }
            result[name] = scalar(source)?;
        }
        for (i, key) in list(&t.def["primaryKey"])?.iter().enumerate() {
            if result[text(key)?] != b.local[i] {
                return Err(INVALID.into());
            }
        }
        Ok(result)
    }
    fn decode(&self, r: &Value, b: &Binding, bytes: &[u8]) -> Result<Value, String> {
        let name = text(&r["table"])?;
        if bytes.starts_with(b"TW\x01\0") {
            if name != "library_identity" {
                return Err(FALLBACK.into());
            }
            let table = self.tables.get(name).ok_or(INVALID)?;
            let actual = self.read(table, b)?;
            let (id,event,actor,clock,sequence):(i64,String,String,String,String)=self.db.query_row(
           "SELECT id,event_id,actor,clock,sequence FROM replica_row_origins WHERE profile_hash=? AND event_id=? AND actor='seed' AND sequence='0' AND clock='0'",
           params![self.scope.configuration.profile_hash,std::str::from_utf8(&self.dictionary).map_err(|_|INVALID)?],
           |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?))).map_err(|_|FALLBACK)?;
            let stamp = json!({"clock":clock,"actor":actor,"sequence":sequence});
            let mut fields = json!({});
            for key in &table.columns {
                fields[key] = json!({"event":event,"stamp":stamp,"value":{"kind":"values","values":[actual[key]]}});
            }
            let row = json!({"ref":r,"fields":fields,"deleted":false,"lifecycle":stamp,"lifecycleEvent":event});
            stored::validate_witness(bytes, &row, id)?;
            return Ok(row);
        }
        stored::decode_upgrade_row(
            bytes,
            [name, text(&r["key"])?, text(&r["birth"])?],
            &self.dictionary,
            LIMIT,
        )
    }
    pub(super) fn seed(&self, jobs: &mut Jobs) -> Result<(), String> {
        let mut q=self.db.prepare("SELECT i.row_key,r.baseline FROM replica_rows r JOIN replica_identity i USING(id) WHERE r.baseline IS NOT NULL ORDER BY r.baseline_order").map_err(sql)?;
        let mut rows = q.query([]).map_err(sql)?;
        let mut size = 0;
        while let Some(record) = rows.next().map_err(sql)? {
            let [table, key, birth] = self.basis.decode(
                record
                    .get_ref(0)
                    .map_err(sql)?
                    .as_blob()
                    .map_err(|_| INVALID)?,
            )?;
            let r = json!({"table":table,"key":key,"birth":birth});
            let binding = self.binding(&r)?;
            let raw = record
                .get_ref(1)
                .map_err(sql)?
                .as_blob()
                .map_err(|_| INVALID)?;
            size += raw.len();
            if size > LIMIT || jobs.items.len() > 128 {
                return Err(FALLBACK.into());
            }
            let row = self.decode(&r, &binding, raw)?;
            self.stage(&binding, &row, 0, jobs)?;
        }
        Ok(())
    }
    fn stage(
        &self,
        b: &Binding,
        row: &Value,
        sequence: i64,
        jobs: &mut Jobs,
    ) -> Result<(), String> {
        let r = &row["ref"];
        let t = self.tables.get(text(&r["table"])?).ok_or(FALLBACK)?;
        let values = &row["fields"];
        if row["deleted"] != false
            || list(&t.def["fields"])?.len() != values.as_object().ok_or(INVALID)?.len()
        {
            return Err(FALLBACK.into());
        }
        if r["birth"] == "keyed" {
            if t.def["identity"] == "allocated" {
                return Err(INVALID.into());
            }
            let mut key = Vec::new();
            for field in list(&t.def["keyFields"])? {
                let field = text(field)?;
                key.push(json!([field, values[field]["value"]]));
            }
            if replica_json::canonical_bytes(&Value::Array(key))? != text(&r["key"])?.as_bytes() {
                return Err(INVALID.into());
            }
        } else if t.def["identity"] != "allocated" {
            return Err(INVALID.into());
        }
        // 连续覆盖的中间态保留在工作库。只在读到物化行记录的最后一次更新时重新展开原件。
        let mut last: i64 = self
            .work
            .prepare_cached("SELECT final_at FROM live WHERE id=?")
            .map_err(sql)?
            .query_row([b.id], |r| r.get(0))
            .optional()
            .map_err(sql)?
            .unwrap_or(0);
        let matches = if sequence < last {
            false
        } else {
            let bytes: Vec<u8> = self
                .db
                .prepare_cached(
                    "SELECT coalesce(materialized,baseline) FROM replica_rows WHERE id=?",
                )
                .map_err(sql)?
                .query_row([b.id], |v| v.get(0))
                .map_err(sql)?;
            let current = self.decode(r, b, &bytes)?;
            for value in current["fields"].as_object().ok_or(INVALID)?.values() {
                last = last.max(
                    text(&value["stamp"]["sequence"])?
                        .parse::<i64>()
                        .map_err(|_| INVALID)?,
                );
            }
            current == *row
        };
        let pending = if matches {
            self.verify(t, b, values, jobs)?;
            None
        } else {
            let payload = serde_json::to_vec(row).map_err(|_| INVALID)?;
            if payload.len() > LIMIT {
                return Err(FALLBACK.into());
            }
            Some(payload)
        };
        self.work.prepare_cached("INSERT INTO live(id,pending,final_at) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET pending=excluded.pending,final_at=excluded.final_at").map_err(sql)?.execute(params![b.id,pending,last]).map_err(sql)?;
        Ok(())
    }
    fn target(&self, reference: &Value) -> Result<Value, String> {
        let b = self.binding(reference)?;
        if !self
            .work
            .prepare_cached("SELECT EXISTS(SELECT 1 FROM live WHERE id=?)")
            .map_err(sql)?
            .query_row([b.id], |r| r.get::<_, bool>(0))
            .map_err(sql)?
        {
            return Err(FALLBACK.into());
        }
        Ok(b.local)
    }
    fn verify(
        &self,
        table: &Table,
        b: &Binding,
        fields: &Value,
        jobs: &mut Jobs,
    ) -> Result<(), String> {
        let actual = self.read(table, b)?;
        for def in list(&table.def["fields"])? {
            let id = text(&def["id"])?;
            let field = &fields[id]["value"];
            let cols = list(&def["columns"])?;
            let values = cols
                .iter()
                .map(|n| Ok(&actual[text(n)?]))
                .collect::<Result<Vec<_>, String>>()?;
            if let Some(codec) = def["codec"].as_str() {
                if codec == "node-document@3" {
                    let raw = bind_sql(&field["values"][0])?;
                    let rusqlite::types::Value::Blob(bytes) = raw else {
                        return Err(INVALID.into());
                    };
                    let rusqlite::types::Value::Blob(physical) = bind_sql(values[0])? else {
                        return Err(INVALID.into());
                    };
                    if !list(&field["references"])?.is_empty() || list(&field["values"])?.len() != 1
                    {
                        return Err(FALLBACK.into());
                    }
                    verify_document(&bytes, &physical)?;
                    let mut job = json!({});
                    job["document"] = Value::String(STANDARD.encode(physical));
                    jobs.push(job)?;
                } else {
                    let mut targets = Vec::new();
                    if let Some(references) = field["references"].as_array() {
                        for edge in references {
                            targets.push(self.target(&edge["target"])?);
                        }
                    }
                    let mut job = json!({"table":table.def["name"],"key":id,"codec":codec,"field":field,"values":values,
                   "context":{"content_id":actual["content_id"],"project_item_type":actual["project_item_type"]}});
                    job["targets"] = Value::Array(targets);
                    jobs.push(job)?;
                }
                continue;
            }
            if field.get("references").is_some() || def.get("jsonReferences").is_some() {
                return Err(FALLBACK.into());
            }
            let expected = if field["kind"] == "reference" {
                let reference = &def["reference"];
                let target = &field["target"];
                let mut name = &reference["table"];
                if let Some(column) = reference["discriminator"].as_str() {
                    name = &reference["variants"][text(&actual[column]["value"])?];
                }
                let target_def = &self.tables.get(text(name)?).ok_or(FALLBACK)?.def;
                if target["table"] != *name || reference["columns"] != target_def["primaryKey"] {
                    return Err(FALLBACK.into());
                }
                self.target(target)?
            } else {
                if let Some(reference) = def.get("reference") {
                    if !reference["emptyValues"]
                        .as_array()
                        .is_some_and(|a| a.contains(&field["values"]))
                    {
                        return Err(FALLBACK.into());
                    }
                }
                field["values"].clone()
            };
            if list(&expected)?.iter().ne(values) {
                return Err(FALLBACK.into());
            }
        }
        Ok(())
    }
    pub(super) fn apply(&self, sequence: i64, jobs: &mut Jobs) -> Result<(), String> {
        let c = &self.scope.configuration;
        let id = format!("{}#{sequence}", c.actor);
        let(raw,detail,manifest,group):(Vec<u8>,String,String,String)=self.db.prepare_cached("SELECT e.payload,a.detail,p.manifest,p.id FROM replica_events e
      JOIN replica_applications a ON e.id=a.event_id JOIN replica_publication_members m ON m.event_id=e.id JOIN replica_publications p ON m.publication_id=p.id
      WHERE e.id=? AND e.sequence=? AND e.lamport=?").map_err(sql)?.query_row(params![id,sequence,sequence],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?))).map_err(|_|FALLBACK)?;
        let publication = format!(
            "publication:{}",
            crate::database::common::digest_hex(ring::digest::digest(
                &ring::digest::SHA256,
                &replica_json::canonical_bytes(&json!([id]))?
            ))
        );
        if group != publication
            || detail != json!({"event":id,"status":"applied"}).to_string()
            || manifest != json!({"events":[id],"id":group}).to_string()
        {
            return Err(FALLBACK.into());
        }
        if raw.first() != Some(&b'{') {
            return Err(FALLBACK.into());
        }
        let mut event: Value = serde_json::from_slice(&raw).map_err(|_| INVALID)?;
        if event["protocol"] != 1
            || event["id"] != id
            || event["profile"] != c.profile_hash
            || event["source"] != c.source_id
            || event["epoch"] != c.epoch
            || event["actor"] != c.actor
            || event["sequence"] != sequence.to_string()
            || event["clock"] != event["sequence"]
            || event.as_object().ok_or(INVALID)?.len() != 10
            || replica_json::canonical_bytes(&event)? != raw
        {
            return Err(INVALID.into());
        }
        let deps = list(&event["dependencies"])?;
        let prefix = format!("{}#", c.actor);
        for (i, dep) in deps.iter().enumerate() {
            let value = text(dep)?;
            let counter = value
                .strip_prefix(&prefix)
                .ok_or(FALLBACK)?
                .parse::<i64>()
                .map_err(|_| INVALID)?;
            if !(1..sequence).contains(&counter)
                || value != format!("{prefix}{counter}")
                || i > 0 && value <= text(&deps[i - 1])?
            {
                return Err(FALLBACK.into());
            }
        }
        if std::str::from_utf8(&raw)
            .map_err(|_| INVALID)?
            .contains("\"$tauField\"")
        {
            if replica_field_objects::expanded_size(&self.db, &mut event, raw.len())? > LIMIT {
                return Err(FALLBACK.into());
            }
            replica_field_objects::inflate(&self.db, &mut event, raw.len())?;
        }
        let mutations = list(&event["mutations"])?;
        if mutations.is_empty() || mutations.len() > 4096 {
            return Err(FALLBACK.into());
        }
        let mut added = HashSet::new();
        let mut group_rows = Vec::new();
        for mutation in mutations {
            let b = self.binding(&mutation["row"])?;
            if !added.insert(b.id) {
                return Err(INVALID.into());
            }
            if mutation["kind"] == "create" {
                self.work
                    .prepare_cached("INSERT INTO live(id) VALUES(?)")
                    .map_err(sql)?
                    .execute([b.id])
                    .map_err(|_| FALLBACK)?;
            }
            group_rows.push(b);
        }
        let stamp = json!({"actor":c.actor,"sequence":event["sequence"],"clock":event["clock"]});
        for (mutation, b) in mutations.iter().zip(group_rows) {
            let reference = &mutation["row"];
            let name = text(&reference["table"])?;
            let t = &self.tables.get(name).ok_or(FALLBACK)?.def;
            let fields = mutation["fields"].as_object().ok_or(INVALID)?;
            if mutation.as_object().ok_or(INVALID)?.len() != 3
                || reference.as_object().ok_or(INVALID)?.len() != 3
                || fields.is_empty()
            {
                return Err(INVALID.into());
            }
            let create = mutation["kind"] == "create";
            let mut row = if create {
                if t["identity"] == "allocated" && reference["birth"] != id {
                    return Err(FALLBACK.into());
                }
                json!({"ref":reference,"deleted":false,"lifecycle":stamp,"lifecycleEvent":id,"fields":{}})
            } else {
                if mutation["kind"] != "update" || t["appendOnly"] == true {
                    return Err(FALLBACK.into());
                }
                let prior: Option<Vec<u8>> = self
                    .work
                    .prepare_cached("SELECT pending FROM live WHERE id=?")
                    .map_err(sql)?
                    .query_row([b.id], |r| r.get(0))
                    .map_err(|_| FALLBACK)?;
                serde_json::from_slice(&prior.ok_or(FALLBACK)?).map_err(|_| INVALID)?
            };
            for group in list(&t["groups"])? {
                let g = list(group)?;
                let mut count = 0;
                for field in g {
                    if fields.contains_key(text(field)?) {
                        count += 1
                    }
                }
                if count != 0 && count != g.len() {
                    return Err(INVALID.into());
                }
            }
            let mut merges = Vec::new();
            for (key, value) in fields {
                let def = list(&t["fields"])?
                    .iter()
                    .find(|f| f["id"] == *key)
                    .ok_or(INVALID)?;
                stored::validate_field(value)?;
                let mut version = json!({"stamp":stamp,"event":id,"value":value});
                if let Some(codec) = def["codec"].as_str() {
                    if !create {
                        let old = &row["fields"][key];
                        if !matches!(codec, "project-items@1" | "project-roots@1")
                            || !list(&old["sources"])?.iter().all(|event_id| {
                                event["dependencies"]
                                    .as_array()
                                    .is_some_and(|v| v.contains(event_id))
                            })
                        {
                            return Err(FALLBACK.into());
                        }
                        merges.push((key, old["value"].clone()));
                    }
                    version["sources"] = json!([id]);
                } else if !create {
                    // 复合引用、键与约束列的中间值不能只用最终 SQL 行证明。
                    let column = list(&t["columns"])?
                        .iter()
                        .find(|c| c["name"] == key.as_str())
                        .ok_or(FALLBACK)?;
                    let kind = match column["type"].as_str() {
                        Some("TEXT") => "text",
                        Some("INTEGER") => "integer",
                        _ => return Err(FALLBACK.into()),
                    };
                    if def.get("reference").is_some()
                        || def.get("jsonReferences").is_some()
                        || list(&t["primaryKey"])?.contains(&column["name"])
                        || t["slotKey"] == column["name"]
                        || t["appendOnly"] == true
                        || value["values"][0]["kind"] != kind
                        || list(&value["values"])?.len() != 1
                        || value.get("references").is_some()
                        || !ordinary_column(t, key)?
                    {
                        return Err(FALLBACK.into());
                    }
                }
                row["fields"][key] = version;
            }
            let offset = jobs.items.len();
            self.stage(&b, &row, sequence, jobs)?;
            for (key, old) in merges {
                jobs.reserve(&old)?;
                let job = jobs.items[offset..]
                    .iter_mut()
                    .find(|job| job["key"] == *key)
                    .ok_or(FALLBACK)?;
                job["merge"] = old;
            }
        }
        Ok(())
    }
    pub(super) fn finish(&self) -> Result<(), String> {
        let (count, pending): (i64, i64) = self
            .work
            .query_row("SELECT count(*),count(pending) FROM live", [], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .map_err(sql)?;
        let actual: i64 = self
            .db
            .query_row("SELECT count(*) FROM replica_identity", [], |r| r.get(0))
            .map_err(sql)?;
        if pending != 0 || actual != count {
            return Err(FALLBACK.into());
        }
        for (name, table) in &self.tables {
            let total: i64 = self
                .db
                .query_row(
                    &format!("SELECT count(*) FROM {}", quoted(&table.def["name"])?),
                    [],
                    |r| r.get(0),
                )
                .map_err(sql)?;
            let identities: i64 = self
                .db
                .query_row(
                    "SELECT count(*) FROM replica_identity WHERE table_name=?",
                    [name],
                    |r| r.get(0),
                )
                .map_err(sql)?;
            if total != identities {
                return Err(FALLBACK.into());
            }
        }
        if self
            .db
            .query_row("PRAGMA foreign_key_check", [], |_| Ok(()))
            .optional()
            .map_err(sql)?
            .is_some()
        {
            return Err(INVALID.into());
        }
        Ok(())
    }
}

fn ordinary_column(t: &Value, key: &str) -> Result<bool, String> {
    // 限于单列的普通寄存器，多列约束、唯一索引和影响其他行的修改仍由共享规划器裁决。
    let column = key.to_ascii_lowercase();
    if list(&t["groups"])?.iter().any(|group| {
        group
            .as_array()
            .is_some_and(|g| g.len() > 1 && g.iter().any(|name| name == key))
    }) {
        return Ok(false);
    }
    for index in list(&t["indexes"])? {
        let sql = text(&index["sql"])?.to_ascii_lowercase();
        if sql.contains("unique") && sql.contains(&column) {
            return Ok(false);
        }
    }
    let sql = text(&t["sql"])?.to_ascii_lowercase();
    if sql.contains("unique") || sql.contains("generated") || sql.contains(" references ") {
        return Ok(false);
    }
    for clause in sql.split("check").skip(1) {
        let mut depth = 0;
        let Some(end) = clause.char_indices().find_map(|(pos, c)| {
            if c == '(' {
                depth += 1
            }
            if c == ')' {
                depth -= 1;
                if depth == 0 {
                    return Some(pos);
                }
            }
            None
        }) else {
            return Ok(false);
        };
        if clause[..end].contains(&column) {
            return Ok(false);
        }
    }
    Ok(true)
}

fn verify_document(bytes: &[u8], physical: &[u8]) -> Result<(), String> {
    if physical == bytes {
        return Ok(());
    }
    if physical.len() < 50
        || !physical.starts_with(&[255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 84, 68, 1])
        || u32::from_be_bytes(physical[13..17].try_into().map_err(|_| INVALID)?) as usize
            != bytes.len()
        || ring::digest::digest(&ring::digest::SHA256, bytes).as_ref() != &physical[17..49]
    {
        return Err(FALLBACK.into());
    }
    let mut decoder = flate2::Decompress::new(true);
    let mut output = vec![0; bytes.len() + 1];
    let compressed = &physical[49..];
    if decoder
        .decompress(compressed, &mut output, flate2::FlushDecompress::Finish)
        .map_err(|_| INVALID)?
        != flate2::Status::StreamEnd
        || decoder.total_in() != compressed.len() as u64
        || decoder.total_out() != bytes.len() as u64
        || output[..bytes.len()] != *bytes
    {
        return Err(INVALID.into());
    }
    Ok(())
}
