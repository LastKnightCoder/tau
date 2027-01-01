mod contract;
#[cfg(test)]
pub(crate) mod tests;

use super::{open_scoped_database, AppHandle, DatabaseCommandContext};
use crate::database::capture;
use contract::{read_operation, transform_id, Edit, Erasure, Operation, Source, Stroke, CHANGED};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

#[derive(Deserialize, Serialize)]
struct Placed {
    #[serde(flatten)]
    stroke: Stroke,
    dx: f64,
    dy: f64,
    placement: String,
    transform: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Page {
    page_index: i64,
    strokes: Vec<Placed>,
    erasures: Vec<Erasure>,
}

fn sql_error(error: rusqlite::Error) -> String {
    format!("PDF_INK_STORAGE: {error}")
}

// 读游标存续期间，原件、原笔和切口来自同一 SQLite 快照。
fn with_book<T>(
    db: &Connection,
    s: &Source,
    read: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    s.check()?;
    let mut stmt=db.prepare(
        "SELECT 1 FROM pdfs
         WHERE id=?1 AND create_time=?2 AND COALESCE(file_path,'')=?3 AND is_local=?4
           AND COALESCE(remote_url,'')=?5 AND (SELECT source_id FROM library_identity WHERE id=1) IS ?6
           AND (COALESCE(content_hash,'')='' OR lower(content_hash)=?7)
           AND NOT EXISTS(SELECT 1 FROM pdf_ink_strokes WHERE pdf_id=?1 AND source_hash<?7)
           AND NOT EXISTS(SELECT 1 FROM pdf_ink_strokes WHERE pdf_id=?1 AND source_hash>?7)
           AND NOT EXISTS(SELECT 1 FROM pdf_ink_operations
             WHERE pdf_id=?1 AND (pdf_created_at,source_hash)<(?2,?7) AND pending IS NOT NULL)
           AND NOT EXISTS(SELECT 1 FROM pdf_ink_operations
             WHERE pdf_id=?1 AND (pdf_created_at,source_hash)>(?2,?7) AND pending IS NOT NULL)"
    ).map_err(sql_error)?;
    let mut rows = stmt
        .query(params![
            s.pdf_id,
            s.created_at,
            s.file_path,
            s.is_local,
            s.remote_url,
            s.source_id,
            s.revision
        ])
        .map_err(sql_error)?;
    if rows.next().map_err(sql_error)?.is_none() {
        return Err(CHANGED.into());
    }
    read()
}

fn read_page(db: &Connection, source: &Source, page_index: i64) -> Result<Page, String> {
    source.check_page(page_index)?;
    with_book(db, source, || {
        let mut strokes = db
            .prepare(
                "SELECT stroke_id,create_time,ink,dx,dy,placement,transform
             FROM pdf_ink_strokes WHERE pdf_id=?1 AND source_hash=?2 AND page_num=?3
             ORDER BY create_time,stroke_id",
            )
            .map_err(sql_error)?;
        let strokes = strokes
            .query_map(params![source.pdf_id, source.revision, page_index], |r| {
                Ok(Placed {
                    stroke: Stroke {
                        id: r.get(0)?,
                        created_at: r.get(1)?,
                        ink: r.get(2)?,
                    },
                    dx: r.get(3)?,
                    dy: r.get(4)?,
                    placement: r.get(5)?,
                    transform: r.get(6)?,
                })
            })
            .map_err(sql_error)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(sql_error)?;
        let mut erasures = db
            .prepare(
                "SELECT e.erasure_id,e.stroke_id,e.mask FROM pdf_ink_strokes s
             JOIN pdf_ink_erasures e ON e.stroke_id=s.stroke_id
             WHERE s.pdf_id=?1 AND s.source_hash=?2 AND s.page_num=?3
             ORDER BY e.stroke_id,e.erasure_id",
            )
            .map_err(sql_error)?;
        let erasures = erasures
            .query_map(params![source.pdf_id, source.revision, page_index], |r| {
                Ok(Erasure {
                    id: r.get(0)?,
                    stroke_id: r.get(1)?,
                    mask: r.get(2)?,
                })
            })
            .map_err(sql_error)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(sql_error)?;
        Ok(Page {
            page_index,
            strokes,
            erasures,
        })
    })
}

fn pending(db: &Connection, source: &Source) -> Result<Vec<String>, String> {
    with_book(db, source, || {
        let mut stmt=db.prepare(
            "SELECT pending FROM pdf_ink_operations
             WHERE pdf_id=?1 AND pdf_created_at=?2 AND source_hash=?3 AND pending IS NOT NULL ORDER BY rowid"
        ).map_err(sql_error)?;
        let rows = stmt
            .query_map(
                params![source.pdf_id, source.created_at, source.revision],
                |r| r.get(0),
            )
            .map_err(sql_error)?;
        rows.collect::<rusqlite::Result<Vec<_>>>()
            .map_err(sql_error)
    })
}

struct Receipt {
    result: Option<String>,
    matches: bool,
}

fn receipt(
    db: &Connection,
    s: &Source,
    op: &Operation,
    digest: &str,
) -> Result<Option<Receipt>, String> {
    let record = db
        .query_row(
            "SELECT result,(pdf_id=?2 AND pdf_created_at=?3 AND source_hash=?4 AND payload_hash=?5)
         FROM pdf_ink_operations WHERE operation_id=?1",
            params![op.id, s.pdf_id, s.created_at, s.revision, digest],
            |r| {
                Ok(Receipt {
                    result: r.get(0)?,
                    matches: r.get(1)?,
                })
            },
        )
        .optional()
        .map_err(sql_error)?;
    if record.as_ref().is_some_and(|item| !item.matches) {
        return Err("PDF_INK_OPERATION_MISMATCH".into());
    }
    Ok(record)
}

fn placements_saved(
    db: &Connection,
    s: &Source,
    op: &Operation,
    staging: bool,
) -> Result<bool, String> {
    if op.requires.is_empty() {
        return Ok(true);
    }
    let mut read=db.prepare("SELECT result FROM pdf_ink_operations WHERE operation_id=?1 AND pdf_id=?2 AND pdf_created_at=?3 AND source_hash=?4").map_err(sql_error)?;
    let mut saved = true;
    for id in &op.requires {
        let result = read
            .query_row(params![id, s.pdf_id, s.created_at, s.revision], |r| {
                r.get::<_, Option<String>>(0)
            })
            .optional()
            .map_err(sql_error)?
            .ok_or("PDF_INK_OPERATION_MISMATCH")?;
        if !staging && result.is_none() {
            return Err("PDF_INK_PENDING".into());
        }
        if result.as_deref() != Some("saved") {
            saved = false;
        }
    }
    Ok(saved)
}

fn stage(db: &mut Connection, s: &Source, packet: &str) -> Result<(), String> {
    let op = read_operation(s, packet)?;
    let digest = format!("{:x}", Sha256::digest(packet.as_bytes()));
    let tx = capture::transaction_with_behavior(db, TransactionBehavior::Immediate)
        .map_err(sql_error)?;
    if receipt(&tx, s, &op, &digest)?.is_none() {
        with_book(&tx, s, || Ok(()))?;
        placements_saved(&tx, s, &op, true)?;
        tx.execute(
            "INSERT INTO pdf_ink_operations(operation_id,pdf_id,pdf_created_at,source_hash,payload_hash,pending)
             VALUES(?1,?2,?3,?4,?5,?6)",
            params![op.id,s.pdf_id,s.created_at,s.revision,digest,packet],
        ).map_err(sql_error)?;
    }
    tx.commit().map_err(sql_error)
}

fn placements_match<'a>(
    db: &Connection,
    s: &Source,
    page_index: i64,
    targets: impl Iterator<Item = (&'a str, &'a str, Option<&'a str>)>,
) -> Result<bool, String> {
    let mut target = db.prepare(
        "SELECT transform FROM pdf_ink_strokes s
         WHERE pdf_id=?1 AND source_hash=?2 AND page_num=?3 AND stroke_id=?4 AND placement=?5
         AND NOT EXISTS(SELECT 1 FROM pdf_ink_erasures e WHERE e.stroke_id=s.stroke_id AND mask IS NULL)"
    ).map_err(sql_error)?;
    for (stroke, placement, expected) in targets {
        let current = target
            .query_row(
                params![s.pdf_id, s.revision, page_index, stroke, placement],
                |r| r.get::<_, Option<String>>(0),
            )
            .optional()
            .map_err(sql_error)?;
        let Some(transform) = current else {
            return Ok(false);
        };
        if transform
            .as_deref()
            .map(transform_id)
            .transpose()?
            .as_deref()
            != expected
        {
            return Ok(false);
        }
    }
    Ok(true)
}

fn apply_edit(db: &Connection, s: &Source, op: &Operation) -> Result<&'static str, String> {
    match &op.edit {
        Edit::Add { stroke } => {
            db.execute(
                "INSERT INTO pdf_ink_strokes(stroke_id,pdf_id,source_hash,page_num,create_time,ink,placement)
                 VALUES(?1,?2,?3,?4,?5,?6,?1)",
                params![stroke.id,s.pdf_id,s.revision,op.page_index,stroke.created_at,stroke.ink]
            ).map_err(sql_error)?;
        }
        Edit::Move { moves } => {
            let targets = moves.iter().map(|m| {
                (
                    m.stroke_id.as_str(),
                    m.expected.as_str(),
                    m.expected_transform.as_deref(),
                )
            });
            if !placements_match(db, s, op.page_index, targets)? {
                return Ok("conflict");
            }
            let mut update = db
                .prepare("UPDATE pdf_ink_strokes SET dx=?1,dy=?2,placement=?3 WHERE stroke_id=?4")
                .map_err(sql_error)?;
            for item in moves {
                if update
                    .execute(params![item.dx, item.dy, item.placement, item.stroke_id])
                    .map_err(sql_error)?
                    != 1
                {
                    return Err("PDF_INK_WRITE_FAILED".into());
                }
            }
        }
        Edit::Transform { transforms } => {
            let targets = transforms.iter().map(|t| {
                (
                    t.stroke_id.as_str(),
                    t.expected.as_str(),
                    t.expected_transform.as_deref(),
                )
            });
            if !placements_match(db, s, op.page_index, targets)? {
                return Ok("conflict");
            }
            let mut update = db
                .prepare("UPDATE pdf_ink_strokes SET transform=?1 WHERE stroke_id=?2")
                .map_err(sql_error)?;
            for item in transforms {
                if update
                    .execute(params![item.transform, item.stroke_id])
                    .map_err(sql_error)?
                    != 1
                {
                    return Err("PDF_INK_WRITE_FAILED".into());
                }
            }
        }
        Edit::Erase { erasures } => {
            let mut target=db.prepare(
                "SELECT 1 FROM pdf_ink_strokes WHERE pdf_id=?1 AND source_hash=?2 AND page_num=?3 AND stroke_id=?4"
            ).map_err(sql_error)?;
            for item in erasures {
                if !target
                    .exists(params![s.pdf_id, s.revision, op.page_index, item.stroke_id])
                    .map_err(sql_error)?
                {
                    return Ok("conflict");
                }
            }
            let mut insert = db
                .prepare("INSERT INTO pdf_ink_erasures(erasure_id,stroke_id,mask) VALUES(?1,?2,?3)")
                .map_err(sql_error)?;
            for item in erasures {
                insert
                    .execute(params![item.id, item.stroke_id, item.mask])
                    .map_err(sql_error)?;
            }
        }
        Edit::Restore { targets } => {
            let mut target=db.prepare(
                "SELECT 1 FROM pdf_ink_strokes s JOIN pdf_ink_erasures e ON s.stroke_id=e.stroke_id
                 WHERE pdf_id=?1 AND source_hash=?2 AND page_num=?3 AND s.stroke_id=?4 AND e.erasure_id=?5"
            ).map_err(sql_error)?;
            for item in targets {
                if !target
                    .exists(params![
                        s.pdf_id,
                        s.revision,
                        op.page_index,
                        item.stroke_id,
                        item.id
                    ])
                    .map_err(sql_error)?
                {
                    return Ok("conflict");
                }
            }
            let mut delete = db
                .prepare("DELETE FROM pdf_ink_erasures WHERE erasure_id=?1 AND stroke_id=?2")
                .map_err(sql_error)?;
            for item in targets {
                if delete
                    .execute(params![item.id, item.stroke_id])
                    .map_err(sql_error)?
                    != 1
                {
                    return Err("PDF_INK_WRITE_FAILED".into());
                }
            }
        }
    }
    Ok("saved")
}

