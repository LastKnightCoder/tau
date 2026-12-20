use super::{capture_registration, migrator, ready, replica_commit, row_basis, CaptureScope};
use crate::database::{
    main_connection::MainConnection, plugin_events, replica_json, replica_reference_storage,
    replica_row_reencoding::decode_upgrade_row, replica_snapshot::receipt, replica_upgrade_unknown,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::{params, Connection};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, path::Path};

const INVALID: &str = "REPLICA_UPGRADE_INVALID: 加列计划与原有资料不符，原库保留";
const LIMIT: usize = 1024 * 1024;

#[derive(Deserialize)]
struct Endpoint {
    revision: i64,
    sql: String,
    profile: String,
}
#[derive(Deserialize)]
struct Step {
    #[serde(rename = "protocolEpoch")]
    epoch: u64,
    from: Endpoint,
    to: Endpoint,
    #[serde(rename = "previousSql")]
    previous_sql: String,
    formats: BTreeMap<String, String>,
    table: String,
    column: String,
    #[serde(rename = "type")]
    kind: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Patch {
    id: String,
    payload: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Plan {
    expected: String,
    zone: i32,
    material: String,
    path: Value,
    rows: Vec<Patch>,
}

fn updated_path(
    db: &Connection,
    scope: &CaptureScope,
    step: &Step,
    path: &Value,
) -> Result<String, String> {
    let c = &scope.configuration;
    let mut updated = path.clone();
    let steps = updated["steps"].as_array_mut().ok_or(INVALID)?;
    let last = steps.last().ok_or(INVALID)?;
    if path.as_object().is_none_or(|object| object.len() != 6)
        || last.as_object().is_none_or(|object| object.len() != 2)
        || path["version"] != 1
        || path["sourceId"] != c.source_id
        || path["actor"] != c.actor
        || path["epoch"] != c.epoch
        || path["generation"] != c.generation
        || last["profile"] != step.from.profile
        || last["schemaRevision"]
            .as_i64()
            .is_none_or(|rev| rev > step.from.revision)
        || steps.iter().any(|item| item["profile"] == step.to.profile)
    {
        return Err(INVALID.into());
    }
    match migrator::get_meta(db, "replica:profile-path")? {
        Some(raw) if serde_json::from_str::<Value>(&raw).as_ref().ok() == Some(path) => {}
        None if steps.len() == 1 && last["schemaRevision"] == step.from.revision => {}
        _ => return Err(INVALID.into()),
    }
    steps.push(json!({"schemaRevision":step.to.revision,"profile":step.to.profile}));
    let bytes = replica_json::canonical_bytes(&updated)?;
    if bytes.len() > 65536 {
        return Err(INVALID.into());
    }
    String::from_utf8(bytes).map_err(|_| INVALID.into())
}

fn eligible(db: &Connection, step: &Step) -> Result<bool, String> {
    db.query_row("SELECT
      NOT EXISTS(SELECT 1 FROM replica_unknown_state)
      AND NOT EXISTS(SELECT 1 FROM replica_schema_versions WHERE schema_revision>?1 OR protocol_epoch<>?2)
      AND NOT EXISTS(SELECT 1 FROM schema_meta WHERE key IN ('replica:compiled:'||?3, 'replica:definition:'||?3, 'replica:profile:'||?3))
      AND NOT EXISTS(SELECT 1 FROM replica_rollup_state)
      AND NOT EXISTS(SELECT 1 FROM replica_events WHERE equivocated=1)
      AND NOT EXISTS(SELECT 1 FROM replica_applications WHERE status IN ('waiting','conflict'))
      AND NOT EXISTS(SELECT 1 FROM replica_inbox WHERE status IN ('received','incompatible'))
      AND NOT EXISTS(SELECT 1 FROM replica_publication_disputes)
      AND NOT EXISTS(SELECT 1 FROM replica_reference_index_state WHERE forward_schema<>0)
      AND NOT EXISTS(SELECT 1 FROM schema_meta WHERE key GLOB 'migration:*')
      AND NOT EXISTS(SELECT 1 FROM main.sqlite_schema WHERE type='trigger'
         AND (tbl_name LIKE 'replica_%' OR tbl_name='schema_meta' COLLATE NOCASE))
      AND NOT EXISTS(SELECT 1 FROM temp.sqlite_schema WHERE type='trigger'
         AND (tbl_name LIKE 'replica_%' OR tbl_name='schema_meta' COLLATE NOCASE))
      AND EXISTS(SELECT 1 FROM replica_state WHERE id='main' AND materialized=CAST('replica-rows-v3' AS BLOB))
      AND EXISTS(SELECT 1 FROM replica_install_context WHERE id='main' AND active=0)
      AND (SELECT journal_mode FROM pragma_journal_mode)='wal'",params![step.from.revision,step.epoch,step.to.profile],|r|r.get(0)).map_err(|e|e.to_string())
}

// 原生逐个枚举原表身份。只有新字段的空值及其创建来源可以改变，不能借升级替换旧字段。
fn verify_rows(
    db: &Connection,
    scope: &CaptureScope,
    step: &Step,
    patches: &[Patch],
) -> Result<BTreeMap<i64, Vec<u8>>, String> {
    let (dictionary, _) = row_basis(db)?;
    let mut rows = BTreeMap::new();
    let mut budget = LIMIT * 2;
    for patch in patches {
        budget = budget.checked_sub(patch.payload.len()).ok_or(INVALID)?;
        let id = patch.id.parse::<i64>().map_err(|_| INVALID)?;
        let bytes = STANDARD.decode(&patch.payload).map_err(|_| INVALID)?;
        if rows.insert(id, bytes).is_some() {
            return Err(INVALID.into());
        }
    }
    let basis = replica_reference_storage::basis(db)?;
    let mut select = db
        .prepare(
            "SELECT i.id,i.row_key,r.baseline IS NOT NULL,coalesce(r.materialized,r.baseline)
      FROM replica_identity i JOIN replica_rows r ON i.id=r.id
      WHERE i.table_name=? AND coalesce(r.materialized,r.baseline) IS NOT NULL",
        )
        .map_err(|e| e.to_string())?;
    let mut cursor = select.query([&step.table]).map_err(|e| e.to_string())?;
    let mut count = 0;
    let mut events = BTreeMap::new();
    while let Some(row) = cursor.next().map_err(|e| e.to_string())? {
        let id: i64 = row.get(0).map_err(|_| INVALID)?;
        let key: Vec<u8> = row.get(1).map_err(|_| INVALID)?;
        let reference = basis.decode(&key)?;
        if reference[0] != step.table {
            return Err(INVALID.into());
        }
        let address = reference.each_ref().map(String::as_str);
        let baseline: bool = row.get(2).map_err(|_| INVALID)?;
        let old: Vec<u8> = row.get(3).map_err(|_| INVALID)?;
        let bytes = rows.get(&id).ok_or(INVALID)?;
        let mut before = decode_upgrade_row(&old, address, &dictionary, LIMIT)?;
        let after = decode_upgrade_row(bytes, address, &dictionary, LIMIT)?;
        let (stamp, origin) = if baseline {
            (
                json!({"clock":"0","actor":"seed","sequence":"0"}),
                std::str::from_utf8(&dictionary).map_err(|_| INVALID)?,
            )
        } else {
            let birth = &reference[2];
            if !events.contains_key(birth) {
                let applied:bool=db.query_row("SELECT EXISTS(SELECT 1 FROM replica_applications WHERE event_id=? AND status='applied')",[birth],|r|r.get(0)).map_err(|_|INVALID)?;
                if !applied {
                    return Err(INVALID.into());
                }
                events.insert(
                    birth.clone(),
                    replica_upgrade_unknown::read_event_raw(db, birth, &scope.configuration)?,
                );
            }
            let event = events.get(birth).ok_or(INVALID)?;
            if !event["mutations"]
                .as_array()
                .ok_or(INVALID)?
                .iter()
                .any(|m| {
                    (m["kind"] == "create" || m["kind"] == "restore")
                        && m["row"] == before["ref"]
                        && m["fields"].get(&step.column).is_none()
                })
            {
                return Err(INVALID.into());
            }
            (
                json!({"clock":event["clock"],"actor":event["actor"],"sequence":event["sequence"]}),
                birth.as_str(),
            )
        };
        let field = json!({"stamp":stamp,"event":origin,"value":{"kind":"values","values":[{"kind":"null"}]}});
        if before["fields"]
            .as_object_mut()
            .ok_or(INVALID)?
            .insert(step.column.clone(), field)
            .is_some()
            || before != after
        {
            return Err(INVALID.into());
        }
        count += 1;
    }
    if rows.len() != count {
        return Err(INVALID.into());
    }
    Ok(rows)
}

pub(crate) fn apply(
    db: &MainConnection,
    directory: &Path,
    scope: &CaptureScope,
    plan: &Plan,
) -> Result<Value, String> {
    let manifest: Value = serde_json::from_str(include_str!(
        "../../../../../packages/db-schema/schema/nullable-upgrade.generated.json"
    ))
    .map_err(|_| INVALID)?;
    let step: Step = serde_json::from_value(manifest["step"].clone()).map_err(|_| INVALID)?;
    let version: Value = serde_json::from_str(include_str!(
        "../../../../../packages/db-schema/schema/replication-version.json"
    ))
    .map_err(|_| INVALID)?;
    let sql = include_str!("../../../../../packages/db-schema/schema/main.sql");
    if step.to.revision != migrator::main_schema_version()
        || step.to.sql != format!("{:x}", sha1::Sha1::digest(sql.as_bytes()))
        || step.from.revision.checked_add(1) != Some(step.to.revision)
        || step.epoch != version["protocolEpoch"].as_u64().ok_or(INVALID)?
        || scope.configuration.profile_hash != step.from.profile
        || plan.rows.len() > 512
        || plan.material.len() > 2 * LIMIT
        || format!("{:x}", Sha256::digest(plan.material.as_bytes()))
            != manifest["step"]["to"]["material"]
    {
        return Err(INVALID.into());
    }
    let mut profile: Value = serde_json::from_str(&plan.material).map_err(|_| INVALID)?;
    let matches_sql = |actual: &str, expected: &str| {
        actual == expected || step.formats.get(actual).is_some_and(|sql| sql == expected)
    };
    let mut next = scope.clone();
    next.configuration.profile_hash = step.to.profile.clone();
    let fallback = json!({"applied":false});
    let check = db.unchecked_transaction().map_err(|e| e.to_string())?;
    ready(&check, scope)?;
    if replica_commit::token(&check)? != plan.expected {
        return Err("REPLICA_UPGRADE_STALE: 升级来源已变化".into());
    }
    let actual: String = check
        .query_row(
            "SELECT sql FROM main.sqlite_schema WHERE type='table' AND name=?",
            [&step.table],
            |r| r.get(0),
        )
        .map_err(|_| INVALID)?;
    if !scope.configuration.tables.contains(&step.table)
        || !matches_sql(&actual, &step.previous_sql)
        || migrator::get_meta(&check, "main_schema_version")?
            != Some(step.from.revision.to_string())
        || migrator::get_meta(&check, "main_schema_hash")?.as_ref() != Some(&step.from.sql)
        || !eligible(&check, &step)?
        || !replica_reference_storage::completed(&check)?
    {
        return Ok(fallback);
    }
    let path = updated_path(&check, scope, &step, &plan.path)?;
    let rows = verify_rows(&check, scope, &step, &plan.rows)?;
    let page_size: usize = check
        .pragma_query_value(None, "page_size", |row| row.get(0))
        .map_err(|e| e.to_string())?;
    // 规则定义和编译结果也要写入主库，小页库可能仅这两项就超出 WAL 帧预算。
    let frames = plan.material.len().div_ceil(page_size)
        + rows
            .values()
            .map(|bytes| bytes.len().div_ceil(page_size))
            .sum::<usize>();
    if !receipt::wal::fits(page_size, frames) {
        return Ok(fallback);
    }
    drop(check);
    let applied = receipt::upgrade_columns(
        db,
        directory,
        scope,
        &next,
        &plan.expected,
        plan.zone,
        |tx| {
            ready(tx, scope)?;
            tx.execute_batch(&format!(
                "ALTER TABLE {} ADD COLUMN {} {}",
                step.table, step.column, step.kind
            ))
            .map_err(|e| e.to_string())?;
            if !migrator::nullable_columns_ready(tx).map_err(|e| e.to_string())? {
                return Err(INVALID.into());
            }
            // 保存本机真实建表文本，避免下次登记因排版差异重写规则并使新回执失效。
            for path in ["/tables", "/definition/catalog"] {
                let tables = profile
                    .pointer_mut(path)
                    .and_then(Value::as_array_mut)
                    .ok_or(INVALID)?;
                for table in tables {
                    let expected = table["sql"].as_str().ok_or(INVALID)?;
                    if table["name"] != step.table
                        && !step.formats.values().any(|sql| sql == expected)
                    {
                        continue;
                    }
                    let actual: String = tx
                        .query_row(
                            "SELECT sql FROM main.sqlite_schema WHERE type='table' AND name=?",
                            [table["name"].as_str().ok_or(INVALID)?],
                            |row| row.get(0),
                        )
                        .map_err(|_| INVALID)?;
                    if !matches_sql(&actual, expected) {
                        return Err(INVALID.into());
                    }
                    table["sql"] = Value::String(actual);
                }
            }
            let mut update = tx
                .prepare("UPDATE replica_rows SET materialized=? WHERE id=?")
                .map_err(|e| e.to_string())?;
            for (id, bytes) in &rows {
                if update
                    .execute(params![bytes, id])
                    .map_err(|e| e.to_string())?
                    != 1
                {
                    return Err(INVALID.into());
                }
            }
            for table in ["replica_reference_index_state", "replica_reference_targets"] {
                for suffix in ["", ":declared-resources"] {
                    tx.execute(
                        &format!("UPDATE {table} SET profile_hash=? WHERE profile_hash=?"),
                        params![
                            format!("{}{suffix}", step.to.profile),
                            format!("{}{suffix}", step.from.profile)
                        ],
                    )
                    .map_err(|e| e.to_string())?;
                }
            }
            tx.execute(
                "UPDATE replica_state SET profile_hash=?,revision=revision+1 WHERE id='main'",
                [&step.to.profile],
            )
            .map_err(|e| e.to_string())?;
            tx.execute("UPDATE replica_capture_state SET configuration=?,schema_cookie=(SELECT schema_version FROM pragma_schema_version) WHERE id='main'",
            [serde_json::to_string(&next.configuration).map_err(|_|INVALID)?]).map_err(|e|e.to_string())?;
            migrator::set_meta(tx, "replica:profile-path", &path)?;
            migrator::set_meta(tx, "main_schema_version", &step.to.revision.to_string())?;
            migrator::set_meta(tx, "main_schema_hash", &step.to.sql)?;
            if migrator::needs_main_initialization(tx)? {
                return Ok(false);
            }
            capture_registration::remember_profile(tx, &next.configuration, &profile)?;
            plugin_events::install(tx).map_err(|e| e.to_string())?;
            Ok(true)
        },
    )?;
    Ok(json!({"applied":applied}))
}
