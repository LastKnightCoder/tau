use flate2::{Decompress, FlushDecompress, Status};
use rusqlite::{params, Connection};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;

#[path = "replica_stored_row.rs"]
mod stored;

const DAMAGED: &str = "REPLICA_STORAGE_DAMAGED: 旧行不能证明无损转换，原材料保留";

fn object<'a>(value: &'a Value, keys: &[&str]) -> Result<&'a Map<String, Value>, String> {
    let value = value.as_object().ok_or(DAMAGED)?;
    if value.keys().any(|key| !keys.contains(&key.as_str())) {
        return Err(DAMAGED.into());
    }
    Ok(value)
}
fn string(value: &Value) -> Result<&str, String> {
    value.as_str().ok_or_else(|| DAMAGED.into())
}
fn array(value: &Value) -> Result<&[Value], String> {
    value
        .as_array()
        .map(Vec::as_slice)
        .ok_or_else(|| DAMAGED.into())
}
fn flag(value: &Value) -> Result<bool, String> {
    value.as_bool().ok_or_else(|| DAMAGED.into())
}

pub(super) fn json_bytes(value: &Value) -> Result<u64, String> {
    fn quoted(value: &str) -> u64 {
        2 + value
            .as_bytes()
            .iter()
            .map(|byte| match byte {
                b'"' | b'\\' | 8 | 9 | 10 | 12 | 13 => 2,
                0..=31 => 6,
                _ => 1,
            })
            .sum::<u64>()
    }
    Ok(match value {
        Value::Null => 4,
        Value::Bool(value) => {
            if *value {
                4
            } else {
                5
            }
        }
        Value::String(value) => quoted(value),
        Value::Number(value) => {
            let value = value
                .as_f64()
                .filter(|value| value.is_finite())
                .ok_or(DAMAGED)?;
            if value == 0.0 {
                1
            } else {
                ryu_js::Buffer::new().format_finite(value).len() as u64
            }
        }
        Value::Array(values) => {
            2 + values.len().saturating_sub(1) as u64
                + values
                    .iter()
                    .map(json_bytes)
                    .collect::<Result<Vec<_>, _>>()?
                    .iter()
                    .sum::<u64>()
        }
        Value::Object(values) => {
            let mut length = 2 + values.len().saturating_sub(1) as u64;
            for (key, value) in values {
                length += quoted(key) + 1 + json_bytes(value)?;
            }
            length
        }
    })
}

