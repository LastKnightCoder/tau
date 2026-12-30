import * as Y from "yjs";
import { createHash } from "node:crypto";
import {
  collectNodeDocumentResources,
  prepareNodeResourceUpdate,
  readDocumentIdentity,
  storedContentResourceLookup,
  type SourceBinding,
} from "@tau/collaboration";
import type Database from "better-sqlite3";
import { ContentIdentityTable } from "@tau/database-replication/main/entity-identities";
import { RESOURCE_REFERENCE_PREFIX, resourceReferenceId } from "@tau/db-schema/replication";
import { ContentDocumentTable } from "../tables/content-document";
import { ContentDocumentStateTable } from "../tables/content-document-state";
import databaseModule from "../database";
import type { ContentSessionRuntime } from ".";
import type { RuntimeSession } from "../collaboration/types";
import type { CandidateResources } from "./node-references";
import { assertManagedResource, localContentResourceLookup } from "./resource-input-guard";
import { isLegacyResourcePreparation, preserveBeforeMissingReplacement } from "./legacy-resources";
import { localContentHistoryId } from "../collaboration/session-identity";
import { activationDiagnostics } from "../database-replication/activation-diagnostics";
import { verifyResourceMigration } from "./prepare-history";
import { appendResourceCheckpoint, replacedPathCleanup } from "./resource-history";
import {
  prepareLibraryResourceReference,
  type ContentResourceRecovery,
} from "./resource-reference";

export function readPriorSessionContent(db: Database.Database, source: SourceBinding) {
  if (
    !source.contentDocumentId ||
    !source.librarySourceId ||
    source.librarySourceId !== ContentIdentityTable.library(db)?.sourceId
  )
    return null;
  const binding = db
    .prepare(`SELECT s.state_hash FROM contents c
    JOIN content_documents d ON d.content_id=c.id
    LEFT JOIN content_document_states s ON s.content_id=c.id AND s.projection_revision=d.revision
    WHERE c.id=? AND c.create_time=? AND d.document_id=?`)
    .get(source.contentId, source.contentCreatedAt, source.contentDocumentId) as
    | { state_hash: string | null }
    | undefined;
  if (!binding) return null;
  const previous = ContentDocumentTable.read(db, source.contentId);
  return previous?.documentId === source.contentDocumentId
    ? {
        ...previous,
        librarySourceId: source.librarySourceId,
        stateHash: binding.state_hash,
        checkpoint: () => ContentDocumentStateTable.read(db, source.contentId),
      }
    : null;
}

function backupContent(backup: Database.Database, source: SourceBinding) {
  const stored = readPriorSessionContent(backup, source);
  if (stored || !source.librarySourceId) return stored;
  // 首次打开才分配文档身份的旧正文，只接受同源原行里声明过的附件。
  const raw = backup
    .prepare(`SELECT c.content FROM contents c
    JOIN library_identity l ON l.id=1 AND l.source_id=?
    WHERE c.id=? AND c.create_time=?
    AND NOT EXISTS (SELECT 1 FROM content_documents WHERE content_id=c.id)`)
    .pluck()
    .get(source.librarySourceId, source.contentId, source.contentCreatedAt);
  if (typeof raw !== "string") return null;
  const content: unknown = JSON.parse(raw);
  return Array.isArray(content) ? { content } : null;
}

export async function prepareReplicaResourceReference(
  runtime: Pick<ContentSessionRuntime, "assets">,
  session: RuntimeSession,
  reference: string,
  check: () => void,
  field = "",
  required: boolean | ContentResourceRecovery = false,
  retained?: (reference: string) => boolean
) {
  const source = session.info.source;
  if (
    !source ||
    session.info.mode !== "local" ||
    (!required && !databaseModule.replicaIncludes(source.databaseName, "resource_blobs"))
  )
    return reference;
  check();
  const db = databaseModule.getDatabase(source.databaseName);
  if (!db) throw new Error("资源所属资料库未连接");
  return prepareLibraryResourceReference(
    { db, name: source.databaseName },
    reference,
    value => runtime.assets.resolveLocalFile(value, session.info.id),
    check,
    field,
    retained,
    typeof required === "object" ? required : "import"
  );
}

