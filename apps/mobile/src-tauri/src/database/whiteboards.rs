use super::common::{
    now_millis, open_scoped_database, parse_string_array, write_operation, DatabaseCommandContext,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeSet, HashMap};
use tauri::AppHandle;

mod preview;
use preview::summarize_page_data;

fn db(error: impl std::fmt::Display) -> String {
    super::common::db_err("WHITEBOARD_DATABASE", "白板读写失败", error)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BoardPageEntry {
    content_id: i64,
    page_id: Option<String>,
    name: String,
    element_count: i64,
    sequences: i64,
    updated: i64,
    elements: Value,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BoardEntry {
    board_id: i64,
    document_id: Option<String>,
    title: String,
    description: String,
    tags: Vec<String>,
    snapshot: String,
    created: i64,
    modified: i64,
    revision_hash: Option<String>,
    updated: i64,
    active_page_id: Option<i64>,
    pages: Vec<BoardPageEntry>,
}

fn normalize_tags(tags: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for raw in tags {
        let trimmed = raw.trim();
        if !trimmed.is_empty() && !out.iter().any(|existing| existing == trimmed) {
            out.push(trimmed.to_owned());
        }
    }
    out
}

fn parse_content_ids(raw: Option<String>) -> Vec<i64> {
    raw.and_then(|text| serde_json::from_str::<Vec<i64>>(&text).ok())
        .unwrap_or_default()
}

// 旧移动端只允许从资料库原件设置封面。清单未到齐时保留原值，不能写入删除标记。
pub(super) fn import_legacy_covers(conn: &Connection) -> Result<(), String> {
    let mut cursor = 0_i64;
    let mut candidates = conn
        .prepare(
            "SELECT id,create_time,snapshot FROM white_boards
          WHERE id>? AND cover_ref IS NULL AND imported_cover_ref IS NULL
            AND snapshot GLOB 'tau-resource:*' AND length(snapshot)=77
            AND EXISTS(SELECT 1 FROM resource_blobs WHERE id=substr(white_boards.snapshot,14))
          ORDER BY id LIMIT 64",
        )
        .map_err(db)?;
    loop {
        let batch = candidates
            .query_map([cursor], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })
            .and_then(|rows| rows.collect::<Result<Vec<_>, _>>())
            .map_err(db)?;
        let Some(last) = batch.last() else {
            return Ok(());
        };
        cursor = last.0;
        let tx = super::capture::transaction_with_behavior(conn, TransactionBehavior::Immediate)
            .map_err(db)?;
        for (id, created, source) in batch {
            if crate::library_resources::check_managed_reference(&tx, &source).is_err() {
                continue;
            }
            tx.execute(
                "UPDATE white_boards SET imported_cover_ref=?1 WHERE id=?2 AND create_time=?3
                 AND snapshot=?1 AND cover_ref IS NULL AND imported_cover_ref IS NULL",
                params![source, id, created],
            )
            .map_err(db)?;
        }
        tx.commit().map_err(db)?;
    }
}

fn catalog(conn: &Connection, previews: bool) -> Result<Vec<BoardEntry>, String> {
    let mut board_stmt = conn
        .prepare(
            "SELECT b.id, b.document_id, coalesce(b.title,''), coalesce(b.description,''), b.tags,
                    CASE WHEN ?1 THEN coalesce(b.cover_ref,b.imported_cover_ref,b.snapshot,'') ELSE '' END, b.create_time, b.update_time,
                    b.white_board_content_ids, b.active_white_board_content_id, d.revision_hash
             FROM white_boards b LEFT JOIN whiteboard_documents d
             ON d.document_id=b.document_id AND d.board_id=b.id AND d.board_created_at=b.create_time
             ORDER BY b.update_time DESC, b.id DESC",
        )
        .map_err(db)?;

    struct RawBoard {
        board_id: i64,
        document_id: Option<String>,
        title: String,
        description: String,
        tags: Vec<String>,
        snapshot: String,
        created: i64,
        updated: i64,
        content_ids: Vec<i64>,
        revision_hash: Option<String>,
        active_page_id: Option<i64>,
    }

    let raw_boards: Vec<RawBoard> = board_stmt
        .query_map([previews], |r| {
            Ok(RawBoard {
                board_id: r.get(0)?,
                document_id: r.get(1)?,
                title: r.get(2)?,
                description: r.get(3)?,
                tags: parse_string_array(r.get(4)?),
                snapshot: r.get(5)?,
                created: r.get(6)?,
                updated: r.get(7)?,
                content_ids: parse_content_ids(r.get(8)?),
                active_page_id: r.get(9)?,
                revision_hash: r.get(10)?,
            })
        })
        .map_err(db)?
        .collect::<Result<_, _>>()
        .map_err(db)?;

    // 预加载白板文档可见页映射，保证页顺序与 page_id 与桌面端一致
    let mut doc_pages: HashMap<String, Vec<(i64, String)>> = HashMap::new();
    if previews {
        let mut p_stmt = conn
            .prepare(
                "SELECT p.document_id, p.content_id, p.page_id
                 FROM whiteboard_document_pages p JOIN white_board_contents c
                   ON c.id=p.content_id AND c.create_time=p.content_created_at
                     AND c.page_key=json_array(p.document_id,p.page_id)
                 WHERE p.visible = 1
                 ORDER BY p.page_index ASC",
            )
            .map_err(db)?;
        let rows = p_stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })
            .map_err(db)?;
        for row in rows {
            let (doc_id, content_id, page_id) = row.map_err(db)?;
            doc_pages
                .entry(doc_id)
                .or_default()
                .push((content_id, page_id));
        }
    }

    let mut page_lookup = conn
        .prepare("SELECT coalesce(name,''), data, update_time FROM white_board_contents WHERE id=?")
        .map_err(db)?;

    let mut entries = Vec::with_capacity(raw_boards.len());
    for board in raw_boards {
        let ordered_ids: Vec<_> = if !previews {
            Vec::new()
        } else if let Some(doc_id) = &board.document_id {
            doc_pages
                .remove(doc_id)
                .unwrap_or_default()
                .into_iter()
                .map(|(cid, pid)| (cid, Some(pid)))
                .collect()
        } else {
            board
                .content_ids
                .into_iter()
                .map(|cid| (cid, None))
                .collect()
        };

        let mut pages = Vec::with_capacity(ordered_ids.len());
        let mut max_updated = board.updated;
        for (content_id, page_id) in ordered_ids {
            let row = page_lookup
                .query_row([content_id], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, Option<String>>(1)?,
                        r.get::<_, i64>(2)?,
                    ))
                })
                .optional()
                .map_err(db)?;
            if let Some((name, data, page_updated)) = row {
                if page_updated > max_updated {
                    max_updated = page_updated;
                }
                let (element_count, sequences, elements) = summarize_page_data(data);
                pages.push(BoardPageEntry {
                    content_id,
                    page_id,
                    name,
                    element_count,
                    sequences,
                    updated: page_updated,
                    elements,
                });
            }
        }

        entries.push(BoardEntry {
            board_id: board.board_id,
            document_id: board.document_id,
            title: board.title,
            description: board.description,
            tags: board.tags,
            snapshot: board.snapshot,
            created: board.created,
            modified: board.updated,
            revision_hash: board.revision_hash,
            updated: max_updated,
            active_page_id: board.active_page_id,
            pages,
        });
    }

    entries.sort_by(|a, b| {
        b.updated
            .cmp(&a.updated)
            .then_with(|| b.board_id.cmp(&a.board_id))
    });
    Ok(entries)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum Target {
    Document { id: String },
    Page { id: i64 },
    Project { id: i64 },
    Reference { source: String, entity: String },
}

