import type { ResourceAlias } from "@tau/collaboration/replication";
import type Database from "better-sqlite3";
import * as Y from "yjs";
import {
  whiteboardRelationKey,
  WhiteboardModel,
  type WhiteboardEntityRelation,
} from "@tau/collaboration";
import { ContentIdentityTable } from "./entity-identities";
import type {
  WhiteboardDocumentIdentity,
  JournalDocument,
  WhiteboardCheckpoint,
} from "./whiteboard-types";
import { bytesHash as stateHash } from "../transport";
import { Buffer } from "../bytes";
import { prepareProjection, type PreparedProjection } from "./whiteboard-snapshot";

/** 已核验的会话检查点可逐字节对照，冷读仍须重新计算摘要。 */
export function matchesCheckpoint(
  state: Uint8Array,
  hash: string,
  verified?: Pick<JournalDocument, "hash" | "state">
) {
  return verified && hash === verified.hash
    ? Buffer.from(state.buffer, state.byteOffset, state.byteLength).equals(verified.state)
    : stateHash(state) === hash;
}

export interface StoredWhiteboardDocument extends WhiteboardDocumentIdentity {
  revision: number;
  hash: string;
  creationHash: string;
  state: Uint8Array;
  boardId: number | null;
}
interface StoredRow {
  document_id: string;
  source_id: string;
  baseline_id: string;
  epoch: number;
  revision: number;
  revision_hash: string;
  creation_hash: string;
  state: Buffer;
  board_id: number | null;
  board_created_at: number | null;
}
const readDocument =
  "SELECT document_id,source_id,baseline_id,epoch,revision,revision_hash,creation_hash,state,board_id,board_created_at FROM whiteboard_documents WHERE document_id=?";
const parse = (databaseName: string, row: StoredRow): StoredWhiteboardDocument => ({
  databaseName,
  documentId: row.document_id,
  sourceId: row.source_id,
  baselineId: row.baseline_id,
  epoch: row.epoch,
  revision: row.revision,
  hash: row.revision_hash,
  creationHash: row.creation_hash,
  state: new Uint8Array(row.state.buffer, row.state.byteOffset, row.state.byteLength),
  boardId: row.board_id,
});

