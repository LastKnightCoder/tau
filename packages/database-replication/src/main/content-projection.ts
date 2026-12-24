import { diagnoseReplicaDatabase, replicaDiagnosticId } from "../diagnostics";
import { readDocumentState } from "@tau/collaboration";
import { standardReplicaCodecs } from "@tau/collaboration/replication";
import type Database from "better-sqlite3";
import { createHash } from "../crypto";
import type { Buffer } from "../bytes";
import * as Y from "yjs";
import { readNodeDocument, type ContentNode } from "@tau/collaboration";
import type { ContentContractDictionary } from "@tau/db-schema/content-contracts";
import { canonicalJson, sqlValue, type ReplicationProfile } from "@tau/db-schema/replication";
import { createContentDocumentTable } from "./content-document";
import type { CapturedRow } from "../driver";
import type { ReplicaProjector } from "../projections";
import {
  retainedReferenceCount,
  codecRetentionReader,
  entityRetentionProjection,
  type EntityProjectionScope,
  preservesContentOwners,
} from "./retained-references";
import { quoteIdentifier } from "../catalog";
import { withReplicaInstallScope } from "../install-scope";
import { historyReplicaProjection } from "./history-projection";
import { diaryContentProjection } from "./diary-content-projection";
import { contentProjectionInputs, contentIdentityCheck } from "./content-publication";

const documents = createContentDocumentTable({
  assertResources() {
    throw new Error("REPLICA_PROJECTION_ONLY: 复制投影不执行来源资源准备");
  },
  applyRelations() {
    throw new Error("REPLICA_PROJECTION_ONLY: 复制投影不执行来源引用增减");
  },
  recordClosed() {
    throw new Error("REPLICA_PROJECTION_ONLY: 复制投影不创建来源历史");
  },
});