#[derive(Serialize, Deserialize, PartialEq, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Version {
    document_id: String,
    source_id: String,
    baseline_id: String,
    epoch: i64,
    revision: i64,
    hash: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenBoard {
    version: Version,
    page_id: String,
    content_id: i64,
    state: String,
    resources: String,
    legacy_digests: std::collections::BTreeMap<String, String>,
    standalone: bool,
}

fn resolve(conn: &Connection, target: Target) -> Result<(String, Option<String>), String> {
    let content_id = match target {
        Target::Document { id } => return Ok((id, None)),
        Target::Page { id } => id,
        Target::Project { id } => conn
            .query_row(
                "SELECT white_board_content_id FROM project_item
                 WHERE id=? AND project_item_type='white-board' AND white_board_content_id>0",
                [id],
                |r| r.get(0),
            )
            .optional()
            .map_err(db)?
            .ok_or("项目未关联白板页")?,
        Target::Reference { source, entity } => conn
            .query_row(
                "SELECT e.local_id FROM entity_identities e JOIN library_identity l ON l.id=1
                 JOIN white_board_contents c ON c.id=e.local_id AND c.create_time=e.created_at
                 WHERE e.entity_kind='whiteboard-content' AND e.entity_id=? AND l.source_id=? AND e.retired_at IS NULL",
                params![entity, source],
                |r| r.get(0),
            )
            .optional()
            .map_err(db)?
            .ok_or("白板引用已失效或来自其他资料库")?,
    };
    conn.query_row(
        "SELECT p.document_id,p.page_id FROM whiteboard_document_pages p
        JOIN white_board_contents c ON c.id=p.content_id AND c.create_time=p.content_created_at
        WHERE p.content_id=? AND p.visible=1 AND c.page_key=json_array(p.document_id,p.page_id)",
        [content_id],
        |r| Ok((r.get(0)?, Some(r.get(1)?))),
    )
    .optional()
    .map_err(db)?
    .ok_or_else(|| "白板页不可用".into())
}

// 同一文档编号可能出现在替换过的资料库。校验来源、基线和宿主身份后才能读取或提交。
const CURRENT: &str = "SELECT d.source_id,d.baseline_id,d.epoch,d.revision,d.revision_hash,
    d.state,d.resources,d.board_id IS NULL FROM whiteboard_documents d
    JOIN library_identity l ON l.id=1 AND l.source_id=d.source_id AND l.baseline_id=d.baseline_id
    LEFT JOIN white_boards b ON b.id=d.board_id AND b.document_id=d.document_id AND b.create_time=d.board_created_at
    WHERE d.document_id=? AND (d.board_id IS NULL OR b.id IS NOT NULL)";

fn version(r: &rusqlite::Row<'_>, id: &str) -> rusqlite::Result<Version> {
    Ok(Version {
        document_id: id.to_owned(),
        source_id: r.get(0)?,
        baseline_id: r.get(1)?,
        epoch: r.get(2)?,
        revision: r.get(3)?,
        hash: r.get(4)?,
    })
}

#[derive(Deserialize)]
pub struct KnownBoard {
    version: Version,
    resources: String,
    standalone: bool,
}

