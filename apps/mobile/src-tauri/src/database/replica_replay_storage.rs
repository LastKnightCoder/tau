//! 进度与中间行同事务落盘。只复用相同逻辑输入，避免本机编辑改变页布局就丢失历史进度。
use super::{sql, CaptureScope, FALLBACK, INVALID};
use crate::database::{
    capture_exchange::{self, CaptureReceipt},
    replica_commit,
};
use ring::digest::{Context, SHA256};
use rusqlite::{params, types::ValueRef, Connection, OptionalExtension};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
};

pub(super) struct RewindFile(PathBuf);
impl Drop for RewindFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
        for extension in ["db-wal", "db-shm", "db-journal"] {
            let _ = fs::remove_file(self.0.with_extension(extension));
        }
    }
}

pub(super) fn original(
    reader: Connection,
    scope: &CaptureScope,
    frozen: &Path,
) -> Result<(Connection, Option<RewindFile>), String> {
    let total: i64 = reader
        .query_row("SELECT count(*) FROM replica_capture_batches", [], |r| {
            r.get(0)
        })
        .map_err(sql)?;
    if total == 0 {
        return Ok((reader, None));
    }
    let too_large:bool=reader.query_row("SELECT EXISTS(SELECT 1 FROM replica_capture_batches WHERE byte_length>4194304 OR byte_length<1)",[],|r|r.get(0)).map_err(sql)?;
    if too_large {
        return Err(FALLBACK.into());
    }
    // Android 的匿名 SQLite 库可能完全驻留内存。只从封存文件流式复制，沿用冻结目录的崩溃清理。
    let path = frozen
        .parent()
        .ok_or(INVALID)?
        .join(format!("frozen-{}.db", uuid::Uuid::new_v4()));
    let mut destination = fs::File::create_new(&path).map_err(|e| e.to_string())?;
    let copy = RewindFile(path);
    let mut source = fs::File::open(frozen).map_err(|e| e.to_string())?;
    let length = source.metadata().map_err(|e| e.to_string())?.len();
    if std::io::copy(&mut source, &mut destination).map_err(|e| e.to_string())? != length {
        return Err(INVALID.into());
    }
    drop(destination);
    let candidate =
        Connection::open_with_flags(&copy.0, rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE)
            .map_err(sql)?;
    candidate.execute_batch("PRAGMA cache_size=-2048;PRAGMA journal_mode=OFF;PRAGMA synchronous=OFF;PRAGMA foreign_keys=ON;PRAGMA temp_store=FILE").map_err(sql)?;
    // 只逆放私有副本；原批次和原生提交两端都要核验实际影响范围。
    let mut query=reader.prepare("SELECT CAST(id AS TEXT),transaction_id,payload_hash FROM replica_capture_batches ORDER BY id DESC").map_err(sql)?;
    let items = query
        .query_map([], |r| {
            Ok(CaptureReceipt {
                id: r.get(0)?,
                transaction_id: r.get(1)?,
                payload_hash: r.get(2)?,
            })
        })
        .map_err(sql)?;
    for input in items {
        let raw = capture_exchange::inverse(&reader, &input.map_err(sql)?, scope)?;
        let prepared = replica_commit::PreparedFlat::prepare(&raw, |row| {
            if !scope.configuration.tables.iter().any(|t| t == row.table()) {
                return Err(INVALID.into());
            }
            Ok(())
        })?;
        let tx = candidate.unchecked_transaction().map_err(sql)?;
        tx.execute_batch("PRAGMA defer_foreign_keys=ON")
            .map_err(sql)?;
        prepared.apply_in_transaction(&tx, &BTreeMap::new(), &scope.configuration.tables)?;
        tx.commit().map_err(sql)?;
    }
    candidate
        .execute_batch("DELETE FROM replica_capture_batches;PRAGMA query_only=ON")
        .map_err(sql)?;
    Ok((candidate, Some(copy)))
}