trait Output {
    fn write(&mut self, bytes: &[u8]);
}
impl Output for Sha256 {
    fn write(&mut self, bytes: &[u8]) {
        self.update(bytes);
    }
}
impl Output for Option<Sha256> {
    fn write(&mut self, bytes: &[u8]) {
        if let Some(digest) = self {
            digest.update(bytes);
        }
    }
}
impl Output for Vec<u8> {
    fn write(&mut self, bytes: &[u8]) {
        self.extend_from_slice(bytes);
    }
}
#[derive(Default)]
struct Encoded<T = Sha256> {
    output: T,
    bytes: u64,
}
impl<T: Output> Encoded<T> {
    fn data(&mut self, bytes: &[u8]) {
        self.output.write(bytes);
        self.bytes += bytes.len() as u64;
    }
    fn byte(&mut self, value: u8) {
        self.data(&[value]);
    }
    fn uint(&mut self, mut value: u64) {
        loop {
            let next = (value & 127) as u8;
            value >>= 7;
            self.byte(next | if value > 0 { 128 } else { 0 });
            if value == 0 {
                break;
            }
        }
    }
    fn text(&mut self, value: &str) {
        self.uint(value.len() as u64);
        self.data(value.as_bytes());
    }
    fn reference(&mut self, value: &Value) -> Result<(), String> {
        object(value, &["table", "key", "birth"])?;
        for key in ["table", "key", "birth"] {
            self.text(string(&value[key])?);
        }
        Ok(())
    }
    fn sql(&mut self, value: &Value) -> Result<(), String> {
        object(value, &["kind", "value"])?;
        match string(&value["kind"])? {
            "null" => {
                object(value, &["kind"])?;
                self.byte(0)
            }
            "integer" => {
                self.byte(1);
                let text = string(&value["value"])?;
                let number = text.parse::<i64>().map_err(|_| DAMAGED)?;
                if number.to_string() != text {
                    return Err(DAMAGED.into());
                }
                if number.unsigned_abs() <= 9_007_199_254_740_991 {
                    self.byte(0);
                    let mut absolute = number.unsigned_abs();
                    self.byte(
                        (absolute & 63) as u8
                            | if number < 0 { 64 } else { 0 }
                            | if absolute > 63 { 128 } else { 0 },
                    );
                    absolute >>= 6;
                    while absolute > 0 {
                        self.byte((absolute & 127) as u8 | if absolute > 127 { 128 } else { 0 });
                        absolute >>= 7;
                    }
                } else {
                    self.byte(1);
                    self.data(&number.to_be_bytes());
                }
            }
            "real" => {
                self.byte(2);
                let number = value["value"]
                    .as_f64()
                    .filter(|value| value.is_finite())
                    .ok_or(DAMAGED)?;
                self.data(&number.to_bits().to_be_bytes());
            }
            "text" => {
                self.byte(3);
                self.text(string(&value["value"])?);
            }
            "blob" => {
                self.byte(4);
                let text = string(&value["value"])?;
                if text.len() % 2 != 0 {
                    return Err(DAMAGED.into());
                }
                self.uint((text.len() / 2) as u64);
                let nibble = |byte: u8| match byte {
                    b'0'..=b'9' => Some(byte - b'0'),
                    b'a'..=b'f' => Some(byte - b'a' + 10),
                    _ => None,
                };
                for pair in text.as_bytes().chunks_exact(2) {
                    self.byte(
                        (nibble(pair[0]).ok_or(DAMAGED)? << 4) | nibble(pair[1]).ok_or(DAMAGED)?,
                    );
                }
            }
            _ => return Err(DAMAGED.into()),
        }
        Ok(())
    }
    fn field(&mut self, value: &Value) -> Result<(), String> {
        match string(&value["kind"])? {
            "reference" => {
                object(value, &["kind", "target"])?;
                self.byte(1);
                self.reference(&value["target"])?;
            }
            "values" => {
                object(value, &["kind", "values", "references"])?;
                self.byte(0);
                let values = array(&value["values"])?;
                self.uint(values.len() as u64);
                for value in values {
                    self.sql(value)?;
                }
                self.byte(u8::from(value.get("references").is_some()));
                if let Some(references) = value.get("references") {
                    let references = array(references)?;
                    self.uint(references.len() as u64);
                    for reference in references {
                        object(reference, &["target", "required"])?;
                        self.reference(&reference["target"])?;
                        self.byte(u8::from(flag(&reference["required"])?));
                    }
                }
            }
            _ => return Err(DAMAGED.into()),
        }
        Ok(())
    }
}

pub(super) fn validate_field(value: &Value) -> Result<(), String> {
    Encoded::<Option<Sha256>>::default().field(value)
}

pub(super) fn decode_logical_row(
    bytes: &[u8],
    reference: [&str; 3],
    dictionary: &[u8],
) -> Result<Value, String> {
    stored::decode(bytes, reference, dictionary)
}

pub(super) fn decode_upgrade_row(
    bytes: &[u8],
    reference: [&str; 3],
    dictionary: &[u8],
    limit: usize,
) -> Result<Value, String> {
    stored::decode_limited(bytes, reference, dictionary, limit)
}

pub(super) fn validate_witness(bytes: &[u8], row: &Value, origin: i64) -> Result<(), String> {
    let witness = stored::witness(bytes)?.ok_or(DAMAGED)?;
    if witness.origin != origin
        || witness.bytes != json_bytes(row)?
        || witness.sha != super::replica_json::canonical_hash(row)?
    {
        return Err(DAMAGED.into());
    }
    Ok(())
}

