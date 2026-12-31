use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

use jieba_rs::Jieba;
use rusqlite::{params, Connection};
use serde_json::Value;
use tauri::AppHandle;

use super::index_db;

static JIEBA: OnceLock<Jieba> = OnceLock::new();
#[derive(Debug, Default)]
pub(super) struct IndexScope {
    full: bool,
    kinds: HashSet<&'static str>,
    ids: HashMap<&'static str, HashSet<i64>>,
    contents: HashSet<i64>,
}

impl IndexScope {
    fn all() -> Self {
        Self {
            full: true,
            ..Self::default()
        }
    }

    pub(super) fn observe(&mut self, table: &str, id: Option<i64>) {
        if self.full {
            return;
        }
        let kind = match table {
            "cards" => "card",
            "articles" => "article",
            "project_item" => "project-item",
            "diary_entries" => "diary-daily",
            "flashcards" => "flashcard",
            "plugin_entities" => "plugin-entity",
            "todo_item" => "todo",
            "calendar_event" | "calendar_event_records" => "calendar-event",
            "contents" | "content_document_blocks" => {
                if let Some(id) = id {
                    self.contents.insert(id);
                } else {
                    self.full = true;
                }
                return;
            }
            // 容器改名、分段删除后不能只按现有行反查原拥有者。
            "todo_group" => {
                self.kinds.insert("todo");
                return;
            }
            "calendar" | "calendar_group" => {
                self.kinds.insert("calendar-event");
                return;
            }
            "diary_segments" => {
                self.kinds.insert("diary-daily");
                return;
            }
            _ => return,
        };
        if let Some(id) = id {
            self.ids.entry(kind).or_default().insert(id);
        } else {
            self.kinds.insert(kind);
        }
    }

    fn empty(&self) -> bool {
        !self.full && self.contents.is_empty() && self.kinds.is_empty() && self.ids.is_empty()
    }

    fn merge(&mut self, other: Self) {
        self.full |= other.full;
        if self.full {
            return;
        }
        self.kinds.extend(other.kinds);
        self.contents.extend(other.contents);
        for (kind, ids) in other.ids {
            self.ids.entry(kind).or_default().extend(ids);
        }
    }

    fn resolve(&mut self, db: &Connection) -> Result<(), String> {
        if self.full || self.contents.is_empty() {
            return Ok(());
        }
        let contents = serde_json::to_string(&self.contents).map_err(|e| e.to_string())?;
        for (kind, table, owner, column) in [
            ("card", "cards", "id", "content_id"),
            ("article", "articles", "id", "content_id"),
            ("project-item", "project_item", "id", "content_id"),
            ("diary-daily", "diary_entries", "id", "content_id"),
            ("diary-daily", "diary_segments", "diary_id", "content_id"),
            ("plugin-entity", "plugin_entities", "id", "content_id"),
            ("todo", "todo_item", "id", "description_content_id"),
            (
                "calendar-event",
                "calendar_event",
                "id",
                "detail_content_id",
            ),
        ] {
            let mut stmt = db.prepare(&format!("SELECT {owner} FROM {table} WHERE {column} IN (SELECT value FROM json_each(?1))")).map_err(|e|e.to_string())?;
            let rows = stmt
                .query_map([&contents], |row| row.get::<_, i64>(0))
                .map_err(|e| e.to_string())?;
            for id in rows {
                self.ids
                    .entry(kind)
                    .or_default()
                    .insert(id.map_err(|e| e.to_string())?);
            }
        }
        Ok(())
    }

    fn predicate(&self, kind: &str, column: &str) -> String {
        if self.full || self.kinds.contains(kind) {
            return "1".into();
        }
        let Some(ids) = self.ids.get(kind) else {
            return "0".into();
        };
        let values = ids.iter().map(i64::to_string).collect::<Vec<_>>().join(",");
        format!("{column} IN ({values})")
    }

    fn includes(&self, key: &str) -> bool {
        self.full
            || key.split_once(':').is_some_and(|(kind, id)| {
                self.kinds.contains(kind)
                    || id
                        .parse::<i64>()
                        .is_ok_and(|id| self.ids.get(kind).is_some_and(|ids| ids.contains(&id)))
            })
    }
}

#[derive(Default)]
struct ReconcileState {
    running: HashSet<String>,
    pending: HashMap<String, IndexScope>,
}

static RECONCILE_STATE: OnceLock<Mutex<ReconcileState>> = OnceLock::new();

struct ReconcileStats {
    scanned: usize,
    reused: usize,
    indexed: usize,
    removed_empty: usize,
    removed_stale: usize,
    skipped_up_to_date: usize,
}

struct IndexableRow {
    prefixed_id: String,
    update_time: i64,
    title: String,
    content_raw: Option<String>,
    extra: String,
    type_name: &'static str,
}

impl ReconcileStats {
    fn removed_total(&self) -> usize {
        self.removed_empty + self.removed_stale
    }
}

fn reconcile_state() -> &'static Mutex<ReconcileState> {
    RECONCILE_STATE.get_or_init(|| Mutex::new(ReconcileState::default()))
}

// 旧库后台任务可能在切库后重建索引目录。暂存与注销之间不接受新的重建任务。
pub(super) fn idle_for_delete(name: &str) -> Result<impl Drop, String> {
    let state = reconcile_state().lock().map_err(|_| "DB_DELETE_FAILED")?;
    if state.running.contains(name) {
        return Err("DB_DELETE_FAILED".into());
    }
    Ok(state)
}