/** 主库投影及关系账只在一个同步事务内提交，日志库的完成标记由调用方随后推进。 */
export type WhiteboardRelationCounter = (
  db: Database.Database,
  kind: "whiteboard-content" | "data-table",
  id: number,
  delta: number
) => void;
export class WhiteboardDocumentRepository {
  constructor(
    readonly db: Database.Database,
    readonly databaseName: string,
    private readonly counts?: WhiteboardRelationCounter
  ) {}
  read(
    documentId: string,
    verified?: Pick<JournalDocument, "hash" | "state">
  ): StoredWhiteboardDocument | null {
    const row = this.db.prepare(readDocument).get(documentId) as StoredRow | undefined;
    if (!row) return null;
    this.assertIdentity(row);
    if (!matchesCheckpoint(row.state, row.revision_hash, verified))
      throw new Error("白板检查点摘要损坏");
    return parse(this.databaseName, row);
  }
  private assertIdentity(
    row: Pick<StoredRow, "source_id" | "baseline_id" | "board_id" | "board_created_at">
  ): void {
    const identity = ContentIdentityTable.library(this.db);
    if (!identity || identity.sourceId !== row.source_id || identity.baselineId !== row.baseline_id)
      throw new Error("白板资料库基线已变化，旧材料须先保全");
    if (row.board_id !== null) {
      const board = this.db
        .prepare("SELECT create_time FROM white_boards WHERE id=?")
        .get(row.board_id) as { create_time: number } | undefined;
      if (board?.create_time !== row.board_created_at) throw new Error("白板拥有者已变化");
    }
  }
  /** 会话自愈前只读页面映射与拥有者，损坏的摘要由修复流程处理。 */
  documentIdForOpen(contentId: number): string | undefined {
    const row = this.db
      .prepare(`
      SELECT p.document_id,p.content_created_at,c.create_time,d.source_id,d.baseline_id,d.board_id,d.board_created_at
      FROM whiteboard_document_pages p JOIN white_board_contents c ON c.id=p.content_id
      LEFT JOIN whiteboard_documents d ON d.document_id=p.document_id WHERE p.content_id=?
    `)
      .get(contentId) as
      | (Pick<
          StoredRow,
          "document_id" | "source_id" | "baseline_id" | "board_id" | "board_created_at"
        > & { content_created_at: number; create_time: number })
      | undefined;
    if (!row) return;
    if (row.content_created_at !== row.create_time) throw new Error("白板页面身份已变化");
    this.assertIdentity(row);
    return row.document_id;
  }
  byPage(contentId: number): { document: StoredWhiteboardDocument; pageId: string } | null {
    const row = this.db
      .prepare(
        "SELECT p.document_id,p.page_id,p.content_created_at,c.create_time FROM whiteboard_document_pages p JOIN white_board_contents c ON c.id=p.content_id WHERE p.content_id=?"
      )
      .get(contentId) as
      | { document_id: string; page_id: string; content_created_at: number; create_time: number }
      | undefined;
    if (!row) return null;
    if (row.content_created_at !== row.create_time) throw new Error("白板页面身份已变化");
    const document = this.read(row.document_id);
    if (!document) throw new Error(`白板文档读取失败：${row.document_id}`);
    return { document, pageId: row.page_id };
  }
  /** 按标题检索整块白板（关键词为空时按最近更新），跳过 excluded 中的文档。 */
  shareCandidates(keyword: string, excluded: string[], limit: number) {
    const pattern = `%${keyword.replace(/[\\%_]/g, char => `\\${char}`)}%`;
    return (
      this.db
        .prepare(
          `SELECT b.id AS boardId, coalesce(b.title,'') AS title, d.document_id AS documentId,
            (SELECT p.content_id FROM whiteboard_document_pages p
              WHERE p.document_id=d.document_id AND p.visible=1 ORDER BY p.page_index LIMIT 1) AS contentId,
            (SELECT count(*) FROM whiteboard_document_pages p
              WHERE p.document_id=d.document_id AND p.visible=1) AS pages
          FROM whiteboard_documents d JOIN white_boards b ON b.id=d.board_id
          WHERE coalesce(b.title,'') LIKE ? ESCAPE '\\'
            AND d.document_id NOT IN (SELECT value FROM json_each(?))
          ORDER BY b.update_time DESC LIMIT ?`
        )
        .all(pattern, JSON.stringify(excluded), limit) as {
        boardId: number;
        title: string;
        documentId: string;
        contentId: number | null;
        pages: number;
      }[]
    ).filter((row): row is typeof row & { contentId: number } => row.contentId !== null);
  }
  create(
    documentId: string,
    model: WhiteboardModel,
    owner: "board" | "standalone",
    resources: Readonly<Record<string, ResourceAlias>> = {}
  ): StoredWhiteboardDocument {
    const existing = this.read(documentId);
    const state = Y.encodeStateAsUpdate(model.doc),
      hash = stateHash(state);
    if (existing) {
      if (
        existing.creationHash !== hash ||
        (existing.boardId === null) !== (owner === "standalone")
      )
        throw new Error("创建身份已存在，不能覆盖");
      return existing;
    }
    const library = ContentIdentityTable.library(this.db);
    if (!library) throw new Error("资料库尚未建立来源基线，不能隐式转换旧库");
    const identity = {
      databaseName: this.databaseName,
      documentId,
      sourceId: library.sourceId,
      baselineId: library.baselineId,
      epoch: 0,
    };
    const prepared = prepareProjection(identity, model, 0, state);
    if (!prepared.pages.some(page => page.index >= 0)) throw new Error("白板至少需要一页");
    return this.db.transaction(() => {
      const now = Date.now();
      let boardId: number | null = null;
      if (owner === "board")
        boardId = Number(
          this.db
            .prepare(
              "INSERT INTO white_boards(create_time,update_time,tags,title,description,snapshot,white_board_content_ids,document_id) VALUES(?,?,'[]',?,'','','[]',?)"
            )
            .run(now, now, prepared.title, documentId).lastInsertRowid
        );
      this.db
        .prepare("INSERT INTO whiteboard_documents VALUES(?,?,?,?,?,?,0,?,?,?,?,?,?,?,?)")
        .run(
          documentId,
          library.sourceId,
          library.baselineId,
          0,
          boardId,
          boardId === null ? null : now,
          hash,
          hash,
          Buffer.from(state.buffer, state.byteOffset, state.byteLength),
          prepared.contracts,
          prepared.snapshot,
          now,
          now,
          JSON.stringify(resources)
        );
      this.writeProjection(identity, 0, hash, prepared, undefined, "insert");
      const created = this.read(documentId);
      if (!created) throw new Error(`白板文档写入后读取失败：${documentId}`);
      return created;
    })();
  }
  installReclaim(previous: WhiteboardCheckpoint, state: Uint8Array, hash: string): void {
    this.db.transaction(() => {
      const result = this.db
        .prepare(
          "UPDATE whiteboard_documents SET epoch=epoch+1, creation_hash=?, revision_hash=?, state=? WHERE document_id=? AND source_id=? AND baseline_id=? AND epoch=? AND revision=? AND revision_hash=?"
        )
        .run(
          hash,
          hash,
          Buffer.from(state),
          previous.documentId,
          previous.sourceId,
          previous.baselineId,
          previous.epoch,
          previous.revision,
          previous.hash
        );
      if (result.changes !== 1) throw new Error("白板清理期间已发生编辑");
      const pages = this.db
        .prepare("SELECT count(*) AS count FROM whiteboard_document_pages WHERE document_id=?")
        .get(previous.documentId) as { count: number };
      const updated = this.db
        .prepare(
          `UPDATE white_board_contents AS c SET data=json_set(c.data,'$.epoch',?)
         FROM whiteboard_document_pages AS p
         WHERE p.document_id=? AND c.id=p.content_id AND c.create_time=p.content_created_at
         AND json_extract(c.data,'$.documentId')=p.document_id AND json_extract(c.data,'$.pageId')=p.page_id
         AND json_extract(c.data,'$.epoch')=?`
        )
        .run(previous.epoch + 1, previous.documentId, previous.epoch);
      if (updated.changes !== pages.count) throw new Error("白板页面身份已变化，取消清理");
      if (this.read(previous.documentId)?.hash !== hash) throw new Error("白板清理读回失败");
    })();
  }
  project(
    value: JournalDocument,
    model: WhiteboardModel | undefined,
    prepared?: PreparedProjection,
    verified?: JournalDocument,
    capture?: { now: number; stopPreview?: Error }
  ): void {
    this.db.transaction(() => {
      const current = this.read(value.documentId, verified);
      if (
        !current ||
        current.sourceId !== value.sourceId ||
        current.baselineId !== value.baselineId ||
        current.epoch !== value.epoch
      )
        throw new Error("白板文档身份或代次已变化");
      if (current.revision === value.revision && current.hash === value.hash) return;
      if (current.revision !== value.projectedRevision || current.hash !== value.projectedHash)
        throw new Error("主库投影与本机日志分叉，不能用旧会话覆盖");
      const projection = prepared ?? (model && prepareProjection(value, model, value.revision));
      if (projection) {
        this.writeProjection(
          value,
          value.revision,
          value.hash,
          projection,
          current,
          "update",
          capture
        );
        return;
      }
      // 只有故障恢复需要用已验证的耐久状态重建缺失投影。
      const recovery = new WhiteboardModel(new Y.Doc({ gc: false }));
      try {
        Y.applyUpdate(recovery.doc, value.state);
        this.writeProjection(
          value,
          value.revision,
          value.hash,
          prepareProjection(value, recovery, value.revision),
          current
        );
      } finally {
        recovery.doc.destroy();
      }
    })();
  }
  /** 纯接收只确认本机修订，不改写来源时间或产生新的编辑事实。 */
  acknowledgeReplica(value: JournalDocument): void {
    const readCurrent = () => {
      const current = this.read(value.documentId);
      if (
        !current ||
        current.sourceId !== value.sourceId ||
        current.baselineId !== value.baselineId ||
        current.epoch !== value.epoch ||
        value.hash !== value.projectedHash ||
        current.hash !== value.hash ||
        (current.revision !== value.projectedRevision && current.revision !== value.revision)
      )
        throw new Error("白板复制确认水位已变化，原输入保留");
      return current;
    };
    // 释放已确认的视图只需读回水位，不与另一块白板的工作线程争用写入许可。
    if (value.projectedRevision === value.revision) {
      readCurrent();
      return;
    }
    this.db.transaction(() => {
      const current = readCurrent();
      if (current.revision === value.revision) return;
      if (current.revision > value.revision) throw new Error("白板复制确认不能回退本机修订");
      this.db
        .prepare(
          "UPDATE whiteboard_documents SET revision=? WHERE document_id=? AND revision=? AND revision_hash=?"
        )
        .run(value.revision, value.documentId, current.revision, current.hash);
      // 纯接收也会推进日志修订，页面缓存要随文档一起确认，保留来源时间。
      const pages = this.db
        .prepare("SELECT count(*) FROM whiteboard_document_pages WHERE document_id=?")
        .pluck()
        .get(value.documentId);
      const updated = this.db
        .prepare(
          `UPDATE white_board_contents AS c SET data=json_set(c.data,'$.revision',?)
           FROM whiteboard_document_pages AS p
           WHERE p.document_id=? AND c.id=p.content_id AND c.create_time=p.content_created_at
           AND json_extract(c.data,'$.documentId')=p.document_id AND json_extract(c.data,'$.pageId')=p.page_id
           AND json_extract(c.data,'$.epoch')=?`
        )
        .run(value.revision, value.documentId, value.epoch);
      if (updated.changes !== pages) throw new Error("白板页面身份已变化，取消复制确认");
    })();
  }

