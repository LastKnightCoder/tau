//! 捕获恢复仍用原生队首回执。业务差量仅允许重绑契约及使用逐项确认的补件。
use super::{
    capture_exchange::{self, CaptureScope, METADATA},
    capture_isolation::{self, Isolation, Issue},
    content_contracts, replica_commit,
    replica_native::{self, RowChange},
    replica_recovery,
};
use rusqlite::Connection;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashSet},
    path::Path,
};

const INVALID: &str = "REPLICA_CAPTURE_INVALID: 内联资源恢复范围或原文不符，保留原批次";

fn columns(table: &str) -> Result<&'static [&'static str], String> {
    match table {
        "flashcards" | "vl_quiz_item" => Ok(&[
            "prompt",
            "prompt_contracts",
            "detail",
            "detail_contracts",
            "data",
        ]),
        "project" | "database_item" | "vibe_learning_project" => Ok(&["desc", "desc_contracts"]),
        "pdf_annotations" | "ebook_annotations" => Ok(&["notes"]),
        _ => Err(INVALID.into()),
    }
}

fn binding(node: &Value, contract: &Value) -> Result<Vec<String>, String> {
    let (owner, primary, secondary) = match node["type"].as_str() {
        Some("image") => ("tau.image", "url", Some("previewUrl")),
        Some("inline-image") => ("tau.inline-image", "url", None),
        Some("video-screenshot") => ("host.video-screenshot", "url", None),
        Some("audio") => ("tau.audio", "src", None),
        Some("video") => ("tau.video", "src", None),
        Some("file-attachment") => ("host.file-attachment", "filePath", Some("localFilePath")),
        _ => return Err(INVALID.into()),
    };
    if contract["owner"] != owner
        || contract["type"] != node["type"]
        || contract["isVoid"] != true
        || contract["kind"]
            != if owner == "tau.inline-image" {
                "inline"
            } else {
                "block"
            }
        || contract["textFields"] != serde_json::json!([])
    {
        return Err(INVALID.into());
    }
    let paths = match contract["dataVersion"].as_u64() {
        Some(1) => std::iter::once(primary)
            .chain(secondary)
            .collect::<Vec<_>>(),
        Some(2) => vec![],
        Some(3) if secondary.is_some() => vec![secondary.ok_or(INVALID)?],
        Some(4) if secondary.is_some() => vec![primary],
        _ => return Err(INVALID.into()),
    };
    let mut declared = Vec::new();
    for spec in contract["resources"].as_array().ok_or(INVALID)? {
        declared.push(spec["path"].as_str().ok_or(INVALID)?);
        if let Some(preview) = spec.get("preview") {
            declared.push(preview.as_str().ok_or(INVALID)?);
        }
    }
    if paths != declared {
        return Err(INVALID.into());
    }
    Ok(paths.into_iter().map(str::to_owned).collect())
}

fn restore_ids(
    before: &Value,
    after: &mut Value,
    old: &Value,
    new: &Value,
    added: &mut HashSet<String>,
    decisions: &[&Issue],
) -> Result<(), String> {
    let left = before.as_array().ok_or(INVALID)?;
    let right = after.as_array_mut().ok_or(INVALID)?;
    if left.len() != right.len() {
        return Err(INVALID.into());
    }
    for (a, b) in left.iter().zip(right) {
        let mut supplied = Vec::new();
        for item in decisions {
            if a["collabId"] != item.node
                || a["type"] != item.kind
                || a[&item.path] == b[&item.path]
            {
                continue;
            }
            let original = a[&item.path].as_str().ok_or(INVALID)?;
            if format!("{:x}", Sha256::digest(original.as_bytes())) != item.hash
                || b[&item.path].as_str() != item.replacement.as_deref()
            {
                continue;
            }
            supplied.push(&item.path);
        }
        if a["tauContract"] != b["tauContract"] || !supplied.is_empty() {
            let from = a["tauContract"].as_str().ok_or(INVALID)?;
            let to = b["tauContract"].as_str().ok_or(INVALID)?;
            let prior = binding(a, &old[from])?;
            let next = binding(a, &new[to])?;
            if supplied.iter().any(|field| !next.contains(field)) {
                return Err(INVALID.into());
            }
            let mut fixed = !supplied.is_empty();
            for field in prior.iter().chain(next.iter()) {
                let value = &b[field];
                if value.is_null() || value == "" {
                    continue;
                }
                let value = value.as_str().ok_or(INVALID)?;
                let managed = value.starts_with("tau-resource:");
                if next.contains(field) != managed {
                    return Err(INVALID.into());
                }
                if !managed {
                    let url = url::Url::parse(value).map_err(|_| INVALID)?;
                    if !matches!(url.scheme(), "http" | "https")
                        || !url.username().is_empty()
                        || url.password().is_some()
                    {
                        return Err(INVALID.into());
                    }
                }
                fixed |= prior.contains(field) != managed;
            }
            if !fixed {
                return Err(INVALID.into());
            }
            added.remove(to);
            for field in supplied {
                b[field] = a[field].clone()
            }
            b["tauContract"] = a["tauContract"].clone();
        }
        if a["children"].is_array() {
            restore_ids(
                &a["children"],
                &mut b["children"],
                old,
                new,
                added,
                decisions,
            )?;
        }
    }
    Ok(())
}