fn find_all_text(value: &Value, out: &mut Vec<String>) {
    match value {
        Value::Object(map) => {
            if let Some(text) = map.get("text").and_then(|v| v.as_str()) {
                let trimmed = text.trim();
                if !trimmed.is_empty() {
                    out.push(trimmed.to_string());
                }
            }
            for child in map.values() {
                find_all_text(child, out);
            }
        }
        Value::Array(list) => {
            for child in list {
                find_all_text(child, out);
            }
        }
        _ => {}
    }
}

fn extract_plain_text(content_raw: &str) -> String {
    let parsed = serde_json::from_str::<Value>(content_raw);
    let Ok(value) = parsed else {
        return content_raw.trim().to_string();
    };
    let mut fragments = vec![];
    find_all_text(&value, &mut fragments);
    fragments.join("\n").trim().to_string()
}

fn segment_text(text: &str) -> String {
    let jieba = JIEBA.get_or_init(Jieba::new);
    jieba
        .cut_for_search(text, true)
        .iter()
        .map(|token| token.trim())
        .filter(|token| !token.is_empty())
        .map(|token| token.to_string())
        .collect::<Vec<String>>()
        .join(" ")
}

fn parse_tags_text(raw: Option<String>) -> String {
    raw.and_then(|value| serde_json::from_str::<Vec<String>>(&value).ok())
        .unwrap_or_default()
        .join(" ")
}

fn max_update_time(entity_time: i64, content_time: Option<i64>) -> i64 {
    entity_time.max(content_time.unwrap_or(0))
}

fn make_indexable_row(
    prefixed_id: String,
    update_time: i64,
    type_name: &'static str,
    title: impl Into<String>,
    content_raw: Option<String>,
    extra: impl Into<String>,
) -> IndexableRow {
    IndexableRow {
        prefixed_id,
        update_time,
        title: title.into(),
        content_raw,
        extra: extra.into(),
        type_name,
    }
}

impl IndexableRow {
    fn tokenize(self) -> (String, String) {
        let body = self
            .content_raw
            .as_deref()
            .map(extract_plain_text)
            .unwrap_or_default();
        let searchable = [body, self.extra]
            .into_iter()
            .filter(|part| !part.trim().is_empty())
            .collect::<Vec<_>>()
            .join("\n");
        (segment_text(&self.title), segment_text(&searchable))
    }

    fn input_digest(&self) -> [u8; 32] {
        use sha2::{Digest, Sha256};
        let mut hash = Sha256::new();
        hash.update(self.update_time.to_le_bytes());
        for text in [
            &self.prefixed_id,
            &self.title,
            self.content_raw.as_deref().unwrap_or_default(),
            &self.extra,
        ] {
            hash.update((text.len() as u64).to_be_bytes());
            hash.update(text.as_bytes());
        }
        hash.finalize().into()
    }
}

// 分词规则改变时换版本。原文和实际索引结果必须同时匹配，单靠更新时间会漏掉同时间戳的改动。
const SEARCH_PROOFS: &str = "mobile-fts:inputs:v1";
const MAX_PROOFS: usize = 32768;
fn proof(input: &[u8; 32], output: Option<&[u8; 32]>) -> String {
    use sha2::{Digest, Sha256};
    let mut hash = Sha256::new_with_prefix(input);
    if let Some(output) = output {
        hash.update(output);
    }
    format!("{:x}", hash.finalize())
}
fn output_digest(kind: &str, title: &str, content: &str) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    let mut hash = Sha256::new();
    for text in [kind, title, content] {
        hash.update((text.len() as u64).to_be_bytes());
        hash.update(text.as_bytes());
    }
    hash.finalize().into()
}

