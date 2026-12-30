import type Database from "better-sqlite3";
import {
  readContractDictionary,
  storeContractDictionary,
} from "@tau/database-replication/main/content-contract-store";
import { createHash } from "node:crypto";
import { BLOCK_CONTENT_STORAGE_VERSION, isSupportedContentStorageVersion } from "@tau/db-schema";
import { validateContentContractsSync } from "@tau/db-schema/content-contracts-node";
import {
  canonicalContractJson,
  type ContentContractDictionary,
} from "@tau/db-schema/content-contracts";
import type { ContentEntityRelation } from "@tau/db-schema/content-identities";
import type { ContentNode } from "@tau/collaboration";
import { inspectStoredContent } from "@tau/database-replication/main/content-document";
import {
  prepareBlocks,
  planBlockChanges,
  type PreparedBlocks,
} from "../content-runtime/prepare-blocks";
import { applyContentEntityRelations } from "./content-entity-relations";

interface BlockRow {
  block_id: string;
  position: number;
  content: string;
  count: number;
}

interface RelationRow {
  node_id: string;
  slot: string;
  source_id: string;
  entity_kind: ContentEntityRelation["target"]["kind"];
  entity_id: string;
}

const relation = (row: RelationRow): ContentEntityRelation => ({
  nodeId: row.node_id,
  slot: row.slot,
  target: { sourceId: row.source_id, kind: row.entity_kind, entityId: row.entity_id },
});

export interface ContentBlockWrite {
  documentId: string;
  expectedRevision: string;
  contracts: ContentContractDictionary;
  blocks: ContentNode[];
  order?: readonly string[];
  count: (content: ContentNode[]) => number;
  countRules: string;
  prepared?: PreparedBlocks & { previous: Buffer };
}

export class ContentDocumentBlocks {
  private static initialize(db: Database.Database, contentId: number, value: ContentBlockWrite) {
    const { count, countRules: rules, contracts, prepared } = value;
    const row = db
      .prepare("SELECT CAST(content AS BLOB) AS content FROM contents WHERE id=?")
      .get(contentId) as { content: Buffer | null } | undefined;
    if (!row) throw new Error("正文已删除，不能重新创建");
    if (prepared && !row.content?.equals(prepared.previous))
      throw new Error("首次拆块期间正文已变化，原输入已保留");
    const initial =
      row.content === null
        ? undefined
        : (prepared ??
          prepareBlocks(
            {
              ...value,
              previous: row.content,
              encoding: db.pragma("encoding", { simple: true }) as string,
            },
            count
          ));
    let cost = 0;
    if (!initial) {
      const current = db
        .prepare("SELECT rules FROM content_document_block_counts WHERE content_id=?")
        .get(contentId) as { rules: string } | undefined;
      if (current) {
        try {
          const state = JSON.parse(current.rules) as { metrics: string; cost: number };
          if (
            state.metrics === rules &&
            Number.isSafeInteger(state.cost) &&
            state.cost >= 0 &&
            state.cost <= 500_000
          )
            return state.cost;
        } catch {
          // 派生状态失效时按正文块重建字数与结构预算。
        }
      }
      const blocks = db
        .prepare("SELECT block_id,content FROM content_document_blocks WHERE content_id=?")
        .all(contentId) as { block_id: string; content: string }[];
      const update = db.prepare(
        "UPDATE content_document_blocks SET count=? WHERE content_id=? AND block_id=?"
      );
      for (const block of blocks) {
        const node = JSON.parse(block.content) as ContentNode;
        cost += inspectStoredContent([node], contracts).cost;
        update.run(count([node]), contentId, block.block_id);
      }
    } else {
      cost = initial.cost;
      db.prepare("DELETE FROM content_document_blocks WHERE content_id=?").run(contentId);
      const insertBlock = db.prepare(
        "INSERT INTO content_document_blocks(content_id,block_id,position,content,count) VALUES (?,?,?,?,?)"
      );
      const insertNode = db.prepare(
        "INSERT INTO content_document_node_blocks(content_id,node_id,block_id) VALUES (?,?,?)"
      );
      for (const { id, position, content, count, nodeIds } of initial.blocks) {
        insertBlock.run(contentId, id, position, content, count);
        for (const nodeId of nodeIds) insertNode.run(contentId, nodeId, id);
      }
    }
    if (cost > 500_000) throw new Error("正文数据超过预算");
    db.prepare(
      "UPDATE contents SET content=NULL,count=(SELECT COALESCE(sum(count),0) FROM content_document_blocks WHERE content_id=?) WHERE id=?"
    ).run(contentId, contentId);
    db.prepare("UPDATE content_documents SET format_version=? WHERE content_id=?").run(
      BLOCK_CONTENT_STORAGE_VERSION,
      contentId
    );
    db.prepare(
      "INSERT INTO content_document_block_counts(content_id,rules) VALUES (?,?) ON CONFLICT(content_id) DO UPDATE SET rules=excluded.rules"
    ).run(contentId, JSON.stringify({ metrics: rules, cost }));
    return initial ?? cost;
  }