fn commit(db: &mut Connection, s: &Source, packet: &str) -> Result<&'static str, String> {
    let op = read_operation(s, packet)?;
    let digest = format!("{:x}", Sha256::digest(packet.as_bytes()));
    let tx = capture::transaction_with_behavior(db, TransactionBehavior::Immediate)
        .map_err(sql_error)?;
    let prior = receipt(&tx, s, &op, &digest)?.ok_or("PDF_INK_NOT_STAGED")?;
    let result = match prior.result.as_deref() {
        Some("saved") => "saved",
        Some("conflict") => "conflict",
        Some(_) => return Err("PDF_INK_INVALID".into()),
        None => {
            with_book(&tx, s, || Ok(()))?;
            let result = if placements_saved(&tx, s, &op, false)? {
                apply_edit(&tx, s, &op)?
            } else {
                "conflict"
            };
            if tx.execute(
                "UPDATE pdf_ink_operations SET result=?1,pending=NULL WHERE operation_id=?2 AND pending IS NOT NULL",
                params![result,op.id]
            ).map_err(sql_error)? != 1 {
                return Err("PDF_INK_WRITE_FAILED".into());
            }
            result
        }
    };
    tx.commit().map_err(sql_error)?;
    Ok(result)
}

pub(super) fn deletion_revision(
    db: &Connection,
    refs: &[super::BookRef],
) -> Result<String, String> {
    let mut digest = Sha256::new();
    for book in refs.iter().filter(|r| r.kind == super::BookKind::Pdf) {
        let original:String=db.query_row(
            "SELECT json_array(id,create_time,file_path,is_local,remote_url,content_hash) FROM pdfs WHERE id=?1",
            [book.id],|r|r.get(0)
        ).map_err(sql_error)?;
        digest.update(original);
        let mut stmt = db
            .prepare(
                "SELECT json_array(s.stroke_id,s.placement,s.transform,e.erasure_id)
             FROM pdf_ink_strokes s LEFT JOIN pdf_ink_erasures e ON e.stroke_id=s.stroke_id
             WHERE s.pdf_id=?1 ORDER BY s.stroke_id,e.erasure_id",
            )
            .map_err(sql_error)?;
        let rows = stmt
            .query_map([book.id], |r| r.get::<_, String>(0))
            .map_err(sql_error)?;
        for row in rows {
            digest.update(row.map_err(sql_error)?);
        }
    }
    Ok(format!("{:x}", digest.finalize()))
}

