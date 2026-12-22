use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::models::{
    CardDetailResponse, CardListItem, CardsOverviewResponse, ContentCardMeta,
    ContentDetailResponse, TagListResponse,
};

use super::common::{collect_tag_counts, TagFilter};
use super::search;

#[derive(Debug, Clone)]
pub struct RawCardRow {
    pub id: i64,
    pub content_id: i64,
    pub create_time: i64,
    pub update_time: i64,
    pub is_top: bool,
    pub count: i64,
    pub link_count: i64,
    pub tags_raw: Option<String>,
    pub content_raw: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CardSortOrder {
    Created,
    Updated,
    Words,
    Links,
}

impl CardSortOrder {
    pub fn parse(raw: Option<&str>) -> Self {
        match raw.map(str::trim) {
            Some("updated") => Self::Updated,
            Some("words") => Self::Words,
            Some("links") => Self::Links,
            _ => Self::Created,
        }
    }

    pub fn order_by_sql(self) -> &'static str {
        match self {
            Self::Created => "c.is_top DESC, c.create_time DESC, c.id DESC",
            Self::Updated => "c.is_top DESC, c.update_time DESC, c.id DESC",
            Self::Words => {
                "c.is_top DESC, COALESCE(ct.count, 0) DESC, c.create_time DESC, c.id DESC"
            }
            Self::Links => "c.is_top DESC, link_count DESC, c.create_time DESC, c.id DESC",
        }
    }
}

pub(super) const CARD_LINK_COUNT_EXPR: &str = "(SELECT COUNT(DISTINCT CASE WHEN cl.content_id = c.content_id THEN cl.target_content_id ELSE cl.content_id END) FROM content_links cl WHERE cl.content_id = c.content_id OR cl.target_content_id = c.content_id)";

pub(super) fn read_raw_card_row(
    row: &rusqlite::Row<'_>,
    err_prefix: &str,
) -> Result<RawCardRow, String> {
    Ok(RawCardRow {
        id: row
            .get(0)
            .map_err(|e| format!("{err_prefix}: row id parse failed: {e}"))?,
        content_id: row
            .get(1)
            .map_err(|e| format!("{err_prefix}: row content_id parse failed: {e}"))?,
        create_time: row.get::<_, Option<i64>>(2).unwrap_or(None).unwrap_or(0),
        update_time: row
            .get(3)
            .map_err(|e| format!("{err_prefix}: row update_time parse failed: {e}"))?,
        is_top: row.get::<_, Option<i64>>(4).unwrap_or(None).unwrap_or(0) != 0,
        count: row.get::<_, Option<i64>>(5).unwrap_or(None).unwrap_or(0),
        link_count: row.get::<_, Option<i64>>(6).unwrap_or(None).unwrap_or(0),
        tags_raw: row
            .get(7)
            .map_err(|e| format!("{err_prefix}: row tags parse failed: {e}"))?,
        content_raw: row
            .get(8)
            .map_err(|e| format!("{err_prefix}: row content parse failed: {e}"))?,
    })
}

fn parse_string_array(raw_json: Option<String>) -> Vec<String> {
    let Some(raw) = raw_json else {
        return vec![];
    };
    let parsed = serde_json::from_str::<Value>(&raw);
    let Ok(value) = parsed else {
        return vec![];
    };
    value
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|item| item.as_str().map(|v| v.to_string()))
                .collect::<Vec<String>>()
        })
        .unwrap_or_default()
}

fn parse_tags(raw_tags: Option<String>) -> Vec<String> {
    parse_string_array(raw_tags)
}

/// 与正文显式连接、且有卡片投影的对方正文（content_links 无向边、绑定正文），
/// 按连接建立时间排序。update_card_links 只对这些做差量：没有卡片投影的邻居
/// （文章 / 项目文档）移动端看不到，不能因整表保存被误删。
pub(super) fn card_backed_neighbor_contents(conn: &Connection, content_id: i64) -> Vec<i64> {
    let Ok(mut stmt) = conn.prepare(
        "
        SELECT c2.content_id
        FROM content_links cl
        JOIN cards c2 ON c2.content_id IN (cl.content_id, cl.target_content_id)
        WHERE (cl.content_id = ?1 OR cl.target_content_id = ?1)
          AND c2.content_id != ?1
        GROUP BY c2.content_id
        ORDER BY MIN(cl.create_time)
        ",
    ) else {
        return vec![];
    };
    stmt.query_map(params![content_id], |row| row.get::<_, i64>(0))
        .map(|rows| rows.filter_map(Result::ok).collect())
        .unwrap_or_default()
}