fn open(
    conn: &Connection,
    target: Target,
    known: Option<&KnownBoard>,
) -> Result<Option<OpenBoard>, String> {
    let tx = conn.unchecked_transaction().map_err(db)?;
    let (id, page_id) = resolve(&tx, target)?;
    let (version, state, resources, standalone): (Version, Vec<u8>, String, bool) = tx
        .query_row(CURRENT, [&id], |r| {
            Ok((version(r, &id)?, r.get(5)?, r.get(6)?, r.get(7)?))
        })
        .optional()
        .map_err(db)?
        .ok_or("白板或资料库版本已变化")?;
    let (page_id, content_id) = tx
        .query_row(
            "SELECT p.page_id,p.content_id FROM whiteboard_document_pages p
        JOIN white_board_contents c ON p.content_id=c.id AND p.content_created_at=c.create_time
        LEFT JOIN white_boards b ON b.document_id=p.document_id
        WHERE p.document_id=?1 AND p.visible=1 AND (?2 IS NULL OR p.page_id=?2)
        AND c.page_key=json_array(p.document_id,p.page_id)
        ORDER BY p.content_id=b.active_white_board_content_id DESC,p.page_index LIMIT 1",
            params![id, page_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(db)?
        .ok_or("白板没有可打开的页面")?;
    if version.hash != format!("{:x}", Sha256::digest(&state)) {
        return Err("白板检查点不完整".into());
    }
    // 资料库里其他文档的同步通知也会唤醒画布。检查点与原件映射均未改变时不重复跨桥传输。
    if known.is_some_and(|k| {
        k.version == version && k.resources == resources && k.standalone == standalone
    }) {
        return Ok(None);
    }
    // 旧移动副本只存了缓存文件名。仅从已登记的单块原件清单取独立校验依据。
    let mut legacy_digests = std::collections::BTreeMap::new();
    if resources.contains(".bin") {
        let aliases: std::collections::BTreeMap<String, ResourceAlias> =
            serde_json::from_str(&resources).map_err(db)?;
        for (key, alias) in aliases {
            if alias
                .name
                .strip_suffix(".bin")
                .and_then(|s| uuid::Uuid::parse_str(s).ok())
                .is_none()
            {
                continue;
            }
            let Ok(Some(manifest)) = crate::library_resources::read_manifest(&tx, &alias.reference)
            else {
                continue;
            };
            if let [chunk] = manifest.chunks.as_slice() {
                legacy_digests.insert(key, chunk.sha256.clone());
            }
        }
    }
    tx.commit().map_err(db)?;
    Ok(Some(OpenBoard {
        version,
        page_id,
        content_id,
        state: STANDARD.encode(state),
        resources,
        legacy_digests,
        standalone,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Page {
    page_id: String,
    title: String,
    index: i64,
    data: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteBoard {
    document_id: String,
    previous: Option<Version>,
    directory_target: Option<DirectoryTarget>,
    title: String,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    tags: Option<Vec<String>>,
    state: String,
    contracts: String,
    snapshot: String,
    pages: Vec<Page>,
    #[serde(default)]
    relations: Vec<Relation>,
    #[serde(default)]
    additions: std::collections::BTreeMap<String, ResourceAlias>,
}

#[derive(Deserialize, Serialize)]
struct ResourceAlias {
    reference: String,
    name: String,
    mime: String,
}

fn merge_resources(conn: &Connection, input: &WriteBoard) -> Result<(), String> {
    if input.additions.is_empty() {
        return Ok(());
    }
    let id = &input.document_id;
    let raw: String = conn
        .query_row(
            "SELECT resources FROM whiteboard_documents WHERE document_id=?",
            [id],
            |r| r.get(0),
        )
        .map_err(db)?;
    let mut aliases: serde_json::Map<String, serde_json::Value> =
        serde_json::from_str(&raw).map_err(db)?;
    for (key, entry) in &input.additions {
        let local = key
            .strip_prefix("tau-collab-local:")
            .and_then(|s| uuid::Uuid::parse_str(s).ok());
        if local.is_none()
            || entry.mime.is_empty()
            || entry.mime.len() > 255
            || entry.mime.chars().any(char::is_control)
            || crate::library_resources::read_manifest(conn, &entry.reference)?.is_none()
        {
            return Err("白板原件未登记".into());
        }
        let value = serde_json::to_value(entry).map_err(db)?;
        if aliases.get(key).is_some_and(|old| old != &value) {
            return Err("白板原件映射冲突".into());
        }
        aliases.insert(key.clone(), value);
    }
    conn.execute(
        "UPDATE whiteboard_documents SET resources=? WHERE document_id=?",
        params![serde_json::to_string(&aliases).map_err(db)?, id],
    )
    .map_err(db)?;
    Ok(())
}

fn project_pages(conn: &Connection, input: &WriteBoard, now: i64) -> Result<(), String> {
    let id = &input.document_id;
    let mut lookup=conn.prepare("SELECT page_id,content_id,content_created_at FROM whiteboard_document_pages WHERE document_id=?").map_err(db)?;
    let mut existing = lookup
        .query_map([id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                (r.get::<_, i64>(1)?, r.get::<_, i64>(2)?),
            ))
        })
        .map_err(db)?
        .collect::<Result<std::collections::HashMap<_, _>, _>>()
        .map_err(db)?;
    let attached: bool = conn
        .query_row(
            "SELECT board_id IS NOT NULL FROM whiteboard_documents WHERE document_id=?",
            [id],
            |row| row.get(0),
        )
        .map_err(db)?;
    let mut visible = vec![0i64; input.pages.iter().filter(|p| p.index >= 0).count()];
    for page in &input.pages {
        let shown = page.index >= 0;
        let content = if let Some((content, created)) = existing.remove(&page.page_id) {
            let changed = conn
                .execute(
                    "UPDATE white_board_contents SET name=?,data=?,update_time=?
                WHERE id=? AND create_time=? AND page_key=json_array(?,?)",
                    params![
                        page.title,
                        page.data,
                        now,
                        content,
                        created,
                        id,
                        page.page_id
                    ],
                )
                .map_err(db)?;
            if changed != 1 {
                return Err("白板页已变化，请重新打开".into());
            }
            conn.execute("UPDATE whiteboard_document_pages SET visible=?,page_index=? WHERE document_id=? AND page_id=? AND (visible<>? OR page_index<>?)",
                params![shown,page.index,id,page.page_id,shown,page.index]).map_err(db)?;
            content
        } else {
            if !attached {
                return Err("独立白板页不能增页".into());
            }
            conn.execute("INSERT INTO white_board_contents(create_time,update_time,name,data,ref_count,img_url,page_key)
                VALUES(?1,?1,?2,?3,1,'',json_array(?4,?5))",params![now,page.title,page.data,id,page.page_id]).map_err(db)?;
            let content = conn.last_insert_rowid();
            conn.execute("INSERT INTO whiteboard_document_pages(document_id,page_id,content_id,content_created_at,visible,page_index)
               VALUES(?,?,?,?,?,?)",params![id,page.page_id,content,now,shown,page.index]).map_err(db)?;
            super::entity_reference(conn, "whiteboard-content", content, now)?
                .ok_or("白板页身份缺失")?;
            content
        };
        if shown {
            let slot = visible
                .get_mut(page.index as usize)
                .ok_or("白板页顺序无效")?;
            if *slot != 0 {
                return Err("白板页顺序重复".into());
            }
            *slot = content;
        }
    }
    // 撤销新增页只隐藏对应槽位，重做、跨端引用仍要指向同一内容身份。
    if !existing.is_empty() {
        return Err("白板页身份缺失".into());
    }
    if attached {
        conn.execute("UPDATE white_boards SET title=?5,white_board_content_ids=?1, active_white_board_content_id=CASE
            WHEN active_white_board_content_id IN (SELECT content_id FROM whiteboard_document_pages WHERE document_id=?2 AND visible=1)
            THEN active_white_board_content_id ELSE ?3 END,update_time=?4 WHERE document_id=?2",
            params![serde_json::to_string(&visible).map_err(db)?,id,visible[0],now,input.title]).map_err(db)?;
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Relation {
    root_id: String,
    node_id: String,
    slot: String,
    target: Reference,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Reference {
    source_id: String,
    kind: String,
    entity_id: String,
}

fn project_relations(
    tx: &rusqlite::Transaction,
    input: &WriteBoard,
    now: i64,
) -> Result<(), String> {
    use std::collections::{BTreeMap, BTreeSet};
    let mut read=tx.prepare("SELECT root_id,node_id,slot,source_id,entity_kind,entity_id FROM whiteboard_entity_relations WHERE document_id=?").map_err(db)?;
    let old = read
        .query_map([&input.document_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
            ))
        })
        .map_err(db)?
        .collect::<Result<BTreeSet<_>, _>>()
        .map_err(db)?;
    let next = input
        .relations
        .iter()
        .map(|r| {
            (
                r.root_id.clone(),
                r.node_id.clone(),
                r.slot.clone(),
                r.target.source_id.clone(),
                r.target.kind.clone(),
                r.target.entity_id.clone(),
            )
        })
        .collect::<BTreeSet<_>>();
    if old == next {
        return Ok(());
    }
    let mut changes = BTreeMap::new();
    for (_, _, _, source, kind, entity) in old.difference(&next) {
        *changes
            .entry((source.clone(), kind.clone(), entity.clone()))
            .or_default() -= 1;
    }
    for (_, _, _, source, kind, entity) in next.difference(&old) {
        *changes
            .entry((source.clone(), kind.clone(), entity.clone()))
            .or_default() += 1;
    }
    super::content_contracts::adjust_entity_counts(tx, changes, now)?;
    tx.execute(
        "DELETE FROM whiteboard_entity_relations WHERE document_id=?",
        [&input.document_id],
    )
    .map_err(db)?;
    let mut insert=tx.prepare("INSERT INTO whiteboard_entity_relations(document_id,root_id,node_id,slot,source_id,entity_kind,entity_id) VALUES(?,?,?,?,?,?,?)").map_err(db)?;
    for (root, node, slot, source, kind, entity) in next {
        insert
            .execute(params![
                input.document_id,
                root,
                node,
                slot,
                source,
                kind,
                entity
            ])
            .map_err(db)?;
    }
    Ok(())
}

fn save(conn: &Connection, input: WriteBoard) -> Result<Version, String> {
    let id = &input.document_id;
    let bytes = STANDARD.decode(&input.state).map_err(db)?;
    if bytes.is_empty() || id.is_empty() || !input.pages.iter().any(|p| p.index == 0) {
        return Err("白板内容不完整".into());
    }
    let mut seen = std::collections::HashSet::new();
    if input
        .pages
        .iter()
        .any(|page| page.page_id.is_empty() || !seen.insert(&page.page_id))
    {
        return Err("白板页身份重复或缺失".into());
    }
    let hash = format!("{:x}", Sha256::digest(&bytes));
    let tx = super::capture::transaction_with_behavior(conn, TransactionBehavior::Immediate)
        .map_err(db)?;
    let now = now_millis();
    if let Some(target) = &input.directory_target {
        if target.document_id.as_ref() != Some(id) || input.previous.is_none() {
            return Err("白板目录身份不匹配".into());
        }
        target.check(&tx)?;
    }
    // 不能仅凭旧摘要确认重试成功，否则损坏的检查点会导致客户端清掉最后一份草稿。
    let current = tx
        .query_row(CURRENT, [id], |r| {
            let current = version(r, id)?;
            let intact = r
                .get_ref(5)?
                .as_blob()
                .is_ok_and(|state| current.hash == format!("{:x}", Sha256::digest(state)));
            Ok((current, intact))
        })
        .optional()
        .map_err(db)?;
    let current = match current {
        Some((_, false)) => return Err("白板检查点不完整".into()),
        Some((version, true)) => Some(version),
        None => None,
    };
    if let Some(current) = &current {
        if current.hash == hash
            && input.previous.as_ref().is_none_or(|p| {
                p.source_id == current.source_id
                    && p.baseline_id == current.baseline_id
                    && p.document_id == current.document_id
                    && p.epoch == current.epoch
            })
        {
            return Ok(current.clone());
        }
    }
    if let Some(previous) = &input.previous {
        if current.as_ref() != Some(previous) {
            return Err("WHITEBOARD_CHANGED".into());
        }
        project_pages(&tx, &input, now)?;
        merge_resources(&tx, &input)?;
        project_relations(&tx, &input, now)?;
        if let Some(target) = &input.directory_target {
            write_info(
                &tx,
                target.board_id,
                input.description.as_deref(),
                input.tags.as_deref(),
                None,
                now,
            )?;
        }
        tx.execute("UPDATE whiteboard_documents SET state=?,revision=revision+1,revision_hash=?,contracts=?,snapshot=?,update_time=? WHERE document_id=?",
            params![bytes,hash,input.contracts,input.snapshot,now,id]).map_err(db)?;
    } else {
        if current.is_some() || input.pages.is_empty() || uuid::Uuid::parse_str(id).is_err() {
            return Err("新白板身份无效".into());
        }
        super::ensure_source(&tx, now)?.ok_or("未建立资料库来源")?;
        let description = input.description.as_deref().unwrap_or("").trim();
        let tags_json =
            serde_json::to_string(&normalize_tags(input.tags.as_deref().unwrap_or(&[])))
                .map_err(db)?;
        tx.execute("INSERT INTO white_boards(create_time,update_time,tags,title,description,snapshot,white_board_content_ids,document_id)
                   VALUES(?1,?1,?2,?3,?4,'','[]',?5)",params![now,tags_json,input.title,description,id]).map_err(db)?;
        let board = tx.last_insert_rowid();
        tx.execute("INSERT INTO whiteboard_documents(document_id,source_id,baseline_id,epoch,board_id,board_created_at,revision,
            revision_hash,creation_hash,state,contracts,snapshot,create_time,update_time)
            SELECT ?1,source_id,baseline_id,0,?2,?3,0,?4,?4,?5,?6,?7,?3,?3 FROM library_identity WHERE id=1",
            params![id,board,now,hash,bytes,input.contracts,input.snapshot]).map_err(db)?;
        project_pages(&tx, &input, now)?;
        merge_resources(&tx, &input)?;
        project_relations(&tx, &input, now)?;
        write_operation(&tx, "whiteboard", "insert", board, now)?;
    }
    let result = tx
        .query_row(CURRENT, [id], |r| version(r, id))
        .map_err(db)?;
    tx.commit().map_err(db)?;
    Ok(result)
}

#[derive(Deserialize)]
#[serde(tag = "by", rename_all = "camelCase")]
pub enum SourceQuery {
    Local { kind: String, id: i64 },
    Reference { target: Reference },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BoardSource {
    id: i64,
    created_at: i64,
    document_id: Option<String>,
    content_id: Option<i64>,
    project_item_type: Option<String>,
}

fn source(conn: &Connection, query: SourceQuery) -> Result<Option<BoardSource>, String> {
    let (kind, id, target) = match query {
        SourceQuery::Local { kind, id } => (kind, Some(id), None),
        SourceQuery::Reference { target } => (target.kind.clone(), None, Some(target)),
    };
    let tables: std::collections::BTreeMap<String, String> = serde_json::from_str(include_str!(
        "../../../../../packages/db-schema/content-entity-tables.json"
    ))
    .map_err(db)?;
    let table = tables.get(&kind).ok_or("白板引用类型无效")?;
    let document=match kind.as_str(){
        "whiteboard"=>"t.document_id",
        "whiteboard-content"=>"(SELECT document_id FROM whiteboard_document_pages WHERE content_id=t.id AND content_created_at=t.create_time AND visible=1)",
        _=>"NULL",
    };
    let content = match kind.as_str() {
        "card" | "article" | "project-item" | "diary-moment" => "t.content_id",
        _ => "NULL",
    };
    let item_type = if kind == "project-item" {
        "t.project_item_type"
    } else {
        "NULL"
    };
    conn.query_row(&format!("SELECT t.id,t.create_time,{document},{content},{item_type} FROM {table} t
        WHERE t.id=coalesce(?1,(SELECT e.local_id FROM entity_identities e JOIN library_identity l ON l.id=1 WHERE l.source_id=?2 AND e.entity_kind=?3 AND e.entity_id=?4 AND e.retired_at IS NULL))
        AND (?1 IS NOT NULL OR t.create_time=(SELECT created_at FROM entity_identities WHERE entity_kind=?3 AND entity_id=?4 AND retired_at IS NULL))"),
        params![id,target.as_ref().map(|r|r.source_id.as_str()),kind,target.as_ref().map(|r|r.entity_id.as_str())],
        |r|Ok(BoardSource{id:r.get(0)?,created_at:r.get(1)?,document_id:r.get(2)?,content_id:r.get(3)?,project_item_type:r.get(4)?})).optional().map_err(db)
}

#[tauri::command]
pub async fn whiteboard_source(
    app: AppHandle,
    context: DatabaseCommandContext,
    query: SourceQuery,
) -> Result<Option<BoardSource>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let conn = open_scoped_database(&app, Some(&context))?;
        source(&conn, query)
    })
    .await
    .map_err(db)?
}

#[tauri::command]
pub async fn whiteboard_list(
    app: AppHandle,
    context: DatabaseCommandContext,
    previews: bool,
) -> Result<Vec<BoardEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let conn = open_scoped_database(&app, Some(&context))?;
        let tx = conn.unchecked_transaction().map_err(db)?;
        let entries = catalog(&tx, previews)?;
        tx.commit().map_err(db)?;
        Ok(entries)
    })
    .await
    .map_err(db)?
}

#[tauri::command]
pub async fn whiteboard_open(
    app: AppHandle,
    context: DatabaseCommandContext,
    target: Target,
    known: Option<KnownBoard>,
) -> Result<Option<OpenBoard>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let conn = open_scoped_database(&app, Some(&context))?;
        open(&conn, target, known.as_ref())
    })
    .await
    .map_err(db)?
}

// 表单、文件选择器和删除确认可能跨过远端安装。同号的新记录不能承接旧操作。
#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryTarget {
    board_id: i64,
    document_id: Option<String>,
    created: i64,
    modified: i64,
    revision_hash: Option<String>,
}

