use super::{pdf_preparation::preparation_source, recovery_rows::RecoveryRowStore};
use rusqlite::{types::Value, Connection, Transaction, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Value as Json};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Request {
    pub scope: super::replica_registration::RegistrationScope,
    table: String,
    column: Option<String>,
    after: Option<String>,
    commit: Option<Commit>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Commit {
    id: String,
    source: String,
    fingerprint: String,
    metadata: String,
    cover_path: Option<String>,
}

pub(super) fn prepare(db: &Connection, request: &Request) -> Result<Json, String> {
    let table = match request.table.as_str() {
        "diary_entries" => "diary_entries",
        "articles" => "articles",
        "ebook_annotations" => "ebook_annotations",
        "audio_note_sources" => "audio_note_sources",
        "video_notes" => "video_notes",
        "web_link" => "web_link",
        "transcriptions" => "transcriptions",
        "resource_sync_blacklist" => "resource_sync_blacklist",
        "data_tables" => "data_tables",
        "project" => "project",
        "database_item" => "database_item",
        "vibe_learning_project" => "vibe_learning_project",
        "flashcards" => "flashcards",
        "vl_quiz_item" => "vl_quiz_item",
        "vibe_learning_resources" => "vibe_learning_resources",
        _ => return Err("媒体来源表无效".into()),
    };
    let column = if table == "diary_entries" {
        match request.column.as_deref() {
            Some("weather") => "weather",
            Some("mood") => "mood",
            _ => return Err("日记来源字段无效".into()),
        }
    } else if ["flashcards", "vl_quiz_item"].contains(&table) {
        match request.column.as_deref() {
            Some("prompt") => "prompt",
            Some("detail") => "detail",
            Some("answerRich") => "answerRich",
            Some("explanationRich") => "explanationRich",
            _ => return Err("闪卡题面字段无效".into()),
        }
    } else {
        ""
    };
    let tx = Transaction::new_unchecked(db, TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let source = preparation_source(&tx, &request.scope.generation)?;
    if table == "diary_entries" {
        tx.execute_batch(include_str!(
            "../../../../../packages/db-schema/src/diary/prepare-legacy.sql"
        ))
        .map_err(|e| e.to_string())?;
    }
    let tables = [table];
    let archive = RecoveryRowStore::new(&tx, &source, &tables)?;
    let result = if let Some(commit) = &request.commit {
        let id = commit.id.parse::<i64>().map_err(|e| e.to_string())?;
        if source != commit.source
            || archive.fingerprint(table, &[Value::Integer(id)])? != commit.fingerprint
        {
            return Err("媒体准备期间原行或来源已变化，原件保留".into());
        }
        let meta: Json = serde_json::from_str(&commit.metadata).map_err(|e| e.to_string())?;
        let location = match meta["type"].as_str() {
            Some("local") => meta["filePath"].as_str(),
            Some("recording") => meta["resourcePath"].as_str(),
            Some("remote") => meta["url"].as_str(),
            Some("image") => meta["value"].as_str(),
            Some(_) => None,
            None => return Err("媒体来源类型无效".into()),
        };
        if let Some(reference) = location {
            if reference.starts_with("tau-resource:")
                && !crate::library_resources::has_material(&tx, reference)?
            {
                return Err("媒体原件清单未准备，原行保留".into());
            }
            if !reference.is_empty()
                && !reference.starts_with("tau-resource:")
                && !((meta["type"] == "remote" || meta["type"] == "image")
                    && (reference.starts_with("https://") || reference.starts_with("http://")))
            {
                return Err("媒体来源尚未托管，原行保留".into());
            }
        }
        if let Some(cover) = &commit.cover_path {
            if table != "video_notes" || !crate::library_resources::has_material(&tx, cover)? {
                return Err("视频封面清单未准备，原行保留".into());
            }
        }
        archive.capture(
            table,
            &[Value::Integer(id)],
            "legacy-media-source",
            &format!("{table}:{id}"),
        )?;
        if table == "ebook_annotations" {
            let notes = meta["notes"].as_array().ok_or("电子书批注笔记不是列表")?;
            let mut ids = std::collections::HashSet::new();
            for (index, note) in notes.iter().enumerate() {
                let note_id = note["id"]
                    .as_str()
                    .filter(|id| !id.is_empty())
                    .ok_or("电子书笔记身份无效")?;
                if !ids.insert(note_id) {
                    return Err("电子书笔记身份重复".into());
                }
                if let Err(error) =
                    super::content_contracts::validate_inline(&note["note"], &note["contracts"])
                {
                    crate::logger::error(format!(
                        "[content-contract] table={table} rowId={id} field=notes[{index}].note"
                    ));
                    return Err(error);
                }
                crate::library_resources::check_content_references(
                    &tx,
                    &note["note"],
                    &note["contracts"],
                )?;
            }
            tx.execute(
                "UPDATE ebook_annotations SET notes=?1 WHERE id=?2",
                rusqlite::params![meta["notes"].to_string(), id],
            )
            .map_err(|e| e.to_string())?;
        } else if table == "vibe_learning_resources" {
            let kind: Option<String> = tx
                .query_row(
                    "SELECT source_type FROM vibe_learning_resources WHERE id=?1",
                    [id],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())?;
            if kind.as_deref() != meta["sourceType"].as_str() {
                return Err("学习来源类型已变化，原行保留".into());
            }
            let original = meta["originalPath"].as_str().ok_or("学习来源地址无效")?;
            let source_type = kind.as_deref().unwrap_or("local");
            if match source_type {
                "note" => !original.starts_with("note://"),
                "material" => !original.starts_with("material://"),
                "local" => !original.starts_with("tau-resource:"),
                _ => {
                    !original.starts_with("tau-resource:")
                        && !original.starts_with("https://")
                        && !original.starts_with("http://")
                }
            } {
                return Err("学习来源原件尚未托管，原行保留".into());
            }
            if !meta["sourceMetaInfo"].is_null() {
                let metadata: Json = serde_json::from_str(
                    meta["sourceMetaInfo"]
                        .as_str()
                        .ok_or("学习来源元数据无效")?,
                )
                .map_err(|e| e.to_string())?;
                if !metadata.is_object() {
                    return Err("学习来源元数据无效".into());
                }
            }
            for key in ["originalPath", "thumbnailResource", "markdownResource"] {
                if !meta[key].is_null() && !meta[key].is_string() {
                    return Err("学习原件地址无效".into());
                }
                if let Some(reference) = meta[key].as_str() {
                    if reference.starts_with("tau-resource:") {
                        crate::library_resources::check_managed_reference(&tx, reference)?;
                    } else if key != "originalPath"
                        && !reference.starts_with("https://")
                        && !reference.starts_with("http://")
                    {
                        return Err("学习原件尚未托管".into());
                    }
                }
            }
            let content_id = meta["sourceContentId"].as_i64();
            let old: Option<i64> = tx
                .query_row(
                    "SELECT source_content_id FROM vibe_learning_resources WHERE id=?1",
                    [id],
                    |r| r.get(0),
                )
                .map_err(|e| e.to_string())?;
            if let Some(content) = content_id {
                if meta["sourceType"] != "note" {
                    return Err("学习来源正文类型不一致".into());
                }
                if old.is_none() {
                    if tx
                        .execute(
                            "UPDATE contents SET ref_count=ref_count+1 WHERE id=?1",
                            [content],
                        )
                        .map_err(|e| e.to_string())?
                        != 1
                    {
                        return Err("学习来源原正文缺失".into());
                    }
                    tx.execute(
                        "DELETE FROM content_pending_releases WHERE content_id=?1",
                        [content],
                    )
                    .map_err(|e| e.to_string())?;
                }
            } else if meta["sourceType"] == "note" {
                return Err("学习来源原正文缺失".into());
            }
            if old.is_some() && old != content_id {
                return Err("旧学习来源正文已变化".into());
            }
            tx.execute("UPDATE vibe_learning_resources SET original_path=?1,source_meta_info=?2,source_content_id=?3,thumbnail_resource=?4,markdown_resource=?5 WHERE id=?6",rusqlite::params![meta["originalPath"].as_str().ok_or("学习来源地址无效")?,meta["sourceMetaInfo"].as_str(),content_id,meta["thumbnailResource"].as_str(),meta["markdownResource"].as_str(),id]).map_err(|e|e.to_string())?;
        } else if [
            "project",
            "database_item",
            "vibe_learning_project",
            "flashcards",
            "vl_quiz_item",
        ]
        .contains(&table)
        {
            super::content_contracts::validate_inline(&meta["content"], &meta["contracts"])?;
            crate::library_resources::check_content_references(
                &tx,
                &meta["content"],
                &meta["contracts"],
            )?;
            let update = if ["flashcards", "vl_quiz_item"].contains(&table) {
                if ["answerRich", "explanationRich"].contains(&column) {
                    format!("UPDATE {table} SET data=json_set(data,'$.{column}',json(?1),'$.{column}Contracts',json(?2)) WHERE id=?3")
                } else {
                    format!("UPDATE {table} SET {column}=?1,{column}_contracts=?2 WHERE id=?3")
                }
            } else {
                format!("UPDATE {table} SET desc=?1,desc_contracts=?2 WHERE id=?3")
            };
            tx.execute(
                &update,
                rusqlite::params![
                    meta["content"].to_string(),
                    meta["contracts"].to_string(),
                    id
                ],
            )
            .map_err(|e| e.to_string())?;
        } else if table == "data_tables" {
            let columns = meta["columns"].as_array().ok_or("表格列定义无效")?;
            let rows = meta["rows"].as_array().ok_or("表格行定义无效")?;
            let original: String = tx
                .query_row("SELECT columns FROM data_tables WHERE id=?1", [id], |r| {
                    r.get(0)
                })
                .map_err(|e| e.to_string())?;
            if serde_json::from_str::<Json>(&original).map_err(|e| e.to_string())? != json!(columns)
            {
                return Err("表格资源准备不能更改列定义，原件保留".into());
            }
            tx.execute(
                "UPDATE data_tables SET rows=?1 WHERE id=?2",
                rusqlite::params![json!(rows).to_string(), id],
            )
            .map_err(|e| e.to_string())?;
        } else if table == "resource_sync_blacklist" {
            let reference = location.ok_or("排除资源身份缺失")?;
            let id_value = reference
                .strip_prefix("tau-resource:")
                .ok_or("排除资源尚未规范化")?;
            tx.execute(
                "UPDATE resource_sync_blacklist SET resource_id=?1 WHERE id=?2",
                rusqlite::params![id_value, id],
            )
            .map_err(|e| e.to_string())?;
        } else if table == "diary_entries" {
            tx.execute(
                &format!("UPDATE diary_entries SET {column}=?1 WHERE id=?2"),
                rusqlite::params![commit.metadata, id],
            )
            .map_err(|e| e.to_string())?;
        } else if table == "articles" {
            tx.execute(
                "UPDATE articles SET banner_bg=?1 WHERE id=?2",
                rusqlite::params![location.ok_or("文章封面地址缺失")?, id],
            )
            .map_err(|e| e.to_string())?;
        } else if table == "web_link" {
            let reference = location.ok_or("网页来源地址缺失")?;
            tx.execute(
                "UPDATE web_link SET url=?1 WHERE id=?2",
                rusqlite::params![reference, id],
            )
            .map_err(|e| e.to_string())?;
        } else if table == "transcriptions" {
            tx.execute("UPDATE transcriptions SET source_path=?1,ref_count=COALESCE(ref_count,1) WHERE id=?2", rusqlite::params![location.ok_or("转录来源地址缺失")?,id]).map_err(|e|e.to_string())?;
        } else {
            let speakers = "CASE WHEN speakers IS NULL OR speakers='' THEN '{}' ELSE speakers END";
            if let Some(reference) = &commit.cover_path {
                tx.execute(&format!("UPDATE video_notes SET meta_info=?1,speakers={speakers},cover_path=?3 WHERE id=?2"), rusqlite::params![commit.metadata, id, reference])
            } else {
                tx.execute(&format!("UPDATE {table} SET meta_info=?1,speakers={speakers} WHERE id=?2"), rusqlite::params![commit.metadata, id])
            }.map_err(|e| e.to_string())?;
        }
        Json::Null
    } else {
        let after = request
            .after
            .as_deref()
            .map(str::parse::<i64>)
            .transpose()
            .map_err(|e| e.to_string())?;
        let diary_selection =
            format!("id,CAST(COALESCE({column},'{{\"type\":\"absent\"}}') AS BLOB),'{{}}'");
        let rich = ["answerRich", "explanationRich"].contains(&column);
        let value = if rich {
            // raw 与题干、补充说明一样传原文，避免 json_object 把富文本直接嵌成数组。
            format!("data ->> '$.{column}'")
        } else {
            column.to_string()
        };
        let contracts = if rich {
            format!("COALESCE(json_extract(data,'$.{column}Contracts'),'{{}}')")
        } else {
            format!("{column}_contracts")
        };
        let flashcard_selection = format!("id,CAST(json_object('type','inline','raw',{value},'contracts',json({contracts})) AS BLOB),'{{}}'");
        let present = if rich {
            format!("AND json_type(data,'$.{column}') IS NOT NULL")
        } else {
            String::new()
        };
        let selection = if ["flashcards", "vl_quiz_item"].contains(&table) {
            flashcard_selection.as_str()
        } else if ["project", "database_item", "vibe_learning_project"].contains(&table) {
            "id,CAST(json_object('type','inline','content',json(COALESCE(desc,'[]')),'contracts',json(desc_contracts)) AS BLOB),'{}'"
        } else if table == "ebook_annotations" {
            "id,CAST(json_object('type','inline-notes','notes',json(notes)) AS BLOB),'{}'"
        } else if table == "vibe_learning_resources" {
            "id,CAST(json_object('type','learning','originalPath',original_path,'sourceType',source_type,'sourceMetaInfo',source_meta_info,'sourceContentId',source_content_id,'thumbnailResource',thumbnail_resource,'markdownResource',markdown_resource,'markdownPath',markdown_path) AS BLOB),'{}'"
        } else if table == "data_tables" {
            "id,CAST(json_object('type','table','columns',json(columns),'rows',json(rows)) AS BLOB),'{}'"
        } else if table == "diary_entries" {
            diary_selection.as_str()
        } else if table == "articles" {
            "id,CAST(json_object('type','local','filePath',COALESCE(banner_bg,'')) AS BLOB),'{}'"
        } else if table == "web_link" {
            "id,CAST(json_object('type',source_type,CASE WHEN source_type='local' THEN 'filePath' ELSE 'url' END,url) AS BLOB),'{}'"
        } else if table == "resource_sync_blacklist" {
            "id,CAST(json_object('type','local','filePath',CASE WHEN resource_id IS NULL THEN '~/.editor/resources/'||file_name ELSE 'tau-resource:'||resource_id END) AS BLOB),'{}'"
        } else if table == "transcriptions" {
            "id,CAST(json_object('type',CASE WHEN lower(source_path) LIKE 'http://%' OR lower(source_path) LIKE 'https://%' THEN 'remote' ELSE 'local' END,CASE WHEN lower(source_path) LIKE 'http://%' OR lower(source_path) LIKE 'https://%' THEN 'url' ELSE 'filePath' END,source_path) AS BLOB),CASE WHEN ref_count IS NULL THEN '' ELSE '{}' END"
        } else {
            "id,CAST(meta_info AS BLOB),speakers"
        };
        let cover = if table == "video_notes" {
            "cover_path"
        } else {
            "NULL"
        };
        let mut statement = tx
            .prepare(&format!(
                "SELECT {selection},{cover} FROM {table} WHERE (?1 IS NULL OR id>?1) {present} ORDER BY id LIMIT 16"
            ))
            .map_err(|e| e.to_string())?;
        let rows = statement
            .query_map([after], |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, Vec<u8>>(1)?,
                    r.get::<_, Option<String>>(2)?,
                    r.get::<_, Option<String>>(3)?,
                ))
            })
            .map_err(|e| e.to_string())?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| e.to_string())?;
        let mut page = Vec::new();
        for (id, bytes, speakers, cover) in rows {
            let metadata = String::from_utf8(bytes).map_err(|_| "媒体来源文本损坏，原行保留")?;
            let mut row = json!({"id":id.to_string(),"metadata":metadata,"speakers":speakers,"fingerprint":archive.fingerprint(table,&[Value::Integer(id)])?});
            if let Some(path) = cover {
                row["coverPath"] = json!(path);
            }
            page.push(row);
        }
        json!({"source":source,"rows":page})
    };
    tx.commit().map_err(|e| e.to_string())?;
    Ok(result)
}
