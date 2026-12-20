use super::super::{OpenRequest, ReleaseRequest, SnapshotPurpose};
use super::{
    pages, receipt_context, receipt_key, replica_commit, replica_exchange, run, verified,
    verify_file, wal, CaptureScope, CommitReceipt, Install, MainConnection, Receipt, Request,
    INVALID, LIMIT, STALE,
};
use crate::database::replica_json;
use rusqlite::{Connection, Transaction, TransactionBehavior};
use serde_json::{json, Value};
use std::{cell::Cell, path::Path, rc::Rc};

fn context(scope: &CaptureScope, zone: i32) -> Result<String, String> {
    let c = &scope.configuration;
    let day = serde_json::to_string(&json!([scope.database, c.generation, "business-day", zone]))
        .map_err(|_| INVALID)?;
    let version: Value = serde_json::from_str(include_str!(
        "../../../../../packages/db-schema/schema/replication-version.json"
    ))
    .map_err(|_| INVALID)?;
    String::from_utf8(replica_json::canonical_bytes(&json!([
        day, {"source":c.source_id,"epoch":c.epoch,"actor":c.actor}, c.profile_hash,
        version["protocolEpoch"], version["compatibleReadEpochs"], "row-replay-v2"
    ]))?)
    .map_err(|_| INVALID.into())
}

// 回执只由原生沿已核验的旧映像续算，线程不能提供新回执的内容或覆盖范围。
pub(crate) fn upgrade_columns(
    db: &MainConnection,
    directory: &Path,
    old: &CaptureScope,
    next: &CaptureScope,
    expected: &str,
    zone: i32,
    apply: impl FnOnce(&Connection) -> Result<bool, String>,
) -> Result<bool, String> {
    let owner = "nullable-upgrade";
    let original = context(old, zone)?;
    let key = receipt_key(old)?;
    if directory.join(&key).with_extension("blocked").exists() {
        return Ok(false);
    }
    let lease = pages::open(
        db,
        &OpenRequest {
            scope: old.clone(),
            purpose: SnapshotPurpose::Receive,
        },
        owner,
    )?;
    let id = lease["id"].as_str().ok_or(INVALID)?.to_string();
    let checked = run(
        Request {
            scope: old.clone(),
            id: id.clone(),
            expected: expected.into(),
            context: original.clone(),
            save: None,
            partial: false,
            blocked: false,
        },
        owner,
        directory,
        || Ok(db),
    );
    pages::release(&ReleaseRequest {
        scope: old.clone(),
        id: Some(id),
    })?;
    let checked = checked?;
    if checked["status"] != "hit" {
        return Ok(false);
    }
    let old_context = receipt_context("tau-page-receipt", &key, &original)?;
    let Some((size, hashes)) = verified::take_verified(expected, &old_context) else {
        return Ok(false);
    };
    let mut body: Value =
        serde_json::from_str(checked["material"].as_str().ok_or(INVALID)?).map_err(|_| INVALID)?;
    let revision: i64 = db
        .query_row(
            "SELECT revision FROM replica_state WHERE id='main'",
            [],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    let field = if body.get("revision").is_some() {
        "revision"
    } else {
        if body["replayRequired"] != false {
            return Ok(false);
        }
        "factRevision"
    };
    if (field == "revision"
        && (body.get("replayRequired").is_some() || body.get("factRevision").is_some()))
        || body[field] != revision.to_string()
        || !body["excluded"].is_array()
        || !body["admissions"].is_boolean()
    {
        return Ok(false);
    }
    let after = revision.checked_add(1).ok_or(INVALID)?;
    body[field] = json!(after.to_string());
    let fields = body.as_object_mut().ok_or(INVALID)?;
    fields.remove("tail");
    fields.remove("readAhead");
    let proof = CommitReceipt {
        id: String::new(),
        context: context(next, zone)?,
        material: body.to_string(),
    };
    if proof.material.len() > LIMIT || proof.revision(false)? != after.to_string() {
        return Ok(false);
    }
    let install = Install::new(&proof, next, owner, directory, false).ok_or(INVALID)?;
    let receipt = Receipt {
        context: receipt_context("tau-page-receipt", &receipt_key(next)?, &proof.context)?,
        material: proof.material.clone(),
        digest: String::new(),
    };
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    verify_file(&tx)?;
    if replica_commit::token(&tx)? != expected {
        return Err(STALE.into());
    }
    replica_exchange::validate_state(&tx, old)?;
    let Some(spills) = wal::begin(&tx) else {
        return Ok(false);
    };
    if !apply(&tx)? {
        return Ok(false);
    }
    replica_exchange::validate_state(&tx, next)?;
    let evidence = install.stage_pages(&tx, receipt, after, size, hashes, false, true)?;
    if wal::spills(&tx) != Some(spills) {
        return Ok(false);
    }
    let token = replica_commit::token(&tx)?;
    let overflow = Rc::new(Cell::new(false));
    let Some(guard) = evidence.required(overflow.clone()).install(&tx) else {
        return Ok(false);
    };
    let result = tx.commit();
    drop(guard);
    // 仅在观察器因超预算拒绝写出提交帧且旧库已回滚时回退。真实 I/O 错误仍上报。
    if result.is_err() && overflow.get() && db.is_autocommit() {
        replica_exchange::validate_state(db, old)?;
        return Ok(false);
    }
    result.map_err(|e| e.to_string())?;
    install.finish(db, &token);
    Ok(true)
}
