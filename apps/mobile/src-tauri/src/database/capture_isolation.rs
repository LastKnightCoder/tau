//! 原件始终留在捕获队列。这里只存本机待补件的位置、地址摘要和用户确认的托管引用。
use super::{
    capture_exchange::{self, CaptureReceipt, CaptureScope},
    replica_exchange, replica_snapshot,
};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashSet;

const KEY: &str = "replica_inline_isolation";
pub(super) const INVALID: &str = "REPLICA_CAPTURE_INVALID: 待恢复批次或资源身份不符，原资料保留";

#[derive(Debug, Deserialize, Serialize, Clone, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Issue {
    pub batch: String,
    pub table: String,
    pub row: String,
    pub field: String,
    pub node: String,
    pub kind: String,
    pub position: usize,
    pub path: String,
    pub hash: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expected: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub replacement: Option<String>,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Isolation {
    pub held: Vec<String>,
    pub issues: Vec<Issue>,
}
#[derive(Serialize, Deserialize)]
pub(super) struct Saved {
    #[serde(flatten)]
    pub plan: Isolation,
    scope: CaptureScope,
    digest: String,
    dirty: bool,
}

pub(super) fn digest(receipts: &[CaptureReceipt]) -> Result<String, String> {
    let mut hash = Sha256::new();
    for receipt in receipts {
        hash.update(
            serde_json::to_vec(&[&receipt.id, &receipt.transaction_id, &receipt.payload_hash])
                .map_err(|_| INVALID)?,
        );
    }
    Ok(format!("{:x}", hash.finalize()))
}