pub(super) fn decode_sql_key(bytes: &[u8]) -> Result<Value, String> {
    stored::key(bytes)
}
pub(super) fn encode_sql_key(values: &Value) -> Result<Vec<u8>, String> {
    let values = array(values)?;
    let mut encoded = Encoded::<Vec<u8>>::default();
    encoded.data(&[0xa1, 1]);
    encoded.uint(values.len() as u64);
    for value in values {
        encoded.sql(value)?;
    }
    Ok(encoded.output)
}

fn version(stamp: &Value, event: &Value) -> Result<[String; 4], String> {
    object(stamp, &["clock", "actor", "sequence"])?;
    Ok([
        string(&stamp["clock"])?.to_owned(),
        string(&stamp["actor"])?.to_owned(),
        string(&stamp["sequence"])?.to_owned(),
        string(event)?.to_owned(),
    ])
}

/// 以旧逻辑值独立构造编码摘要，不依赖新版压缩器或按表推测丢弃字段。
pub(crate) fn preserves_row(
    old: &[u8],
    new: &[u8],
    reference: [&str; 3],
    dictionary: &[u8],
) -> Result<Option<RowOriginProof>, String> {
    let old_witness = stored::witness(old)?;
    let new_witness = stored::witness(new)?;
    let row: Value = if old_witness.is_some() {
        stored::decode(new, reference, dictionary)?
    } else {
        decode_logical_row(old, reference, dictionary)?
    };
    object(
        &row,
        &["ref", "deleted", "lifecycle", "lifecycleEvent", "fields"],
    )?;
    object(&row["ref"], &["table", "key", "birth"])?;
    for (key, expected) in ["table", "key", "birth"].into_iter().zip(reference) {
        if string(&row["ref"][key])? != expected {
            return Err(DAMAGED.into());
        }
    }
    let mut fields = row["fields"]
        .as_object()
        .ok_or(DAMAGED)?
        .iter()
        .collect::<Vec<_>>();
    fields.sort_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
    let mut versions = Vec::new();
    let mut known = HashMap::new();
    let mut index = |stamp: &Value, event: &Value| -> Result<usize, String> {
        let value = version(stamp, event)?;
        if let Some(index) = known.get(&value) {
            return Ok(*index);
        }
        let index = versions.len();
        known.insert(value.clone(), index);
        versions.push(value);
        Ok(index)
    };
    let lifecycle = index(&row["lifecycle"], &row["lifecycleEvent"])?;
    let mut indices = Vec::with_capacity(fields.len());
    for (_, field) in &fields {
        object(field, &["stamp", "event", "value", "sources"])?;
        indices.push(index(&field["stamp"], &field["event"])?);
    }
    let immutable = (versions.len() == 1
        && !flag(&row["deleted"])?
        && fields
            .iter()
            .all(|(_, field)| field.get("sources").is_none()))
    .then(|| versions[0].clone());
    let mut encoded = Encoded {
        output: new_witness.is_none().then(Sha256::new),
        bytes: 0,
    };
    encoded.byte(u8::from(flag(&row["deleted"])?));
    encoded.uint(versions.len() as u64);
    for version in versions {
        for part in version {
            encoded.text(&part);
        }
    }
    encoded.uint(lifecycle as u64);
    encoded.uint(fields.len() as u64);
    for ((id, field), version) in fields.into_iter().zip(indices) {
        encoded.text(id);
        encoded.uint(version as u64);
        encoded.field(&field["value"])?;
        encoded.byte(u8::from(field.get("sources").is_some()));
        if let Some(sources) = field.get("sources") {
            let sources = array(sources)?;
            encoded.uint(sources.len() as u64);
            for source in sources {
                encoded.text(string(source)?);
            }
        }
    }
    if let Some(witness) = new_witness {
        let version = immutable.ok_or(DAMAGED)?;
        if witness.bytes != json_bytes(&row)?
            || witness.sha != super::replica_json::canonical_hash(&row).map_err(|_| DAMAGED)?
        {
            return Err(DAMAGED.into());
        }
        return Ok(Some(RowOriginProof {
            id: witness.origin,
            version,
        }));
    }
    verify_payload(
        new,
        dictionary,
        encoded.bytes,
        json_bytes(&row)?,
        encoded.output.ok_or(DAMAGED)?.finalize().into(),
    )?;
    if let Some(witness) = old_witness {
        if witness.bytes != json_bytes(&row)?
            || witness.sha != super::replica_json::canonical_hash(&row).map_err(|_| DAMAGED)?
        {
            return Err(DAMAGED.into());
        }
        return Ok(Some(RowOriginProof {
            id: witness.origin,
            version: immutable.ok_or(DAMAGED)?,
        }));
    }
    Ok(None)
}

