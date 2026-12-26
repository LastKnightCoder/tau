//! Native installs acknowledge a portable field only once all referenced bytes authenticate.
use super::{capture, replica_json, replica_native::RowChange};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

const INVALID: &str = "REPLICA_FIELD_INVALID";
const CHUNK: usize = 1024 * 1024;
const PAGE: usize = 1024;
fn hash(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn digest(value: &Value) -> Result<&str, String> {
    value
        .as_str()
        .filter(|s| {
            s.len() == 64
                && s.bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        })
        .ok_or_else(|| INVALID.into())
}
fn count(value: &Value, max: usize) -> Result<usize, String> {
    let text = value.as_str().ok_or(INVALID)?;
    text.parse::<usize>()
        .ok()
        .filter(|n| *n > 0 && *n <= max && n.to_string() == text)
        .ok_or_else(|| INVALID.into())
}
#[derive(Clone, Copy)]
struct Source<'a> {
    saved: &'a Connection,
    staged: Option<&'a Connection>,
}

impl<'a> Source<'a> {
    fn existing(saved: &'a Connection) -> Self {
        Self {
            saved,
            staged: None,
        }
    }
    fn object(self, kind: &str, key: &str) -> Result<Vec<u8>, String> {
        let read = |db: &Connection| {
            db.prepare_cached(
                "SELECT bytes FROM replica_field_objects WHERE kind=?1 AND hash=unhex(?2)",
            )?
            .query_row(params![kind, key], |r| r.get::<_, Vec<u8>>(0))
            .optional()
        };
        let new = self
            .staged
            .map(read)
            .transpose()
            .map_err(|_| INVALID)?
            .flatten();
        let bytes = match new {
            Some(bytes) => bytes,
            None => read(self.saved).map_err(|_| INVALID)?.ok_or(INVALID)?,
        };
        if bytes.is_empty() || bytes.len() > CHUNK || hash(&bytes) != key {
            return Err(INVALID.into());
        }
        Ok(bytes)
    }
}
fn manifest(source: Source<'_>, kind: &str, key: &str) -> Result<Vec<Value>, String> {
    let bytes = source.object(kind, key)?;
    let value: Value = serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
    if replica_json::canonical_bytes(&value)? != bytes {
        return Err(INVALID.into());
    }
    if let Value::Array(v) = value {
        Ok(v)
    } else {
        Err(INVALID.into())
    }
}
pub(super) fn root(db: &Connection, key: &str) -> Result<(usize, String, Vec<Value>), String> {
    source_root(Source::existing(db), key)
}
fn source_root(source: Source<'_>, key: &str) -> Result<(usize, String, Vec<Value>), String> {
    let root = manifest(source, "roots", key)?;
    if root.len() != 5 || root[0] != "tau.field@1" || root[1] != "canonical-field-json@1" {
        return Err(INVALID.into());
    }
    let total = count(&root[2], 256 * CHUNK)?;
    let pages = root[4].as_array().ok_or(INVALID)?;
    let chunks = total.div_ceil(CHUNK);
    let expected = digest(&root[3])?;
    if total <= CHUNK || pages.len() != chunks.div_ceil(PAGE) {
        return Err(INVALID.into());
    }
    Ok((total, expected.to_owned(), pages.clone()))
}
fn read_root(db: &Connection, key: &str) -> Result<Value, String> {
    read_root_with(Source::existing(db), key, true, |_, _| Ok(()))?.ok_or_else(|| INVALID.into())
}
// 单个无转义 SQL 文本或十六进制二进制有唯一的规范表示。片界切开 UTF-8、转义或结构化字段时走完整校验。
fn scalar_part(bytes: &[u8], offset: usize, total: usize, blob: &mut bool) -> bool {
    const TEXT: &[u8] = br#"{"kind":"values","values":[{"kind":"text","value":""#;
    const BLOB: &[u8] = br#"{"kind":"values","values":[{"kind":"blob","value":""#;
    const END: &[u8] = br#""}]}"#;
    if offset == 0 {
        *blob = bytes.starts_with(BLOB);
        if !*blob && !bytes.starts_with(TEXT) {
            return false;
        }
        if *blob && (total - BLOB.len() - END.len()) % 2 != 0 {
            return false;
        }
    }
    let start = TEXT.len().saturating_sub(offset);
    let end = (total - END.len()).saturating_sub(offset).min(bytes.len());
    let suffix = &bytes[end..];
    if !suffix.is_empty() {
        let begin = offset + end - (total - END.len());
        if END.get(begin..begin + suffix.len()) != Some(suffix) {
            return false;
        }
    }
    let body = &bytes[start..end];
    if *blob {
        body.iter()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(b))
    } else {
        std::str::from_utf8(body).is_ok()
            && !body.iter().any(|b| *b < 32 || matches!(*b, b'"' | b'\\'))
    }
}

