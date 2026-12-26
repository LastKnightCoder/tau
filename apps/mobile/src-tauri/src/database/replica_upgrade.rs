use super::{
    capture, capture_exchange::CaptureScope, capture_registration, migrator, replica_bootstrap,
    replica_commit, replica_native,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::{ffi, params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};
use tauri::{AppHandle, Manager, WebviewWindow};

#[path = "replica_nullable_upgrade.rs"]
pub(crate) mod nullable;

#[path = "replica_replay.rs"]
pub(crate) mod disk;

#[path = "replica_pending_upgrade.rs"]
pub(crate) mod pending;

const MAX_IMAGE: i64 = 256 * 1024 * 1024;
const MAX_BYTES: usize = 64 * 1024 * 1024;

pub(crate) fn required(db: &Connection) -> Result<bool, String> {
    let needs_schema = migrator::needs_main_initialization(db)?;
    if !needs_schema {
        if let Some(boundary) = pending::read(db)? {
            // 重开只能使用与迁移同一事务发布的捕获范围，严禁无捕获写入。
            boundary.verify_current(db)?;
            return Ok(false);
        }
    }
    // 基线前的登记与孤立收件不改变普通迁移；已安装状态和捕获配置须按原布局接续。
    for table in ["replica_state", "replica_capture_state"] {
        let exists: bool = db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?1)",
                [table],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        if exists
            && db
                .query_row(
                    &format!("SELECT EXISTS(SELECT 1 FROM {table})"),
                    [],
                    |row| row.get::<_, bool>(0),
                )
                .map_err(|e| e.to_string())?
        {
            if needs_schema {
                return Ok(true);
            }
            if table == "replica_state" {
                let ready:bool = db.query_row("SELECT materialized IN (CAST('replica-rows-v3' AS BLOB), CAST('replica-rows-v3-archive-v1' AS BLOB)) FROM replica_state WHERE id='main'",[],|row|row.get(0)).map_err(|e|e.to_string())?;
                if !ready || !super::replica_reference_storage::completed(db)? {
                    return Ok(true);
                }
            }
        }
    }
    Ok(false)
}

pub(crate) fn ready_for_window(db: &Connection, scope: &CaptureScope) -> Result<(), String> {
    if let Some(boundary) = pending::read(db)? {
        if boundary.layout.is_some() {
            boundary.check_writer(&scope.configuration)?;
            if boundary.has_originals(db)? {
                return Err("REPLICA_CAPTURE_PENDING: 旧副本仍有未确认编辑".into());
            }
            return capture::verify_configuration(db, &scope.configuration);
        }
    }
    ready(db, scope)
}

pub(crate) fn ready(db: &Connection, scope: &CaptureScope) -> Result<(), String> {
    let current = capture_registration::inspect(db, &scope.configuration)?;
    let blocked = if let Some(boundary) = pending::read(db)? {
        boundary.check(&scope.configuration)?;
        boundary.has_originals(db)?
    } else {
        current.pending
    };
    if current.configuration != scope.configuration || blocked {
        return Err("REPLICA_CAPTURE_PENDING: 先按原规则确认旧捕获队列，未执行结构升级".into());
    }
    Ok(())
}

pub(crate) fn prepare_file(db: &Connection) -> Result<(), String> {
    migrator::upgrade_main_schema(
        db,
        |_| Ok(()),
        |tx| {
            tx.execute("UPDATE replica_capture_state SET schema_cookie=(SELECT schema_version FROM pragma_schema_version) WHERE id='main'",[]).map_err(|e|e.to_string())?;
            Ok(())
        },
    )
}

pub(super) fn copy_database(db: &Connection, candidate: &Connection) -> Result<(), String> {
    unsafe {
        let backup = ffi::sqlite3_backup_init(
            candidate.handle(),
            c"main".as_ptr(),
            db.handle(),
            c"main".as_ptr(),
        );
        if backup.is_null() {
            return Err("REPLICA_UPGRADE_FAILED: 无法复制预检映像".into());
        }
        let copied = ffi::sqlite3_backup_step(backup, -1);
        let finished = ffi::sqlite3_backup_finish(backup);
        if copied != ffi::SQLITE_DONE || finished != ffi::SQLITE_OK {
            return Err("REPLICA_UPGRADE_FAILED: 预检映像复制失败，原材料保留".into());
        }
    }
    Ok(())
}

pub(crate) fn preview(db: &Connection, scope: &CaptureScope) -> Result<Value, String> {
    let tx = db.unchecked_transaction().map_err(|e| e.to_string())?;
    ready(&tx, scope)?;
    let pages: i64 = tx
        .pragma_query_value(None, "page_count", |row| row.get(0))
        .map_err(|e| e.to_string())?;
    let size: i64 = tx
        .pragma_query_value(None, "page_size", |row| row.get(0))
        .map_err(|e| e.to_string())?;
    if pages.saturating_mul(size) > MAX_IMAGE {
        return Err("REPLICA_UPGRADE_CAPACITY: 升级预检映像超过预算".into());
    }
    let expected = replica_commit::token(&tx)?;
    let candidate = Connection::open_in_memory().map_err(|e| e.to_string())?;
    // 同一原生SQLite复制一致性读事务，不把用户库落到临时目录。
    copy_database(&tx, &candidate)?;
    migrator::upgrade_main_schema(
        &candidate,
        |_| Ok(()),
        |tx| {
            // 副本的投影准备只观察新布局；原库捕获配置仍保持原值。
            tx.execute("UPDATE replica_capture_state SET schema_cookie=(SELECT schema_version FROM pragma_schema_version) WHERE id='main'",[]).map_err(|e|e.to_string())?;
            Ok(())
        },
    )?;
    let (_, image) = replica_commit::snapshot(&candidate)?;
    if image.len() as i64 > MAX_IMAGE {
        return Err("REPLICA_UPGRADE_CAPACITY: 升级后映像超过预算".into());
    }
    Ok(json!({"expected":expected,"image":STANDARD.encode(image)}))
}