impl DirectoryTarget {
    fn check(&self, conn: &Connection) -> Result<(), String> {
        let valid: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM white_boards b
              LEFT JOIN whiteboard_documents d ON d.board_id=b.id
              WHERE b.id=?1 AND b.create_time=?2 AND b.update_time=?3 AND b.document_id IS ?4
              AND ((?4 IS NULL AND d.document_id IS NULL) OR
                (d.document_id=?4 AND d.board_created_at=b.create_time AND d.revision_hash=?5
                AND EXISTS(SELECT 1 FROM library_identity WHERE id=1 AND source_id=d.source_id AND baseline_id=d.baseline_id))))",
            params![self.board_id,self.created,self.modified,self.document_id,self.revision_hash],
            |row| row.get(0)
        ).map_err(db)?;
        if !valid {
            return Err("WHITEBOARD_CHANGED".into());
        }
        Ok(())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateBoardMeta {
    target: DirectoryTarget,
    description: Option<String>,
    tags: Option<Vec<String>>,
    snapshot: Option<String>,
}

fn write_info(
    conn: &Connection,
    board_id: i64,
    description: Option<&str>,
    tags: Option<&[String]>,
    snapshot: Option<&str>,
    now: i64,
) -> Result<(), String> {
    if let Some(reference) = snapshot.filter(|s| !s.is_empty()) {
        if !reference.starts_with("tau-resource:") {
            return Err("封面原件无效".into());
        }
        crate::library_resources::check_managed_reference(conn, reference)?;
    }
    let tags = tags
        .map(|list| serde_json::to_string(&normalize_tags(list)))
        .transpose()
        .map_err(db)?;
    conn.execute(
        "UPDATE white_boards SET description=coalesce(?1,description), tags=coalesce(?2,tags),
          cover_ref=coalesce(?3,cover_ref),
          imported_cover_ref=CASE WHEN ?3 IS NULL THEN imported_cover_ref END,
          update_time=max(update_time+1,?4) WHERE id=?5",
        params![description.map(str::trim), tags, snapshot, now, board_id],
    )
    .map_err(db)?;
    write_operation(conn, "whiteboard", "update", board_id, now)
}