fn part(hash: &mut Context, bytes: &[u8]) {
    hash.update(&(bytes.len() as u64).to_le_bytes());
    hash.update(bytes);
}
fn digest_rows(db: &Connection, hash: &mut Context, query: &str) -> Result<(), String> {
    part(hash, query.as_bytes());
    let mut stmt = db.prepare(query).map_err(sql)?;
    let width = stmt.column_count();
    let mut cursor = stmt.query([]).map_err(sql)?;
    while let Some(row) = cursor.next().map_err(sql)? {
        hash.update(b"[");
        for i in 0..width {
            match row.get_ref(i).map_err(sql)? {
                ValueRef::Null => hash.update(b"N"),
                ValueRef::Integer(n) => {
                    hash.update(b"I");
                    hash.update(&n.to_le_bytes())
                }
                ValueRef::Real(n) => {
                    hash.update(b"R");
                    hash.update(&n.to_bits().to_le_bytes())
                }
                ValueRef::Text(bytes) => {
                    hash.update(b"T");
                    part(hash, bytes)
                }
                ValueRef::Blob(bytes) => {
                    hash.update(b"B");
                    part(hash, bytes)
                }
            }
        }
    }
    hash.update(b"]");
    Ok(())
}

pub(super) fn inputs(
    db: &Connection,
    profile: &serde_json::Value,
    context: &str,
) -> Result<Vec<u8>, String> {
    let mut hash = Context::new(&SHA256);
    part(&mut hash, context.as_bytes());
    digest_rows(
        db,
        &mut hash,
        "SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name",
    )?;
    digest_rows(db,&mut hash,"SELECT key,value FROM schema_meta WHERE key LIKE 'replica:%' AND key<>'replica:commit-pages' ORDER BY key")?;
    let names=db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name GLOB 'replica_*' AND name NOT GLOB 'replica_capture_*' ORDER BY name").map_err(sql)?.query_map([],|r|r.get::<_,String>(0)).map_err(sql)?.collect::<Result<Vec<_>,_>>().map_err(sql)?;
    for name in names {
        digest_rows(
            db,
            &mut hash,
            &format!("SELECT * FROM \"{}\"", name.replace('"', "\"\"")),
        )?;
    }
    for table in profile["tables"].as_array().ok_or(INVALID)? {
        let columns = table["columns"]
            .as_array()
            .ok_or(INVALID)?
            .iter()
            .filter(|c| {
                table["columnScopes"]
                    .get(c["name"].as_str().unwrap_or(""))
                    .is_none()
            })
            .map(|v| super::rows::quoted(&v["name"]))
            .collect::<Result<Vec<_>, _>>()?
            .join(",");
        let keys = table["primaryKey"]
            .as_array()
            .ok_or(INVALID)?
            .iter()
            .map(super::rows::quoted)
            .collect::<Result<Vec<_>, _>>()?
            .join(",");
        digest_rows(
            db,
            &mut hash,
            &format!(
                "SELECT {columns} FROM {} ORDER BY {keys}",
                super::rows::quoted(&table["name"])?
            ),
        )?;
    }
    Ok(hash.finish().as_ref().to_vec())
}

fn seal(db: &Connection, key: &[u8], through: i64) -> Result<Vec<u8>, String> {
    let mut hash = Context::new(&SHA256);
    part(&mut hash, key);
    hash.update(&through.to_le_bytes());
    digest_rows(
        db,
        &mut hash,
        "SELECT id,pending,final_at FROM live ORDER BY id",
    )?;
    Ok(hash.finish().as_ref().to_vec())
}

pub(super) fn checkpoint(db: &Connection, key: &[u8], through: i64) -> Result<(), String> {
    let digest = seal(db, key, through)?;
    db.execute(
        "INSERT OR REPLACE INTO cursor VALUES(1,?,?)",
        params![through, digest],
    )
    .map_err(sql)?;
    db.execute_batch("COMMIT").map_err(sql)
}
fn configure(db: &Connection) -> Result<(), String> {
    db.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA cache_size=-1024; PRAGMA temp_store=FILE; PRAGMA mmap_size=0; PRAGMA synchronous=NORMAL; PRAGMA journal_mode=DELETE;").map_err(sql)
}
const LIVE: &str =
    "CREATE TABLE live(id INTEGER PRIMARY KEY,pending BLOB,final_at INTEGER NOT NULL DEFAULT 0)";
const CURSOR:&str="CREATE TABLE cursor(id INTEGER PRIMARY KEY CHECK(id=1),through INTEGER NOT NULL,digest BLOB NOT NULL)";