/// 正文显式连接落到卡片身份的邻居：每个对方正文取一张卡片作代表（多卡共用取最小 id），
/// 按连接建立时间排序。没有卡片投影的邻居在移动端不展示，桌面端脉络可见。
pub(super) fn linked_card_ids(conn: &Connection, content_id: i64) -> Vec<i64> {
    let Ok(mut stmt) = conn.prepare(
        "
        SELECT MIN(c2.id)
        FROM content_links cl
        JOIN cards c2 ON c2.content_id IN (cl.content_id, cl.target_content_id)
        WHERE (cl.content_id = ?1 OR cl.target_content_id = ?1)
          AND c2.content_id != ?1
        GROUP BY c2.content_id
        ORDER BY MIN(cl.create_time)
        ",
    ) else {
        return vec![];
    };
    stmt.query_map(params![content_id], |row| row.get::<_, i64>(0))
        .map(|rows| rows.filter_map(Result::ok).collect())
        .unwrap_or_default()
}

fn parse_content(raw_content: Option<String>) -> Value {
    let Some(raw) = raw_content else {
        return Value::Array(vec![]);
    };
    match serde_json::from_str::<Value>(&raw) {
        Ok(Value::Array(items)) => Value::Array(items),
        _ => Value::Array(vec![]),
    }
}

pub(super) fn find_first_text(value: &Value) -> Option<String> {
    match value {
        Value::Object(map) => {
            if let Some(text) = map.get("text").and_then(|v| v.as_str()) {
                let trimmed = text.trim();
                if !trimmed.is_empty() {
                    return Some(trimmed.to_string());
                }
            }
            for child in map.values() {
                if let Some(hit) = find_first_text(child) {
                    return Some(hit);
                }
            }
            None
        }
        Value::Array(array) => {
            for child in array {
                if let Some(hit) = find_first_text(child) {
                    return Some(hit);
                }
            }
            None
        }
        _ => None,
    }
}

fn extract_excerpt(content_json: Option<String>) -> String {
    let Some(raw) = content_json else {
        return String::new();
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
        return String::new();
    };
    let text = find_first_text(&parsed)
        .unwrap_or_default()
        .replace('\n', " ");
    let mut result = String::new();
    for (idx, ch) in text.chars().enumerate() {
        if idx >= 80 {
            result.push('…');
            break;
        }
        result.push(ch);
    }
    result
}

fn normalize_query(query: Option<&str>) -> String {
    query.unwrap_or_default().trim().to_string()
}

