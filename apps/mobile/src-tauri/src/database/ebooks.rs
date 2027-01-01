//! 移动端统一电子书数据层：聚合 `ebooks`（EPUB / MOBI / AZW3 / TXT 等）与 `pdfs`。
//!
//! 约束：
//! - 所有写操作通过 `capture::transaction` 执行，保留增量复制捕获、回滚与提交唤醒；
//! - 元数据、阅读状态、标签、阅读进度与 TXT `parse_options` 变更绝不触碰 `update_time`（原书重载键）；
//! - 跨表标签改名/删除在单事务内同时改写 `ebooks` 与 `pdfs`。

pub(super) mod ink;
pub use ink::*;
#[cfg(native_pdf)]
mod pdf;
#[cfg(native_pdf)]
pub use pdf::*;

use std::collections::HashSet;
use std::path::Path;

use crate::library_resources;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tauri::AppHandle;

use super::common::{
    db_err, insert_content_record, now_millis, open_scoped_database, parse_string_array,
    write_operation, DatabaseCommandContext,
};
use super::related_chats::{related_chats, RelatedChat};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BookKind {
    Ebook,
    Pdf,
}

impl BookKind {
    fn lineage_kind(self) -> &'static str {
        match self {
            Self::Ebook => "ebook",
            Self::Pdf => "pdf",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BookRef {
    pub kind: BookKind,
    pub id: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnifiedBookEntry {
    pub key: String,
    pub kind: BookKind,
    pub id: i64,
    pub format: String,
    pub create_time: i64,
    pub update_time: i64,
    pub is_local: bool,
    pub file_name: String,
    pub file_path: String,
    pub remote_url: String,
    pub title: String,
    pub author: Option<String>,
    pub publisher: Option<String>,
    pub pub_year: Option<i64>,
    pub isbn: Option<String>,
    pub doi: Option<String>,
    pub language: Option<String>,
    pub summary: Option<String>,
    pub tags: Vec<String>,
    pub reading_status: String,
    pub last_open_time: Option<i64>,
    pub last_cfi: Option<String>,
    pub last_chapter_title: Option<String>,
    pub last_page: Option<i64>,
    pub page_count: Option<i64>,
    pub progress: f64,
    pub chapter_count: Option<i64>,
    pub cover_path: Option<String>,
    pub content_hash: Option<String>,
    pub parse_options: Option<String>,
    pub annotation_count: i64,
    pub bookmark_count: i64,
    pub source_id: Option<String>,
    pub file_unavailable: bool,
    pub file_pending: bool,
    pub file_size: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BookStatusCounts {
    pub all: i64,
    pub reading: i64,
    pub unread: i64,
    pub done: i64,
    pub archived: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BookListResponse {
    pub items: Vec<UnifiedBookEntry>,
    pub total: i64,
    pub counts: BookStatusCounts,
    pub continue_items: Vec<UnifiedBookEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BookAnnotationRecord {
    pub row_type: Option<String>,
    pub id: i64,
    pub kind: BookKind,
    pub book_id: i64,
    pub create_time: i64,
    pub update_time: i64,
    pub cfi: String,
    pub spine_index: i64,
    pub chapter_title: String,
    pub page_num: i64,
    pub progress: f64,
    pub quote_text: String,
    pub quote_context: String,
    pub color: String,
    pub style: String,
    pub notes: String,
    pub annotation_payload: Option<String>,
    pub area_data: Option<String>,
    pub annotation_key: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BookBookmarkRecord {
    pub id: i64,
    pub kind: BookKind,
    pub book_id: i64,
    pub create_time: i64,
    pub update_time: i64,
    pub cfi: String,
    pub spine_index: i64,
    pub page_num: i64,
    pub chapter_title: String,
    pub excerpt: String,
    pub progress: f64,
    pub bookmark_payload: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BookRelatedDoc {
    pub kind: String,
    pub id: i64,
    pub content_id: Option<i64>,
    pub title: String,
    pub update_time: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BookRelatedResponse {
    pub documents: Vec<BookRelatedDoc>,
    pub chats: Vec<RelatedChat>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BookImportPayload {
    pub kind: BookKind,
    pub format: String,
    pub file_name: String,
    pub file_path: String,
    pub remote_url: Option<String>,
    pub is_local: Option<bool>,
    pub title: Option<String>,
    pub author: Option<String>,
    pub publisher: Option<String>,
    pub pub_year: Option<i64>,
    pub isbn: Option<String>,
    pub doi: Option<String>,
    pub language: Option<String>,
    pub summary: Option<String>,
    pub tags: Option<Vec<String>>,
    pub chapter_count: Option<i64>,
    pub page_count: Option<i64>,
    pub cover_path: Option<String>,
    pub parse_options: Option<String>,
    #[serde(skip_deserializing)]
    pub content_hash: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BookImportResult {
    pub book: UnifiedBookEntry,
    pub created: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BookUpdateMetaPayload {
    pub expected_meta: Option<Value>,
    pub clear_pub_year: Option<bool>,
    pub resplit: Option<TxtResplit>,
    pub kind: BookKind,
    pub id: i64,
    pub title: Option<String>,
    pub author: Option<String>,
    pub publisher: Option<String>,
    pub pub_year: Option<i64>,
    pub isbn: Option<String>,
    pub doi: Option<String>,
    pub language: Option<String>,
    pub summary: Option<String>,
    pub tags: Option<Vec<String>>,
    pub reading_status: Option<String>,
    pub parse_options: Option<String>,
    pub cover_path: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BookBatchUpdatePayload {
    pub refs: Vec<BookRef>,
    pub reading_status: Option<String>,
    pub add_tags: Option<Vec<String>>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BookTagRenamePayload {
    pub from: String,
    pub to: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BookTagDeletePayload {
    pub tag: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BookTagMutationResult {
    pub affected_pdfs: usize,
    pub affected_ebooks: usize,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BookOrigin {
    created_at: i64,
    updated_at: i64,
    parse_options: Option<String>,
}

fn check_origin(
    db: &Connection,
    kind: BookKind,
    id: i64,
    source: Option<&BookOrigin>,
) -> Result<(), String> {
    let Some(origin) = source else { return Ok(()) };
    let sql=match kind{
        BookKind::Pdf=>"SELECT EXISTS(SELECT 1 FROM pdfs WHERE id=?1 AND create_time=?2 AND update_time=?3 AND ?4 IS NULL)",
        BookKind::Ebook=>"SELECT EXISTS(SELECT 1 FROM ebooks WHERE id=?1 AND create_time=?2 AND update_time=?3 AND parse_options IS ?4)",
    };
    let same: bool = db
        .query_row(
            sql,
            params![
                id,
                origin.created_at,
                origin.updated_at,
                origin.parse_options
            ],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    if !same {
        return Err("EBOOK_ORIGINAL_CHANGED".into());
    }
    Ok(())
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BookProgressPayload {
    pub origin: Option<BookOrigin>,
    pub linear_chapter_count: Option<i64>,

    pub kind: BookKind,
    pub id: i64,
    pub progress: f64,
    pub last_cfi: Option<String>,
    pub last_chapter_title: Option<String>,
    pub last_page: Option<i64>,
    pub page_count: Option<i64>,
    pub chapter_count: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BookProgressResult {
    pub reading_status: String,
    pub auto_completed: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotePatch {
    id: String,
    annotation_created_at: i64,
    expected: Option<Value>,
    replacement: Option<Value>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BookAnnotationUpsertPayload {
    pub origin: Option<BookOrigin>,
    pub note_patch: Option<NotePatch>,
    pub expected_update_time: Option<i64>,
    pub restore_created_at: Option<i64>,
    pub row_type: Option<String>,
    pub id: Option<i64>,
    pub kind: BookKind,
    pub book_id: i64,
    pub cfi: Option<String>,
    pub spine_index: Option<i64>,
    pub chapter_title: Option<String>,
    pub page_num: Option<i64>,
    pub progress: Option<f64>,
    pub quote_text: Option<String>,
    pub quote_context: Option<String>,
    pub color: Option<String>,
    pub style: Option<String>,
    pub notes: Option<String>,
    pub annotation_payload: Option<String>,
    pub area_data: Option<String>,
    pub annotation_key: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BookRecordIdPayload {
    pub origin: Option<BookOrigin>,
    pub book_id: i64,
    pub expected_update_time: i64,
    pub kind: BookKind,
    pub id: i64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BookBookmarkUpsertPayload {
    pub origin: Option<BookOrigin>,
    pub id: Option<i64>,
    pub kind: BookKind,
    pub book_id: i64,
    pub cfi: Option<String>,
    pub spine_index: Option<i64>,
    pub page_num: Option<i64>,
    pub chapter_title: Option<String>,
    pub excerpt: Option<String>,
    pub progress: Option<f64>,
    pub bookmark_payload: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BookDeleteImpact {
    pub ink_revision: String,
    pub book_count: usize,
    pub ebook_count: usize,
    pub pdf_count: usize,
    pub annotation_count: i64,
    pub bookmark_count: i64,
    pub related_count: i64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BookCreateRelatedDocPayload {
    #[serde(default)]
    pub require_empty: bool,
    pub kind: BookKind,
    pub book_id: i64,
    pub doc_kind: String, // "article" | "card"
    pub title: String,
    pub initial_content: Value,
    pub contracts: Value,
    pub word_count: i64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BookLinkRelatedPayload {
    pub origin: Option<BookOrigin>,
    pub kind: BookKind,
    pub book_id: i64,
    pub dst_kind: String,
    pub dst_id: String,
    pub relation: Option<String>,
}

fn normalize_status(status: &str) -> Result<&'static str, String> {
    match status {
        "unread" => Ok("unread"),
        "reading" => Ok("reading"),
        "done" => Ok("done"),
        "archived" => Ok("archived"),
        _ => Err(format!("INVALID_ARGUMENT: 无效阅读状态 {status}")),
    }
}

fn normalize_tags(tags: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for raw in tags {
        let trimmed = raw
            .trim()
            .trim_matches('/')
            .split('/')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join("/");
        if !trimmed.is_empty() && seen.insert(trimmed.clone()) {
            out.push(trimmed);
        }
    }
    out
}

fn display_title(title: Option<&str>, file_name: &str) -> String {
    if let Some(t) = title.map(str::trim).filter(|s| !s.is_empty()) {
        return t.to_string();
    }
    Path::new(file_name)
        .file_stem()
        .and_then(|s| s.to_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(file_name)
        .to_string()
}

fn require_book(conn: &Connection, kind: BookKind, id: i64) -> Result<(), String> {
    let query = match kind {
        BookKind::Ebook => "SELECT 1 FROM ebooks WHERE id=?1",
        BookKind::Pdf => "SELECT 1 FROM pdfs WHERE id=?1",
    };
    conn.query_row(query, [id], |_| Ok(()))
        .map_err(|_| "EBOOK_NOT_FOUND".to_string())
}

fn hash_file_path(path: &Path) -> Result<String, String> {
    let mut file = std::fs::File::open(path).map_err(|e| e.to_string())?;
    hash_stream(&mut file)
}
fn hash_stream(file: &mut impl std::io::Read) -> Result<String, String> {
    let mut hash = ring::digest::Context::new(&ring::digest::SHA256);
    let mut buf = vec![0; 256 * 1024];
    loop {
        let n = file.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        hash.update(&buf[..n]);
    }
    Ok(hash
        .finish()
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect())
}

fn resource_scope(context: &DatabaseCommandContext) -> library_resources::ResourceScope {
    library_resources::ResourceScope {
        expected_database_name: context.database.clone(),
        expected_generation: context.generation.clone(),
        expected_source_id: None,
    }
}

fn original_hash(
    app: &AppHandle,
    context: &DatabaseCommandContext,
    reference: &str,
) -> Result<String, String> {
    if !reference.starts_with("tau-resource:") {
        return Err("RESOURCE_INVALID".into());
    }
    let path = library_resources::resolve_local_file(app, &resource_scope(context), reference)?
        .ok_or("RESOURCE_PENDING")?;
    hash_file_path(&path)
}

// 目录查询只使用当前连接的回执。资源解析器会重新取得活动库锁。
fn book_query(kind: BookKind, single: bool) -> String {
    let (table, owner, prefix, columns) = match kind {
        BookKind::Ebook => ("ebooks","book_id","ebook",
            "b.id, b.format, b.create_time, b.update_time, b.is_local, b.file_name, b.file_path,
             b.remote_url, b.title, b.author, b.publisher, b.pub_year, b.isbn, b.language, b.summary,
             b.tags, b.reading_status, b.last_open_time, b.last_cfi, b.last_chapter_title,
             b.progress, b.chapter_count, b.cover_path, b.content_hash, b.parse_options"),
        BookKind::Pdf => ("pdfs","pdf_id","pdf",
            "b.id, b.create_time, b.update_time, b.tags, b.is_local, b.file_name, b.file_path,
             b.remote_url,b.page_count,b.last_open_time,b.last_page,b.title,b.reading_status,
             b.author,b.pub_year,b.venue,b.summary,b.doi,b.content_hash")
    };
    let owner_filter = if single {
        format!("WHERE {owner}=?1")
    } else {
        String::new()
    };
    let book_filter = if single { "WHERE b.id=?1" } else { "" };
    format!("SELECT {columns}, a.n AS anns, m.n AS marks, f.blob_id AS receipt,
        json_extract(r.manifest,'$.size') AS size, json_extract(r.manifest,'$.format') AS material,
        (SELECT source_id FROM library_identity WHERE id=1) AS source
        FROM {table} b
        LEFT JOIN (SELECT {owner}, COUNT(*) n FROM {prefix}_annotations {owner_filter} GROUP BY {owner}) a ON a.{owner}=b.id
        LEFT JOIN (SELECT {owner}, COUNT(*) n FROM {prefix}_bookmarks {owner_filter} GROUP BY {owner}) m ON m.{owner}=b.id
        LEFT JOIN resource_blobs r ON r.id=substr(b.file_path,14)
        LEFT JOIN resource_local_files f ON f.blob_id=r.id {book_filter}")
}

fn book_rows(
    conn: &Connection,
    filter: Option<(BookKind, i64)>,
) -> Result<Vec<UnifiedBookEntry>, String> {
    let id = filter.map(|(_, id)| id);
    let mut items = Vec::new();

    if filter.is_none_or(|(kind, _)| kind == BookKind::Ebook) {
        let mut stmt = conn
            .prepare_cached(&book_query(BookKind::Ebook, id.is_some()))
            .map_err(|e| db_err("EBOOK_LIST_FAILED", "prepare ebooks", e))?;
        let rows = stmt
            .query_map(rusqlite::params_from_iter(id), |r| {
                let id: i64 = r.get(0)?;
                let format: String = r
                    .get::<_, Option<String>>(1)?
                    .unwrap_or_else(|| "epub".into());
                let file_name: String = r.get::<_, Option<String>>(5)?.unwrap_or_default();
                let file_path: String = r.get::<_, Option<String>>(6)?.unwrap_or_default();
                let raw_title: Option<String> = r.get(8)?;
                let tags = parse_string_array(r.get(15)?);
                let reading_status: String = r
                    .get::<_, Option<String>>(16)?
                    .unwrap_or_else(|| "unread".into());
                let progress: f64 = r.get::<_, Option<f64>>(20)?.unwrap_or(0.0);
                Ok(UnifiedBookEntry {
                    key: format!("ebook:{id}"),
                    kind: BookKind::Ebook,
                    id,
                    format: format.to_ascii_lowercase(),
                    create_time: r.get(2)?,
                    update_time: r.get(3)?,
                    is_local: r.get::<_, i64>(4)? != 0,
                    title: display_title(raw_title.as_deref(), &file_name),
                    file_name,
                    file_pending: if file_path.starts_with("tau-resource:") {
                        r.get::<_, Option<String>>("receipt")?.is_none()
                    } else {
                        file_path.is_empty() || file_path.starts_with("http")
                    },
                    file_unavailable: file_path.starts_with("tau-resource:")
                        && matches!(
                            r.get::<_, Option<String>>("material")?.as_deref(),
                            None | Some("tau-resource-unavailable")
                        ),
                    file_path,
                    remote_url: r.get::<_, Option<String>>(7)?.unwrap_or_default(),
                    author: r.get(9)?,
                    publisher: r.get(10)?,
                    pub_year: r.get(11)?,
                    isbn: r.get(12)?,
                    doi: None,
                    language: r.get(13)?,
                    summary: r.get(14)?,
                    tags,
                    reading_status,
                    last_open_time: r.get(17)?,
                    last_cfi: r.get(18)?,
                    last_chapter_title: r.get(19)?,
                    last_page: None,
                    page_count: None,
                    progress: progress.clamp(0.0, 1.0),
                    chapter_count: r.get(21)?,
                    cover_path: r.get(22)?,
                    content_hash: r.get(23)?,
                    parse_options: r.get(24)?,
                    annotation_count: r.get::<_, Option<i64>>("anns")?.unwrap_or(0),
                    bookmark_count: r.get::<_, Option<i64>>("marks")?.unwrap_or(0),
                    source_id: r.get("source")?,
                    file_size: r.get("size")?,
                })
            })
            .map_err(|e| db_err("EBOOK_LIST_FAILED", "query ebooks", e))?;
        for row in rows {
            let item = row.map_err(|e| db_err("EBOOK_LIST_FAILED", "read ebook", e))?;
            items.push(item);
        }
    }

    if filter.is_none_or(|(kind, _)| kind == BookKind::Pdf) {
        let mut stmt = conn
            .prepare_cached(&book_query(BookKind::Pdf, id.is_some()))
            .map_err(|e| db_err("EBOOK_LIST_FAILED", "prepare pdfs", e))?;
        let rows = stmt
            .query_map(rusqlite::params_from_iter(id), |r| {
                let id: i64 = r.get(0)?;
                let tags = parse_string_array(r.get(3)?);
                let file_name: String = r.get::<_, Option<String>>(5)?.unwrap_or_default();
                let file_path: String = r.get::<_, Option<String>>(6)?.unwrap_or_default();
                let page_count: Option<i64> = r.get(8)?;
                let last_page: Option<i64> = r.get(10)?;
                let raw_title: Option<String> = r.get(11)?;
                let reading_status: String = r
                    .get::<_, Option<String>>(12)?
                    .unwrap_or_else(|| "unread".into());
                let progress = match (last_page, page_count) {
                    (Some(lp), Some(pc)) if pc > 0 => (lp as f64 / pc as f64).clamp(0.0, 1.0),
                    _ if reading_status == "done" => 1.0,
                    _ => 0.0,
                };
                Ok(UnifiedBookEntry {
                    key: format!("pdf:{id}"),
                    kind: BookKind::Pdf,
                    id,
                    format: "pdf".into(),
                    create_time: r.get(1)?,
                    update_time: r.get(2)?,
                    is_local: r.get::<_, i64>(4)? != 0,
                    title: display_title(raw_title.as_deref(), &file_name),
                    file_name,
                    file_pending: if file_path.starts_with("tau-resource:") {
                        r.get::<_, Option<String>>("receipt")?.is_none()
                    } else {
                        file_path.is_empty() || file_path.starts_with("http")
                    },
                    file_unavailable: file_path.starts_with("tau-resource:")
                        && matches!(
                            r.get::<_, Option<String>>("material")?.as_deref(),
                            None | Some("tau-resource-unavailable")
                        ),
                    file_path,
                    remote_url: r.get::<_, Option<String>>(7)?.unwrap_or_default(),
                    author: r.get(13)?,
                    publisher: r.get(15)?,
                    pub_year: r.get(14)?,
                    isbn: None,
                    doi: r.get(17)?,
                    language: None,
                    summary: r.get(16)?,
                    tags,
                    reading_status,
                    last_open_time: r.get(9)?,
                    last_cfi: None,
                    last_chapter_title: None,
                    last_page,
                    page_count,
                    progress,
                    chapter_count: None,
                    cover_path: None,
                    content_hash: r.get(18)?,
                    parse_options: None,
                    annotation_count: r.get::<_, Option<i64>>("anns")?.unwrap_or(0),
                    bookmark_count: r.get::<_, Option<i64>>("marks")?.unwrap_or(0),
                    source_id: r.get("source")?,
                    file_size: r.get("size")?,
                })
            })
            .map_err(|e| db_err("EBOOK_LIST_FAILED", "query pdfs", e))?;
        for row in rows {
            let item = row.map_err(|e| db_err("EBOOK_LIST_FAILED", "read pdf", e))?;
            items.push(item);
        }
    }

    Ok(items)
}

fn list_books_in(conn: &Connection) -> Result<BookListResponse, String> {
    let mut items = book_rows(conn, None)?;
    items.sort_by(|a, b| {
        let ta = a.last_open_time.unwrap_or(a.create_time);
        let tb = b.last_open_time.unwrap_or(b.create_time);
        tb.cmp(&ta).then_with(|| b.id.cmp(&a.id))
    });

    let mut counts = BookStatusCounts {
        all: 0,
        reading: 0,
        unread: 0,
        done: 0,
        archived: 0,
    };
    for item in &items {
        match item.reading_status.as_str() {
            "reading" => {
                counts.reading += 1;
                counts.all += 1;
            }
            "done" => {
                counts.done += 1;
                counts.all += 1;
            }
            "archived" => {
                counts.archived += 1;
            }
            _ => {
                counts.unread += 1;
                counts.all += 1;
            }
        }
    }

    let continue_items = items
        .iter()
        .filter(|b| b.reading_status == "reading")
        .take(5)
        .cloned()
        .collect();

    let total = items.len() as i64;
    Ok(BookListResponse {
        items,
        total,
        counts,
        continue_items,
    })
}

fn get_book_in(conn: &Connection, kind: BookKind, id: i64) -> Result<UnifiedBookEntry, String> {
    book_rows(conn, Some((kind, id)))?
        .pop()
        .ok_or_else(|| "EBOOK_NOT_FOUND: 未找到该电子书".into())
}

fn import_book_in(
    conn: &mut Connection,
    payload: BookImportPayload,
) -> Result<BookImportResult, String> {
    let tags = normalize_tags(payload.tags.as_deref().unwrap_or(&[]));
    let now = now_millis();

    if !payload.file_path.trim().is_empty() && payload.file_path.starts_with("tau-resource:") {
        library_resources::check_managed_reference(conn, &payload.file_path)?;
    }
    if let Some(cover) = payload.cover_path.as_deref().filter(|s| !s.is_empty()) {
        if cover.starts_with("tau-resource:") {
            library_resources::check_managed_reference(conn, cover)?;
        }
    }

    let tx = super::capture::transaction(conn)
        .map_err(|e| db_err("EBOOK_IMPORT_FAILED", "begin transaction", e))?;

    // SHA-256 去重：已有同内容文件则合并新标签且不动 update_time
    if let Some(hash) = payload.content_hash.as_deref().filter(|s| !s.is_empty()) {
        let table = match payload.kind {
            BookKind::Ebook => "ebooks",
            BookKind::Pdf => "pdfs",
        };
        let existing: Option<(i64, Option<String>)> = tx
            .query_row(
                &format!("SELECT id, tags FROM {table} WHERE content_hash = ?1 LIMIT 1"),
                [hash],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|e| db_err("EBOOK_IMPORT_FAILED", "check duplicate hash", e))?;

        if let Some((existing_id, existing_tags_raw)) = existing {
            let (fields, count) = match payload.kind {
                BookKind::Ebook => (
                    "chapter_count=COALESCE(chapter_count,?1),
                                    cover_path=COALESCE(NULLIF(cover_path,''),?6)",
                    payload.chapter_count,
                ),
                BookKind::Pdf => ("page_count=COALESCE(page_count,?1)", payload.page_count),
            };
            let query = format!(
                "UPDATE {table} SET {fields}, title=COALESCE(NULLIF(title,''),?2),
                author=COALESCE(NULLIF(author,''),?3),file_path=?4,
                is_local=CASE WHEN remote_url IS NULL OR remote_url='' THEN 1 ELSE is_local END
                WHERE id=?5"
            );
            let mut statement = tx.prepare(&query).map_err(|e| e.to_string())?;
            let mut args: Vec<&dyn rusqlite::ToSql> = vec![
                &count,
                &payload.title,
                &payload.author,
                &payload.file_path,
                &existing_id,
            ];
            if payload.kind == BookKind::Ebook {
                args.push(&payload.cover_path);
            }
            statement
                .execute(args.as_slice())
                .map_err(|e| db_err("EBOOK_IMPORT_FAILED", "complete metadata", e))?;
            drop(statement);
            if !tags.is_empty() {
                let mut merged = parse_string_array(existing_tags_raw);
                merged.extend(tags.iter().cloned());
                let merged = normalize_tags(&merged);
                let serialized =
                    serde_json::to_string(&merged).unwrap_or_else(|_| "[]".to_string());
                tx.execute(
                    &format!("UPDATE {table} SET tags = ?1 WHERE id = ?2"),
                    params![serialized, existing_id],
                )
                .map_err(|e| db_err("EBOOK_IMPORT_FAILED", "merge duplicate tags", e))?;
            }
            tx.commit()
                .map_err(|e| db_err("EBOOK_IMPORT_FAILED", "commit dedup", e))?;
            let book = get_book_in(conn, payload.kind, existing_id)?;
            return Ok(BookImportResult {
                book,
                created: false,
            });
        }
    }

    let tags_json = serde_json::to_string(&tags).unwrap_or_else(|_| "[]".to_string());
    let is_local = if payload.is_local.unwrap_or(true) {
        1
    } else {
        0
    };
    let remote_url = payload.remote_url.unwrap_or_default();

    let created_id = match payload.kind {
        BookKind::Ebook => {
            let fmt = payload.format.trim().to_ascii_lowercase();
            let fmt = if fmt.is_empty() { "epub".into() } else { fmt };
            tx.execute(
                "INSERT INTO ebooks (
                    format, create_time, update_time, is_local, file_name, file_path, remote_url,
                    title, author, publisher, pub_year, isbn, language, summary, tags,
                    reading_status, last_open_time, progress, chapter_count, cover_path,
                    content_hash, parse_options
                 ) VALUES (
                    ?1, ?2, ?2, ?3, ?4, ?5, ?6,
                    ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14,
                    'unread', NULL, 0, ?15, ?16,
                    ?17, ?18
                 )",
                params![
                    fmt,
                    now,
                    is_local,
                    payload.file_name,
                    payload.file_path,
                    remote_url,
                    payload.title,
                    payload.author,
                    payload.publisher,
                    payload.pub_year,
                    payload.isbn,
                    payload.language,
                    payload.summary,
                    tags_json,
                    payload.chapter_count,
                    payload.cover_path,
                    payload.content_hash,
                    payload.parse_options,
                ],
            )
            .map_err(|e| db_err("EBOOK_IMPORT_FAILED", "insert ebook", e))?;
            let id = tx.last_insert_rowid();
            write_operation(&tx, "ebook", "insert", id, now)?;
            id
        }
        BookKind::Pdf => {
            tx.execute(
                "INSERT INTO pdfs (
                    create_time, update_time, tags, content, is_local, category, file_name,
                    file_path, remote_url, page_count, last_open_time, last_page, title,
                    reading_status, author, pub_year, venue, summary, doi, content_hash
                 ) VALUES (
                    ?1, ?1, ?2, NULL, ?3, 'default', ?4,
                    ?5, ?6, ?7, NULL, NULL, ?8,
                    'unread', ?9, ?10, ?11, ?12, ?13, ?14
                 )",
                params![
                    now,
                    tags_json,
                    is_local,
                    payload.file_name,
                    payload.file_path,
                    remote_url,
                    payload.page_count,
                    payload.title,
                    payload.author,
                    payload.pub_year,
                    payload.publisher,
                    payload.summary,
                    payload.doi,
                    payload.content_hash,
                ],
            )
            .map_err(|e| db_err("EBOOK_IMPORT_FAILED", "insert pdf", e))?;
            let id = tx.last_insert_rowid();
            write_operation(&tx, "pdf", "insert", id, now)?;
            id
        }
    };

    tx.commit()
        .map_err(|e| db_err("EBOOK_IMPORT_FAILED", "commit import", e))?;
    let book = get_book_in(conn, payload.kind, created_id)?;
    Ok(BookImportResult {
        book,
        created: true,
    })
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TxtAnchor {
    id: i64,
    expected_update_time: i64,
    cfi: String,
    spine_index: i64,
    chapter_title: String,
    progress: f64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TxtResplit {
    expected_update_time: i64,
    expected_parse_options: Option<String>,
    chapter_count: i64,
    annotations: Vec<TxtAnchor>,
    bookmarks: Vec<TxtAnchor>,
    last_cfi: Option<String>,
    last_chapter_title: Option<String>,
    progress: f64,
}

fn relocate_txt(tx: &Connection, id: i64, options: &str, plan: &TxtResplit) -> Result<(), String> {
    if plan.chapter_count < 1 || !(0.0..=1.0).contains(&plan.progress) {
        return Err("EBOOK_INVALID_SPLIT".into());
    }
    let now = now_millis();
    let changed = tx.execute(
        "UPDATE ebooks SET parse_options=?1, chapter_count=?2,last_cfi=?3,last_chapter_title=?4,progress=?5
        WHERE id=?6 AND format='txt' AND update_time=?7 AND parse_options IS ?8",
        params![options,plan.chapter_count,plan.last_cfi,plan.last_chapter_title,plan.progress,
            id,plan.expected_update_time,plan.expected_parse_options],
    ).map_err(|e|e.to_string())?;
    if changed != 1 {
        return Err("EBOOK_SPLIT_CONFLICT".into());
    }
    for (table, kind, anchors) in [
        ("ebook_annotations", "ebook-annotation", &plan.annotations),
        ("ebook_bookmarks", "ebook-bookmark", &plan.bookmarks),
    ] {
        let count: i64 = tx
            .query_row(
                &format!("SELECT COUNT(*) FROM {table} WHERE book_id=?1"),
                [id],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        if count != anchors.len() as i64 {
            return Err("EBOOK_SPLIT_CONFLICT".into());
        }
        let mut seen = HashSet::new();
        let mut stmt = tx
            .prepare(&format!(
                "UPDATE {table} SET cfi=?1,spine_index=?2,chapter_title=?3,progress=?4,
             update_time=MAX(update_time+1,?5) WHERE book_id=?6 AND id=?7 AND update_time=?8"
            ))
            .map_err(|e| e.to_string())?;
        for a in anchors {
            if !seen.insert(a.id)
                || !(0.0..=1.0).contains(&a.progress)
                || if a.cfi.is_empty() {
                    a.spine_index != -1
                } else {
                    !(0..plan.chapter_count).contains(&a.spine_index)
                }
            {
                return Err("EBOOK_INVALID_ANCHOR".into());
            }
            let changed = stmt
                .execute(params![
                    a.cfi,
                    a.spine_index,
                    a.chapter_title,
                    a.progress,
                    now,
                    id,
                    a.id,
                    a.expected_update_time
                ])
                .map_err(|e| e.to_string())?;
            if changed != 1 {
                return Err("EBOOK_SPLIT_CONFLICT".into());
            }
            write_operation(tx, kind, "update", a.id, now)?;
        }
    }
    Ok(())
}

/// 修改书目元信息、阅读状态、标签或 TXT parse_options —— 绝不触碰 update_time（重载键）
fn update_meta_in(
    conn: &mut Connection,
    payload: BookUpdateMetaPayload,
) -> Result<UnifiedBookEntry, String> {
    let status = match payload.reading_status.as_deref() {
        Some(s) => Some(normalize_status(s)?),
        None => None,
    };
    let tx = super::capture::transaction(conn)
        .map_err(|e| db_err("EBOOK_META_FAILED", "begin transaction", e))?;
    let mut tags = payload.tags.as_deref().map(normalize_tags);
    if let Some(base) = &payload.expected_meta {
        let current = get_book_in(&tx, payload.kind, payload.id)?;
        if base["createTime"].as_i64() != Some(current.create_time) {
            return Err("EBOOK_META_CONFLICT".into());
        }
        let latest = serde_json::to_value(&current).map_err(|e| e.to_string())?;
        for (field, changed) in [
            ("title", payload.title.is_some()),
            ("author", payload.author.is_some()),
            ("publisher", payload.publisher.is_some()),
            ("summary", payload.summary.is_some()),
            ("language", payload.language.is_some()),
            ("doi", payload.doi.is_some()),
            ("isbn", payload.isbn.is_some()),
            (
                "pubYear",
                payload.pub_year.is_some() || payload.clear_pub_year == Some(true),
            ),
        ] {
            if changed && latest[field] != base[field] {
                return Err(format!("EBOOK_META_CONFLICT: {field}"));
            }
        }
        if let Some(wanted) = tags.take() {
            let before: Vec<String> =
                serde_json::from_value(base["tags"].clone()).map_err(|_| "EBOOK_META_CONFLICT")?;
            let mut merged = current.tags;
            merged.retain(|tag| !before.contains(tag) || wanted.contains(tag));
            merged.extend(wanted.into_iter().filter(|tag| !before.contains(tag)));
            tags = Some(normalize_tags(&merged));
        }
    }
    let tags_json = tags
        .map(|tags| serde_json::to_string(&tags))
        .transpose()
        .map_err(|e| e.to_string())?;

    match payload.kind {
        BookKind::Ebook => {
            if let Some(title) = payload.title.as_deref() {
                tx.execute(
                    "UPDATE ebooks SET title = ?1 WHERE id = ?2",
                    params![title, payload.id],
                )
                .map_err(|e| db_err("EBOOK_META_FAILED", "update title", e))?;
            }
            if let Some(author) = payload.author.as_deref() {
                tx.execute(
                    "UPDATE ebooks SET author = ?1 WHERE id = ?2",
                    params![author, payload.id],
                )
                .map_err(|e| db_err("EBOOK_META_FAILED", "update author", e))?;
            }
            if let Some(publisher) = payload.publisher.as_deref() {
                tx.execute(
                    "UPDATE ebooks SET publisher = ?1 WHERE id = ?2",
                    params![publisher, payload.id],
                )
                .map_err(|e| db_err("EBOOK_META_FAILED", "update publisher", e))?;
            }
            if payload.clear_pub_year == Some(true) || payload.pub_year.is_some() {
                tx.execute(
                    "UPDATE ebooks SET pub_year = ?1 WHERE id = ?2",
                    params![payload.pub_year, payload.id],
                )
                .map_err(|e| db_err("EBOOK_META_FAILED", "update pub_year", e))?;
            }
            if let Some(isbn) = payload.isbn.as_deref() {
                tx.execute(
                    "UPDATE ebooks SET isbn = ?1 WHERE id = ?2",
                    params![isbn, payload.id],
                )
                .map_err(|e| db_err("EBOOK_META_FAILED", "update isbn", e))?;
            }
            if let Some(lang) = payload.language.as_deref() {
                tx.execute(
                    "UPDATE ebooks SET language = ?1 WHERE id = ?2",
                    params![lang, payload.id],
                )
                .map_err(|e| db_err("EBOOK_META_FAILED", "update language", e))?;
            }
            if let Some(summary) = payload.summary.as_deref() {
                tx.execute(
                    "UPDATE ebooks SET summary = ?1 WHERE id = ?2",
                    params![summary, payload.id],
                )
                .map_err(|e| db_err("EBOOK_META_FAILED", "update summary", e))?;
            }
            if let Some(tags) = tags_json.as_deref() {
                tx.execute(
                    "UPDATE ebooks SET tags = ?1 WHERE id = ?2",
                    params![tags, payload.id],
                )
                .map_err(|e| db_err("EBOOK_META_FAILED", "update tags", e))?;
            }
            if let Some(st) = status {
                tx.execute(
                    "UPDATE ebooks SET reading_status = ?1 WHERE id = ?2",
                    params![st, payload.id],
                )
                .map_err(|e| db_err("EBOOK_META_FAILED", "update status", e))?;
            }
            if let Some(opts) = payload.parse_options.as_deref() {
                relocate_txt(
                    &tx,
                    payload.id,
                    opts,
                    payload.resplit.as_ref().ok_or("EBOOK_ANCHORS_REQUIRED")?,
                )?;
            }
            if let Some(cover) = payload.cover_path.as_deref() {
                library_resources::check_managed_reference(&tx, cover)?;
                tx.execute(
                    "UPDATE ebooks SET cover_path = ?1 WHERE id = ?2",
                    params![cover, payload.id],
                )
                .map_err(|e| db_err("EBOOK_META_FAILED", "update cover_path", e))?;
            }
        }
        BookKind::Pdf => {
            if let Some(title) = payload.title.as_deref() {
                tx.execute(
                    "UPDATE pdfs SET title = ?1 WHERE id = ?2",
                    params![title, payload.id],
                )
                .map_err(|e| db_err("EBOOK_META_FAILED", "update pdf title", e))?;
            }
            if let Some(author) = payload.author.as_deref() {
                tx.execute(
                    "UPDATE pdfs SET author = ?1 WHERE id = ?2",
                    params![author, payload.id],
                )
                .map_err(|e| db_err("EBOOK_META_FAILED", "update pdf author", e))?;
            }
            if let Some(venue) = payload.publisher.as_deref() {
                tx.execute(
                    "UPDATE pdfs SET venue = ?1 WHERE id = ?2",
                    params![venue, payload.id],
                )
                .map_err(|e| db_err("EBOOK_META_FAILED", "update pdf venue", e))?;
            }
            if payload.clear_pub_year == Some(true) || payload.pub_year.is_some() {
                tx.execute(
                    "UPDATE pdfs SET pub_year = ?1 WHERE id = ?2",
                    params![payload.pub_year, payload.id],
                )
                .map_err(|e| db_err("EBOOK_META_FAILED", "update pdf year", e))?;
            }
            if let Some(doi) = payload.doi.as_deref().or(payload.isbn.as_deref()) {
                tx.execute(
                    "UPDATE pdfs SET doi = ?1 WHERE id = ?2",
                    params![doi, payload.id],
                )
                .map_err(|e| db_err("EBOOK_META_FAILED", "update pdf doi", e))?;
            }
            if let Some(summary) = payload.summary.as_deref() {
                tx.execute(
                    "UPDATE pdfs SET summary = ?1 WHERE id = ?2",
                    params![summary, payload.id],
                )
                .map_err(|e| db_err("EBOOK_META_FAILED", "update pdf summary", e))?;
            }
            if let Some(tags) = tags_json.as_deref() {
                tx.execute(
                    "UPDATE pdfs SET tags = ?1 WHERE id = ?2",
                    params![tags, payload.id],
                )
                .map_err(|e| db_err("EBOOK_META_FAILED", "update pdf tags", e))?;
            }
            if let Some(st) = status {
                tx.execute(
                    "UPDATE pdfs SET reading_status = ?1 WHERE id = ?2",
                    params![st, payload.id],
                )
                .map_err(|e| db_err("EBOOK_META_FAILED", "update pdf status", e))?;
            }
        }
    }

    tx.commit()
        .map_err(|e| db_err("EBOOK_META_FAILED", "commit meta", e))?;
    get_book_in(conn, payload.kind, payload.id)
}

fn batch_update_in(
    conn: &mut Connection,
    payload: BookBatchUpdatePayload,
) -> Result<usize, String> {
    if payload.refs.is_empty() {
        return Ok(0);
    }
    let next_status = match payload.reading_status.as_deref() {
        Some(s) => Some(normalize_status(s)?),
        None => None,
    };
    let add_tags = normalize_tags(payload.add_tags.as_deref().unwrap_or(&[]));

    let tx = super::capture::transaction(conn)
        .map_err(|e| db_err("EBOOK_BATCH_FAILED", "begin transaction", e))?;
    let mut updated = 0usize;

    for r in &payload.refs {
        let table = match r.kind {
            BookKind::Ebook => "ebooks",
            BookKind::Pdf => "pdfs",
        };
        if let Some(status) = next_status {
            let n = tx
                .execute(
                    &format!("UPDATE {table} SET reading_status = ?1 WHERE id = ?2"),
                    params![status, r.id],
                )
                .map_err(|e| db_err("EBOOK_BATCH_FAILED", "update status", e))?;
            if n > 0 {
                updated += 1;
            }
        }
        if !add_tags.is_empty() {
            let current: Option<String> = tx
                .query_row(
                    &format!("SELECT tags FROM {table} WHERE id = ?1"),
                    [r.id],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|e| db_err("EBOOK_BATCH_FAILED", "read tags", e))?
                .flatten();
            let mut merged = parse_string_array(current);
            merged.extend(add_tags.iter().cloned());
            let merged = normalize_tags(&merged);
            let serialized = serde_json::to_string(&merged).unwrap_or_else(|_| "[]".into());
            let n = tx
                .execute(
                    &format!("UPDATE {table} SET tags = ?1 WHERE id = ?2"),
                    params![serialized, r.id],
                )
                .map_err(|e| db_err("EBOOK_BATCH_FAILED", "write tags", e))?;
            if n > 0 && next_status.is_none() {
                updated += 1;
            }
        }
    }

    tx.commit()
        .map_err(|e| db_err("EBOOK_BATCH_FAILED", "commit batch", e))?;
    Ok(updated)
}

fn rewrite_tags_in_table(
    tx: &Connection,
    table: &str,
    from: &str,
    to: Option<&str>,
) -> Result<usize, String> {
    let mut stmt = tx
        .prepare(&format!("SELECT id, tags FROM {table}"))
        .map_err(|e| db_err("EBOOK_TAG_FAILED", "prepare tags", e))?;
    let rows: Vec<(i64, Option<String>)> = stmt
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
        .map_err(|e| db_err("EBOOK_TAG_FAILED", "query tags", e))?
        .collect::<Result<_, _>>()
        .map_err(|e| db_err("EBOOK_TAG_FAILED", "read tags", e))?;
    drop(stmt);

    let prefix = format!("{from}/");
    let mut affected = 0usize;
    for (id, raw) in rows {
        let tags = parse_string_array(raw);
        let mut changed = false;
        let mut next = Vec::with_capacity(tags.len());
        for tag in tags {
            if tag == from {
                changed = true;
                if let Some(target) = to {
                    next.push(target.to_string());
                }
            } else if let Some(rest) = tag.strip_prefix(&prefix) {
                changed = true;
                if let Some(target) = to {
                    next.push(format!("{target}/{rest}"));
                }
            } else {
                next.push(tag);
            }
        }
        if changed {
            let normalized = normalize_tags(&next);
            let serialized = serde_json::to_string(&normalized).unwrap_or_else(|_| "[]".into());
            tx.execute(
                &format!("UPDATE {table} SET tags = ?1 WHERE id = ?2"),
                params![serialized, id],
            )
            .map_err(|e| db_err("EBOOK_TAG_FAILED", "update tags", e))?;
            affected += 1;
        }
    }
    Ok(affected)
}

fn rename_tag_in(
    conn: &mut Connection,
    payload: BookTagRenamePayload,
) -> Result<BookTagMutationResult, String> {
    let from = normalize_tags(&[payload.from])
        .into_iter()
        .next()
        .unwrap_or_default();
    let to = normalize_tags(&[payload.to])
        .into_iter()
        .next()
        .unwrap_or_default();
    if from.is_empty() || to.is_empty() || from == to {
        return Ok(BookTagMutationResult {
            affected_pdfs: 0,
            affected_ebooks: 0,
        });
    }
    let tx = super::capture::transaction(conn)
        .map_err(|e| db_err("EBOOK_TAG_FAILED", "begin transaction", e))?;
    let affected_pdfs = rewrite_tags_in_table(&tx, "pdfs", &from, Some(&to))?;
    let affected_ebooks = rewrite_tags_in_table(&tx, "ebooks", &from, Some(&to))?;
    tx.commit()
        .map_err(|e| db_err("EBOOK_TAG_FAILED", "commit rename", e))?;
    Ok(BookTagMutationResult {
        affected_pdfs,
        affected_ebooks,
    })
}

fn delete_tag_in(
    conn: &mut Connection,
    payload: BookTagDeletePayload,
) -> Result<BookTagMutationResult, String> {
    let tag = normalize_tags(&[payload.tag])
        .into_iter()
        .next()
        .unwrap_or_default();
    if tag.is_empty() {
        return Ok(BookTagMutationResult {
            affected_pdfs: 0,
            affected_ebooks: 0,
        });
    }
    let tx = super::capture::transaction(conn)
        .map_err(|e| db_err("EBOOK_TAG_FAILED", "begin transaction", e))?;
    let affected_pdfs = rewrite_tags_in_table(&tx, "pdfs", &tag, None)?;
    let affected_ebooks = rewrite_tags_in_table(&tx, "ebooks", &tag, None)?;
    tx.commit()
        .map_err(|e| db_err("EBOOK_TAG_FAILED", "commit delete", e))?;
    Ok(BookTagMutationResult {
        affected_pdfs,
        affected_ebooks,
    })
}

/// 记录阅读进度与半自动状态流转（unread→reading，progress>=0.96 且非单章/单页→done；不触碰 update_time）
fn record_progress_in(
    conn: &mut Connection,
    payload: BookProgressPayload,
) -> Result<BookProgressResult, String> {
    let now = now_millis();
    let progress = payload.progress.clamp(0.0, 1.0);
    let tx = super::capture::transaction(conn)
        .map_err(|e| db_err("EBOOK_PROGRESS_FAILED", "begin transaction", e))?;

    check_origin(&tx, payload.kind, payload.id, payload.origin.as_ref())?;
    let (current_status, multi_unit) = match payload.kind {
        BookKind::Ebook => {
            let row: (String, Option<i64>) = tx
                .query_row(
                    "SELECT reading_status, chapter_count FROM ebooks WHERE id = ?1",
                    [payload.id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .map_err(|e| db_err("EBOOK_PROGRESS_FAILED", "read ebook", e))?;
            let chapters = payload
                .linear_chapter_count
                .or(payload.chapter_count)
                .or(row.1)
                .unwrap_or_default();
            (row.0, chapters > 1)
        }
        BookKind::Pdf => {
            let row: (String, Option<i64>) = tx
                .query_row(
                    "SELECT reading_status, page_count FROM pdfs WHERE id = ?1",
                    [payload.id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .map_err(|e| db_err("EBOOK_PROGRESS_FAILED", "read pdf", e))?;
            let pages = payload.page_count.or(row.1).unwrap_or_default();
            (row.0, pages > 1)
        }
    };

    let mut next_status = current_status.clone();
    let mut auto_completed = false;
    if next_status == "unread" {
        next_status = "reading".into();
    }
    if next_status == "reading" && multi_unit && progress >= 0.96 {
        next_status = "done".into();
        auto_completed = true;
    }

    match payload.kind {
        BookKind::Ebook => {
            tx.execute(
                "UPDATE ebooks
                 SET last_open_time = ?1,
                     progress = ?2,
                     reading_status = ?3,
                     last_cfi = COALESCE(?4, last_cfi),
                     last_chapter_title = COALESCE(?5, last_chapter_title),
                     chapter_count = COALESCE(?6, chapter_count)
                 WHERE id = ?7",
                params![
                    now,
                    progress,
                    next_status,
                    payload.last_cfi,
                    payload.last_chapter_title,
                    payload.chapter_count,
                    payload.id,
                ],
            )
            .map_err(|e| db_err("EBOOK_PROGRESS_FAILED", "update ebook progress", e))?;
        }
        BookKind::Pdf => {
            tx.execute(
                "UPDATE pdfs
                 SET last_open_time = ?1,
                     reading_status = ?2,
                     last_page = COALESCE(?3, last_page),
                     page_count = COALESCE(?4, page_count)
                 WHERE id = ?5",
                params![
                    now,
                    next_status,
                    payload.last_page,
                    payload.page_count,
                    payload.id,
                ],
            )
            .map_err(|e| db_err("EBOOK_PROGRESS_FAILED", "update pdf progress", e))?;
        }
    }

    tx.commit()
        .map_err(|e| db_err("EBOOK_PROGRESS_FAILED", "commit progress", e))?;
    Ok(BookProgressResult {
        reading_status: next_status,
        auto_completed,
    })
}

fn list_annotations_in(
    conn: &Connection,
    kind: BookKind,
    book_id: i64,
) -> Result<Vec<BookAnnotationRecord>, String> {
    read_annotations(conn, kind, book_id, None)
}

// SQLite 可能为了满足 ORDER BY 而遍历整本书的分章索引。仅回读本批时直接使用行主键。
fn record_filter(
    book_id: i64,
    ids: Option<&[i64]>,
) -> (&'static str, &'static str, Vec<rusqlite::types::Value>) {
    use rusqlite::types::Value as SqlValue;
    let mut bindings = vec![SqlValue::Integer(book_id)];
    match ids {
        None => ("", "", bindings),
        Some([id]) => {
            bindings.push(SqlValue::Integer(*id));
            ("NOT INDEXED", "AND id=?2", bindings)
        }
        Some(batch) => {
            bindings.push(SqlValue::Text(serde_json::json!(batch).to_string()));
            (
                "NOT INDEXED",
                "AND id IN (SELECT value FROM json_each(?2))",
                bindings,
            )
        }
    }
}

fn read_annotations(
    conn: &Connection,
    kind: BookKind,
    book_id: i64,
    ids: Option<&[i64]>,
) -> Result<Vec<BookAnnotationRecord>, String> {
    let (access, filter, bindings) = record_filter(book_id, ids);
    let mut out = Vec::new();
    match kind {
        BookKind::Ebook => {
            let mut stmt = conn
                .prepare(&format!("SELECT id, create_time, update_time, book_id, cfi, spine_index, chapter_title,
                            progress, quote_text, quote_context, color, style, notes
                     FROM ebook_annotations {access} WHERE book_id = ?1 {filter} ORDER BY spine_index ASC, progress ASC, create_time ASC"))
                .map_err(|e| db_err("EBOOK_ANN_FAILED", "prepare ebook annotations", e))?;
            let rows = stmt
                .query_map(rusqlite::params_from_iter(bindings.iter()), |r| {
                    Ok(BookAnnotationRecord {
                        id: r.get(0)?,
                        kind: BookKind::Ebook,
                        row_type: None,
                        create_time: r.get(1)?,
                        update_time: r.get(2)?,
                        book_id: r.get(3)?,
                        cfi: r.get(4)?,
                        spine_index: r.get(5)?,
                        chapter_title: r.get(6)?,
                        page_num: 0,
                        progress: r.get(7)?,
                        quote_text: r.get(8)?,
                        quote_context: r.get(9)?,
                        color: r.get(10)?,
                        style: r.get(11)?,
                        notes: r.get(12)?,
                        annotation_payload: None,
                        area_data: None,
                        annotation_key: None,
                    })
                })
                .map_err(|e| db_err("EBOOK_ANN_FAILED", "query ebook annotations", e))?;
            for row in rows {
                out.push(row.map_err(|e| db_err("EBOOK_ANN_FAILED", "read ebook annotation", e))?);
            }
        }
        BookKind::Pdf => {
            let mut stmt = conn
                .prepare(&format!("SELECT id, create_time, update_time, pdf_id, page_num, annotation_payload,
                            color, notes, type, area_data, annotation_key
                     FROM pdf_annotations {access} WHERE pdf_id = ?1 {filter} ORDER BY page_num ASC, create_time ASC"))
                .map_err(|e| db_err("EBOOK_ANN_FAILED", "prepare pdf annotations", e))?;
            let rows = stmt
                .query_map(rusqlite::params_from_iter(bindings.iter()), |r| {
                    let page_num: i64 = r.get(4)?;
                    let payload_str: String = r.get(5)?;
                    let payload_json = serde_json::from_str::<Value>(&payload_str).ok();
                    let quote_text = payload_json
                        .as_ref()
                        .and_then(|v| {
                            v.get("custom")
                                .and_then(|c| c.get("text"))
                                .or_else(|| v.get("contents"))
                                .or_else(|| v.get("quoteText"))
                                .or_else(|| v.get("text"))
                                .and_then(|t| t.as_str())
                        })
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    let row_type = r
                        .get::<_, Option<String>>(8)?
                        .unwrap_or_else(|| "text".into());
                    let style = match payload_json
                        .as_ref()
                        .and_then(|v| v.get("type"))
                        .and_then(|t| t.as_i64())
                    {
                        Some(9) => "highlight".to_string(),
                        Some(10) => "underline".to_string(),
                        Some(11) => "squiggly".to_string(),
                        Some(12) => "strikeout".to_string(),
                        _ => match row_type.as_str() {
                            "underline" | "squiggly" | "strikeout" | "highlight" => row_type,
                            _ => "highlight".to_string(),
                        },
                    };
                    Ok(BookAnnotationRecord {
                        id: r.get(0)?,
                        kind: BookKind::Pdf,
                        create_time: r.get(1)?,
                        update_time: r.get(2)?,
                        book_id: r.get(3)?,
                        cfi: String::new(),
                        spine_index: page_num,
                        chapter_title: String::new(),
                        page_num,
                        progress: 0.0,
                        quote_text,
                        quote_context: "{}".into(),
                        color: r
                            .get::<_, Option<String>>(6)?
                            .unwrap_or_else(|| "yellow".into()),
                        style,
                        notes: r.get(7)?,
                        row_type: r.get(8)?,
                        annotation_payload: Some(payload_str),
                        area_data: r.get(9)?,
                        annotation_key: r.get(10)?,
                    })
                })
                .map_err(|e| db_err("EBOOK_ANN_FAILED", "query pdf annotations", e))?;
            for row in rows {
                out.push(row.map_err(|e| db_err("EBOOK_ANN_FAILED", "read pdf annotation", e))?);
            }
        }
    }
    Ok(out)
}

fn validate_notes(conn: &Connection, raw: &str) -> Result<(), String> {
    let entries: Vec<Value> = serde_json::from_str(raw).map_err(|_| "EBOOK_NOTES_INVALID")?;
    let mut ids = HashSet::new();
    for entry in &entries {
        let id = entry["id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or("EBOOK_NOTE_ID")?;
        if !ids.insert(id) {
            return Err("EBOOK_DUPLICATE_NOTE".into());
        }
        super::content_contracts::validate_inline(&entry["note"], &entry["contracts"])?;
        library_resources::check_content_references(conn, &entry["note"], &entry["contracts"])?;
    }
    Ok(())
}

// 复制单独合并 notes 与 update_time，不能用行时间戳证明数组没有变化。
fn patch_note(
    tx: &Connection,
    p: &BookAnnotationUpsertPayload,
    id: i64,
    patch: &NotePatch,
) -> Result<i64, String> {
    let (table, owner, entity) = match p.kind {
        BookKind::Ebook => ("ebook_annotations", "book_id", "ebook-annotation"),
        BookKind::Pdf => ("pdf_annotations", "pdf_id", "pdf-annotation"),
    };
    let (raw,old):(String,i64)=tx.query_row(
        &format!("SELECT notes,update_time FROM {table} WHERE id=?1 AND {owner}=?2 AND create_time=?3"),
        params![id,p.book_id,patch.annotation_created_at],|row|Ok((row.get(0)?,row.get(1)?))
    ).map_err(|_|"EBOOK_ANNOTATION_CONFLICT")?;
    let mut entries: Vec<Value> = serde_json::from_str(&raw).map_err(|_| "EBOOK_NOTES_INVALID")?;
    let index = entries
        .iter()
        .position(|entry| entry["id"].as_str() == Some(&patch.id));
    let current = index.map(|i| &entries[i]);
    if current != patch.expected.as_ref() {
        if current == patch.replacement.as_ref() {
            return Ok(id);
        }
        return Err("EBOOK_NOTE_CONFLICT".into());
    }
    if let Some(value) = &patch.replacement {
        if value["id"].as_str() != Some(&patch.id) {
            return Err("EBOOK_NOTE_ID".into());
        }
        if let Some(i) = index {
            entries[i] = value.clone()
        } else {
            entries.push(value.clone())
        }
    } else if let Some(i) = index {
        entries.remove(i);
    } else {
        return Ok(id);
    }
    let notes = serde_json::to_string(&entries).map_err(|e| e.to_string())?;
    validate_notes(tx, &notes)?;
    let now = now_millis().max(old.saturating_add(1));
    tx.execute(
        &format!("UPDATE {table} SET notes=?1,update_time=?2 WHERE id=?3 AND {owner}=?4"),
        params![notes, now, id, p.book_id],
    )
    .map_err(|e| e.to_string())?;
    write_operation(tx, entity, "update", id, now)?;
    Ok(id)
}

fn write_annotation(tx: &Connection, p: BookAnnotationUpsertPayload) -> Result<i64, String> {
    require_book(tx, p.kind, p.book_id)?;
    if let (Some(id), None) = (p.id, p.restore_created_at) {
        if let Some(patch) = &p.note_patch {
            return patch_note(tx, &p, id, patch);
        }
        if p.notes.is_some() {
            return Err("EBOOK_NOTE_PATCH_REQUIRED".into());
        }
    }
    if let Some(notes) = &p.notes {
        validate_notes(tx, notes)?;
    }
    let now = now_millis().max(p.expected_update_time.unwrap_or_default().saturating_add(1));
    let op = if p.kind == BookKind::Ebook {
        "ebook-annotation"
    } else {
        "pdf-annotation"
    };
    // 编辑仅提交变化字段。恢复必须显式 INSERT，原 id 被占用时不能覆盖现有记录。
    if let (Some(id), None) = (p.id, p.restore_created_at) {
        let expected = p.expected_update_time.ok_or("EBOOK_VERSION_REQUIRED")?;
        let changed = match p.kind {
            BookKind::Ebook => tx.execute(
                "UPDATE ebook_annotations SET update_time=?1,color=COALESCE(?2,color),
                 style=COALESCE(?3,style) WHERE id=?4 AND book_id=?5 AND update_time=?6",
                params![now,p.color,p.style,id,p.book_id,expected]),
            BookKind::Pdf => tx.execute(
                "UPDATE pdf_annotations SET update_time=?1,color=COALESCE(?2,color),
                 annotation_payload=COALESCE(?3,annotation_payload)
                 WHERE id=?4 AND pdf_id=?5 AND update_time=?6 AND (?3 IS NULL OR (
                 COALESCE(type,'text') NOT IN ('area','margin') AND json_extract(?3,'$.id')=json_extract(annotation_payload,'$.id')
                 AND json_extract(?3,'$.pageIndex')=page_num))",
                params![now,p.color,p.annotation_payload,id,p.book_id,expected])
        }.map_err(|e|db_err("EBOOK_ANN_FAILED","update",e))?;
        if changed != 1 {
            return Err("EBOOK_ANNOTATION_CONFLICT".into());
        }
        write_operation(tx, op, "update", id, now)?;
        return Ok(id);
    }
    let created = p.restore_created_at.unwrap_or(now);
    let notes = p.notes.as_deref().unwrap_or("[]");
    let color = p.color.as_deref().unwrap_or("yellow");
    match p.kind {
        BookKind::Ebook => {
            let cfi = p.cfi.unwrap_or_default();
            if cfi.is_empty() && p.id.is_none() {
                return Err("EBOOK_LOCATION_MISSING".into());
            }
            tx.execute(
                "INSERT INTO ebook_annotations(id,create_time,update_time,book_id,cfi,spine_index,
                 chapter_title,progress,quote_text,quote_context,color,style,notes)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)",
                params![
                    p.id,
                    created,
                    now,
                    p.book_id,
                    cfi,
                    p.spine_index.unwrap_or_default(),
                    p.chapter_title.unwrap_or_default(),
                    p.progress.unwrap_or_default().clamp(0., 1.),
                    p.quote_text.unwrap_or_default(),
                    p.quote_context.as_deref().unwrap_or("{}"),
                    color,
                    p.style.as_deref().unwrap_or("highlight"),
                    notes,
                ],
            )
        }
        BookKind::Pdf => {
            let page = p
                .page_num
                .filter(|n| *n >= 0)
                .ok_or("EBOOK_LOCATION_MISSING")?;
            let raw = p.annotation_payload.as_deref().ok_or("EBOOK_PDF_PAYLOAD")?;
            let value: Value = serde_json::from_str(raw).map_err(|_| "EBOOK_PDF_PAYLOAD")?;
            let object_id = value["id"]
                .as_str()
                .filter(|id| !id.is_empty())
                .ok_or("EBOOK_PDF_ID")?;
            if value["pageIndex"].as_i64() != Some(page) {
                return Err("EBOOK_PDF_PAGE".into());
            }
            let restore = p.id.is_some();
            let key = if restore {
                p.annotation_key.as_deref()
            } else {
                Some(object_id)
            };
            let row_type = if restore {
                p.row_type.as_deref()
            } else {
                Some("text")
            };
            if !restore
                && (!matches!(value["type"].as_i64(), Some(9..=12))
                    || value["quadPoints"].as_array().is_none_or(Vec::is_empty))
            {
                return Err("EBOOK_LOCATION_MISSING".into());
            }
            if let Some(data) = &p.area_data {
                let area: Value = serde_json::from_str(data).map_err(|_| "EBOOK_PDF_AREA")?;
                if let Some(url) = area["captureUrl"].as_str() {
                    library_resources::check_managed_reference(tx, url)?;
                }
            }
            tx.execute(
                "INSERT INTO pdf_annotations(id,create_time,update_time,pdf_id,page_num,
                 annotation_payload,color,notes,type,area_data,annotation_key)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)",
                params![
                    p.id,
                    created,
                    now,
                    p.book_id,
                    page,
                    raw,
                    color,
                    notes,
                    row_type,
                    p.area_data,
                    key
                ],
            )
        }
    }
    .map_err(|e| db_err("EBOOK_ANN_FAILED", "insert", e))?;
    let id = tx.last_insert_rowid();
    write_operation(tx, op, "insert", id, now)?;
    Ok(id)
}

fn save_annotations_in(
    conn: &mut Connection,
    payload: Vec<BookAnnotationUpsertPayload>,
) -> Result<Vec<BookAnnotationRecord>, String> {
    let first = payload.first().ok_or("EBOOK_EMPTY_BATCH")?;
    let (kind, book_id) = (first.kind, first.book_id);
    let tx = super::capture::transaction(conn).map_err(|e| e.to_string())?;
    let mut ids = Vec::new();
    for item in payload {
        if (item.kind, item.book_id) != (kind, book_id) {
            return Err("EBOOK_MIXED_BATCH".into());
        }
        check_origin(&tx, item.kind, item.book_id, item.origin.as_ref())?;
        ids.push(write_annotation(&tx, item)?);
    }
    let rows = read_annotations(&tx, kind, book_id, Some(&ids))?;
    let by_id: std::collections::HashMap<_, _> =
        rows.into_iter().map(|row| (row.id, row)).collect();
    let rows = ids
        .into_iter()
        .map(|id| by_id.get(&id).cloned().ok_or("EBOOK_RECORD_CONFLICT"))
        .collect::<Result<Vec<_>, _>>()?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(rows)
}

fn delete_annotation_in(conn: &mut Connection, p: BookRecordIdPayload) -> Result<bool, String> {
    let (table, owner, op) = match p.kind {
        BookKind::Ebook => ("ebook_annotations", "book_id", "ebook-annotation"),
        BookKind::Pdf => ("pdf_annotations", "pdf_id", "pdf-annotation"),
    };
    let tx = super::capture::transaction(conn).map_err(|e| e.to_string())?;
    check_origin(&tx, p.kind, p.book_id, p.origin.as_ref())?;
    let n = tx
        .execute(
            &format!("DELETE FROM {table} WHERE id=?1 AND {owner}=?2 AND update_time=?3"),
            params![p.id, p.book_id, p.expected_update_time],
        )
        .map_err(|e| e.to_string())?;
    if n != 1 {
        return Err("EBOOK_RECORD_CONFLICT".into());
    }
    write_operation(&tx, op, "delete", p.id, now_millis())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(true)
}

fn list_bookmarks_in(
    conn: &Connection,
    kind: BookKind,
    book_id: i64,
) -> Result<Vec<BookBookmarkRecord>, String> {
    read_bookmarks(conn, kind, book_id, None)
}

fn read_bookmarks(
    conn: &Connection,
    kind: BookKind,
    book_id: i64,
    ids: Option<&[i64]>,
) -> Result<Vec<BookBookmarkRecord>, String> {
    let (access, filter, bindings) = record_filter(book_id, ids);
    let mut out = Vec::new();
    match kind {
        BookKind::Ebook => {
            let mut stmt = conn
                .prepare(&format!(
                    "SELECT id, create_time, update_time, book_id, cfi, spine_index,
                            chapter_title, excerpt, progress
                     FROM ebook_bookmarks {access} WHERE book_id = ?1 {filter} ORDER BY create_time DESC"
                ))
                .map_err(|e| db_err("EBOOK_BM_FAILED", "prepare ebook bookmarks", e))?;
            let rows = stmt
                .query_map(rusqlite::params_from_iter(bindings.iter()), |r| {
                    Ok(BookBookmarkRecord {
                        id: r.get(0)?,
                        kind: BookKind::Ebook,
                        create_time: r.get(1)?,
                        update_time: r.get(2)?,
                        book_id: r.get(3)?,
                        cfi: r.get(4)?,
                        spine_index: r.get(5)?,
                        page_num: 0,
                        chapter_title: r.get(6)?,
                        excerpt: r.get(7)?,
                        progress: r.get(8)?,
                        bookmark_payload: None,
                    })
                })
                .map_err(|e| db_err("EBOOK_BM_FAILED", "query ebook bookmarks", e))?;
            for row in rows {
                out.push(row.map_err(|e| db_err("EBOOK_BM_FAILED", "read ebook bookmark", e))?);
            }
        }
        BookKind::Pdf => {
            let mut stmt = conn
                .prepare(&format!(
                    "SELECT id, create_time, update_time, pdf_id, bookmark_payload
                     FROM pdf_bookmarks {access} WHERE pdf_id = ?1 {filter} ORDER BY create_time DESC"
                ))
                .map_err(|e| db_err("EBOOK_BM_FAILED", "prepare pdf bookmarks", e))?;
            let rows = stmt
                .query_map(rusqlite::params_from_iter(bindings.iter()), |r| {
                    let payload_str: String = r.get(4)?;
                    let json = serde_json::from_str::<Value>(&payload_str).ok();
                    let page_num = json
                        .as_ref()
                        .and_then(|v| {
                            v.pointer("/target/destination/pageIndex")
                                .or_else(|| v.pointer("/target/action/destination/pageIndex"))
                                .or_else(|| v.get("pageIndex"))
                                .or_else(|| v.get("pageNum"))
                                .and_then(|n| n.as_i64())
                        })
                        .unwrap_or(-1);
                    let title = json
                        .as_ref()
                        .and_then(|v| {
                            v.get("title")
                                .or_else(|| v.get("label"))
                                .and_then(|t| t.as_str())
                        })
                        .map(str::to_string)
                        .unwrap_or_default();
                    let excerpt = json
                        .as_ref()
                        .and_then(|v| v.get("excerpt").and_then(|t| t.as_str()))
                        .unwrap_or("")
                        .to_string();
                    let progress = json
                        .as_ref()
                        .and_then(|v| v.get("progress").and_then(|p| p.as_f64()))
                        .unwrap_or(0.0);
                    Ok(BookBookmarkRecord {
                        id: r.get(0)?,
                        kind: BookKind::Pdf,
                        create_time: r.get(1)?,
                        update_time: r.get(2)?,
                        book_id: r.get(3)?,
                        cfi: String::new(),
                        spine_index: page_num,
                        page_num,
                        chapter_title: title,
                        excerpt,
                        progress,
                        bookmark_payload: Some(payload_str),
                    })
                })
                .map_err(|e| db_err("EBOOK_BM_FAILED", "query pdf bookmarks", e))?;
            for row in rows {
                out.push(row.map_err(|e| db_err("EBOOK_BM_FAILED", "read pdf bookmark", e))?);
            }
        }
    }
    Ok(out)
}

fn upsert_bookmark_in(
    conn: &mut Connection,
    payload: BookBookmarkUpsertPayload,
) -> Result<BookBookmarkRecord, String> {
    let now = now_millis();
    let tx = super::capture::transaction(conn)
        .map_err(|e| db_err("EBOOK_BM_FAILED", "begin transaction", e))?;

    check_origin(&tx, payload.kind, payload.book_id, payload.origin.as_ref())?;
    if payload.id.is_none() {
        let exists:bool=match payload.kind{
            BookKind::Ebook=>tx.query_row("SELECT EXISTS(SELECT 1 FROM ebook_bookmarks WHERE book_id=?1 AND cfi=?2)",params![payload.book_id,payload.cfi],|r|r.get(0)),
            BookKind::Pdf=>tx.query_row("SELECT EXISTS(SELECT 1 FROM pdf_bookmarks WHERE pdf_id=?1 AND CASE WHEN json_valid(bookmark_payload) THEN COALESCE(json_extract(bookmark_payload,'$.target.destination.pageIndex'),json_extract(bookmark_payload,'$.target.action.destination.pageIndex'),json_extract(bookmark_payload,'$.pageIndex'),json_extract(bookmark_payload,'$.pageNum')) END = ?2)",params![payload.book_id,payload.page_num],|r|r.get(0))
        }.map_err(|e| e.to_string())?;
        if exists {
            return Err("EBOOK_RECORD_CONFLICT".into());
        }
    }
    require_book(&tx, payload.kind, payload.book_id)?;
    if (payload.kind == BookKind::Ebook && payload.cfi.as_deref().is_none_or(str::is_empty))
        || (payload.kind == BookKind::Pdf && payload.page_num.is_none_or(|n| n < 0))
    {
        return Err("EBOOK_LOCATION_MISSING".into());
    }
    let id = match payload.kind {
        BookKind::Ebook => {
            let cfi = payload.cfi.unwrap_or_default();
            let spine = payload.spine_index.unwrap_or(0);
            let title = payload.chapter_title.unwrap_or_default();
            let excerpt = payload.excerpt.unwrap_or_default();
            let progress = payload.progress.unwrap_or(0.0).clamp(0.0, 1.0);
            if let Some(existing_id) = payload.id {
                tx.execute(
                    "UPDATE ebook_bookmarks
                     SET update_time = ?1, cfi = ?2, spine_index = ?3, chapter_title = ?4,
                         excerpt = ?5, progress = ?6
                     WHERE id = ?7 AND book_id = ?8",
                    params![
                        now,
                        cfi,
                        spine,
                        title,
                        excerpt,
                        progress,
                        existing_id,
                        payload.book_id
                    ],
                )
                .map_err(|e| db_err("EBOOK_BM_FAILED", "update ebook bookmark", e))?;
                existing_id
            } else {
                tx.execute(
                    "INSERT INTO ebook_bookmarks (
                        create_time, update_time, book_id, cfi, spine_index, chapter_title, excerpt, progress
                     ) VALUES (?1, ?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                    params![now, payload.book_id, cfi, spine, title, excerpt, progress],
                )
                .map_err(|e| db_err("EBOOK_BM_FAILED", "insert ebook bookmark", e))?;
                tx.last_insert_rowid()
            }
        }
        BookKind::Pdf => {
            let page_num = payload
                .page_num
                .filter(|page| *page >= 0)
                .ok_or("EBOOK_LOCATION_MISSING")?;
            let bm_payload = payload.bookmark_payload.unwrap_or_else(|| {
                serde_json::json!({
                    "target":{"type":"destination","destination":{"pageIndex":page_num,"view":[]}},
                    "children":[],
                    "title": payload.chapter_title.clone().unwrap_or_default(),
                    "excerpt": payload.excerpt.clone().unwrap_or_default(),
                    "progress": payload.progress.unwrap_or(0.0),
                })
                .to_string()
            });
            if let Some(existing_id) = payload.id {
                tx.execute(
                    "UPDATE pdf_bookmarks SET update_time = ?1, bookmark_payload = ?2 WHERE id = ?3 AND pdf_id = ?4",
                    params![now, bm_payload, existing_id, payload.book_id],
                )
                .map_err(|e| db_err("EBOOK_BM_FAILED", "update pdf bookmark", e))?;
                existing_id
            } else {
                tx.execute(
                    "INSERT INTO pdf_bookmarks (create_time, update_time, pdf_id, bookmark_payload)
                     VALUES (?1, ?1, ?2, ?3)",
                    params![now, payload.book_id, bm_payload],
                )
                .map_err(|e| db_err("EBOOK_BM_FAILED", "insert pdf bookmark", e))?;
                tx.last_insert_rowid()
            }
        }
    };

    if tx.changes() != 1 {
        return Err("EBOOK_RECORD_CONFLICT".into());
    }
    write_operation(
        &tx,
        if payload.kind == BookKind::Ebook {
            "ebook-bookmark"
        } else {
            "pdf-bookmark"
        },
        if payload.id.is_some() {
            "update"
        } else {
            "insert"
        },
        id,
        now,
    )?;
    let row = read_bookmarks(&tx, payload.kind, payload.book_id, Some(&[id]))?
        .pop()
        .ok_or("EBOOK_RECORD_CONFLICT")?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(row)
}

fn delete_bookmark_in(conn: &mut Connection, p: BookRecordIdPayload) -> Result<bool, String> {
    let (table, owner, op) = match p.kind {
        BookKind::Ebook => ("ebook_bookmarks", "book_id", "ebook-bookmark"),
        BookKind::Pdf => ("pdf_bookmarks", "pdf_id", "pdf-bookmark"),
    };
    let tx = super::capture::transaction(conn).map_err(|e| e.to_string())?;
    check_origin(&tx, p.kind, p.book_id, p.origin.as_ref())?;
    let n = tx
        .execute(
            &format!("DELETE FROM {table} WHERE id=?1 AND {owner}=?2 AND update_time=?3"),
            params![p.id, p.book_id, p.expected_update_time],
        )
        .map_err(|e| e.to_string())?;
    if n != 1 {
        return Err("EBOOK_RECORD_CONFLICT".into());
    }
    write_operation(&tx, op, "delete", p.id, now_millis())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(true)
}

fn lineage_filter(kind: BookKind) -> String {
    let (annotations, owner) = match kind {
        BookKind::Ebook => ("ebook_annotations", "book_id"),
        BookKind::Pdf => ("pdf_annotations", "pdf_id"),
    };
    let side = |dir: &str| {
        format!("({dir}_kind=?1 AND {dir}_id=?2) OR ({dir}_kind=?1||'-annotation' AND {dir}_id IN (SELECT CAST(id AS TEXT) FROM {annotations} WHERE {owner}=?2))")
    };
    format!("{} OR {}", side("src"), side("dst"))
}

fn delete_impact_in(conn: &Connection, refs: &[BookRef]) -> Result<BookDeleteImpact, String> {
    let mut impact = BookDeleteImpact {
        ink_revision: ink::deletion_revision(conn, refs)?,
        book_count: refs.len(),
        ebook_count: 0,
        pdf_count: 0,
        annotation_count: 0,
        bookmark_count: 0,
        related_count: 0,
    };
    for r in refs {
        let (ann_sql, bm_sql) = match r.kind {
            BookKind::Ebook => {
                impact.ebook_count += 1;
                (
                    "SELECT COUNT(*) FROM ebook_annotations WHERE book_id = ?1",
                    "SELECT COUNT(*) FROM ebook_bookmarks WHERE book_id = ?1",
                )
            }
            BookKind::Pdf => {
                impact.pdf_count += 1;
                (
                    "SELECT COUNT(*) FROM pdf_annotations WHERE pdf_id = ?1",
                    "SELECT COUNT(*) FROM pdf_bookmarks WHERE pdf_id = ?1",
                )
            }
        };
        let anns: i64 = conn
            .query_row(ann_sql, [r.id], |row| row.get(0))
            .map_err(|e| e.to_string())?;
        let bms: i64 = conn
            .query_row(bm_sql, [r.id], |row| row.get(0))
            .map_err(|e| e.to_string())?;
        let rel: i64 = conn
            .query_row(
                &format!(
                    "SELECT COUNT(*) FROM entity_lineage WHERE {}",
                    lineage_filter(r.kind)
                ),
                params![r.kind.lineage_kind(), r.id.to_string()],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        impact.annotation_count += anns;
        impact.bookmark_count += bms;
        impact.related_count += rel;
    }
    Ok(impact)
}

fn delete_batch_in(
    conn: &mut Connection,
    refs: &[BookRef],
    ink_revision: &str,
) -> Result<usize, String> {
    if refs.is_empty() {
        return Ok(0);
    }
    let now = now_millis();
    let tx = super::capture::transaction(conn)
        .map_err(|e| db_err("EBOOK_DELETE_FAILED", "begin transaction", e))?;
    if ink::deletion_revision(&tx, refs)? != ink_revision {
        return Err("EBOOK_ORIGINAL_CHANGED".into());
    }
    let mut deleted = 0usize;

    for r in refs {
        tx.execute(
            &format!(
                "DELETE FROM entity_lineage WHERE {}",
                lineage_filter(r.kind)
            ),
            params![r.kind.lineage_kind(), r.id.to_string()],
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            "DELETE FROM chat_session WHERE scope=?1 AND domain_ref=?2",
            params![format!("{}-chat", r.kind.lineage_kind()), r.id.to_string()],
        )
        .map_err(|e| e.to_string())?;
        match r.kind {
            BookKind::Ebook => {
                tx.execute("DELETE FROM ebook_annotations WHERE book_id = ?1", [r.id])
                    .map_err(|e| db_err("EBOOK_DELETE_FAILED", "delete ebook annotations", e))?;
                tx.execute("DELETE FROM ebook_bookmarks WHERE book_id = ?1", [r.id])
                    .map_err(|e| db_err("EBOOK_DELETE_FAILED", "delete ebook bookmarks", e))?;
                let n = tx
                    .execute("DELETE FROM ebooks WHERE id = ?1", [r.id])
                    .map_err(|e| db_err("EBOOK_DELETE_FAILED", "delete ebook", e))?;
                if n > 0 {
                    write_operation(&tx, "ebook", "delete", r.id, now)?;
                    deleted += 1;
                }
            }
            BookKind::Pdf => {
                ink::remove(&tx, r.id)?;
                tx.execute("DELETE FROM pdf_annotations WHERE pdf_id = ?1", [r.id])
                    .map_err(|e| db_err("EBOOK_DELETE_FAILED", "delete pdf annotations", e))?;
                tx.execute("DELETE FROM pdf_bookmarks WHERE pdf_id = ?1", [r.id])
                    .map_err(|e| db_err("EBOOK_DELETE_FAILED", "delete pdf bookmarks", e))?;
                let n = tx
                    .execute("DELETE FROM pdfs WHERE id = ?1", [r.id])
                    .map_err(|e| db_err("EBOOK_DELETE_FAILED", "delete pdf", e))?;
                if n > 0 {
                    write_operation(&tx, "pdf", "delete", r.id, now)?;
                    deleted += 1;
                }
            }
        }
    }

    tx.commit()
        .map_err(|e| db_err("EBOOK_DELETE_FAILED", "commit delete", e))?;
    Ok(deleted)
}

fn list_related_in(
    conn: &Connection,
    kind: BookKind,
    book_id: i64,
) -> Result<BookRelatedResponse, String> {
    let lineage_kind = kind.lineage_kind();
    let book_id_str = book_id.to_string();
    let mut stmt = conn
        .prepare(
            "SELECT dst_kind, dst_id FROM entity_lineage
             WHERE src_kind = ?1 AND src_id = ?2
             UNION
             SELECT src_kind, src_id FROM entity_lineage
             WHERE dst_kind = ?1 AND dst_id = ?2
             UNION SELECT dst_kind,dst_id FROM entity_lineage l JOIN ebook_annotations a ON l.src_id=CAST(a.id AS TEXT)
               WHERE ?1='ebook' AND l.src_kind='ebook-annotation' AND a.book_id=?2
             UNION SELECT dst_kind,dst_id FROM entity_lineage l JOIN pdf_annotations a ON l.src_id=CAST(a.id AS TEXT)
               WHERE ?1='pdf' AND l.src_kind='pdf-annotation' AND a.pdf_id=?2",
        )
        .map_err(|e| db_err("EBOOK_RELATED_FAILED", "prepare lineage", e))?;
    let pairs: Vec<(String, String)> = stmt
        .query_map(params![lineage_kind, book_id_str], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .map_err(|e| db_err("EBOOK_RELATED_FAILED", "query lineage", e))?
        .collect::<Result<_, _>>()
        .map_err(|e| db_err("EBOOK_RELATED_FAILED", "read lineage", e))?;
    drop(stmt);

    let mut documents = Vec::new();

    let mut seen_docs = HashSet::new();

    for (dst_kind, dst_id) in pairs {
        let Ok(numeric_id) = dst_id.parse::<i64>() else {
            continue;
        };
        if !seen_docs.insert((dst_kind.clone(), numeric_id)) {
            continue;
        }
        match dst_kind.as_str() {
            "article" | "project-item" => {
                let query = if dst_kind == "article" {
                    "SELECT title, content_id, update_time FROM articles WHERE id = ?1 AND is_delete = 0"
                } else {
                    "SELECT title,content_id,update_time FROM project_item WHERE id=?1 AND project_item_type='document'"
                };
                if let Some((title, content_id, update_time)) = conn
                    .query_row(query, [numeric_id], |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, Option<i64>>(1)?,
                            r.get::<_, i64>(2)?,
                        ))
                    })
                    .optional()
                    .map_err(|e| e.to_string())?
                {
                    documents.push(BookRelatedDoc {
                        kind: dst_kind,
                        id: numeric_id,
                        content_id,
                        title,
                        update_time,
                    });
                }
            }
            "card" => {
                if let Some((content_id, update_time, raw_content)) = conn
                    .query_row(
                        "SELECT c.content_id, c.update_time, cs.content
                         FROM cards c
                         LEFT JOIN content_snapshots cs ON cs.id = c.content_id
                         WHERE c.id = ?1",
                        [numeric_id],
                        |r| {
                            Ok((
                                r.get::<_, Option<i64>>(0)?,
                                r.get::<_, i64>(1)?,
                                r.get::<_, Option<String>>(2)?,
                            ))
                        },
                    )
                    .optional()
                    .map_err(|e| e.to_string())?
                {
                    let plain = super::common::json_content_plain_text(raw_content);
                    let title = if plain.is_empty() {
                        format!("读书卡片 #{numeric_id}")
                    } else {
                        plain.chars().take(36).collect()
                    };
                    documents.push(BookRelatedDoc {
                        kind: "card".into(),
                        id: numeric_id,
                        content_id,
                        title,
                        update_time,
                    });
                }
            }
            _ => {}
        }
    }

    documents.sort_by(|a, b| b.update_time.cmp(&a.update_time));
    let chats = related_chats(conn, lineage_kind, &book_id_str)
        .map_err(|e| db_err("EBOOK_RELATED_FAILED", "read chats", e))?;
    Ok(BookRelatedResponse { documents, chats })
}

fn create_related_doc_in(
    conn: &mut Connection,
    payload: BookCreateRelatedDocPayload,
) -> Result<BookRelatedDoc, String> {
    let now = now_millis();
    let tx = super::capture::transaction(conn)
        .map_err(|e| db_err("EBOOK_RELATED_FAILED", "begin transaction", e))?;
    require_book(&tx, payload.kind, payload.book_id)?;
    if payload.require_empty
        && !list_related_in(&tx, payload.kind, payload.book_id)?
            .documents
            .is_empty()
    {
        return Err("EBOOK_RELATED_CHANGED".into());
    }
    library_resources::check_content_references(&tx, &payload.initial_content, &payload.contracts)?;
    let content_id = insert_content_record(
        &tx,
        &payload.initial_content,
        Some(&payload.contracts),
        payload.word_count,
        now,
    )?;

    let (doc_kind, doc_id, title) = if payload.doc_kind == "card" {
        tx.execute(
            "INSERT INTO cards (create_time, update_time, tags, content_id, is_top)
             VALUES (?1, ?1, '[]', ?2, 0)",
            params![now, content_id],
        )
        .map_err(|e| db_err("EBOOK_RELATED_FAILED", "insert card", e))?;
        let id = tx.last_insert_rowid();
        write_operation(&tx, "card", "insert", id, now)?;
        ("card".to_string(), id, payload.title)
    } else {
        tx.execute(
            "INSERT INTO articles (title, author, create_time, update_time, tags, links, banner_bg, is_top, is_delete, banner_position, content_id)
             VALUES (?1, '', ?2, ?2, '[]', '[]', '', 0, 0, 'center', ?3)",
            params![payload.title, now, content_id],
        )
        .map_err(|e| db_err("EBOOK_RELATED_FAILED", "insert article", e))?;
        let id = tx.last_insert_rowid();
        write_operation(&tx, "article", "insert", id, now)?;
        ("article".to_string(), id, payload.title)
    };

    tx.execute(
        "INSERT OR IGNORE INTO entity_lineage (src_kind, src_id, dst_kind, dst_id, relation, create_time)
         VALUES (?1, ?2, ?3, ?4, 'derived', ?5)",
        params![
            payload.kind.lineage_kind(),
            payload.book_id.to_string(),
            doc_kind,
            doc_id.to_string(),
            now,
        ],
    )
    .map_err(|e| db_err("EBOOK_RELATED_FAILED", "insert lineage", e))?;

    tx.commit()
        .map_err(|e| db_err("EBOOK_RELATED_FAILED", "commit related doc", e))?;

    Ok(BookRelatedDoc {
        kind: doc_kind,
        id: doc_id,
        content_id: Some(content_id),
        title,
        update_time: now,
    })
}

fn link_related_in(conn: &mut Connection, payload: BookLinkRelatedPayload) -> Result<(), String> {
    let now = now_millis();
    let relation = payload.relation.unwrap_or_else(|| "linked".into());
    let tx = super::capture::transaction(conn)
        .map_err(|e| db_err("EBOOK_RELATED_FAILED", "begin transaction", e))?;
    require_book(&tx, payload.kind, payload.book_id)?;
    let target = match payload.dst_kind.as_str() {
        "chat-session" if relation == "discussed_in" && payload.origin.is_some() => {
            check_origin(&tx, payload.kind, payload.book_id, payload.origin.as_ref())?;
            "SELECT 1 FROM chat_session WHERE id=?1 AND scope='main-chat' AND archived=0"
        }
        "article" => "SELECT 1 FROM articles WHERE id=?1 AND is_delete=0",
        "card" => "SELECT 1 FROM cards WHERE id=?1",
        _ => return Err("EBOOK_INVALID_TARGET".into()),
    };
    tx.query_row(target, [&payload.dst_id], |_| Ok(()))
        .map_err(|_| "EBOOK_RELATED_NOT_FOUND")?;
    tx.execute(
        "INSERT OR IGNORE INTO entity_lineage (src_kind, src_id, dst_kind, dst_id, relation, create_time)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            payload.kind.lineage_kind(),
            payload.book_id.to_string(),
            payload.dst_kind,
            payload.dst_id,
            relation,
            now,
        ],
    )
    .map_err(|e| db_err("EBOOK_RELATED_FAILED", "link related", e))?;
    tx.commit()
        .map_err(|e| db_err("EBOOK_RELATED_FAILED", "commit link", e))?;
    Ok(())
}

// ════════════════════════════════════════════════════════════════════════════
// Tauri Commands
// ════════════════════════════════════════════════════════════════════════════

fn remote_key(book: &UnifiedBookEntry) -> String {
    let version = serde_json::json!([
        book.source_id,
        book.kind,
        book.id,
        book.create_time,
        book.update_time,
        book.remote_url,
        book.content_hash
    ]);
    format!("ebook:{:x}", Sha256::digest(version.to_string().as_bytes()))
}
fn mark_downloaded<'a>(app: &AppHandle, books: impl Iterator<Item = &'a mut UnifiedBookEntry>) {
    let mut available = None;
    for book in books.filter(|b| {
        !b.is_local
            && !b.file_path.starts_with("tau-resource:")
            && (b.remote_url.starts_with("https://") || b.remote_url.starts_with("http://"))
    }) {
        let cache =
            available.get_or_insert_with(|| crate::remote_resource_cache::available_books(app));
        book.file_pending = !cache.contains(&remote_key(book));
    }
}

#[tauri::command]
pub async fn ebook_list(
    app: AppHandle,
    context: DatabaseCommandContext,
) -> Result<BookListResponse, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let conn = open_scoped_database(&app, Some(&context))?;
        let mut response = list_books_in(&conn)?;
        drop(conn);
        mark_downloaded(
            &app,
            response
                .items
                .iter_mut()
                .chain(response.continue_items.iter_mut()),
        );
        Ok(response)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn ebook_get(
    app: AppHandle,
    payload: BookRef,
    context: DatabaseCommandContext,
) -> Result<UnifiedBookEntry, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let conn = open_scoped_database(&app, Some(&context))?;
        let mut book = get_book_in(&conn, payload.kind, payload.id)?;
        drop(conn);
        mark_downloaded(&app, std::iter::once(&mut book));
        Ok(book)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn ebook_import(
    app: AppHandle,
    mut payload: BookImportPayload,
    context: DatabaseCommandContext,
) -> Result<BookImportResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        payload.content_hash = Some(original_hash(&app, &context, &payload.file_path)?);
        let mut conn = open_scoped_database(&app, Some(&context))?;
        import_book_in(&mut conn, payload)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn ebook_update_meta(
    app: AppHandle,
    payload: BookUpdateMetaPayload,
    context: DatabaseCommandContext,
) -> Result<UnifiedBookEntry, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut conn = open_scoped_database(&app, Some(&context))?;
        let mut book = update_meta_in(&mut conn, payload)?;
        drop(conn);
        mark_downloaded(&app, std::iter::once(&mut book));
        Ok(book)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn ebook_batch_update(
    app: AppHandle,
    payload: BookBatchUpdatePayload,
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
pub async fn ebook_rename_tag(
    app: AppHandle,
    payload: BookTagRenamePayload,
    context: DatabaseCommandContext,
) -> Result<BookTagMutationResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut conn = open_scoped_database(&app, Some(&context))?;
        rename_tag_in(&mut conn, payload)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn ebook_delete_tag(
    app: AppHandle,
    payload: BookTagDeletePayload,
    context: DatabaseCommandContext,
) -> Result<BookTagMutationResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut conn = open_scoped_database(&app, Some(&context))?;
        delete_tag_in(&mut conn, payload)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn ebook_record_progress(
    app: AppHandle,
    payload: BookProgressPayload,
    context: DatabaseCommandContext,
) -> Result<BookProgressResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut conn = open_scoped_database(&app, Some(&context))?;
        if payload.origin.is_none() {
            return Err("EBOOK_ORIGINAL_CHANGED".into());
        }
        record_progress_in(&mut conn, payload)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn ebook_annotations_list(
    app: AppHandle,
    payload: BookRef,
    context: DatabaseCommandContext,
) -> Result<Vec<BookAnnotationRecord>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let conn = open_scoped_database(&app, Some(&context))?;
        list_annotations_in(&conn, payload.kind, payload.id)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn ebook_annotation_upsert(
    app: AppHandle,
    payload: Vec<BookAnnotationUpsertPayload>,
    context: DatabaseCommandContext,
) -> Result<Vec<BookAnnotationRecord>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut conn = open_scoped_database(&app, Some(&context))?;
        if payload.iter().any(|row| row.origin.is_none()) {
            return Err("EBOOK_ORIGINAL_CHANGED".into());
        }
        save_annotations_in(&mut conn, payload)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn ebook_annotation_delete(
    app: AppHandle,
    payload: BookRecordIdPayload,
    context: DatabaseCommandContext,
) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut conn = open_scoped_database(&app, Some(&context))?;
        if payload.origin.is_none() {
            return Err("EBOOK_ORIGINAL_CHANGED".into());
        }
        delete_annotation_in(&mut conn, payload)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn ebook_bookmarks_list(
    app: AppHandle,
    payload: BookRef,
    context: DatabaseCommandContext,
) -> Result<Vec<BookBookmarkRecord>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let conn = open_scoped_database(&app, Some(&context))?;
        list_bookmarks_in(&conn, payload.kind, payload.id)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn ebook_bookmark_upsert(
    app: AppHandle,
    payload: BookBookmarkUpsertPayload,
    context: DatabaseCommandContext,
) -> Result<BookBookmarkRecord, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut conn = open_scoped_database(&app, Some(&context))?;
        if payload.origin.is_none() {
            return Err("EBOOK_ORIGINAL_CHANGED".into());
        }
        upsert_bookmark_in(&mut conn, payload)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn ebook_bookmark_delete(
    app: AppHandle,
    payload: BookRecordIdPayload,
    context: DatabaseCommandContext,
) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut conn = open_scoped_database(&app, Some(&context))?;
        if payload.origin.is_none() {
            return Err("EBOOK_ORIGINAL_CHANGED".into());
        }
        delete_bookmark_in(&mut conn, payload)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn ebook_delete_impact(
    app: AppHandle,
    refs: Vec<BookRef>,
    context: DatabaseCommandContext,
) -> Result<BookDeleteImpact, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let conn = open_scoped_database(&app, Some(&context))?;
        delete_impact_in(&conn, &refs)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn ebook_delete_batch(
    app: AppHandle,
    ink_revision: String,
    refs: Vec<BookRef>,
    context: DatabaseCommandContext,
) -> Result<usize, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut conn = open_scoped_database(&app, Some(&context))?;
        delete_batch_in(&mut conn, &refs, &ink_revision)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn ebook_related_list(
    app: AppHandle,
    payload: BookRef,
    context: DatabaseCommandContext,
) -> Result<BookRelatedResponse, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let conn = open_scoped_database(&app, Some(&context))?;
        list_related_in(&conn, payload.kind, payload.id)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn ebook_create_related_doc(
    app: AppHandle,
    payload: BookCreateRelatedDocPayload,
    context: DatabaseCommandContext,
) -> Result<BookRelatedDoc, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut conn = open_scoped_database(&app, Some(&context))?;
        create_related_doc_in(&mut conn, payload)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn ebook_link_related(
    app: AppHandle,
    payload: BookLinkRelatedPayload,
    context: DatabaseCommandContext,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut conn = open_scoped_database(&app, Some(&context))?;
        link_related_in(&mut conn, payload)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BookFileRequest {
    remote_url: String,
    source_id: Option<String>,
    content_hash: Option<String>,
    kind: BookKind,
    id: i64,
    file_path: String,
    update_time: i64,
    create_time: i64,
}

fn original_book(
    app: &AppHandle,
    context: &DatabaseCommandContext,
    payload: &BookFileRequest,
) -> Result<UnifiedBookEntry, String> {
    let conn = open_scoped_database(app, Some(context))?;
    let book = get_book_in(&conn, payload.kind, payload.id)?;
    if book.update_time != payload.update_time
        || book.create_time != payload.create_time
        || book.file_path != payload.file_path
        || book.source_id != payload.source_id
        || book.remote_url != payload.remote_url
        || book.content_hash != payload.content_hash
    {
        return Err("EBOOK_ORIGINAL_CHANGED".into());
    }
    Ok(book)
}

#[tauri::command]
pub async fn ebook_read_file_bytes(
    app: AppHandle,
    payload: BookFileRequest,
    context: DatabaseCommandContext,
) -> Result<tauri::ipc::Response, String> {
    #[cfg(native_pdf)]
    if payload.kind == BookKind::Pdf && pdf_available() {
        return Err("PDF_SESSION_REQUIRED".into());
    }
    let read_source = move |app: &AppHandle, context: &DatabaseCommandContext| {
        let book = original_book(app, context, &payload)?;
        let key = remote_key(&book);
        Ok::<_, String>((
            book.file_path,
            book.remote_url,
            book.is_local,
            book.update_time,
            book.content_hash,
            key,
        ))
    };
    let source = {
        let handle = app.clone();
        let scope = context.clone();
        let read = read_source.clone();
        tauri::async_runtime::spawn_blocking(move || read(&handle, &scope))
            .await
            .map_err(|e| e.to_string())??
    };
    let path = if source.0.starts_with("tau-resource:") {
        let handle = app.clone();
        let scope = resource_scope(&context);
        let reference = source.0.clone();
        tauri::async_runtime::spawn_blocking(move || {
            library_resources::resolve_local_file(&handle, &scope, &reference)
        })
        .await
        .map_err(|e| e.to_string())??
        .ok_or("RESOURCE_PENDING")?
    } else if !source.2 && (source.1.starts_with("https://") || source.1.starts_with("http://")) {
        crate::remote_resource_cache::remote_book(&app, &source.1, &source.5, source.4.as_deref())
            .await?
    } else {
        let root = crate::setting::resolve_app_dir(&app)?;
        library_resources::managed_source(&root, &source.0)?
    };
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = std::fs::read(path)
            .map_err(|e| db_err("EBOOK_FILE_READ_FAILED", "read original", e))?;
        if !source.0.starts_with("tau-resource:")
            && source.4.as_ref().is_some_and(|expected| {
                !expected.eq_ignore_ascii_case(&format!("{:x}", Sha256::digest(&bytes)))
            })
        {
            return Err("EBOOK_ORIGINAL_CHANGED".into());
        }
        if read_source(&app, &context)? != source {
            return Err("EBOOK_ORIGINAL_CHANGED".into());
        }
        Ok(tauri::ipc::Response::new(bytes))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_db() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(include_str!(
            "../../../../../packages/db-schema/schema/main.sql"
        ))
        .unwrap();
        db
    }

    #[test]
    fn meta_and_progress_never_touch_update_time_and_auto_complete_works() {
        let mut db = test_db();
        let imported = import_book_in(
            &mut db,
            BookImportPayload {
                kind: BookKind::Ebook,
                format: "epub".into(),
                file_name: "design.epub".into(),
                file_path: String::new(),
                remote_url: None,
                is_local: Some(true),
                title: Some("设计心理学".into()),
                author: Some("唐·诺曼".into()),
                publisher: Some("中信".into()),
                pub_year: Some(2015),
                isbn: None,
                doi: None,
                language: Some("zh-CN".into()),
                summary: None,
                tags: Some(vec!["技术/产品".into()]),
                chapter_count: Some(7),
                page_count: None,
                cover_path: None,
                parse_options: None,
                content_hash: Some("hash-abc".into()),
            },
        )
        .unwrap();
        assert!(imported.created);
        let original_update_time = imported.book.update_time;

        // 重复导入应合并标签且不动 update_time
        let dedup = import_book_in(
            &mut db,
            BookImportPayload {
                kind: BookKind::Ebook,
                format: "epub".into(),
                file_name: "design.epub".into(),
                file_path: String::new(),
                remote_url: None,
                is_local: Some(true),
                title: None,
                author: None,
                publisher: None,
                pub_year: None,
                isbn: None,
                doi: None,
                language: None,
                summary: None,
                tags: Some(vec!["经典".into()]),
                chapter_count: None,
                page_count: None,
                cover_path: None,
                parse_options: None,
                content_hash: Some("hash-abc".into()),
            },
        )
        .unwrap();
        assert!(!dedup.created);
        assert_eq!(dedup.book.update_time, original_update_time);
        assert_eq!(dedup.book.tags, vec!["技术/产品", "经典"]);

        // 进度推进 unread -> reading -> done，且 update_time 保持不变
        let p1 = record_progress_in(
            &mut db,
            BookProgressPayload {
                origin: None,
                linear_chapter_count: Some(7),

                kind: BookKind::Ebook,
                id: imported.book.id,
                progress: 0.34,
                last_cfi: Some("epubcfi(/6/4!/4/2)".into()),
                last_chapter_title: Some("第 3 章".into()),
                last_page: None,
                page_count: None,
                chapter_count: Some(7),
            },
        )
        .unwrap();
        assert_eq!(p1.reading_status, "reading");
        assert!(!p1.auto_completed);

        let p2 = record_progress_in(
            &mut db,
            BookProgressPayload {
                origin: None,
                linear_chapter_count: Some(7),

                kind: BookKind::Ebook,
                id: imported.book.id,
                progress: 0.97,
                last_cfi: None,
                last_chapter_title: None,
                last_page: None,
                page_count: None,
                chapter_count: Some(7),
            },
        )
        .unwrap();
        assert_eq!(p2.reading_status, "done");
        assert!(p2.auto_completed);

        let after = get_book_in(&db, BookKind::Ebook, imported.book.id).unwrap();
        assert_eq!(after.update_time, original_update_time);
    }

    #[test]
    fn cross_table_tag_rename_and_annotation_undo_restore_preserve_id() {
        let mut db = test_db();
        let eb = import_book_in(
            &mut db,
            BookImportPayload {
                kind: BookKind::Ebook,
                format: "epub".into(),
                file_name: "a.epub".into(),
                file_path: String::new(),
                remote_url: None,
                is_local: Some(true),
                title: Some("Book A".into()),
                author: None,
                publisher: None,
                pub_year: None,
                isbn: None,
                doi: None,
                language: None,
                summary: None,
                tags: Some(vec!["技术/系统".into()]),
                chapter_count: Some(4),
                page_count: None,
                cover_path: None,
                parse_options: None,
                content_hash: None,
            },
        )
        .unwrap()
        .book;
        let pdf = import_book_in(
            &mut db,
            BookImportPayload {
                kind: BookKind::Pdf,
                format: "pdf".into(),
                file_name: "paper.pdf".into(),
                file_path: String::new(),
                remote_url: None,
                is_local: Some(true),
                title: Some("Paper".into()),
                author: None,
                publisher: None,
                pub_year: None,
                isbn: None,
                doi: None,
                language: None,
                summary: None,
                tags: Some(vec!["技术/系统".into()]),
                chapter_count: None,
                page_count: Some(15),
                cover_path: None,
                parse_options: None,
                content_hash: None,
            },
        )
        .unwrap()
        .book;

        let renamed = rename_tag_in(
            &mut db,
            BookTagRenamePayload {
                from: "技术".into(),
                to: "工程".into(),
            },
        )
        .unwrap();
        assert_eq!(renamed.affected_ebooks, 1);
        assert_eq!(renamed.affected_pdfs, 1);
        assert_eq!(
            get_book_in(&db, BookKind::Ebook, eb.id).unwrap().tags,
            vec!["工程/系统"]
        );
        assert_eq!(
            get_book_in(&db, BookKind::Pdf, pdf.id).unwrap().tags,
            vec!["工程/系统"]
        );

        let ann = save_annotations_in(
            &mut db,
            vec![BookAnnotationUpsertPayload {
                origin: None,
                note_patch: None,
                expected_update_time: None,
                restore_created_at: None,
                row_type: None,
                id: None,
                kind: BookKind::Ebook,
                book_id: eb.id,
                cfi: Some("epubcfi(/6/2!/4/2)".into()),
                spine_index: Some(1),
                chapter_title: Some("第 1 章".into()),
                page_num: None,
                progress: Some(0.2),
                quote_text: Some("原句".into()),
                quote_context: None,
                color: Some("blue".into()),
                style: Some("underline".into()),
                notes: None,
                annotation_payload: None,
                area_data: None,
                annotation_key: None,
            }],
        )
        .unwrap()
        .remove(0);
        assert!(delete_annotation_in(
            &mut db,
            BookRecordIdPayload {
                origin: None,
                kind: BookKind::Ebook,
                id: ann.id,
                book_id: eb.id,
                expected_update_time: ann.update_time
            }
        )
        .unwrap());
        let restored = save_annotations_in(
            &mut db,
            vec![BookAnnotationUpsertPayload {
                origin: None,
                note_patch: None,
                expected_update_time: None,
                restore_created_at: Some(ann.create_time),
                row_type: None,
                id: Some(ann.id),
                kind: BookKind::Ebook,
                book_id: eb.id,
                cfi: Some(ann.cfi.clone()),
                spine_index: Some(1),
                chapter_title: Some("第 1 章".into()),
                page_num: None,
                progress: Some(0.2),
                quote_text: Some("原句".into()),
                quote_context: None,
                color: Some("blue".into()),
                style: Some("underline".into()),
                notes: None,
                annotation_payload: None,
                area_data: None,
                annotation_key: None,
            }],
        )
        .unwrap()
        .remove(0);
        assert_eq!(restored.id, ann.id);
    }

    fn fixture(db: &mut Connection, format: &str) -> UnifiedBookEntry {
        let kind = if format == "pdf" { "pdf" } else { "ebook" };
        import_book_in(db,serde_json::from_value(serde_json::json!({
            "kind":kind,"format":format,"fileName":format!("book.{format}"),"filePath":"","chapterCount":2,"pageCount":8
        })).unwrap()).unwrap().book
    }

    #[test]
    fn book_details_follow_local_receipt_without_resolving_or_opening_files() {
        let mut db = test_db();
        let book = fixture(&mut db, "epub");
        let hash = "b".repeat(64);
        db.execute(
            "INSERT INTO resource_blobs VALUES (?1,json_object('rootHash',?1,'size',88,'format','tau-resource'))",
            [&hash],
        )
        .unwrap();
        db.execute(
            "UPDATE ebooks SET file_path=?1 WHERE id=?2",
            params![format!("tau-resource:{hash}"), book.id],
        )
        .unwrap();
        let pending = get_book_in(&db, book.kind, book.id).unwrap();
        assert!(pending.file_pending);
        assert_eq!(pending.file_size, Some(88));
        db.execute(
            "INSERT INTO resource_local_files VALUES (?1,'receipt-only')",
            [hash],
        )
        .unwrap();
        assert!(!get_book_in(&db, book.kind, book.id).unwrap().file_pending);
        assert!(!list_books_in(&db).unwrap().items[0].file_pending);
    }

    #[test]
    fn pdf_bookmarks_interoperate_with_desktop_destinations_and_do_not_invent_targets() {
        let mut db = test_db();
        let book = fixture(&mut db, "pdf");
        let bookmark = upsert_bookmark_in(
            &mut db,
            serde_json::from_value(serde_json::json!({
                "kind":"pdf","bookId":book.id,"pageNum":4
            }))
            .unwrap(),
        )
        .unwrap();
        let duplicate =
            serde_json::from_value(serde_json::json!({"kind":"pdf","bookId":book.id,"pageNum":4}))
                .unwrap();
        assert_eq!(
            upsert_bookmark_in(&mut db, duplicate).unwrap_err(),
            "EBOOK_RECORD_CONFLICT"
        );
        let stored: Value = serde_json::from_str(&bookmark.bookmark_payload.unwrap()).unwrap();
        assert_eq!(stored["target"]["destination"]["pageIndex"], 4);
        for (target, page) in [
            (
                serde_json::json!({"action":{"destination":{"pageIndex":6}}}),
                6,
            ),
            (serde_json::json!({"action":{"uri":"about:blank"}}), -1),
        ] {
            db.execute(
                "UPDATE pdf_bookmarks SET bookmark_payload=?1 WHERE id=?2",
                params![
                    serde_json::json!({"target":target}).to_string(),
                    bookmark.id
                ],
            )
            .unwrap();
            assert_eq!(
                list_bookmarks_in(&db, book.kind, book.id).unwrap()[0].page_num,
                page
            );
        }
    }

    #[test]
    fn desktop_area_keeps_replication_identity_across_edit_delete_and_explicit_undo() {
        let mut db = test_db();
        let book = fixture(&mut db, "pdf");
        let object = serde_json::json!({"id":"engine-object","pageIndex":2}).to_string();
        let area = serde_json::json!({"pageIndex":2,"rect":{"x":20,"y":40,"width":35,"height":55}})
            .to_string();
        db.execute("INSERT INTO pdf_annotations(create_time,update_time,pdf_id,page_num,annotation_payload,color,notes,type,area_data,annotation_key)
            VALUES (11,13,?1,2,?2,'red','[]','area',?3,'replica-key')",params![book.id,object,area]).unwrap();
        let id = db.last_insert_rowid();
        let edit:BookAnnotationUpsertPayload=serde_json::from_value(serde_json::json!({
            "kind":"pdf","bookId":book.id,"id":id,"expectedUpdateTime":13,"color":"blue","annotationKey":"engine-object"
        })).unwrap();
        let edited = save_annotations_in(&mut db, vec![edit.clone()])
            .unwrap()
            .remove(0);
        assert_eq!(edited.annotation_key.as_deref(), Some("replica-key"));
        assert_eq!(edited.row_type.as_deref(), Some("area"));
        assert_eq!(edited.area_data.as_deref(), Some(area.as_str()));
        assert!(save_annotations_in(&mut db, vec![edit.clone()]).is_err());
        delete_annotation_in(
            &mut db,
            BookRecordIdPayload {
                origin: None,
                kind: book.kind,
                id,
                book_id: book.id,
                expected_update_time: edited.update_time,
            },
        )
        .unwrap();
        assert!(save_annotations_in(&mut db, vec![edit]).is_err());
        assert!(list_annotations_in(&db, book.kind, book.id)
            .unwrap()
            .is_empty());
        let mut backup = serde_json::to_value(&edited).unwrap();
        backup["restoreCreatedAt"] = edited.create_time.into();
        let restore: BookAnnotationUpsertPayload = serde_json::from_value(backup).unwrap();
        let restored = save_annotations_in(&mut db, vec![restore.clone()])
            .unwrap()
            .remove(0);
        assert_eq!(restored.annotation_key, edited.annotation_key);
        assert_eq!(restored.area_data, edited.area_data);
        assert_eq!(restored.row_type, edited.row_type);
        assert!(save_annotations_in(&mut db, vec![restore]).is_err());
    }

    #[test]
    fn txt_resplit_rolls_back_book_and_annotations_if_a_bookmark_was_changed() {
        let mut db = test_db();
        let book = fixture(&mut db, "txt");
        let mut payload =
            serde_json::json!({"kind":"ebook","bookId":book.id,"cfi":"original","spineIndex":0});
        let mark = save_annotations_in(
            &mut db,
            vec![serde_json::from_value(payload.clone()).unwrap()],
        )
        .unwrap()
        .remove(0);
        let point =
            upsert_bookmark_in(&mut db, serde_json::from_value(payload.take()).unwrap()).unwrap();
        let anchor = |id, time| serde_json::json!({"id":id,"expectedUpdateTime":time,"cfi":"new","spineIndex":2,"progress":0.7,"chapterTitle":"Part 3"});
        let mut patch = serde_json::json!({"kind":"ebook","id":book.id,"parseOptions":"{}","resplit":{
            "expectedUpdateTime":book.update_time,"expectedParseOptions":book.parse_options,"chapterCount":3,"lastCfi":"new","progress":0.7,
            "annotations":[anchor(mark.id,mark.update_time)],"bookmarks":[anchor(point.id,point.update_time-1)]}});
        assert!(update_meta_in(&mut db, serde_json::from_value(patch.clone()).unwrap()).is_err());
        assert_eq!(
            get_book_in(&db, book.kind, book.id).unwrap().parse_options,
            book.parse_options
        );
        assert_eq!(
            list_annotations_in(&db, book.kind, book.id).unwrap()[0].cfi,
            "original"
        );
        patch["resplit"]["bookmarks"][0]["expectedUpdateTime"] = point.update_time.into();
        let changed = update_meta_in(&mut db, serde_json::from_value(patch).unwrap()).unwrap();
        assert_eq!(changed.update_time, book.update_time);
        assert_eq!(changed.last_cfi.as_deref(), Some("new"));
        let mut late = serde_json::json!({"kind":"ebook","bookId":book.id,"cfi":"old","origin":{"createdAt":book.create_time,"updatedAt":book.update_time,"parseOptions":book.parse_options}});
        assert_eq!(
            upsert_bookmark_in(&mut db, serde_json::from_value(late.clone()).unwrap()).unwrap_err(),
            "EBOOK_ORIGINAL_CHANGED"
        );
        for restore in [false, true] {
            if restore {
                late["id"] = 42.into();
                late["restoreCreatedAt"] = 123.into();
            }
            assert_eq!(
                save_annotations_in(&mut db, vec![serde_json::from_value(late.clone()).unwrap()])
                    .unwrap_err(),
                "EBOOK_ORIGINAL_CHANGED"
            );
        }
        assert_eq!(
            list_bookmarks_in(&db, book.kind, book.id).unwrap()[0].cfi,
            "new"
        );
        assert_eq!(
            list_annotations_in(&db, book.kind, book.id).unwrap()[0].spine_index,
            2
        );
    }

    #[test]
    fn derived_articles_and_cards_keep_document_contracts_and_annotation_links() {
        let mut db = test_db();
        let book = fixture(&mut db, "epub");
        let contract = serde_json::json!({"format":2,"domain":"editor-node","owner":"host.paragraph","type":"paragraph","dataVersion":1,"kind":"block","isVoid":false,"textFields":[],"structuredFields":[],"resources":[]});
        let key = format!("{:x}", Sha256::digest(contract.to_string().as_bytes()));
        let contracts = serde_json::json!({key.clone():contract});
        let content = serde_json::json!([{"type":"paragraph","tauContract":key,"children":[{"type":"formatted","text":"Excerpt"}]}]);
        let mut inline = Value::Null;
        for kind in ["article", "card"] {
            let doc = create_related_doc_in(
                &mut db,
                BookCreateRelatedDocPayload {
                    require_empty: false,
                    kind: book.kind,
                    book_id: book.id,
                    doc_kind: kind.into(),
                    title: "Title".into(),
                    initial_content: content.clone(),
                    contracts: contracts.clone(),
                    word_count: 1,
                },
            )
            .unwrap();
            let stored: String = db
                .query_row(
                    "SELECT content FROM content_snapshots WHERE id=?1",
                    [doc.content_id.unwrap()],
                    |r| r.get(0),
                )
                .unwrap();
            let first: Value = serde_json::from_str(&stored).unwrap();
            assert_eq!(first[0]["tauContract"], key);
            inline = first;
        }
        let pending = BookCreateRelatedDocPayload {
            require_empty: true,
            kind: book.kind,
            book_id: book.id,
            doc_kind: "article".into(),
            title: "stale".into(),
            initial_content: content.clone(),
            contracts: contracts.clone(),
            word_count: 1,
        };
        assert_eq!(
            create_related_doc_in(&mut db, pending).unwrap_err(),
            "EBOOK_RELATED_CHANGED"
        );
        assert_eq!(
            list_related_in(&db, book.kind, book.id)
                .unwrap()
                .documents
                .len(),
            2
        );
        let ann=save_annotations_in(&mut db,vec![serde_json::from_value(serde_json::json!({
            "kind":"ebook","bookId":book.id,"cfi":"position",
            "notes":serde_json::json!([{"id":"note","note":inline,"contracts":contracts}]).to_string()
        })).unwrap()]).unwrap().remove(0);
        db.execute(
            "UPDATE entity_lineage SET src_kind='ebook-annotation',src_id=?1 WHERE dst_kind='card'",
            [ann.id.to_string()],
        )
        .unwrap();
        let related = list_related_in(&db, book.kind, book.id).unwrap();
        assert!(related
            .documents
            .iter()
            .any(|row| row.kind == "card" && row.content_id.is_some()));
        assert!(related
            .documents
            .iter()
            .any(|row| row.kind == "article" && row.content_id.is_some()));
    }

    #[test]
    fn local_reimport_recovers_missing_original_and_metadata_without_losing_bookmarks() {
        let mut db = test_db();
        for format in ["epub", "pdf"] {
            let book = fixture(&mut db, format);
            let table = if format == "epub" { "ebooks" } else { "pdfs" };
            db.execute(&format!("UPDATE {table} SET title=NULL,content_hash='same',is_local=0,remote_url='https://example.org/book' WHERE id=?1"),[book.id]).unwrap();
            let point = upsert_bookmark_in(
                &mut db,
                serde_json::from_value(serde_json::json!({
                    "kind":book.kind,"bookId":book.id,"pageNum":1,"cfi":"start"
                }))
                .unwrap(),
            )
            .unwrap();
            let mut payload:BookImportPayload=serde_json::from_value(serde_json::json!({
                "kind":book.kind,"format":format,"filePath":"source","fileName":"restored","title":"Recovered",
            })).unwrap();
            payload.content_hash = Some("same".into());
            let copy = import_book_in(&mut db, payload).unwrap();
            assert!(!copy.created);
            assert_eq!(copy.book.id, book.id);
            assert_eq!(copy.book.title, "Recovered");
            assert_eq!(copy.book.file_path, "source");
            assert_eq!(
                list_bookmarks_in(&db, book.kind, book.id).unwrap()[0].id,
                point.id
            );
        }
    }

    #[test]
    fn editing_one_note_after_concurrent_merge_preserves_other_entries_even_at_same_timestamp() {
        let mut db = test_db();
        let book = fixture(&mut db, "epub");
        let a = serde_json::json!({"id":"A","note":[],"contracts":{},"updateTime":1});
        let b = serde_json::json!({"id":"B","note":[],"contracts":{},"updateTime":2});
        let mut edited = a.clone();
        edited["updateTime"] = 3.into();
        let merged = serde_json::json!([a, b]);
        db.execute("INSERT INTO ebook_annotations(id,book_id,cfi,create_time,update_time,notes) VALUES(42,?1,'loc',1,10,?2)",params![book.id,merged.to_string()]).unwrap();
        let patch = serde_json::json!({"kind":"ebook","bookId":book.id,"id":42,"expectedUpdateTime":10,
            "notePatch":{"id":"A","expected":a,"replacement":edited,"annotationCreatedAt":1}});
        let row = save_annotations_in(
            &mut db,
            vec![serde_json::from_value(patch.clone()).unwrap()],
        )
        .unwrap()
        .remove(0);
        assert_eq!(
            serde_json::from_str::<Value>(&row.notes).unwrap(),
            serde_json::json!([edited, b])
        );
        let mut next = patch.clone();
        next["notePatch"]["expected"] = edited.clone();
        next["notePatch"]["replacement"] =
            serde_json::json!({"id":"A","note":[],"contracts":{},"updateTime":4});
        db.execute(
            "UPDATE ebook_annotations SET notes=?1 WHERE id=42",
            [serde_json::json!([edited]).to_string()],
        )
        .unwrap();
        let retained =
            save_annotations_in(&mut db, vec![serde_json::from_value(next.clone()).unwrap()])
                .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&retained[0].notes).unwrap(),
            serde_json::json!([next["notePatch"]["replacement"]])
        );
        let mut conflict = patch.clone();
        conflict["expectedUpdateTime"] = row.update_time.into();
        conflict["notePatch"]["replacement"] = Value::Null;
        assert!(
            save_annotations_in(&mut db, vec![serde_json::from_value(conflict).unwrap()]).is_err()
        );
        let stale = serde_json::json!({"kind":"ebook","bookId":book.id,"id":42,"expectedUpdateTime":row.update_time,"notes":"[]"});
        assert!(
            save_annotations_in(&mut db, vec![serde_json::from_value(stale).unwrap()]).is_err()
        );
    }

    #[test]
    fn metadata_edits_keep_remote_fields_merge_tag_intents_and_reject_same_field_conflicts() {
        let mut db = test_db();
        for format in ["epub", "pdf"] {
            let book = fixture(&mut db, format);
            let table = if format == "pdf" { "pdfs" } else { "ebooks" };
            let baseline = serde_json::to_value(&book).unwrap();
            db.execute(&format!("UPDATE {table} SET author='remote',pub_year=2025,tags='[\"remote\"]' WHERE id=?1"),[book.id]).unwrap();
            let patch = serde_json::json!({"kind":book.kind,"id":book.id,"expectedMeta":baseline,"summary":"new","tags":["local"]});
            let changed =
                update_meta_in(&mut db, serde_json::from_value(patch.clone()).unwrap()).unwrap();
            assert_eq!(changed.author.as_deref(), Some("remote"));
            assert_eq!(changed.pub_year, Some(2025));
            assert!(
                changed.tags.contains(&"remote".to_string())
                    && changed.tags.contains(&"local".to_string())
            );
            assert_eq!(changed.update_time, book.update_time);
            let mut conflict = patch;
            conflict["author"] = "other".into();
            conflict["summary"] = "lost".into();
            assert!(update_meta_in(&mut db, serde_json::from_value(conflict).unwrap()).is_err());
            assert_eq!(
                get_book_in(&db, book.kind, book.id)
                    .unwrap()
                    .summary
                    .as_deref(),
                Some("new")
            );
        }
    }

    #[test]
    fn book_chat_links_are_idempotent_and_never_own_the_main_session() {
        let mut db = test_db();
        let book = fixture(&mut db, "epub");
        let pdf = fixture(&mut db, "pdf");
        db.execute_batch(
            "INSERT INTO chat_session(id,scope,session_file,create_time,update_time)
            VALUES('first','main-chat','1.jsonl',1,2),('latest','main-chat','2.jsonl',1,3),
                  ('other','content-chat','3.jsonl',1,4)",
        )
        .unwrap();
        let link = |id: &str, created_at| BookLinkRelatedPayload {
            kind: book.kind,
            book_id: book.id,
            dst_kind: "chat-session".into(),
            dst_id: id.into(),
            relation: Some("discussed_in".into()),
            origin: Some(BookOrigin {
                created_at,
                updated_at: book.update_time,
                parse_options: book.parse_options.clone(),
            }),
        };
        assert!(link_related_in(&mut db, link("first", book.create_time + 1)).is_err());
        assert!(link_related_in(&mut db, link("other", book.create_time)).is_err());
        for id in ["latest", "first", "latest"] {
            link_related_in(&mut db, link(id, book.create_time)).unwrap();
        }
        let related = list_related_in(&db, book.kind, book.id).unwrap();
        assert_eq!(
            related
                .chats
                .iter()
                .map(|row| row.id.as_str())
                .collect::<Vec<_>>(),
            ["latest", "first"]
        );
        assert!(list_related_in(&db, pdf.kind, pdf.id)
            .unwrap()
            .chats
            .is_empty());
        db.execute("DELETE FROM chat_session WHERE id='latest'", [])
            .unwrap();
        assert_eq!(
            list_related_in(&db, book.kind, book.id).unwrap().chats[0].id,
            "first"
        );
        let refs = [BookRef {
            kind: book.kind,
            id: book.id,
        }];
        let impact = delete_impact_in(&db, &refs).unwrap();
        delete_batch_in(&mut db, &refs, &impact.ink_revision).unwrap();
        assert_eq!(
            db.query_row(
                "SELECT COUNT(*) FROM chat_session WHERE id='first'",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            1
        );
        assert!(list_related_in(&db, book.kind, book.id)
            .unwrap()
            .chats
            .is_empty());
    }

    #[test]
    fn deleting_pdf_removes_owned_sessions_and_annotation_edges_only() {
        let mut db = test_db();
        let book = fixture(&mut db, "pdf");
        db.execute("INSERT INTO pdf_annotations(id,create_time,update_time,pdf_id,page_num,annotation_payload,color,notes,type,annotation_key) VALUES (52,11,13,?1,2,'{}','red','[]','text','key')",[book.id]).unwrap();
        db.execute("INSERT INTO chat_session(id,scope,domain_ref,session_file,create_time,update_time) VALUES('p','pdf-chat',?1,'p.jsonl',1,1),('o','pdf-chat','999','o.jsonl',1,1)",[book.id.to_string()]).unwrap();
        db.execute_batch("INSERT INTO entity_lineage(src_kind,src_id,dst_kind,dst_id,relation,create_time) VALUES ('pdf-annotation','52','article','9','derived_from',1),('ebook-annotation','52','article','9','derived_from',1)").unwrap();
        let refs = [BookRef {
            kind: book.kind,
            id: book.id,
        }];
        let impact = delete_impact_in(&db, &refs).unwrap();
        assert_eq!(impact.related_count, 1);
        assert_eq!(
            delete_batch_in(&mut db, &refs, &impact.ink_revision).unwrap(),
            1
        );
        assert_eq!(
            db.query_row("SELECT group_concat(id) FROM chat_session", [], |r| r
                .get::<_, String>(0))
                .unwrap(),
            "o"
        );
        assert_eq!(
            db.query_row(
                "SELECT group_concat(src_kind) FROM entity_lineage",
                [],
                |r| r.get::<_, String>(0)
            )
            .unwrap(),
            "ebook-annotation"
        );
    }

    #[test]
    fn batch_returns_only_requested_rows_in_input_order_and_rolls_back_on_conflict() {
        let mut db = test_db();
        let book = fixture(&mut db, "epub");
        let create = |spine: i64| {
            serde_json::from_value(serde_json::json!({"kind":"ebook","bookId":book.id,"cfi":format!("loc-{spine}"),"spineIndex":spine})).unwrap()
        };
        let old = save_annotations_in(&mut db, vec![create(0)])
            .unwrap()
            .remove(0);
        let rows = save_annotations_in(&mut db, vec![create(2), create(1)]).unwrap();
        assert_eq!(
            rows.iter().map(|a| a.cfi.as_str()).collect::<Vec<_>>(),
            ["loc-2", "loc-1"]
        );
        let edit=serde_json::from_value(serde_json::json!({"kind":"ebook","bookId":book.id,"id":old.id,"expectedUpdateTime":old.update_time-1,"color":"green"})).unwrap();
        assert!(save_annotations_in(&mut db, vec![create(3), edit]).is_err());
        let delete=serde_json::from_value(serde_json::json!({"kind":"ebook","bookId":book.id,"id":old.id,"expectedUpdateTime":old.update_time-1})).unwrap();
        assert_eq!(
            delete_annotation_in(&mut db, delete).unwrap_err(),
            "EBOOK_RECORD_CONFLICT"
        );
        assert_eq!(
            list_annotations_in(&db, book.kind, book.id).unwrap().len(),
            3
        );
    }
}
