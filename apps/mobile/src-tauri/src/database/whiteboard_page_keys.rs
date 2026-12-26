use rusqlite::Connection;

pub(super) fn migrate(conn: &Connection) -> Result<(), String> {
    let columns = conn
        .prepare("PRAGMA table_info(white_board_contents)")
        .and_then(|mut statement| {
            statement
                .query_map([], |row| row.get::<_, String>(1))?
                .collect::<Result<Vec<_>, _>>()
        })
        .map_err(|e| e.to_string())?;
    if columns.is_empty() {
        return Ok(());
    }
    if conn.is_autocommit() {
        return Err("白板页身份升级必须在开库事务中执行".into());
    }
    let documents = conn
        .prepare("PRAGMA table_info(whiteboard_documents)")
        .and_then(|mut statement| {
            statement
                .query_map([], |row| row.get::<_, String>(1))?
                .collect::<Result<Vec<_>, _>>()
        })
        .map_err(|e| e.to_string())?;
    if !documents.is_empty() && !documents.iter().any(|name| name == "resources") {
        conn.execute_batch(include_str!(
            "../../../../../packages/db-schema/src/whiteboard-resources.sql"
        ))
        .map_err(|e| e.to_string())?;
    }
    let boards = conn
        .prepare("PRAGMA table_info(white_boards)")
        .and_then(|mut statement| {
            statement
                .query_map([], |row| row.get::<_, String>(1))?
                .collect::<Result<Vec<_>, _>>()
        })
        .map_err(|e| e.to_string())?;
    if !boards.is_empty() && !boards.iter().any(|name| name == "document_id") {
        conn.execute_batch(include_str!(
            "../../../../../packages/db-schema/src/whiteboard-directory.sql"
        ))
        .map_err(|e| e.to_string())?;
        if documents.iter().any(|name| name == "board_id") {
            conn.execute_batch(include_str!(
                "../../../../../packages/db-schema/src/whiteboard-directory-bindings.sql"
            ))
            .map_err(|e| e.to_string())?;
        }
    }
    for column in ["cover_ref", "imported_cover_ref"] {
        if !boards.is_empty() && !boards.iter().any(|name| name == column) {
            conn.execute_batch(&format!(
                "ALTER TABLE white_boards ADD COLUMN {column} TEXT"
            ))
            .map_err(|e| e.to_string())?;
        }
    }
    if !columns.iter().any(|name| name == "page_key") {
        conn.execute_batch("ALTER TABLE white_board_contents ADD COLUMN page_key TEXT")
            .map_err(|e| e.to_string())?;
    }
    let has_pages:bool=conn.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='whiteboard_document_pages' AND type='table')",[],|row|row.get(0)).map_err(|e|e.to_string())?;
    if !has_pages {
        conn.execute_batch("CREATE UNIQUE INDEX IF NOT EXISTS idx_whiteboard_page_key ON white_board_contents(page_key) WHERE page_key IS NOT NULL").map_err(|e|e.to_string())?;
        return Ok(());
    }
    let invalid:bool=conn.query_row("SELECT EXISTS(SELECT 1 FROM whiteboard_document_pages p LEFT JOIN white_board_contents c ON c.id=p.content_id WHERE c.id IS NULL OR p.content_created_at IS NOT c.create_time OR (c.page_key IS NOT NULL AND c.page_key<>json_array(p.document_id,p.page_id)))",[],|row|row.get(0)).map_err(|e|e.to_string())?;
    if invalid {
        return Err("白板页来源或稳定槽位不一致，原资料保留".into());
    }
    let pending:bool=conn.query_row("SELECT EXISTS(SELECT 1 FROM whiteboard_document_pages p JOIN white_board_contents c ON c.id=p.content_id WHERE c.page_key IS NULL)",[],|row|row.get(0)).map_err(|e|e.to_string())?;
    let has_replica:bool=conn.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='replica_state' AND type='table')",[],|row|row.get(0)).map_err(|e|e.to_string())?;
    if pending
        && has_replica
        && conn
            .query_row("SELECT EXISTS(SELECT 1 FROM replica_state)", [], |row| {
                row.get::<_, bool>(0)
            })
            .map_err(|e| e.to_string())?
    {
        return Err("旧复制日志需要显式白板页身份迁移，原队列保留".into());
    }
    conn.execute_batch(include_str!(
        "../../../../../packages/db-schema/src/whiteboard-page-keys.sql"
    ))
    .map_err(|e| e.to_string())?;
    conn.execute_batch("CREATE UNIQUE INDEX IF NOT EXISTS idx_whiteboard_page_key ON white_board_contents(page_key) WHERE page_key IS NOT NULL").map_err(|e|e.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn whiteboard_resource_upgrade_preserves_original_bytes_and_unacknowledged_queue() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE white_board_contents(id INTEGER PRIMARY KEY,create_time INTEGER,page_key TEXT);CREATE TABLE whiteboard_documents(document_id TEXT PRIMARY KEY,state BLOB,board_id INTEGER,board_created_at INTEGER);INSERT INTO whiteboard_documents VALUES('old',x'FF0080',7,11);CREATE TABLE white_boards(id INTEGER PRIMARY KEY,create_time INTEGER,title TEXT);INSERT INTO white_boards VALUES(7,11,'original title');CREATE TABLE replica_capture_batches(id INTEGER PRIMARY KEY,payload BLOB);INSERT INTO replica_capture_batches VALUES(1,x'0100FF');").unwrap();
        {
            let tx = conn.transaction().unwrap();
            migrate(&tx).unwrap();
            assert!(tx
                .execute_batch("INSERT INTO missing_table VALUES(1)")
                .is_err());
        }
        let has_resources = |db: &Connection| {
            db.prepare("PRAGMA table_info(whiteboard_documents)")
                .unwrap()
                .query_map([], |row| row.get::<_, String>(1))
                .unwrap()
                .any(|row| row.unwrap() == "resources")
        };
        assert!(!has_resources(&conn));
        for _ in 0..2 {
            let tx = conn.transaction().unwrap();
            migrate(&tx).unwrap();
            tx.commit().unwrap();
            assert!(has_resources(&conn));
            assert_eq!(
                conn.query_row(
                    "SELECT document_id,title FROM white_boards WHERE id=7",
                    [],
                    |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                )
                .unwrap(),
                ("old".into(), "original title".into())
            );
            assert_eq!(
                conn.query_row(
                    "SELECT hex(state),resources FROM whiteboard_documents",
                    [],
                    |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                )
                .unwrap(),
                ("FF0080".into(), "{}".into())
            );
            assert_eq!(
                conn.query_row(
                    "SELECT hex(payload) FROM replica_capture_batches WHERE id=1",
                    [],
                    |row| row.get::<_, String>(0)
                )
                .unwrap(),
                "0100FF"
            );
        }
    }
}