fn document(
    db: &Connection,
    before: &Value,
    after: &mut Value,
    body: &str,
    dictionary: &str,
    decisions: &[&Issue],
    field: &str,
) -> Result<(), String> {
    if before[body] == after[body] && before[dictionary] == after[dictionary] {
        return Ok(());
    }
    let old = &before[dictionary];
    let new = after[dictionary].take();
    content_contracts::validate_inline(&before[body], old)?;
    content_contracts::validate_inline(&after[body], &new)?;
    crate::library_resources::check_content_references(db, &after[body], &new)?;
    if old
        .as_object()
        .ok_or(INVALID)?
        .iter()
        .any(|(id, v)| new[id] != *v)
    {
        return Err(INVALID.into());
    }
    let mut added = new
        .as_object()
        .ok_or(INVALID)?
        .keys()
        .filter(|id| old.get(*id).is_none())
        .cloned()
        .collect();
    let matching = decisions
        .iter()
        .copied()
        .filter(|item| item.field == field)
        .collect::<Vec<_>>();
    restore_ids(
        &before[body],
        &mut after[body],
        old,
        &new,
        &mut added,
        &matching,
    )?;
    if !added.is_empty() || before[body] != after[body] {
        return Err(INVALID.into());
    }
    after[dictionary] = old.clone();
    Ok(())
}

fn verify_row(db: &Connection, row: &RowChange, decisions: &[Issue]) -> Result<i64, String> {
    let table = row.table();
    let allowed = columns(table)?;
    let id = row.integer_key(0).ok_or(INVALID)?;
    let decisions = decisions
        .iter()
        .filter(|i| i.table == table && i.row == id.to_string() && i.replacement.is_some())
        .collect::<Vec<_>>();
    if row.operation() != "update" || row.primary_key().iter().filter(|key| **key).count() != 1 {
        return Err(INVALID.into());
    }
    let names = db
        .prepare("SELECT name FROM pragma_table_info(?1) ORDER BY cid")
        .map_err(|_| INVALID)?
        .query_map([table], |r| r.get::<_, String>(0))
        .map_err(|_| INVALID)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| INVALID)?;
    if names.len() != row.primary_key().len() || names[0] != "id" {
        return Err(INVALID.into());
    }
    let mut before = serde_json::json!({});
    let mut after = serde_json::json!({});
    for (i, name) in names.iter().enumerate() {
        if !row.changes_column(i) {
            continue;
        }
        if !allowed.contains(&name.as_str()) {
            return Err(INVALID.into());
        }
        let (old, new) = row.changed_text(i).ok_or(INVALID)?;
        before[name] = serde_json::from_str(old).map_err(|_| INVALID)?;
        after[name] = serde_json::from_str(new).map_err(|_| INVALID)?;
    }
    for field in ["prompt", "detail", "desc"] {
        let dict = format!("{field}_contracts");
        if before.get(field).is_some() && before.get(&dict).is_none() {
            let raw: String = db
                .query_row(
                    &format!("SELECT {dict} FROM {table} WHERE id=?"),
                    [id],
                    |r| r.get(0),
                )
                .map_err(|_| INVALID)?;
            before[&dict] = serde_json::from_str(&raw).map_err(|_| INVALID)?;
            after[&dict] = before[&dict].clone();
        }
        document(db, &before, &mut after, field, &dict, &decisions, field)?;
    }
    if let Some(data) = before.get("data") {
        for field in ["answerRich", "explanationRich"] {
            document(
                db,
                data,
                &mut after["data"],
                field,
                &format!("{field}Contracts"),
                &decisions,
                field,
            )?;
        }
    }
    if let Some(notes) = before.get("notes") {
        for (index, (note, updated)) in notes
            .as_array()
            .ok_or(INVALID)?
            .iter()
            .zip(after["notes"].as_array_mut().ok_or(INVALID)?)
            .enumerate()
        {
            document(
                db,
                note,
                updated,
                "note",
                "contracts",
                &decisions,
                &format!("notes.{index}"),
            )?;
        }
    }
    if before != after {
        return Err(INVALID.into());
    }
    Ok(id)
}