fn load_indexable_rows(
    main_conn: &Connection,
    scope: &IndexScope,
) -> Result<Vec<IndexableRow>, String> {
    let mut rows = Vec::new();

    let mut stmt = main_conn
        .prepare(&format!(
            "SELECT c.id, c.update_time, c.tags, ct.update_time, ct.content
             FROM cards c LEFT JOIN content_snapshots ct ON c.content_id = ct.id WHERE {}",
            scope.predicate("card", "c.id")
        ))
        .map_err(|e| format!("DB_OPEN_FAILED: Failed to prepare cards index query: {e}"))?;
    let card_rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, Option<i64>>(3)?,
                row.get::<_, Option<String>>(4)?,
            ))
        })
        .map_err(|e| format!("DB_OPEN_FAILED: Failed to query cards for index: {e}"))?;
    for row in card_rows {
        let (id, update_time, tags, content_time, content) =
            row.map_err(|e| format!("DB_OPEN_FAILED: Failed to read card index row: {e}"))?;
        rows.push(make_indexable_row(
            format!("card:{id}"),
            max_update_time(update_time, content_time),
            "card",
            "",
            content,
            parse_tags_text(tags),
        ));
    }

    let mut stmt = main_conn
        .prepare(&format!(
            "SELECT a.id, a.title, a.author, a.tags, a.update_time, c.update_time, c.content
             FROM articles a LEFT JOIN content_snapshots c ON a.content_id = c.id
             WHERE a.is_delete = 0 AND {}",
            scope.predicate("article", "a.id")
        ))
        .map_err(|e| format!("DB_OPEN_FAILED: Failed to prepare articles index query: {e}"))?;
    let article_rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, i64>(4)?,
                row.get::<_, Option<i64>>(5)?,
                row.get::<_, Option<String>>(6)?,
            ))
        })
        .map_err(|e| format!("DB_OPEN_FAILED: Failed to query articles for index: {e}"))?;
    for row in article_rows {
        let (id, title, author, tags, update_time, content_time, content) =
            row.map_err(|e| format!("DB_OPEN_FAILED: Failed to read article index row: {e}"))?;
        let extra = [author.unwrap_or_default(), parse_tags_text(tags)]
            .into_iter()
            .filter(|part| !part.trim().is_empty())
            .collect::<Vec<_>>()
            .join(" ");
        rows.push(make_indexable_row(
            format!("article:{id}"),
            max_update_time(update_time, content_time),
            "article",
            title,
            content,
            extra,
        ));
    }

    let mut stmt = main_conn
        .prepare(&format!(
            "SELECT pi.id, pi.title, pi.update_time, c.update_time, c.content, pi.tags
             FROM project_item pi LEFT JOIN content_snapshots c ON pi.content_id = c.id
             WHERE COALESCE(pi.ref_type, '') = '' AND {}",
            scope.predicate("project-item", "pi.id")
        ))
        .map_err(|e| format!("DB_OPEN_FAILED: Failed to prepare project index query: {e}"))?;
    let project_rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, Option<i64>>(3)?,
                row.get::<_, Option<String>>(4)?,
                row.get::<_, Option<String>>(5)?,
            ))
        })
        .map_err(|e| format!("DB_OPEN_FAILED: Failed to query project items for index: {e}"))?;
    for row in project_rows {
        let (id, title, update_time, content_time, content, tags) =
            row.map_err(|e| format!("DB_OPEN_FAILED: Failed to read project index row: {e}"))?;
        rows.push(make_indexable_row(
            format!("project-item:{id}"),
            max_update_time(update_time, content_time),
            "project-item",
            title,
            content,
            parse_tags_text(tags),
        ));
    }

    let mut segment_map: HashMap<i64, (i64, Vec<String>)> = HashMap::new();
    let mut stmt = main_conn
        .prepare(&format!(
            "SELECT s.diary_id, s.update_time, c.content
             FROM diary_segments s JOIN content_snapshots c ON s.content_id = c.id WHERE {}",
            scope.predicate("diary-daily", "s.diary_id")
        ))
        .map_err(|e| format!("DB_OPEN_FAILED: Failed to prepare diary segment index query: {e}"))?;
    let segment_rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, Option<String>>(2)?,
            ))
        })
        .map_err(|e| format!("DB_OPEN_FAILED: Failed to query diary segments for index: {e}"))?;
    for row in segment_rows {
        let (diary_id, update_time, content) = row
            .map_err(|e| format!("DB_OPEN_FAILED: Failed to read diary segment index row: {e}"))?;
        let entry = segment_map
            .entry(diary_id)
            .or_insert_with(|| (0, Vec::new()));
        entry.0 = entry.0.max(update_time);
        if let Some(content) = content {
            entry.1.push(content);
        }
    }

    let mut stmt = main_conn
        .prepare(&format!(
            "SELECT d.id, d.type, d.date, d.tags, d.update_time, c.update_time, c.content
             FROM diary_entries d LEFT JOIN content_snapshots c ON d.content_id = c.id WHERE {}",
            scope.predicate("diary-daily", "d.id")
        ))
        .map_err(|e| format!("DB_OPEN_FAILED: Failed to prepare diary index query: {e}"))?;
    let diary_rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, i64>(4)?,
                row.get::<_, Option<i64>>(5)?,
                row.get::<_, Option<String>>(6)?,
            ))
        })
        .map_err(|e| format!("DB_OPEN_FAILED: Failed to query diary entries for index: {e}"))?;
    for row in diary_rows {
        let (id, diary_type, date, tags, update_time, content_time, content) =
            row.map_err(|e| format!("DB_OPEN_FAILED: Failed to read diary index row: {e}"))?;
        let mut bodies = vec![];
        if let Some(content) = content {
            bodies.push(content);
        }
        let mut latest_segment_time = 0;
        if let Some((segment_time, segments)) = segment_map.get(&id) {
            latest_segment_time = *segment_time;
            bodies.extend(segments.iter().cloned());
        }
        let content = if bodies.is_empty() {
            None
        } else {
            Some(bodies.join("\n"))
        };
        rows.push(make_indexable_row(
            format!("diary-daily:{id}"),
            update_time
                .max(content_time.unwrap_or(0))
                .max(latest_segment_time),
            "diary-daily",
            date,
            content,
            format!("{} {}", diary_type, parse_tags_text(tags)),
        ));
    }

    // 闪卡：题干（Slate JSON）为主文本，详情提纯与 tags 进 extra；
    // 卡组名仅作展示（hydrate 时现查 flashcard_decks），不进索引文本
    let mut stmt = main_conn
        .prepare(&format!(
            "SELECT id, update_time, prompt, detail, tags FROM flashcards WHERE {}",
            scope.predicate("flashcard", "id")
        ))
        .map_err(|e| format!("DB_OPEN_FAILED: Failed to prepare flashcards index query: {e}"))?;
    let flashcard_rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, Option<String>>(4)?,
            ))
        })
        .map_err(|e| format!("DB_OPEN_FAILED: Failed to query flashcards index rows: {e}"))?;
    for row in flashcard_rows {
        let (id, update_time, prompt, detail, tags) =
            row.map_err(|e| format!("DB_OPEN_FAILED: Failed to read flashcard index row: {e}"))?;
        let extra = [
            detail
                .as_deref()
                .map(extract_plain_text)
                .unwrap_or_default(),
            parse_tags_text(tags),
        ]
        .into_iter()
        .filter(|part| !part.trim().is_empty())
        .collect::<Vec<_>>()
        .join("\n");
        rows.push(make_indexable_row(
            format!("flashcard:{id}"),
            update_time,
            "flashcard",
            "",
            prompt,
            extra,
        ));
    }

    let mut stmt=main_conn.prepare(&format!("SELECT e.id,e.title,e.update_time,c.update_time,c.content FROM plugin_entities e JOIN content_snapshots c ON c.id=e.content_id WHERE {}",scope.predicate("plugin-entity", "e.id"))).map_err(|error|format!("DB_OPEN_FAILED: Failed to prepare plugin entity index query: {error}"))?;
    let entities = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
                row.get::<_, i64>(3)?,
                row.get::<_, Option<String>>(4)?,
            ))
        })
        .map_err(|error| format!("DB_OPEN_FAILED: Failed to query plugin entity index: {error}"))?;
    for row in entities {
        let (id, title, updated, content_updated, content) =
            row.map_err(|error| error.to_string())?;
        rows.push(make_indexable_row(
            format!("plugin-entity:{id}"),
            updated.max(content_updated),
            "plugin-entity",
            title,
            content,
            "",
        ));
    }

    // 未归档待办：索引标题、富文本备注、标签与清单名
    let mut stmt = main_conn
        .prepare(&format!("SELECT ti.id, ti.title, ti.tags, MAX(ti.update_time,COALESCE(g.update_time,0)), c.update_time, c.content, g.title
             FROM todo_item ti
             LEFT JOIN content_snapshots c ON c.id = ti.description_content_id
             LEFT JOIN todo_group g ON g.id = ti.group_id
             WHERE ti.is_archived = 0 AND {}",scope.predicate("todo", "ti.id")))
        .map_err(|e| format!("DB_OPEN_FAILED: Failed to prepare todo index query: {e}"))?;
    let todo_rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, i64>(3)?,
                row.get::<_, Option<i64>>(4)?,
                row.get::<_, Option<String>>(5)?,
                row.get::<_, Option<String>>(6)?,
            ))
        })
        .map_err(|e| format!("DB_OPEN_FAILED: Failed to query todo index rows: {e}"))?;
    for row in todo_rows {
        let (id, title, tags, update_time, content_time, content, group_title) =
            row.map_err(|e| format!("DB_OPEN_FAILED: Failed to read todo index row: {e}"))?;
        let extra = [parse_tags_text(tags), group_title.unwrap_or_default()]
            .into_iter()
            .filter(|part| !part.trim().is_empty())
            .collect::<Vec<_>>()
            .join(" ");
        rows.push(make_indexable_row(
            format!("todo:{id}"),
            max_update_time(update_time, content_time),
            "todo",
            title,
            content,
            extra,
        ));
    }

    // 用户日历日程：跳过系统日历投射（截止/周期/番茄钟），避免与待办结果重复
    let mut stmt = main_conn
        .prepare(&format!("SELECT e.id, e.title, e.location, MAX(e.update_time,c.update_time), ct.update_time, ct.content, c.title
             FROM calendar_event e
             JOIN calendar c ON c.id = e.calendar_id
             LEFT JOIN calendar_group g ON g.id = c.group_id
             LEFT JOIN calendar_group pg ON pg.id = g.parent_group_id
             LEFT JOIN content_snapshots ct ON ct.id = e.detail_content_id AND e.detail_content_id > 0
             WHERE c.archived = 0
               AND COALESCE(g.is_system, 0) = 0
               AND COALESCE(pg.is_system, 0) = 0 AND {}",scope.predicate("calendar-event", "e.id")))
        .map_err(|e| format!("DB_OPEN_FAILED: Failed to prepare calendar event index query: {e}"))?;
    let event_rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, i64>(3)?,
                row.get::<_, Option<i64>>(4)?,
                row.get::<_, Option<String>>(5)?,
                row.get::<_, Option<String>>(6)?,
            ))
        })
        .map_err(|e| format!("DB_OPEN_FAILED: Failed to query calendar event index rows: {e}"))?;
    for row in event_rows {
        let (id, title, location, update_time, content_time, content, calendar_title) = row
            .map_err(|e| format!("DB_OPEN_FAILED: Failed to read calendar event index row: {e}"))?;
        let extra = [
            location.unwrap_or_default(),
            calendar_title.unwrap_or_default(),
        ]
        .into_iter()
        .filter(|part| !part.trim().is_empty())
        .collect::<Vec<_>>()
        .join(" ");
        rows.push(make_indexable_row(
            format!("calendar-event:{id}"),
            max_update_time(update_time, content_time),
            "calendar-event",
            title,
            content,
            extra,
        ));
    }

    Ok(rows)
}

