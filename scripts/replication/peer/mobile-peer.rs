#[path = "../../../apps/mobile/src-tauri/src/database/capture.rs"]
pub(crate) mod capture;
#[path = "../../../apps/mobile/src-tauri/src/database/operation_counts.rs"]
mod operation_counts;
#[path = "../../../apps/mobile/src-tauri/src/database/replica_diagnostics.rs"]
mod replica_diagnostics;
// 独立进程只传完整 SQLite 映像，没有 Tauri 宿主的页回执缓存。
#[path = "../../../apps/mobile/src-tauri/src/database"]
mod replica_snapshot {
    const INVALID: &str = "REPLICA_RECEIPT_INVALID";
    #[path = "replica_commit_wal.rs"]
    pub(crate) mod wal;

    pub(crate) mod receipt {
        pub(crate) use super::wal;
        use rusqlite::Connection;

        pub(crate) struct Install<'a>(&'a std::convert::Infallible);
        impl Install<'_> {
            pub(crate) fn stage(
                &self,
                _: &Connection,
                _: &str,
            ) -> Result<Option<wal::Evidence>, String> {
                match *self.0 {}
            }
        }

        pub(crate) enum FirstCommit {}
        impl FirstCommit {
            pub(crate) fn pin(_: &Connection, _: &str) -> Option<Self> {
                None
            }
            pub(crate) fn committed(self, _: &Connection, _: &str) -> Option<()> {
                match self {}
            }
        }

        pub(crate) mod tail {
            use rusqlite::Connection;

            #[derive(Clone, Default)]
            pub(crate) struct Update;
            impl Update {
                pub(crate) fn confirm(self, _: &str, _: &str) {}
            }
            pub(crate) struct Pending {
                pub(crate) first_write: Option<String>,
            }
            pub(crate) fn pin(_: &Connection, _: &str) -> Option<Pending> {
                None
            }
            impl Pending {
                pub(crate) fn stage(
                    self,
                    _: &Connection,
                    _: i64,
                    _: Update,
                ) -> Option<super::wal::Evidence> {
                    None
                }
            }
            pub(crate) fn after_commit(_: &Connection, _: &str) {}
        }
    }
}
mod history_preparation {
    pub struct HistoryPreparationPayload {
        pub expected_generation: String,
        pub expected_source_id: String,
        pub expected_document_id: String,
    }
}
mod logger {
    pub fn info(message: impl AsRef<str>) {
        eprintln!("{}", message.as_ref());
    }
}
mod chunked_sync {
    pub fn hash(bytes: &[u8]) -> String {
        use sha2::{Digest, Sha256};
        format!("{:x}", Sha256::digest(bytes))
    }
}
mod common {
    pub(super) fn digest_hex(value: ring::digest::Digest) -> String {
        use std::fmt::Write;
        let mut result = String::with_capacity(value.as_ref().len() * 2);
        for byte in value.as_ref() {
            write!(result, "{byte:02x}").unwrap();
        }
        result
    }

    pub(crate) fn now_millis() -> i64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|duration| duration.as_millis() as i64)
            .unwrap_or(0)
    }
}
#[path = "../../../apps/mobile/src-tauri/src/database/main_nullable_columns.rs"]
mod migrator;
#[path = "../../../apps/mobile/src-tauri/src/database/plugin_events.rs"]
pub(crate) mod plugin_events;
mod database {
    pub(crate) use super::plugin_events;
}

#[path = "../../../apps/mobile/src-tauri/src/database/main_content_history.rs"]
mod content_history;
#[path = "../../../apps/mobile/src-tauri/src/database/legacy_history_payload.rs"]
mod legacy_history_payload;
#[path = "../../../apps/mobile/src-tauri/src/database/recovery_rows.rs"]
mod recovery_rows;
#[path = "../../../apps/mobile/src-tauri/src/database/replica_commit.rs"]
mod replica_commit;
#[path = "../../../apps/mobile/src-tauri/src/database/replica_native.rs"]
mod replica_native;
#[path = "../../../apps/mobile/src-tauri/src/database/main_replication_keys.rs"]
mod replication_keys;
#[path = "../../../apps/mobile/src-tauri/src/database/whiteboard_page_keys.rs"]
mod whiteboard_page_keys;

use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::{functions::FunctionFlags, Connection};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::time::Duration;