fn update_meta(conn: &Connection, input: UpdateBoardMeta) -> Result<(), String> {
    let tx = super::capture::transaction_with_behavior(conn, TransactionBehavior::Immediate)
        .map_err(db)?;
    input.target.check(&tx)?;
    write_info(
        &tx,
        input.target.board_id,
        input.description.as_deref(),
        input.tags.as_deref(),
        input.snapshot.as_deref(),
        now_millis(),
    )?;
    tx.commit().map_err(db)?;
    Ok(())
}

fn references(conn: &Connection, board_id: i64) -> Result<Vec<String>, String> {
    let mut stmt = conn
        .prepare("SELECT projects FROM project_item WHERE ref_type='white-board' AND ref_id=?")
        .map_err(db)?;
    let project_id_lists: Vec<Option<String>> = stmt
        .query_map([board_id], |r| r.get(0))
        .map_err(db)?
        .collect::<Result<_, _>>()
        .map_err(db)?;
    let mut project_ids = BTreeSet::new();
    for raw in project_id_lists.into_iter().flatten() {
        if !raw.trim().is_empty() {
            project_ids.extend(serde_json::from_str::<Vec<i64>>(&raw).map_err(db)?);
        }
    }
    let mut titles = Vec::new();
    let mut title_stmt = conn
        .prepare("SELECT title FROM project WHERE id=?")
        .map_err(db)?;
    for pid in project_ids {
        if let Some(title) = title_stmt
            .query_row([pid], |r| r.get::<_, String>(0))
            .optional()
            .map_err(db)?
        {
            titles.push(if title.trim().is_empty() {
                format!("#{pid}")
            } else {
                title
            });
        }
    }
    Ok(titles)
}