pub(crate) struct RowOriginProof {
    id: i64,
    version: [String; 4],
}

pub(crate) struct RowOriginProofs {
    db: Connection,
}
impl RowOriginProofs {
    pub fn new() -> Result<Self, String> {
        let db = Connection::open("").map_err(|e| e.to_string())?;
        db.execute_batch("CREATE TABLE origins(id INTEGER PRIMARY KEY,clock TEXT NOT NULL,actor TEXT NOT NULL,sequence TEXT NOT NULL,event TEXT NOT NULL);BEGIN").map_err(|e|e.to_string())?;
        Ok(Self { db })
    }
    pub fn remember(&self, proof: RowOriginProof) -> Result<(), String> {
        let [clock, actor, sequence, event] = proof.version;
        let changed = self.db.prepare_cached("INSERT INTO origins VALUES(?1,?2,?3,?4,?5) ON CONFLICT(id) DO UPDATE SET clock=excluded.clock WHERE origins.clock=excluded.clock AND origins.actor=excluded.actor AND origins.sequence=excluded.sequence AND origins.event=excluded.event").map_err(|e|e.to_string())?.execute(params![proof.id,clock,actor,sequence,event]).map_err(|e|e.to_string())?;
        if changed != 1 {
            return Err(DAMAGED.into());
        }
        Ok(())
    }
    pub fn verify(&self, target: &Connection, profile: &str) -> Result<(), String> {
        let any: bool = self
            .db
            .query_row("SELECT EXISTS(SELECT 1 FROM origins)", [], |row| row.get(0))
            .map_err(|e| e.to_string())?;
        if !any {
            return Ok(());
        }
        let mut read = self
            .db
            .prepare("SELECT id,clock,actor,sequence,event FROM origins")
            .map_err(|e| e.to_string())?;
        let mut rows = read.query([]).map_err(|e| e.to_string())?;
        let mut lookup = target.prepare("SELECT profile_hash,clock,actor,sequence,event_id FROM replica_row_origins WHERE id=?1").map_err(|e|e.to_string())?;
        while let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let id: i64 = row.get(0).map_err(|_| DAMAGED)?;
            let expected = [
                profile.to_owned(),
                row.get(1).map_err(|_| DAMAGED)?,
                row.get(2).map_err(|_| DAMAGED)?,
                row.get(3).map_err(|_| DAMAGED)?,
                row.get(4).map_err(|_| DAMAGED)?,
            ];
            let actual: [String; 5] = lookup
                .query_row([id], |row| {
                    Ok([
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ])
                })
                .map_err(|_| DAMAGED)?;
            if actual != expected {
                return Err(DAMAGED.into());
            }
        }
        let unknown: bool = {
            let basis = super::replica_reference_storage::basis(target)?;
            let mut unknown = target
                .prepare("SELECT table_name,global_key,birth FROM replica_unknown_state")
                .map_err(|e| e.to_string())?;
            let mut rows = unknown.query([]).map_err(|e| e.to_string())?;
            let mut lookup=target.prepare("SELECT EXISTS(SELECT 1 FROM replica_identity i JOIN replica_rows r ON r.id=i.id WHERE i.row_key=?1 AND (substr(r.baseline,1,4)=X'54570100' OR substr(r.materialized,1,4)=X'54570100'))").map_err(|e|e.to_string())?;
            let mut found = false;
            while let Some(row) = rows.next().map_err(|e| e.to_string())? {
                let reference: [String; 3] = [
                    row.get(0).map_err(|e| e.to_string())?,
                    row.get(1).map_err(|e| e.to_string())?,
                    row.get(2).map_err(|e| e.to_string())?,
                ];
                let key = basis.encode(reference.each_ref().map(String::as_str))?;
                if lookup
                    .query_row([key], |row| row.get::<_, bool>(0))
                    .map_err(|e| e.to_string())?
                {
                    found = true;
                    break;
                }
            }
            found
        };
        if unknown {
            return Err(DAMAGED.into());
        }
        Ok(())
    }
}

