use super::*;
use replica_native::ChangesetSource;
use std::io::{Read, Write};

pub(crate) struct PreparedStream<'a, 'input> {
    pub(super) changes: &'a mut ChangesetSource<'input>,
    proof: Connection,
    expected: u64,
    keys: BTreeMap<String, Vec<bool>>,
}

impl<'a, 'input> PreparedStream<'a, 'input> {
    pub(crate) fn prepare(
        changes: &'a mut ChangesetSource<'input>,
        mut validate: impl FnMut(&replica_native::RowChange) -> Result<(), String>,
    ) -> Result<Self, String> {
        // 主库写事务前随准入生成预期效果，SQLite 持有的临时盘库在关闭时自动删除。
        let proof = Connection::open("").map_err(|e| e.to_string())?;
        proof.execute_batch("PRAGMA journal_mode=OFF;PRAGMA synchronous=OFF;PRAGMA cache_size=-8192;CREATE TABLE expected(digest BLOB PRIMARY KEY,count INTEGER NOT NULL) WITHOUT ROWID;CREATE TABLE actual_parts(id INTEGER PRIMARY KEY,bytes BLOB NOT NULL);BEGIN").map_err(|e|e.to_string())?;
        let mut keys = BTreeMap::new();
        let mut expected = 0;
        let mut insert = proof
            .prepare(
                "INSERT INTO expected VALUES(?1,1) ON CONFLICT(digest) DO UPDATE SET count=count+1",
            )
            .map_err(|e| e.to_string())?;
        changes.visit(|row| {
            validate(&row)?;
            remember_key(&mut keys, &row)?;
            expected += 1;
            insert.execute([row.digest()]).map_err(|e| e.to_string())?;
            Ok(())
        })?;
        drop(insert);
        if keys.is_empty() {
            return Err("REPLICA_CHANGESET_INVALID: 变化流没有事实".into());
        }
        Ok(Self {
            changes,
            proof,
            expected,
            keys,
        })
    }

    pub(crate) fn apply_in_transaction(
        &mut self,
        connection: &Connection,
        sequences: &BTreeMap<String, i64>,
        observed_tables: &[String],
    ) -> Result<(Duration, Duration), String> {
        let tables = verify_keys(connection, observed_tables, &self.keys)?;
        let proof = &self.proof;
        let mut session = Session::new(connection).map_err(|e| e.to_string())?;
        for table in &tables {
            session
                .attach(Some(table.as_str()))
                .map_err(|e| e.to_string())?;
        }
        let started = Instant::now();
        let applied = self
            .changes
            .read(|input| replica_native::apply_stream(connection, input))?;
        let applied_at = Instant::now();
        if applied.status != ffi::SQLITE_OK {
            return Err(format!("Native apply refused: {}", applied.status));
        }
        let mut matched = 0u64;
        let mut consume = proof
            .prepare("UPDATE expected SET count=count-1 WHERE digest=?1 AND count>0")
            .map_err(|e| e.to_string())?;
        visit_session(proof, &mut session, |row| {
            if consume.execute([row.digest()]).map_err(|e| e.to_string())? != 1 {
                return Err("Unexpected native side effects; transaction rolled back".into());
            }
            matched += 1;
            Ok(())
        })?;
        drop(session);
        if matched != self.expected {
            return Err("Unexpected native side effects; transaction rolled back".into());
        }
        let verified = applied_at.elapsed();
        apply_sequences(connection, sequences)?;
        Ok((applied_at.duration_since(started), verified))
    }
}
pub(crate) fn visit_migration(
    session: &mut rusqlite::session::Session<'_>,
    visit: impl FnMut(replica_native::RowChange) -> Result<(), String>,
) -> Result<(), String> {
    if session.is_empty() {
        return Ok(());
    }
    let proof = Connection::open("").map_err(|e| e.to_string())?;
    proof.execute_batch("PRAGMA journal_mode=OFF;PRAGMA cache_size=-1024;CREATE TABLE actual_parts(id INTEGER PRIMARY KEY,bytes BLOB NOT NULL);BEGIN").map_err(|e| e.to_string())?;
    visit_session(&proof, session, visit)
}

fn visit_session(
    proof: &Connection,
    session: &mut rusqlite::session::Session<'_>,
    visit: impl FnMut(replica_native::RowChange) -> Result<(), String>,
) -> Result<(), String> {
    let mut output = PartsWriter {
        db: proof,
        sequence: 0,
    };
    session
        .changeset_strm(&mut output)
        .map_err(|e| e.to_string())?;

    let mut input = PartsReader {
        db: proof,
        sequence: 0,
        current: std::io::Cursor::new(Vec::new()),
    };
    if output.sequence > 0 {
        replica_native::visit_stream(&mut input, visit)?;
    }
    Ok(())
}