/** 只有完整协同结构是正文事实；格式、摘要和可读正文在原提交中派生。 */
export function contentReplicaProjection(
  db: Database.Database,
  profile: ReplicationProfile,
  access: {
    count(content: ContentNode[]): number;
  },
  scope?: EntityProjectionScope
): ReplicaProjector {
  const referenceCount = retainedReferenceCount(db, profile, "contents");
  const codecRetentions = codecRetentionReader(db, profile, "contents", scope);
  const shared = db.prepare("SELECT 1 FROM collaboration_bindings WHERE content_id=?");
  const updateReferences = db.prepare(
    "UPDATE contents SET ref_count=? WHERE id=? AND ref_count IS NOT ?"
  );
  const pendingIntent = db.prepare(
    "SELECT kind FROM content_document_intents WHERE content_id=? ORDER BY kind='snapshot' DESC LIMIT 1"
  );
  const intentColumns = db.prepare("PRAGMA table_info(content_document_intents)").all() as {
    name: string;
  }[];
  const ownerColumn = intentColumns.findIndex(column => column.name === "content_id");
  const intentOwner = (change: CapturedRow) => {
    if (
      change.table !== "content_document_intents" ||
      change.retained ||
      change.operation === "update"
    )
      return;
    const values = change.operation === "insert" ? change.newValues : change.oldValues;
    if (values.length !== intentColumns.length) return;
    const id = values[ownerColumn];
    if (typeof id !== "bigint" && typeof id !== "number") return;
    if (Number.isSafeInteger(Number(id)) && Number(id) > 0) return Number(id);
  };
  const entities = scope?.entities ?? entityRetentionProjection(db, profile, scope);
  const localPins = db
    .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='task_assistant_content_pin'")
    .get()
    ? db
        .prepare(
          "SELECT count(*) FROM task_assistant_content_pin p JOIN contents c ON c.id=p.content_id AND c.create_time=p.content_created_at WHERE c.id=?"
        )
        .safeIntegers(true)
        .pluck()
    : undefined;
  const titleTables = profile.tables.filter(
    table =>
      (table.columnScopes.title === "projection" ||
        table.fields.some(
          field =>
            field.columns.length === 1 &&
            field.columns[0] === "title" &&
            field.codec &&
            standardReplicaCodecs[field.codec]?.projectedSql
        )) &&
      table.fields.some(
        field => field.reference?.table === "contents" && field.columns.includes("content_id")
      )
  );
  const titleOwners = titleTables.map(table =>
    db.prepare(`SELECT 1 FROM "${table.name}" WHERE content_id=? LIMIT 1`)
  );
  const history = historyReplicaProjection(db, profile);
  const identityIssue = contentIdentityCheck(db, profile);
  const diary = diaryContentProjection(db, profile);
  // 投影批次中的所有正文共用连接和 SQL，动态契约列表只保留有限种参数长度。
  const statements = new Map<string, Database.Statement>();
  const prepare = (sql: string) => {
    const known = statements.get(sql);
    if (known) return known;
    const statement = db.prepare(sql).safeIntegers(false);
    if (statements.size < 64) statements.set(sql, statement);
    return statement;
  };
  const projectionDatabase = new Proxy(db, {
    get(target, key) {
      if (key === "prepare") return prepare;
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const watched = new Map(
    profile.tables
      .map(
        table =>
          [
            table.name,
            table.columns.flatMap((column, index) => {
              const field = table.fields.find(
                field =>
                  field.reference?.table === "contents" &&
                  field.reference.columns[field.columns.indexOf(column.name)] === "id"
              );
              if (
                (table.name === "contents" && column.name === "id") ||
                (table.name === "content_document_states" && column.name === "content_id") ||
                field
              )
                return [{ index, field, columns: table.columns }];
              return [];
            }),
          ] as const
      )
      .filter(([, indices]) => indices.length > 0)
  );
  const read =
    db.prepare(`SELECT d.document_id,d.revision,s.projection_revision,s.state_hash,s.state
    FROM content_documents d JOIN content_document_states s ON s.content_id=d.content_id WHERE d.content_id=?`);
  const tables = [
    "contents",
    "content_documents",
    "content_document_states",
    "content_contract_definitions",
    "content_document_blocks",
    "content_document_node_blocks",
    "content_document_block_counts",
    "content_entity_relations",
    ...titleTables.map(table => table.name),
    ...history.tables,
    ...entities.tables,
    ...(diary?.tables ?? []),
  ];
  const sources = (changes: readonly CapturedRow[] | undefined, capture: boolean) => {
    if (changes === undefined)
      return (db.prepare("SELECT id FROM contents ORDER BY id").pluck().all() as bigint[]).map(
        Number
      );
    const ids = new Set<number>();
    for (const change of changes) {
      const owner = intentOwner(change);
      if (owner !== undefined) ids.add(owner);
      const indices = watched.get(change.table);
      if (!indices) continue;
      const table = profile.tables.find(table => table.name === change.table)!;
      // 普通属性修改不会转移原正文。正文、本机投影列和拥有关系变化仍要重算。
      if (
        capture &&
        change.operation === "update" &&
        indices.every(item => item.field?.reference) &&
        change.newValues.every((value, i) => {
          if (value === undefined) return true;
          const column = table.columns[i]?.name;
          return (
            column &&
            column !== "title" &&
            column !== "create_time" &&
            !table.columnScopes[column] &&
            !indices.some(
              ({ field }) =>
                field?.columns.includes(column) || field?.reference?.discriminator === column
            )
          );
        })
      )
        continue;
      const required = new Set(
        indices.flatMap(({ index, field, columns }) => field?.columns ?? [columns[index].name])
      );
      const current = db
        .prepare(
          `SELECT ${[...required].map(quoteIdentifier).join(",")} FROM ${quoteIdentifier(table.name)} WHERE ${table.primaryKey.map(column => `${quoteIdentifier(column)} IS ?`).join(" AND ")}`
        )
        .get(
          ...table.primaryKey.map(column => {
            const index = table.columns.findIndex(item => item.name === column);
            return change.newValues[index] ?? change.oldValues[index];
          })
        ) as Record<string, import("../driver").NativeScalar> | undefined;
      const complete = (values: CapturedRow["oldValues"], index: number) =>
        values[index] === undefined ? current?.[table.columns[index]!.name] : values[index];
      for (const value of indices.flatMap(({ index, field, columns }) =>
        [change.oldValues, change.newValues].flatMap(values => {
          const reference = field?.reference;
          if (reference) {
            const parts = field.columns.map(column =>
              complete(
                values,
                columns.findIndex(item => item.name === column)
              )
            );
            if (
              parts.every(part => part !== undefined) &&
              reference.emptyValues?.some(
                empty =>
                  canonicalJson(empty) === canonicalJson(parts.map(part => sqlValue(part ?? null)))
              )
            )
              return [];
          }
          return [complete(values, index)];
        })
      ))
        if (typeof value === "number" || typeof value === "bigint") {
          const id = Number(value);
          if (!Number.isSafeInteger(id) || id <= 0) throw new Error("正文复制地址超过本机范围");
          ids.add(id);
        }
    }
    return [...ids];
  };
  return {
    localInputs: contentProjectionInputs,
    canProjectLocalChange: change => intentOwner(change) !== undefined,
    tables,
    apply(changes, source, logicalTables) {
      if (!scope?.entities) entities.begin();
      let changed = false;
      const ownersUnchanged = preservesContentOwners(changes, logicalTables, profile);
      let relationsChanged = false;
      const affected = new Set(
        sources(changes, source === "capture" || logicalTables !== undefined)
      );
      const diaryTargets = diary?.targets(changes);
      for (const id of diaryTargets?.contents ?? []) affected.add(id);
      const holdsContent = (change: CapturedRow) => codecRetentions.tables.has(change.table);
      const retentionChanged =
        changes?.some(holdsContent) ||
        (logicalTables && [...logicalTables].some(table => codecRetentions.tables.has(table)));
      const queued = scope?.input?.()?.queued;
      // 表格和插件快照的持有历史可能落后于业务计数，后续正文编辑也不能用旧历史覆盖它。
      const deferCounts =
        queued &&
        (!changes || retentionChanged || !queued.previous || queued.previous.some(holdsContent));
      if (queued && deferCounts)
        for (const change of changes ?? [])
          if (holdsContent(change) || watched.has(change.table)) queued.defer(change);
      const retentions =
        !deferCounts &&
        !ownersUnchanged &&
        ((source !== "capture" && !logicalTables) ||
          changes === undefined ||
          affected.size ||
          retentionChanged)
          ? codecRetentions.read(
              !!retentionChanged,
              changes !== undefined &&
                (source === "capture" || logicalTables !== undefined) &&
                !changes.some(
                  change => change.table === "contents" && change.operation !== "update"
                )
            )
          : undefined;
      // 逻辑历史可以新增持有而不改变当前SQL，物理变化表不能证明持有未变。
      for (const id of retentions?.addresses ?? []) affected.add(id);
      for (const contentId of affected) {
        if (scope?.isLocal("contents", [contentId])) continue;
        if (!ownersUnchanged && !deferCounts) {
          const references =
            referenceCount(contentId) +
            (retentions?.counts.get(contentId) ?? 0) +
            Number(localPins?.get(contentId) ?? 0n) -
            (diary?.aliases(contentId) ?? 0);
          if (!Number.isSafeInteger(references) || references < 0)
            throw new Error("正文持有计数无效");
          changed =
            Boolean(updateReferences.run(references, contentId, references).changes) || changed;
        }
        if (shared.get(contentId)) continue;
        const row = read.get(contentId) as
          | {
              document_id: string;
              revision: string;
              projection_revision: string;
              state_hash: string;
              state: Buffer;
            }
          | undefined;
        if (!row) continue;
        // 快照意图保存的是尚未并入协同状态的正文，旧检查点不能回写其正文和修订。
        const pending = pendingIntent.get(contentId) as { kind: string } | undefined;
        if (pending?.kind === "snapshot") continue;
        const rawState = readDocumentState(row.state);
        const hash = createHash("sha256").update(rawState).digest("hex");
        const titlePending = !pending && titleOwners.some(owner => Boolean(owner.get(contentId)));
        if (row.state_hash === hash && row.projection_revision === row.revision && !titlePending)
          continue;
        const doc = new Y.Doc({ gc: false });
        try {
          Y.applyUpdate(doc, rawState);
          const issue = identityIssue(doc, row.document_id, hash);
          // 本机编辑先提交正文，历史随后归档。未获证明时保留既有本机投影，发布端仍须等待证明。
          if (
            source === "capture" &&
            row.state_hash === hash &&
            row.projection_revision === row.revision &&
            (issue === "REPLICA_CONTENT_LEGACY_PROOF_MISSING" ||
              issue === "REPLICA_CONTENT_HISTORY_HASH_MISMATCH")
          )
            continue;
          if (issue) {
            const error = new Error(`${issue}: 正文完整结构或稳定身份不匹配，原输入保留`);
            diagnoseReplicaDatabase(
              db,
              "apply",
              "unconfirmed",
              {
                table: "content_document_states",
                reason: "history-proof",
                documentHash: replicaDiagnosticId(row.document_id),
                rowHash: hash,
              },
              error
            );
            throw error;
          }
          const snapshot = readNodeDocument(doc);
          const contracts = doc.getMap("node-tree:contracts").toJSON() as ContentContractDictionary;
          if (!pending)
            for (const table of titleTables) {
              const field = table.fields.find(
                field => field.columns.length === 1 && field.columns[0] === "title"
              );
              const projected = field?.codec && standardReplicaCodecs[field.codec]?.projectedSql;
              const rows = (
                db
                  .prepare(`SELECT * FROM "${table.name}" WHERE content_id=? AND title IS NOT ?`)
                  .all(contentId, snapshot.title) as Record<
                  string,
                  import("../driver").NativeScalar
                >[]
              ).filter(
                row =>
                  !projected ||
                  projected(
                    Object.fromEntries(
                      Object.entries(row).map(([key, value]) => [key, sqlValue(value)])
                    )
                  )
              );
              if (!rows.length) continue;
              const update = db.prepare(
                `UPDATE "${table.name}" SET title=? WHERE ${table.primaryKey.map(key => `"${key}" IS ?`).join(" AND ")}`
              );
              withReplicaInstallScope(db, () => {
                for (const row of rows)
                  changed =
                    Boolean(
                      update.run(snapshot.title, ...table.primaryKey.map(key => row[key]!)).changes
                    ) || changed;
              });
            }
          if (row.state_hash === hash && row.projection_revision === row.revision) continue;
          const saved = documents.commit(
            projectionDatabase,
            contentId,
            { documentId: row.document_id, content: snapshot.content as ContentNode[], contracts },
            {
              expectedRevision: row.revision,
              installDocument: true,
              projection: true,
              preserveUpdateTime: true,
              applyRelations: (removed, added) => {
                relationsChanged ||= removed.length > 0 || added.length > 0;
                for (const { target } of [...removed, ...added])
                  entities.relation(target.kind, target.entityId);
              },
              count: access.count(snapshot.content),
            }
          );
          db.prepare(
            "UPDATE content_documents SET state_established=1 WHERE content_id=? AND state_established=0"
          ).run(contentId);
          db.prepare(
            "UPDATE content_document_states SET projection_revision=?,state_hash=? WHERE content_id=?"
          ).run(saved.revision, hash, contentId);
          changed = true;
        } finally {
          doc.destroy();
        }
      }
      const historyTables = history.apply(changes);
      if (diary && diaryTargets) changed = diary.apply(diaryTargets.ids) || changed;
      if (!scope?.entities && (!ownersUnchanged || relationsChanged))
        changed = entities.apply(changes, source, logicalTables) || changed;
      return changed ? tables : historyTables;
    },
  };
}