pub(super) fn commit(
    db: &Connection,
    root: &Path,
    scope: &CaptureScope,
    expected: &str,
    changes: replica_commit::Changes<'_, '_>,
    digest: &str,
    witness: Option<&str>,
    isolation: Option<&Isolation>,
) -> Result<Option<String>, String> {
    if digest.len() != 64 {
        return Err(INVALID.into());
    }
    if replica_commit::token(db)? != expected {
        return Ok(None);
    }
    super::replica_exchange::validate_identity(db, scope)?;
    let receipts = capture_exchange::capture_heads(db, -1)?;
    if receipts.is_empty() || capture_isolation::digest(&receipts)? != digest {
        return Err(INVALID.into());
    }
    let previous = capture_isolation::read(db)?;
    if let Some(state) = &previous {
        state.check(db, scope)?;
        state.verify_remaining(isolation)?;
    }
    let decisions = previous
        .as_ref()
        .map(|prior| prior.plan.issues.as_slice())
        .unwrap_or_default();
    let held: HashSet<&str> = isolation
        .into_iter()
        .flat_map(|s| s.held.iter().map(String::as_str))
        .collect();
    let mut has_event = false;
    let mut fields = super::replica_field_objects::Install::default();
    let mut affected = HashSet::new();
    let mut prepared = changes.prepare(|row| {
        if row.table() == "replica_events" && row.operation() == "insert" {
            has_event = true
        }
        if METADATA.contains(&row.table()) {
            return fields.inspect(row);
        }
        if !scope
            .configuration
            .tables
            .iter()
            .any(|name| name == row.table())
        {
            return Err(INVALID.into());
        }
        let id = verify_row(db, row, decisions)?;
        if !affected.insert((row.table().to_owned(), id)) {
            return Err(INVALID.into());
        }
        Ok(())
    })?;
    let physical = !affected.is_empty();
    let mut owners = std::collections::HashMap::new();
    let mut pending = HashSet::new();
    let mut released = Vec::new();
    let mut needs_event = false;
    for receipt in &receipts {
        let retained = held.contains(receipt.id.as_str());
        if !retained {
            released.push(receipt.clone())
        }
        let bytes = capture_exchange::read_batch(db, receipt, &scope.configuration)?;
        let mut local_files_only = None;
        replica_native::visit_stream(&mut bytes.as_slice(), |row| {
            // 本机文件索引不产生事件。只按原始批次逐行证明，混合批次不能豁免。
            if !retained && !has_event {
                let local = row.table() == "resource_local_files"
                    && row.primary_key() == [true, false]
                    && row.text_key(0).is_some();
                local_files_only = Some(local_files_only.unwrap_or(true) && local);
            }
            if let Some(id) = row.integer_key(0) {
                let key = (row.table().to_owned(), id);
                if retained {
                    if affected.contains(&key) {
                        return Err(INVALID.into());
                    }
                    pending.insert((receipt.id.clone(), key.0.clone(), id.to_string()));
                } else {
                    affected.remove(&key);
                }
            }
            if !held.is_empty() {
                let key = (
                    row.table().to_owned(),
                    row.primary_key()
                        .iter()
                        .enumerate()
                        .filter(|(_, pk)| **pk)
                        .map(|(index, _)| {
                            row.logical_key(index).ok_or(INVALID).map(|v| v.to_string())
                        })
                        .collect::<Result<Vec<_>, _>>()?,
                );
                if owners
                    .insert(key, retained)
                    .is_some_and(|prior| prior != retained)
                {
                    return Err(INVALID.into());
                }
            }
            Ok(())
        })?;
        if !retained && !has_event && local_files_only != Some(true) {
            needs_event = true;
        }
    }
    if let Some(plan) = isolation {
        if plan.issues.iter().any(|i| {
            !pending.contains(&(i.batch.clone(), i.table.clone(), i.row.clone()))
                || columns(&i.table).is_err()
        }) {
            return Err(INVALID.into());
        }
        if needs_event {
            return Err(INVALID.into());
        }
    }
    if !affected.is_empty() {
        return Err(INVALID.into());
    }
    let proof = fields.preflight(db, &mut prepared)?;
    if replica_commit::token(db)? != expected {
        return Ok(None);
    }
    // 原隔离范围未变、仅追加独立事件时，已有备份和主库中的原始分片仍完整。
    let unchanged = previous
        .as_ref()
        .zip(isolation)
        .is_some_and(|(previous, next)| previous.plan.held == next.held);
    if !unchanged || physical {
        replica_recovery::protect_capture(
            db,
            root,
            scope,
            previous.is_none() && isolation.is_some(),
        )?;
    }
    let mut observed = scope.configuration.tables.clone();
    observed.extend(METADATA.iter().map(|t| t.to_string()));
    prepared.commit(
        db,
        expected,
        &BTreeMap::new(),
        &observed,
        || fields.prepare(db, &scope.configuration),
        || {
            proof.verify(db)?;
            super::replica_field_capture::verify(db, scope, &released, &fields, witness)?;
            capture_exchange::confirm_except(db, scope, &receipts, false, &held)?;
            capture_isolation::finish(db, scope, isolation, previous.as_ref())
        },
    )
}