pub fn query_card_tags(conn: &Connection) -> Result<TagListResponse, String> {
    let mut stmt = conn
        .prepare("SELECT tags FROM cards")
        .map_err(|e| format!("DB_OPEN_FAILED: card tags prepare failed: {e}"))?;
    let rows = stmt
        .query_map([], |row| row.get::<_, Option<String>>(0))
        .map_err(|e| format!("DB_OPEN_FAILED: card tags query failed: {e}"))?;
    let mut raw_tags = Vec::new();
    for row in rows {
        raw_tags.push(row.map_err(|e| format!("DB_OPEN_FAILED: card tags row read failed: {e}"))?);
    }
    Ok(collect_tag_counts(raw_tags))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum BatchKind {
    Card,
    Article,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchItemsPayload {
    kind: BatchKind,
    tag: Option<String>,
    untagged: Option<bool>,
    sort: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchItem {
    id: i64,
    content_id: Option<i64>,
    tags: Vec<String>,
    is_top: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<String>,
}

// 全选按列表筛选与排序取一次轻量快照，不分页传输正文。
pub fn query_batch_items(
    conn: &Connection,
    payload: &BatchItemsPayload,
) -> Result<Vec<BatchItem>, String> {
    let filter = TagFilter::from_options(payload.tag.as_deref(), payload.untagged);
    let clause = filter.sql_clause("c.tags", 1);
    let sql = match payload.kind {
        BatchKind::Card => {
            let sort = CardSortOrder::parse(payload.sort.as_deref());
            let links = if sort == CardSortOrder::Links {
                CARD_LINK_COUNT_EXPR
            } else {
                "0"
            };
            let order = sort.order_by_sql();
            format!(
                "SELECT c.id, c.content_id, c.tags, COALESCE(c.is_top, 0), NULL, {links} AS link_count
                 FROM cards c LEFT JOIN contents ct ON c.content_id = ct.id
                 WHERE {clause} ORDER BY {order}"
            )
        }
        BatchKind::Article => format!(
            "SELECT c.id, c.content_id, c.tags, COALESCE(c.is_top, 0), c.title
             FROM articles c WHERE c.is_delete = 0 AND {clause}
             ORDER BY c.is_top DESC, c.create_time DESC, c.id DESC"
        ),
    };
    let mut statement = conn
        .prepare(&sql)
        .map_err(|e| format!("BATCH_LIST_FAILED: {e}"))?;
    let rows = statement
        .query_map(rusqlite::params_from_iter(filter.tag_param()), |row| {
            Ok(BatchItem {
                id: row.get(0)?,
                content_id: row.get(1)?,
                tags: parse_tags(row.get(2)?),
                is_top: row.get(3)?,
                title: row.get(4)?,
            })
        })
        .map_err(|e| format!("BATCH_LIST_FAILED: {e}"))?;
    rows.collect::<rusqlite::Result<_>>()
        .map_err(|e| format!("BATCH_LIST_FAILED: {e}"))
}

fn query_cards_plain(
    conn: &Connection,
    limit: i64,
    offset: i64,
    tag_filter: &TagFilter,
    sort: CardSortOrder,
) -> Result<(u64, Vec<RawCardRow>), String> {
    let count_clause = tag_filter.sql_clause("c.tags", 1);
    let count_sql = format!("SELECT COUNT(1) FROM cards c WHERE {count_clause}");
    let total: u64 = match tag_filter.tag_param() {
        Some(tag) => conn.query_row(&count_sql, params![tag], |row| row.get(0)),
        None => conn.query_row(&count_sql, [], |row| row.get(0)),
    }
    .map_err(|e| format!("DB_OPEN_FAILED: count query failed: {e}"))?;

    let list_clause = tag_filter.sql_clause("c.tags", 3);
    let order_by = sort.order_by_sql();
    let list_sql = format!(
        "
        SELECT
          c.id,
          c.content_id,
          c.create_time,
          c.update_time,
          COALESCE(c.is_top, 0),
          COALESCE(ct.count, 0),
          {CARD_LINK_COUNT_EXPR} AS link_count,
          c.tags,
          ct.content
        FROM cards c
        LEFT JOIN content_snapshots ct ON c.content_id = ct.id
        WHERE {list_clause}
        ORDER BY {order_by}
        LIMIT ?1 OFFSET ?2
        "
    );
    let mut stmt = conn
        .prepare(&list_sql)
        .map_err(|e| format!("DB_OPEN_FAILED: card query prepare failed: {e}"))?;

    let mut rows = match tag_filter.tag_param() {
        Some(tag) => stmt.query(params![limit, offset, tag]),
        None => stmt.query(params![limit, offset]),
    }
    .map_err(|e| format!("DB_OPEN_FAILED: card query failed: {e}"))?;
    let mut items = vec![];
    while let Some(row) = rows
        .next()
        .map_err(|e| format!("DB_OPEN_FAILED: row read failed: {e}"))?
    {
        items.push(read_raw_card_row(row, "DB_OPEN_FAILED")?);
    }

    Ok((total, items))
}

fn to_card_items(rows: Vec<RawCardRow>) -> Vec<CardListItem> {
    rows.into_iter()
        .map(|row| CardListItem {
            id: row.id,
            content_id: row.content_id,
            create_time: row.create_time,
            update_time: row.update_time,
            is_top: row.is_top,
            count: row.count,
            link_count: row.link_count,
            tags: parse_tags(row.tags_raw),
            excerpt: extract_excerpt(row.content_raw.clone()),
            content: parse_content(row.content_raw),
        })
        .collect()
}

/// 按卡片 id 集合取列表项（关联面板展示用），保持传入顺序无关、按更新时间倒序
pub fn query_cards_by_ids(conn: &Connection, ids: &[i64]) -> Result<Vec<CardListItem>, String> {
    if ids.is_empty() {
        return Ok(vec![]);
    }
    let placeholders = vec!["?"; ids.len()].join(", ");
    let sql = format!(
        "SELECT
          c.id,
          c.content_id,
          c.create_time,
          c.update_time,
          COALESCE(c.is_top, 0),
          COALESCE(ct.count, 0),
          {CARD_LINK_COUNT_EXPR} AS link_count,
          c.tags,
          ct.content
        FROM cards c
        LEFT JOIN content_snapshots ct ON c.content_id = ct.id
        WHERE c.id IN ({placeholders})
        ORDER BY c.update_time DESC"
    );
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|e| format!("DB_OPEN_FAILED: cards by ids prepare failed: {e}"))?;
    let params: Vec<&dyn rusqlite::ToSql> =
        ids.iter().map(|id| id as &dyn rusqlite::ToSql).collect();
    let mut rows = stmt
        .query(params.as_slice())
        .map_err(|e| format!("DB_OPEN_FAILED: cards by ids query failed: {e}"))?;
    let mut items = vec![];
    while let Some(row) = rows
        .next()
        .map_err(|e| format!("DB_OPEN_FAILED: cards by ids row read failed: {e}"))?
    {
        items.push(read_raw_card_row(row, "DB_OPEN_FAILED")?);
    }

    Ok(to_card_items(items))
}

pub fn query_card_detail(conn: &Connection, card_id: i64) -> Result<CardDetailResponse, String> {
    let mut stmt = conn
        .prepare(
            "
            SELECT
              c.id,
              c.content_id,
              c.create_time,
              c.update_time,
              COALESCE(c.is_top, 0),
              c.tags,
              ct.content,
              ct.count
            FROM cards c
            LEFT JOIN content_snapshots ct ON c.content_id = ct.id
            WHERE c.id = ?1
            LIMIT 1
            ",
        )
        .map_err(|e| format!("DB_OPEN_FAILED: card detail prepare failed: {e}"))?;

    let mut rows = stmt
        .query(params![card_id])
        .map_err(|e| format!("DB_OPEN_FAILED: card detail query failed: {e}"))?;

    let Some(row) = rows
        .next()
        .map_err(|e| format!("DB_OPEN_FAILED: card detail row read failed: {e}"))?
    else {
        return Err("CARD_NOT_FOUND: card does not exist".to_string());
    };

    let id: i64 = row
        .get(0)
        .map_err(|e| format!("DB_OPEN_FAILED: card detail id parse failed: {e}"))?;
    let content_id: i64 = row
        .get(1)
        .map_err(|e| format!("DB_OPEN_FAILED: card detail content_id parse failed: {e}"))?;
    let create_time: i64 = row
        .get(2)
        .map_err(|e| format!("DB_OPEN_FAILED: card detail create_time parse failed: {e}"))?;
    let update_time: i64 = row
        .get(3)
        .map_err(|e| format!("DB_OPEN_FAILED: card detail update_time parse failed: {e}"))?;
    let is_top: bool = row.get::<_, Option<i64>>(4).unwrap_or(None).unwrap_or(0) != 0;
    let tags_raw: Option<String> = row
        .get(5)
        .map_err(|e| format!("DB_OPEN_FAILED: card detail tags parse failed: {e}"))?;
    let content_raw: Option<String> = row
        .get(6)
        .map_err(|e| format!("DB_OPEN_FAILED: card detail content parse failed: {e}"))?;
    let count: i64 = row.get(7).unwrap_or(0);

    Ok(CardDetailResponse {
        id,
        content_id,
        create_time,
        update_time,
        is_top,
        tags: parse_tags(tags_raw),
        links: linked_card_ids(conn, content_id),
        content: parse_content(content_raw),
        count,
    })
}

pub(super) fn find_content_title(
    conn: &Connection,
    content_id: i64,
) -> Result<Option<String>, String> {
    let mut owned = false;
    for table in [
        "articles",
        "project_item",
        "video_note_item",
        "audio_note_entries",
    ] {
        let title: Option<String> = conn
            .query_row(
                &format!(
                    "SELECT title FROM {table} WHERE content_id=?1{} ORDER BY id LIMIT 1",
                    if table == "project_item" {
                        " AND project_item_type='document'"
                    } else {
                        ""
                    }
                ),
                [content_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| format!("DB_OPEN_FAILED: 正文标题读取失败: {e}"))?;
        if let Some(title) = title {
            owned = true;
            if !title.is_empty() {
                return Ok(Some(title));
            }
        }
    }
    Ok(owned.then(String::new))
}

pub fn query_content_detail(
    conn: &Connection,
    content_id: i64,
) -> Result<ContentDetailResponse, String> {
    super::capture::note_interaction();
    let mut stmt = conn
        .prepare(
            "
            SELECT
              ct.id,
              ct.create_time,
              ct.update_time,
              ct.content,
              ct.count,
              c.id,
              c.create_time,
              c.update_time,
              COALESCE(c.is_top, 0),
              c.tags
            FROM content_snapshots ct
            LEFT JOIN cards c ON c.content_id = ct.id
            WHERE ct.id = ?1
            ORDER BY c.update_time DESC
            LIMIT 1
            ",
        )
        .map_err(|e| format!("DB_OPEN_FAILED: content detail prepare failed: {e}"))?;

    let mut rows = stmt
        .query(params![content_id])
        .map_err(|e| format!("DB_OPEN_FAILED: content detail query failed: {e}"))?;

    let Some(row) = rows
        .next()
        .map_err(|e| format!("DB_OPEN_FAILED: content detail row read failed: {e}"))?
    else {
        return Err("CONTENT_NOT_FOUND: content does not exist".to_string());
    };

    let id: i64 = row
        .get(0)
        .map_err(|e| format!("DB_OPEN_FAILED: content detail id parse failed: {e}"))?;
    let create_time: i64 = row
        .get(1)
        .map_err(|e| format!("DB_OPEN_FAILED: content detail create_time parse failed: {e}"))?;
    let update_time: i64 = row
        .get(2)
        .map_err(|e| format!("DB_OPEN_FAILED: content detail update_time parse failed: {e}"))?;
    let content_raw: Option<String> = row
        .get(3)
        .map_err(|e| format!("DB_OPEN_FAILED: content detail content parse failed: {e}"))?;
    let count: i64 = row.get(4).unwrap_or(0);

    let card_id: Option<i64> = row
        .get(5)
        .map_err(|e| format!("DB_OPEN_FAILED: content detail card id parse failed: {e}"))?;
    let card = if let Some(card_id) = card_id {
        let card_create_time: i64 = row.get(6).unwrap_or(0);
        let card_update_time: i64 = row.get(7).unwrap_or(0);
        let card_is_top: bool = row.get::<_, Option<i64>>(8).unwrap_or(None).unwrap_or(0) != 0;
        let card_tags_raw: Option<String> = row
            .get(9)
            .map_err(|e| format!("DB_OPEN_FAILED: content detail card tags parse failed: {e}"))?;
        Some(ContentCardMeta {
            id: card_id,
            create_time: card_create_time,
            update_time: card_update_time,
            is_top: card_is_top,
            tags: parse_tags(card_tags_raw),
            links: linked_card_ids(conn, id),
        })
    } else {
        None
    };

    let metadata: Option<(String, String, String, i64)> = conn
        .query_row(
            "SELECT contract_ids,revision,document_id,format_version FROM content_documents WHERE content_id=?1",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()
        .map_err(|e| format!("DB_OPEN_FAILED: 正文契约读取失败: {e}"))?;
    let (contracts, revision, document_id) = match metadata {
        Some((_, _, _, version)) if version != 4 && version != 5 => {
            return Err("CONTENT_CONTRACT_INVALID: 正文数据格式不兼容".into())
        }
        Some((contracts, revision, document, _)) => (
            Some(super::contract_storage::read(conn, &contracts)?),
            Some(revision),
            Some(document),
        ),
        None => (None, None, None),
    };
    let library_source_id = conn
        .query_row(
            "SELECT source_id FROM library_identity WHERE id=1",
            [],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(|e| format!("DB_OPEN_FAILED: 资料库来源读取失败: {e}"))?;
    Ok(ContentDetailResponse {
        document_title: find_content_title(conn, id)?,
        state_intent: conn.query_row("SELECT intent_id FROM content_document_intents WHERE content_id=?1 ORDER BY sequence DESC LIMIT 1", [id], |row| row.get(0)).optional().map_err(|e| format!("DB_OPEN_FAILED: 正文意图水位读取失败: {e}"))?,
        state_hash: conn
            .query_row(
                "SELECT state_hash FROM content_document_states WHERE content_id=?1",
                [id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| format!("DB_OPEN_FAILED: 正文协同摘要读取失败: {e}"))?,
        library_source_id,
        contracts,
        revision,
        document_id,
        content_id: id,
        create_time,
        update_time,
        content: parse_content(content_raw),
        count,
        card,
    })
}

pub fn query_cards_overview(
    conn: &Connection,
    page: u32,
    page_size: u32,
    query: Option<&str>,
    tag: Option<&str>,
    untagged: Option<bool>,
    sort: Option<&str>,
) -> Result<CardsOverviewResponse, String> {
    let page = if page == 0 { 1 } else { page };
    let page_size = page_size.clamp(1, 100);
    let offset = ((page - 1) * page_size) as i64;
    let limit = page_size as i64;

    let query = normalize_query(query);
    let tag_filter = TagFilter::from_options(tag, untagged);
    let sort_order = CardSortOrder::parse(sort);

    let (search_mode, total, rows) = if query.is_empty() {
        let (total, rows) = query_cards_plain(conn, limit, offset, &tag_filter, sort_order)?;
        ("none".to_string(), total, rows)
    } else {
        let result =
            search::query_cards_by_search(conn, &query, limit, offset, &tag_filter, sort_order)?;
        (result.mode.to_string(), result.total, result.rows)
    };

    Ok(CardsOverviewResponse {
        total,
        page,
        page_size,
        query,
        search_mode,
        items: to_card_items(rows),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup_cards_db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "
            CREATE TABLE contents (id INTEGER PRIMARY KEY, content TEXT, update_time INTEGER, count INTEGER DEFAULT 0);
            CREATE VIEW content_snapshots AS SELECT * FROM contents;
            CREATE TABLE content_links (content_id INTEGER, target_content_id INTEGER, create_time INTEGER DEFAULT 0);
            CREATE TABLE cards (
                id INTEGER PRIMARY KEY,
                content_id INTEGER,
                create_time INTEGER,
                update_time INTEGER,
                tags TEXT,
                is_top INTEGER DEFAULT 0
            );
            INSERT INTO contents VALUES
              (1, '[{\"text\":\"架构设计\"}]', 100, 400),
              (2, '[{\"text\":\"同步协议\"}]', 50, 900),
              (3, '[{\"text\":\"工作台设置\"}]', 300, 200),
              (4, '[{\"text\":\"特殊标签卡片\"}]', 40, 100),
              (5, '[{\"text\":\"无标签笔记\"}]', 50, 50);
            INSERT INTO cards(id, content_id, create_time, update_time, tags, is_top) VALUES
              (1, 1, 10, 100, '[\"工作\",\"工作/架构\"]', 0),
              (2, 2, 20, 50, '[\"工作/架构/同步\",\"读书\"]', 0),
              (3, 3, 30, 300, '[\"工作台\"]', 0),
              (4, 4, 40, 40, '[\"100%_测试/子项\"]', 0),
              (5, 5, 50, 50, '[]', 0);
            INSERT INTO content_links VALUES
              (1, 2, 1),
              (1, 3, 2),
              (1, 4, 3),
              (2, 3, 4);
            ",
        )
        .unwrap();
        conn
    }

    #[test]
    fn hierarchical_card_tag_counts_and_filter_match_exactly() {
        let conn = setup_cards_db();
        let tags = query_card_tags(&conn).unwrap();
        assert_eq!(tags.untagged_count, 1);

        let count_of = |name: &str| {
            tags.items
                .iter()
                .find(|item| item.tag == name)
                .map(|item| item.count)
        };
        // 卡片 1 同时拥有「工作」与「工作/架构」，在「工作」下只计一次
        assert_eq!(count_of("工作"), Some(2));
        assert_eq!(count_of("工作/架构"), Some(2));
        assert_eq!(count_of("工作/架构/同步"), Some(1));
        assert_eq!(count_of("工作台"), Some(1));
        assert_eq!(count_of("100%_测试"), Some(1));

        // 筛选父标签「工作」命中卡片 1 和 2，不能误命中前缀相同的「工作台」
        let work = query_cards_overview(&conn, 1, 20, None, Some("工作"), None, None).unwrap();
        assert_eq!(work.total, 2);
        let work_ids: Vec<i64> = work.items.iter().map(|item| item.id).collect();
        assert_eq!(work_ids, vec![2, 1]);

        // 含 SQL LIKE 通配符的标签不误匹配其他标签
        let special =
            query_cards_overview(&conn, 1, 20, None, Some("100%_测试"), None, None).unwrap();
        assert_eq!(special.total, 1);
        assert_eq!(special.items[0].id, 4);

        // 搜索与标签筛选叠加
        let combined =
            query_cards_overview(&conn, 1, 20, Some("同步"), Some("工作"), None, None).unwrap();
        assert_eq!(combined.total, 1);
        assert_eq!(combined.items[0].id, 2);

        // 无标签筛选
        let untagged = query_cards_overview(&conn, 1, 20, None, None, Some(true), None).unwrap();
        assert_eq!(untagged.total, 1);
        assert_eq!(untagged.items[0].id, 5);
    }

    #[test]
    fn batch_selection_includes_unloaded_matches_in_list_order_and_skips_deleted_articles() {
        let conn = setup_cards_db();
        let mut filter = BatchItemsPayload {
            kind: BatchKind::Card,
            tag: Some("工作".into()),
            untagged: None,
            sort: Some("links".into()),
        };
        let ids = |payload: &BatchItemsPayload| {
            query_batch_items(&conn, payload)
                .unwrap()
                .into_iter()
                .map(|item| item.id)
                .collect::<Vec<_>>()
        };
        assert_eq!(ids(&filter), vec![1, 2]);
        filter.sort = Some("words".into());
        assert_eq!(ids(&filter), vec![2, 1]);
        conn.execute_batch(
            "CREATE TABLE articles AS SELECT *, 'title' AS title, id = 1 AS is_delete FROM cards;",
        )
        .unwrap();
        filter.kind = BatchKind::Article;
        assert_eq!(ids(&filter), vec![2]);
        filter.untagged = Some(true);
        assert_eq!(ids(&filter), vec![5]);
    }

    #[test]
    fn card_sort_orders_always_keep_pinned_first() {
        let conn = setup_cards_db();
        conn.execute("UPDATE cards SET is_top = 1 WHERE id = 4", [])
            .unwrap();

        let ids_for = |sort: &str| -> Vec<i64> {
            query_cards_overview(&conn, 1, 20, None, None, None, Some(sort))
                .unwrap()
                .items
                .into_iter()
                .map(|item| item.id)
                .collect()
        };

        assert_eq!(ids_for("created"), vec![4, 5, 3, 2, 1]);
        assert_eq!(ids_for("updated"), vec![4, 3, 1, 5, 2]);
        assert_eq!(ids_for("words"), vec![4, 2, 1, 3, 5]);
        assert_eq!(ids_for("links"), vec![4, 1, 3, 2, 5]);

        let list = query_cards_overview(&conn, 1, 20, None, None, None, Some("links")).unwrap();
        assert!(list.items[0].is_top);
        assert_eq!(list.items[1].id, 1);
        assert_eq!(list.items[1].link_count, 3);
    }

    #[test]
    fn tag_counts_and_filters_agree_for_dirty_json_whitespace_and_literal_paths() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute("CREATE TABLE tags_fixture(tags TEXT)", [])
            .unwrap();
        let rows = vec![
            None,
            Some("broken".to_string()),
            Some("[{},[],null,1]".to_string()),
            Some(serde_json::json!(["\t\u{3000}\u{85}"]).to_string()),
            Some(serde_json::json!(["\t工作\u{3000}", "工作/架构", "工作台"]).to_string()),
            Some(serde_json::json!(["100%_\\/child", "/工作", "工作//架构", "#工作"]).to_string()),
        ];
        for row in &rows {
            conn.execute("INSERT INTO tags_fixture(tags) VALUES(?1)", params![row])
                .unwrap();
        }
        let counts = super::super::common::collect_tag_counts(rows);
        assert_eq!(counts.untagged_count, 4);
        let untagged_sql = format!(
            "SELECT COUNT(*) FROM tags_fixture WHERE {}",
            TagFilter::Untagged.sql_clause("tags", 1)
        );
        assert_eq!(
            conn.query_row(&untagged_sql, [], |row| row.get::<_, u64>(0))
                .unwrap(),
            counts.untagged_count
        );
        assert_eq!(
            counts
                .items
                .iter()
                .find(|tag| tag.tag == "工作")
                .unwrap()
                .count,
            2
        );
        for tag in counts.items {
            let filter = TagFilter::from_options(Some(&tag.tag), None);
            let sql = format!(
                "SELECT COUNT(*) FROM tags_fixture WHERE {}",
                filter.sql_clause("tags", 1)
            );
            assert_eq!(
                conn.query_row(&sql, params![tag.tag], |row| row.get::<_, u64>(0))
                    .unwrap(),
                tag.count,
                "tag={}",
                tag.tag
            );
        }
    }
}