  /** 复制只重建读取投影，页面事实必须已按稳定槽位安装。 */
  replicate(documentId: string, model: WhiteboardModel, canonicalState?: Uint8Array): boolean {
    const row = this.db.prepare(readDocument).get(documentId) as StoredRow | undefined;
    if (!row) return false;
    const library = ContentIdentityTable.library(this.db);
    if (!library || library.sourceId !== row.source_id || library.baselineId !== row.baseline_id)
      throw new Error("白板复制来源与资料库不一致");
    const state = canonicalState ?? Y.encodeStateAsUpdate(model.doc);
    const hash = stateHash(state);
    const missing = this.db
      .prepare(`SELECT 1 FROM white_board_contents c WHERE c.page_key IN(
      SELECT json_array(?,value) FROM json_each(?)) AND (c.data IS NULL OR c.name IS NULL OR json_extract(c.data,'$.revision') IS NOT ?
      OR NOT EXISTS(SELECT 1 FROM whiteboard_document_pages p WHERE p.content_id=c.id)) LIMIT 1`)
      .get(documentId, JSON.stringify([...model.pages.keys()]), row.revision);
    const missingDirectory =
      row.board_id !== null &&
      this.db.prepare("SELECT 1 FROM white_boards WHERE id=? AND title IS NULL").get(row.board_id);
    if (row.revision_hash === hash && !missing && !missingDirectory) return false;
    let boardCreatedAt: number | null = null;
    if (row.board_id !== null) {
      const created = this.db
        .prepare("SELECT create_time FROM white_boards WHERE id=?")
        .pluck()
        .get(row.board_id);
      if (typeof created !== "number") throw new Error("复制白板拥有者缺失");
      boardCreatedAt = created;
    }
    const document = parse(this.databaseName, { ...row, board_created_at: boardCreatedAt });
    const revision = row.revision_hash === hash ? row.revision : row.revision + 1;
    if (!Number.isSafeInteger(revision)) throw new Error("白板本机修订超出范围");
    this.db
      .prepare(
        "UPDATE whiteboard_documents SET board_created_at=? WHERE document_id=? AND board_created_at IS NOT ?"
      )
      .run(boardCreatedAt, documentId, boardCreatedAt);
    this.writeProjection(
      document,
      revision,
      hash,
      prepareProjection(document, model, revision, state),
      document,
      "replica"
    );
    return true;
  }
  installBaseline(
    model: WhiteboardModel,
    expected: { documentId: string; hash: string; epoch: number } | null,
    target: {
      documentId: string;
      epoch: number;
      boardId: number | null;
      boardTitle?: string;
      pages: {
        pageId: string;
        contentId: number;
        createdAt: number;
        data: string;
        title?: string;
      }[];
    },
    revision = 0,
    resources: Readonly<Record<string, ResourceAlias>> = {}
  ): StoredWhiteboardDocument {
    return this.db.transaction(() => {
      const library = ContentIdentityTable.library(this.db);
      if (!library) throw new Error("请先采用已确认的同源资料库基线");
      const state = Y.encodeStateAsUpdate(model.doc),
        hash = stateHash(state);
      const current = this.read(target.documentId);
      if (current?.epoch === target.epoch && current.hash === hash) return current;
      if (expected) {
        if (
          !current ||
          current.documentId !== expected.documentId ||
          current.hash !== expected.hash ||
          current.epoch !== expected.epoch
        )
          throw new Error("待安装白板已变化，原材料已保留");
        this.db
          .prepare("UPDATE whiteboard_documents SET epoch=?,creation_hash=? WHERE document_id=?")
          .run(target.epoch, hash, target.documentId);
      } else {
        if (current) throw new Error("转换目标已存在");
        const owner = ContentIdentityTable.reference(
          this.db,
          target.boardId === null ? "whiteboard-content" : "whiteboard",
          target.boardId ?? target.pages[0]?.contentId
        );
        if (owner.entityId !== target.documentId) throw new Error("旧白板拥有者稳定身份已变化");
        if (target.boardId !== null) {
          const directory = this.db
            .prepare("SELECT white_board_content_ids,title FROM white_boards WHERE id=?")
            .get(target.boardId) as { white_board_content_ids: string; title: string };
          if (target.boardTitle !== undefined && (directory.title ?? "") !== target.boardTitle)
            throw new Error("旧白板标题已变化，不能覆盖新的名称");
          if (
            JSON.stringify(JSON.parse(directory.white_board_content_ids)) !==
            JSON.stringify(target.pages.map(page => page.contentId))
          )
            throw new Error("旧白板页面目录已变化");
        }
        for (const page of target.pages) {
          if (
            ContentIdentityTable.reference(this.db, "whiteboard-content", page.contentId)
              .entityId !== page.pageId
          )
            throw new Error("旧页面稳定身份已变化");
          const row = this.db
            .prepare("SELECT create_time,data,name FROM white_board_contents WHERE id=?")
            .get(page.contentId) as { create_time: number; data: string; name: string } | undefined;
          if (
            !row ||
            row.create_time !== page.createdAt ||
            row.data !== page.data ||
            (page.title !== undefined && (row.name ?? "") !== page.title) ||
            this.byPage(page.contentId)
          )
            throw new Error("原页面快照或归属已变化");
        }
        const board =
          target.boardId === null
            ? null
            : (this.db
                .prepare("SELECT create_time FROM white_boards WHERE id=?")
                .get(target.boardId) as { create_time: number } | undefined);
        if (target.boardId !== null && !board) throw new Error("白板拥有者已删除");
        const now = Date.now();
        this.db
          .prepare("INSERT INTO whiteboard_documents VALUES(?,?,?,?,?,?,0,?,?,?,?,?,?,?,?)")
          .run(
            target.documentId,
            library.sourceId,
            library.baselineId,
            target.epoch,
            target.boardId,
            board?.create_time ?? null,
            hash,
            hash,
            Buffer.from(state),
            JSON.stringify(model.contracts.toJSON()),
            JSON.stringify(model.read()),
            now,
            now,
            JSON.stringify(resources)
          );
        for (const page of target.pages)
          this.db
            .prepare("INSERT INTO whiteboard_document_pages VALUES(?,?,?,?,1,0)")
            .run(target.documentId, page.pageId, page.contentId, page.createdAt);
      }
      if (target.boardId !== null)
        this.db
          .prepare("UPDATE white_boards SET document_id=? WHERE id=?")
          .run(target.documentId, target.boardId);
      const identity = {
        databaseName: this.databaseName,
        documentId: target.documentId,
        sourceId: library.sourceId,
        baselineId: library.baselineId,
        epoch: target.epoch,
      };
      this.writeProjection(
        identity,
        revision,
        hash,
        prepareProjection(identity, model, revision, state)
      );
      // 未进入新投影的旧页仍保有原内容，但不再是可写页面。
      const pages = new Set(model.read().pages.map(page => page.id));
      for (const row of this.db
        .prepare("SELECT page_id FROM whiteboard_document_pages WHERE document_id=?")
        .all(target.documentId) as { page_id: string }[]) {
        if (!pages.has(row.page_id))
          this.db
            .prepare(
              "UPDATE whiteboard_document_pages SET visible=0,page_index=-1 WHERE document_id=? AND page_id=?"
            )
            .run(target.documentId, row.page_id);
      }
      const installed = this.read(target.documentId);
      if (!installed) throw new Error(`白板文档写入后读取失败：${target.documentId}`);
      return installed;
    })();
  }
  private writeProjection(
    identity: WhiteboardDocumentIdentity,
    revision: number,
    hash: string,
    prepared: PreparedProjection,
    document = this.read(identity.documentId),
    mode: "update" | "insert" | "replica" = "update",
    capture?: { now: number; stopPreview?: Error }
  ): void {
    const db = this.db,
      state = prepared.state;
    if (stateHash(state) !== hash) throw new Error("白板候选修订不匹配");
    const installation = mode === "replica";
    if (!document) throw new Error(`白板文档读取失败：${identity.documentId}`);
    const prior = db
      .prepare("SELECT * FROM whiteboard_entity_relations WHERE document_id=?")
      .all(identity.documentId) as {
      root_id: string;
      node_id: string;
      slot: string;
      source_id: string;
      entity_kind: WhiteboardEntityRelation["target"]["kind"];
      entity_id: string;
    }[];
    const previous = prior.map(row => ({
      rootId: row.root_id,
      nodeId: row.node_id,
      slot: row.slot,
      target: { sourceId: row.source_id, kind: row.entity_kind, entityId: row.entity_id },
    }));
    const next = prepared.relations,
      oldKeys = new Set(previous.map(whiteboardRelationKey)),
      newKeys = new Set(next.map(whiteboardRelationKey));
    // 引用计数会触发宿主回调，新页面会分配身份，这些操作只能在正式事务中执行。
    if (
      capture?.stopPreview &&
      (oldKeys.size !== newKeys.size || [...oldKeys].some(key => !newKeys.has(key)))
    )
      throw capture.stopPreview;
    if (!installation) {
      for (const ref of previous)
        if (!newKeys.has(whiteboardRelationKey(ref))) this.adjust(ref, -1);
      for (const ref of next) if (!oldKeys.has(whiteboardRelationKey(ref))) this.adjust(ref, 1);
    }
    db.prepare("DELETE FROM whiteboard_entity_relations WHERE document_id=?").run(
      identity.documentId
    );
    const relation = db.prepare("INSERT INTO whiteboard_entity_relations VALUES(?,?,?,?,?,?,?)");
    for (const ref of next)
      relation.run(
        identity.documentId,
        ref.rootId,
        ref.nodeId,
        ref.slot,
        ref.target.sourceId,
        ref.target.kind,
        ref.target.entityId
      );
    // SQLite 将 BLOB 转为 TEXT 时按数据库编码解释，兼容非 UTF-8 的旧资料库。
    const utf8 =
      typeof prepared.snapshot !== "string" && db.pragma("encoding", { simple: true }) === "UTF-8";
    const text = (value: string | Uint8Array) =>
      typeof value === "string"
        ? value
        : utf8
          ? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
          : new TextDecoder().decode(value);
    const pageIds: number[] = [];
    const now = capture?.now ?? Date.now();
    for (const { pageId, title, index, data } of prepared.pages) {
      let mapping = db
        .prepare(
          "SELECT content_id,content_created_at FROM whiteboard_document_pages WHERE document_id=? AND page_id=?"
        )
        .get(identity.documentId, pageId) as
        | { content_id: number; content_created_at: number }
        | undefined;
      if (!mapping) {
        if (capture?.stopPreview) throw capture.stopPreview;
        const installed = installation
          ? (db
              .prepare(
                "SELECT id,create_time FROM white_board_contents WHERE page_key=json_array(?,?)"
              )
              .get(identity.documentId, pageId) as { id: number; create_time: number } | undefined)
          : undefined;
        if (installation && !installed) throw new Error("复制白板缺少稳定页面事实");
        const id =
          installed?.id ??
          Number(
            db
              .prepare(
                "INSERT INTO white_board_contents(create_time,update_time,name,data,ref_count,img_url,page_key) VALUES(?,?,?,CAST(? AS TEXT),1,'',json_array(?,?))"
              )
              .run(now, now, title, text(data), identity.documentId, pageId).lastInsertRowid
          );
        mapping = { content_id: id, content_created_at: installed?.create_time ?? now };
        db.prepare("INSERT INTO whiteboard_document_pages VALUES(?,?,?,?,?,?)").run(
          identity.documentId,
          pageId,
          id,
          mapping.content_created_at,
          index >= 0 ? 1 : 0,
          index
        );
        if (!installation) ContentIdentityTable.bind(db, "whiteboard-content", id, now);
        if (installation)
          db.prepare("UPDATE white_board_contents SET name=?,data=CAST(? AS TEXT) WHERE id=?").run(
            title,
            text(data),
            id
          );
      } else {
        const row = db
          .prepare("SELECT create_time FROM white_board_contents WHERE id=?")
          .get(mapping.content_id) as { create_time: number } | undefined;
        if (row?.create_time !== mapping.content_created_at)
          throw new Error("白板页面被删除或重建");
        db.prepare(
          "UPDATE white_board_contents SET name=?,data=CAST(? AS TEXT),update_time=CASE WHEN ? THEN update_time ELSE ? END WHERE id=?"
        ).run(title, text(data), installation ? 1 : 0, now, mapping.content_id);
        db.prepare(
          "UPDATE whiteboard_document_pages SET visible=?,page_index=? WHERE document_id=? AND page_id=?"
        ).run(index >= 0 ? 1 : 0, index, identity.documentId, pageId);
      }
      const key = JSON.stringify([identity.documentId, pageId]);
      const slot = db
        .prepare("SELECT page_key FROM white_board_contents WHERE id=?")
        .pluck()
        .get(mapping.content_id);
      if (slot !== null && slot !== key) throw new Error("白板页稳定槽位已变化");
      if (slot === null)
        db.prepare("UPDATE white_board_contents SET page_key=? WHERE id=?").run(
          key,
          mapping.content_id
        );
      if (index >= 0) pageIds[index] = mapping.content_id;
    }
    if (mode !== "insert")
      db.prepare(
        "UPDATE whiteboard_documents SET revision=?,revision_hash=?,state=?,contracts=?,snapshot=CAST(? AS TEXT),update_time=CASE WHEN ? THEN update_time ELSE ? END WHERE document_id=?"
      ).run(
        revision,
        hash,
        Buffer.from(state.buffer, state.byteOffset, state.byteLength),
        prepared.contracts,
        text(prepared.snapshot),
        installation ? 1 : 0,
        now,
        identity.documentId
      );
    if (document.boardId !== null && installation)
      db.prepare("UPDATE white_boards SET title=?,white_board_content_ids=? WHERE id=?").run(
        prepared.title,
        JSON.stringify(pageIds),
        document.boardId
      );
    else if (document.boardId !== null)
      db.prepare(
        "UPDATE white_boards SET title=?,white_board_content_ids=?,active_white_board_content_id=CASE WHEN active_white_board_content_id IN (SELECT content_id FROM whiteboard_document_pages WHERE document_id=? AND visible=1) THEN active_white_board_content_id ELSE ? END,update_time=? WHERE id=?"
      ).run(
        prepared.title,
        JSON.stringify(pageIds),
        identity.documentId,
        pageIds[0] ?? null,
        now,
        document.boardId
      );
  }
  private adjust(relation: WhiteboardEntityRelation, delta: number): void {
    const localId = ContentIdentityTable.resolve(this.db, relation.target);
    if (
      localId === null ||
      (relation.target.kind !== "data-table" && relation.target.kind !== "whiteboard-content")
    )
      return;
    if (!this.counts) throw new Error("白板实体计数服务未就绪");
    this.counts(this.db, relation.target.kind, localId, delta);
  }
  retire(documentId: string): void {
    const current = this.read(documentId);
    if (!current || current.boardId !== null) throw new Error("白板仍有拥有者，不能回收");
    const relations = this.db
      .prepare(
        "SELECT source_id,entity_kind,entity_id FROM whiteboard_entity_relations WHERE document_id=?"
      )
      .all(documentId) as {
      source_id: string;
      entity_kind: WhiteboardEntityRelation["target"]["kind"];
      entity_id: string;
    }[];
    for (const row of relations)
      this.adjust(
        {
          rootId: "",
          nodeId: "",
          slot: "entity",
          target: { sourceId: row.source_id, kind: row.entity_kind, entityId: row.entity_id },
        },
        -1
      );
    this.db.prepare("DELETE FROM whiteboard_entity_relations WHERE document_id=?").run(documentId);
    this.db.prepare("DELETE FROM whiteboard_document_pages WHERE document_id=?").run(documentId);
    this.db.prepare("DELETE FROM whiteboard_documents WHERE document_id=?").run(documentId);
  }
}
