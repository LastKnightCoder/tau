use super::{capture_exchange::CaptureScope, replica_recovery};
use super::{common, migrator, replica_library_publication, replica_registration, replica_upgrade};
use crate::{library_files, setting};
use rusqlite::{Connection, OpenFlags};
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, WebviewWindow};

#[derive(Deserialize)]
#[serde(tag = "command", rename_all = "camelCase", deny_unknown_fields)]
pub enum Recovery {
    List,
    Protect {
        scope: CaptureScope,
    },
    PreviewRepair {
        scope: CaptureScope,
        expected: String,
        changes: String,
        digest: String,
    },
    Repair {
        scope: CaptureScope,
        token: String,
    },
    Copy {
        scope: CaptureScope,
        name: String,
    },
    Read {
        database: String,
        query: String,
        offset: u32,
    },
    Switch {
        database: String,
        name: String,
    },
    Restore {
        database: String,
        name: String,
        timestamp: u64,
    },
}

const UNAVAILABLE: &str = "RECOVERY_UNAVAILABLE: 资料库不可用";
fn readonly(path: &Path) -> Result<Connection, String> {
    if !path.symlink_metadata().is_ok_and(|m| m.is_file()) {
        return Err(UNAVAILABLE.into());
    }
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|_| UNAVAILABLE)?;
    db.execute_batch("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF")
        .map_err(|_| UNAVAILABLE)?;
    if !db.table_exists(None, "cards").map_err(|_| UNAVAILABLE)? {
        return Err(UNAVAILABLE.into());
    }
    Ok(db)
}

fn local(db: &Connection) -> Result<bool, String> {
    if replica_registration::has_replica_material(db)? {
        return Ok(false);
    }
    if !db
        .table_exists(None, "schema_meta")
        .map_err(|_| UNAVAILABLE)?
    {
        return Ok(true);
    }
    db.query_row(
        "SELECT NOT EXISTS(SELECT 1 FROM schema_meta WHERE key='replica_registration_generation')",
        [],
        |r| r.get(0),
    )
    .map_err(|_| UNAVAILABLE.into())
}

fn local_target(root: &Path, name: &str) -> Result<(), String> {
    let db = readonly(&setting::resolve_database_path_at(root, name)?)?;
    replica_library_publication::validate_existing(root, name, &db)?;
    if !local(&db)? {
        return Err(UNAVAILABLE.into());
    }
    Ok(())
}

fn backup(root: &Path, name: &str) -> PathBuf {
    root.join("backup")
        .join(crate::chunked_sync::hash(name.as_bytes()))
        .join("before-incremental-sync.db")
}
fn backup_time(path: &Path) -> Option<u64> {
    let time = path
        .symlink_metadata()
        .ok()?
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?;
    local(&readonly(path).ok()?)
        .ok()?
        .then_some(time.as_millis() as u64)
}

fn restore(source: &Path, target: &Path, detach: bool) -> Result<(), String> {
    let original = readonly(source)?;
    if !detach && !local(&original)? {
        return Err(UNAVAILABLE.into());
    }
    let copy = Connection::open(target).map_err(|_| UNAVAILABLE)?;
    replica_upgrade::copy_database(&original, &copy)?;
    if detach {
        migrator::ensure_main_schema(&copy)?;
        let tx = copy.unchecked_transaction().map_err(|e| e.to_string())?;
        tx.execute_batch(include_str!(
            "../../../../../packages/db-schema/src/replication/exit.sql"
        ))
        .map_err(|e| e.to_string())?;
        if tx
            .prepare("PRAGMA foreign_key_check")
            .and_then(|mut stmt| stmt.exists([]))
            .map_err(|e| e.to_string())?
        {
            return Err(UNAVAILABLE.into());
        }
        tx.commit().map_err(|e| e.to_string())?;
    }
    if !local(&copy)?
        || copy
            .query_row("PRAGMA quick_check", [], |r| r.get::<_, String>(0))
            .map_err(|_| UNAVAILABLE)?
            != "ok"
    {
        return Err(UNAVAILABLE.into());
    }
    if !detach {
        migrator::ensure_main_schema(&copy)?;
    }
    copy.execute("INSERT INTO schema_meta(key,value,updated_at) VALUES('local_generation',?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",rusqlite::params![uuid::Uuid::new_v4().to_string(),common::now_millis()]).map_err(|_|UNAVAILABLE)?;
    Ok(())
}