fn restore(db: &Connection, key: &[u8], total: i64) -> Result<Option<i64>, String> {
    configure(db)?;
    let schema:bool=db.query_row(
        "SELECT count(*)=2 AND count(*) FILTER(WHERE type='table' AND sql IN (?1,?2))=2 FROM sqlite_schema",
        [LIVE,CURSOR], |r|r.get(0)
    ).map_err(sql)?;
    if !schema
        || db
            .query_row("PRAGMA quick_check(1)", [], |r| r.get::<_, String>(0))
            .map_err(sql)?
            != "ok"
    {
        return Ok(None);
    }
    let saved: Option<(i64, Vec<u8>)> = db
        .query_row("SELECT through,digest FROM cursor WHERE id=1", [], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .optional()
        .map_err(sql)?;
    if let Some((through, digest)) = saved {
        if (0..=total).contains(&through) && digest == seal(db, key, through)? {
            return Ok(Some(through));
        }
    }
    Ok(None)
}
pub(super) fn open(path: &Path, key: &[u8], total: i64) -> Result<(Connection, i64), String> {
    if path.exists() {
        if let Ok(db) = Connection::open(path) {
            if let Ok(Some(through)) = restore(&db, key, total) {
                return Ok((db, through));
            }
        }
        fs::remove_file(path).map_err(|e| e.to_string())?;
        let _ = fs::remove_file(path.with_extension("db-journal"));
    }
    let db = Connection::open(path).map_err(sql)?;
    configure(&db)?;
    db.execute_batch(&format!("{LIVE};{CURSOR}")).map_err(sql)?;
    Ok((db, -1))
}

// 仅在整个大库回放结束后提示系统分配器回收空闲页，不改全局分配策略。
pub(super) fn release_unused() {
    #[cfg(target_vendor = "apple")]
    unsafe {
        unsafe extern "C" {
            fn malloc_zone_pressure_relief(zone: *mut std::ffi::c_void, goal: usize) -> usize;
        }
        // libSystem 允许空 zone 和零目标量，表示检查所有 zone。
        malloc_zone_pressure_relief(std::ptr::null_mut(), 0);
    }
    #[cfg(target_os = "android")]
    unsafe {
        use std::ffi::{c_char, c_int, c_void};
        #[link(name = "dl")]
        unsafe extern "C" {
            fn dlsym(handle: *mut c_void, name: *const c_char) -> *mut c_void;
        }
        // Bionic 从 API 28 开始提供 M_PURGE。旧版系统不依赖此符号。
        const M_PURGE: c_int = -101;
        let symbol = dlsym(std::ptr::null_mut(), c"mallopt".as_ptr());
        if !symbol.is_null() {
            let mallopt = std::mem::transmute::<
                *mut c_void,
                unsafe extern "C" fn(c_int, c_int) -> c_int,
            >(symbol);
            mallopt(M_PURGE, 0);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interrupted_group_and_damaged_intermediate_rows_cannot_advance_replay() {
        let path = std::env::temp_dir().join(format!("tau-replay-{}.db", uuid::Uuid::new_v4()));
        let key = b"frozen-transaction-log";
        let (db, _) = open(&path, key, 4).unwrap();
        db.execute_batch("BEGIN;INSERT INTO live(id,pending) VALUES(1,x'01')")
            .unwrap();
        checkpoint(&db, key, 1).unwrap();
        db.execute_batch("BEGIN;UPDATE live SET pending=x'02'")
            .unwrap();
        drop(db);
        let (db, through) = open(&path, key, 4).unwrap();
        assert_eq!(through, 1);
        let bytes: Vec<u8> = db
            .query_row("SELECT pending FROM live WHERE id=1", [], |r| r.get(0))
            .unwrap();
        assert_eq!(bytes, vec![1]);
        assert!(restore(&db, b"different-generation", 4).unwrap().is_none());
        db.execute_batch("UPDATE live SET pending=x'03'").unwrap();
        drop(db);
        let (db, through) = open(&path, key, 4).unwrap();
        assert!(through < 0);
        assert!(!db
            .query_row("SELECT EXISTS(SELECT 1 FROM live)", [], |r| r
                .get::<_, bool>(0))
            .unwrap());
        drop(db);
        fs::remove_file(path).unwrap();
    }
}
