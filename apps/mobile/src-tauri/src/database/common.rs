use rusqlite::{params, Connection};
use serde::{Deserialize, Deserializer};
use serde_json::{Number, Value};
use tauri::AppHandle;

fn numbers_equal(left: &Number, right: &Number) -> bool {
    if left == right {
        return true;
    }
    if left.is_f64() && right.is_f64() {
        return left.as_f64() == right.as_f64();
    }
    let (float, integer) = if left.is_f64() {
        (left, right)
    } else if right.is_f64() {
        (right, left)
    } else {
        return false;
    };
    let Some(float) = float.as_f64() else {
        return false;
    };
    let integer = integer
        .as_i64()
        .map(i128::from)
        .or_else(|| integer.as_u64().map(i128::from));
    float.fract() == 0.0 && integer.is_some_and(|integer| float as i128 == integer)
}

pub(super) fn json_equal(left: &Value, right: &Value) -> bool {
    if left == right {
        return true;
    }
    match (left, right) {
        (Value::Number(left), Value::Number(right)) => numbers_equal(left, right),
        (Value::Array(left), Value::Array(right)) => {
            left.len() == right.len()
                && left
                    .iter()
                    .zip(right)
                    .all(|(left, right)| json_equal(left, right))
        }
        (Value::Object(left), Value::Object(right)) => {
            left.len() == right.len()
                && left.iter().all(|(key, value)| {
                    right.get(key).is_some_and(|right| json_equal(value, right))
                })
        }
        _ => false,
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseCommandContext {
    pub database: String,
    pub generation: String,
}

pub(crate) fn open_scoped_database(
    app: &AppHandle,
    context: Option<&DatabaseCommandContext>,
) -> Result<super::schema::ActiveConnection, String> {
    let conn = super::schema::open_active_database(app)?;
    if let Some(context) = context {
        validate_database_context(&conn, conn.database_name(), context)?;
    }
    Ok(conn)
}

fn validate_database_context(
    conn: &Connection,
    database: &str,
    context: &DatabaseCommandContext,
) -> Result<(), String> {
    if context.database != database
        || context.generation != super::schema::database_generation(conn)?
    {
        return Err("DATABASE_REPLACED: 笔记操作所属资料库已变化".into());
    }
    Ok(())
}

#[cfg(test)]
mod context_tests {
    use super::*;

    #[test]
    fn rejects_other_database_and_replaced_generation() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE schema_meta(key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER);
             INSERT INTO schema_meta VALUES('local_generation','first',1);",
        )
        .unwrap();
        let context = DatabaseCommandContext {
            database: "first.db".into(),
            generation: "first".into(),
        };
        validate_database_context(&conn, "first.db", &context).unwrap();
        assert!(validate_database_context(&conn, "other.db", &context).is_err());
        conn.execute("UPDATE schema_meta SET value='replaced'", [])
            .unwrap();
        assert!(validate_database_context(&conn, "first.db", &context).is_err());
    }
}

/// 让 JSON 中的「字段存在且为 null」与「字段缺省」可区分（`None` = 不改，`Some(None)` = 清空）
pub(crate) fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    d: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

/// 触发当前激活库的索引重建（异步，不阻塞命令返回）
pub(crate) fn trigger_reconcile(app: &AppHandle) {
    if let Ok(setting) = crate::setting::load_or_init_setting(app) {
        let db_name = crate::setting::get_active_database_name(&setting);
        super::reconcile::trigger_reconcile(app, &db_name);
    }
}

pub(crate) fn now_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub(crate) fn db_err(code: &str, context: &str, error: impl std::fmt::Display) -> String {
    format!("{code}: {context}: {error}")
}

/// 解析 JSON 数组列（children / parents / projects / tags 等），坏数据回退空数组
pub(crate) fn parse_id_array(raw: Option<String>) -> Vec<i64> {
    let Some(text) = raw else {
        return Vec::new();
    };
    let Ok(value) = serde_json::from_str::<Value>(&text) else {
        return Vec::new();
    };
    let Some(items) = value.as_array() else {
        return Vec::new();
    };
    items.iter().filter_map(|v| v.as_i64()).collect()
}

pub(crate) fn serialize_id_array(ids: &[i64]) -> String {
    serde_json::to_string(ids).unwrap_or_else(|_| "[]".to_string())
}