fn read_cards(db: &Connection, query: &str, offset: u32) -> Result<Value, String> {
    let needle = query.trim().to_lowercase();
    let snapshots = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='view' AND name='content_snapshots')",
            [],
            |row| row.get::<_, bool>(0),
        )
        .map_err(|_| UNAVAILABLE)?;
    // 先按编号排好序，避免首页为排序展开所有分块正文。
    let mut statement = db
        .prepare(
            "SELECT c.id,c.content_id FROM cards c JOIN contents t ON t.id=c.content_id
         ORDER BY c.update_time DESC,c.id DESC LIMIT ?1 OFFSET ?2",
        )
        .map_err(|_| UNAVAILABLE)?;
    let mut content = db
        .prepare(if snapshots {
            "SELECT content FROM content_snapshots WHERE id=?1"
        } else {
            "SELECT content FROM contents WHERE id=?1"
        })
        .map_err(|_| UNAVAILABLE)?;
    let window = if needle.is_empty() {
        (21, offset)
    } else {
        (-1, 0)
    };
    let mut rows = statement.query(window).map_err(|_| UNAVAILABLE)?;
    let mut items = Vec::new();
    let mut skip = offset - window.1;
    while let Some(row) = rows.next().map_err(|_| UNAVAILABLE)? {
        let content_id: i64 = row.get(1).map_err(|_| UNAVAILABLE)?;
        let raw = content
            .query_row([content_id], |row| row.get(0))
            .map_err(|_| UNAVAILABLE)?;
        let text = common::json_content_plain_text(raw);
        if !needle.is_empty() && !text.to_lowercase().contains(&needle) {
            continue;
        }
        if skip > 0 {
            skip -= 1;
            continue;
        }
        if items.len() == 20 {
            return Ok(json!({"items":items,"more":true}));
        }
        let id: i64 = row.get(0).map_err(|_| UNAVAILABLE)?;
        items.push(json!({"id":id.to_string(),"text":text}));
    }
    Ok(json!({"items":items,"more":false}))
}