fn read_root_with(
    source: Source<'_>,
    key: &str,
    expand: bool,
    mut visit: impl FnMut(&str, &str) -> Result<(), String>,
) -> Result<Option<Value>, String> {
    visit("roots", key)?;
    let (total, expected, pages) = source_root(source, key)?;
    let mut parts = Vec::new();
    let mut sent = 0;
    for p in pages {
        let desc = p.as_array().filter(|a| a.len() == 2).ok_or(INVALID)?;
        let n = count(&desc[0], PAGE)?;
        if n != PAGE.min((total - sent).div_ceil(CHUNK)) {
            return Err(INVALID.into());
        }
        let page_key = digest(&desc[1])?;
        visit("pages", page_key)?;
        let page = manifest(source, "pages", page_key)?;
        if page.len() != 2 || page[0] != "tau.field-parts@1" {
            return Err(INVALID.into());
        }
        let pieces = page[1].as_array().filter(|a| a.len() == n).ok_or(INVALID)?;
        for piece in pieces {
            let desc = piece.as_array().filter(|a| a.len() == 2).ok_or(INVALID)?;
            let n = count(&desc[0], CHUNK)?;
            if n != CHUNK.min(total - sent) {
                return Err(INVALID.into());
            }
            let chunk_key = digest(&desc[1])?;
            visit("chunks", chunk_key)?;
            parts.push((chunk_key.to_owned(), n));
            sent += n;
        }
    }
    if sent != total {
        return Err(INVALID.into());
    }
    let mut hash = Sha256::new();
    let mut original = Vec::with_capacity(if expand { total } else { 0 });
    let mut blob = false;
    let mut scalar = !expand;
    let mut offset = 0;
    for (index, (key, n)) in parts.iter().enumerate() {
        let bytes = source.object("chunks", key)?;
        if bytes.len() != *n {
            return Err(INVALID.into());
        }
        hash.update(&bytes);
        if scalar && !scalar_part(&bytes, offset, total, &mut blob) {
            scalar = false;
            original.reserve_exact(total);
            // 只在后续分片首次出现转义或结构变化时回读已验前缀；每片仍重新核对内容地址。
            for (key, _) in &parts[..index] {
                original.extend_from_slice(&source.object("chunks", key)?);
            }
        }
        if !scalar {
            original.extend_from_slice(&bytes);
        }
        offset += bytes.len();
    }
    if format!("{:x}", hash.finalize()) != expected {
        return Err(INVALID.into());
    }
    if scalar {
        return Ok(None);
    }
    let field: Value = serde_json::from_slice(&original).map_err(|_| INVALID)?;
    drop(original);
    if replica_json::canonical_hash(&field)? != expected {
        return Err(INVALID.into());
    }
    super::replica_row_reencoding::validate_field(&field).map_err(|_| INVALID)?;
    Ok(Some(field))
}
fn fields(
    event: &mut Value,
    mut visit: impl FnMut(&mut Value, &str) -> Result<(), String>,
) -> Result<(), String> {
    for mutation in event
        .get_mut("mutations")
        .and_then(Value::as_array_mut)
        .into_iter()
        .flatten()
    {
        for value in mutation
            .get_mut("fields")
            .and_then(Value::as_object_mut)
            .into_iter()
            .flat_map(|m| m.values_mut())
        {
            if let Some(marker) = value.get("$tauField") {
                if value.as_object().map(|m| m.len()) != Some(1) {
                    return Err(INVALID.into());
                }
                let key = digest(marker)?.to_owned();
                visit(value, &key)?;
            }
        }
    }
    Ok(())
}
#[derive(Default)]
struct Frame {
    bytes: usize,
    occurrences: BTreeMap<String, usize>,
}
impl Frame {
    fn read(event: &mut Value, bytes: usize) -> Result<Self, String> {
        let mut frame = Self {
            bytes,
            ..Self::default()
        };
        fields(event, |_, key| {
            *frame.occurrences.entry(key.to_owned()).or_default() += 1;
            Ok(())
        })?;
        Ok(frame)
    }
    fn budget(
        &self,
        source: Source<'_>,
        sizes: &mut BTreeMap<String, usize>,
    ) -> Result<usize, String> {
        let mut total = self.bytes;
        for (key, occurrences) in &self.occurrences {
            let size = match sizes.get(key) {
                Some(size) => *size,
                None => {
                    let (size, _, _) = source_root(source, key)?;
                    sizes.insert(key.clone(), size);
                    size
                }
            };
            let marker =
                replica_json::canonical_bytes(&serde_json::json!({"$tauField":key}))?.len();
            total = total
                .checked_add((size - marker).checked_mul(*occurrences).ok_or(INVALID)?)
                .ok_or(INVALID)?;
            if total > 256 * CHUNK {
                return Err("REPLICA_FIELD_CAPACITY".into());
            }
        }
        Ok(total)
    }
}
pub(super) fn expanded_size(
    db: &Connection,
    event: &mut Value,
    bytes: usize,
) -> Result<usize, String> {
    Frame::read(event, bytes)?.budget(Source::existing(db), &mut BTreeMap::new())
}
pub(super) fn inflate(db: &Connection, event: &mut Value, bytes: usize) -> Result<(), String> {
    Frame::read(event, bytes)?.budget(Source::existing(db), &mut BTreeMap::new())?;
    fields(event, |value, key| {
        *value = read_root(db, key)?;
        Ok(())
    })
}
#[derive(Default)]
pub(super) struct Install {
    needs_table: bool,
    frames: Vec<Frame>,
    pub(super) claims: Vec<(String, Vec<String>, String, String)>,
}
impl Install {
    pub(super) fn inspect(&mut self, row: &RowChange) -> Result<(), String> {
        // 本机分片只能在捕获窗口外生成，不接纳规划端对原件的修改。
        if row.table() == "replica_payload_chunks" {
            return Err(INVALID.into());
        }
        if row.table() == "replica_field_objects" {
            let bytes = row.new_blob(2).ok_or(INVALID)?;
            if row.operation() != "insert"
                || !matches!(row.text_key(0), Some("roots" | "pages" | "chunks"))
                || bytes.is_empty()
                || bytes.len() > CHUNK
                || row.new_blob(1) != Some(Sha256::digest(bytes).as_slice())
            {
                return Err(INVALID.into());
            }
            self.needs_table = true;
        }
        if row.table() == "replica_events" && row.operation() == "insert" {
            let bytes = row.new_blob(4).ok_or(INVALID)?;
            let mut event: Value = serde_json::from_slice(bytes).map_err(|_| INVALID)?;
            let frame = Frame::read(&mut event, bytes.len())?;
            if !frame.occurrences.is_empty() {
                if replica_json::canonical_hash(&event)? != hash(bytes) {
                    return Err(INVALID.into());
                }
                let id = row
                    .text_key(0)
                    .filter(|id| event["id"] == *id)
                    .ok_or(INVALID)?;
                for mutation in event["mutations"].as_array().into_iter().flatten() {
                    for (field, value) in mutation["fields"].as_object().into_iter().flatten() {
                        if let Some(key) = value.get("$tauField") {
                            let row = ["table", "key", "birth"]
                                .map(|k| {
                                    mutation["row"][k]
                                        .as_str()
                                        .map(str::to_owned)
                                        .ok_or(INVALID)
                                })
                                .into_iter()
                                .collect::<Result<Vec<_>, _>>()?;
                            self.claims.push((
                                id.to_owned(),
                                row,
                                field.clone(),
                                digest(key)?.to_string(),
                            ));
                        }
                    }
                }
                self.frames.push(frame);
            }
        }
        Ok(())
    }
    pub(super) fn prepare(
        &self,
        db: &Connection,
        scope: &capture::CaptureConfiguration,
    ) -> Result<(), String> {
        if !self.needs_table
            || db
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='replica_field_objects')",
                    [],
                    |r| r.get::<_, bool>(0),
                )
                .map_err(|_| INVALID)?
        {
            return Ok(());
        }
        if db.is_autocommit() {
            return Err(INVALID.into());
        }
        capture::verify_configuration(db, scope)?;
        let canonical = Connection::open_in_memory().map_err(|_| INVALID)?;
        canonical
            .execute_batch(include_str!(
                "../../../../../packages/db-schema/schema/main/54_replication.sql"
            ))
            .map_err(|_| INVALID)?;
        let sql: String = canonical
            .query_row(
                "SELECT sql FROM sqlite_schema WHERE name='replica_field_objects'",
                [],
                |r| r.get(0),
            )
            .map_err(|_| INVALID)?;
        db.execute_batch(&sql).map_err(|_| INVALID)?;
        db.execute("UPDATE replica_capture_state SET schema_cookie=(SELECT schema_version FROM pragma_schema_version) WHERE id='main'",[]).map_err(|_|INVALID)?;
        Ok(())
    }
    // 同一变化集可同时带来标记和新分片。只在存在标记时为新旧对象组成临时读取视图。
    pub(super) fn preflight(
        &self,
        db: &Connection,
        changes: &mut super::replica_commit::PreparedChanges<'_, '_>,
    ) -> Result<FieldProof, String> {
        if self.frames.is_empty() {
            return Ok(FieldProof(None));
        }
        let view = Connection::open("").map_err(|_| INVALID)?;
        view.execute_batch("PRAGMA journal_mode=OFF;PRAGMA synchronous=OFF;PRAGMA cache_size=-4096;
            CREATE TABLE objects(kind TEXT,hash TEXT,PRIMARY KEY(kind,hash)) WITHOUT ROWID;
            CREATE TABLE replica_field_objects(kind TEXT,hash BLOB,bytes BLOB,PRIMARY KEY(kind,hash)) WITHOUT ROWID;
            BEGIN").map_err(|_| INVALID)?;
        if self.needs_table {
            let mut insert = view
                .prepare("INSERT INTO replica_field_objects VALUES(?1,?2,?3)")
                .map_err(|_| INVALID)?;
            changes.visit(|row| {
                if row.table() == "replica_field_objects" {
                    insert
                        .execute(params![
                            row.text_key(0).ok_or(INVALID)?,
                            row.new_blob(1).ok_or(INVALID)?,
                            row.new_blob(2).ok_or(INVALID)?
                        ])
                        .map_err(|_| INVALID)?;
                }
                Ok(())
            })?;
        }
        let source = Source {
            saved: db,
            staged: self.needs_table.then_some(&view),
        };
        let include = |kind: &str, key: &str| -> Result<(), String> {
            view.prepare_cached("INSERT OR IGNORE INTO objects VALUES(?1,?2)")
                .map_err(|_| INVALID)?
                .execute(params![kind, key])
                .map_err(|_| INVALID)?;
            Ok(())
        };
        let mut sizes = BTreeMap::new();
        for frame in &self.frames {
            frame.budget(source, &mut sizes)?;
        }
        for key in sizes.keys() {
            read_root_with(source, key, false, include)?;
        }
        Ok(FieldProof(Some(view)))
    }
}