fn request(connection: &mut Connection, input: &Value) -> Result<Value, String> {
    match input["command"].as_str() {
        Some("stamp") => Ok(json!({"token":replica_commit::token(connection)?})),
        Some("snapshot") => {
            let (token, bytes) = replica_commit::snapshot(connection)?;
            Ok(json!({"token":token,"image":STANDARD.encode(bytes),"connectionGeneration":1}))
        }
        Some("commit") => {
            let bytes = STANDARD
                .decode(input["bytes"].as_str().ok_or("Missing changeset")?)
                .map_err(|e| e.to_string())?;
            let expected = input["expected"].as_str().ok_or("Missing snapshot token")?;
            let raw: BTreeMap<String, String> =
                serde_json::from_value(input["sequences"].clone()).map_err(|e| e.to_string())?;
            let sequences = raw
                .into_iter()
                .map(|(name, value)| {
                    value
                        .parse::<i64>()
                        .map(|value| (name, value))
                        .map_err(|e| e.to_string())
                })
                .collect::<Result<BTreeMap<_, _>, _>>()?;
            let crash = input["crashBeforeCommit"].as_bool().unwrap_or(false);
            let committed_token =
                replica_commit::commit(connection, expected, &bytes, &sequences, || {
                    if crash {
                        std::process::exit(86);
                    }
                })?;
            Ok(json!({"applied":committed_token.is_some(),"token":committed_token}))
        }
        Some("query") => {
            let sql = input["sql"].as_str().ok_or("Missing read query")?;
            let mut statement = connection.prepare(sql).map_err(|e| e.to_string())?;
            if !statement.readonly() {
                return Err("Only read queries are permitted".into());
            }
            let names: Vec<String> = statement
                .column_names()
                .into_iter()
                .map(String::from)
                .collect();
            let mut cursor = statement.query([]).map_err(|e| e.to_string())?;
            let mut rows = Vec::new();
            while let Some(row) = cursor.next().map_err(|e| e.to_string())? {
                let mut values = serde_json::Map::new();
                for (index, name) in names.iter().enumerate() {
                    values.insert(
                        name.clone(),
                        replica_commit::scalar(row.get_ref(index).map_err(|e| e.to_string())?)?,
                    );
                }
                rows.push(Value::Object(values));
            }
            Ok(json!({"rows":rows}))
        }
        Some("shutdown") => Ok(json!({"closed":true})),
        _ => Err("Unknown native command".into()),
    }
}

fn serve(mut stream: TcpStream, connection: &mut Connection, token: &str) -> Result<bool, String> {
    stream
        .set_read_timeout(Some(Duration::from_secs(15)))
        .map_err(|e| e.to_string())?;
    stream
        .set_write_timeout(Some(Duration::from_secs(15)))
        .map_err(|e| e.to_string())?;
    let mut length = [0u8; 4];
    stream.read_exact(&mut length).map_err(|e| e.to_string())?;
    let size = u32::from_be_bytes(length) as usize;
    if size > 256 * 1024 * 1024 {
        return Err("Native request exceeds limit".into());
    }
    let mut bytes = vec![0u8; size];
    stream.read_exact(&mut bytes).map_err(|e| e.to_string())?;
    let input: Value = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
    let given = input["token"].as_str().unwrap_or("").as_bytes();
    let authorized = given.len() == token.len()
        && given
            .iter()
            .zip(token.as_bytes())
            .fold(0u8, |difference, (a, b)| difference | (a ^ b))
            == 0;
    let response = if authorized {
        match request(connection, &input) {
            Ok(value) => json!({"ok":true,"value":value}),
            Err(error) => json!({"ok":false,"error":error}),
        }
    } else {
        json!({"ok":false,"error":"unauthorized"})
    };
    let bytes = serde_json::to_vec(&response).map_err(|e| e.to_string())?;
    stream
        .write_all(&(bytes.len() as u32).to_be_bytes())
        .map_err(|e| e.to_string())?;
    stream.write_all(&bytes).map_err(|e| e.to_string())?;
    Ok(authorized && input["command"] == "shutdown")
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) == Some("--upgrade-keys") {
        let mut connection = Connection::open(args.get(2).ok_or("Missing database copy")?)?;
        connection.execute_batch("PRAGMA foreign_keys=OFF; PRAGMA busy_timeout=5000;")?;
        let schema = fs::read_to_string(args.get(3).ok_or("Missing schema")?)?;
        let transaction =
            connection.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        content_history::migrate(&transaction)?;
        whiteboard_page_keys::migrate(&transaction)?;
        replication_keys::migrate(&transaction, &schema)?;
        transaction.commit()?;
        let integrity: String = connection.query_row("PRAGMA quick_check", [], |row| row.get(0))?;
        if integrity != "ok" {
            return Err("Upgraded copy failed integrity check".into());
        }
        println!("Native replication key upgrade verified");
        return Ok(());
    }
    let database = args.get(1).ok_or("Missing database path")?;
    let schema = args.get(2).ok_or("Missing schema path")?;
    let info = args.get(3).ok_or("Missing private info path")?;
    let mut connection = Connection::open(database)?;
    connection.busy_timeout(Duration::from_secs(5))?;
    connection.execute_batch("PRAGMA journal_mode=WAL;PRAGMA foreign_keys=ON")?;
    connection
        .create_scalar_function("tau_replica_mode", 0, FunctionFlags::SQLITE_UTF8, |_| Ok(1))?;
    connection.execute_batch(&fs::read_to_string(schema)?)?;
    let listener = TcpListener::bind(("127.0.0.1", 0))?;
    let token = format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    );
    fs::write(
        info,
        serde_json::to_vec(
            &json!({"port":listener.local_addr()?.port(),"token":token,"pid":std::process::id(),"connectionGeneration":1}),
        )?,
    )?;
    for incoming in listener.incoming() {
        match incoming {
            Ok(stream) => match serve(stream, &mut connection, &token) {
                Ok(true) => break,
                Ok(false) => {}
                Err(error) => eprintln!("Native request rejected: {error}"),
            },
            Err(error) => return Err(error.into()),
        }
    }
    Ok(())
}