/// 解析字符串数组列（tags / links）
pub(crate) fn parse_string_array(raw: Option<String>) -> Vec<String> {
    let Some(text) = raw else {
        return Vec::new();
    };
    let Ok(value) = serde_json::from_str::<Value>(&text) else {
        return Vec::new();
    };
    let Some(items) = value.as_array() else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|v| v.as_str().map(|s| s.to_string()))
        .collect()
}

pub(crate) fn parse_json_content(raw: Option<String>) -> Option<Value> {
    raw.and_then(|text| serde_json::from_str::<Value>(&text).ok())
}

/// 把富文本 JSON（或纯文本）压成一段纯文本，用于列表摘要
pub(crate) fn json_content_plain_text(raw: Option<String>) -> String {
    let Some(text) = raw else {
        return String::new();
    };
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let Ok(value) = serde_json::from_str::<Value>(trimmed) else {
        return trimmed.to_string();
    };
    let mut out = String::new();
    collect_plain_text(&value, &mut out);
    out.trim().to_string()
}

fn collect_plain_text(value: &Value, out: &mut String) {
    match value {
        Value::Array(items) => {
            for item in items {
                collect_plain_text(item, out);
            }
        }
        Value::Object(map) => {
            if let Some(text) = map.get("text").and_then(|v| v.as_str()) {
                if !text.is_empty() {
                    if !out.is_empty() {
                        out.push(' ');
                    }
                    out.push_str(text);
                }
            }
            if let Some(children) = map.get("children") {
                collect_plain_text(children, out);
            }
        }
        _ => {}
    }
}

/// 写一条 operation 记录（与 cards/todo 的写法保持一致，供索引 reconcile 消费）
pub(crate) fn write_operation(
    tx: &Connection,
    content_type: &str,
    action: &str,
    row_id: i64,
    now: i64,
) -> Result<(), String> {
    tx.execute(
        "
        INSERT INTO operation (operation_time, operation_id, operation_content_type, operation_action)
        VALUES (?1, ?2, ?3, ?4)
        ",
        params![now, row_id, content_type, action],
    )
    .map_err(|e| db_err("OPERATION_WRITE_FAILED", "insert operation", e))?;
    Ok(())
}

/// 新建一条富文本内容（ref_count = 1），返回 content_id
pub(crate) fn insert_content_record(
    tx: &rusqlite::Transaction<'_>,
    content: &Value,
    contracts: Option<&Value>,
    count: i64,
    now: i64,
) -> Result<i64, String> {
    let (mut content, contracts) = super::content_contracts::prepare_new(content, contracts)?;
    super::document_task_header::prepare_bindings(tx, &mut content, &contracts)?;
    let serialized = serde_json::to_string(&content)
        .map_err(|e| db_err("CONTENT_INVALID", "serialize content", e))?;
    tx.execute(
        "
        INSERT INTO contents (id, create_time, update_time, content, count, ref_count)
        VALUES (?4, ?1, ?1, ?2, ?3, 1)
        ",
        params![
            now,
            serialized,
            count.max(0),
            super::assistant_tasks::next_id(tx, "contents")?
        ],
    )
    .map_err(|e| db_err("CONTENT_CREATE_FAILED", "insert content", e))?;
    let content_id = tx.last_insert_rowid();
    super::content_contracts::write(
        tx,
        content_id,
        &content,
        Some(&contracts),
        None,
        None,
        None,
        now,
        None,
    )?;
    write_operation(tx, "content", "insert", content_id, now)?;
    Ok(content_id)
}