struct PartsWriter<'a> {
    db: &'a Connection,
    sequence: i64,
}
impl Write for PartsWriter<'_> {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.db
            .prepare_cached("INSERT INTO actual_parts VALUES(?1,?2)")
            .and_then(|mut statement| statement.execute(params![self.sequence, bytes]))
            .map_err(std::io::Error::other)?;
        self.sequence += 1;
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}
struct PartsReader<'a> {
    db: &'a Connection,
    sequence: i64,
    current: std::io::Cursor<Vec<u8>>,
}
impl Read for PartsReader<'_> {
    fn read(&mut self, bytes: &mut [u8]) -> std::io::Result<usize> {
        if bytes.is_empty() {
            return Ok(0);
        }
        loop {
            let count = self.current.read(bytes)?;
            if count > 0 {
                return Ok(count);
            }
            use rusqlite::OptionalExtension;
            let next = self
                .db
                .prepare_cached("SELECT bytes FROM actual_parts WHERE id=?1")
                .and_then(|mut statement| {
                    statement
                        .query_row([self.sequence], |row| row.get::<_, Vec<u8>>(0))
                        .optional()
                })
                .map_err(std::io::Error::other)?;
            let Some(next) = next else {
                return Ok(0);
            };
            self.sequence += 1;
            self.current = std::io::Cursor::new(next);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};

    #[test]
    fn streamed_installation_preserves_raw_types_and_rolls_back_corruption_side_effects_and_commit_failure(
    ) {
        let schema = "PRAGMA foreign_keys=ON;CREATE TABLE facts(id INTEGER PRIMARY KEY,value TEXT,wide INTEGER,payload BLOB,number REAL);INSERT INTO facts VALUES(1,CAST(x'61FF0062' AS TEXT),1,x'01',1.5);CREATE TABLE commit_guard(id INTEGER REFERENCES facts(id) DEFERRABLE INITIALLY DEFERRED)";
        let mut source = Connection::open_in_memory().unwrap();
        source.execute_batch(schema).unwrap();
        let (_, bytes) = replica_native::capture_transaction(&mut source, &["facts"], |tx| tx.execute("UPDATE facts SET value=CAST(x'62FE0063' AS TEXT),wide=9007199254740993,payload=x'00FF80',number=-2.5", []), |_,_| Ok(())).unwrap();
        let sha = format!("{:x}", Sha256::digest(&bytes));
        let target = Connection::open_in_memory().unwrap();
        target.execute_batch(schema).unwrap();
        let original = || {
            target
                .query_row(
                    "SELECT hex(CAST(value AS BLOB)),wide,hex(payload),number FROM facts",
                    [],
                    |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, i64>(1)?,
                            row.get::<_, String>(2)?,
                            row.get::<_, f64>(3)?,
                        ))
                    },
                )
                .unwrap()
        };
        let before = original();
        let mut input = std::io::Cursor::new(bytes.clone());
        let mut changes = ChangesetSource::new(&mut input, bytes.len() as u64, &sha).unwrap();
        target.execute_batch("CREATE TEMP TRIGGER rewrite AFTER UPDATE ON main.facts BEGIN UPDATE facts SET payload=x'00FF81' WHERE id=NEW.id;END").unwrap();
        assert!(Changes::Stream(&mut changes)
            .prepare(|_| Ok(()))
            .unwrap()
            .commit(
                &target,
                &token(&target).unwrap(),
                &BTreeMap::new(),
                &[],
                || Ok(()),
                || Ok(())
            )
            .unwrap_err()
            .contains("Unexpected native side effects"));
        assert_eq!(original(), before);
        target.execute_batch("DROP TRIGGER rewrite").unwrap();
        assert!(Changes::Stream(&mut changes)
            .prepare(|_| Ok(()))
            .unwrap()
            .commit(
                &target,
                &token(&target).unwrap(),
                &BTreeMap::new(),
                &[],
                || Ok(()),
                || {
                    target
                        .execute("INSERT INTO commit_guard VALUES(999)", [])
                        .map_err(|e| e.to_string())?;
                    Ok(())
                }
            )
            .unwrap_err()
            .contains("FOREIGN KEY constraint failed"));
        assert_eq!(original(), before);
        assert!(Changes::Stream(&mut changes)
            .prepare(|_| Ok(()))
            .unwrap()
            .commit(
                &target,
                "stale",
                &BTreeMap::new(),
                &[],
                || Ok(()),
                || Ok(())
            )
            .unwrap()
            .is_none());
        assert!(Changes::Stream(&mut changes)
            .prepare(|_| Ok(()))
            .unwrap()
            .commit(
                &target,
                &token(&target).unwrap(),
                &BTreeMap::new(),
                &[],
                || Ok(()),
                || Ok(())
            )
            .unwrap()
            .is_some());
        assert_eq!(
            original(),
            ("62FE0063".into(), 9007199254740993, "00FF80".into(), -2.5)
        );
        assert_eq!(
            target
                .query_row("PRAGMA integrity_check", [], |row| row.get::<_, String>(0))
                .unwrap(),
            "ok"
        );
        assert!(!target
            .prepare("PRAGMA foreign_key_check")
            .unwrap()
            .exists([])
            .unwrap());
        let wrong = "0".repeat(64);
        let mut input = std::io::Cursor::new(bytes.clone());
        let mut damaged = ChangesetSource::new(&mut input, bytes.len() as u64, &wrong).unwrap();
        assert!(damaged
            .visit(|_| Ok(()))
            .unwrap_err()
            .contains("REPLICA_CHANGESET_DAMAGED"));
        let mut input = std::io::Cursor::new(bytes[..bytes.len() - 1].to_vec());
        let mut truncated = ChangesetSource::new(&mut input, bytes.len() as u64, &sha).unwrap();
        assert!(truncated
            .visit(|_| Ok(()))
            .unwrap_err()
            .contains("REPLICA_CHANGESET_DAMAGED"));
    }
}