  private static planChanges(
    db: Database.Database,
    contentId: number,
    value: ContentBlockWrite,
    previousCost: number
  ) {
    const read = db.prepare<[number, string], BlockRow>(
      "SELECT block_id,position,content,count FROM content_document_blocks WHERE content_id=? AND block_id=?"
    );
    return planBlockChanges(
      value,
      previousCost,
      value.count,
      id => read.get(contentId, id),
      () =>
        db
          .prepare(
            "SELECT block_id FROM content_document_blocks WHERE content_id=? ORDER BY position,block_id"
          )
          .pluck()
          .all(contentId) as string[]
    );
  }

  private static clearInitialRelations(
    db: Database.Database,
    documentId: string,
    previousNodes: Set<string>
  ) {
    if (!previousNodes.size) return [];
    const rows = db
      .prepare<[string], RelationRow>(
        "SELECT node_id,slot,source_id,entity_kind,entity_id FROM content_entity_relations WHERE document_id=?"
      )
      .all(documentId)
      .filter(row => previousNodes.has(row.node_id));
    const remove = db.prepare(
      "DELETE FROM content_entity_relations WHERE document_id=? AND node_id=? AND slot=?"
    );
    for (const row of rows) remove.run(documentId, row.node_id, row.slot);
    return rows.map(relation);
  }

  private static applyChanges(
    db: Database.Database,
    contentId: number,
    value: ContentBlockWrite,
    { changed, removed }: ReturnType<typeof planBlockChanges>
  ) {
    const before: ContentEntityRelation[] = [];
    const affected = new Set([...changed.map(block => block.id), ...removed]);
    const oldRelations = db.prepare(
      "SELECT r.node_id,r.slot,r.source_id,r.entity_kind,r.entity_id FROM content_entity_relations r JOIN content_document_node_blocks n ON n.content_id=? AND n.node_id=r.node_id WHERE r.document_id=? AND n.block_id=?"
    );
    const clearRelations = db.prepare(
      "DELETE FROM content_entity_relations WHERE document_id=? AND node_id IN (SELECT node_id FROM content_document_node_blocks WHERE content_id=? AND block_id=?)"
    );
    const clearNodes = db.prepare(
      "DELETE FROM content_document_node_blocks WHERE content_id=? AND block_id=?"
    );
    for (const id of affected) {
      const rows = oldRelations.all(contentId, value.documentId, id) as RelationRow[];
      before.push(...rows.map(relation));
      clearRelations.run(value.documentId, contentId, id);
      clearNodes.run(contentId, id);
    }
    const insertBlock = db.prepare(
      "INSERT INTO content_document_blocks(content_id,block_id,position,content,count) VALUES (?,?,?,?,?)"
    );
    // UPSERT 的更新分支会覆盖任务身份触发器的冲突策略，已有块须直接更新。
    const updateBlock = db.prepare(
      "UPDATE content_document_blocks SET position=?,content=?,count=? WHERE content_id=? AND block_id=?"
    );
    const insertNode = db.prepare(
      "INSERT INTO content_document_node_blocks(content_id,node_id,block_id) VALUES (?,?,?)"
    );
    for (const block of changed) {
      if (block.update)
        updateBlock.run(block.position, block.content, block.count, contentId, block.id);
      else insertBlock.run(contentId, block.id, block.position, block.content, block.count);
      for (const nodeId of block.nodeIds) insertNode.run(contentId, nodeId, block.id);
    }
    for (const id of removed) {
      db.prepare("DELETE FROM content_document_blocks WHERE content_id=? AND block_id=?").run(
        contentId,
        id
      );
    }
    return before;
  }