fn apply_indexable_rows(
    scope: &IndexScope,
    indexable_rows: Vec<IndexableRow>,
    index_conn: &Connection,
) -> Result<ReconcileStats, String> {
    let mut stats = ReconcileStats {
        scanned: 0,
        reused: 0,
        indexed: 0,
        removed_empty: 0,
        removed_stale: 0,
        skipped_up_to_date: 0,
    };

    // FTS 的业务键不是普通索引，逐条按键查找会把一次全库对账放大为平方级扫描。
    let persist = scope.full
        && indexable_rows.len() <= MAX_PROOFS
        && index_conn
            .table_exists(None, "index_meta")
            .map_err(|e| e.to_string())?;
    let saved = if persist {
        index_db::get_meta(index_conn, SEARCH_PROOFS)?
    } else {
        None
    };
    let previous: HashSet<&str> = saved
        .as_deref()
        .unwrap_or_default()
        .split_whitespace()
        .take(MAX_PROOFS)
        .collect();
    let mut next = Vec::new();
    let mut indexed = HashMap::new();
    let mut lookup = index_conn
        .prepare(if scope.full {
            "SELECT prefixed_id,update_time,rowid,type,title,content FROM content_fts"
        } else {
            "SELECT prefixed_id,update_time,rowid,type,title,content FROM content_fts WHERE content_fts MATCH ?1"
        })
        .map_err(|e| e.to_string())?;
    let read = |row: &rusqlite::Row<'_>| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, f64>(1)? as i64,
            row.get::<_, i64>(2)?,
            match (
                row.get_ref(3)?.as_str(),
                row.get_ref(4)?.as_str(),
                row.get_ref(5)?.as_str(),
            ) {
                (Ok(kind), Ok(title), Ok(content)) => Some(output_digest(kind, title, content)),
                _ => None,
            },
        ))
    };
    let mut collect = |args: &[&dyn rusqlite::ToSql]| -> Result<(), String> {
        for row in lookup.query_map(args, read).map_err(|e| e.to_string())? {
            let (key, time, rowid, digest) = row.map_err(|e| e.to_string())?;
            if scope.includes(&key) {
                indexed.insert(key, (time, rowid, digest));
            }
        }
        Ok(())
    };
    if scope.full {
        collect(&[])?;
    } else {
        let mut terms = Vec::new();
        for kind in &scope.kinds {
            terms.push(format!("prefixed_id:\"{kind}\""));
        }
        for (kind, ids) in &scope.ids {
            if !scope.kinds.contains(kind) {
                terms.extend(ids.iter().map(|id| format!("prefixed_id:\"{kind}:{id}\"")));
            }
        }
        for chunk in terms.chunks(64) {
            collect(&[&chunk.join(" OR ")])?;
        }
    }
    let mut delete_stmt = index_conn
        .prepare("DELETE FROM content_fts WHERE rowid = ?1")
        .map_err(|e| format!("DB_OPEN_FAILED: Failed to prepare index delete: {e}"))?;
    let mut insert_stmt = index_conn
        .prepare(
            "
            INSERT INTO content_fts (prefixed_id, update_time, content, type, title, chunk_index)
            VALUES (?1, ?2, ?3, ?4, ?5, 0)
            ",
        )
        .map_err(|e| format!("DB_OPEN_FAILED: Failed to prepare index insert: {e}"))?;

    for indexable in indexable_rows {
        stats.scanned += 1;
        let indexed_row = indexed.remove(&indexable.prefixed_id);
        let input = persist.then(|| indexable.input_digest());
        if let Some(input) = &input {
            let old = match indexed_row {
                Some((time, _, Some(digest))) if time >= indexable.update_time => {
                    Some(proof(input, Some(&digest)))
                }
                None => Some(proof(input, None)),
                _ => None,
            };
            if let Some(stamp) = old.filter(|stamp| previous.contains(stamp.as_str())) {
                next.push(stamp);
                stats.reused += 1;
                stats.skipped_up_to_date += 1;
                continue;
            }
        }
        let prefixed_id = indexable.prefixed_id.clone();
        let update_time = indexable.update_time;
        let type_name = indexable.type_name;
        let (title, content) = indexable.tokenize();
        if content.trim().is_empty() && title.trim().is_empty() {
            if let Some((_, rowid, _)) = indexed_row {
                stats.removed_empty += delete_stmt.execute([rowid]).map_err(|e| e.to_string())?;
            }
            if let Some(input) = input {
                next.push(proof(&input, None));
            }
            continue;
        }
        let digest = output_digest(type_name, &title, &content);
        if let Some(input) = input {
            next.push(proof(&input, Some(&digest)));
        }
        if let Some((time, rowid, old)) = indexed_row {
            if time >= update_time && old == Some(digest) {
                stats.skipped_up_to_date += 1;
                continue;
            }
            delete_stmt.execute([rowid]).map_err(|e| e.to_string())?;
        }
        insert_stmt
            .execute(params![
                prefixed_id,
                update_time as f64,
                content,
                type_name,
                title
            ])
            .map_err(|e| format!("DB_OPEN_FAILED: Failed to insert content index: {e}"))?;
        stats.indexed += 1;
    }

    for (_, rowid, _) in indexed.values() {
        stats.removed_stale += delete_stmt.execute([rowid]).map_err(|e| e.to_string())?;
    }
    if persist {
        next.sort_unstable();
        let stamps = next.join(" ");
        if saved.as_deref() != Some(stamps.as_str()) {
            index_db::set_meta(index_conn, SEARCH_PROOFS, &stamps)?;
        }
    }
    Ok(stats)
}