// 原事务独立核对每一个已验对象的内容地址，不再次组装整份逻辑字段。
pub(super) struct FieldProof(Option<Connection>);
impl FieldProof {
    pub(super) fn verify(&self, db: &Connection) -> Result<(), String> {
        let Some(view) = &self.0 else {
            return Ok(());
        };
        if db.is_autocommit() {
            return Err(INVALID.into());
        }
        let mut objects = view
            .prepare("SELECT kind,hash FROM objects")
            .map_err(|_| INVALID)?;
        let mut rows = objects.query([]).map_err(|_| INVALID)?;
        let mut read = db
            .prepare("SELECT bytes FROM replica_field_objects WHERE kind=?1 AND hash=unhex(?2)")
            .map_err(|_| INVALID)?;
        while let Some(row) = rows.next().map_err(|_| INVALID)? {
            let kind: String = row.get(0).map_err(|_| INVALID)?;
            let key: String = row.get(1).map_err(|_| INVALID)?;
            let relevant = read
                .query_row(params![kind, key], |record| {
                    let bytes = record.get_ref(0)?.as_blob()?;
                    Ok(!bytes.is_empty() && bytes.len() <= CHUNK && hash(bytes) == key)
                })
                .map_err(|_| INVALID)?;
            if !relevant {
                return Err(INVALID.into());
            }
        }
        Ok(())
    }
}

