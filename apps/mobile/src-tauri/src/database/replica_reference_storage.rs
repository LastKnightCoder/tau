use super::{replica_json, replica_reference::Basis};
use rusqlite::{Connection, Statement};

const DAMAGED: &str = "REPLICA_STORAGE_DAMAGED: 复制身份布局不能无损转换，原材料保留";
pub(super) fn integer(db: &Connection) -> Result<bool, String> {
    db.query_row("SELECT EXISTS(SELECT 1 FROM pragma_table_info('replica_rows')WHERE name='id') AND EXISTS(SELECT 1 FROM pragma_table_info('replica_identity')WHERE name='row_key')",[],|row|row.get(0)).map_err(|e|e.to_string())
}
pub(super) fn basis(db: &Connection) -> Result<Basis, String> {
    let bytes: Vec<u8> = db
        .query_row(
            "SELECT material FROM replica_reference_basis WHERE id='main'",
            [],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    Basis::read(&bytes)
}
pub(super) fn validate_completion(old: &[u8], new: &[u8]) -> Result<(), String> {
    Basis::read(old)?;
    Basis::read(new)?;
    let mut old: serde_json::Value = serde_json::from_slice(old).map_err(|_| DAMAGED)?;
    let mut new: serde_json::Value = serde_json::from_slice(new).map_err(|_| DAMAGED)?;
    let previous = old.as_object_mut().ok_or(DAMAGED)?.remove("completed");
    if previous.is_some_and(|value| value != 2)
        || new.as_object_mut().ok_or(DAMAGED)?.remove("completed") != Some(serde_json::json!(2))
        || old != new
    {
        return Err(DAMAGED.into());
    }
    Ok(())
}
pub(super) fn finalize_baseline(db: &Connection) -> Result<(), String> {
    if db.is_autocommit() {
        return Err("复制首次存储接纳需要外层事务".into());
    }
    let ready: bool = db
        .query_row(
            "SELECT materialized IN (CAST('replica-rows-v3' AS BLOB), CAST('replica-rows-v3-archive-v1' AS BLOB))FROM replica_state WHERE id='main'",
            [],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    if !ready {
        return Err(DAMAGED.into());
    }
    if !integer(db)? {
        return Err(DAMAGED.into());
    }
    let old: Vec<u8> = db
        .query_row(
            "SELECT material FROM replica_reference_basis WHERE id='main'",
            [],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    let mut value: serde_json::Value = serde_json::from_slice(&old).map_err(|_| DAMAGED)?;
    value["completed"] = serde_json::json!(2);
    let new = replica_json::canonical_bytes(&value)?;
    validate_completion(&old, &new)?;
    db.execute(
        "UPDATE replica_reference_basis SET material=?1 WHERE id='main'",
        [new],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}
pub(super) fn completed(db: &Connection) -> Result<bool, String> {
    if !integer(db)? {
        return Ok(false);
    }
    basis(db)?;
    let bytes: Vec<u8> = db
        .query_row(
            "SELECT material FROM replica_reference_basis WHERE id='main'",
            [],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    let value: serde_json::Value = serde_json::from_slice(&bytes).map_err(|_| DAMAGED)?;
    match value.get("completed") {
        None => Ok(false),
        Some(value) if *value == 2 => Ok(true),
        _ => Err(DAMAGED.into()),
    }
}
pub(super) struct ReferenceLookup<'a> {
    basis: Basis,
    row: Statement<'a>,
}
impl<'a> ReferenceLookup<'a> {
    pub(super) fn new(db: &'a Connection) -> Result<Self, String> {
        Ok(Self {
            basis: basis(db)?,
            row: db
                .prepare("SELECT row_key,table_name FROM replica_identity WHERE id=?1")
                .map_err(|e| e.to_string())?,
        })
    }
    pub(super) fn reference(&mut self, id: i64) -> Result<[String; 3], String> {
        let (bytes, table): (Vec<u8>, String) = self
            .row
            .query_row([id], |row| Ok((row.get(0)?, row.get(1)?)))
            .map_err(|e| e.to_string())?;
        let reference = self.basis.decode(&bytes)?;
        if reference[0] != table {
            return Err(DAMAGED.into());
        }
        Ok(reference)
    }
}

#[cfg(test)]
pub(super) fn fixture_basis(db: &Connection) -> Basis {
    let value = serde_json::json!({"sharedBirth":"baseline","tables":[]});
    let material = serde_json::json!({"version":2,"basis":value,"sha256":replica_json::canonical_hash(&value).unwrap(),"completed":2});
    let bytes = replica_json::canonical_bytes(&material).unwrap();
    db.execute(
        "INSERT OR IGNORE INTO replica_reference_basis VALUES('main',?1)",
        [&bytes],
    )
    .unwrap();
    basis(db).unwrap()
}

#[cfg(test)]
pub(super) fn fixture_identity(
    db: &Connection,
    reference: [&str; 3],
    local: &[u8],
    baseline: &[u8],
    current: &[u8],
) {
    let basis = fixture_basis(db);
    let key = basis.encode(reference).unwrap();
    let local =
        super::replica_row_reencoding::encode_sql_key(&serde_json::from_slice(local).unwrap())
            .unwrap();
    db.execute(
        "INSERT INTO replica_rows(baseline,materialized,baseline_order) VALUES(?1,?2,0)",
        rusqlite::params![baseline, current],
    )
    .unwrap();
    db.execute(
        "INSERT INTO replica_identity VALUES(?1,?2,?3,?4)",
        rusqlite::params![key, db.last_insert_rowid(), reference[0], local],
    )
    .unwrap();
}

pub(super) fn archived(db: &rusqlite::Connection) -> Result<bool, String> {
    db.query_row("SELECT materialized=CAST('replica-rows-v3-archive-v1' AS BLOB) FROM replica_state WHERE id='main'", [], |row|row.get(0)).map_err(|e| e.to_string())
}