fn recover(app: &AppHandle, owner: &str, request: Recovery) -> Result<Value, String> {
    let root = setting::resolve_app_dir(app)?;
    let settings = setting::load_or_init_setting(app)?;
    let active = setting::get_active_database_name(&settings);
    let items = setting::get_database_items(&settings);
    if active.is_empty() {
        return Err(UNAVAILABLE.into());
    }
    let snapshot = backup(&root, &active);
    let mut source_scope = None;
    let (database, name, timestamp) = match request {
        Recovery::Protect { ref scope }
        | Recovery::PreviewRepair { ref scope, .. }
        | Recovery::Repair { ref scope, .. } => {
            if scope.database != active {
                return Err("DATABASE_REPLACED".into());
            }
            let _lock = super::replica_library_lock::acquire(&root, &active)?;
            let db = super::schema::open_active_replica_database(app)?;
            if db.database_name() != active {
                return Err("DATABASE_REPLACED".into());
            }
            if let Recovery::PreviewRepair {
                expected,
                changes,
                digest,
                ..
            } = &request
            {
                let (token, affected) =
                    replica_recovery::preview(&db, scope, owner, expected, changes, digest)?;
                return Ok(json!({"token":token,"affected":affected}));
            }
            if let Recovery::Repair { token, .. } = &request {
                replica_recovery::repair(&db, &root, scope, owner, token)?;
            } else {
                replica_recovery::protect(&db, &root, scope)?;
            }
            return Ok(json!(active));
        }
        Recovery::Copy { scope, name } => {
            let original = scope.database.clone();
            source_scope = Some(scope);
            (original, setting::normalize_database_name(&name)?, None)
        }
        Recovery::List => {
            let names: Vec<_> = items
                .iter()
                .filter(|item| item.name != active && local_target(&root, &item.name).is_ok())
                .map(|item| &item.name)
                .collect();
            return Ok(json!({"database":active,"names":names,"backup":backup_time(&snapshot)}));
        }
        Recovery::Read {
            database,
            query,
            offset,
        } => {
            if database != active {
                return Err("DATABASE_REPLACED".into());
            }
            let db = readonly(&setting::resolve_database_path_at(&root, &active)?)?;
            replica_library_publication::validate_existing(&root, &active, &db)?;
            return read_cards(&db, &query, offset);
        }
        Recovery::Switch { database, name } => (database, name, None),
        Recovery::Restore {
            database,
            name,
            timestamp,
        } => (
            database,
            setting::normalize_database_name(&name)?,
            Some(timestamp),
        ),
    };
    let _switch = crate::ai::lifecycle::begin_switch()?;
    if database != active
        || setting::database_name_key(&name) == setting::database_name_key(&active)
    {
        return Err("DATABASE_REPLACED".into());
    }
    let _target = super::replica_library_lock::acquire(&root, &name)?;
    let activate = || {
        setting::mutate_setting_value(app, |current| {
            if setting::get_active_database_name(current) != active {
                return Err("DATABASE_REPLACED".into());
            }
            if timestamp.is_some() || source_scope.is_some() {
                setting::ensure_database_entry(current, &name);
            }
            setting::set_active_database_name(current, &name);
            Ok(())
        })
    };
    if timestamp.is_some() || source_scope.is_some() {
        if items
            .iter()
            .any(|item| setting::database_name_key(&item.name) == setting::database_name_key(&name))
            || replica_library_publication::reservation(&root, &name)?.is_some()
        {
            return Err("DB_ALREADY_EXISTS".into());
        }
        let _source = super::replica_library_lock::acquire(&root, &active)?;
        if let Some(scope) = &source_scope {
            let db = super::schema::open_active_replica_database(app)?;
            if db.database_name() != active {
                return Err("DATABASE_REPLACED".into());
            }
            let before = super::replica_commit::token(&db)?;
            let saved = replica_recovery::protect(&db, &root, scope)?;
            library_files::create(
                &root,
                &name,
                |path| {
                    restore(&saved, path, true)?;
                    replica_recovery::copy_sessions(&root, &active, path)?;
                    if super::replica_commit::token(&db)? != before {
                        return Err("REPLICA_PLAN_STALE".into());
                    }
                    Ok(())
                },
                activate,
            )?;
        } else {
            if backup_time(&snapshot) != timestamp {
                return Err(UNAVAILABLE.into());
            }
            library_files::create(
                &root,
                &name,
                |path| restore(&snapshot, path, false),
                activate,
            )?;
        }
    } else {
        if !items.iter().any(|item| item.name == name) {
            return Err(UNAVAILABLE.into());
        }
        local_target(&root, &name)?;
        super::ensure_database_file(app, &name)?;
        activate()?;
    }
    crate::ai::lifecycle::invalidate_all();
    crate::plugin_transport::invalidate();
    Ok(json!(name))
}