pub(super) fn verify_rollup(
    db: &Connection,
    epoch: u64,
    roots: Option<&Value>,
) -> Result<(), String> {
    let exists: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='replica_field_objects')",
            [],
            |r| r.get(0),
        )
        .map_err(|_| INVALID)?;
    let count: usize = if exists {
        db.query_row("SELECT COUNT(*) FROM replica_field_objects", [], |r| {
            r.get(0)
        })
        .map_err(|_| INVALID)?
    } else {
        0
    };
    let Some(roots) = roots else {
        return if count == 0 {
            Ok(())
        } else {
            Err(INVALID.into())
        };
    };
    if epoch < 1 {
        return Err(INVALID.into());
    }
    let roots = roots.as_array().filter(|a| !a.is_empty()).ok_or(INVALID)?;
    verify_root_inventory(
        db,
        count,
        roots.iter().map(|root| digest(root).map(str::to_owned)),
    )
}

pub(super) fn verify_archive(db: &Connection, declared: u64) -> Result<(), String> {
    let count: usize = db
        .query_row("SELECT count(*) FROM replica_field_objects", [], |row| {
            row.get(0)
        })
        .map_err(|_| INVALID)?;
    if (count == 0) != (declared == 0) {
        return Err(INVALID.into());
    }
    if count == 0 {
        return Ok(());
    }
    let mut query = db
        .prepare(
            "SELECT lower(hex(hash)) FROM replica_field_objects WHERE kind='roots' ORDER BY hash",
        )
        .map_err(|_| INVALID)?;
    let keys = query
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|_| INVALID)?;
    let mut seen = 0;
    verify_root_inventory(
        db,
        count,
        keys.map(|key| {
            seen += 1;
            key.map_err(|_| INVALID.to_string())
        }),
    )?;
    if seen > declared {
        return Err(INVALID.into());
    }
    Ok(())
}