export async function prepareReplicaSessionResources(
  runtime: ContentSessionRuntime,
  session: RuntimeSession,
  check: () => void,
  required = false
) {
  const source = session.info.source;
  if (
    !source ||
    session.info.mode !== "local" ||
    (!required && !databaseModule.replicaIncludes(source.databaseName, "resource_blobs"))
  )
    return;
  const database = databaseModule.getDatabase(source.databaseName);
  if (!database?.open) throw new Error("资源所属资料库未连接");
  const retained = storedContentResourceLookup(() => readPriorSessionContent(database, source));
  const assertCurrent = () => {
    check();
    const db = databaseModule.getDatabase(source.databaseName);
    if (
      !db?.open ||
      db !== database ||
      runtime.sessions.get(session.info.id) !== session ||
      session.info.source !== source ||
      session.info.leaving
    )
      throw new Error("资源准备期间正文来源已变化，原输入保留");
  };
  assertCurrent();
  if (!required) {
    const references = collectNodeDocumentResources(session.doc);
    if (!references.length) return;
    // 已托管资源仍须查清单，远程链接仍走地址校验。没有本机路径时避免为无改动的投影重建正文。
    const version = session.projectionVersion?.state;
    if (
      version !== undefined &&
      references.every(
        reference => reference.startsWith(RESOURCE_REFERENCE_PREFIX) || /^https?:/i.test(reference)
      )
    ) {
      let unchanged = true;
      for (const reference of references) {
        if (
          (await prepareReplicaResourceReference(
            runtime,
            session,
            reference,
            assertCurrent,
            "",
            required,
            retained
          )) !== reference
        ) {
          unchanged = false;
          break;
        }
      }
      assertCurrent();
      if (unchanged && version === session.projectionVersion?.state) return;
    }
  }
  const legacy = /^local:[a-f0-9]{64}$/.test(readDocumentIdentity(session.doc).documentId);
  let checkBeforeAppend: (() => void) | undefined;
  let clearReplacedPaths: ((doc: Y.Doc) => void) | undefined;
  await runtime.contentUpdates().apply(
    session,
    {
      bytes: Y.encodeStateAsUpdate(session.doc).byteLength,
      build: async () => {
        const migrated = new Map<string, string>();
        const missingChecks: Array<() => void> = [];
        let backedUp: ((reference: string) => boolean) | undefined;
        const recovery: ContentResourceRecovery = {
          backedUp: (backup, reference) => {
            backedUp ??= localContentResourceLookup(() => backupContent(backup, source));
            return backedUp(reference);
          },
          onMissing: check => missingChecks.push(check),
        };
        const update = await prepareNodeResourceUpdate(
          Y.encodeStateAsUpdate(session.doc),
          async (reference, field) => {
            const next = await prepareReplicaResourceReference(
              runtime,
              session,
              reference,
              assertCurrent,
              field,
              required ? recovery : false,
              retained
            );
            if (legacy && next !== reference && next.startsWith(RESOURCE_REFERENCE_PREFIX))
              migrated.set(
                createHash("sha256").update(reference).digest("hex"),
                resourceReferenceId(next)
              );
            return next;
          },
          assertCurrent
        );
        checkBeforeAppend = undefined;
        if (update && (legacy || missingChecks.length)) {
          const verify = await verifyResourceMigration(
            runtime,
            database,
            session,
            assertCurrent,
            migrated
          );
          checkBeforeAppend = missingChecks.length
            ? () =>
                preserveBeforeMissingReplacement(database, source.contentId, verify, missingChecks)
            : verify;
        }
        return update;
      },
      checkBeforeAppend: () => checkBeforeAppend?.(),
      commit: candidate => {
        if (!isLegacyResourcePreparation(database) && !legacy) return;
        // 只清理本次替换的属性。缓存与增量同事务落盘，重试时不能把原路径带进检查点。
        if (isLegacyResourcePreparation(database)) {
          clearReplacedPaths = replacedPathCleanup(session.doc, candidate);
          clearReplacedPaths(candidate);
        }
        if (legacy) {
          const id = localContentHistoryId(source);
          if (!id) throw new Error("资源迁移缺少正文历史身份");
          appendResourceCheckpoint(
            runtime.store.history,
            id,
            ContentDocumentStateTable.capture(session.doc),
            ContentDocumentStateTable.capture(candidate)
          );
        }
        runtime.store.compact(session.info.id, candidate);
      },
      history: false,
    },
    assertCurrent,
    legacy ? () => activationDiagnostics()?.resourceMigrationCommitted(source.contentId) : undefined
  );
  if (clearReplacedPaths) {
    clearReplacedPaths(session.doc);
    assertCurrent();
  }
}

export async function prepareReplicaCandidateResources(
  runtime: Pick<ContentSessionRuntime, "assets">,
  session: RuntimeSession,
  state: Uint8Array,
  check: () => void,
  candidate?: CandidateResources | Y.Doc
) {
  const source = session.info.source;
  if (!source || session.info.mode !== "local") return null;
  const replica = databaseModule.replicaIncludes(source.databaseName, "resource_blobs");
  const resources = candidate instanceof Y.Doc ? undefined : candidate;
  if (
    !replica &&
    !resources &&
    !Buffer.from(state.buffer, state.byteOffset, state.byteLength).includes(
      RESOURCE_REFERENCE_PREFIX
    )
  )
    return null;
  const database = databaseModule.getDatabase(source.databaseName);
  const retained = storedContentResourceLookup(() =>
    database ? readPriorSessionContent(database, source) : null
  );
  const assertCurrent = () => {
    check();
    if (
      !database?.open ||
      databaseModule.getDatabase(source.databaseName) !== database ||
      session.info.source !== source ||
      session.info.leaving
    )
      throw new Error("资源准备期间正文来源已变化，原输入保留");
  };
  if (!replica) {
    assertCurrent();
    if (!database || !candidate) throw new Error("正文资源候选不可用");
    const references =
      candidate instanceof Y.Doc ? collectNodeDocumentResources(candidate) : candidate.references;
    for (const reference of references) assertManagedResource(database, reference, retained);
    if (resources?.banner) assertManagedResource(database, resources.banner, retained);
    return null;
  }
  const prepare = (reference: string, field: string) =>
    prepareReplicaResourceReference(
      runtime,
      session,
      reference,
      assertCurrent,
      field,
      false,
      retained
    );
  if (!resources) return prepareNodeResourceUpdate(state, prepare, assertCurrent);

  // 工作线程已遍历可撤销节点。仍核对每个资源，只在引用实际变化时回放正文。
  const replacements = new Map<string, string>();
  for (const reference of resources.references) {
    const next = await prepare(reference, "");
    if (next !== reference) replacements.set(reference, next);
  }
  const banner = resources.banner && (await prepare(resources.banner, "bannerBg"));
  assertCurrent();
  if (!replacements.size && banner === resources.banner) return null;
  return prepareNodeResourceUpdate(
    state,
    async (reference, field) =>
      field === "bannerBg" ? (banner ?? reference) : (replacements.get(reference) ?? reference),
    assertCurrent
  );
}