pub(super) fn remove(db: &Connection, pdf_id: i64) -> Result<(), String> {
    if db.query_row("SELECT EXISTS(SELECT 1 FROM pdf_ink_operations WHERE pdf_id=?1 AND pending IS NOT NULL)",[pdf_id],|r|r.get::<_,bool>(0)).map_err(sql_error)? {
        return Err("PDF_INK_PENDING".into());
    }
    db.execute("DELETE FROM pdf_ink_erasures WHERE stroke_id IN (SELECT stroke_id FROM pdf_ink_strokes WHERE pdf_id=?1)",[pdf_id]).map_err(sql_error)?;
    db.execute("DELETE FROM pdf_ink_strokes WHERE pdf_id=?1", [pdf_id])
        .map_err(sql_error)?;
    db.execute("DELETE FROM pdf_ink_operations WHERE pdf_id=?1", [pdf_id])
        .map_err(sql_error)?;
    Ok(())
}

#[tauri::command]
pub async fn pdf_ink_page(
    window: tauri::WebviewWindow,
    app: AppHandle,
    context: DatabaseCommandContext,
    source: Source,
    page_index: i64,
) -> Result<Page, String> {
    crate::plugin_transport::window_allowed(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let db = open_scoped_database(&app, Some(&context))?;
        read_page(&db, &source, page_index)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn pdf_ink_pending(
    window: tauri::WebviewWindow,
    app: AppHandle,
    context: DatabaseCommandContext,
    source: Source,
) -> Result<Vec<String>, String> {
    crate::plugin_transport::window_allowed(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let db = open_scoped_database(&app, Some(&context))?;
        pending(&db, &source)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn pdf_ink_stage(
    window: tauri::WebviewWindow,
    app: AppHandle,
    context: DatabaseCommandContext,
    source: Source,
    packet: String,
) -> Result<(), String> {
    crate::plugin_transport::window_allowed(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut db = open_scoped_database(&app, Some(&context))?;
        stage(&mut db, &source, &packet)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn pdf_ink_commit(
    window: tauri::WebviewWindow,
    app: AppHandle,
    context: DatabaseCommandContext,
    source: Source,
    packet: String,
) -> Result<&'static str, String> {
    crate::plugin_transport::window_allowed(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut db = open_scoped_database(&app, Some(&context))?;
        commit(&mut db, &source, &packet)
    })
    .await
    .map_err(|e| e.to_string())?
}