  static commit(
    db: Database.Database,
    contentId: number,
    value: ContentBlockWrite,
    updatedAt = Date.now(),
    applyRelations = applyContentEntityRelations
  ) {
    return db.transaction(() => {
      const previous = db
        .prepare(
          "SELECT document_id,format_version,contract_ids,revision FROM content_documents WHERE content_id=?"
        )
        .get(contentId) as
        | { document_id: string; format_version: number; contract_ids: string; revision: string }
        | undefined;
      if (!previous || !isSupportedContentStorageVersion(previous.format_version))
        throw new Error("正文数据格式不兼容");
      if (previous.document_id !== value.documentId || previous.revision !== value.expectedRevision)
        throw new Error("正文投影修订冲突，已保留原缓存并暂停写入");
      const contracts = validateContentContractsSync(value.contracts);
      const oldContracts = readContractDictionary(db, previous.contract_ids);
      for (const [id, contract] of Object.entries(oldContracts))
        if (
          !Object.hasOwn(contracts, id) ||
          canonicalContractJson(contract) !== canonicalContractJson(contracts[id])
        )
          throw new Error("已有契约不能删除或修改");
      const contractsJson = JSON.stringify(contracts);
      const contractsChanged =
        canonicalContractJson(oldContracts) !== canonicalContractJson(contracts);
      if (!value.blocks.length && !value.order) {
        if (!contractsChanged)
          return { revision: previous.revision, changed: false, writtenBlocks: 0 };
        const revision = createHash("sha256")
          .update(previous.revision)
          .update(contractsJson)
          .digest("hex");
        db.prepare("UPDATE content_documents SET contract_ids=?,revision=? WHERE content_id=?").run(
          storeContractDictionary(db, contracts),
          revision,
          contentId
        );
        return { revision, changed: false, writtenBlocks: 0 };
      }
      const checked = { ...value, contracts };
      const base = this.initialize(db, contentId, checked);
      const plan = typeof base === "number" ? this.planChanges(db, contentId, checked, base) : base;
      const { writtenBlocks, cost, relations: after, revision } = plan;
      if (!writtenBlocks && !contractsChanged)
        return { revision: previous.revision, changed: false, writtenBlocks: 0 };
      const before =
        "previousNodes" in plan
          ? this.clearInitialRelations(db, value.documentId, plan.previousNodes)
          : this.applyChanges(db, contentId, value, plan);
      const relationKey = (relation: ContentEntityRelation) =>
        JSON.stringify([
          relation.nodeId,
          relation.slot,
          relation.target.sourceId,
          relation.target.kind,
          relation.target.entityId,
        ]);
      const oldKeys = new Set(before.map(relationKey)),
        newKeys = new Set(after.map(relationKey));
      const insertRelation = db.prepare(
        "INSERT INTO content_entity_relations(document_id,node_id,slot,source_id,entity_kind,entity_id) VALUES (?,?,?,?,?,?)"
      );
      for (const relation of after)
        insertRelation.run(
          value.documentId,
          relation.nodeId,
          relation.slot,
          relation.target.sourceId,
          relation.target.kind,
          relation.target.entityId
        );
      applyRelations(
        db,
        before.filter(relation => !newKeys.has(relationKey(relation))),
        after.filter(relation => !oldKeys.has(relationKey(relation)))
      );
      db.prepare(
        "UPDATE content_documents SET format_version=?,contract_ids=?,revision=? WHERE content_id=?"
      ).run(
        BLOCK_CONTENT_STORAGE_VERSION,
        storeContractDictionary(db, contracts),
        revision,
        contentId
      );
      const contentChanged = writtenBlocks > 0;
      if (contentChanged)
        db.prepare("UPDATE contents SET count=count+?,update_time=? WHERE id=?").run(
          "delta" in plan ? plan.delta : 0,
          updatedAt,
          contentId
        );
      db.prepare("UPDATE content_document_block_counts SET rules=? WHERE content_id=?").run(
        JSON.stringify({ metrics: value.countRules, cost }),
        contentId
      );
      return { revision, changed: contentChanged, writtenBlocks };
    })();
  }
}