fn run_reconcile(app: &AppHandle, db_name: &str, mut scope: IndexScope) -> Result<(), String> {
    let started_at = Instant::now();
    crate::logger::info(format!(
        "[mobile-reconcile] run start: db={}, stage=open-main",
        db_name
    ));
    let read_main = || {
        Connection::open_with_flags(
            crate::setting::resolve_database_path(app, db_name)?,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )
        .map_err(|e| e.to_string())
    };
    // 变动来自已提交的主库。索引任务不能在切库后重建旧文件或启动写入维护。
    let main_conn = read_main()?;
    crate::logger::info(format!(
        "[mobile-reconcile] run progress: db={}, stage=ensure-index",
        db_name
    ));
    let mut index_conn = index_db::open_index_database(app, db_name)?;
    if index_db::get_meta(&index_conn, index_db::REBUILD_STATE_KEY)?.as_deref() != Some("ready") {
        scope = IndexScope::all();
    }
    // 尚未开始同步的本地新库可能还没有代次，读取索引时不补写主库。
    let generation = |conn: &Connection| {
        conn.query_row(
            "SELECT (SELECT value FROM schema_meta WHERE key='local_generation'),(SELECT source_id FROM library_identity WHERE id=1)",
            [],
            |row| Ok((row.get::<_,Option<String>>(0)?,row.get::<_,Option<String>>(1)?)),
        )
        .map_err(|e| e.to_string())
    };
    let expected = generation(&main_conn)?;
    let snapshot = main_conn
        .unchecked_transaction()
        .map_err(|e| e.to_string())?;
    scope.resolve(&snapshot)?;
    if scope.full {
        index_db::set_rebuild_state(&index_conn, "building")?;
    }
    let reconcile_result = (|| {
        let rows = load_indexable_rows(&snapshot, &scope)?;
        drop(snapshot);
        // 读完主库后再锁定索引库，对同一份索引内容核验摘要并提交更新。
        let tx = index_conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|e| e.to_string())?;
        let stats = apply_indexable_rows(&scope, rows, &tx)?;
        let current = read_main()?;
        if generation(&current)? != expected {
            return Err("DATABASE_REPLACED".to_string());
        }
        index_db::set_rebuild_state(&tx, "ready")?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(stats)
    })();
    match reconcile_result {
        Ok(stats) => {
            crate::logger::info(format!(
                "[mobile-reconcile] run done: db={}, rebuild_state=ready, scanned={}, reused={}, indexed={}, removed={}, removed_empty={}, removed_stale={}, skipped_up_to_date={}, elapsed_ms={}",
                db_name,
                stats.scanned,
                stats.reused,
                stats.indexed,
                stats.removed_total(),
                stats.removed_empty,
                stats.removed_stale,
                stats.skipped_up_to_date,
                started_at.elapsed().as_millis()
            ));
            // FTS 就绪后通知前端对账 entity_refs（解析器在 JS 侧，与桌面同一份代码）
            use tauri::Emitter;
            if scope.full || !scope.contents.is_empty() {
                let _ = app.emit("entity-refs:rebuild", ());
            }
            Ok(())
        }
        Err(err) => {
            let _ = index_db::set_rebuild_state(&index_conn, "failed");
            crate::logger::error(format!(
                "[mobile-reconcile] run failed: db={}, rebuild_state=failed, error={}, elapsed_ms={}",
                db_name,
                err,
                started_at.elapsed().as_millis()
            ));
            Err(err)
        }
    }
}