fn delete_board(
    conn: &Connection,
    target: &DirectoryTarget,
    confirmed: &[String],
) -> Result<(), String> {
    let tx = super::capture::transaction_with_behavior(conn, TransactionBehavior::Immediate)
        .map_err(db)?;
    target.check(&tx)?;
    let board_id = target.board_id;
    if references(&tx, board_id)? != confirmed {
        return Err("WHITEBOARD_CHANGED".into());
    }
    let raw: Option<String> = tx
        .query_row(
            "SELECT white_board_content_ids FROM white_boards WHERE id=?",
            [board_id],
            |row| row.get(0),
        )
        .map_err(db)?;
    let ids: Vec<i64> = serde_json::from_str(raw.as_deref().unwrap_or("[]")).map_err(db)?;
    let mut all_pages = BTreeSet::new();
    if let Some(doc_id) = &target.document_id {
        // 只有对应文档的槽位可释放。过时的列表或被复用的本地编号不能扣减其它白板的引用。
        let mut visible = Vec::new();
        let mut stmt = tx.prepare("SELECT p.content_id,p.visible,c.id
            FROM whiteboard_document_pages p LEFT JOIN white_board_contents c
            ON c.id=p.content_id AND c.create_time=p.content_created_at AND c.page_key=json_array(p.document_id,p.page_id)
            WHERE p.document_id=? ORDER BY p.page_index").map_err(db)?;
        let mut rows = stmt.query([doc_id]).map_err(db)?;
        while let Some(row) = rows.next().map_err(db)? {
            let id: i64 = row.get(0).map_err(db)?;
            if row.get::<_, Option<i64>>(2).map_err(db)? != Some(id) {
                return Err("白板页身份不匹配".into());
            }
            if row.get::<_, bool>(1).map_err(db)? {
                visible.push(id)
            }
            all_pages.insert(id);
        }
        if visible.is_empty() || visible != ids {
            return Err("白板目录与页面不一致".into());
        }
        tx.execute("UPDATE whiteboard_documents SET board_id=NULL, board_created_at=NULL WHERE document_id=? AND board_id=?",params![doc_id,board_id]).map_err(db)?;
    } else {
        all_pages.extend(ids);
    }
    let now = now_millis();
    for content_id in all_pages {
        let changed = tx.execute(
            "UPDATE white_board_contents SET ref_count=ref_count-1 WHERE id=? AND ref_count>0 AND (? IS NOT NULL OR page_key IS NULL)",
            params![content_id,target.document_id],
        ).map_err(db)?;
        if changed != 1 {
            return Err("白板页引用已变化".into());
        }
        tx.execute(
            "INSERT OR IGNORE INTO white_board_content_pending_releases(content_id, released_at)
            SELECT id,?2 FROM white_board_contents WHERE id=?1 AND ref_count=0",
            params![content_id, now],
        )
        .map_err(db)?;
    }
    tx.execute(
        "UPDATE project_item SET ref_type='', ref_id=0 WHERE ref_type='white-board' AND ref_id=?",
        [board_id],
    )
    .map_err(db)?;
    tx.execute("DELETE FROM white_boards WHERE id=?", [board_id])
        .map_err(db)?;
    write_operation(&tx, "whiteboard", "delete", board_id, now)?;
    tx.commit().map_err(db)?;
    Ok(())
}

#[derive(Deserialize)]
struct SaveRequest {
    context: DatabaseCommandContext,
    payload: WriteBoard,
}

fn decode_save(body: tauri::ipc::InvokeBody) -> Result<SaveRequest, String> {
    match body {
        tauri::ipc::InvokeBody::Raw(bytes) => serde_json::from_slice(&bytes).map_err(db),
        tauri::ipc::InvokeBody::Json(value) => serde_json::from_value(value).map_err(db),
    }
}

#[tauri::command]
pub async fn whiteboard_save(
    app: AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<Version, String> {
    let body = request.body().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let SaveRequest { context, payload } = decode_save(body)?;
        let conn = open_scoped_database(&app, Some(&context))?;
        save(&conn, payload)
    })
    .await
    .map_err(db)?
}

#[tauri::command]
pub async fn whiteboard_update_meta(
    app: AppHandle,
    context: DatabaseCommandContext,
    payload: UpdateBoardMeta,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let conn = open_scoped_database(&app, Some(&context))?;
        update_meta(&conn, payload)
    })
    .await
    .map_err(db)?
}

#[tauri::command]
pub async fn whiteboard_references(
    app: AppHandle,
    context: DatabaseCommandContext,
    target: DirectoryTarget,
) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let conn = open_scoped_database(&app, Some(&context))?;
        target.check(&conn)?;
        references(&conn, target.board_id)
    })
    .await
    .map_err(db)?
}