/// 引用归零只登记待释放，保留正文与契约。
pub(crate) fn release_content_reference(tx: &Connection, content_id: i64) -> Result<(), String> {
    use rusqlite::OptionalExtension;
    if content_id <= 0 {
        return Ok(());
    }
    let before: Option<i64> = tx
        .query_row(
            "SELECT ref_count FROM content_snapshots WHERE id=?1",
            [content_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| db_err("CONTENT_RELEASE_FAILED", "read reference count", e))?;
    let Some(before) = before else {
        return Ok(());
    };
    if before <= 0 {
        return Err("CONTENT_RELEASE_FAILED: 正文引用计数已归零".into());
    }
    let now = now_millis();
    tx.execute(
        "UPDATE contents SET ref_count=ref_count-1,update_time=?2 WHERE id=?1",
        params![content_id, now],
    )
    .map_err(|e| db_err("CONTENT_RELEASE_FAILED", "decrease reference count", e))?;
    if before == 1 {
        super::collaboration::assert_content_local(tx, content_id)?;
        super::assistant_tasks::reconcile_document_links(tx, content_id, None)?;
        tx.execute("INSERT INTO content_pending_releases(content_id,released_at) VALUES (?1,?2) ON CONFLICT(content_id) DO UPDATE SET released_at=excluded.released_at", params![content_id,now]).map_err(|e| db_err("CONTENT_RELEASE_FAILED", "queue delayed release", e))?;
    }
    write_operation(tx, "content", "update", content_id, now)?;
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum TagFilter {
    All,
    Untagged,
    Tag(String),
}

const TAG_WHITESPACE: &str = "\u{9}\u{a}\u{b}\u{c}\u{d} \u{85}\u{a0}\u{1680}\u{2000}\u{2001}\u{2002}\u{2003}\u{2004}\u{2005}\u{2006}\u{2007}\u{2008}\u{2009}\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}";

fn trim_tag(tag: &str) -> &str {
    tag.trim_matches(|ch| TAG_WHITESPACE.contains(ch))
}

impl TagFilter {
    pub(crate) fn from_options(tag: Option<&str>, untagged: Option<bool>) -> Self {
        if untagged == Some(true) {
            return Self::Untagged;
        }
        let normalized = trim_tag(tag.unwrap_or_default());
        if normalized.is_empty() {
            Self::All
        } else {
            Self::Tag(normalized.to_string())
        }
    }

    pub(crate) fn sql_clause(&self, column: &str, param_idx: usize) -> String {
        let valid_json = format!(
            "CASE WHEN json_valid({column}) AND json_type({column}) = 'array' THEN {column} ELSE '[]' END"
        );
        let tag_value = format!("TRIM(jt.value, '{TAG_WHITESPACE}')");
        match self {
            Self::All => "1=1".to_string(),
            Self::Untagged => format!(
                "NOT EXISTS (SELECT 1 FROM json_each({valid_json}) jt WHERE jt.type = 'text' AND {tag_value} <> '')"
            ),
            Self::Tag(_) => format!(
                "EXISTS (SELECT 1 FROM json_each({valid_json}) jt WHERE jt.type = 'text' AND ({tag_value} = ?{param_idx} OR SUBSTR({tag_value}, 1, LENGTH(?{param_idx}) + 1) = (?{param_idx} || '/')))"
            ),
        }
    }

    pub(crate) fn tag_param(&self) -> Option<&str> {
        match self {
            Self::Tag(tag) => Some(tag.as_str()),
            _ => None,
        }
    }
}

/// 汇总层级标签计数与无标签数；单条记录在所有祖先路径上最多计一次，与 TagFilter 前缀语义严格对账。
pub(crate) fn collect_tag_counts<I>(rows: I) -> crate::models::TagListResponse
where
    I: IntoIterator<Item = Option<String>>,
{
    use std::collections::{HashMap, HashSet};
    let mut counts: HashMap<String, u64> = HashMap::new();
    let mut untagged_count: u64 = 0;

    for raw in rows {
        let tags = parse_string_array(raw);
        let mut seen_for_row: HashSet<String> = HashSet::new();
        for tag in tags {
            let trimmed = trim_tag(&tag);
            if trimmed.is_empty() {
                continue;
            }
            for (idx, _) in trimmed.match_indices('/') {
                let prefix = &trimmed[..idx];
                if !prefix.is_empty() {
                    seen_for_row.insert(prefix.to_string());
                }
            }
            seen_for_row.insert(trimmed.to_string());
        }
        if seen_for_row.is_empty() {
            untagged_count += 1;
        } else {
            for tag in seen_for_row {
                *counts.entry(tag).or_insert(0) += 1;
            }
        }
    }

    let mut items: Vec<crate::models::TagCountItem> = counts
        .into_iter()
        .map(|(tag, count)| crate::models::TagCountItem { tag, count })
        .collect();
    items.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.tag.cmp(&b.tag)));
    crate::models::TagListResponse {
        items,
        untagged_count,
    }
}

pub(super) fn digest_hex(value: ring::digest::Digest) -> String {
    use std::fmt::Write;
    let mut result = String::with_capacity(64);
    for byte in value.as_ref() {
        write!(result, "{byte:02x}").unwrap();
    }
    result
}