#[tauri::command]
pub async fn startup_recovery(
    app: AppHandle,
    window: WebviewWindow,
    payload: Recovery,
) -> Result<Value, String> {
    crate::plugin_transport::window_allowed(&window)?;
    tauri::async_runtime::spawn_blocking(move || recover(&app, window.label(), payload))
        .await
        .map_err(|_| UNAVAILABLE.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failed_library_is_read_only_and_only_an_existing_local_library_can_be_selected() {
        let root = std::env::temp_dir().join(format!("tau-recovery-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        let file = root.join("failed.db");
        let db = Connection::open(&file).unwrap();
        migrator::ensure_main_schema(&db).unwrap();
        db.execute_batch(r#"INSERT INTO contents(id,create_time,update_time,content)VALUES(1,1,1,'[{"text":"verify gg"}]'),(2,2,2,NULL);
            INSERT INTO content_document_blocks VALUES(2,'a',1,'{"text":"second"}',6),(2,'z',0,'{"text":"first"}',5);
            INSERT INTO cards(id,create_time,update_time,content_id)VALUES(1,1,1,1),(2,2,2,2);
            INSERT INTO replica_events VALUES('pending','native',1,1,x'CAFE',0);
            INSERT INTO replica_outbox VALUES('pending');"#).unwrap();
        drop(db);
        assert!(local_target(&root, "failed.db").is_err());
        assert!(local_target(&root, "missing.db").is_err());
        assert!(!root.join("missing.db").exists());
        let db = readonly(&file).unwrap();
        // 分块后整篇字段为空，升级期间仍要能按原顺序搜索和阅读。
        assert_eq!(
            read_cards(&db, "SECOND", 0).unwrap()["items"][0]["text"],
            "first second"
        );
        assert_eq!(
            read_cards(&db, "GG", 0).unwrap()["items"][0]["text"],
            "verify gg"
        );
        assert!(db.execute("DELETE FROM cards", []).is_err());
        assert_eq!(
            db.query_row("SELECT event_id FROM replica_outbox", [], |row| row
                .get::<_, String>(0))
                .unwrap(),
            "pending"
        );
        drop(db);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn independent_recovery_detaches_only_the_new_copy_and_keeps_original_queue() {
        let root = std::env::temp_dir().join(format!("tau-copy-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join("sessions/failed")).unwrap();
        std::fs::write(root.join("sessions/failed/chat.jsonl"), "original").unwrap();
        let source = root.join("failed.db");
        let db = Connection::open(&source).unwrap();
        migrator::ensure_main_schema(&db).unwrap();
        db.execute_batch(
            "INSERT INTO replica_events VALUES('pending','native',1,1,x'CAFE',0);
            INSERT INTO replica_outbox VALUES('pending');
            INSERT INTO project_item(id,title,create_time,update_time)VALUES(1,'manual',1,2);",
        )
        .unwrap();
        library_files::create(
            &root,
            "keep.db",
            |target| {
                restore(&source, target, true)?;
                replica_recovery::copy_sessions(&root, "failed.db", target)
            },
            || Ok(()),
        )
        .unwrap();
        local_target(&root, "keep.db").unwrap();
        let copy = Connection::open(library_files::main_path(&root, "keep.db")).unwrap();
        assert_eq!(
            copy.query_row("SELECT title FROM project_item WHERE id=1", [], |row| {
                row.get::<_, String>(0)
            })
            .unwrap(),
            "manual"
        );
        assert!(db
            .prepare("SELECT 1 FROM replica_outbox WHERE event_id='pending'")
            .unwrap()
            .exists([])
            .unwrap());
        assert_eq!(
            std::fs::read_to_string(
                library_files::auxiliary_path(&root, "keep.db", "sessions", "keep")
                    .join("chat.jsonl")
            )
            .unwrap(),
            "original"
        );
        drop((db, copy));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn backup_restore_keeps_the_snapshot_unchanged_and_publishes_a_separate_writable_library() {
        let root = std::env::temp_dir().join(format!("tau-restore-{}", uuid::Uuid::new_v4()));
        let source = backup(&root, "failed.db");
        std::fs::create_dir_all(source.parent().unwrap()).unwrap();
        let db = Connection::open(&source).unwrap();
        migrator::ensure_main_schema(&db).unwrap();
        db.execute_batch(
            "INSERT OR REPLACE INTO schema_meta VALUES('local_generation','previous',1);
            INSERT INTO contents(id,create_time,update_time,content)VALUES(1,1,1,'before');
            INSERT INTO cards(id,create_time,update_time,content_id)VALUES(1,1,1,1)",
        )
        .unwrap();
        drop(db);
        let original = std::fs::read(&source).unwrap();
        assert!(backup_time(&source).is_some());
        let create = || {
            library_files::create(
                &root,
                "copy.db",
                |target| restore(&source, target, false),
                || Ok(()),
            )
        };
        create().unwrap();
        assert!(create().is_err());
        local_target(&root, "copy.db").unwrap();
        let db = Connection::open(library_files::main_path(&root, "copy.db")).unwrap();
        assert_ne!(
            db.query_row(
                "SELECT value FROM schema_meta WHERE key='local_generation'",
                [],
                |r| r.get::<_, String>(0)
            )
            .unwrap(),
            "previous"
        );
        assert_eq!(
            read_cards(&db, "", 0).unwrap()["items"][0]["text"],
            "before"
        );
        assert_eq!(
            db.execute("UPDATE contents SET content='after' WHERE id=1", [])
                .unwrap(),
            1
        );
        assert_eq!(std::fs::read(&source).unwrap(), original);
        drop(db);
        std::fs::remove_dir_all(root).unwrap();
    }
}