pub(crate) fn materials(
    db: &Connection,
    scope: &CaptureScope,
    profiles: &[String],
) -> Result<Value, String> {
    if serde_json::to_vec(profiles)
        .map_err(|e| e.to_string())?
        .len()
        > 65536
    {
        return Err("REPLICA_PROFILE_MATERIAL_CAPACITY: 规则路径超过读取预算".into());
    }
    let mut unique = std::collections::HashSet::new();
    if profiles.iter().any(|hash| {
        hash.len() != 64
            || !hash
                .bytes()
                .all(|value| value.is_ascii_digit() || (b'a'..=b'f').contains(&value))
            || !unique.insert(hash)
    }) {
        return Err("REPLICA_PROFILE_MATERIAL_DAMAGED: 规则身份无效".into());
    }
    let tx = db.unchecked_transaction().map_err(|e| e.to_string())?;
    capture_registration::inspect(&tx, &scope.configuration)?;
    let mut remaining = MAX_BYTES;
    let mut result = serde_json::Map::new();
    for hash in profiles {
        let definition = format!("replica:definition:{hash}");
        let compiled = format!("replica:compiled:{hash}");
        let (key, size): (String, i64) = tx.query_row(
            "SELECT key,length(CAST(value AS BLOB)) FROM schema_meta WHERE key IN (?1,?2) ORDER BY CASE key WHEN ?1 THEN 0 ELSE 1 END LIMIT 1",
            params![definition,compiled], |row| Ok((row.get(0)?,row.get(1)?))
        ).optional().map_err(|e| e.to_string())?.ok_or("REPLICA_PROFILE_MATERIAL_MISSING: 原规则见证缺失，原材料保留")?;
        if size <= 0 || size as u64 > remaining as u64 {
            return Err("REPLICA_PROFILE_MATERIAL_CAPACITY: 规则材料超过读取预算".into());
        }
        remaining -= size as usize;
        let value: String = tx
            .query_row(
                "SELECT value FROM schema_meta WHERE key=?1",
                [&key],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        result.insert(
            hash.clone(),
            json!({"kind":if key == definition {"definition"} else {"compiled"},"value":value}),
        );
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(Value::Object(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpgradeCommit {
    #[serde(default)]
    pub protocol_epoch: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) layout: Option<capture::layout::Window>,
    pub scope: CaptureScope,
    pub next: capture::CaptureConfiguration,
    pub expected: String,
    pub bytes: String,
    pub profile: Value,
    pub witness: String,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct UpgradePlan {
    #[serde(rename = "protocolEpoch", default)]
    pub protocol_epoch: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) layout: Option<capture::layout::Window>,
    pub next: capture::CaptureConfiguration,
    pub profile: Value,
    pub witness: String,
}

pub(crate) fn commit(db: &Connection, request: &UpgradeCommit) -> Result<String, String> {
    if request.bytes.len() > MAX_BYTES.div_ceil(3) * 4 {
        return Err("REPLICA_UPGRADE_CAPACITY: 升级提交超过预算".into());
    }
    let bytes = STANDARD.decode(&request.bytes).map_err(|e| e.to_string())?;
    if bytes.len() > MAX_BYTES {
        return Err("REPLICA_UPGRADE_CAPACITY: 升级提交超过预算".into());
    }
    commit_changes(db, request, replica_commit::Changes::Flat(&bytes))
}

pub(crate) fn commit_stream(
    db: &Connection,
    scope: &CaptureScope,
    expected: &str,
    plan: &UpgradePlan,
    changes: &mut replica_native::ChangesetSource<'_>,
) -> Result<String, String> {
    let request = UpgradeCommit {
        protocol_epoch: plan.protocol_epoch,
        layout: plan.layout.clone(),

        scope: scope.clone(),
        expected: expected.into(),
        bytes: String::new(),
        next: plan.next.clone(),
        profile: plan.profile.clone(),
        witness: plan.witness.clone(),
    };
    if changes.bytes == 0 {
        changes.read(|_| Ok(()))?;
        commit_changes(db, &request, replica_commit::Changes::Flat(&[]))
    } else {
        commit_changes(db, &request, replica_commit::Changes::Stream(changes))
    }
}

pub(super) fn row_basis(db: &Connection) -> Result<(Vec<u8>, String), String> {
    let checkpoint: Vec<u8> = db
        .query_row(
            "SELECT checkpoint FROM replica_state WHERE id='main'",
            [],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    let checkpoint: Value =
        serde_json::from_slice(&checkpoint).map_err(|_| "REPLICA_STORAGE_DAMAGED: 原检查点损坏")?;
    let dictionary = checkpoint["id"]
        .as_str()
        .ok_or("REPLICA_STORAGE_DAMAGED: 原检查点身份缺失")?
        .as_bytes()
        .to_vec();
    let profile = checkpoint["profile"]
        .as_str()
        .ok_or("REPLICA_STORAGE_DAMAGED: 原检查点规则缺失")?
        .to_owned();
    Ok((dictionary, profile))
}

fn validate_metadata_changes<'a, 'input>(
    db: &Connection,
    request: &UpgradeCommit,
    tables: &[String],
    unknown: Option<(Value, super::replica_upgrade_unknown::UnknownReplay)>,
    changes: replica_commit::Changes<'a, 'input>,
) -> Result<
    (
        super::replica_row_reencoding::RowOriginProofs,
        Option<String>,
        Option<super::replica_upgrade_unknown::UnknownReplay>,
        replica_commit::PreparedChanges<'a, 'input>,
    ),
    String,
> {
    let next = &request.next;
    let mut column_names = BTreeMap::new();
    let physical_tables: HashSet<&str> = request.profile["tables"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|table| table["appendOnly"] == true)
        .filter_map(|table| table["name"].as_str())
        .filter(|name| {
            request.profile["definition"]["policies"][*name]["rowSnapshot"].as_str()
                == Some("immutable-physical@1")
        })
        .collect();
    let mut original_basis: Option<(Vec<u8>, String)> = None;
    let origins = super::replica_row_reencoding::RowOriginProofs::new()?;
    let mut references = super::replica_reference_storage::ReferenceLookup::new(db)?;
    let materializing_unknown = unknown.is_some();
    let (profile, mut replay) = match unknown {
        Some((profile, replay)) => (profile, Some(replay)),
        None => (Value::Null, None),
    };
    let prepared = changes.prepare(|row| {
        let table = row.table();
        if table == "replica_field_objects" {
            return super::replica_field_objects::Install::default().inspect(row);
        }
        if !(materializing_unknown && tables.iter().any(|name| name == table))
            && ![
                "replica_state",
                "replica_rows",
                "replica_row_origins",
                "replica_reference_basis",
                "replica_inbox",
                "replica_identity",
                "replica_applications",
                "schema_meta",
                "replica_unknown_state",
                "replica_reference_index",
                "replica_reference_index_state",
                "replica_reference_targets",
            ]
            .contains(&table)
        {
            let reason = "REPLICA_UPGRADE_INVALID: 升级安装不能覆盖用户事实或原发件";
            if super::capture_exchange::METADATA.contains(&table)
                || request
                    .scope
                    .configuration
                    .tables
                    .iter()
                    .any(|name| name == table)
            {
                return Err(format!("{reason} ({table})"));
            }
            return Err(reason.into());
        }
        if !column_names.contains_key(table) {
            let mut query = db
                .prepare("SELECT name FROM pragma_table_info(?1) ORDER BY cid")
                .map_err(|e| e.to_string())?;
            let names = query
                .query_map([table], |row| row.get::<_, String>(0))
                .map_err(|e| e.to_string())?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(|e| e.to_string())?;
            column_names.insert(table.to_string(), names);
        }
        let columns = column_names
            .get(table)
            .ok_or("REPLICA_UPGRADE_INVALID: 元数据列缺失")?;
        // 未知输入已由旧端按同代次核验；完整重放可按新表约束重新裁决旧操作。
        if let Some(proof) = replay.as_mut() {
            if tables.iter().any(|name| name == table) {
                let definition = profile["tables"]
                    .as_array()
                    .and_then(|tables| tables.iter().find(|t| t["name"] == table))
                    .ok_or("REPLICA_UPGRADE_INVALID: 业务表规则缺失")?;
                return proof.fact(row, definition, columns);
            }
            if table == "replica_unknown_state" && row.operation() == "delete" {
                proof.remove(row)?;
            }
            if table == "replica_applications"
                && (row.operation() != "update" || row.changes_column(1))
            {
                proof.outcome(row)?;
            }
        }
        let updates_only = |allowed: &[&str]| {
            row.operation() == "update"
                && columns.iter().enumerate().all(|(index, name)| {
                    allowed.contains(&name.as_str()) || !row.changes_column(index)
                })
        };
        let allowed = match table {
            "replica_state" => updates_only(&["profile_hash", "revision", "materialized"]),
            "replica_rows" => {
                if materializing_unknown && row.operation() == "insert" {
                    ["baseline", "baseline_order"].iter().all(|field| {
                        columns
                            .iter()
                            .position(|name| name == field)
                            .is_some_and(|index| row.new_is_null(index))
                    })
                } else if updates_only(&["materialized"]) {
                    true
                } else if updates_only(&["baseline", "materialized"]) {
                    let baseline = columns
                        .iter()
                        .position(|name| name == "baseline")
                        .ok_or("REPLICA_UPGRADE_INVALID: 原基线列缺失")?;
                    let index = columns
                        .iter()
                        .position(|name| name == "id")
                        .ok_or("REPLICA_UPGRADE_INVALID: 原行地址布局缺失")?;
                    let reference = references.reference(
                        row.integer_key(index)
                            .ok_or("REPLICA_UPGRADE_INVALID: 原行地址缺失")?,
                    )?;
                    let (old, new) = row
                        .reencoded_bytes(baseline)
                        .ok_or("REPLICA_UPGRADE_INVALID: 基线转换缺少前后原值")?;
                    let new_witness = new.starts_with(&[0x54, 0x57]);
                    if !new_witness && !old.starts_with(&[0x54, 0x57]) {
                        return Err(
                            "REPLICA_UPGRADE_INVALID: 原基线只能无损转换为已声明见证".into()
                        );
                    }
                    if original_basis.is_none() {
                        original_basis = Some(row_basis(db)?);
                    }
                    let (dictionary, _) =
                        original_basis.as_ref().ok_or("REPLICA_STORAGE_DAMAGED")?;
                    if let Some(proof) = super::replica_row_reencoding::preserves_row(
                        old,
                        new,
                        [&reference[0], &reference[1], &reference[2]],
                        dictionary,
                    )? {
                        if new_witness && !physical_tables.contains(reference[0].as_str()) {
                            return Err("REPLICA_UPGRADE_INVALID: 不可变行见证缺少显式声明".into());
                        }
                        origins.remember(proof)?;
                    }
                    true
                } else {
                    false
                }
            }
            "replica_inbox" => updates_only(&["event_id", "status", "detail"]),
            "replica_identity" => {
                !columns.iter().any(|name| name == "id")
                    || row.operation() == "insert"
                    || updates_only(&["local_key"])
            }
            "replica_applications" => true,
            "replica_reference_basis" => {
                if !updates_only(&["material"]) || row.text_key(0) != Some("main") {
                    false
                } else {
                    let index = columns
                        .iter()
                        .position(|name| name == "material")
                        .ok_or("REPLICA_UPGRADE_INVALID: 引用基准列缺失")?;
                    let (old, new) = row
                        .reencoded_bytes(index)
                        .ok_or("REPLICA_UPGRADE_INVALID: 引用基准完成标记缺少原值")?;
                    super::replica_reference_storage::validate_completion(old, new)?;
                    true
                }
            }
            "replica_row_origins" => row.operation() == "insert",
            "replica_unknown_state" => materializing_unknown && row.operation() == "delete",
            "replica_reference_index" | "replica_reference_index_state" => true,
            // 规则切换只能撤销旧索引覆盖标记，新标记必须由本机重新索引后建立。
            "replica_reference_targets" => row.operation() == "delete",
            "schema_meta" => {
                row.operation() != "delete"
                    && row.text_key(0).is_some_and(|key| {
                        key == "replica:profile-path"
                            || (row.operation() == "insert"
                                && key == format!("replica:definition:{}", next.profile_hash))
                    })
            }
            _ => false,
        };
        if !allowed {
            let operation = row.operation();
            let fields = columns
                .iter()
                .enumerate()
                .filter(|(index, _)| row.changes_column(*index))
                .map(|(_, name)| name.as_str())
                .collect::<Vec<_>>()
                .join(",");
            return Err(format!(
                "REPLICA_UPGRADE_INVALID: 升级安装不能覆盖原始材料 ({table} {operation} {fields})"
            ));
        }
        Ok(())
    })?;
    if let Some(replay) = replay.as_mut() {
        replay.prepare(db, &request.scope.configuration, &profile)?;
    }
    Ok((
        origins,
        original_basis.map(|(_, profile)| profile),
        replay,
        prepared,
    ))
}
fn commit_changes(
    db: &Connection,
    request: &UpgradeCommit,
    changes: replica_commit::Changes<'_, '_>,
) -> Result<String, String> {
    let timing = std::time::Instant::now();
    let previous = &request.scope.configuration;
    upgrade_timing(timing, "started", previous);
    let next = &request.next;
    if previous.source_id != next.source_id
        || previous.generation != next.generation
        || previous.epoch != next.epoch
        || previous.actor != next.actor
        || !previous
            .tables
            .iter()
            .all(|name| next.tables.contains(name))
    {
        return Err("REPLICA_UPGRADE_INVALID: 升级不能换绑身份或缩小捕获范围".into());
    }
    if request.profile["hash"].as_str() != Some(next.profile_hash.as_str()) {
        return Err("REPLICA_UPGRADE_INVALID: 新规则身份不符".into());
    }
    let tables = request.profile["tables"]
        .as_array()
        .ok_or("REPLICA_UPGRADE_INVALID: 新规则范围缺失")?
        .iter()
        .map(|table| {
            table["name"]
                .as_str()
                .map(str::to_owned)
                .ok_or("REPLICA_UPGRADE_INVALID: 新规则表名缺失")
        })
        .collect::<Result<Vec<_>, _>>()?;
    if tables.is_empty() || !tables.iter().all(|name| next.tables.contains(name)) {
        return Err("REPLICA_UPGRADE_INVALID: 新规则超出捕获范围".into());
    }
    replica_bootstrap::join_tables(
        &replica_bootstrap::JoinBootstrap {
            tables: tables.clone(),
            sequences: BTreeMap::new(),
            profile: request.witness.clone(),
            rollup: None,
        },
        next,
    )?;
    let epoch: Value = serde_json::from_str(include_str!(
        "../../../../../packages/db-schema/schema/replication-version.json"
    ))
    .map_err(|e| e.to_string())?;
    let has_unknown: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='replica_unknown_state')",
            [],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    let mut readable_epochs = vec![epoch["protocolEpoch"].clone()];
    if let Some(previous) = epoch["compatibleReadEpochs"].as_array() {
        readable_epochs.extend(previous.iter().cloned());
    }
    let readable_epochs = serde_json::to_string(&readable_epochs).map_err(|e| e.to_string())?;
    // 分代捕获完成前仅切换元数据。原件仍由收件事务核验并物化。
    let boundary = pending::read(db)?;
    let materializing_unknown = boundary.is_none() && request.protocol_epoch == epoch["protocolEpoch"].as_u64()
        && request.protocol_epoch.is_some()
        && has_unknown
        && db.query_row("SELECT EXISTS(SELECT 1 FROM replica_unknown_state) AND NOT EXISTS(SELECT 1 FROM replica_schema_versions WHERE protocol_epoch NOT IN(SELECT value FROM json_each(?1)))", [readable_epochs], |row| row.get::<_, bool>(0))
            .map_err(|e| e.to_string())?;
    // 未知字段按旧库原包核对。只有新列位置和实际写入效果依赖迁移后的事务。
    let unknown = if materializing_unknown {
        let tx = db.unchecked_transaction().map_err(|e| e.to_string())?;
        ready(&tx, &request.scope)?;
        if replica_commit::token(&tx)? != request.expected {
            return Err("REPLICA_UPGRADE_STALE: 原库在规划后变化，原材料保留，可重试".into());
        }
        let profile: Value = serde_json::from_str(&request.witness)
            .map_err(|_| "REPLICA_UPGRADE_INVALID: 规则见证损坏")?;
        let replay = super::replica_upgrade_unknown::UnknownReplay::load(&tx, &profile, previous)?;
        tx.commit().map_err(|e| e.to_string())?;
        Some((profile, replay))
    } else {
        None
    };
    let mut changes = Some(changes);
    let mut validation = if !materializing_unknown {
        Some(validate_metadata_changes(
            db,
            request,
            &tables,
            None,
            changes
                .take()
                .ok_or("REPLICA_UPGRADE_INVALID: 变化流已使用")?,
        )?)
    } else {
        None
    };
    let complete = std::cell::Cell::new(true);
    let before = |tx: &Connection| {
        if request.layout.is_some() {
            ready_for_window(tx, &request.scope)?;
        } else {
            ready(tx, &request.scope)?;
        }
        pending::check_stamp(tx, &request.expected, !materializing_unknown).map(|_| ())
    };
    let install = |tx: &Connection| {
        upgrade_timing(timing, "schema-ready", previous);
        upgrade_timing(timing, "references-ready", previous);
        let (origins, original_profile, replay, mut prepared) = match validation.take() {
            Some(validation) => validation,
            None => validate_metadata_changes(
                db,
                request,
                &tables,
                unknown,
                changes
                    .take()
                    .ok_or("REPLICA_UPGRADE_INVALID: 变化流已使用")?,
            )?,
        };
        upgrade_timing(timing, "metadata-validated", previous);
        prepared.apply_in_transaction(tx, &BTreeMap::new(), &next.tables)?;
        if let Some(replay) = replay {
            replay.verify(
                tx,
                previous,
                &serde_json::from_str(&request.witness)
                    .map_err(|_| "REPLICA_UPGRADE_INVALID: 规则见证损坏")?,
            )?;
        }
        upgrade_timing(timing, "changes-applied", previous);
        if let Some(profile) = &original_profile {
            origins.verify(tx, profile)?;
        }
        upgrade_timing(timing, "origins-verified", previous);
        let valid: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM replica_state WHERE id='main' AND source_id=?1 AND epoch=?2 AND actor_id=?3 AND profile_hash=?4)", params![next.source_id,next.epoch,next.actor,next.profile_hash], |row|row.get(0)).map_err(|e|e.to_string())?;
        if !valid {
            return Err("REPLICA_UPGRADE_INVALID: 升级后的复制身份不符".into());
        }
        capture::validate(tx, next).map_err(|e| e.to_string())?;
        if let Some(window) = &request.layout {
            complete.set(pending::install_window(tx, window, next, &request.profile)?);
            if !complete.get() {
                if window.is_writer() {
                    capture_registration::remember_upgrade_profile(
                        tx,
                        previous,
                        next,
                        &request.profile,
                    )?;
                }
                return Ok(());
            }
        }
        let cookie: i64 = tx
            .pragma_query_value(None, "schema_version", |row| row.get(0))
            .map_err(|e| e.to_string())?;
        tx.execute(
            "UPDATE replica_capture_state SET configuration=?1,schema_cookie=?2 WHERE id='main'",
            params![
                serde_json::to_string(next).map_err(|e| e.to_string())?,
                cookie
            ],
        )
        .map_err(|e| e.to_string())?;
        capture_registration::remember_profile(tx, next, &request.profile)?;
        pending::finish(tx, previous, next)
    };
    if let Some(boundary) = boundary {
        let tx = rusqlite::Transaction::new_unchecked(db, rusqlite::TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        before(&tx)?;
        install(&tx)?;
        tx.commit().map_err(|e| e.to_string())?;
        if complete.get() {
            boundary.cleanup(db);
        }
    } else {
        migrator::upgrade_main_schema(db, before, install)?;
    }
    upgrade_timing(timing, "committed", previous);
    replica_commit::token(db)
}

fn upgrade_timing(
    started: std::time::Instant,
    phase: &'static str,
    configuration: &capture::CaptureConfiguration,
) {
    super::replica_diagnostics::upgrade_phase(configuration, phase, started.elapsed());
    #[cfg(test)]
    if std::env::var("TAU_NATIVE_UPGRADE_TIMING").ok().as_deref() == Some("1") {
        eprintln!(
            "TAU_NATIVE_UPGRADE_PHASE: {phase} {}",
            started.elapsed().as_millis()
        );
    }
}

#[derive(Deserialize)]
#[serde(tag = "command", rename_all = "camelCase", deny_unknown_fields)]
pub enum UpgradeRequest {
    Observe,
    Pending,
    Handoff {
        scope: CaptureScope,
        id: String,
    },
    Begin {
        scope: CaptureScope,
        tables: Vec<String>,
        policies: Value,
    },
    Replay {
        scope: CaptureScope,
        id: String,
        step: Box<disk::Step>,
    },
    AddColumn {
        scope: CaptureScope,
        plan: Box<nullable::Plan>,
    },
    Resume {
        scope: CaptureScope,
    },
    Preview {
        scope: CaptureScope,
    },
    Materials {
        scope: CaptureScope,
        profiles: Vec<String>,
    },
    Commit {
        request: Box<UpgradeCommit>,
    },
}

#[tauri::command]
pub async fn replica_upgrade(
    app: AppHandle,
    window: WebviewWindow,
    payload: UpgradeRequest,
) -> Result<Value, String> {
    crate::plugin_transport::window_allowed(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        if let UpgradeRequest::Replay{scope,id,step}=payload{
            let directory=super::replica_snapshot::receipt::directory(&app)?;
            return disk::run(&scope,&id,*step,&directory,||{
                let db=super::schema::open_active_replica_database(&app)?;
                if db.database_name()!=scope.database{return Err("DATABASE_REPLACED".into())}
                Ok(db)
            });
        }
        let db = super::schema::open_active_replica_database(&app)?;
        match payload {
            UpgradeRequest::Replay{..}=>unreachable!(),
            UpgradeRequest::Pending => Ok(json!({"database":db.database_name(),"pending":pending::read(&db)?.is_some()})),
            UpgradeRequest::Handoff {scope,id}=>{
                if db.database_name()!=scope.database{return Err("DATABASE_REPLACED".into())}
                Ok(json!({"database":db.database_name(),"pending":pending::handoff(&db,&scope,&id)?}))
            }
            UpgradeRequest::Begin {scope,tables,policies}=>{
                if db.database_name()!=scope.database{return Err("DATABASE_REPLACED".into())}
                pending::begin(&db,&scope,tables,&policies)?;
                Ok(json!({"prepared":true}))
            }
            UpgradeRequest::Resume { scope } => {
                if db.database_name() != scope.database { return Err("DATABASE_REPLACED: 升级资料库已切换".into()); }
                let directory = app.path().app_cache_dir().map_err(|e|e.to_string())?.join("replica-changes");
                let token = super::replica_changeset_transfer::resume_upgrade(&db, &scope, &directory)?;
                Ok(json!({"resumed":token.is_some()}))
            }
            UpgradeRequest::AddColumn { scope, plan } => {
                if db.database_name() != scope.database { return Err("DATABASE_REPLACED: 升级资料库已切换".into()); }
                let directory = super::replica_snapshot::receipt::directory(&app)?;
                nullable::apply(&db, &directory, &scope, &plan)
            }
            UpgradeRequest::Observe => {
                let generation: String = db.query_row("SELECT value FROM schema_meta WHERE key='local_generation'",[],|row|row.get(0)).map_err(|_|"REPLICA_UPGRADE_INVALID: 原资料库代次缺失".to_string())?;
                Ok(json!({"database":db.database_name(),"boundary":pending::read(&db)?,"observation":super::replica_registration::observe(&db,&generation)?}))
            }
            UpgradeRequest::Preview { scope } => {
                if db.database_name() != scope.database { return Err("DATABASE_REPLACED: 升级资料库已切换".into()); }
                preview(&db,&scope)
            }
            UpgradeRequest::Materials { scope, profiles } => {
                if db.database_name() != scope.database { return Err("DATABASE_REPLACED: 原规则资料库已切换".into()); }
                materials(&db,&scope,&profiles)
            }
            UpgradeRequest::Commit { request } => {
                if db.database_name() != request.scope.database { return Err("DATABASE_REPLACED: 升级资料库已切换".into()); }
                Ok(json!({"token":commit(&db,&request)?}))
            }
        }
    }).await.map_err(|_|"REPLICA_UPGRADE_FAILED: 升级中断，原材料保留".to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::session::Session;
    use sha2::{Digest, Sha256};
    use std::ffi::{c_char, c_int, c_void, CStr};

    fn fixture(old: bool) -> (Connection, CaptureScope) {
        fixture_with_tables(old, vec!["home_panel_layout".into()])
    }
    fn fixture_with_tables(old: bool, tables: Vec<String>) -> (Connection, CaptureScope) {
        let mut db = Connection::open_in_memory().unwrap();
        let sql = include_str!("../../../../../packages/db-schema/schema/main.sql");
        db.execute_batch(sql).unwrap();
        if old {
            db.execute("DELETE FROM excerpt_provider WHERE source_type='web'", [])
                .unwrap();
            db.execute_batch("DROP INDEX idx_pdf_annotation_key;ALTER TABLE pdf_annotations DROP COLUMN annotation_key").unwrap();
        }
        db.execute_batch("PRAGMA foreign_keys=ON;INSERT INTO library_identity VALUES(1,'source','base',NULL,1);INSERT INTO schema_meta VALUES('local_generation','generation',1),('main_schema_version','45',1);INSERT INTO home_panel_layout VALUES('original',9007199254740993,0,1)").unwrap();
        let configuration = capture::CaptureConfiguration {
            source_id: "source".into(),
            generation: "generation".into(),
            epoch: "epoch".into(),
            actor: "native".into(),
            profile_hash: "a".repeat(64),
            tables,
        };
        capture::configure(&mut db, &configuration).unwrap();
        db.execute("INSERT INTO replica_state VALUES('main','source','epoch',?1,'native',1,1,0,x'CAFE',x'BEEF')",[&configuration.profile_hash]).unwrap();
        db.execute_batch("INSERT INTO replica_events VALUES('unconfirmed','native',1,1,x'00FFCAFEBABE',0);INSERT INTO replica_outbox VALUES('unconfirmed')").unwrap();
        let row: Vec<u8> = db.query_row("SELECT X'545201003332397c25789c63606434e0484a2c4ecdc9cc4b653460c9cccb2c616064cbc84c4949cd6300ca32000100a6d807dc'", [], |row| row.get(0)).unwrap();
        super::super::replica_reference_storage::fixture_identity(
            &db,
            ["home_panel_layout", "global", "birth"],
            br#"[{"kind":"text","value":"original"}]"#,
            &row,
            &row,
        );
        db.execute(
            "UPDATE replica_state SET checkpoint=?1",
            [
                serde_json::to_vec(&json!({"id":"baseline","profile":configuration.profile_hash}))
                    .unwrap(),
            ],
        )
        .unwrap();
        (
            db,
            CaptureScope {
                database: "library".into(),
                configuration,
            },
        )
    }
    #[test]
    fn profile_material_reads_keep_original_definition_and_reject_foreign_scope() {
        let (db, scope) = fixture(false);
        let hash = "b".repeat(64);
        db.execute(
            "INSERT INTO schema_meta VALUES(?1,'compiled',1)",
            [format!("replica:compiled:{hash}")],
        )
        .unwrap();
        let before = super::tests::material(&db);
        assert_eq!(
            materials(&db, &scope, std::slice::from_ref(&hash)).unwrap()[&hash],
            json!({"kind":"compiled","value":"compiled"})
        );
        db.execute(
            "INSERT INTO schema_meta VALUES(?1,'damaged original',1)",
            [format!("replica:definition:{hash}")],
        )
        .unwrap();
        assert_eq!(
            materials(&db, &scope, std::slice::from_ref(&hash)).unwrap()[&hash],
            json!({"kind":"definition","value":"damaged original"})
        );
        assert!(materials(&db, &scope, &[hash.clone(), hash.clone()]).is_err());
        assert!(materials(&db, &scope, &["local_generation".into()]).is_err());
        let mut other = scope.clone();
        other.configuration.actor = "another device".into();
        assert!(materials(&db, &other, &[hash]).is_err());
        assert_eq!(super::tests::material(&db), before);
    }

    fn material(db: &Connection) -> String {
        let mut output = Vec::new();
        for sql in [
            "SELECT hex(checkpoint),next_sequence,lamport,profile_hash FROM replica_state",
            "SELECT id,hex(payload) FROM replica_events ORDER BY id",
            "SELECT event_id FROM replica_outbox ORDER BY event_id",
            "SELECT hex(i.row_key),hex(r.baseline),hex(r.materialized) FROM replica_rows r JOIN replica_identity i ON i.id=r.id ORDER BY i.row_key",
            "SELECT configuration,schema_cookie FROM replica_capture_state",
            "SELECT batch_id,part,hex(bytes) FROM replica_capture_parts ORDER BY batch_id,part",
        ] {
            let mut statement = db.prepare(sql).unwrap();
            let columns = statement.column_count();
            let values = statement
                .query_map([], |row| {
                    Ok((0..columns)
                        .map(|index| format!("{:?}", row.get_ref(index).unwrap()))
                        .collect::<Vec<_>>())
                })
                .unwrap()
                .collect::<rusqlite::Result<Vec<_>>>()
                .unwrap();
            output.push(values);
        }
        format!("{output:?}")
    }
    #[test]
    fn file_preview_migrates_only_owned_copy_and_refuses_unconfirmed_native_capture() {
        use super::super::replica_snapshot as snapshots;
        let _registry = snapshots::SNAPSHOT_TEST_LOCK.lock().unwrap();
        let (db, scope) = fixture(true);
        let before = material(&db);
        let directory =
            std::env::temp_dir().join(format!("tau-upgrade-file-{}", uuid::Uuid::new_v4()));
        let raw_scope = json!({"database":scope.database,"configuration":scope.configuration});
        let request =
            serde_json::from_value(json!({"scope":raw_scope,"purpose":"upgrade"})).unwrap();
        let observed = snapshots::open(&db, &request, &directory).unwrap();
        assert!(!has_new_column(&db));
        let prepared = snapshots::seal(observed).unwrap();
        let files = std::fs::read_dir(&directory)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .collect::<Vec<_>>();
        assert_eq!(files.len(), 1);
        let copy =
            Connection::open_with_flags(&files[0], rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
                .unwrap();
        assert!(has_new_column(&copy));
        // 旧库可以没有默认标签或摘录来源，补种会被判为绕过捕获的写入。
        for sql in [
            "SELECT count(*) FROM diary_tag_settings",
            "SELECT count(*) FROM excerpt_provider",
        ] {
            let count =
                |conn: &Connection| -> i64 { conn.query_row(sql, [], |row| row.get(0)).unwrap() };
            assert_eq!(count(&copy), count(&db));
        }
        assert_eq!(
            prepared["bytes"].as_u64().unwrap(),
            std::fs::metadata(&files[0]).unwrap().len()
        );
        assert_eq!(
            db.query_row(
                "SELECT hex(payload) FROM replica_events WHERE id='unconfirmed'",
                [],
                |row| row.get::<_, String>(0)
            )
            .unwrap(),
            "00FFCAFEBABE"
        );
        assert_eq!(material(&db), before);
        assert!(!has_new_column(&db));
        drop(copy);
        // 逆放可能在私有副本已变化后失败，旧摘要不能再用于导入。
        let id = prepared["id"].as_str().unwrap();
        let read =
            serde_json::from_value(json!({"scope":raw_scope,"id":id,"offset":0,"length":100}))
                .unwrap();
        snapshots::read(&db, &read).unwrap();
        let failure = snapshots::replay_snapshot(&scope, id, |path, _, _| {
            Connection::open(path)
                .unwrap()
                .execute("UPDATE home_panel_layout SET hidden=1-hidden", [])
                .unwrap();
            Err::<(), _>("interrupted".to_owned())
        });
        assert_eq!(failure.unwrap_err(), "interrupted");
        assert!(snapshots::read(&db, &read).is_err());
        assert!(snapshots::replay_snapshot(&scope, id, |_, _, _| Ok(())).is_err());
        assert_eq!(material(&db), before);
        let release =
            serde_json::from_value(json!({"scope":raw_scope,"id":prepared["id"]})).unwrap();
        snapshots::release(&release).unwrap();
        assert_eq!(std::fs::read_dir(&directory).unwrap().count(), 0);
        let tx = capture::transaction(&db).unwrap();
        tx.execute("UPDATE home_panel_layout SET hidden=1-hidden", [])
            .unwrap();
        tx.commit().unwrap();
        let queued = material(&db);
        assert!(snapshots::open(&db, &request, &directory)
            .unwrap_err()
            .contains("REPLICA_CAPTURE_PENDING"));
        assert_eq!(material(&db), queued);
        assert!(!has_new_column(&db));
        std::fs::remove_dir(directory).unwrap();
    }
    fn has_new_column(db: &Connection) -> bool {
        db.query_row("SELECT EXISTS(SELECT 1 FROM pragma_table_info('pdf_annotations') WHERE name='annotation_key')",[],|row|row.get(0)).unwrap()
    }
    fn request(db: &Connection, scope: CaptureScope) -> UpgradeCommit {
        let witness = json!({"version":1,"tables":[{"name":"home_panel_layout"}]}).to_string();
        let hash = format!("{:x}", Sha256::digest(witness.as_bytes()));
        let next = capture::CaptureConfiguration {
            profile_hash: hash.clone(),
            ..scope.configuration.clone()
        };
        let (plan, _) = fixture(false);
        let mut session = Session::new(&plan).unwrap();
        session.attach(Some("replica_state")).unwrap();
        session.attach(Some("replica_rows")).unwrap();
        plan.execute(
            "UPDATE replica_state SET profile_hash=?1,revision=revision+1,materialized=CAST('replica-rows-v3' AS BLOB)",
            [&hash],
        )
        .unwrap();
        plan.execute_batch("UPDATE replica_rows SET materialized=x'FF00'")
            .unwrap();
        let mut bytes = Vec::new();
        session.changeset_strm(&mut bytes).unwrap();
        UpgradeCommit {
            protocol_epoch: None,
            layout: None,

            scope,
            next,
            expected: replica_commit::token(db).unwrap(),
            bytes: STANDARD.encode(bytes),
            profile: json!({"version":1,"hash":hash,"tables":[{"name":"home_panel_layout"}]}),
            witness,
        }
    }

    unsafe extern "C" fn deny_written_commit(
        context: *mut c_void,
        action: c_int,
        first: *const c_char,
        _: *const c_char,
        _: *const c_char,
        _: *const c_char,
    ) -> c_int {
        if action == ffi::SQLITE_TRANSACTION
            && !first.is_null()
            && CStr::from_ptr(first).to_bytes() == b"COMMIT"
            && ffi::sqlite3_txn_state(context.cast(), std::ptr::null()) == ffi::SQLITE_TXN_WRITE
        {
            ffi::SQLITE_DENY
        } else {
            ffi::SQLITE_OK
        }
    }

    #[test]
    fn sealed_upgrade_survives_failed_commit_and_reopen_but_refuses_changed_or_damaged_material() {
        let _registry = super::super::replica_snapshot::SNAPSHOT_TEST_LOCK
            .lock()
            .unwrap();
        use super::super::replica_changeset_transfer as transfer;
        for fault in [
            "none",
            "source",
            "stream",
            "manifest",
            "scope",
            "revision",
            "ambiguous",
            "invalid_plan",
        ] {
            let directory =
                std::env::temp_dir().join(format!("tau-upgrade-resume-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir(&directory).unwrap();
            let file = directory.join("main.db");
            let cache = directory.join("changes");
            let (original, scope) = fixture(true);
            let (_, image) = replica_commit::snapshot(&original).unwrap();
            std::fs::write(&file, image).unwrap();
            drop(original);
            let db = Connection::open(&file).unwrap();
            db.execute_batch("PRAGMA journal_mode=WAL;PRAGMA foreign_keys=ON")
                .unwrap();
            let input = request(&db, scope.clone());
            let bytes = STANDARD.decode(&input.bytes).unwrap();
            let sha256 = format!("{:x}", Sha256::digest(&bytes));
            let open = serde_json::from_value(json!({"command":"open","scope":scope,"expected":input.expected,"bytes":bytes.len(),"sha256":sha256,"target":{"kind":"upgrade","plan":{"next":input.next,"profile":input.profile,"witness":input.witness}}})).unwrap();
            let opened = transfer::execute(&db, open, &cache).unwrap();
            let id = opened["id"].as_str().unwrap();
            let write = serde_json::from_value(
                json!({"command":"write","scope":scope,"id":id,"offset":0,"bytes":input.bytes}),
            )
            .unwrap();
            transfer::execute(&db, write, &cache).unwrap();
            let before = material(&db);
            unsafe {
                ffi::sqlite3_set_authorizer(
                    db.handle(),
                    Some(deny_written_commit),
                    db.handle().cast(),
                );
            }
            let commit =
                serde_json::from_value(json!({"command":"commit","scope":scope,"id":id})).unwrap();
            let error = transfer::execute(&db, commit, &cache).unwrap_err();
            assert!(error.contains("not authorized"), "{error}");
            unsafe {
                ffi::sqlite3_set_authorizer(db.handle(), None, std::ptr::null_mut());
            }
            assert_eq!(material(&db), before);
            assert!(!has_new_column(&db));
            transfer::release(&scope, Some(id)).unwrap();
            let manifest = std::fs::read_dir(&cache)
                .unwrap()
                .map(|entry| entry.unwrap().path())
                .find(|path| path.extension().is_some_and(|ext| ext == "json"))
                .expect("failed commit must retain its sealed upgrade");
            let binary = manifest.with_extension("bin");
            assert_eq!(std::fs::read(&binary).unwrap(), bytes);
            drop(db);
            let db = Connection::open(&file).unwrap();
            db.execute_batch("PRAGMA foreign_keys=ON").unwrap();
            assert_ne!(replica_commit::token(&db).unwrap(), input.expected);
            if fault == "source" {
                db.execute("UPDATE home_panel_layout SET sort=sort+1", [])
                    .unwrap();
            } else if fault == "stream" {
                let mut damaged = bytes.clone();
                damaged[0] ^= 1;
                std::fs::write(&binary, damaged).unwrap();
            } else if fault == "manifest" {
                let mut value: Value =
                    serde_json::from_slice(&std::fs::read(&manifest).unwrap()).unwrap();
                value["material"]["plan"]["witness"] = json!("damaged");
                std::fs::write(&manifest, serde_json::to_vec(&value).unwrap()).unwrap();
            } else if matches!(fault, "revision" | "ambiguous" | "invalid_plan") {
                let mut value: Value =
                    serde_json::from_slice(&std::fs::read(&manifest).unwrap()).unwrap();
                if fault == "revision" {
                    value["material"]["schemaRevision"] =
                        json!(migrator::main_schema_version() + 1);
                } else {
                    if fault == "invalid_plan" {
                        value["material"]["plan"]["profile"]["hash"] = json!("invalid");
                    }
                    value["material"]["plan"]["protocolEpoch"] = json!(1);
                }
                value["sha256"] =
                    json!(super::super::replica_json::canonical_hash(&value["material"]).unwrap());
                let target = if fault != "ambiguous" {
                    manifest.clone()
                } else {
                    let target = cache.join(format!("upgrade-{}.json", uuid::Uuid::new_v4()));
                    std::fs::copy(&binary, target.with_extension("bin")).unwrap();
                    target
                };
                std::fs::write(target, serde_json::to_vec(&value).unwrap()).unwrap();
            }
            let mut candidate = scope.clone();
            if fault == "scope" {
                candidate.configuration.actor = "another device".into();
            }
            let preserved_checkpoint: String = db
                .query_row("SELECT hex(checkpoint) FROM replica_state", [], |r| {
                    r.get(0)
                })
                .unwrap();
            let preserved_baseline: String = db
                .query_row("SELECT hex(baseline) FROM replica_rows", [], |r| r.get(0))
                .unwrap();
            let retained = material(&db);
            let resumed = transfer::resume_upgrade(&db, &candidate, &cache).unwrap();
            if fault == "none" {
                assert!(resumed.is_some());
                assert!(has_new_column(&db));
                capture::verify_configuration(&db, &input.next).unwrap();
                assert!(!manifest.exists() && !binary.exists());
                assert_eq!(std::fs::read_dir(&cache).unwrap().count(), 0);
                assert_eq!(db.query_row("SELECT hex(checkpoint)||':'||hex(payload) FROM replica_state CROSS JOIN replica_events",[],|row|row.get::<_,String>(0)).unwrap(),format!("{preserved_checkpoint}:00FFCAFEBABE"));
                assert_eq!(
                    db.query_row("SELECT event_id FROM replica_outbox", [], |row| row
                        .get::<_, String>(0))
                        .unwrap(),
                    "unconfirmed"
                );
                assert_eq!(
                    db.query_row("SELECT hex(baseline) FROM replica_rows", [], |row| row
                        .get::<_, String>(
                        0
                    ))
                    .unwrap(),
                    preserved_baseline
                );
            } else {
                assert!(
                    resumed.is_none(),
                    "{fault} must not install a cached upgrade"
                );
                assert_eq!(material(&db), retained);
                assert!(!has_new_column(&db));
                assert_eq!(manifest.exists(), fault != "invalid_plan");
                assert_eq!(binary.exists(), fault != "invalid_plan");
            }
            assert_eq!(
                db.pragma_query_value(None, "integrity_check", |row| row.get::<_, String>(0))
                    .unwrap(),
                "ok"
            );
            drop(db);
            std::fs::remove_dir_all(directory).unwrap();
        }
    }
    #[test]
    fn additive_unknown_materialization_is_atomic_and_never_rewrites_original_packets() {
        let (db, scope) = fixture(true);
        let mut input = request(&db, scope);
        let (plan, _) = fixture(false);
        let version: Value = serde_json::from_str(include_str!(
            "../../../../../packages/db-schema/schema/replication-version.json"
        ))
        .unwrap();
        let epoch = version["protocolEpoch"].as_u64().unwrap();
        let definition = json!({"version":1,"tables":[{"name":"home_panel_layout","primaryKey":["panel_id"],"columns":[{"name":"panel_id"},{"name":"sort"},{"name":"hidden"},{"name":"update_time"}],"fields":[{"id":"hidden","columns":["hidden"]}]}]});
        input.witness = super::super::replica_json::canonical_bytes(&definition)
            .map(|b| String::from_utf8(b).unwrap())
            .unwrap();
        input.next.profile_hash = format!("{:x}", Sha256::digest(input.witness.as_bytes()));
        input.profile = definition;
        input.profile["hash"] = json!(input.next.profile_hash);
        let field = json!({"kind":"values","values":[{"kind":"integer","value":"1"}]});
        let remote = json!({"id":"remote#1","source":"source","epoch":"epoch","protocol":1,"profile":input.next.profile_hash,"mutations":[{"kind":"update","row":{"table":"home_panel_layout","key":"global","birth":"birth"},"fields":{"hidden":field}}]});
        for connection in [&db, &plan] {
            connection
                .execute(
                    "INSERT INTO replica_schema_versions VALUES(?1,?2,52,x'CAFE')",
                    params![input.next.profile_hash, epoch],
                )
                .unwrap();
            connection
                .execute(
                    "INSERT INTO replica_events VALUES('remote#1','remote',1,1,?1,0)",
                    [super::super::replica_json::canonical_bytes(&remote).unwrap()],
                )
                .unwrap();
            connection
                .execute(
                    "INSERT INTO replica_applications VALUES('remote#1','applied','{}')",
                    [],
                )
                .unwrap();
            connection.execute("INSERT INTO replica_unknown_state VALUES('home_panel_layout','global','birth','hidden','remote#1',?1,?2)",params![input.next.profile_hash,super::super::replica_json::canonical_bytes(&field).unwrap()]).unwrap();
            let partial = json!({"kind":"update","row":{"table":"home_panel_layout","key":"global","birth":"birth"},"fields":{"hidden":field,"future":field}});
            let packet = json!({"protocol":1,"source":"source","epoch":"epoch","id":"remote#2","profile":input.next.profile_hash,"mutations":[partial]});
            connection
                .execute(
                    "INSERT INTO replica_events VALUES('remote#2','remote',2,2,?1,0)",
                    [super::super::replica_json::canonical_bytes(&packet).unwrap()],
                )
                .unwrap();
            connection
                .execute(
                    "INSERT INTO replica_applications VALUES('remote#2','applied','{}')",
                    [],
                )
                .unwrap();
            connection.execute("INSERT INTO replica_unknown_state VALUES('home_panel_layout','global','birth','*','remote#2',?1,?2)",params![input.next.profile_hash,super::super::replica_json::canonical_bytes(&partial).unwrap()]).unwrap();
        }
        let mut session = Session::new(&plan).unwrap();
        for table in [
            "replica_state",
            "replica_rows",
            "replica_unknown_state",
            "home_panel_layout",
        ] {
            session.attach(Some(table)).unwrap();
        }
        plan.execute(
            "UPDATE replica_state SET profile_hash=?1,revision=revision+1",
            [&input.next.profile_hash],
        )
        .unwrap();
        plan.execute_batch("UPDATE home_panel_layout SET hidden=1;DELETE FROM replica_unknown_state WHERE field_id='hidden'").unwrap();
        // Current TR input is a typed fixture; the expected physical hidden value remains hand-written.
        plan.execute("UPDATE replica_rows SET materialized=X'545201003333317c39789c63606234e0484a2c4ecdc9cc4b653460c9cccb2c6134642b4acdcd2f496534e48030940d1918d93232535252f31819188188810100b0cd0dbd'", []).unwrap();
        let mut bytes = Vec::new();
        session.changeset_strm(&mut bytes).unwrap();
        input.bytes = STANDARD.encode(bytes);
        input.expected = replica_commit::token(&db).unwrap();
        let preserved_baseline: String = db
            .query_row("SELECT hex(baseline) FROM replica_rows", [], |r| r.get(0))
            .unwrap();
        let original = material(&db);
        let install = |input: &UpgradeCommit| {
            let bytes = STANDARD.decode(&input.bytes).unwrap();
            let hash = format!("{:x}", Sha256::digest(&bytes));
            let mut reader = std::io::Cursor::new(bytes);
            let size = reader.get_ref().len() as u64;
            let mut changes =
                replica_native::ChangesetSource::new(&mut reader, size, &hash).unwrap();
            commit_stream(
                &db,
                &input.scope,
                &input.expected,
                &UpgradePlan {
                    protocol_epoch: input.protocol_epoch,
                    layout: input.layout.clone(),

                    next: input.next.clone(),
                    profile: input.profile.clone(),
                    witness: input.witness.clone(),
                },
                &mut changes,
            )
        };
        assert!(install(&input)
            .unwrap_err()
            .contains("REPLICA_UPGRADE_INVALID"));
        input.protocol_epoch = Some(epoch + 1);
        assert!(install(&input)
            .unwrap_err()
            .contains("REPLICA_UPGRADE_INVALID"));
        assert_eq!(material(&db), original);
        input.protocol_epoch = Some(epoch);
        let valid = input.bytes.clone();
        for (change, undo) in [
            (
                "UPDATE home_panel_layout SET hidden=7",
                "UPDATE home_panel_layout SET hidden=1",
            ),
            (
                "UPDATE home_panel_layout SET hidden=0",
                "UPDATE home_panel_layout SET hidden=1",
            ),
            (
                "INSERT INTO home_panel_layout VALUES('sibling',0,1,1)",
                "DELETE FROM home_panel_layout WHERE panel_id='sibling'",
            ),
            (
                "UPDATE home_panel_layout SET sort=sort+1",
                "UPDATE home_panel_layout SET sort=sort-1",
            ),
        ] {
            plan.execute_batch(change).unwrap();
            let mut unrelated = Vec::new();
            session.changeset_strm(&mut unrelated).unwrap();
            input.bytes = STANDARD.encode(unrelated);
            input.expected = replica_commit::token(&db).unwrap();
            assert!(install(&input)
                .unwrap_err()
                .contains("REPLICA_UPGRADE_INVALID"));
            assert_eq!(material(&db), original);
            plan.execute_batch(undo).unwrap();
        }
        plan.execute("DELETE FROM replica_unknown_state WHERE field_id='*'", [])
            .unwrap();
        let mut truncated = Vec::new();
        session.changeset_strm(&mut truncated).unwrap();
        input.bytes = STANDARD.encode(truncated);
        input.expected = replica_commit::token(&db).unwrap();
        assert!(install(&input)
            .unwrap_err()
            .contains("REPLICA_UPGRADE_INVALID"));
        input.bytes = valid;
        input.expected = replica_commit::token(&db).unwrap();
        unsafe {
            ffi::sqlite3_set_authorizer(db.handle(), Some(deny_commit), std::ptr::null_mut());
        }
        let error = install(&input).unwrap_err();
        assert!(error.contains("not authorized"), "{error}");
        unsafe {
            ffi::sqlite3_set_authorizer(db.handle(), None, std::ptr::null_mut());
        }
        assert_eq!(material(&db), original);
        assert_eq!(
            db.query_row(
                "SELECT count(*) FROM replica_unknown_state WHERE field_id='hidden'",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            1
        );
        assert!(!has_new_column(&db));
        input.expected = replica_commit::token(&db).unwrap();
        install(&input).unwrap();
        assert!(has_new_column(&db));
        assert_eq!(
            db.query_row(
                "SELECT count(*) FROM replica_unknown_state WHERE field_id='*'",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            1
        );
        assert_eq!(
            db.query_row("SELECT hidden FROM home_panel_layout", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert_eq!(
            db.query_row(
                "SELECT count(*) FROM replica_unknown_state WHERE field_id='hidden'",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            0
        );
        assert_eq!(
            db.query_row("SELECT hex(baseline) FROM replica_rows", [], |row| row
                .get::<_, String>(
                0
            ))
            .unwrap(),
            preserved_baseline
        );
        assert_eq!(
            db.query_row(
                "SELECT hex(payload) FROM replica_events WHERE id='unconfirmed'",
                [],
                |row| row.get::<_, String>(0)
            )
            .unwrap(),
            "00FFCAFEBABE"
        );
        assert_eq!(
            db.query_row("SELECT event_id FROM replica_outbox", [], |row| row
                .get::<_, String>(0))
                .unwrap(),
            "unconfirmed"
        );
        capture::verify_configuration(&db, &input.next).unwrap();
    }
    #[test]
    fn queued_capture_is_preserved_before_any_schema_upgrade() {
        let (db, scope) = fixture(true);
        assert!(required(&db).unwrap());
        let tx = capture::transaction(&db).unwrap();
        tx.execute("UPDATE home_panel_layout SET sort=sort+1", [])
            .unwrap();
        tx.commit().unwrap();
        let original = material(&db);
        assert!(preview(&db, &scope)
            .unwrap_err()
            .contains("REPLICA_CAPTURE_PENDING"));
        assert!(commit(&db, &request(&db, scope))
            .unwrap_err()
            .contains("REPLICA_CAPTURE_PENDING"));
        assert_eq!(material(&db), original);
        assert!(!has_new_column(&db));
    }
    #[test]
    fn local_upgrade_does_not_lose_edits_when_installing_or_retrying_after_reopen() {
        let directory = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir(&directory).unwrap();
        let file = directory.join("main.db");
        let (original, scope) = fixture(true);
        std::fs::write(&file, replica_commit::snapshot(&original).unwrap().1).unwrap();
        let open = || {
            let db = Connection::open(&file).unwrap();
            db.execute_batch("PRAGMA journal_mode=WAL;PRAGMA foreign_keys=ON")
                .unwrap();
            db
        };
        let edit = |db: &Connection| {
            let tx = capture::transaction(db).unwrap();
            tx.execute(
                "UPDATE home_panel_layout SET sort=sort+1 WHERE panel_id='original'",
                [],
            )
            .unwrap();
            tx.commit().unwrap();
        };
        let db = open();
        pending::begin(&db, &scope, vec![], &json!({})).unwrap();
        assert!(has_new_column(&db));
        assert!(!required(&db).unwrap());
        let broken = db.unchecked_transaction().unwrap();
        broken
            .execute("DELETE FROM replica_capture_state", [])
            .unwrap();
        assert!(required(&broken)
            .unwrap_err()
            .contains("REPLICA_CAPTURE_STOPPED"));
        broken.rollback().unwrap();
        assert!(super::super::replica_exchange::validate_state(&db, &scope)
            .unwrap_err()
            .contains("REPLICA_UPGRADE_PENDING"));
        edit(&db);
        let stale = request(&db, scope.clone());
        drop(db);
        let mut db = open();
        assert!(commit(&db, &stale)
            .unwrap_err()
            .contains("REPLICA_UPGRADE_STALE"));
        assert!(pending::read(&db).unwrap().is_some());
        let failed = request(&db, scope.clone());
        db.commit_hook(Some(|| true)).unwrap();
        assert!(commit(&db, &failed).is_err());
        db.commit_hook(None::<fn() -> bool>).unwrap();
        assert!(pending::read(&db).unwrap().is_some());
        let input = request(&db, scope.clone());
        edit(&db);
        let queue = || {
            db.prepare(
                "SELECT transaction_id,payload_hash FROM replica_capture_batches ORDER BY id",
            )
            .unwrap()
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap()
        };
        let before = queue();
        assert_eq!(before.len(), 2);
        commit(&db, &input).unwrap();
        assert!(pending::read(&db).unwrap().is_none());
        assert_eq!(queue(), before);
        assert_eq!(
            db.query_row(
                "SELECT sort FROM home_panel_layout WHERE panel_id='original'",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            9007199254740995
        );
        for receipt in super::super::capture_exchange::capture_heads(&db, 10).unwrap() {
            super::super::capture_exchange::read_batch(&db, &receipt, &input.next).unwrap();
        }
        drop(db);
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn old_queue_uses_original_layout_and_rejects_damaged_copy_before_acknowledgement() {
        let directory = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir(&directory).unwrap();
        let file = directory.join("main.db");
        let (original, scope) = fixture(true);
        std::fs::write(&file, replica_commit::snapshot(&original).unwrap().1).unwrap();
        let db = Connection::open(&file).unwrap();
        db.execute_batch("PRAGMA journal_mode=WAL;PRAGMA foreign_keys=ON")
            .unwrap();
        let edit = |db: &Connection| {
            let tx = capture::transaction(db).unwrap();
            tx.execute("UPDATE home_panel_layout SET hidden=1-hidden", [])
                .unwrap();
            tx.commit().unwrap();
        };
        edit(&db);
        edit(&db);
        let interrupted = replica_commit::snapshot(&db).unwrap().1;
        pending::begin(&db, &scope, vec![], &json!({})).unwrap();
        let orphan = pending::read(&db)
            .unwrap()
            .unwrap()
            .original_file(&db)
            .unwrap();
        let foreign = directory.join(format!(".replica-original-{}.db", uuid::Uuid::new_v4()));
        std::fs::write(&foreign, b"unowned").unwrap();
        // 模拟副本已写完而主库的结构事务尚未提交时强退。
        drop(db);
        std::fs::write(&file, interrupted).unwrap();
        let db = Connection::open(&file).unwrap();
        db.execute_batch("PRAGMA journal_mode=WAL;PRAGMA foreign_keys=ON")
            .unwrap();
        pending::begin(&db, &scope, vec![], &json!({})).unwrap();
        assert!(!orphan.exists());
        assert_eq!(std::fs::read(&foreign).unwrap(), b"unowned");
        edit(&db);
        let saved = pending::read(&db).unwrap().unwrap();
        let file = saved.original_file(&db).unwrap();
        let old = Connection::open(&file).unwrap();
        assert!(!has_new_column(&old));
        assert_eq!(capture::pending_for_test(&old), 2);
        let heads = super::super::capture_exchange::capture_heads(&db, 3).unwrap();
        let tx = db.unchecked_transaction().unwrap();
        super::super::capture_exchange::confirm(&tx, &scope, &heads[..1], false).unwrap();
        tx.execute("UPDATE replica_state SET revision=revision+1", [])
            .unwrap();
        tx.commit().unwrap();
        let plan = directory.join("old-queue.db");
        std::fs::copy(&file, &plan).unwrap();
        saved.refresh_queue(&db, &plan).unwrap();
        let refreshed = Connection::open(&plan).unwrap();
        assert_eq!(capture::pending_for_test(&refreshed), 1);
        let remaining = super::super::capture_exchange::capture_heads(&refreshed, 2).unwrap();
        assert_eq!(remaining[0].transaction_id, heads[1].transaction_id);
        let revision = |db: &Connection| {
            db.query_row("SELECT revision FROM replica_state", [], |r| {
                r.get::<_, i64>(0)
            })
            .unwrap()
        };
        assert_eq!(revision(&refreshed), revision(&db));
        assert_ne!(revision(&old), revision(&db));
        drop(refreshed);
        assert!(ready(&db, &scope)
            .unwrap_err()
            .contains("REPLICA_CAPTURE_PENDING"));
        drop(old);
        std::fs::write(&file, b"truncated").unwrap();
        assert!(saved.original_file(&db).is_err());
        assert_eq!(capture::pending_for_test(&db), 2);
        assert!(has_new_column(&db));
        drop(db);
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn takeover_allows_only_local_columns_of_a_fact_row() {
        let (db, scope) =
            fixture_with_tables(true, vec!["home_panel_layout".into(), "pdfs".into()]);
        db.execute_batch("INSERT INTO pdfs(id,create_time,update_time,is_local,title) VALUES(1,1,1,0,'original')").unwrap();
        let marker = json!({"id":uuid::Uuid::new_v4().to_string(),"revision":45,"through":0,
            "original":scope.configuration,"tables":scope.configuration.tables,"archive":null});
        migrator::set_meta(&db, "replica:mobile-pending-upgrade", &marker.to_string()).unwrap();
        db.execute_batch("CREATE TEMP TRIGGER backfill AFTER INSERT ON main.schema_meta WHEN NEW.key='main_schema_hash' BEGIN UPDATE pdfs SET page_count=12,title='changed'; END").unwrap();
        assert!(pending::begin(&db, &scope, vec![], &json!({}))
            .unwrap_err()
            .contains("REPLICA_UPGRADE_STALE"));
        assert!(db
            .query_row(
                "SELECT title='original' AND page_count IS NULL FROM pdfs WHERE id=1",
                [],
                |r| r.get::<_, bool>(0)
            )
            .unwrap());
        db.execute_batch("DROP TRIGGER backfill;CREATE TEMP TRIGGER backfill AFTER INSERT ON main.schema_meta WHEN NEW.key='main_schema_hash' BEGIN UPDATE pdfs SET page_count=12; END").unwrap();
        pending::begin(&db, &scope, vec![], &json!({})).unwrap();
        assert_eq!(
            db.query_row("SELECT page_count FROM pdfs WHERE id=1", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            12
        );
    }

    #[test]
    fn pending_upgrade_keeps_partial_prefix_and_captures_after_another_migration() {
        let (db, scope) = fixture(true);
        let edit = |db: &Connection| {
            let tx = capture::transaction(db).unwrap();
            tx.execute("UPDATE home_panel_layout SET hidden=1-hidden", [])
                .unwrap();
            tx.commit()
        };
        edit(&db).unwrap();
        edit(&db).unwrap();
        let key = "replica:mobile-pending-upgrade";
        let marker=json!({"id":uuid::Uuid::new_v4().to_string(),"revision":45,"through":2,
            "original":scope.configuration,"tables":scope.configuration.tables,"archive":"b".repeat(64)}).to_string();
        db.execute(
            "INSERT INTO schema_meta VALUES(?1,?2,1)",
            params![key, marker],
        )
        .unwrap();
        // 模拟旧客户端已确认第一笔，第二笔仍依赖旧副本，第三笔来自中间版本。
        db.execute("DELETE FROM replica_capture_batches WHERE id=1", [])
            .unwrap();
        edit(&db).unwrap();
        let original = material(&db);
        db.execute_batch("CREATE TEMP TRIGGER reject_takeover BEFORE UPDATE ON main.schema_meta WHEN OLD.key='replica:mobile-pending-upgrade' BEGIN SELECT RAISE(ABORT,'takeover fault');END").unwrap();
        assert!(pending::begin(&db, &scope, vec![], &json!({}))
            .unwrap_err()
            .contains("takeover fault"));
        assert_eq!(material(&db), original);
        assert!(!has_new_column(&db));
        db.execute_batch("DROP TRIGGER reject_takeover").unwrap();
        pending::begin(&db, &scope, vec![], &json!({})).unwrap();
        assert!(has_new_column(&db));
        assert!(!required(&db).unwrap());
        let boundary = pending::read(&db).unwrap().unwrap();
        let id = boundary.layout.unwrap();
        let value = migrator::get_meta(&db, &format!("replica:capture-layout:{id}"))
            .unwrap()
            .unwrap();
        let saved: Value = serde_json::from_str(&value).unwrap();
        assert_eq!(saved["marker"], marker);
        assert_eq!(saved["first"]["id"], "2");
        assert_eq!(saved["last"]["id"], "3");
        pending::begin(&db, &scope, vec![], &json!({})).unwrap();
        let before = material(&db);
        db.execute_batch("CREATE TEMP TRIGGER reject_cursor BEFORE UPDATE ON main.replica_capture_state BEGIN SELECT RAISE(ABORT,'cursor fault');END").unwrap();
        assert!(edit(&db).unwrap_err().to_string().contains("cursor fault"));
        assert_eq!(before, material(&db));
        db.execute_batch("DROP TRIGGER reject_cursor").unwrap();
        edit(&db).unwrap();
        let raw: String = db
            .query_row(
                "SELECT configuration FROM replica_capture_batches ORDER BY id DESC LIMIT 1",
                [],
                |r| r.get(0),
            )
            .unwrap();
        let config: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(config["writeLayout"]["id"], id);
        assert_eq!(config["writeLayout"]["last"], "3");
        let frozen = material(&db);
        let tampered = db.unchecked_transaction().unwrap();
        tampered
            .execute(
                "UPDATE schema_meta SET value=json_remove(value,'$.layout') WHERE key=?1",
                [key],
            )
            .unwrap();
        assert!(required(&tampered).is_err());
        tampered.rollback().unwrap();
        let heads = super::super::capture_exchange::capture_heads(&db, 1).unwrap();
        assert!(super::super::capture_exchange::confirm(&db, &scope, &heads, false).is_err());
        assert!(ready(&db, &scope).is_err());
        assert_eq!(frozen, material(&db));
        assert_eq!(capture::pending_for_test(&db), 3);
    }

    #[test]
    fn disk_replay_requires_contiguous_current_generation_and_does_not_acknowledge_edits() {
        let (db, scope) = fixture(true);
        let marker = json!({"id":uuid::Uuid::new_v4().to_string(),"revision":45,"through":0,
            "original":scope.configuration,"tables":scope.configuration.tables,"archive":null});
        migrator::set_meta(&db, "replica:mobile-pending-upgrade", &marker.to_string()).unwrap();
        pending::begin(&db, &scope, vec![], &json!({})).unwrap();
        let writer = pending::read(&db).unwrap().unwrap().layout.unwrap();
        let eligible = || capture::layout::replay_window(&db, &writer, &scope.configuration, 45);
        assert!(eligible().unwrap().is_none());
        // 批次号可能跳号，队首之前的任意编号不能冒充冻结时的确认位置。
        db.execute(
            "INSERT INTO sqlite_sequence(name,seq) VALUES('replica_capture_batches',7)",
            [],
        )
        .unwrap();
        let columns: String = db
            .query_row(
                "SELECT json_group_array(json_object('name',name,'type',type,'primaryKey',pk)) FROM pragma_table_info('home_panel_layout')",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let profile = json!({"definition":{"catalog":[{
            "name":"home_panel_layout","columns":serde_json::from_str::<Value>(&columns).unwrap()
        }]}});
        let admit = |through: &str| {
            let window = serde_json::from_value(json!({
                "writer":writer,"segment":writer,"through":through,
                "revision":migrator::main_schema_version()
            }))
            .unwrap();
            capture::layout::admit(&db, &writer, &window, &scope.configuration, &profile)
        };
        for _ in 0..2 {
            let tx = capture::transaction(&db).unwrap();
            tx.execute("UPDATE home_panel_layout SET hidden=1-hidden", [])
                .unwrap();
            tx.commit().unwrap();
        }
        let saved = material(&db);
        assert!(eligible().unwrap().is_some());
        assert!(admit("0").unwrap().is_some());
        assert!(matches!(admit("1"), Err(error) if error.contains("REPLICA_UPGRADE_STALE")));
        assert_eq!(material(&db), saved);
        for fault in [
            "DELETE FROM replica_capture_batches WHERE id=(SELECT min(id) FROM replica_capture_batches)",
            "UPDATE replica_capture_batches SET transaction_id='changed' WHERE id=(SELECT max(id) FROM replica_capture_batches)"
        ] {
            let tx=db.unchecked_transaction().unwrap();
            tx.execute(fault,[]).unwrap();
            assert!(!matches!(eligible(),Ok(Some(_))));
            assert!(matches!(admit("0"), Err(error) if error.contains("REPLICA_UPGRADE_STALE")));
            tx.rollback().unwrap();
        }
        assert_eq!(material(&db), saved);
    }

    unsafe extern "C" fn deny_commit(
        _: *mut c_void,
        action: c_int,
        first: *const c_char,
        _: *const c_char,
        _: *const c_char,
        _: *const c_char,
    ) -> c_int {
        if action == ffi::SQLITE_TRANSACTION
            && !first.is_null()
            && CStr::from_ptr(first).to_bytes() == b"COMMIT"
        {
            ffi::SQLITE_DENY
        } else {
            ffi::SQLITE_OK
        }
    }
    #[test]
    fn schema_metadata_and_capture_switch_commit_together_and_retry_after_real_commit_failure() {
        for streamed in [false, true] {
            let install = |db: &Connection, input: &UpgradeCommit| {
                if !streamed {
                    return commit(db, input);
                }
                let bytes = STANDARD.decode(&input.bytes).unwrap();
                let hash = format!("{:x}", Sha256::digest(&bytes));
                let mut reader = std::io::Cursor::new(bytes);
                let length = reader.get_ref().len() as u64;
                let mut changes =
                    replica_native::ChangesetSource::new(&mut reader, length, &hash).unwrap();
                commit_stream(
                    db,
                    &input.scope,
                    &input.expected,
                    &UpgradePlan {
                        protocol_epoch: None,
                        layout: None,

                        next: input.next.clone(),
                        profile: input.profile.clone(),
                        witness: input.witness.clone(),
                    },
                    &mut changes,
                )
            };

            let (db, scope) = fixture(true);
            let preserved_checkpoint: String = db
                .query_row("SELECT hex(checkpoint) FROM replica_state", [], |r| {
                    r.get(0)
                })
                .unwrap();
            let preserved_baseline: String = db
                .query_row("SELECT hex(baseline) FROM replica_rows", [], |r| r.get(0))
                .unwrap();
            let original = material(&db);
            let prepared = preview(&db, &scope).unwrap();
            assert!(prepared["image"]
                .as_str()
                .is_some_and(|image| !image.is_empty()));
            assert_eq!(material(&db), original);
            assert!(!has_new_column(&db));
            let mut input = request(&db, scope.clone());
            unsafe {
                ffi::sqlite3_set_authorizer(db.handle(), Some(deny_commit), std::ptr::null_mut());
            }
            assert!(install(&db, &input).unwrap_err().contains("not authorized"));
            unsafe {
                ffi::sqlite3_set_authorizer(db.handle(), None, std::ptr::null_mut());
            }
            assert_eq!(material(&db), original);
            assert!(!has_new_column(&db));
            input.expected = replica_commit::token(&db).unwrap();
            db.execute_batch("CREATE TEMP TRIGGER reject_capture_upgrade BEFORE UPDATE ON replica_capture_state BEGIN SELECT RAISE(ABORT,'capture-upgrade-fault');END").unwrap();
            assert!(install(&db, &input)
                .unwrap_err()
                .contains("capture-upgrade-fault"));
            assert_eq!(material(&db), original);
            assert!(!has_new_column(&db));
            db.execute_batch("DROP TRIGGER reject_capture_upgrade")
                .unwrap();
            input.expected = replica_commit::token(&db).unwrap();
            install(&db, &input).unwrap();
            assert!(has_new_column(&db));
            capture::verify_configuration(&db, &input.next).unwrap();
            // 仅SQL注释改变也会更新主库指纹，复制规则与原事件不应因此重写。
            db.execute(
                "UPDATE schema_meta SET value='previous-comments' WHERE key='main_schema_hash'",
                [],
            )
            .unwrap();
            assert!(required(&db).unwrap());
            // 同结构版本新增本机控制表也须经原队列保全与原子升级，不能绕开SQL指纹。
            db.execute(
                "INSERT INTO replica_resource_gc_fences VALUES(?1,x'FF')",
                [[7u8; 32].as_slice()],
            )
            .unwrap();
            db.execute_batch("DROP TABLE replica_resource_gc_releases;UPDATE replica_capture_state SET schema_cookie=(SELECT schema_version FROM pragma_schema_version)")
                .unwrap();
            let before_refresh = material(&db);
            let mut refresh = request(
                &db,
                CaptureScope {
                    database: input.scope.database.clone(),
                    configuration: input.next.clone(),
                },
            );
            refresh.bytes.clear();
            unsafe {
                ffi::sqlite3_set_authorizer(db.handle(), Some(deny_commit), std::ptr::null_mut());
            }
            assert!(install(&db, &refresh)
                .unwrap_err()
                .contains("not authorized"));
            unsafe {
                ffi::sqlite3_set_authorizer(db.handle(), None, std::ptr::null_mut());
            }
            assert_eq!(material(&db), before_refresh);
            assert!(!db
                .table_exists(None, "replica_resource_gc_releases")
                .unwrap());
            assert_eq!(
                db.query_row(
                    "SELECT hex(plan) FROM replica_resource_gc_fences",
                    [],
                    |row| row.get::<_, String>(0)
                )
                .unwrap(),
                "FF"
            );
            refresh.expected = replica_commit::token(&db).unwrap();
            install(&db, &refresh).unwrap();
            assert!(db.table_exists(None, "replica_resource_gc_fences").unwrap());
            assert!(db.table_exists(None, "replica_reference_targets").unwrap());
            assert!(db
                .table_exists(None, "replica_resource_gc_releases")
                .unwrap());
            assert_eq!(
                db.query_row(
                    include_str!(
                        "../../../../../packages/db-schema/schema/replica-resource-gc-held.sql"
                    ),
                    [],
                    |row| row.get::<_, bool>(0)
                )
                .unwrap(),
                true
            );
            assert!(!migrator::needs_main_initialization(&db).unwrap());
            assert!(!required(&db).unwrap());
            capture::verify_configuration(&db, &input.next).unwrap();
            assert_eq!(db.query_row("SELECT hex(checkpoint)||':'||next_sequence||':'||hex(payload) FROM replica_state CROSS JOIN replica_events",[],|row|row.get::<_,String>(0)).unwrap(),format!("{preserved_checkpoint}:1:00FFCAFEBABE"));
            assert_eq!(
                db.query_row("SELECT hex(baseline) FROM replica_rows", [], |row| row
                    .get::<_, String>(
                    0
                ))
                .unwrap(),
                preserved_baseline
            );
            let tx = capture::transaction(&db).unwrap();
            tx.execute("UPDATE home_panel_layout SET sort=sort+1", [])
                .unwrap();
            tx.commit().unwrap();
            let configured: String = db
                .query_row(
                    "SELECT configuration FROM replica_capture_batches",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(
                serde_json::from_str::<capture::CaptureConfiguration>(&configured).unwrap(),
                input.next
            );
        }
    }

    #[test]
    fn metadata_upgrade_rejects_inbox_rows_even_when_the_business_write_was_filtered() {
        let (db, scope) = fixture(true);
        let (plan, _) = fixture(false);
        let input = request(&db, scope);
        let mut session = Session::new(&plan).unwrap();
        session.attach(Some("replica_rows")).unwrap();
        plan.execute("INSERT INTO replica_rows(materialized) SELECT materialized FROM replica_rows WHERE id=1",[]).unwrap();
        let mut bytes = STANDARD.decode(input.bytes).unwrap();
        session.changeset_strm(&mut bytes).unwrap();
        let original = material(&db);
        let digest = format!("{:x}", Sha256::digest(&bytes));
        let size = bytes.len() as u64;
        let mut reader = std::io::Cursor::new(bytes);
        let mut changes = replica_native::ChangesetSource::new(&mut reader, size, &digest).unwrap();
        let result = commit_stream(
            &db,
            &input.scope,
            &input.expected,
            &UpgradePlan {
                protocol_epoch: None,
                layout: None,
                next: input.next,
                profile: input.profile,
                witness: input.witness,
            },
            &mut changes,
        );
        assert!(result.unwrap_err().contains("REPLICA_UPGRADE_INVALID"));
        assert!(!has_new_column(&db));
        assert_eq!(material(&db), original);
    }
    #[test]
    fn upgrade_can_invalidate_but_not_forge_reference_target_coverage() {
        for invalidate in [false, true] {
            let (db, scope) = fixture(true);
            let (plan, _) = fixture(false);
            let seed = |conn: &Connection| {
                conn.execute(
                    "INSERT INTO replica_reference_targets VALUES('home_panel_layout',?1)",
                    [&scope.configuration.profile_hash],
                )
                .unwrap();
            };
            if invalidate {
                seed(&db);
                seed(&plan);
            }
            let mut input = request(&db, scope.clone());
            let original = material(&db);
            let mut session = Session::new(&plan).unwrap();
            session.attach(Some("replica_reference_targets")).unwrap();
            if invalidate {
                plan.execute("DELETE FROM replica_reference_targets", [])
                    .unwrap();
            } else {
                seed(&plan);
            }
            let mut bytes = STANDARD.decode(&input.bytes).unwrap();
            session.changeset_strm(&mut bytes).unwrap();
            input.bytes = STANDARD.encode(bytes);
            let result = commit(&db, &input);
            if invalidate {
                result.unwrap();
            } else {
                assert!(result.unwrap_err().contains("REPLICA_UPGRADE_INVALID"));
                assert_eq!(material(&db), original);
            }
            assert_eq!(has_new_column(&db), invalidate);
            assert_eq!(
                db.query_row(
                    "SELECT count(*) FROM replica_reference_targets",
                    [],
                    |row| row.get::<_, i64>(0)
                )
                .unwrap(),
                0
            );
        }
    }

    #[test]
    fn stale_plans_and_attempts_to_rewrite_original_events_are_rejected() {
        let (db, scope) = fixture(true);
        let mut input = request(&db, scope);
        db.execute_batch("UPDATE home_panel_layout SET sort=sort+1")
            .unwrap();
        let original = material(&db);
        assert!(commit(&db, &input)
            .unwrap_err()
            .contains("REPLICA_UPGRADE_STALE"));
        assert_eq!(material(&db), original);
        let (plan, _) = fixture(false);
        let mut session = Session::new(&plan).unwrap();
        session.attach(Some("replica_events")).unwrap();
        plan.execute_batch("UPDATE replica_events SET payload=x'FF'")
            .unwrap();
        let mut bytes = Vec::new();
        session.changeset_strm(&mut bytes).unwrap();
        input.bytes = STANDARD.encode(bytes);
        input.expected = replica_commit::token(&db).unwrap();
        assert!(commit(&db, &input)
            .unwrap_err()
            .contains("REPLICA_UPGRADE_INVALID"));
        assert_eq!(material(&db), original);
        assert!(!has_new_column(&db));
    }
}
