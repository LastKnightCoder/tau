use super::{commit, pending, read_page, stage, Source};
use crate::database::{
    capture,
    ebooks::{delete_batch_in, delete_impact_in, BookKind, BookRef},
    migrator,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::Connection;
use serde_json::{json, Value};

// 复用移动复制评测的原生进程，输入来自桌面端真实序列化的手势。
pub(crate) fn request(db: &mut Connection, req: &Value) -> Result<Value, String> {
    let source: Source =
        serde_json::from_value(req["source"].clone()).map_err(|e| e.to_string())?;
    let packet = || req["packet"].as_str().ok_or("missing ink packet");
    match req["method"].as_str() {
        Some("stage") => {
            stage(db, &source, packet()?)?;
            Ok(Value::Null)
        }
        Some("commit") => Ok(json!(commit(db, &source, packet()?)?)),
        Some("read") => Ok(json!(read_page(
            db,
            &source,
            req["pageIndex"].as_i64().ok_or("missing page")?
        )?)),
        Some("pending") => Ok(json!(pending(db, &source)?)),
        Some("delete") => {
            let refs = [BookRef {
                kind: BookKind::Pdf,
                id: source.pdf_id,
            }];
            let impact = delete_impact_in(db, &refs)?;
            Ok(json!(delete_batch_in(db, &refs, &impact.ink_revision)?))
        }
        _ => Err("unknown PDF ink command".into()),
    }
}

fn library() -> (Connection, Source) {
    let db = Connection::open_in_memory().unwrap();
    migrator::ensure_main_schema(&db).unwrap();
    db.execute_batch("INSERT INTO library_identity VALUES(1,'source','baseline',NULL,1);
        INSERT INTO schema_meta VALUES('local_generation','generation',1);
        INSERT INTO pdfs(id,create_time,update_time,is_local,file_path) VALUES(31,9,10,1,'paper.pdf');").unwrap();
    let source = Source {
        pdf_id: 31,
        created_at: 9,
        source_id: Some("source".into()),
        file_path: "paper.pdf".into(),
        is_local: true,
        remote_url: String::new(),
        revision: "a".repeat(64),
        page_count: 2,
    };
    (db, source)
}

fn dot(pressure: f32) -> String {
    let points: Vec<u8> = [7.5_f32, 32., pressure, 0.]
        .into_iter()
        .flat_map(f32::to_le_bytes)
        .collect();
    let ink = json!({
        "version":1, "tool":"pen", "color":"#abcdef", "opacity":0.7,
        "brush":{"mode":14,"width":4,"response":0.8,"beta":0.2,"curve":3},
        "width":960, "height":500, "samples":STANDARD.encode(points)
    });
    json!({"id":"write","pageIndex":1,"edit":{"kind":"add","stroke":{
        "id":"dot","createdAt":15,"ink":ink.to_string()
    }}})
    .to_string()
}

#[test]
fn a_pending_first_stroke_protects_an_unhashed_book_until_the_original_is_restored() {
    let (mut db, mut source) = library();
    let first = dot(-1.);
    stage(&mut db, &source, &first).unwrap();
    let mut replacement: Value = serde_json::from_str(&first).unwrap();
    replacement["id"] = json!("write-other");
    replacement["edit"]["stroke"]["id"] = json!("other");
    let original = std::mem::replace(&mut source.revision, "b".repeat(64));
    assert_eq!(
        stage(&mut db, &source, &replacement.to_string()).unwrap_err(),
        "PDF_INK_SOURCE_CHANGED"
    );
    assert_eq!(
        read_page(&db, &source, 1).err().as_deref(),
        Some("PDF_INK_SOURCE_CHANGED")
    );
    source.revision = original;
    assert!(read_page(&db, &source, 1).unwrap().strokes.is_empty());
    assert_eq!(pending(&db, &source).unwrap(), [first.as_str()]);
    assert_eq!(commit(&mut db, &source, &first).unwrap(), "saved");
    assert_eq!(commit(&mut db, &source, &first).unwrap(), "saved");
    let page = read_page(&db, &source, 1).unwrap();
    assert_eq!(page.strokes.len(), 1);
    assert_eq!(page.strokes[0].stroke.id, "dot");
    assert!(pending(&db, &source).unwrap().is_empty());
}

#[test]
fn explicit_null_brush_fields_are_rejected_before_staging_the_operation() {
    let (mut db, source) = library();
    let valid = dot(0.);
    for field in ["curve", "motionScale"] {
        let mut input: Value = serde_json::from_str(&valid).unwrap();
        let mut ink: Value =
            serde_json::from_str(input["edit"]["stroke"]["ink"].as_str().unwrap()).unwrap();
        ink["brush"][field] = Value::Null;
        input["edit"]["stroke"]["ink"] = json!(ink.to_string());
        assert!(
            stage(&mut db, &source, &input.to_string()).is_err(),
            "{field}"
        );
        assert!(pending(&db, &source).unwrap().is_empty());
    }
    stage(&mut db, &source, &valid).unwrap();
    assert_eq!(commit(&mut db, &source, &valid).unwrap(), "saved");
}

#[test]
fn serialized_strokes_brushes_and_masks_cannot_be_positional_arrays() {
    let (mut db, source) = library();
    let mut input: Value = serde_json::from_str(&dot(0.)).unwrap();
    let mut ink: Value =
        serde_json::from_str(input["edit"]["stroke"]["ink"].as_str().unwrap()).unwrap();
    let tuple = json!([
        1,
        "pen",
        "#abcdef",
        0.7,
        ink["brush"],
        960,
        500,
        ink["samples"]
    ]);
    ink["brush"] = json!([14, 3, 4, 0.8, 0.2, 1.5]);
    for invalid in [tuple, ink] {
        input["edit"]["stroke"]["ink"] = json!(invalid.to_string());
        assert!(stage(&mut db, &source, &input.to_string()).is_err());
    }
    let mask = json!([1, 2, STANDARD.encode([0u8; 8])]);
    let erase = json!({"id":"cut","pageIndex":1,"edit":{"kind":"erase","erasures":[
        {"id":"cut","strokeId":"dot","mask":mask.to_string()}
    ]}});
    assert!(stage(&mut db, &source, &erase.to_string()).is_err());
    assert!(pending(&db, &source).unwrap().is_empty());
}

#[test]
fn capture_failure_rolls_back_the_dot_and_receipt_without_losing_the_staged_input() {
    let (mut db, source) = library();
    capture::configure(
        &mut db,
        &capture::CaptureConfiguration {
            source_id: "source".into(),
            generation: "generation".into(),
            epoch: "epoch".into(),
            actor: "phone".into(),
            profile_hash: "a".repeat(64),
            tables: vec![
                "pdf_ink_erasures".into(),
                "pdf_ink_strokes".into(),
                "pdfs".into(),
            ],
        },
    )
    .unwrap();
    let batches = |db: &Connection| {
        db.query_row("SELECT count(*) FROM replica_capture_batches", [], |r| {
            r.get::<_, i64>(0)
        })
        .unwrap()
    };
    assert!(stage(&mut db, &source, &dot(f32::NAN)).is_err());
    let packet = dot(0.);
    stage(&mut db, &source, &packet).unwrap();
    assert!(stage(&mut db, &source, &dot(1.)).is_err());
    assert_eq!(batches(&db), 0);
    db.execute_batch(
        "CREATE TEMP TRIGGER block_ink BEFORE INSERT ON main.replica_capture_parts
        BEGIN SELECT RAISE(ABORT,'ink capture fault'); END;",
    )
    .unwrap();
    assert!(commit(&mut db, &source, &packet)
        .unwrap_err()
        .contains("ink capture fault"));
    assert!(read_page(&db, &source, 1).unwrap().strokes.is_empty());
    assert_eq!(pending(&db, &source).unwrap(), [packet.as_str()]);
    assert_eq!(batches(&db), 0);
    db.execute_batch("DROP TRIGGER block_ink").unwrap();
    assert_eq!(commit(&mut db, &source, &packet).unwrap(), "saved");
    assert_eq!(commit(&mut db, &source, &packet).unwrap(), "saved");
    assert_eq!(batches(&db), 1);
    assert!(pending(&db, &source).unwrap().is_empty());
    let page = read_page(&db, &source, 1).unwrap();
    assert_eq!(page.strokes[0].stroke.id, "dot");
    assert_eq!(page.strokes[0].placement, "dot");
}

#[test]
fn upgraded_book_keeps_its_bookmark_and_blocks_replacement_or_deletion_while_a_dot_is_pending() {
    let (mut db, mut source) = library();
    db.execute_batch(
        "DROP TABLE pdf_ink_erasures;
        DROP TABLE pdf_ink_strokes;
        DROP TABLE pdf_ink_operations;
        UPDATE schema_meta SET value='60' WHERE key='main_schema_version';
        DELETE FROM schema_meta WHERE key='main_schema_hash';
        INSERT INTO pdf_bookmarks(pdf_id,create_time,update_time,bookmark_payload)
        VALUES(31,10,10,'{\"pageIndex\":1}');",
    )
    .unwrap();
    migrator::ensure_main_schema(&db).unwrap();
    let packet = dot(-1.);
    let refs = [BookRef {
        kind: BookKind::Pdf,
        id: source.pdf_id,
    }];
    let before = delete_impact_in(&db, &refs).unwrap();
    stage(&mut db, &source, &packet).unwrap();
    migrator::ensure_main_schema(&db).unwrap();
    assert!(delete_batch_in(&mut db, &refs, &before.ink_revision).is_err());
    let bookmark: i64 = db
        .query_row(
            "SELECT json_extract(bookmark_payload,'$.pageIndex') FROM pdf_bookmarks WHERE pdf_id=31",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(bookmark, 1);
    db.execute("UPDATE pdfs SET file_path='changed.pdf' WHERE id=31", [])
        .unwrap();
    assert!(commit(&mut db, &source, &packet).is_err());
    db.execute("UPDATE pdfs SET file_path='paper.pdf' WHERE id=31", [])
        .unwrap();
    assert_eq!(pending(&db, &source).unwrap(), [packet.as_str()]);
    assert_eq!(commit(&mut db, &source, &packet).unwrap(), "saved");
    source.revision = "b".repeat(64);
    assert!(read_page(&db, &source, 1).is_err());
    let after = delete_impact_in(&db, &refs).unwrap();
    assert_eq!(
        delete_batch_in(&mut db, &refs, &after.ink_revision).unwrap(),
        1
    );
    let orphan: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM pdf_ink_strokes UNION ALL SELECT 1 FROM pdf_ink_operations)",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert!(!orphan);
}

#[test]
fn invalid_transform_does_not_claim_a_receipt_and_a_stale_move_cannot_overwrite_rotation() {
    let (mut db, source) = library();
    let original = dot(0.4);
    stage(&mut db, &source, &original).unwrap();
    assert_eq!(commit(&mut db, &source, &original).unwrap(), "saved");

    let turn = json!({"version":1,"id":"turn","scale":2,"rotation":90,"tx":100,"ty":5});
    let packet = |transform: &Value| {
        json!({"id":"rotate","pageIndex":1,"edit":{"kind":"transform","transforms":[
            {"strokeId":"dot","expected":"dot","expectedTransform":null,"transform":transform.to_string()}
        ]}})
        .to_string()
    };
    for (key, value) in [
        ("scale", json!(0)),
        ("rotation", json!(181)),
        ("tx", Value::Null),
    ] {
        let mut bad = turn.clone();
        bad[key] = value;
        assert!(stage(&mut db, &source, &packet(&bad)).is_err(), "{key}");
    }
    assert!(pending(&db, &source).unwrap().is_empty());
    let valid = packet(&turn);
    stage(&mut db, &source, &valid).unwrap();
    assert_eq!(commit(&mut db, &source, &valid).unwrap(), "saved");
    let stale = json!({"id":"move","pageIndex":1,"edit":{"kind":"move","moves":[
        {"strokeId":"dot","expected":"dot","placement":"other","dx":20,"dy":2}
    ]}})
    .to_string();
    stage(&mut db, &source, &stale).unwrap();
    assert_eq!(commit(&mut db, &source, &stale).unwrap(), "conflict");
    let page = json!(read_page(&db, &source, 1).unwrap());
    assert_eq!(page["strokes"][0]["placement"], "dot");
    assert_eq!(page["strokes"][0]["transform"], turn.to_string());
}

#[test]
fn batch_deletion_rechecks_strokes_and_erasures_after_confirmation() {
    let (mut db, source) = library();
    db.execute(
        "INSERT INTO pdfs(id,create_time,update_time,is_local,file_path) VALUES(17,3,4,1,'other.pdf')",
        [],
    ).unwrap();
    let refs = [17, source.pdf_id].map(|id| BookRef {
        kind: BookKind::Pdf,
        id,
    });
    let cut = json!({
        "id":"cut","pageIndex":1,"edit":{"kind":"erase","erasures":[
            {"id":"erase-dot","strokeId":"dot","mask":null}
        ]}
    })
    .to_string();
    let rotate = json!({"id":"rotate","pageIndex":1,"edit":{"kind":"transform","transforms":[
        {"strokeId":"dot","expected":"dot","expectedTransform":null,
        "transform":json!({"version":1,"id":"turn","scale":1,"rotation":90,"tx":90,"ty":0}).to_string()}
    ]}}).to_string();
    for packet in [dot(0.4), rotate, cut] {
        let before = delete_impact_in(&db, &refs).unwrap();
        stage(&mut db, &source, &packet).unwrap();
        assert_eq!(commit(&mut db, &source, &packet).unwrap(), "saved");
        assert!(delete_batch_in(&mut db, &refs, &before.ink_revision).is_err());
        let retained: String = db
            .query_row(
                "SELECT group_concat(id,',' ORDER BY id) FROM pdfs",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(retained, "17,31");
    }
    let page = read_page(&db, &source, 1).unwrap();
    assert_eq!(page.strokes[0].stroke.id, "dot");
    assert_eq!(page.erasures[0].stroke_id, "dot");
    assert!(page.erasures[0].mask.is_none());
    let current = delete_impact_in(&db, &refs).unwrap();
    assert_eq!(
        delete_batch_in(&mut db, &refs, &current.ink_revision).unwrap(),
        refs.len()
    );
}