pub fn trigger_reconcile(app: &AppHandle, db_name: &str) {
    enqueue(app, db_name, IndexScope::all());
}

pub(super) fn enqueue(app: &AppHandle, db_name: &str, changes: IndexScope) {
    if changes.empty() {
        return;
    }
    let name = db_name.to_owned();
    {
        let mut state = reconcile_state().lock().unwrap();
        state
            .pending
            .entry(name.clone())
            .or_default()
            .merge(changes);
        if !state.running.insert(name.clone()) {
            return;
        }
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut retried = false;
        loop {
            tokio::time::sleep(std::time::Duration::from_millis(if retried {
                1000
            } else {
                180
            }))
            .await;
            let scope = {
                let mut state = reconcile_state().lock().unwrap();
                let Some(scope) = state.pending.remove(&name) else {
                    state.running.remove(&name);
                    return;
                };
                scope
            };
            let handle = app.clone();
            let database = name.clone();
            let result = tauri::async_runtime::spawn_blocking(move || {
                run_reconcile(&handle, &database, scope)
            })
            .await;
            if matches!(result, Ok(Ok(()))) {
                retried = false;
            } else if !retried {
                retried = true;
                reconcile_state()
                    .lock()
                    .unwrap()
                    .pending
                    .insert(name.clone(), IndexScope::all());
                crate::logger::warn("[mobile-reconcile] 索引更新中断，稍后重新核对");
            } else {
                crate::logger::warn("[mobile-reconcile] 索引重试失败，保留开库对账");
            }
        }
    });
}

#[cfg(test)]
fn reconcile_content_indexes(
    scope: &IndexScope,
    main_conn: &Connection,
    index_conn: &Connection,
) -> Result<ReconcileStats, String> {
    apply_indexable_rows(scope, load_indexable_rows(main_conn, scope)?, index_conn)
}