fn verify_payload(
    bytes: &[u8],
    dictionary: &[u8],
    expected: u64,
    logical_bytes: u64,
    hash: [u8; 32],
) -> Result<(), String> {
    if !bytes.starts_with(&[0x54, 0x52, 1, 0]) || bytes.len() < 13 {
        return Err(DAMAGED.into());
    }
    let end = bytes[4..bytes.len().min(15)]
        .iter()
        .position(|byte| *byte == b'|')
        .ok_or(DAMAGED)?
        + 4;
    let logical = std::str::from_utf8(&bytes[4..end])
        .map_err(|_| DAMAGED)?
        .parse::<u32>()
        .map_err(|_| DAMAGED)?;
    if logical == 0 || u64::from(logical) != logical_bytes {
        return Err(DAMAGED.into());
    }
    let mut position = end + 1;
    let mut length = 0u64;
    let mut shift = 0;
    loop {
        let byte = *bytes.get(position).ok_or(DAMAGED)?;
        position += 1;
        if shift > 28 {
            return Err(DAMAGED.into());
        }
        length |= u64::from(byte & 127) << shift;
        shift += 7;
        if byte & 128 == 0 {
            break;
        }
    }
    if length != expected {
        return Err(DAMAGED.into());
    }
    let compressed = &bytes[position..];
    let mut decoder = Decompress::new(true);
    let mut actual = Sha256::new();
    let mut buffer = vec![0; expected.clamp(1, 64 * 1024) as usize];
    let mut provided = false;
    loop {
        let before_in = decoder.total_in();
        let before_out = decoder.total_out();
        let result = decoder.decompress(
            &compressed[before_in as usize..],
            &mut buffer,
            FlushDecompress::None,
        );
        let written = (decoder.total_out() - before_out) as usize;
        if decoder.total_out() > expected {
            return Err(DAMAGED.into());
        }
        actual.update(&buffer[..written]);
        match result {
            Ok(Status::StreamEnd) => break,
            Err(error) if error.needs_dictionary().is_some() && !provided => {
                if decoder.set_dictionary(dictionary).map_err(|_| DAMAGED)?
                    != error.needs_dictionary().ok_or(DAMAGED)?
                {
                    return Err(DAMAGED.into());
                }
                provided = true;
            }
            Err(_) => return Err(DAMAGED.into()),
            _ if decoder.total_in() == before_in && decoder.total_out() == before_out => {
                return Err(DAMAGED.into())
            }
            _ => {}
        }
    }
    let actual: [u8; 32] = actual.finalize().into();
    if decoder.total_out() != expected
        || decoder.total_in() != compressed.len() as u64
        || actual != hash
    {
        return Err(DAMAGED.into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;
    use serde_json::json;
    use std::path::{Path, PathBuf};

    fn isolated(name: &str) -> PathBuf {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../..")
            .canonicalize()
            .unwrap()
            .join("output/replica-business");
        let path = PathBuf::from(std::env::var(name).unwrap())
            .canonicalize()
            .unwrap();
        assert!(path.starts_with(root));
        path
    }

    #[test]
    #[ignore = "requires the synthetic Node/WASM immutable witness corpus"]
    fn json_and_binary_snapshots_keep_types_versions_and_references_in_row_witnesses() {
        fn bytes(value: &Value) -> Vec<u8> {
            let text = value.as_str().unwrap();
            assert_eq!(text.len() % 2, 0);
            text.as_bytes()
                .chunks_exact(2)
                .map(|pair| u8::from_str_radix(std::str::from_utf8(pair).unwrap(), 16).unwrap())
                .collect()
        }
        let directory = isolated("TAU_ROW_WITNESS_CORPUS_DIRECTORY");
        let mut verified = 0;
        for file in std::fs::read_dir(directory).unwrap() {
            let file = file.unwrap().path();
            if file.extension().and_then(|x| x.to_str()) != Some("json") {
                continue;
            }
            let case: Value = serde_json::from_slice(&std::fs::read(file).unwrap()).unwrap();
            let reference = [
                case["ref"]["table"].as_str().unwrap(),
                case["ref"]["key"].as_str().unwrap(),
                case["ref"]["birth"].as_str().unwrap(),
            ];
            let witness = bytes(&case["witness"]);
            let dictionary = case["dictionary"].as_str().unwrap().as_bytes();
            let expanded = bytes(&case["binary"]);
            let proof = preserves_row(&witness, &expanded, reference, dictionary)
                .unwrap()
                .unwrap();
            assert_eq!(proof.id, stored::witness(&witness).unwrap().unwrap().origin);
            let mut corrupt = witness.clone();
            let last = corrupt.len() - 1;
            corrupt[last] ^= 1;
            assert!(preserves_row(&corrupt, &expanded, reference, dictionary).is_err());
            verified += 1;
            for format in ["json", "binary"] {
                let original = bytes(&case[format]);
                let proof = preserves_row(&original, &witness, reference, dictionary)
                    .unwrap()
                    .unwrap();
                let evidence = RowOriginProofs::new().unwrap();
                evidence.remember(proof).unwrap();
                let target = Connection::open_in_memory().unwrap();
                target
                    .execute_batch(include_str!(
                        "../../../../../packages/db-schema/schema/main/54_replication.sql"
                    ))
                    .unwrap();
                let origin = &case["origin"];
                target.execute("INSERT INTO replica_row_origins(id,profile_hash,event_id,actor,clock,sequence)VALUES(?1,?2,?3,?4,?5,?6)",params![origin["id"].as_str().unwrap().parse::<i64>().unwrap(),origin["profile_hash"].as_str().unwrap(),origin["event_id"].as_str().unwrap(),origin["actor"].as_str().unwrap(),origin["clock"].as_str().unwrap(),origin["sequence"].as_str().unwrap()]).unwrap();
                let profile = case["profile"].as_str().unwrap();
                evidence.verify(&target, profile).unwrap();
                target
                    .execute("UPDATE replica_row_origins SET actor='different'", [])
                    .unwrap();
                assert!(evidence.verify(&target, profile).is_err());
                let mut corrupt = witness.clone();
                let last = corrupt.len() - 1;
                corrupt[last] ^= 1;
                assert!(preserves_row(&original, &corrupt, reference, dictionary).is_err());
                assert!(preserves_row(
                    &original,
                    &witness[..witness.len() - 1],
                    reference,
                    dictionary
                )
                .is_err());
                assert!(preserves_row(
                    &original,
                    &witness,
                    [reference[0], "different", reference[2]],
                    dictionary
                )
                .is_err());
                if format == "json" {
                    let mut changed: Value = serde_json::from_slice(&original).unwrap();
                    changed["deleted"] = Value::Bool(true);
                    assert!(preserves_row(
                        &serde_json::to_vec(&changed).unwrap(),
                        &witness,
                        reference,
                        dictionary
                    )
                    .is_err());
                    changed["deleted"] = Value::Bool(false);
                    let first = changed["fields"]
                        .as_object_mut()
                        .unwrap()
                        .values_mut()
                        .next()
                        .unwrap();
                    first["sources"] = json!([]);
                    assert!(preserves_row(
                        &serde_json::to_vec(&changed).unwrap(),
                        &witness,
                        reference,
                        dictionary
                    )
                    .is_err());
                }
                verified += 1;
            }
        }
        assert!(verified > 0, "empty native row witness corpus");
        eprintln!("[replica-row-witness] verified={verified}");
    }
}
