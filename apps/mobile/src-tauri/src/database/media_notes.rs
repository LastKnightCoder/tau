//! 移动端音视频笔记管理数据层：统一投影 `video_notes` 与 `audio_note_sources`。
//!
//! 来源和字幕共享版本，普通进度与标签更新不推进版本。

use std::collections::{HashMap, HashSet};

use crate::library_resources;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tauri::AppHandle;

use super::common::{
    db_err, insert_content_record, now_millis, open_scoped_database, parse_string_array,
    release_content_reference, write_operation, DatabaseCommandContext,
};
use super::related_chats::{related_chats, RelatedChat};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaNoteKind {
    Video,
    Audio,
}

impl MediaNoteKind {
    fn table(self) -> &'static str {
        match self {
            Self::Video => "video_notes",
            Self::Audio => "audio_note_sources",
        }
    }

    fn item_table(self) -> &'static str {
        match self {
            Self::Video => "video_note_item",
            Self::Audio => "audio_note_entries",
        }
    }

    fn item_fk_col(self) -> &'static str {
        match self {
            Self::Video => "video_note_id",
            Self::Audio => "source_id",
        }
    }

    pub(super) fn project_item_type(self) -> &'static str {
        match self {
            Self::Video => "video-note",
            Self::Audio => "audio-note",
        }
    }

    fn key_prefix(self) -> &'static str {
        match self {
            Self::Video => "video",
            Self::Audio => "audio",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaNoteRef {
    pub kind: MediaNoteKind,
    pub id: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaLinkedProject {
    pub id: i64,
    pub item_id: i64,
    pub title: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaNoteEntry {
    pub key: String,
    pub kind: MediaNoteKind,
    pub id: i64,
    pub title: String,
    pub author: String,
    pub venue: String,
    pub memo: String,
    pub tags: Vec<String>,
    pub watch_status: String,
    pub prev_watch_status: String,
    pub auto_complete_suppressed: bool,
    pub duration_ms: Option<i64>,
    pub last_position_ms: i64,
    pub last_open_time: Option<i64>,
    pub create_time: i64,
    pub update_time: i64,
    pub source_kind: String,
    pub source_label: String,
    pub source_path: String,
    pub cover_path: String,
    pub transcript_status: String,
    pub note_count: i64,
    pub speakers: Vec<String>,
    pub linked_projects: Vec<MediaLinkedProject>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaNoteStatusCounts {
    pub all: i64,
    pub unwatched: i64,
    pub watching: i64,
    pub done: i64,
    pub archived: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaNoteListResponse {
    pub items: Vec<MediaNoteEntry>,
    pub total: usize,
    pub counts: MediaNoteStatusCounts,
    pub continue_items: Vec<MediaNoteEntry>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaNoteTabItem {
    pub id: i64,
    pub content_id: i64,
    pub title: String,
    pub create_time: i64,
    pub update_time: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaNoteDetailResponse {
    pub revision: MediaRevision,
    pub entry: MediaNoteEntry,
    pub meta_info: Value,
    pub transcript: String,
    pub transcript_segments: Value,
    pub speakers: Value,
    pub insights: Value,
    pub summary: String,
    pub note_items: Vec<MediaNoteTabItem>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaNoteCreatePayload {
    pub kind: MediaNoteKind,
    pub title: String,
    pub meta_info: Value,
    pub author: Option<String>,
    pub venue: Option<String>,
    pub memo: Option<String>,
    pub tags: Option<Vec<String>>,
    pub duration_ms: Option<i64>,
    pub cover_path: Option<String>,
    #[serde(skip)]
    pub content_hash: Option<String>,
    pub initial_note_title: Option<String>,
    pub content: Option<Value>,
    pub contracts: Option<Value>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaNoteUpdateMetaPayload {
    pub kind: MediaNoteKind,
    pub id: i64,
    pub title: Option<String>,
    pub author: Option<String>,
    pub venue: Option<String>,
    pub memo: Option<String>,
    pub tags: Option<Vec<String>>,
    pub watch_status: Option<String>,
    pub cover_path: Option<String>,
    pub meta_info: Option<Value>,
    pub duration_ms: Option<i64>,
    #[serde(skip)]
    content_hash: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaNoteRelinkPayload {
    pub kind: MediaNoteKind,
    pub id: i64,
    pub create_time: i64,
    pub expected_url: String,
    pub url: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaNoteBatchUpdatePayload {
    pub refs: Vec<MediaNoteRef>,
    pub watch_status: Option<String>,
    pub add_tags: Option<Vec<String>>,
    pub remove_tags: Option<Vec<String>>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaProgressPayload {
    pub kind: MediaNoteKind,
    pub id: i64,
    pub position_ms: i64,
    pub duration_ms: Option<i64>,
    pub auto_complete: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaProgressResult {
    pub watch_status: String,
    pub auto_completed: bool,
    pub auto_complete_suppressed: bool,
    pub last_open_time: i64,
    pub duration_ms: Option<i64>,
    pub last_position_ms: i64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaSaveTranscriptPayload {
    pub revision: MediaRevision,
    pub kind: MediaNoteKind,
    pub id: i64,
    pub transcript: String,
    pub transcript_segments: Value,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaNoteTabCreatePayload {
    pub kind: MediaNoteKind,
    pub id: i64,
    pub title: Option<String>,
    pub content: Option<Value>,
    pub contracts: Option<Value>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaNoteTabRenamePayload {
    pub id: i64,
    pub kind: MediaNoteKind,
    pub item_id: i64,
    pub title: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaNoteTabDeletePayload {
    pub id: i64,
    pub kind: MediaNoteKind,
    pub item_id: i64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaRefsPayload {
    pub refs: Vec<MediaNoteRef>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaNoteDeleteImpact {
    pub count: usize,
    pub linked_project_count: usize,
    pub note_count: i64,
}

fn valid_watch_status(status: &str) -> Result<&str, String> {
    match status {
        "unwatched" | "watching" | "done" | "archived" => Ok(status),
        _ => Err(format!("MEDIA_INVALID_STATUS: unsupported status {status}")),
    }
}

fn safe_prev_status(raw: &str) -> &str {
    match raw {
        "unwatched" | "watching" | "done" => raw,
        _ => "watching",
    }
}

fn normalize_tags(tags: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for raw in tags {
        let trimmed = raw
            .split('/')
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join("/");
        if !trimmed.is_empty() && seen.insert(trimmed.clone()) {
            out.push(trimmed);
        }
    }
    out
}

fn classify_source(meta: &Value, kind: MediaNoteKind) -> (String, String, String) {
    let obj = meta.as_object();
    let typ = obj
        .and_then(|m| m.get("type"))
        .and_then(|v| v.as_str())
        .unwrap_or("local");

    match typ {
        "recording" => {
            let path = obj
                .and_then(|m| m.get("resourcePath").or_else(|| m.get("filePath")))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            ("recording".into(), "录音".into(), path)
        }
        "remote" => {
            let url = obj
                .and_then(|m| m.get("url"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            ("remote".into(), "远程".into(), url)
        }
        "local" => {
            let path = obj
                .and_then(|m| m.get("filePath").or_else(|| m.get("resourcePath")))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let label = std::path::Path::new(&path)
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| e.to_ascii_uppercase())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| {
                    if kind == MediaNoteKind::Video {
                        "MP4".into()
                    } else {
                        "音频".into()
                    }
                });
            ("local".into(), label, path)
        }
        plugin_id => {
            let url = obj
                .and_then(|m| m.get("url"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let label = obj
                .and_then(|m| m.get("providerName"))
                .and_then(|v| v.as_str())
                .map(|s| s.to_string())
                .unwrap_or_else(|| match plugin_id {
                    "bilibili" => "Bilibili".into(),
                    "youtube" => "YouTube".into(),
                    "xiaoyuzhou" => "小宇宙".into(),
                    "openlist" => "OpenList".into(),
                    "quark-drive" => "夸克网盘".into(),
                    other => other.to_string(),
                });
            ("plugin".into(), label, url)
        }
    }
}

fn fallback_title(raw_title: &str, meta: &Value, kind: MediaNoteKind, id: i64) -> String {
    let trimmed = raw_title.trim();
    if !trimmed.is_empty() {
        return trimmed.to_string();
    }
    if let Some(meta_title) = meta
        .get("title")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return meta_title.to_string();
    }
    if let Some(name) = meta
        .get("fileName")
        .or_else(|| meta.get("filePath"))
        .and_then(|v| v.as_str())
        .and_then(|p| std::path::Path::new(p).file_stem())
        .and_then(|s| s.to_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return name.to_string();
    }
    match kind {
        MediaNoteKind::Video => format!("未命名视频 #{id}"),
        MediaNoteKind::Audio => format!("未命名音频 #{id}"),
    }
}

fn parse_speakers_list(raw: Option<&str>) -> Vec<String> {
    let Some(text) = raw.filter(|s| !s.trim().is_empty()) else {
        return Vec::new();
    };
    let Ok(Value::Object(map)) = serde_json::from_str::<Value>(text) else {
        return Vec::new();
    };
    map.values()
        .filter_map(|v| v.as_str().map(str::trim).filter(|s| !s.is_empty()))
        .map(str::to_string)
        .collect()
}

const HAS_TRANSCRIPT:&str="trim(coalesce(transcript,''))<>'' OR trim(coalesce(transcript_segments,'')) NOT IN ('','[]') OR trim(coalesce(transcript_word_segments,'')) NOT IN ('','[]')";

fn load_linked_projects(
    db: &Connection,
    kind: MediaNoteKind,
    ids: Option<&str>,
) -> Result<HashMap<i64, Vec<MediaLinkedProject>>, String> {
    let mut stmt=db.prepare("SELECT i.id,i.ref_id,p.id,p.title FROM project_item i
         JOIN json_each(coalesce(nullif(i.projects,''),'[]')) j JOIN project p ON p.id=j.value
         WHERE (i.project_item_type=?1 OR i.ref_type=?1) AND i.ref_id IS NOT NULL AND (?2 IS NULL OR i.ref_id IN (SELECT value FROM json_each(?2)))").map_err(|e|e.to_string())?;
    let rows = stmt
        .query_map(params![kind.project_item_type(), ids], |r| {
            Ok((
                r.get(1)?,
                MediaLinkedProject {
                    item_id: r.get(0)?,
                    id: r.get(2)?,
                    title: r.get(3)?,
                },
            ))
        })
        .map_err(|e| e.to_string())?;
    let mut map: HashMap<i64, Vec<MediaLinkedProject>> = HashMap::new();
    for row in rows {
        let (id, link) = row.map_err(|e| e.to_string())?;
        let links = map.entry(id).or_default();
        if !links.iter().any(|p| p.id == link.id) {
            links.push(link);
        }
    }
    Ok(map)
}

fn query_table_entries(
    conn: &Connection,
    kind: MediaNoteKind,
    ids: Option<&[i64]>,
) -> Result<Vec<MediaNoteEntry>, String> {
    let filter = ids.map(|values| serde_json::json!(values).to_string());
    let linked_map = load_linked_projects(conn, kind, filter.as_deref())?;
    let cover_expr = if kind == MediaNoteKind::Video {
        "COALESCE(cover_path, '')"
    } else {
        "''"
    };
    let where_clause = if ids.is_some() {
        "WHERE id IN (SELECT value FROM json_each(?1))"
    } else {
        ""
    };
    let item_filter = if ids.is_some() {
        format!(
            "WHERE {} IN (SELECT value FROM json_each(?1))",
            kind.item_fk_col()
        )
    } else {
        String::new()
    };
    let sql = format!(
        "SELECT id, create_time, update_time, meta_info, ({HAS_TRANSCRIPT}), coalesce(cnt,0), speakers,
                title, tags, watch_status, prev_watch_status, auto_complete_suppressed,
                author, venue, memo, duration_ms, last_position_ms, last_open_time, {cover_expr}
         FROM {tbl} LEFT JOIN (SELECT {fk} AS source,COUNT(*) AS cnt FROM {items} {item_filter} GROUP BY {fk}) ON source=id {where_clause}",
        tbl = kind.table(),fk=kind.item_fk_col(),items=kind.item_table()
    );
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| db_err("MEDIA_QUERY_FAILED", "prepare media query", e))?;

    let mut out = Vec::new();
    let mapper = |row: &rusqlite::Row<'_>| -> rusqlite::Result<MediaNoteEntry> {
        let id: i64 = row.get(0)?;
        let create_time: i64 = row.get(1)?;
        let update_time: i64 = row.get(2)?;
        let meta_raw: String = row.get(3)?;
        let has_transcript: bool = row.get(4)?;
        let speakers_raw: Option<String> = row.get(6)?;
        let raw_title: String = row.get::<_, Option<String>>(7)?.unwrap_or_default();
        let tags = parse_string_array(row.get(8)?);
        let watch_status: String = row
            .get::<_, Option<String>>(9)?
            .unwrap_or_else(|| "unwatched".into());
        let prev_watch_status: String = row
            .get::<_, Option<String>>(10)?
            .unwrap_or_else(|| "watching".into());
        let auto_complete_suppressed = row.get::<_, i64>(11).unwrap_or(0) != 0;
        let author: String = row.get::<_, Option<String>>(12)?.unwrap_or_default();
        let venue: String = row.get::<_, Option<String>>(13)?.unwrap_or_default();
        let memo: String = row.get::<_, Option<String>>(14)?.unwrap_or_default();
        let duration_ms: Option<i64> = row.get(15)?;
        let last_position_ms: i64 = row.get::<_, Option<i64>>(16)?.unwrap_or(0);
        let last_open_time: Option<i64> = row.get(17)?;
        let cover_path: String = row.get::<_, Option<String>>(18)?.unwrap_or_default();

        let meta_val = serde_json::from_str::<Value>(&meta_raw)
            .unwrap_or_else(|_| serde_json::json!({ "type": "local", "filePath": "" }));
        let (source_kind, source_label, source_path) = classify_source(&meta_val, kind);
        let title = fallback_title(&raw_title, &meta_val, kind, id);
        let cover_path = if cover_path.is_empty() {
            meta_val[if kind == MediaNoteKind::Video {
                "thumbnail"
            } else {
                "cover"
            }]
            .as_str()
            .unwrap_or_default()
            .to_owned()
        } else {
            cover_path
        };
        let transcript_status = if has_transcript {
            "ready".into()
        } else {
            "none".into()
        };

        Ok(MediaNoteEntry {
            key: format!("{}:{id}", kind.key_prefix()),
            kind,
            id,
            title,
            author,
            venue,
            memo,
            tags,
            watch_status,
            prev_watch_status,
            auto_complete_suppressed,
            duration_ms,
            last_position_ms,
            last_open_time,
            create_time,
            update_time,
            source_kind,
            source_label,
            source_path,
            cover_path,
            transcript_status,
            note_count: row.get(5)?,
            speakers: parse_speakers_list(speakers_raw.as_deref()),
            linked_projects: linked_map.get(&id).cloned().unwrap_or_default(),
        })
    };

    if let Some(id) = filter {
        let rows = stmt
            .query_map([id], mapper)
            .map_err(|e| db_err("MEDIA_QUERY_FAILED", "query single media", e))?;
        for r in rows {
            out.push(r.map_err(|e| db_err("MEDIA_QUERY_FAILED", "read single media", e))?);
        }
    } else {
        let rows = stmt
            .query_map([], mapper)
            .map_err(|e| db_err("MEDIA_QUERY_FAILED", "query media list", e))?;
        for r in rows {
            out.push(r.map_err(|e| db_err("MEDIA_QUERY_FAILED", "read media list", e))?);
        }
    }
    Ok(out)
}

fn list_media_notes_in(conn: &Connection) -> Result<MediaNoteListResponse, String> {
    let mut items = query_table_entries(conn, MediaNoteKind::Video, None)?;
    items.extend(query_table_entries(conn, MediaNoteKind::Audio, None)?);

    items.sort_by(|a, b| {
        let ta = a.last_open_time.unwrap_or(a.update_time);
        let tb = b.last_open_time.unwrap_or(b.update_time);
        tb.cmp(&ta).then_with(|| b.id.cmp(&a.id))
    });

    let mut counts = MediaNoteStatusCounts {
        all: 0,
        unwatched: 0,
        watching: 0,
        done: 0,
        archived: 0,
    };
    for it in &items {
        match it.watch_status.as_str() {
            "unwatched" => {
                counts.unwatched += 1;
                counts.all += 1;
            }
            "watching" => {
                counts.watching += 1;
                counts.all += 1;
            }
            "done" => {
                counts.done += 1;
                counts.all += 1;
            }
            "archived" => counts.archived += 1,
            _ => counts.all += 1,
        }
    }

    let continue_items = items
        .iter()
        .filter(|it| it.watch_status == "watching")
        .take(3)
        .cloned()
        .collect();

    let total = items.len();
    Ok(MediaNoteListResponse {
        items,
        total,
        counts,
        continue_items,
    })
}

fn load_note_items(
    conn: &Connection,
    kind: MediaNoteKind,
    id: i64,
) -> Result<Vec<MediaNoteTabItem>, String> {
    let sql = format!(
        "SELECT id, content_id, title, create_time, update_time FROM {tbl} WHERE {fk} = ?1 ORDER BY create_time ASC, id ASC",
        tbl = kind.item_table(),
        fk = kind.item_fk_col()
    );
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| db_err("MEDIA_QUERY_FAILED", "prepare note items", e))?;
    let rows = stmt
        .query_map([id], |r| {
            Ok(MediaNoteTabItem {
                id: r.get(0)?,
                content_id: r.get(1)?,
                title: r.get::<_, Option<String>>(2)?.unwrap_or_default(),
                create_time: r.get(3)?,
                update_time: r.get(4)?,
            })
        })
        .map_err(|e| db_err("MEDIA_QUERY_FAILED", "query note items", e))?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r.map_err(|e| db_err("MEDIA_QUERY_FAILED", "read note item", e))?);
    }
    Ok(out)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MediaRevision {
    update_time: i64,
    content_hash: String,
    source_hash: String,
}

fn get_media_detail_in(
    conn: &Connection,
    kind: MediaNoteKind,
    id: i64,
) -> Result<MediaNoteDetailResponse, String> {
    let entry = query_table_entries(conn, kind, Some(&[id]))?
        .into_iter()
        .next()
        .ok_or_else(|| "MEDIA_NOT_FOUND: media note does not exist".to_string())?;

    let summary_expr = if kind == MediaNoteKind::Video {
        "COALESCE(summary, '')"
    } else {
        "''"
    };
    let sql = format!(
        "SELECT meta_info, COALESCE(transcript, ''), COALESCE(transcript_segments, ''),
                COALESCE(speakers, ''), COALESCE(insights, ''), {summary_expr}, content_hash
         FROM {tbl} WHERE id = ?1",
        tbl = kind.table()
    );
    let (meta_raw, transcript, segs_raw, speakers_raw, insights_raw, summary, content_hash): (
        String,
        String,
        String,
        String,
        String,
        String,
        String,
    ) = conn
        .query_row(&sql, [id], |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get(4)?,
                r.get(5)?,
                r.get(6)?,
            ))
        })
        .map_err(|e| db_err("MEDIA_QUERY_FAILED", "read media detail", e))?;

    let meta_info = serde_json::from_str::<Value>(&meta_raw).unwrap_or_else(|_| Value::Null);
    let transcript_segments =
        serde_json::from_str::<Value>(&segs_raw).unwrap_or_else(|_| Value::Array(Vec::new()));
    let speakers =
        serde_json::from_str::<Value>(&speakers_raw).unwrap_or_else(|_| serde_json::json!({}));
    let insights = serde_json::from_str::<Value>(&insights_raw).unwrap_or_else(|_| Value::Null);
    let note_items = load_note_items(conn, kind, id)?;

    Ok(MediaNoteDetailResponse {
        revision: MediaRevision {
            update_time: entry.update_time,
            content_hash,
            source_hash: format!("{:x}", Sha256::digest(meta_raw.as_bytes())),
        },
        entry,
        meta_info,
        transcript,
        transcript_segments,
        speakers,
        insights,
        summary,
        note_items,
    })
}

fn safe_remote(value: &str) -> bool {
    (value.starts_with("http://") || value.starts_with("https://"))
        && url::Url::parse(value)
            .is_ok_and(|u| u.has_host() && u.username().is_empty() && u.password().is_none())
}

fn check_cover(db: &Connection, value: &str) -> Result<(), String> {
    if value.is_empty() || safe_remote(value) {
        return Ok(());
    }
    if !value.starts_with("tau-resource:") {
        return Err("MEDIA_INVALID_COVER".into());
    }
    library_resources::check_managed_reference(db, value)
}

fn original(meta: &Value) -> Result<Option<&str>, String> {
    let invalid = "MEDIA_INVALID_SOURCE";
    let field = match meta["type"].as_str().ok_or(invalid)? {
        "local" => "filePath",
        "recording" if meta["resourcePath"] == "" => return Ok(None),
        "recording" => "resourcePath",
        "remote" if !meta["url"].as_str().is_some_and(safe_remote) => return Err(invalid.into()),
        "" | "image" => return Err(invalid.into()),
        _ => return Ok(None),
    };
    Ok(Some(
        meta[field]
            .as_str()
            .filter(|s| s.starts_with("tau-resource:"))
            .ok_or(invalid)?,
    ))
}

fn hash_original(
    app: &AppHandle,
    context: &DatabaseCommandContext,
    meta: &Value,
) -> Result<Option<String>, String> {
    let Some(reference) = original(meta)? else {
        return Ok(None);
    };
    let scope = library_resources::ResourceScope {
        expected_database_name: context.database.clone(),
        expected_generation: context.generation.clone(),
        expected_source_id: None,
    };
    let path =
        library_resources::resolve_local_file(app, &scope, reference)?.ok_or("RESOURCE_PENDING")?;
    hash_file(&path).map(Some)
}

fn hash_file(path: &std::path::Path) -> Result<String, String> {
    let mut file = std::fs::File::open(path).map_err(|e| e.to_string())?;
    let mut hash = Sha256::new();
    std::io::copy(&mut file, &mut hash).map_err(|e| e.to_string())?;
    Ok(format!("sha256:{:x}", hash.finalize()))
}

fn check_source(db: &Connection, meta: &Value, hash: &str) -> Result<(), String> {
    if let Some(reference) = original(meta)? {
        if hash.len() != 71
            || !hash.starts_with("sha256:")
            || library_resources::read_manifest(db, reference)?.is_none()
        {
            return Err("MEDIA_ORIGINAL_MISSING".into());
        }
    }
    for field in ["thumbnail", "cover"] {
        if let Some(cover) = meta[field].as_str() {
            check_cover(db, cover)?;
        }
    }
    Ok(())
}

fn default_empty_content() -> Value {
    Value::Array(Vec::new())
}

fn create_media_note_in(
    conn: &mut Connection,
    payload: MediaNoteCreatePayload,
) -> Result<MediaNoteDetailResponse, String> {
    let tx = super::capture::transaction(conn)
        .map_err(|e| db_err("MEDIA_CREATE_FAILED", "begin transaction", e))?;
    let now = now_millis();
    let meta_json = serde_json::to_string(&payload.meta_info)
        .map_err(|e| db_err("MEDIA_CREATE_FAILED", "serialize meta_info", e))?;
    let tags_json = serde_json::to_string(&normalize_tags(&payload.tags.unwrap_or_default()))
        .map_err(|e| db_err("MEDIA_CREATE_FAILED", "serialize tags", e))?;
    let title = payload.title.trim().to_string();
    let author = payload.author.unwrap_or_default();
    let venue = payload.venue.unwrap_or_default();
    let memo = payload.memo.unwrap_or_default();
    let content_hash = payload.content_hash.unwrap_or_default();

    check_source(&tx, &payload.meta_info, &content_hash)?;
    if !content_hash.is_empty() {
        let sql = format!(
            "SELECT id FROM {} WHERE content_hash=?1 LIMIT 1",
            payload.kind.table()
        );
        if let Some(id) = tx
            .query_row(&sql, [&content_hash], |row| row.get(0))
            .optional()
            .map_err(|e| e.to_string())?
        {
            return get_media_detail_in(&tx, payload.kind, id);
        }
    }
    let id = match payload.kind {
        MediaNoteKind::Video => {
            let cover = payload.cover_path.unwrap_or_default();
            check_cover(&tx, &cover)?;
            tx.execute(
                "INSERT INTO video_notes (
                    create_time, update_time, meta_info, title, tags, watch_status, prev_watch_status,
                    auto_complete_suppressed, author, venue, memo, duration_ms, last_position_ms,
                    last_open_time, cover_path, content_hash,speakers
                 ) VALUES (?1, ?1, ?2, ?3, ?4, 'unwatched', 'watching', 0, ?5, ?6, ?7, ?8, 0, ?1, ?9, ?10, '{}')",
                params![
                    now,
                    meta_json,
                    title,
                    tags_json,
                    author,
                    venue,
                    memo,
                    payload.duration_ms,
                    cover,
                    content_hash
                ],
            )
            .map_err(|e| db_err("MEDIA_CREATE_FAILED", "insert video_notes", e))?;
            tx.last_insert_rowid()
        }
        MediaNoteKind::Audio => {
            tx.execute(
                "INSERT INTO audio_note_sources (
                    create_time, update_time, meta_info, duration_ms, title, tags, watch_status,
                    prev_watch_status, auto_complete_suppressed, author, venue, memo,
                    last_position_ms, last_open_time, content_hash,speakers
                 ) VALUES (?1, ?1, ?2, ?3, ?4, ?5, 'unwatched', 'watching', 0, ?6, ?7, ?8, 0, ?1, ?9, '{}')",
                params![
                    now,
                    meta_json,
                    payload.duration_ms,
                    title,
                    tags_json,
                    author,
                    venue,
                    memo,
                    content_hash
                ],
            )
            .map_err(|e| db_err("MEDIA_CREATE_FAILED", "insert audio_note_sources", e))?;
            tx.last_insert_rowid()
        }
    };

    let content = payload.content.unwrap_or_else(default_empty_content);
    let default_contracts = serde_json::json!({});
    let contracts_ref = payload.contracts.as_ref().unwrap_or(&default_contracts);
    let content_id = insert_content_record(&tx, &content, Some(contracts_ref), 0, now)?;
    let note_title = payload
        .initial_note_title
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_default();
    let item_sql = format!(
        "INSERT INTO {tbl} (create_time, update_time, {fk}, content_id, title) VALUES (?1, ?1, ?2, ?3, ?4)",
        tbl = payload.kind.item_table(),
        fk = payload.kind.item_fk_col()
    );
    tx.execute(&item_sql, params![now, id, content_id, note_title])
        .map_err(|e| db_err("MEDIA_CREATE_FAILED", "insert initial note item", e))?;

    write_operation(&tx, payload.kind.project_item_type(), "insert", id, now)?;
    let detail = get_media_detail_in(&tx, payload.kind, id)?;
    tx.commit()
        .map_err(|e| db_err("MEDIA_CREATE_FAILED", "commit transaction", e))?;
    Ok(detail)
}

fn watch_transition(
    entry: &MediaNoteEntry,
    requested: Option<&str>,
) -> Result<(String, String, bool), String> {
    let current = entry.watch_status.as_str();
    let next = match requested {
        None => current,
        Some("unarchive") if current == "archived" => safe_prev_status(&entry.prev_watch_status),
        Some("unarchive") => current,
        Some(value) => valid_watch_status(value)?,
    };
    let previous = if next == "archived" && current != "archived" {
        current
    } else {
        &entry.prev_watch_status
    };
    let suppressed = next != "done"
        && (entry.auto_complete_suppressed
            || (current == "done" && matches!(next, "watching" | "unwatched")));
    Ok((next.to_owned(), previous.to_owned(), suppressed))
}

fn relink_remote_in(conn: &mut Connection, payload: MediaNoteRelinkPayload) -> Result<(), String> {
    // 音频由系统播放器直读，视频遵循原生代理的地址限制。
    if !safe_remote(&payload.url)
        || (payload.kind == MediaNoteKind::Video
            && !url::Url::parse(&payload.url)
                .is_ok_and(|url| crate::media_network::allowed_url(&url)))
    {
        return Err("MEDIA_INVALID_SOURCE".into());
    }
    let tx = super::capture::transaction(conn)
        .map_err(|e| db_err("MEDIA_UPDATE_FAILED", "begin transaction", e))?;
    let sql = format!(
        "UPDATE {} SET meta_info=json_set(meta_info,'$.url',?1)
         WHERE id=?2 AND create_time=?3 AND json_extract(meta_info,'$.type')='remote'
           AND json_extract(meta_info,'$.url')=?4",
        payload.kind.table()
    );
    let changed = tx
        .execute(
            &sql,
            params![
                payload.url,
                payload.id,
                payload.create_time,
                payload.expected_url
            ],
        )
        .map_err(|e| db_err("MEDIA_UPDATE_FAILED", "update remote URL", e))?;
    if changed != 1 {
        return Err("MEDIA_SOURCE_CHANGED".into());
    }
    write_operation(
        &tx,
        payload.kind.project_item_type(),
        "update",
        payload.id,
        now_millis(),
    )?;
    tx.commit()
        .map_err(|e| db_err("MEDIA_UPDATE_FAILED", "commit transaction", e))
}

fn update_media_meta_in(
    conn: &mut Connection,
    payload: MediaNoteUpdateMetaPayload,
) -> Result<MediaNoteEntry, String> {
    let tx = super::capture::transaction(conn)
        .map_err(|e| db_err("MEDIA_UPDATE_FAILED", "begin transaction", e))?;

    let current = query_table_entries(&tx, payload.kind, Some(&[payload.id]))?
        .into_iter()
        .next()
        .ok_or_else(|| "MEDIA_NOT_FOUND: media note does not exist".to_string())?;

    let (next_status, next_prev, suppressed) =
        watch_transition(&current, payload.watch_status.as_deref())?;
    let tags = payload
        .tags
        .map(|t| normalize_tags(&t))
        .unwrap_or(current.tags);
    let tags_json = serde_json::to_string(&tags)
        .map_err(|e| db_err("MEDIA_UPDATE_FAILED", "serialize tags", e))?;

    let sql = format!(
        "UPDATE {tbl}
         SET title = coalesce(?1,title), author = coalesce(?2,author), venue = coalesce(?3,venue), memo = coalesce(?4,memo), tags = ?5,
             watch_status = ?6, prev_watch_status = ?7, auto_complete_suppressed=?9
         WHERE id = ?8",
        tbl = payload.kind.table()
    );
    tx.execute(
        &sql,
        params![
            payload.title,
            payload.author,
            payload.venue,
            payload.memo,
            tags_json,
            next_status,
            next_prev,
            payload.id,
            suppressed
        ],
    )
    .map_err(|e| db_err("MEDIA_UPDATE_FAILED", "update metadata", e))?;

    if payload.kind == MediaNoteKind::Video {
        if let Some(cover) = payload.cover_path {
            check_cover(&tx, &cover)?;
            tx.execute(
                "UPDATE video_notes SET cover_path = ?1 WHERE id = ?2",
                params![cover, payload.id],
            )
            .map_err(|e| db_err("MEDIA_UPDATE_FAILED", "update cover_path", e))?;
        }
    }

    if let Some(meta) = payload.meta_info {
        let hash = payload.content_hash.unwrap_or_default();
        check_source(&tx, &meta, &hash)?;
        if payload.kind != MediaNoteKind::Audio || meta["type"] != "recording" || hash.is_empty() {
            return Err("MEDIA_INVALID_RECORDING".into());
        }
        let changes=tx.execute("UPDATE audio_note_sources SET meta_info=?1,duration_ms=?2,content_hash=?3,update_time=MAX(update_time+1,?4)
            WHERE id=?5 AND json_extract(meta_info,'$.type')='recording' AND json_extract(meta_info,'$.resourcePath')=''",
            params![meta.to_string(),payload.duration_ms.filter(|d|*d>0),hash,now_millis(),payload.id]).map_err(|e|e.to_string())?;
        if changes != 1 {
            return Err("MEDIA_SOURCE_CHANGED".into());
        }
    }

    let updated = query_table_entries(&tx, payload.kind, Some(&[payload.id]))?
        .into_iter()
        .next()
        .ok_or_else(|| "MEDIA_NOT_FOUND: media note does not exist".to_string())?;
    tx.commit()
        .map_err(|e| db_err("MEDIA_UPDATE_FAILED", "commit transaction", e))?;
    Ok(updated)
}

fn selected_entries(db: &Connection, refs: &[MediaNoteRef]) -> Result<Vec<MediaNoteEntry>, String> {
    let mut entries = vec![];
    for kind in [MediaNoteKind::Video, MediaNoteKind::Audio] {
        let ids = refs
            .iter()
            .filter(|r| r.kind == kind)
            .map(|r| r.id)
            .collect::<Vec<_>>();
        if !ids.is_empty() {
            entries.extend(query_table_entries(db, kind, Some(&ids))?);
        }
    }
    Ok(entries)
}

fn batch_update_in(
    conn: &mut Connection,
    payload: MediaNoteBatchUpdatePayload,
) -> Result<usize, String> {
    if payload.refs.is_empty() {
        return Ok(0);
    }
    let tx = super::capture::transaction(conn)
        .map_err(|e| db_err("MEDIA_BATCH_FAILED", "begin transaction", e))?;
    let add_tags = normalize_tags(&payload.add_tags.unwrap_or_default());
    let remove_set: HashSet<String> = normalize_tags(&payload.remove_tags.unwrap_or_default())
        .into_iter()
        .collect();

    let mut updated = 0;
    for current in selected_entries(&tx, &payload.refs)? {
        let r = MediaNoteRef {
            kind: current.kind,
            id: current.id,
        };
        let (next_status, next_prev, suppressed) =
            watch_transition(&current, payload.watch_status.as_deref())?;
        let mut tags: Vec<String> = current
            .tags
            .into_iter()
            .filter(|t| !remove_set.contains(t))
            .collect();
        for add in &add_tags {
            if !tags.contains(add) {
                tags.push(add.clone());
            }
        }
        let tags_json = serde_json::to_string(&tags)
            .map_err(|e| db_err("MEDIA_BATCH_FAILED", "serialize tags", e))?;

        let sql = format!(
            "UPDATE {tbl} SET tags = ?1, watch_status = ?2, prev_watch_status = ?3, auto_complete_suppressed=?5 WHERE id = ?4",
            tbl = r.kind.table()
        );
        tx.execute(
            &sql,
            params![tags_json, next_status, next_prev, r.id, suppressed],
        )
        .map_err(|e| db_err("MEDIA_BATCH_FAILED", "update row", e))?;
        updated += 1;
    }

    tx.commit()
        .map_err(|e| db_err("MEDIA_BATCH_FAILED", "commit transaction", e))?;
    Ok(updated)
}

fn record_progress_in(
    conn: &mut Connection,
    payload: MediaProgressPayload,
) -> Result<MediaProgressResult, String> {
    let tx = super::capture::transaction(conn)
        .map_err(|e| db_err("MEDIA_PROGRESS_FAILED", "begin transaction", e))?;

    let sql = format!(
        "SELECT watch_status, prev_watch_status, auto_complete_suppressed, duration_ms
         FROM {tbl} WHERE id = ?1",
        tbl = payload.kind.table()
    );
    let row: Option<(String, String, i64, Option<i64>)> = tx
        .query_row(&sql, [payload.id], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
        })
        .optional()
        .map_err(|e| db_err("MEDIA_PROGRESS_FAILED", "read row", e))?;
    let Some((cur_status, cur_prev, suppressed_raw, stored_dur)) = row else {
        return Err("MEDIA_NOT_FOUND: media note does not exist".into());
    };

    let pos = payload.position_ms.max(0);
    let total = payload.duration_ms.filter(|&d| d > 0).or(stored_dur);
    let near_end = total.is_some_and(|dur| {
        dur >= 10_000
            && pos > 0
            && (pos as f64 / dur as f64 >= 0.92 || (dur > 30_000 && dur - pos <= 30_000))
    });
    let played = payload.auto_complete == Some(true);
    let suppressed = suppressed_raw != 0 && !(played && total.is_some_and(|d| d > 0) && !near_end);
    let auto_completed = played
        && !suppressed
        && near_end
        && matches!(cur_status.as_str(), "watching" | "unwatched");
    let next_status = if auto_completed {
        "done".to_owned()
    } else if cur_status == "unwatched" && pos > 0 && !near_end {
        "watching".to_owned()
    } else {
        cur_status
    };

    let now = now_millis();
    // 严禁触碰 update_time
    let update_sql = format!(
        "UPDATE {tbl}
         SET last_position_ms = ?1, last_open_time = ?2, duration_ms = COALESCE(?3, duration_ms),
             watch_status = ?4, prev_watch_status = ?5, auto_complete_suppressed = ?6
         WHERE id = ?7",
        tbl = payload.kind.table()
    );
    tx.execute(
        &update_sql,
        params![
            pos,
            now,
            total,
            next_status,
            cur_prev,
            if suppressed { 1 } else { 0 },
            payload.id
        ],
    )
    .map_err(|e| db_err("MEDIA_PROGRESS_FAILED", "update progress", e))?;

    tx.commit()
        .map_err(|e| db_err("MEDIA_PROGRESS_FAILED", "commit transaction", e))?;

    Ok(MediaProgressResult {
        watch_status: next_status,
        auto_completed,
        auto_complete_suppressed: suppressed,
        last_open_time: now,
        duration_ms: total,
        last_position_ms: pos,
    })
}

fn suppress_autocomplete_in(
    conn: &mut Connection,
    kind: MediaNoteKind,
    id: i64,
) -> Result<MediaNoteEntry, String> {
    let tx = super::capture::transaction(conn)
        .map_err(|e| db_err("MEDIA_PROGRESS_FAILED", "begin transaction", e))?;
    let sql = format!(
        "UPDATE {tbl} SET watch_status = 'watching', prev_watch_status = 'watching', auto_complete_suppressed = 1 WHERE id = ?1 AND watch_status='done'",
        tbl = kind.table()
    );
    tx.execute(&sql, [id])
        .map_err(|e| db_err("MEDIA_PROGRESS_FAILED", "suppress autocomplete", e))?;
    let entry = query_table_entries(&tx, kind, Some(&[id]))?
        .into_iter()
        .next()
        .ok_or_else(|| "MEDIA_NOT_FOUND: media note does not exist".to_string())?;
    tx.commit()
        .map_err(|e| db_err("MEDIA_PROGRESS_FAILED", "commit transaction", e))?;
    Ok(entry)
}

fn save_transcript_in(
    conn: &mut Connection,
    payload: MediaSaveTranscriptPayload,
) -> Result<MediaNoteDetailResponse, String> {
    let tx = super::capture::transaction(conn)
        .map_err(|e| db_err("MEDIA_TRANSCRIPT_FAILED", "begin transaction", e))?;
    let now = now_millis();
    let current = get_media_detail_in(&tx, payload.kind, payload.id)?;
    if current.revision != payload.revision || current.entry.transcript_status != "none" {
        return Err("MEDIA_TRANSCRIPT_CONFLICT".into());
    }
    let valid_segment = |s: &Value| {
        matches!((s["start"].as_i64(),s["end"].as_i64()),(Some(start),Some(end)) if start>=0 && end>start)
            && s["text"].as_str().is_some_and(|v| !v.trim().is_empty())
    };
    if payload.transcript.trim().is_empty()
        || !payload
            .transcript_segments
            .as_array()
            .is_some_and(|items| !items.is_empty() && items.iter().all(valid_segment))
    {
        return Err("MEDIA_INVALID_TRANSCRIPT".into());
    }
    let segs_json = serde_json::to_string(&payload.transcript_segments)
        .map_err(|e| db_err("MEDIA_TRANSCRIPT_FAILED", "serialize segments", e))?;
    let sql = format!(
        "UPDATE {tbl}
         SET transcript = ?1, transcript_segments = ?2, update_time = MAX(update_time+1,?3)
         WHERE id = ?4",
        tbl = payload.kind.table()
    );
    tx.execute(
        &sql,
        params![payload.transcript, segs_json, now, payload.id],
    )
    .map_err(|e| db_err("MEDIA_TRANSCRIPT_FAILED", "update transcript", e))?;
    let detail = get_media_detail_in(&tx, payload.kind, payload.id)?;
    tx.commit()
        .map_err(|e| db_err("MEDIA_TRANSCRIPT_FAILED", "commit transaction", e))?;
    Ok(detail)
}

fn check_note_parent(
    db: &Connection,
    kind: MediaNoteKind,
    id: i64,
    item: Option<i64>,
) -> Result<(), String> {
    let sql=format!("SELECT EXISTS(SELECT 1 FROM {} WHERE id=?1) AND (?2 IS NULL OR EXISTS(SELECT 1 FROM {} WHERE id=?2 AND {}=?1))",kind.table(),kind.item_table(),kind.item_fk_col());
    if !db
        .query_row(&sql, params![id, item], |r| r.get::<_, bool>(0))
        .map_err(|e| e.to_string())?
    {
        return Err("MEDIA_NOT_FOUND".into());
    }
    Ok(())
}

fn create_note_tab_in(
    conn: &mut Connection,
    payload: MediaNoteTabCreatePayload,
) -> Result<MediaNoteTabItem, String> {
    let tx = super::capture::transaction(conn)
        .map_err(|e| db_err("MEDIA_NOTE_CREATE_FAILED", "begin transaction", e))?;
    check_note_parent(&tx, payload.kind, payload.id, None)?;
    let now = now_millis();
    let content = payload.content.unwrap_or_else(default_empty_content);
    let default_contracts = serde_json::json!({});
    let contracts_ref = payload.contracts.as_ref().unwrap_or(&default_contracts);
    let content_id = insert_content_record(&tx, &content, Some(contracts_ref), 0, now)?;
    let title = payload.title.unwrap_or_default().trim().to_string();
    let sql = format!(
        "INSERT INTO {tbl} (create_time, update_time, {fk}, content_id, title) VALUES (?1, ?1, ?2, ?3, ?4)",
        tbl = payload.kind.item_table(),
        fk = payload.kind.item_fk_col()
    );
    tx.execute(&sql, params![now, payload.id, content_id, title])
        .map_err(|e| db_err("MEDIA_NOTE_CREATE_FAILED", "insert note item", e))?;
    let item_id = tx.last_insert_rowid();
    tx.commit()
        .map_err(|e| db_err("MEDIA_NOTE_CREATE_FAILED", "commit transaction", e))?;
    Ok(MediaNoteTabItem {
        id: item_id,
        content_id,
        title,
        create_time: now,
        update_time: now,
    })
}

fn rename_note_tab_in(
    conn: &mut Connection,
    payload: MediaNoteTabRenamePayload,
) -> Result<MediaNoteTabItem, String> {
    let tx = super::capture::transaction(conn)
        .map_err(|e| db_err("MEDIA_NOTE_RENAME_FAILED", "begin transaction", e))?;
    check_note_parent(&tx, payload.kind, payload.id, Some(payload.item_id))?;
    let now = now_millis();
    let title = payload.title.trim().to_string();
    let sql = format!(
        "UPDATE {tbl} SET title = ?1, update_time = ?2 WHERE id = ?3",
        tbl = payload.kind.item_table()
    );
    tx.execute(&sql, params![title, now, payload.item_id])
        .map_err(|e| db_err("MEDIA_NOTE_RENAME_FAILED", "update title", e))?;
    let query_sql = format!(
        "SELECT id, content_id, title, create_time, update_time FROM {tbl} WHERE id = ?1",
        tbl = payload.kind.item_table()
    );
    let item = tx
        .query_row(&query_sql, [payload.item_id], |r| {
            Ok(MediaNoteTabItem {
                id: r.get(0)?,
                content_id: r.get(1)?,
                title: r.get::<_, Option<String>>(2)?.unwrap_or_default(),
                create_time: r.get(3)?,
                update_time: r.get(4)?,
            })
        })
        .map_err(|e| db_err("MEDIA_NOTE_RENAME_FAILED", "read updated note item", e))?;
    tx.commit()
        .map_err(|e| db_err("MEDIA_NOTE_RENAME_FAILED", "commit transaction", e))?;
    Ok(item)
}

fn delete_note_tab_in(
    conn: &mut Connection,
    payload: MediaNoteTabDeletePayload,
) -> Result<bool, String> {
    let tx = super::capture::transaction(conn)
        .map_err(|e| db_err("MEDIA_NOTE_DELETE_FAILED", "begin transaction", e))?;
    check_note_parent(&tx, payload.kind, payload.id, Some(payload.item_id))?;
    let query_sql = format!(
        "SELECT content_id FROM {tbl} WHERE id = ?1",
        tbl = payload.kind.item_table()
    );
    let content_id: Option<i64> = tx
        .query_row(&query_sql, [payload.item_id], |r| r.get(0))
        .optional()
        .map_err(|e| db_err("MEDIA_NOTE_DELETE_FAILED", "read content_id", e))?;
    let Some(content_id) = content_id else {
        return Ok(false);
    };
    let del_sql = format!(
        "DELETE FROM {tbl} WHERE id = ?1",
        tbl = payload.kind.item_table()
    );
    tx.execute(&del_sql, [payload.item_id])
        .map_err(|e| db_err("MEDIA_NOTE_DELETE_FAILED", "delete note item", e))?;
    release_content_reference(&tx, content_id)?;
    tx.commit()
        .map_err(|e| db_err("MEDIA_NOTE_DELETE_FAILED", "commit transaction", e))?;
    Ok(true)
}

fn delete_impact_in(
    conn: &Connection,
    refs: &[MediaNoteRef],
) -> Result<MediaNoteDeleteImpact, String> {
    let entries = selected_entries(conn, refs)?;
    Ok(MediaNoteDeleteImpact {
        count: entries.len(),
        linked_project_count: entries.iter().map(|e| e.linked_projects.len()).sum(),
        note_count: entries.iter().map(|e| e.note_count).sum(),
    })
}

fn delete_batch_in(conn: &mut Connection, refs: &[MediaNoteRef]) -> Result<usize, String> {
    if refs.is_empty() {
        return Ok(0);
    }
    let tx = super::capture::transaction(conn)
        .map_err(|e| db_err("MEDIA_DELETE_FAILED", "begin transaction", e))?;
    let now = now_millis();
    let mut deleted = 0usize;

    super::project::remove_media_mounts(&tx, refs, now)?;
    for r in refs {
        let notes = load_note_items(&tx, r.kind, r.id)?;
        let del_items_sql = format!(
            "DELETE FROM {tbl} WHERE {fk} = ?1",
            tbl = r.kind.item_table(),
            fk = r.kind.item_fk_col()
        );
        tx.execute(&del_items_sql, [r.id])
            .map_err(|e| db_err("MEDIA_DELETE_FAILED", "delete note items", e))?;
        for n in notes {
            release_content_reference(&tx, n.content_id)?;
        }

        let domain = r.kind.project_item_type();
        tx.execute(
            "DELETE FROM chat_session WHERE scope=?1 AND domain_ref=?2",
            params![format!("{domain}-chat"), r.id.to_string()],
        )
        .map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM entity_lineage WHERE src_kind=?1 AND src_id=?2 AND relation='discussed_in'",params![domain,r.id.to_string()]).map_err(|e|e.to_string())?;

        let del_src_sql = format!("DELETE FROM {tbl} WHERE id = ?1", tbl = r.kind.table());
        let rows = tx
            .execute(&del_src_sql, [r.id])
            .map_err(|e| db_err("MEDIA_DELETE_FAILED", "delete media source", e))?;
        if rows > 0 {
            write_operation(&tx, r.kind.project_item_type(), "delete", r.id, now)?;
            deleted += 1;
        }
    }

    tx.commit()
        .map_err(|e| db_err("MEDIA_DELETE_FAILED", "commit transaction", e))?;
    Ok(deleted)
}

// ════════════════════════════════════════════════════════════════════════════
// Tauri Commands
// ════════════════════════════════════════════════════════════════════════════

#[tauri::command]
pub async fn media_note_list(
    app: AppHandle,
    context: DatabaseCommandContext,
) -> Result<MediaNoteListResponse, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let conn = open_scoped_database(&app, Some(&context))?;
        list_media_notes_in(&conn)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn media_note_get(
    app: AppHandle,
    payload: MediaNoteRef,
    context: DatabaseCommandContext,
) -> Result<MediaNoteDetailResponse, String> {
    let conn = open_scoped_database(&app, Some(&context))?;
    get_media_detail_in(&conn, payload.kind, payload.id)
}

#[tauri::command]
pub fn media_note_chats(
    app: AppHandle,
    payload: MediaNoteRef,
    context: DatabaseCommandContext,
) -> Result<Vec<RelatedChat>, String> {
    let conn = open_scoped_database(&app, Some(&context))?;
    related_chats(
        &conn,
        payload.kind.project_item_type(),
        &payload.id.to_string(),
    )
    .map_err(|e| db_err("MEDIA_NOTE_CHAT_FAILED", "read chats", e))
}

fn link_chat_in(
    conn: &mut Connection,
    source: &MediaNoteRef,
    created_at: i64,
    session_id: &str,
) -> Result<(), String> {
    let tx = super::capture::transaction(conn)
        .map_err(|e| db_err("MEDIA_NOTE_CHAT_FAILED", "begin transaction", e))?;
    let sql = format!(
        "SELECT 1 FROM {} WHERE id=?1 AND create_time=?2
         AND EXISTS (SELECT 1 FROM chat_session WHERE id=?3 AND scope='main-chat' AND archived=0)",
        source.kind.table()
    );
    tx.query_row(&sql, params![source.id, created_at, session_id], |_| Ok(()))
        .map_err(|e| db_err("MEDIA_NOTE_CHAT_FAILED", "validate source and session", e))?;
    tx.execute(
        "INSERT OR IGNORE INTO entity_lineage (src_kind,src_id,dst_kind,dst_id,relation,create_time)
         VALUES (?1,?2,'chat-session',?3,'discussed_in',?4)",
        params![source.kind.project_item_type(),source.id.to_string(),session_id,now_millis()],
    ).map_err(|e| db_err("MEDIA_NOTE_CHAT_FAILED", "link chat", e))?;
    tx.commit()
        .map_err(|e| db_err("MEDIA_NOTE_CHAT_FAILED", "commit link", e))?;
    Ok(())
}

#[tauri::command]
pub fn media_note_link_chat(
    app: AppHandle,
    payload: MediaNoteRef,
    created_at: i64,
    session_id: String,
    context: DatabaseCommandContext,
) -> Result<(), String> {
    let mut conn = open_scoped_database(&app, Some(&context))?;
    link_chat_in(&mut conn, &payload, created_at, &session_id)
}

#[tauri::command]
pub async fn media_note_create(
    app: AppHandle,
    mut payload: MediaNoteCreatePayload,
    context: DatabaseCommandContext,
) -> Result<MediaNoteDetailResponse, String> {
    tauri::async_runtime::spawn_blocking(move || {
        payload.content_hash = hash_original(&app, &context, &payload.meta_info)?;
        let mut conn = open_scoped_database(&app, Some(&context))?;
        create_media_note_in(&mut conn, payload)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn media_note_relink_remote(
    app: AppHandle,
    payload: MediaNoteRelinkPayload,
    context: DatabaseCommandContext,
) -> Result<(), String> {
    let mut conn = open_scoped_database(&app, Some(&context))?;
    relink_remote_in(&mut conn, payload)
}

#[tauri::command]
pub async fn media_note_update_meta(
    app: AppHandle,
    mut payload: MediaNoteUpdateMetaPayload,
    context: DatabaseCommandContext,
) -> Result<MediaNoteEntry, String> {
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(meta) = &payload.meta_info {
            payload.content_hash = hash_original(&app, &context, meta)?;
        }
        let mut conn = open_scoped_database(&app, Some(&context))?;
        update_media_meta_in(&mut conn, payload)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn media_note_batch_update(
    app: AppHandle,
    payload: MediaNoteBatchUpdatePayload,
    context: DatabaseCommandContext,
) -> Result<usize, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut conn = open_scoped_database(&app, Some(&context))?;
        batch_update_in(&mut conn, payload)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn media_note_record_progress(
    app: AppHandle,
    payload: MediaProgressPayload,
    context: DatabaseCommandContext,
) -> Result<MediaProgressResult, String> {
    let mut conn = open_scoped_database(&app, Some(&context))?;
    record_progress_in(&mut conn, payload)
}

#[tauri::command]
pub fn media_note_suppress_autocomplete(
    app: AppHandle,
    payload: MediaNoteRef,
    context: DatabaseCommandContext,
) -> Result<MediaNoteEntry, String> {
    let mut conn = open_scoped_database(&app, Some(&context))?;
    suppress_autocomplete_in(&mut conn, payload.kind, payload.id)
}

#[tauri::command]
pub fn media_note_save_transcript(
    app: AppHandle,
    payload: MediaSaveTranscriptPayload,
    context: DatabaseCommandContext,
) -> Result<MediaNoteDetailResponse, String> {
    let mut conn = open_scoped_database(&app, Some(&context))?;
    save_transcript_in(&mut conn, payload)
}

#[tauri::command]
pub fn media_note_note_create(
    app: AppHandle,
    payload: MediaNoteTabCreatePayload,
    context: DatabaseCommandContext,
) -> Result<MediaNoteTabItem, String> {
    let mut conn = open_scoped_database(&app, Some(&context))?;
    create_note_tab_in(&mut conn, payload)
}

#[tauri::command]
pub fn media_note_note_rename(
    app: AppHandle,
    payload: MediaNoteTabRenamePayload,
    context: DatabaseCommandContext,
) -> Result<MediaNoteTabItem, String> {
    let mut conn = open_scoped_database(&app, Some(&context))?;
    rename_note_tab_in(&mut conn, payload)
}

#[tauri::command]
pub fn media_note_note_delete(
    app: AppHandle,
    payload: MediaNoteTabDeletePayload,
    context: DatabaseCommandContext,
) -> Result<bool, String> {
    let mut conn = open_scoped_database(&app, Some(&context))?;
    delete_note_tab_in(&mut conn, payload)
}

#[tauri::command]
pub async fn media_note_delete_impact(
    app: AppHandle,
    payload: MediaRefsPayload,
    context: DatabaseCommandContext,
) -> Result<MediaNoteDeleteImpact, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let conn = open_scoped_database(&app, Some(&context))?;
        delete_impact_in(&conn, &payload.refs)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn media_note_delete_batch(
    app: AppHandle,
    payload: MediaRefsPayload,
    context: DatabaseCommandContext,
) -> Result<usize, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut conn = open_scoped_database(&app, Some(&context))?;
        let removed = delete_batch_in(&mut conn, &payload.refs)?;
        let mut index = super::reconcile::IndexScope::default();
        index.observe("project_item", None);
        super::reconcile::enqueue(&app, &context.database, index);
        Ok(removed)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup_db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(include_str!(
            "../../../../../packages/db-schema/schema/main.sql"
        ))
        .unwrap();
        conn
    }

    #[test]
    fn relinking_remote_media_preserves_notes_progress_and_captures_only_the_accepted_change() {
        for kind in [MediaNoteKind::Audio, MediaNoteKind::Video] {
            let mut db = setup_db();
            let old = "https://example.org/media?sig=old";
            let lan = "http://192.168.1.9/media?sig=a%2Bb&part=2";
            let created = create_media_note_in(
                &mut db,
                serde_json::from_value(serde_json::json!({
                    "kind": kind, "title": "第一节", "durationMs": 60000,
                    "metaInfo": { "type": "remote", "url": old, "title": "课程" }
                }))
                .unwrap(),
            )
            .unwrap();
            let id = created.entry.id;
            let before = save_transcript_in(
                &mut db,
                MediaSaveTranscriptPayload {
                    kind,
                    id,
                    revision: created.revision,
                    transcript: "开场".into(),
                    transcript_segments: serde_json::json!([{"start":0,"end":1000,"text":"开场"}]),
                },
            )
            .unwrap();
            record_progress_in(
                &mut db,
                MediaProgressPayload {
                    kind,
                    id,
                    position_ms: 24000,
                    duration_ms: None,
                    auto_complete: Some(true),
                },
            )
            .unwrap();
            super::super::capture::enable_for_test(&mut db, &[kind.table()]);
            let replacement = |url: &str| {
                serde_json::from_value(serde_json::json!({
                    "kind": kind, "id": id, "createTime": created.entry.create_time,
                    "expectedUrl": old, "url": url
                }))
                .unwrap()
            };
            let new = match kind {
                MediaNoteKind::Audio => lan,
                MediaNoteKind::Video => {
                    assert!(relink_remote_in(&mut db, replacement(lan)).is_err());
                    "https://example.org/media?sig=a%2Bb&part=2"
                }
            };
            relink_remote_in(&mut db, replacement(new)).unwrap();
            assert!(relink_remote_in(&mut db, replacement("https://example.org/late")).is_err());
            let after = get_media_detail_in(&db, kind, id).unwrap();
            assert_eq!(after.entry.source_path, new);
            assert_eq!(after.meta_info["title"], "课程");
            assert_ne!(after.revision.source_hash, before.revision.source_hash);
            assert_eq!(after.entry.create_time, before.entry.create_time);
            assert_eq!(after.entry.update_time, before.entry.update_time);
            assert_eq!(
                after.note_items[0].content_id,
                before.note_items[0].content_id
            );
            assert_eq!(after.transcript_segments, before.transcript_segments);
            assert_eq!(after.entry.last_position_ms, 24000);
            assert_eq!(after.entry.watch_status, "watching");
            assert_eq!(super::super::capture::pending_for_test(&db), 1);
        }
    }

    #[test]
    fn remote_relink_refuses_stale_or_invalid_targets_and_rolls_back_if_logging_fails() {
        let mut db = setup_db();
        let old = "https://example.org/episode";
        let entry = create_audio(&mut db, serde_json::json!({"type":"remote","url":old}))
            .unwrap()
            .entry;
        let plugin = create_audio(&mut db, serde_json::json!({"type":"provider","url":old}))
            .unwrap()
            .entry;
        let request = |target: &MediaNoteEntry| MediaNoteRelinkPayload {
            kind: target.kind,
            id: target.id,
            create_time: target.create_time,
            expected_url: old.into(),
            url: "https://example.org/new".into(),
        };
        super::super::capture::enable_for_test(&mut db, &["audio_note_sources"]);
        let mut stale = request(&entry);
        stale.create_time += 1;
        assert!(relink_remote_in(&mut db, stale).is_err());
        assert!(relink_remote_in(&mut db, request(&plugin)).is_err());
        for url in ["file:///tmp/a", "https://user@example.org/a", "https://"] {
            let mut invalid = request(&entry);
            invalid.url = url.into();
            assert!(relink_remote_in(&mut db, invalid).is_err());
        }
        db.execute_batch(
            "CREATE TEMP TRIGGER fail_log BEFORE INSERT ON operation
             BEGIN SELECT RAISE(ABORT, 'operation failure'); END;",
        )
        .unwrap();
        let err = relink_remote_in(&mut db, request(&entry)).unwrap_err();
        assert!(err.contains("operation failure"));
        let unchanged = get_media_detail_in(&db, entry.kind, entry.id).unwrap();
        assert_eq!(unchanged.entry.source_path, old);
        assert_eq!(super::super::capture::pending_for_test(&db), 0);
    }

    #[test]
    fn media_short_recording_and_manual_undo_do_not_auto_complete() {
        let mut db = setup_db();
        let entry = create_audio(
            &mut db,
            serde_json::json!({"type":"recording","resourcePath":""}),
        )
        .unwrap()
        .entry;
        let mut progress = MediaProgressPayload {
            kind: entry.kind,
            id: entry.id,
            position_ms: 9999,
            duration_ms: Some(9999),
            auto_complete: Some(true),
        };
        assert!(
            !record_progress_in(&mut db, progress.clone())
                .unwrap()
                .auto_completed
        );
        progress.duration_ms = Some(10000);
        assert!(
            record_progress_in(&mut db, progress.clone())
                .unwrap()
                .auto_completed
        );
        let change = |status: &str| MediaNoteBatchUpdatePayload {
            refs: vec![MediaNoteRef {
                kind: entry.kind,
                id: entry.id,
            }],
            watch_status: Some(status.to_owned()),
            add_tags: None,
            remove_tags: None,
        };
        batch_update_in(&mut db, change("watching")).unwrap();
        batch_update_in(&mut db, change("archived")).unwrap();
        batch_update_in(&mut db, change("unarchive")).unwrap();
        let resumed = record_progress_in(&mut db, progress).unwrap();
        assert_eq!(resumed.watch_status, "watching");
        assert!(resumed.auto_complete_suppressed);
    }

    #[test]
    fn progress_state_machine_auto_completes_and_never_touches_update_time() {
        let mut conn = setup_db();
        let created = create_media_note_in(
            &mut conn,
            MediaNoteCreatePayload {
                kind: MediaNoteKind::Video,
                title: "Tokio 调度器".into(),
                meta_info: serde_json::json!({ "type": "bilibili", "bvid": "BV1xx", "cid": "1" }),
                author: Some("Jon".into()),
                venue: Some("Bilibili".into()),
                memo: None,
                tags: Some(vec!["技术/Rust".into()]),
                duration_ms: Some(100_000),
                cover_path: None,
                content_hash: None,
                initial_note_title: None,
                content: None,
                contracts: None,
            },
        )
        .unwrap();

        let original_update_time = created.entry.update_time;
        assert_eq!(created.entry.watch_status, "unwatched");

        // 播放到 50% -> watching，不动 update_time
        let mid = record_progress_in(
            &mut conn,
            MediaProgressPayload {
                kind: MediaNoteKind::Video,
                id: created.entry.id,
                position_ms: 50_000,
                duration_ms: Some(100_000),
                auto_complete: Some(true),
            },
        )
        .unwrap();
        assert_eq!(mid.watch_status, "watching");
        assert!(!mid.auto_completed);

        // 播放到 95% -> done + auto_completed = true
        let end = record_progress_in(
            &mut conn,
            MediaProgressPayload {
                kind: MediaNoteKind::Video,
                id: created.entry.id,
                position_ms: 95_000,
                duration_ms: Some(100_000),
                auto_complete: Some(true),
            },
        )
        .unwrap();
        assert_eq!(end.watch_status, "done");
        assert!(end.auto_completed);

        // 撤回自动完播后停留在完成区不会再次自动触发
        let suppressed =
            suppress_autocomplete_in(&mut conn, MediaNoteKind::Video, created.entry.id).unwrap();
        assert_eq!(suppressed.watch_status, "watching");
        assert!(suppressed.auto_complete_suppressed);

        let still_watching = record_progress_in(
            &mut conn,
            MediaProgressPayload {
                kind: MediaNoteKind::Video,
                id: created.entry.id,
                position_ms: 96_000,
                duration_ms: Some(100_000),
                auto_complete: Some(true),
            },
        )
        .unwrap();
        assert_eq!(still_watching.watch_status, "watching");
        assert!(!still_watching.auto_completed);

        // 校验 update_time 未被进度或元数据更新改写
        let after_meta = update_media_meta_in(
            &mut conn,
            MediaNoteUpdateMetaPayload {
                kind: MediaNoteKind::Video,
                id: created.entry.id,
                title: Some("Tokio 调度器（精读）".into()),
                author: None,
                venue: None,
                memo: Some("重点看 Waker".into()),
                tags: Some(vec!["技术/Rust".into(), "系统/异步".into()]),
                watch_status: None,
                cover_path: None,
                meta_info: None,
                duration_ms: None,
                content_hash: None,
            },
        )
        .unwrap();
        assert_eq!(after_meta.update_time, original_update_time);
    }

    #[test]
    fn delete_batch_reports_impact_and_releases_note_contents() {
        let mut conn = setup_db();
        let created = create_media_note_in(
            &mut conn,
            MediaNoteCreatePayload {
                kind: MediaNoteKind::Audio,
                title: "播客测试".into(),
                meta_info: serde_json::json!({ "type": "xiaoyuzhou", "eid": "ep1" }),
                author: None,
                venue: None,
                memo: None,
                tags: None,
                duration_ms: Some(60_000),
                cover_path: None,
                content_hash: None,
                initial_note_title: Some("默认笔记".into()),
                content: None,
                contracts: None,
            },
        )
        .unwrap();
        let content_id = created.note_items[0].content_id;
        let refs = vec![MediaNoteRef {
            kind: MediaNoteKind::Audio,
            id: created.entry.id,
        }];

        let impact = delete_impact_in(&conn, &refs).unwrap();
        assert_eq!(impact.count, 1);
        assert_eq!(impact.note_count, 1);

        let removed = delete_batch_in(&mut conn, &refs).unwrap();
        assert_eq!(removed, 1);
        assert_eq!(
            conn.query_row(
                "SELECT ref_count FROM contents WHERE id = ?1",
                [content_id],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            0
        );
    }

    fn create_audio(db: &mut Connection, meta: Value) -> Result<MediaNoteDetailResponse, String> {
        create_media_note_in(
            db,
            serde_json::from_value(
                serde_json::json!({"kind":"audio","title":"Meeting","metaInfo":meta}),
            )
            .unwrap(),
        )
    }

    #[test]
    fn media_import_checks_manifest_preserves_bytes_and_deduplicates() {
        let mut db = setup_db();
        super::super::capture::enable_for_test(
            &mut db,
            &["audio_note_sources", "resource_blobs", "video_notes"],
        );
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir_all(&root).unwrap();
        let input = root.join("input");
        std::fs::write(&input, b"abc").unwrap();
        let manifest = crate::replica_resource_files::import(&root, &input, &|| Ok(())).unwrap();
        let original = crate::replica_resource_files::file_path(&root, &manifest);
        let hash = hash_file(&original).unwrap();
        assert_eq!(
            hash,
            "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        let reference = format!("tau-resource:{}", manifest.root_hash);
        let mut video:MediaNoteCreatePayload=serde_json::from_value(serde_json::json!({"kind":"video","title":"v","metaInfo":{"type":"local","filePath":reference}})).unwrap();
        video.content_hash = Some(hash.clone());
        assert!(create_media_note_in(&mut db, video.clone()).is_err());
        let scope = library_resources::ResourceScope {
            expected_database_name: "test".into(),
            expected_generation: "generation".into(),
            expected_source_id: Some("source".into()),
        };
        library_resources::remember(&mut db, &scope, "source", &manifest, &original, true).unwrap();
        let created = create_media_note_in(&mut db, video.clone()).unwrap();
        let repeated = create_media_note_in(&mut db, video).unwrap();
        assert_eq!(
            created.note_items[0].content_id,
            repeated.note_items[0].content_id
        );
        assert_eq!(repeated.revision.content_hash, hash);
        let placeholder = create_audio(
            &mut db,
            serde_json::json!({"type":"recording","resourcePath":""}),
        )
        .unwrap();
        let mut update:MediaNoteUpdateMetaPayload=serde_json::from_value(serde_json::json!({"kind":"audio","id":placeholder.entry.id,"durationMs":1234,"metaInfo":{"type":"recording","resourcePath":reference}})).unwrap();
        update.content_hash = Some(hash);
        let recorded = update_media_meta_in(&mut db, update.clone()).unwrap();
        assert_eq!(recorded.duration_ms, Some(1234));
        assert_eq!(recorded.source_path, reference);
        assert!(update_media_meta_in(&mut db, update).is_err());
        assert_eq!(super::super::capture::pending_for_test(&db), 4);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn media_capture_rejects_invalid_originals_and_late_subtitles() {
        let mut db = setup_db();
        super::super::capture::enable_for_test(
            &mut db,
            &["audio_note_entries", "audio_note_sources", "contents"],
        );
        for meta in [
            serde_json::json!({"type":"local","filePath":"https://example.org/x"}),
            serde_json::json!({"type":"recording"}),
            serde_json::json!({"type":"recording","resourcePath":"tau-resource:bad"}),
        ] {
            assert!(create_audio(&mut db, meta).is_err());
        }
        assert!(create_note_tab_in(
            &mut db,
            MediaNoteTabCreatePayload {
                kind: MediaNoteKind::Audio,
                id: 999,
                title: None,
                content: None,
                contracts: None
            }
        )
        .is_err());
        assert_eq!(super::super::capture::pending_for_test(&db), 0);
        let detail = create_audio(
            &mut db,
            serde_json::json!({"type":"recording","resourcePath":""}),
        )
        .unwrap();
        assert_eq!(super::super::capture::pending_for_test(&db), 1);
        let speakers: String = db
            .query_row("SELECT speakers FROM audio_note_sources", [], |r| r.get(0))
            .unwrap();
        assert!(serde_json::from_str::<Value>(&speakers)
            .unwrap()
            .is_object());
        let late = MediaSaveTranscriptPayload {
            kind: MediaNoteKind::Audio,
            id: detail.entry.id,
            revision: detail.revision,
            transcript: "late".into(),
            transcript_segments: serde_json::json!([{"start":0,"end":55,"text":"late"}]),
        };
        let mut stale = late.clone();
        stale.revision.source_hash.clear();
        assert!(save_transcript_in(&mut db, stale).is_err());
        let tx = super::super::capture::transaction(&mut db).unwrap();
        tx.execute(
            "UPDATE audio_note_sources SET transcript='desktop',transcript_word_segments='[1]'",
            [],
        )
        .unwrap();
        tx.commit().unwrap();
        assert!(save_transcript_in(&mut db, late).is_err());
        assert_eq!(
            db.query_row(
                "SELECT transcript,transcript_word_segments FROM audio_note_sources",
                [],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            )
            .unwrap(),
            ("desktop".into(), "[1]".into())
        );
    }

    #[test]
    fn media_delete_promotes_shared_children_and_preserves_unrelated_sessions() {
        let mut db = setup_db();
        let detail = create_audio(
            &mut db,
            serde_json::json!({"type":"recording","resourcePath":""}),
        )
        .unwrap();
        db.execute_batch("INSERT INTO project(id,title,children,create_time,update_time) VALUES(1,'p','[2,4]',1,1);
            INSERT INTO project_item(id,title,children,parents,projects,project_item_type,ref_type,ref_id,create_time,update_time) VALUES
            (2,'m','[3]','[4]','[1]','document','audio-note',1,1,1),(3,'c','[]','[2]','[1]','document','',0,1,1),(4,'p','[2]','[]','[1]','document','',0,1,1);
            INSERT INTO chat_session(id,scope,domain_ref,session_file,create_time,update_time) VALUES('c','audio-note-chat','1','c.jsonl',1,1),('v','video-note-chat','1','v.jsonl',1,1);
            INSERT INTO entity_lineage(src_kind,src_id,dst_kind,dst_id,relation,create_time) VALUES('audio-note','1','chat-session','c','discussed_in',1)").unwrap();
        let source = MediaNoteRef {
            kind: MediaNoteKind::Audio,
            id: detail.entry.id,
        };
        db.execute_batch("INSERT INTO chat_session(id,scope,session_file,create_time,update_time) VALUES('main','main-chat','main.jsonl',1,1)").unwrap();
        let created = detail.entry.create_time;
        assert!(link_chat_in(&mut db, &source, created + 1, "main").is_err());
        assert!(link_chat_in(&mut db, &source, created, "c").is_err());
        assert!(related_chats(&db, "audio-note", "1").unwrap().is_empty());
        link_chat_in(&mut db, &source, created, "main").unwrap();
        link_chat_in(&mut db, &source, created, "main").unwrap();
        let chats = related_chats(&db, "audio-note", "1").unwrap();
        assert_eq!(
            chats
                .iter()
                .map(|chat| chat.id.as_str())
                .collect::<Vec<_>>(),
            ["main"]
        );
        assert!(related_chats(&db, "video-note", "1").unwrap().is_empty());
        delete_batch_in(&mut db, &[source]).unwrap();
        let read = |sql: &str| db.query_row(sql, [], |r| r.get::<_, String>(0)).unwrap();
        assert_eq!(read("SELECT children FROM project"), "[3,4]");
        assert_eq!(read("SELECT children FROM project_item WHERE id=4"), "[3]");
        assert_eq!(read("SELECT parents FROM project_item WHERE id=3"), "[4]");
        assert_eq!(
            read("SELECT group_concat(id) FROM (SELECT id FROM chat_session ORDER BY id)"),
            "main,v"
        );
        assert_eq!(
            db.query_row("SELECT count(*) FROM entity_lineage", [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
    }
}