pub(super) fn read(db: &Connection) -> Result<Option<Saved>, String> {
    let value: Option<String> = db
        .query_row("SELECT value FROM schema_meta WHERE key=?", [KEY], |r| {
            r.get(0)
        })
        .optional()
        .map_err(|e| e.to_string())?;
    value
        .map(|raw| serde_json::from_str(&raw).map_err(|_| INVALID.to_owned()))
        .transpose()
}
fn save(db: &Connection, state: &Saved) -> Result<(), String> {
    let raw = serde_json::to_string(state).map_err(|_| INVALID)?;
    db.execute("INSERT INTO schema_meta(key,value,updated_at) VALUES(?1,?2,unixepoch()*1000) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",params![KEY,raw]).map_err(|e|e.to_string())?;
    Ok(())
}
impl Saved {
    // 已登记的异常必须有补件决定，或仍随原事务留在队列里。
    pub(super) fn verify_remaining(&self, next: Option<&Isolation>) -> Result<(), String> {
        for item in &self.plan.issues {
            if item.replacement.is_none() && !next.is_some_and(|plan| plan.issues.contains(item)) {
                return Err(INVALID.into());
            }
        }
        Ok(())
    }
    pub(super) fn check_config(
        &self,
        db: &Connection,
        configuration: &super::capture::CaptureConfiguration,
    ) -> Result<(), String> {
        if &self.scope.configuration != configuration {
            return Err(INVALID.into());
        }
        self.check(db, &self.scope)
    }
    pub(super) fn check(&self, db: &Connection, scope: &CaptureScope) -> Result<(), String> {
        if self.scope.database != scope.database
            || self.scope.configuration != scope.configuration
            || self.plan.held.is_empty()
        {
            return Err(INVALID.into());
        }
        let original = capture_exchange::capture_heads(db, self.plan.held.len() as i64)?;
        if digest(&original)? != self.digest || !original.iter().map(|r| &r.id).eq(&self.plan.held)
        {
            return Err(INVALID.into());
        }
        Ok(())
    }
    pub(super) fn ready(&self, db: &Connection) -> Result<bool, String> {
        let last: i64 = db
            .query_row(
                "SELECT COALESCE(max(id),0) FROM replica_capture_batches",
                [],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        Ok(!self.dirty && self.plan.held.last() == Some(&last.to_string()))
    }
}

pub(super) fn finish(
    db: &Connection,
    scope: &CaptureScope,
    plan: Option<&Isolation>,
    prior: Option<&Saved>,
) -> Result<(), String> {
    let left = capture_exchange::capture_heads(db, -1)?;
    if let Some(plan) = plan {
        if plan.issues.is_empty() || !left.iter().map(|r| &r.id).eq(&plan.held) {
            return Err(INVALID.into());
        }
        let ids = plan.held.iter().collect::<HashSet<_>>();
        let mut issues = plan.issues.clone();
        if issues.iter().any(|i| {
            !ids.contains(&i.batch)
                || i.replacement.is_some()
                || i.hash.len() != 64
                || i.node.is_empty()
        }) {
            return Err(INVALID.into());
        }
        if let Some(saved) = prior {
            for item in &saved.plan.issues {
                if ids.contains(&item.batch) && item.replacement.is_some() {
                    issues.push(item.clone())
                }
            }
        }
        save(
            db,
            &Saved {
                plan: Isolation {
                    held: plan.held.clone(),
                    issues,
                },
                scope: scope.clone(),
                digest: digest(&left)?,
                dirty: false,
            },
        )
    } else {
        if !left.is_empty() {
            return Err(INVALID.into());
        }
        if prior.is_some() {
            db.execute("DELETE FROM schema_meta WHERE key=?", [KEY])
                .map_err(|e| e.to_string())?;
        }
        Ok(())
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Repair {
    pub database: String,
    generation: Option<String>,
}

pub(super) fn repair(db: &Connection, input: Repair) -> Result<serde_json::Value, String> {
    let tx = db.unchecked_transaction().map_err(|e| e.to_string())?;
    let Some(saved) = read(&tx)? else {
        return Ok(serde_json::Value::Null);
    };
    if input.database != saved.scope.database
        || input
            .generation
            .as_ref()
            .is_some_and(|v| v != &saved.scope.configuration.generation)
    {
        return Err("DATABASE_REPLACED".into());
    }
    replica_snapshot::validate_generation(&tx, &saved.scope)?;
    replica_exchange::validate_identity(&tx, &saved.scope)?;
    saved.check(&tx, &saved.scope)?;
    let issues = saved
        .plan
        .issues
        .iter()
        .filter(|i| i.replacement.is_none())
        .collect::<Vec<_>>();
    Ok(
        serde_json::json!({"generation":saved.scope.configuration.generation,"issues":issues,"digest":saved.digest,"count":saved.plan.held.len(),"dirty":saved.dirty}),
    )
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Supply {
    database: String,
    generation: String,
    digest: String,
    issue: Issue,
}
impl Supply {
    fn checked(&self, db: &Connection) -> Result<Saved, String> {
        let saved = read(db)?.ok_or(INVALID)?;
        if self.database != saved.scope.database
            || self.generation != saved.scope.configuration.generation
            || self.digest != saved.digest
            || self.issue.replacement.is_some()
            || !saved.plan.issues.contains(&self.issue)
        {
            return Err(INVALID.into());
        }
        replica_snapshot::validate_generation(db, &saved.scope)?;
        replica_exchange::validate_identity(db, &saved.scope)?;
        saved.check(db, &saved.scope)?;
        Ok(saved)
    }
    // 原件导入和补件决定在同一本机捕获事务中提交，避免错误文件或过期决定形成可发件清单。
    pub(super) fn install(
        &self,
        db: &Connection,
        root: &std::path::Path,
        source: &str,
        manifest: &crate::chunked_sync::Manifest,
    ) -> Result<String, String> {
        let reference = format!("tau-resource:{}", manifest.root_hash);
        if self
            .issue
            .expected
            .as_ref()
            .is_some_and(|id| id != &manifest.root_hash)
        {
            return Err("RESOURCE_CONFLICT: 原件摘要不符".into());
        }
        let scope = crate::library_resources::ResourceScope {
            expected_database_name: self.database.clone(),
            expected_generation: self.generation.clone(),
            expected_source_id: Some(source.into()),
        };
        crate::library_resources::remember_checked(
            db,
            &scope,
            source,
            manifest,
            &crate::replica_resource_files::file_path(root, manifest),
            true,
            |tx| {
                let mut saved = self.checked(tx)?;
                let issue = saved
                    .plan
                    .issues
                    .iter_mut()
                    .find(|i| **i == self.issue)
                    .ok_or(INVALID)?;
                issue.replacement = Some(reference.clone());
                saved.dirty = true;
                save(tx, &saved)
            },
        )?;
        Ok(reference)
    }

    pub(crate) async fn import(
        self,
        app: &tauri::AppHandle,
        path: &std::path::Path,
    ) -> Result<String, String> {
        let app = app.clone();
        let path = path.to_owned();
        tauri::async_runtime::spawn_blocking(move || {
            let active = || {
                let db = super::schema::open_active_replica_database(&app)?;
                if db.database_name() != self.database {
                    return Err("DATABASE_REPLACED".to_owned());
                }
                Ok(db)
            };
            let source = {
                let db = active()?;
                self.checked(&db)?.scope.configuration.source_id
            };
            let root = crate::library_resources::directory(
                &crate::setting::resolve_app_dir(&app)?,
                &source,
            );
            let pins = crate::replica_resource_cache::pins(&root)?;
            let _pin = pins.lock().map_err(|_| "RESOURCE_CACHE_INVALID")?;
            let manifest =
                crate::replica_resource_files::import(&root, &path, &|| active().map(drop))?;
            let db = active()?;
            self.install(&db, &root, &source, &manifest)
        })
        .await
        .map_err(|_| INVALID.to_owned())?
    }
}

#[tauri::command]
pub async fn replica_capture_repair(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    payload: Repair,
) -> Result<serde_json::Value, String> {
    crate::plugin_transport::window_allowed(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let db = super::schema::open_active_replica_database(&app)?;
        if db.database_name() != payload.database {
            return Err("DATABASE_REPLACED".into());
        }
        repair(&db, payload)
    })
    .await
    .map_err(|_| INVALID.to_owned())?
}
