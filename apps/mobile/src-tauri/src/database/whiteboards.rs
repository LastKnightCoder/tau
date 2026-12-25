use super::common::{now_millis, open_scoped_database, DatabaseCommandContext};
use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::AppHandle;

fn db(error: impl std::fmt::Display) -> String {
    super::common::db_err("WHITEBOARD_DATABASE", "白板读写失败", error)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BoardEntry {
    board_id: i64,
    document_id: Option<String>,
    title: String,
    pages: i64,
    updated: i64,
}

fn catalog(conn: &Connection) -> Result<Vec<BoardEntry>, String> {
    let mut statement = conn
        .prepare(
            "SELECT b.id, b.document_id, coalesce(b.title,''), count(p.page_id), b.update_time
         FROM white_boards b LEFT JOIN whiteboard_document_pages p
           ON b.document_id=p.document_id AND p.visible=1
         GROUP BY b.id ORDER BY b.update_time DESC,b.id DESC",
        )
        .map_err(db)?;
    let rows = statement
        .query_map([], |r| {
            Ok(BoardEntry {
                board_id: r.get(0)?,
                document_id: r.get(1)?,
                title: r.get(2)?,
                pages: r.get(3)?,
                updated: r.get(4)?,
            })
        })
        .map_err(db)?;
    rows.collect::<Result<_, _>>().map_err(db)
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

fn open(conn: &Connection, target: Target) -> Result<OpenBoard, String> {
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
    if version.hash != format!("{:x}", Sha256::digest(&state)) {
        return Err("白板检查点不完整".into());
    }
    Ok(OpenBoard {
        version,
        page_id,
        content_id,
        state: STANDARD.encode(state),
        resources,
        legacy_digests,
        standalone,
    })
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
    title: String,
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
        tx.execute("UPDATE whiteboard_documents SET state=?,revision=revision+1,revision_hash=?,contracts=?,snapshot=?,update_time=? WHERE document_id=?",
            params![bytes,hash,input.contracts,input.snapshot,now,id]).map_err(db)?;
    } else {
        if current.is_some() || input.pages.is_empty() || uuid::Uuid::parse_str(id).is_err() {
            return Err("新白板身份无效".into());
        }
        super::ensure_source(&tx, now)?.ok_or("未建立资料库来源")?;
        tx.execute("INSERT INTO white_boards(create_time,update_time,tags,title,description,snapshot,white_board_content_ids,document_id)
                   VALUES(?1,?1,'[]',?2,'','','[]',?3)",params![now,input.title,id]).map_err(db)?;
        let board = tx.last_insert_rowid();
        tx.execute("INSERT INTO whiteboard_documents(document_id,source_id,baseline_id,epoch,board_id,board_created_at,revision,
            revision_hash,creation_hash,state,contracts,snapshot,create_time,update_time)
            SELECT ?1,source_id,baseline_id,0,?2,?3,0,?4,?4,?5,?6,?7,?3,?3 FROM library_identity WHERE id=1",
            params![id,board,now,hash,bytes,input.contracts,input.snapshot]).map_err(db)?;
        project_pages(&tx, &input, now)?;
        merge_resources(&tx, &input)?;
        project_relations(&tx, &input, now)?;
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
) -> Result<Vec<BoardEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let conn = open_scoped_database(&app, Some(&context))?;
        catalog(&conn)
    })
    .await
    .map_err(db)?
}

#[tauri::command]
pub async fn whiteboard_open(
    app: AppHandle,
    context: DatabaseCommandContext,
    target: Target,
) -> Result<OpenBoard, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let conn = open_scoped_database(&app, Some(&context))?;
        open(&conn, target)
    })
    .await
    .map_err(db)?
}

#[tauri::command]
pub async fn whiteboard_save(
    app: AppHandle,
    context: DatabaseCommandContext,
    payload: WriteBoard,
) -> Result<Version, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let conn = open_scoped_database(&app, Some(&context))?;
        save(&conn, payload)
    })
    .await
    .map_err(db)?
}
#[cfg(test)]
mod tests {
    use super::*;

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
            title: "笔记".into(),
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
        )
        .unwrap();
        let entity:String=conn.query_row("SELECT entity_id FROM entity_identities WHERE entity_kind='whiteboard-content' AND local_id=?",[opened.content_id],|r|r.get(0)).unwrap();
        assert!(open(
            &conn,
            Target::Reference {
                source: "unrelated".into(),
                entity: entity.clone()
            }
        )
        .is_err());
        let target = Target::Reference {
            source: updated.source_id.clone(),
            entity,
        };
        conn.execute_batch("CREATE TEMP TRIGGER reject_checkpoint BEFORE UPDATE ON whiteboard_documents BEGIN SELECT RAISE(ABORT,'stop after page update'); END;").unwrap();
        let mut interrupted = write(Some(updated.clone()), "partial");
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
        let after = open(&conn, target).unwrap();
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
        assert!(open(&conn, Target::Page { id }).is_err());
        assert!(page_write(hidden.clone(), "bad index", 0).is_err());
        page_write(hidden, "restored", 1).unwrap();
        assert_eq!(page(), id);
        assert_eq!(open(&conn, Target::Page { id }).unwrap().page_id, "b");
    }
}