#[cfg(test)]
mod plugin_entity_tests {
    use super::*;
    #[test]
    fn unchanged_rows_reuse_tokens_but_equal_timestamp_edits_and_damaged_index_are_repaired() {
        let main = Connection::open_in_memory().unwrap();
        super::super::migrator::ensure_main_schema(&main).unwrap();
        main.execute_batch("INSERT INTO todo_group(id,title,create_time,update_time) VALUES(1,'group',1,1);
            INSERT INTO todo_item(id,group_id,title,create_time,update_time) VALUES(1,1,'first',1,1),(2,1,'second',1,1),(3,1,'stable',1,1);").unwrap();
        let index = Connection::open_in_memory().unwrap();
        index.execute_batch("CREATE VIRTUAL TABLE content_fts USING fts5(prefixed_id,update_time,content,type,title,chunk_index);
            CREATE TABLE index_meta(key TEXT PRIMARY KEY,value TEXT,updated_at INTEGER);").unwrap();
        let reconcile = || reconcile_content_indexes(&IndexScope::all(), &main, &index).unwrap();
        reconcile();
        assert_eq!(reconcile().reused, 3);
        main.execute("UPDATE todo_item SET title='updated' WHERE id=1", [])
            .unwrap();
        index
            .execute(
                "UPDATE content_fts SET title='damaged' WHERE prefixed_id='todo:2'",
                [],
            )
            .unwrap();
        let result = reconcile();
        assert_eq!((result.indexed, result.reused), (2, 1));
        for term in ["updated", "second", "stable"] {
            assert_eq!(
                index
                    .query_row(
                        "SELECT count(*) FROM content_fts WHERE content_fts MATCH ?1",
                        [term],
                        |row| row.get::<_, i64>(0)
                    )
                    .unwrap(),
                1
            );
        }
    }

    #[test]
    fn plugin_index_tracks_title_body_and_delete_without_hiding_orphans() {
        let conn = Connection::open_in_memory().unwrap();
        super::super::migrator::ensure_main_schema(&conn).unwrap();
        conn.execute("INSERT INTO contents(id,create_time,update_time,content,count,ref_count) VALUES(1,1,1,'[{\"text\":\"原正文\"}]',3,1)",[]).unwrap();
        conn.execute("INSERT INTO plugin_entities(id,plugin_id,kind,key,title,content_id,create_time,update_time,orphaned_time) VALUES(1,'owner','note','one','初始标题',1,1,1,1)",[]).unwrap();
        let index = Connection::open_in_memory().unwrap();
        index.execute_batch("CREATE VIRTUAL TABLE content_fts USING fts5(prefixed_id,update_time,content,type,title,chunk_index,tokenize='porter unicode61');").unwrap();
        let first = reconcile_content_indexes(&IndexScope::all(), &conn, &index).unwrap();
        assert_eq!(first.indexed, 1);
        let original = index
            .query_row(
                "SELECT content FROM content_fts WHERE prefixed_id='plugin-entity:1'",
                [],
                |row| row.get::<_, String>(0),
            )
            .unwrap();
        assert!(original.contains("正文"));
        conn.execute(
            "UPDATE plugin_entities SET title='修改标题',update_time=2 WHERE id=1",
            [],
        )
        .unwrap();
        assert_eq!(
            reconcile_content_indexes(&IndexScope::all(), &conn, &index)
                .unwrap()
                .indexed,
            1
        );
        assert!(index
            .query_row(
                "SELECT title FROM content_fts WHERE prefixed_id='plugin-entity:1'",
                [],
                |row| row.get::<_, String>(0)
            )
            .unwrap()
            .contains("修改"));
        conn.execute(
            "UPDATE contents SET content='[{\"text\":\"更新正文\"}]',update_time=3 WHERE id=1",
            [],
        )
        .unwrap();
        let mut scope = IndexScope::default();
        scope.observe("contents", Some(1));
        scope.resolve(&conn).unwrap();
        assert_eq!(
            reconcile_content_indexes(&scope, &conn, &index)
                .unwrap()
                .indexed,
            1
        );
        assert!(index
            .query_row(
                "SELECT content FROM content_fts WHERE prefixed_id='plugin-entity:1'",
                [],
                |row| row.get::<_, String>(0)
            )
            .unwrap()
            .contains("更新"));
        conn.execute("DELETE FROM plugin_entities WHERE id=1", [])
            .unwrap();
        assert_eq!(
            reconcile_content_indexes(&IndexScope::all(), &conn, &index)
                .unwrap()
                .removed_stale,
            1
        );
        assert_eq!(
            index
                .query_row("SELECT COUNT(*) FROM content_fts", [], |row| row
                    .get::<_, i64>(0))
                .unwrap(),
            0
        );
    }
}

#[cfg(test)]
mod task_index_tests {
    use super::*;

    #[test]
    fn incremental_update_does_not_scan_or_remove_unrelated_tasks() {
        let main = Connection::open_in_memory().unwrap();
        super::super::migrator::ensure_main_schema(&main).unwrap();
        main.execute_batch("INSERT INTO todo_group(id,title,create_time,update_time) VALUES(1,'group',1,1);
            INSERT INTO todo_item(id,group_id,title,create_time,update_time) VALUES(1,1,'old',1,1),(2,1,'other',1,1);").unwrap();
        let index = Connection::open_in_memory().unwrap();
        index.execute_batch("CREATE VIRTUAL TABLE content_fts USING fts5(prefixed_id,update_time,content,type,title,chunk_index);").unwrap();
        reconcile_content_indexes(&IndexScope::all(), &main, &index).unwrap();
        let mut scope = IndexScope::default();
        scope.observe("content_document_history_receipts", Some(1));
        assert!(scope.empty());
        scope.observe("todo_item", Some(1));
        main.execute("UPDATE todo_item SET title='newtitle' WHERE id=1", [])
            .unwrap();
        let stats = reconcile_content_indexes(&scope, &main, &index).unwrap();
        assert_eq!(stats.scanned, 1);
        assert_eq!(
            index
                .query_row(
                    "SELECT prefixed_id FROM content_fts WHERE content_fts MATCH 'newtitle'",
                    [],
                    |row| row.get::<_, String>(0)
                )
                .unwrap(),
            "todo:1"
        );
        main.execute("DELETE FROM todo_item WHERE id=1", [])
            .unwrap();
        reconcile_content_indexes(&scope, &main, &index).unwrap();
        assert_eq!(
            index
                .query_row(
                    "SELECT group_concat(prefixed_id) FROM content_fts",
                    [],
                    |row| row.get::<_, String>(0)
                )
                .unwrap(),
            "todo:2"
        );
    }

    #[test]
    #[ignore = "run with TAU_MOBILE_INDEX_ROWS to compare full and incremental work"]
    fn benchmark_single_task_change() {
        let rows: i64 = std::env::var("TAU_MOBILE_INDEX_ROWS")
            .unwrap()
            .parse()
            .unwrap();
        assert!(rows > 1);
        let main = Connection::open_in_memory().unwrap();
        super::super::migrator::ensure_main_schema(&main).unwrap();
        main.execute(
            "INSERT INTO todo_group(id,title,create_time,update_time) VALUES(1,'任务清单',1,1)",
            [],
        )
        .unwrap();
        main.execute("WITH RECURSIVE seed(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seed WHERE i<?1)
            INSERT INTO todo_item(id,group_id,title,create_time,update_time) SELECT i,1,'待办事项 '||i,1,1 FROM seed",[rows]).unwrap();
        let index = Connection::open_in_memory().unwrap();
        index.execute_batch("CREATE VIRTUAL TABLE content_fts USING fts5(prefixed_id,update_time,content,type,title,chunk_index,tokenize='porter unicode61');").unwrap();
        reconcile_content_indexes(&IndexScope::all(), &main, &index).unwrap();
        let mut scope = IndexScope::default();
        scope.observe("todo_item", Some(rows));
        for (label, changes) in [("full", IndexScope::all()), ("delta", scope)] {
            main.execute(
                "UPDATE todo_item SET title=?1, update_time=update_time+1 WHERE id=?2",
                params![label, rows],
            )
            .unwrap();
            let started = Instant::now();
            let stats = reconcile_content_indexes(&changes, &main, &index).unwrap();
            println!(
                "{label}: scanned={} reused={} indexed={} elapsed={:?}",
                stats.scanned,
                stats.reused,
                stats.indexed,
                started.elapsed()
            );
            assert_eq!(stats.indexed, 1);
        }
    }

    #[test]
    fn container_renames_reindex_even_when_entity_timestamps_are_newer() {
        let main = Connection::open_in_memory().unwrap();
        super::super::migrator::ensure_main_schema(&main).unwrap();
        main.execute_batch("INSERT INTO todo_group(id,title,create_time,update_time) VALUES(1,'oldgroup',1,1);
            INSERT INTO todo_item(id,group_id,title,create_time,update_time) VALUES(1,1,'task',1,1000);
            INSERT INTO calendar(id,title,color,create_time,update_time) VALUES(1,'oldcalendar','blue',1,1);
            INSERT INTO calendar_event(id,calendar_id,title,start_date,create_time,update_time) VALUES(1,1,'event',0,1,1000);").unwrap();
        let index = Connection::open_in_memory().unwrap();
        index.execute_batch("CREATE VIRTUAL TABLE content_fts USING fts5(prefixed_id,update_time,content,type,title,chunk_index,tokenize='porter unicode61');").unwrap();
        reconcile_content_indexes(&IndexScope::all(), &main, &index).unwrap();
        main.execute_batch("UPDATE todo_group SET title='newgroup',update_time=2 WHERE id=1; UPDATE calendar SET title='newcalendar',update_time=2 WHERE id=1;").unwrap();
        reconcile_content_indexes(&IndexScope::all(), &main, &index).unwrap();
        for (word, expected_id) in [("newgroup", "todo:1"), ("newcalendar", "calendar-event:1")] {
            let found: String = index
                .query_row(
                    "SELECT prefixed_id FROM content_fts WHERE content_fts MATCH ?1",
                    [word],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(found, expected_id);
        }
        let stale: i64 = index.query_row("SELECT COUNT(*) FROM content_fts WHERE content_fts MATCH 'oldgroup OR oldcalendar'", [], |row| row.get(0)).unwrap();
        assert_eq!(stale, 0);
        main.execute_batch("UPDATE todo_item SET is_archived=1 WHERE id=1; UPDATE calendar SET archived=1 WHERE id=1;").unwrap();
        reconcile_content_indexes(&IndexScope::all(), &main, &index).unwrap();
        let remaining: i64 = index
            .query_row(
                "SELECT COUNT(*) FROM content_fts WHERE type IN ('todo','calendar-event')",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(remaining, 0);
    }
}