fn verify_root_inventory(
    db: &Connection,
    count: usize,
    roots: impl Iterator<Item = Result<String, String>>,
) -> Result<(), String> {
    let inventory = Connection::open("").map_err(|_| INVALID)?;
    inventory.execute_batch("PRAGMA journal_mode=OFF;CREATE TABLE objects(kind TEXT,hash TEXT,PRIMARY KEY(kind,hash)) WITHOUT ROWID;BEGIN").map_err(|_|INVALID)?;
    let mut insert = inventory
        .prepare("INSERT OR IGNORE INTO objects VALUES(?1,?2)")
        .map_err(|_| INVALID)?;
    let mut previous = String::new();
    for root in roots {
        let key = root?;
        if key <= previous {
            return Err(INVALID.into());
        }
        read_root_with(Source::existing(db), &key, false, |kind, hash| {
            insert
                .execute(params![kind, hash])
                .map(|_| ())
                .map_err(|_| INVALID.to_owned())
        })?;
        previous = key;
    }
    let reachable: usize = inventory
        .query_row("SELECT COUNT(*) FROM objects", [], |r| r.get(0))
        .map_err(|_| INVALID)?;
    if reachable != count {
        return Err(INVALID.into());
    }
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn put(db: &Connection, kind: &str, bytes: &[u8]) -> String {
        let key = hash(bytes);
        db.execute(
            "INSERT OR IGNORE INTO replica_field_objects VALUES(?1,unhex(?2),?3)",
            params![kind, key, bytes],
        )
        .unwrap();
        key
    }
    fn table() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(include_str!(
            "../../../../../packages/db-schema/schema/main/54_replication.sql"
        ))
        .unwrap();
        db
    }
    #[test]
    fn independent_epoch_three_vector_matches_all_published_digests() {
        let db = table();
        let mut raw = br#"{"kind":"values","values":[{"kind":"text","value":""#.to_vec();
        raw.extend(std::iter::repeat_n(b'x', 16_777_217));
        raw.extend_from_slice(br#""}]}"#);
        assert_eq!(raw.len(), 16_777_272);
        assert_eq!(
            hash(&raw),
            "546c5888acce7821951d8308dc12902fe33a985037c95b009bf0cd534bb0b5cf"
        );
        let parts: Vec<Value> = raw
            .chunks(CHUNK)
            .map(|bytes| json!([bytes.len().to_string(), put(&db, "chunks", bytes)]))
            .collect();
        let page = put(
            &db,
            "pages",
            &serde_json::to_vec(&json!(["tau.field-parts@1", parts])).unwrap(),
        );
        assert_eq!(
            page,
            "d7b53895b6f5a054b44b5daba2fccec88c02ee0830d5ce15d789741b0062056d"
        );
        let root = put(
            &db,
            "roots",
            &serde_json::to_vec(&json!([
                "tau.field@1",
                "canonical-field-json@1",
                raw.len().to_string(),
                hash(&raw),
                [[parts.len().to_string(), page]]
            ]))
            .unwrap(),
        );
        assert_eq!(
            root,
            "aa6b069e6803f525f441099ea9c27a6eb7c119941eb20f2bf37c3c03c641473c"
        );
        let field = read_root(&db, &root).unwrap();
        assert_eq!(
            field["values"][0]["value"].as_str().unwrap().as_bytes(),
            vec![b'x'; 16_777_217]
        );
    }

    #[test]
    fn duplicate_markers_pay_full_frame_size_before_opening_any_page() {
        let db = table();
        let root = put(
            &db,
            "roots",
            &replica_json::canonical_bytes(&json!([
                "tau.field@1",
                "canonical-field-json@1",
                (128 * CHUNK).to_string(),
                "0".repeat(64),
                [["128", "1".repeat(64)]]
            ]))
            .unwrap(),
        );
        let marker = json!({"$tauField":root});
        let mut event = json!({"mutations":[{"fields":{"a":marker,"b":marker,"c":marker}}]});
        let raw = replica_json::canonical_bytes(&event).unwrap();
        assert_eq!(
            inflate(&db, &mut event, raw.len()).unwrap_err(),
            "REPLICA_FIELD_CAPACITY"
        );
    }
    #[test]
    fn authenticated_chunks_must_restore_a_canonical_typed_field() {
        for (value, valid) in [
            (
                json!({"kind":"values","values":[{"kind":"text","value":"a".repeat(CHUNK)}]}),
                true,
            ),
            (
                json!({"kind":"values","values":[{"kind":"blob","value":"af".repeat(CHUNK/2)}]}),
                true,
            ),
            (
                json!({"kind":"values","values":[{"kind":"text","value":format!("{}\n尾行","a".repeat(CHUNK))}]}),
                true,
            ),
            (
                json!({"kind":"values","values":[{"kind":"blob","value":format!("{}ff0G","af".repeat(CHUNK/2))}]}),
                false,
            ),
            (json!({"kind":"other","data":"a".repeat(CHUNK)}), false),
        ] {
            let db = table();
            let raw = replica_json::canonical_bytes(&value).unwrap();
            let parts = raw
                .chunks(CHUNK)
                .map(|b| json!([b.len().to_string(), put(&db, "chunks", b)]))
                .collect::<Vec<_>>();
            let page = put(
                &db,
                "pages",
                &replica_json::canonical_bytes(&json!(["tau.field-parts@1", parts])).unwrap(),
            );
            let root = put(
                &db,
                "roots",
                &replica_json::canonical_bytes(&json!([
                    "tau.field@1",
                    "canonical-field-json@1",
                    raw.len().to_string(),
                    hash(&raw),
                    [[parts.len().to_string(), page]]
                ]))
                .unwrap(),
            );
            if valid {
                assert_eq!(read_root(&db, &root).unwrap(), value);
                // 预检同时读取旧页和本次新增的末片，安装时不能放过已换字节的旧对象。
                let last = &raw[CHUNK..];
                let remove = || {
                    db.execute(
                        "DELETE FROM replica_field_objects WHERE kind='chunks' AND hash=unhex(?1)",
                        [hash(last)],
                    )
                    .unwrap()
                };
                remove();
                let mut session = rusqlite::session::Session::new(&db).unwrap();
                session.attach(Some("replica_field_objects")).unwrap();
                put(&db, "chunks", last);
                let mut delta = Vec::new();
                session.changeset_strm(&mut delta).unwrap();
                drop(session);
                remove();
                let mut event = json!({"mutations":[{"fields":{"body":{"$tauField":root}}}]});
                let mut fields = Install::default();
                let bytes = replica_json::canonical_bytes(&event).unwrap().len();
                fields.frames.push(Frame::read(&mut event, bytes).unwrap());
                let mut changes = super::super::replica_commit::Changes::Flat(&delta)
                    .prepare(|row| fields.inspect(row))
                    .unwrap();
                let proof = fields.preflight(&db, &mut changes).unwrap();
                let tx = db.unchecked_transaction().unwrap();
                changes
                    .apply_in_transaction(&tx, &BTreeMap::new(), &[])
                    .unwrap();
                proof.verify(&tx).unwrap();
                tx.execute(
                    "UPDATE replica_field_objects SET bytes=x'01' WHERE kind='pages'",
                    [],
                )
                .unwrap();
                assert!(proof.verify(&tx).is_err());
                tx.rollback().unwrap();
                put(&db, "chunks", last);
                assert_eq!(read_root(&db, &root).unwrap(), value);
                let roots = json!([root]);
                verify_rollup(&db, 3, Some(&roots)).unwrap();
                assert!(verify_rollup(&db, 2, None).is_err());
                let unused = put(&db, "chunks", b"not-in-rollup");
                assert!(verify_rollup(&db, 3, Some(&roots)).is_err());
                db.execute(
                    "DELETE FROM replica_field_objects WHERE hash=unhex(?1)",
                    [unused],
                )
                .unwrap();
                db.execute("DELETE FROM replica_field_objects WHERE kind='pages'", [])
                    .unwrap();
                assert!(verify_rollup(&db, 3, Some(&roots)).is_err());
            } else {
                assert!(read_root(&db, &root).is_err());
                assert!(
                    read_root_with(Source::existing(&db), &root, false, |_, _| Ok(())).is_err()
                );
            }
        }
    }
}
