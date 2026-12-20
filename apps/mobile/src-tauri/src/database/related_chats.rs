use rusqlite::{params, Connection};
use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RelatedChat {
    pub id: String,
    pub title: String,
    pub update_time: i64,
}

pub(super) fn related_chats(
    conn: &Connection,
    lineage_kind: &str,
    source_id: &str,
) -> rusqlite::Result<Vec<RelatedChat>> {
    let mut stmt = conn.prepare(
        "SELECT s.id, s.title, s.update_time FROM entity_lineage l
         JOIN chat_session s ON s.id = l.dst_id
         WHERE l.src_kind = ?1 AND l.src_id = ?2 AND l.dst_kind = 'chat-session'
           AND l.relation = 'discussed_in' AND s.scope = 'main-chat' AND s.archived = 0
         ORDER BY s.update_time DESC, s.id DESC",
    )?;
    let rows = stmt.query_map(params![lineage_kind, source_id], |row| {
        Ok(RelatedChat {
            id: row.get(0)?,
            title: row.get(1)?,
            update_time: row.get(2)?,
        })
    })?;
    rows.collect()
}