#[tauri::command]
pub async fn whiteboard_delete(
    app: AppHandle,
    context: DatabaseCommandContext,
    target: DirectoryTarget,
    confirmed: Vec<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let conn = open_scoped_database(&app, Some(&context))?;
        delete_board(&conn, &target, &confirmed)
    })
    .await
    .map_err(db)?
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn binary_and_json_saves_keep_the_same_scope_and_page_content() {
        use tauri::ipc::InvokeBody;
        let request = serde_json::json!({
            "context": { "database": "隔离库", "generation": "g", "version": 1 },
            "payload": { "documentId": "a", "title": "试写", "state": STANDARD.encode([0, 255]),
                "snapshot": "{}", "contracts": "{}",
                "pages": [{ "pageId": "p", "index": 0, "title": "第一页", "data": r#"{"title":"笔迹"}"# }] }
        });
        let bytes = serde_json::to_vec(&request).unwrap();
        let binary = decode_save(InvokeBody::Raw(bytes.clone())).unwrap();
        let json = decode_save(InvokeBody::Json(request)).unwrap();
        assert_eq!(binary.context.database, json.context.database);
        assert_eq!(binary.context.generation, json.context.generation);
        assert_eq!(binary.payload.document_id, json.payload.document_id);
        assert_eq!(binary.payload.pages[0].data, json.payload.pages[0].data);
        assert_eq!(STANDARD.decode(binary.payload.state).unwrap(), [0, 255]);
        assert!(decode_save(InvokeBody::Raw(bytes[..bytes.len() - 1].to_vec())).is_err());
    }

    #[test]
    fn stale_or_interrupted_write_preserves_page_and_checkpoint() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(include_str!(
            "../../../../../packages/db-schema/schema/main.sql"
        ))
        .unwrap();
        let document_id = uuid::Uuid::new_v4().to_string();
        // 此处只核对受管事务和回执。文档字节由共享模型编解码。
        let write = |previous: Option<Version>, value: &str| WriteBoard {
            document_id: document_id.clone(),
            previous,
            directory_target: None,
            title: "笔记".into(),
            description: None,
            tags: None,
            state: STANDARD.encode(value),
            contracts: "{}".into(),
            snapshot: "{}".into(),
            additions: Default::default(),
            relations: Vec::new(),
            pages: vec![Page {
                page_id: "a".into(),
                title: "一".into(),
                index: 0,
                data: format!(r#"{{"test":"{value}"}}"#),
            }],
        };
        let initial = save(&conn, write(None, "initial")).unwrap();
        let updated = save(&conn, write(Some(initial.clone()), "new")).unwrap();
        assert_eq!(
            save(&conn, write(Some(initial.clone()), "new")).unwrap(),
            updated
        );
        assert!(save(&conn, write(Some(initial), "late")).is_err());
        conn.execute(
            "UPDATE whiteboard_documents SET state=? WHERE document_id=?",
            params![b"broken", document_id],
        )
        .unwrap();
        assert!(save(&conn, write(Some(updated.clone()), "new")).is_err());
        assert!(save(&conn, write(Some(updated.clone()), "replacement")).is_err());
        conn.execute(
            "UPDATE whiteboard_documents SET state=? WHERE document_id=?",
            params![b"new", document_id],
        )
        .unwrap();
        let opened = open(
            &conn,
            Target::Document {
                id: document_id.clone(),
            },
            None,
        )
        .unwrap()
        .unwrap();
        let mut known = KnownBoard {
            version: opened.version.clone(),
            resources: opened.resources.clone(),
            standalone: opened.standalone,
        };
        let refresh = |k: &KnownBoard| {
            open(
                &conn,
                Target::Document {
                    id: document_id.clone(),
                },
                Some(k),
            )
            .unwrap()
        };
        assert!(refresh(&known).is_none());
        known.resources.push(' ');
        assert_eq!(refresh(&known).unwrap().state, opened.state);
        let entity:String=conn.query_row("SELECT entity_id FROM entity_identities WHERE entity_kind='whiteboard-content' AND local_id=?",[opened.content_id],|r|r.get(0)).unwrap();
        assert!(open(
            &conn,
            Target::Reference {
                source: "unrelated".into(),
                entity: entity.clone()
            },
            None
        )
        .is_err());
        let target = Target::Reference {
            source: updated.source_id.clone(),
            entity,
        };
        conn.execute_batch("CREATE TEMP TRIGGER reject_checkpoint BEFORE UPDATE ON whiteboard_documents BEGIN SELECT RAISE(ABORT,'stop after page update'); END;").unwrap();
        let directory = catalog(&conn, true).unwrap().remove(0);
        let mut interrupted = write(Some(updated.clone()), "partial");
        interrupted.directory_target = Some(DirectoryTarget {
            board_id: directory.board_id,
            document_id: directory.document_id,
            created: directory.created,
            modified: directory.modified,
            revision_hash: directory.revision_hash,
        });
        interrupted.title = "改名".into();
        interrupted.tags = Some(vec!["新标签".into()]);
        interrupted.pages.push(Page {
            page_id: "b".into(),
            title: "二".into(),
            index: 1,
            data: "{}".into(),
        });
        assert!(save(&conn, interrupted).is_err());
        let count: i64 = conn
            .query_row("SELECT count(*) FROM white_board_contents", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(count, 1);
        let rolled_back = catalog(&conn, false).unwrap().remove(0);
        assert_eq!(rolled_back.title, "笔记");
        assert!(rolled_back.tags.is_empty());
        let after = open(&conn, target, None).unwrap().unwrap();
        assert_eq!(after.version, updated);
        assert_eq!(STANDARD.decode(after.state).unwrap(), b"new");
        let marker: String = conn
            .query_row(
                "SELECT json_extract(data,'$.test') FROM white_board_contents WHERE id=?",
                [opened.content_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(marker, "new");
        conn.execute_batch("DROP TRIGGER reject_checkpoint")
            .unwrap();

        // 撤销增页后仍有其他设备持有原页面引用。重做不能换一个本机内容号。
        let page_write = |version: Version, value: &str, index: i64| {
            let mut input = write(Some(version), value);
            input.pages.push(Page {
                page_id: "b".into(),
                title: value.into(),
                index,
                data: "{}".into(),
            });
            save(&conn, input)
        };
        let added = page_write(updated, "added", 1).unwrap();
        let page = || {
            conn.query_row(
                "SELECT content_id FROM whiteboard_document_pages WHERE page_id='b'",
                [],
                |r| r.get::<_, i64>(0),
            )
            .unwrap()
        };
        let id = page();
        let hidden = page_write(added, "undo", -1).unwrap();
        assert!(open(&conn, Target::Page { id }, None).is_err());
        assert!(page_write(hidden.clone(), "bad index", 0).is_err());
        page_write(hidden, "restored", 1).unwrap();
        assert_eq!(page(), id);
        assert_eq!(
            open(&conn, Target::Page { id }, None)
                .unwrap()
                .unwrap()
                .page_id,
            "b"
        );
    }

    #[test]
    fn late_cover_import_preserves_explicit_removal_and_does_not_rewrite_the_board() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(include_str!(
            "../../../../../packages/db-schema/schema/main.sql"
        ))
        .unwrap();
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir(&root).unwrap();
        let file = root.join("cover");
        std::fs::write(&file, b"cover image").unwrap();
        let manifest =
            crate::replica_resource_files::import(&root.join("library"), &file, &|| Ok(()))
                .unwrap();
        std::fs::remove_dir_all(root).unwrap();
        let reference = format!("tau-resource:{}", manifest.root_hash);
        conn.execute(
            "INSERT INTO white_boards(id,create_time,update_time,snapshot) VALUES(1,1,7,?)",
            [&reference],
        )
        .unwrap();
        import_legacy_covers(&conn).unwrap();
        let imported = || {
            conn.query_row(
                "SELECT imported_cover_ref FROM white_boards WHERE id=1",
                [],
                |row| row.get::<_, Option<String>>(0),
            )
            .unwrap()
        };
        assert_eq!(imported(), None);
        conn.execute(
            "INSERT INTO resource_blobs(id,manifest) VALUES(?1,?2)",
            params![
                manifest.root_hash,
                serde_json::to_string(&manifest).unwrap()
            ],
        )
        .unwrap();
        import_legacy_covers(&conn).unwrap();
        assert_eq!(imported().as_deref(), Some(reference.as_str()));
        let version = conn.total_changes();
        import_legacy_covers(&conn).unwrap();
        assert_eq!(conn.total_changes(), version);
        assert_eq!(catalog(&conn, true).unwrap()[0].modified, 7);
        conn.execute(
            "UPDATE white_boards SET cover_ref='https://img.example.org/cover.webp'",
            [],
        )
        .unwrap();
        assert_eq!(
            catalog(&conn, true).unwrap()[0].snapshot,
            "https://img.example.org/cover.webp"
        );
        write_info(&conn, 1, None, None, Some(""), 8).unwrap();
        import_legacy_covers(&conn).unwrap();
        assert_eq!(catalog(&conn, true).unwrap()[0].snapshot, "");
        write_info(&conn, 1, None, None, Some(&reference), 9).unwrap();
        assert_eq!(catalog(&conn, true).unwrap()[0].snapshot, reference);
        assert_eq!(catalog(&conn, false).unwrap()[0].snapshot, "");
    }

    #[test]
    fn catalog_update_meta_references_and_delete_preserve_contracts() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(include_str!(
            "../../../../../packages/db-schema/schema/main.sql"
        ))
        .unwrap();
        let document_id = uuid::Uuid::new_v4().to_string();
        let page_data = r#"{
            "presentationSequences": [{"id":"s1"}],
            "children": [
                {"id":"img1","type":"image","src":"data:image/png;base64,huge","url":"https://x"},
                {"id":"ink1","type":"host.whiteboard.ink-block","data":{"s/k1":"[1,10,20,30,40,0,0,0,0]","s/k2":"[1,50,60,20,10,0,0,0,0]","e/k2/remove-1":"1","s/k3":"[1,0,0,10,10,0,0,0,0]","e/k3/geometry":"{\"x\":100,\"y\":200,\"width\":40,\"height\":50,\"rotation\":0}"}}
            ]
        }"#;
        save(
            &conn,
            WriteBoard {
                document_id: document_id.clone(),
                previous: None,
                directory_target: None,
                title: "架构图".into(),
                description: Some("初始简介".into()),
                tags: Some(vec![" 架构 ".into(), "架构".into(), "".into()]),
                state: STANDARD.encode("doc-v1"),
                contracts: "{}".into(),
                snapshot: "{}".into(),
                additions: Default::default(),
                relations: Vec::new(),
                pages: vec![Page {
                    page_id: "p1".into(),
                    title: "总览".into(),
                    index: 0,
                    data: page_data.into(),
                }],
            },
        )
        .unwrap();

        let listed = catalog(&conn, true).unwrap();
        assert_eq!(listed.len(), 1);
        let entry = &listed[0];
        assert_eq!(entry.title, "架构图");
        assert_eq!(entry.description, "初始简介");
        assert_eq!(entry.tags, vec!["架构".to_owned()]);
        assert_eq!(entry.pages.len(), 1);
        assert_eq!(entry.pages[0].element_count, 3);
        assert_eq!(entry.pages[0].sequences, 1);
        let first_el = &entry.pages[0].elements.as_array().unwrap()[0];
        assert!(first_el.get("src").is_none() && first_el.get("url").is_none());
        let ink_data = entry.pages[0].elements.as_array().unwrap()[1]
            .get("data")
            .unwrap();
        assert!(ink_data.get("s/k1").is_none());
        assert_eq!(ink_data.get("strokeCount").unwrap().as_i64(), Some(2));
        assert_eq!(
            ink_data.get("inkBounds").unwrap(),
            &serde_json::json!([10, 20, 40, 60, 100, 200, 140, 250])
        );

        let identity = |b: &BoardEntry| DirectoryTarget {
            board_id: b.board_id,
            document_id: b.document_id.clone(),
            created: b.created,
            modified: b.modified,
            revision_hash: b.revision_hash.clone(),
        };
        // 元数据通道不接受标题写入，必须走白板文档的版本校验。
        assert!(serde_json::from_value::<UpdateBoardMeta>(serde_json::json!({
            "target":{"boardId":entry.board_id,"documentId":document_id,"created":entry.created,"modified":entry.modified,"revisionHash":entry.revision_hash},
            "title":"非法改名"
        })).is_err());
        let mut stale = identity(entry);
        stale.document_id = Some(uuid::Uuid::new_v4().to_string());
        assert!(delete_board(&conn, &stale, &[]).is_err());
        assert!(update_meta(
            &conn,
            UpdateBoardMeta {
                target: stale,
                description: Some("误改".into()),
                tags: None,
                snapshot: None
            }
        )
        .is_err());
        conn.execute(
            "UPDATE white_boards SET snapshot='existing-cover' WHERE id=?",
            [entry.board_id],
        )
        .unwrap();
        update_meta(
            &conn,
            UpdateBoardMeta {
                target: identity(entry),
                description: Some("更新简介".into()),
                tags: Some(vec!["架构".into(), "评审".into()]),
                snapshot: None,
            },
        )
        .unwrap();
        assert!(identity(entry).check(&conn).is_err());
        let after_meta = &catalog(&conn, true).unwrap()[0];
        assert_eq!(after_meta.description, "更新简介");
        assert_eq!(after_meta.tags, vec!["架构", "评审"]);
        assert_eq!(after_meta.snapshot, "existing-cover");

        // 关联项目引用核验与删除解绑
        conn.execute(
            "INSERT INTO project(id,create_time,update_time,title,desc,children) VALUES(7,1,1,'同步项目','','[]')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO project_item(create_time,update_time,title,projects,ref_type,ref_id) VALUES(1,1,'关联节点','[7]','white-board',?)",
            [entry.board_id],
        )
        .unwrap();
        assert_eq!(references(&conn, entry.board_id).unwrap(), vec!["同步项目"]);

        let target = identity(after_meta);
        assert!(delete_board(&conn, &target, &[]).is_err());
        conn.execute(
            "UPDATE white_boards SET white_board_content_ids='[98765]' WHERE id=?",
            [entry.board_id],
        )
        .unwrap();
        let refs = vec!["同步项目".to_owned()];
        assert!(delete_board(&conn, &target, &refs).is_err());
        conn.execute(
            "UPDATE white_boards SET white_board_content_ids=? WHERE id=?",
            params![format!("[{}]", entry.pages[0].content_id), entry.board_id],
        )
        .unwrap();
        delete_board(&conn, &target, &refs).unwrap();
        assert!(catalog(&conn, true).unwrap().is_empty());
        let detached: Option<i64> = conn
            .query_row(
                "SELECT board_id FROM whiteboard_documents WHERE document_id=?",
                [&document_id],
                |r| r.get(0),
            )
            .unwrap();
        assert!(detached.is_none());
        let pending_count: i64 = conn
            .query_row(
                "SELECT count(*) FROM white_board_content_pending_releases WHERE content_id=?",
                [entry.pages[0].content_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(pending_count, 1);
        assert!(references(&conn, entry.board_id).unwrap().is_empty());
    }
}
