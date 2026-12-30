// @vitest-environment node
import { cleanup, host, resetAfterEach } from "./manager-node-document.mocks";
import { afterEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import log from "electron-log";
import * as Y from "yjs";
import * as preparation from "../../content-runtime/preparation-worker";
import { withLegacyResourcePreparation } from "../../content-runtime/legacy-resources";
import { ReplicaResourceFiles } from "../../database-replication/resource-files";
import { gunzipSync } from "node:zlib";
import { collectAppLog } from "../../../services/app-feedback";
import { contentExecutor } from "../../../services/content-execution";
import { BUILTIN_CONTENT_RESOURCES } from "@tau/db-schema/content-resources";
import {
  activationDiagnostics,
  traceActivation,
} from "../../database-replication/activation-diagnostics";
import { dirname, join, resolve } from "node:path";
import {
  writeFileSync,
  createReadStream,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { Worker } from "node:worker_threads";
import { once } from "node:events";
import {
  NODE_DOCUMENT_MAX_BYTES,
  NodeTree,
  createInitialNodeDocument,
  readDocumentIdentity,
  readNodeDocument,
  contentProjectionsEqual,
} from "@tau/collaboration";
import type { Descendant } from "slate";
import { prepareContentContract } from "@tau/db-schema/content-contracts";
import { sourceDraftKey } from "../content-local-state";
import { ContentDocumentTable } from "../../tables/content-document";
import { ContentDocumentStateTable } from "../../tables/content-document-state";
import { ContentDocumentIntents } from "../../tables/content-document-intents";
import ContentTable from "../../tables/content";
import { LibraryHistory } from "../../content-runtime/library-history";
import { HistoryResourceSets } from "../../content-runtime/history-resources";
import * as composition from "../../content-runtime/composition";
import { decodeHistoryPayload } from "../../history-payload";
import { ensureMainSchema } from "../../main-schema";
import ArticleTable from "../../tables/article";
import PluginDataTable from "../../tables/plugin-data";
import { unregisterContentSession } from "../content-sessions";
import { duringContentJob, setup } from "./manager-node-document.helpers";
import { must } from "../../../test-support";
import { ReplicaDriver } from "../../database-replication/driver";
import { DesktopReplicaHost } from "../../database-replication/host";
import { backupLibrary, setDesktopReplicaControl } from "../../database-replication/control";
import { ReplicaRegistrations } from "@tau/database-replication/registration";
import {
  observeMainReplicaRegistration,
  requestMainReplicaRegistrationObservation,
} from "@tau/database-replication/main/registration";
import { ReplicaStore } from "@tau/database-replication/store";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { ContentIdentityTable } from "@tau/database-replication/main/entity-identities";
import { managedReplicaDatabase } from "../../database-replication/managed";
import { contentPublicationPolicy } from "../../database-replication/content-publication";
import type { TablePolicy } from "@tau/db-schema/replication";
import {
  nativeValue,
  readResourceMaterial,
  resourceReferenceId,
  sqlValue,
} from "@tau/db-schema/replication";
import { nodeDocumentReferenceReplicaCodec } from "@tau/collaboration/replication";

afterEach(resetAfterEach);

it.runIf(Boolean(process.env.TAU_REPLICA_BUSINESS_SOURCE))(
  "真实旧库的内嵌项目引用在正文准备、删除和恢复中保留原来源及稳定身份",
  async () => {
    const filename = must(process.env.TAU_REPLICA_BUSINESS_SOURCE, "只读资料来源"),
      directory = resolve("../../output/replica-business/content-reference-business", randomUUID());
    mkdirSync(directory, { recursive: true });
    const hash = async () => {
      const digest = createHash("sha256");
      for await (const chunk of createReadStream(filename)) digest.update(chunk);
      return digest.digest("hex");
    };
    const originalHash = await hash(),
      source = new Database(filename, { readonly: true, fileMustExist: true });
    try {
      await source.backup(join(directory, "business.db"));
    } finally {
      source.close();
    }
    const f = await setup(),
      db = new Database(join(directory, "business.db"));
    host.databases.set("references", db);
    let restored = 0;
    try {
      ensureMainSchema(db);
      const records = db
        .prepare(
          "SELECT d.content_id,d.document_id,r.node_id,r.source_id,r.entity_kind,r.entity_id FROM content_entity_relations r JOIN content_documents d USING(document_id) ORDER BY d.content_id,r.node_id"
        )
        .all() as {
        content_id: number;
        document_id: string;
        node_id: string;
        source_id: string;
        entity_kind: string;
        entity_id: string;
      }[];
      expect(records.length).toBeGreaterThan(0);
      for (const id of new Set(records.map(record => record.content_id))) {
        const expected = records.filter(record => record.content_id === id),
          before = must(ContentDocumentTable.read(db, id), "真实正文");
        const result = await f.sessionRuntime.prepareContent({ db, name: "references" }, id);
        expect(result).toMatchObject({ status: "prepared", pending: false });
        const checkpoint = must(ContentDocumentStateTable.read(db, id), "已准备状态"),
          value = { kind: "values" as const, values: [sqlValue(checkpoint.state)] };
        const refs = nodeDocumentReferenceReplicaCodec.references?.(value) ?? [];
        for (const record of expected) {
          const ref = refs.find(reference => {
            const tuple: [string, { values: unknown[] }][] = JSON.parse(reference.target.key);
            const fields = new Map(tuple.map(([key, field]) => [key, field.values[0]]));
            return (
              JSON.stringify(fields.get("entity_id")) ===
                JSON.stringify(sqlValue(record.entity_id)) &&
              JSON.stringify(fields.get("entity_kind")) ===
                JSON.stringify(sqlValue(record.entity_kind))
            );
          });
          expect(ref).not.toBeUndefined();
          expect(
            db
              .prepare("SELECT 1 FROM entity_identities WHERE entity_kind=? AND entity_id=?")
              .get(record.entity_kind, record.entity_id)
          ).toEqual({ 1: 1 });
        }
        const bytes = nativeValue(nodeDocumentReferenceReplicaCodec.toSql(value)[0]);
        if (!(bytes instanceof Uint8Array)) throw new Error("正文存储类型未还原二进制");
        const doc = ContentDocumentStateTable.restore({
            hash: createHash("sha256").update(bytes).digest("hex"),
            state: bytes,
          }),
          tree = new NodeTree(doc);
        try {
          expect(contentProjectionsEqual(readNodeDocument(doc).content, before.content)).toBe(true);
          for (const record of expected) {
            expect(tree.properties(record.node_id).toJSON().entityRef).toEqual({
              sourceId: record.source_id,
              kind: record.entity_kind,
              entityId: record.entity_id,
            });
            const deletion = tree.removeNodes([record.node_id], "pressure");
            expect(
              nodeDocumentReferenceReplicaCodec.references?.({
                kind: "values",
                values: [sqlValue(ContentDocumentStateTable.capture(doc).state)],
              })
            ).toEqual(refs);
            if (!deletion) throw new Error("未产生删除标记");
            tree.restoreRemoval([record.node_id], deletion, "pressure");
            restored++;
          }
        } finally {
          tree.dispose();
          doc.destroy();
        }
      }
      expect(await hash()).toBe(originalHash);
      expect(db.pragma("foreign_key_check")).toEqual([]);
      expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
      writeFileSync(
        join(directory, "summary.json"),
        JSON.stringify(
          {
            status: "passed",
            documents: new Set(records.map(record => record.content_id)).size,
            retainedReferences: records.length,
            removedAndRestored: restored,
            sourceUnchanged: true,
            fullObjectiveComplete: false,
          },
          null,
          2
        )
      );
    } finally {
      for (const session of f.localSessions.values())
        if (session.info.source?.databaseName === "references") {
          unregisterContentSession(session);
          session.awareness.destroy();
          session.doc.destroy();
          f.localSessions.delete(session.info.id);
        }
      host.databases.delete("references");
      db.close();
    }
  },
  120000
);

type Fixture = Awaited<ReturnType<typeof setup>>;
const binding = (f: Fixture) => ({ db: f.db, name: "library" });
function addColdContent(f: Fixture, id: number) {
  const before = must(ContentDocumentTable.read(f.db, 7), "初始正文");
  f.db
    .prepare(
      "INSERT INTO contents(id,create_time,update_time,content,count,ref_count) VALUES(?,1,1,'[]',0,1)"
    )
    .run(id);
  ContentDocumentTable.commit(
    f.db,
    id,
    { ...before, documentId: `cold-${id}` },
    { installDocument: true, count: 2 }
  );
  f.db
    .prepare(
      "INSERT INTO articles(id,title,create_time,update_time,content_id) VALUES(?,'原有标题',1,1,?)"
    )
    .run(id, id);
}
function stored(f: Fixture, id: number) {
  const doc = ContentDocumentStateTable.restore(
    must(ContentDocumentStateTable.read(f.db, id), "主库检查点")
  );
  cleanup.push(() => doc.destroy());
  return doc;
}
function body(f: Fixture, id: number) {
  return readNodeDocument(stored(f, id))
    .content[0].children?.map(node => node.text)
    .join("");
}

async function publicationReplica(raw: Database.Database) {
  const driver = new ReplicaDriver({}, raw);
  const facts = new Set([
    "contents",
    "articles",
    "content_documents",
    "content_document_states",
    "content_contract_definitions",
  ]);
  const policies: Record<string, TablePolicy> = Object.fromEntries(
    readReplicationCatalog(raw).map(table => [
      table.name,
      facts.has(table.name)
        ? {
            triggerRoles: Object.fromEntries(
              table.triggers.map(trigger => [trigger.name, "fact" as const])
            ),
          }
        : { scope: "local" as const },
    ])
  );
  policies.contents = {
    ...policies.contents,
    columnScopes: { content: "projection", count: "projection", ref_count: "projection" },
  };
  policies.articles = {
    ...policies.articles,
    references: [{ columns: ["content_id"], targetTable: "contents", targetColumns: ["id"] }],
  };
  policies.content_documents = { ...policies.content_documents, identity: "natural" };
  policies.content_document_states = { ...policies.content_document_states, identity: "natural" };
  return ReplicaStore.open(
    driver,
    { source: "isolated-business", epoch: "initial", actor: "business-publication" },
    policies,
    undefined,
    undefined,
    {},
    { publicationPolicy: contentPublicationPolicy }
  );
}

function legacyImage(db: Database.Database, available = true) {
  const file = join(host.dir, "resources", "legacy.png");
  mkdirSync(dirname(file), { recursive: true });
  if (available) writeFileSync(file, "original");
  const files = new ReplicaResourceFiles(
    {
      driver: { db },
      write: body => db.transaction(() => body(db))(),
    },
    join(host.dir, "replica-resources")
  );
  host.resources.set("library", files);
  return { file, files };
}

async function legacyResourceFixture() {
  const f = await setup();
  const session = f.sessionRuntime.requireSession(f.localId);
  const { db } = f;
  const { file, files } = legacyImage(db);
  const doc = session.doc;
  const document = readDocumentIdentity(doc).documentId;
  doc.getMap("meta").set("documentId", "local:" + "b".repeat(64));
  doc.getMap("meta").set("bannerBg", file);
  const base = ContentDocumentStateTable.capture(doc);
  const vector = Y.encodeStateVector(doc);
  doc.getText("title").insert(0, "旧正文");
  const edited = ContentDocumentStateTable.capture(doc);
  const history = JSON.stringify([session.info.source?.librarySourceId, document]);
  f.localStore.history.append(history, {
    operationId: "original-edit",
    actor: { actorId: "local", actorName: "本机" },
    previousRevision: base.hash,
    revision: edited.hash,
    update: Y.encodeStateAsUpdate(doc, vector),
    before: () => base.state,
    after: () => edited.state,
    mergeable: false,
  });
  f.localStore.compact(f.localId, doc);
  await f.local.project(session);
  const prepare = async () =>
    withLegacyResourcePreparation(
      db,
      async () =>
        (await f.sessionRuntime.prepareContentPage(binding(f), { prepareResources: true }))
          .results[0]
    );
  const previousRelease = async (extraEdit = false) => {
    // 旧版把清理后的状态写进缓存和检查点，却漏掉了对应的历史版本。
    const old = ContentDocumentStateTable.restore(edited);
    const priorDeletes = Y.createDeleteSetFromStructStore(old.store);
    try {
      old.getMap("meta").set("bannerBg", await files.importFile(file));
      Y.tryGc(
        Y.createDeleteSetFromStructStore(old.store),
        old.store,
        item => item.parentSub === "bannerBg" && !Y.isDeleted(priorDeletes, item.id)
      );
      if (extraEdit) {
        old.getText("title").insert(0, "临");
        old.getText("title").delete(0, 1);
      }
      const saved = ContentDocumentStateTable.capture(old);
      f.localStore.compact(f.localId, old);
      db.prepare("UPDATE content_document_states SET state=?,state_hash=? WHERE content_id=7").run(
        saved.state,
        saved.hash
      );
      unregisterContentSession(session);
      session.awareness.destroy();
      session.doc.destroy();
      f.localSessions.delete(f.localId);
      return saved;
    } finally {
      old.destroy();
    }
  };
  return { f, document, history, file, prepare, previousRelease, edited };
}

function archiveLegacyBranch(
  f: Fixture,
  document: string,
  seed: ReturnType<typeof ContentDocumentStateTable.capture>,
  edit: (doc: Y.Doc) => void,
  source = document
) {
  const doc = ContentDocumentStateTable.restore(seed);
  try {
    edit(doc);
    const { hash, state } = ContentDocumentStateTable.capture(doc);
    const metadata = JSON.stringify({ kind: "baseline", time: 0 });
    const key = "observed-base:" + JSON.stringify([source, hash, metadata]);
    const id = JSON.stringify([document, key]);
    f.db
      .prepare(`INSERT INTO content_history_versions(id,document_id,sequence,version_key,checkpoint,metadata,state)
      SELECT ?,?,coalesce(max(sequence),-1)+1,?,1,?,? FROM content_history_versions WHERE document_id=?`)
      .run(id, document, key, metadata, state, document);
    return { id, state };
  } finally {
    doc.destroy();
  }
}

// 旧版重建会话后，现稿已经落盘，但缓存历史只留有其他基线的编辑。
async function missingCurrentBaseline(branches = 1, image?: "available" | "missing") {
  const f = await setup();
  const session = f.sessionRuntime.requireSession(f.localId);
  const { doc } = session;
  const document = readDocumentIdentity(doc).documentId;
  const history = JSON.stringify([session.info.source?.librarySourceId, document]);
  doc.getMap("meta").set("documentId", f.localId);
  const seed = ContentDocumentStateTable.capture(doc);
  for (let index = 0; index < branches; index++) {
    const branch = ContentDocumentStateTable.restore(seed);
    try {
      branch.getMap("meta").set("baselineId", randomUUID());
      const before = ContentDocumentStateTable.capture(branch);
      const vector = Y.encodeStateVector(branch);
      branch.getText("title").insert(0, `旧稿 ${index}`);
      const after = ContentDocumentStateTable.capture(branch);
      f.localStore.history.append(history, {
        operationId: randomUUID(),
        actor: { actorId: "local", actorName: "本机" },
        previousRevision: before.hash,
        revision: after.hash,
        update: Y.encodeStateAsUpdate(branch, vector),
        before: () => before.state,
        after: () => after.state,
        mergeable: false,
      });
    } finally {
      branch.destroy();
    }
  }
  if (image) doc.getMap("meta").set("bannerBg", legacyImage(f.db, image === "available").file);
  const current = image ? ContentDocumentStateTable.capture(doc) : seed;
  f.localStore.compact(f.localId, doc);
  if (image) {
    // 冷启动恢复的会话还未首次对账，必须用上次保存的检查点和耐久缓存核验。
    await f.local.project(session);
    expect(ContentDocumentStateTable.read(f.db, 7)?.hash).toBe(current.hash);
    unregisterContentSession(session);
    session.awareness.destroy();
    doc.destroy();
    f.localSessions.delete(f.localId);
  } else {
    f.db
      .prepare("UPDATE content_document_states SET state=?,state_hash=? WHERE content_id=7")
      .run(current.state, current.hash);
  }
  const prepare = (backup?: Database.Database, check?: () => void) =>
    withLegacyResourcePreparation(
      f.db,
      async () =>
        (await f.sessionRuntime.prepareContentPage(binding(f), { prepareResources: true, check }))
          .results[0],
      backup
    );
  const recover = async (check?: () => void) => {
    const backup = new Database(await backupLibrary(f.db), { readonly: true, fileMustExist: true });
    try {
      return await prepare(backup, check);
    } finally {
      backup.close();
    }
  };
  const versions = () =>
    f.db
      .prepare(`SELECT v.*,r.data FROM content_history_versions v
        LEFT JOIN content_history_resources r ON v.id=r.version_id WHERE document_id=? ORDER BY sequence`)
      .all(document);
  const restored = () =>
    f.db
      .prepare(`SELECT v.id,v.previous_id,v.target_id,v.metadata ->> '$.kind' AS kind
        FROM content_history_versions v JOIN content_history_resources r ON r.version_id=v.id
        WHERE document_id=? AND r.data ->> '$.stateHash'=
          (SELECT state_hash FROM content_document_states WHERE content_id=7)`)
      .all(document) as { id: string }[];
  return { f, document, history, current, prepare, recover, versions, restored };
}

// 在真实清单生成后注入并发写，避免依赖定时器调度。
function duringBaselineRecovery(change: () => void) {
  const original = HistoryResourceSets.prototype.recoveryManifest;
  vi.spyOn(HistoryResourceSets.prototype, "recoveryManifest").mockImplementationOnce(function (
    this: HistoryResourceSets,
    ...args
  ) {
    const manifest = original.apply(this, args);
    change();
    return manifest;
  });
}

describe("旧正文缺少当前基线", () => {
  it.each(["首次启用", "已登记恢复", "备份失败", "同名备份被替换"])(
    "%s时仅首次成功备份可补建起点",
    async mode => {
      const { f, restored } = await missingCurrentBaseline();
      vi.spyOn(composition, "getLocalContentRuntime").mockReturnValue(f.sessionRuntime);
      const values = new Map<string, string>();
      const registrations = new ReplicaRegistrations({
        read: async key => values.get(key),
        compare: async (key, expected, value) => {
          if (values.get(key) !== expected) return false;
          values.set(key, value);
          return true;
        },
      });
      const generation = randomUUID();
      const providerId = "control.bytes";
      const ready = new Error("模拟正文准备完成后中止登记");
      let replaced = false;
      const attempt = (activationId?: string, intentId?: string) =>
        setDesktopReplicaControl({
          name: "library",
          database: f.db,
          generation,
          locationId: "location",
          connection: { databaseName: "library", connectionId: "connection" },
          registrations,
          policies: () => ({ content_document_states: {}, resource_blobs: {} }),
          host: new DesktopReplicaHost(
            () => undefined,
            (_, progress) => {
              if (mode === "同名备份被替换" && progress?.stage === "preparing" && !replaced) {
                // 同名同字节的文件也不能冒充本轮已校验的原件。
                const directory = join(host.dir, "backup");
                const file = join(
                  directory,
                  must(readdirSync(directory).find(name => name.endsWith(".db")))
                );
                writeFileSync(file + ".replacement", readFileSync(file));
                renameSync(file + ".replacement", file);
                replaced = true;
              }
              if (progress?.stage === "registering") throw ready;
            }
          ),
          resourceDirectory: join(host.dir, "resources"),
          request: { enabled: true, providerId, activationId, intentId },
          signal: activationId ? new AbortController().signal : undefined,
          check: () => undefined,
          assertCurrentSchema: () => undefined,
          provider: async () => {
            throw new Error("unexpected activation");
          },
          report: () => undefined,
        });
      if (mode === "备份失败") {
        writeFileSync(join(host.dir, "backup"), "blocked");
        await expect(attempt(randomUUID())).rejects.toThrow("REPLICA_BACKUP_FAILED");
        expect(restored()).toEqual([]);
      } else if (mode === "同名备份被替换") {
        await expect(attempt(randomUUID())).rejects.toThrow(
          /REPLICA_BACKUP_FAILED|REPLICA_CONTENT_HISTORY_HASH_MISMATCH/
        );
        expect(replaced).toBe(true);
        expect(restored()).toEqual([]);
      } else if (mode === "已登记恢复") {
        await backupLibrary(f.db);
        const saved = await requestMainReplicaRegistrationObservation(
          observeMainReplicaRegistration(f.db, generation),
          registrations,
          { initialization: "create", providerId }
        );
        await expect(attempt(randomUUID(), saved.intentId)).rejects.toThrow(
          "REPLICA_CONTENT_HISTORY_HASH_MISMATCH"
        );
        expect(restored()).toEqual([]);
      } else {
        await expect(attempt()).rejects.toThrow("REPLICA_CONTENT_HISTORY_HASH_MISMATCH");
        expect(restored()).toEqual([]);
        await expect(attempt(randomUUID())).rejects.toBe(ready);
        expect(restored()).toMatchObject([{ previous_id: null, kind: "baseline" }]);
      }
    }
  );

  it.each(["无本轮备份", "可写连接", "异库来源", "检查点缺失", "检查点载荷损坏", "现稿已变化"])(
    "%s时不得以本机现稿补建起点",
    async reason => {
      const { f, prepare, restored } = await missingCurrentBaseline();
      const path = await backupLibrary(f.db);
      const edit = new Database(path, { fileMustExist: true });
      try {
        if (reason === "异库来源")
          edit.exec("UPDATE library_identity SET source_id='other-library'");
        if (reason === "检查点缺失")
          edit.exec("DELETE FROM content_document_states WHERE content_id=7");
        if (reason === "检查点载荷损坏")
          edit.exec("UPDATE content_document_states SET state=X'0000' WHERE content_id=7");
        if (reason === "现稿已变化") {
          const session = f.sessionRuntime.requireSession(f.localId);
          session.doc.getText("title").insert(0, "新输入");
          f.localStore.compact(f.localId, session.doc);
          await f.local.project(session);
          expect(ContentDocumentStateTable.read(f.db, 7)?.hash).not.toBe(
            ContentDocumentStateTable.read(edit, 7)?.hash
          );
        }
      } finally {
        edit.close();
      }
      const backup = new Database(path, { readonly: reason !== "可写连接", fileMustExist: true });
      try {
        expect(await prepare(reason === "无本轮备份" ? undefined : backup)).toMatchObject({
          status: "failed",
        });
        expect(restored()).toEqual([]);
      } finally {
        backup.close();
      }
    }
  );

  it("六条旧分支完整且本机与备份一致时自动补独立起点，保留原历史和缓存，重试不重复", async () => {
    const { f, history, current, prepare, recover, versions, restored } =
      await missingCurrentBaseline(6);
    expect(await prepare()).toMatchObject({
      status: "failed",
      error: expect.stringContaining("REPLICA_CONTENT_HISTORY_HASH_MISMATCH"),
    });
    const original = versions();
    const cached = () =>
      f.localStore.db
        .prepare(`SELECT * FROM document_history_entries JOIN document_history_payloads
          USING(document_id,sequence) WHERE document_id=? ORDER BY sequence,part`)
        .all(history);
    const before = cached();
    addColdContent(f, 8);
    await f.sessionRuntime.open(f.event, { contentId: 8 });
    let closing: Promise<void> | undefined;
    duringBaselineRecovery(() => {
      // 其他正文可能完成保存并释放缓存，不应让本篇恢复失效。
      f.db.exec("UPDATE contents SET update_time=update_time+1 WHERE id=8");
      closing = f.sessionRuntime.removeSession(must(f.sessionRuntime.findContent("library", 8)));
    });
    expect(await recover()).toMatchObject({
      status: "prepared",
      pending: false,
      stateHash: current.hash,
    });
    await must(closing, "未触发其他正文关闭");
    const roots = restored();
    expect(roots).toEqual([
      { id: expect.any(String), previous_id: null, target_id: null, kind: "baseline" },
    ]);
    const proof = new HistoryResourceSets(f.db).replayVerified(roots[0].id, history);
    try {
      expect(Y.encodeStateAsUpdate(proof.doc)).toEqual(current.state);
    } finally {
      proof.doc.destroy();
    }
    expect(await recover()).toMatchObject({ status: "prepared", pending: false });
    expect(versions()).toEqual([...original, expect.objectContaining({ id: roots[0].id })]);
    expect(cached()).toEqual(before);
    expect(ContentDocumentStateTable.read(f.db, 7)?.hash).toBe(current.hash);
  });

  it("冷启动恢复含本机图片的现稿后，保留原始基线并将原件迁移到托管资源", async () => {
    const { f, history, current, recover } = await missingCurrentBaseline(1, "available");
    expect(await recover()).toMatchObject({ status: "prepared", pending: false });
    const baseline = f.db
      .prepare(`SELECT v.id FROM content_history_versions v
      JOIN content_history_resources r ON v.id=r.version_id
      WHERE v.previous_id IS NULL AND v.metadata ->> '$.kind'='baseline'
        AND r.data ->> '$.stateHash'=?`)
      .pluck()
      .get(current.hash);
    if (typeof baseline !== "string") throw new Error("缺少迁移前的现稿基线");
    const original = new HistoryResourceSets(f.db).replayVerified(baseline, history);
    try {
      expect(Y.encodeStateAsUpdate(original.doc)).toEqual(current.state);
    } finally {
      original.doc.destroy();
    }
    const reference = String(stored(f, 7).getMap("meta").get("bannerBg"));
    expect(reference).toMatch(/^tau-resource:/);
    const path = await must(host.resources.get("library")).resolve(reference);
    expect(readFileSync(must(path), "utf8")).toBe("original");
  });

  it("本机图片仅剩缺件描述时不补建现稿基线", async () => {
    const { f, current, recover, restored } = await missingCurrentBaseline(1, "missing");
    expect(await recover()).toMatchObject({ status: "failed" });
    expect(f.db.prepare("SELECT manifest ->> '$.reason' FROM resource_blobs").pluck().get()).toBe(
      "legacy-original-missing"
    );
    expect(restored()).toEqual([]);
    expect(ContentDocumentStateTable.read(f.db, 7)?.hash).toBe(current.hash);
  });

  it.each([
    "没有旧历史",
    "现有分支未合并",
    "异库分支",
    "祖先清单损坏",
    "缓存早期编辑分片损坏",
    "缓存末端编辑分片损坏",
    "缓存末端把另一条分支的增量当作起点",
    "耐久缓存缺少删除操作",
  ])("%s 时不得为现稿补建起点", async reason => {
    const { f, history, document, current, prepare, recover, restored } =
      await missingCurrentBaseline(reason === "没有旧历史" ? 0 : 2);
    expect(await prepare()).toMatchObject({ status: "failed" });
    if (reason === "缓存早期编辑分片损坏" || reason === "缓存末端编辑分片损坏") {
      const head = must(f.localStore.history.head(history), "缓存历史");
      const tampered = f.localStore.db
        .prepare("UPDATE document_history_payloads SET state=? WHERE document_id=? AND sequence=?")
        .run(Buffer.from([0, 0]), history, reason === "缓存早期编辑分片损坏" ? 1 : head.sequence);
      expect(tampered.changes).toBe(1);
    } else if (reason === "缓存末端把另一条分支的增量当作起点") {
      const tampered = f.localStore.db
        .prepare(
          "UPDATE document_history_entries SET checkpoint=1 WHERE document_id=? AND sequence=3 AND checkpoint=2"
        )
        .run(history);
      expect(tampered.changes).toBe(1);
    } else if (reason === "祖先清单损坏") {
      const tampered = f.db
        .prepare(`UPDATE content_history_resources
          SET data=json_set(data,'$.payloadHash',?)
          WHERE version_id=(SELECT previous_id FROM content_history_versions WHERE document_id=?
            AND previous_id IS NOT NULL ORDER BY sequence LIMIT 1)`)
        .run(current.hash, document);
      expect(tampered.changes).toBe(1);
    } else if (reason === "异库分支") {
      archiveLegacyBranch(
        f,
        document,
        current,
        branch => branch.getMap("meta").set("baselineId", randomUUID()),
        JSON.stringify(["other", document])
      );
    } else if (reason === "耐久缓存缺少删除操作") {
      const session = f.sessionRuntime.requireSession(f.localId);
      const { doc } = session;
      const title = doc.getText("title");
      title.insert(0, "临");
      const older = ContentDocumentStateTable.restore(ContentDocumentStateTable.capture(doc));
      title.delete(0, 1);
      f.localStore.compact(f.localId, older);
      older.destroy();
      await f.local.project(session);
    } else if (reason === "现有分支未合并") {
      archiveLegacyBranch(f, document, current, branch =>
        branch.getText("title").insert(0, "未合并")
      );
    }
    expect(await recover()).toMatchObject({ status: "failed" });
    expect(restored()).toEqual([]);
  });

  it.each(["主库历史", "耐久缓存", "缓存旧分片"])("自动恢复期间%s变化后不得提交", async input => {
    const { f, history, current, document, recover, restored } = await missingCurrentBaseline(
      input === "缓存旧分片" ? 2 : 1
    );
    let changed = false;
    duringBaselineRecovery(() => {
      if (input === "主库历史") {
        archiveLegacyBranch(f, document, current, branch =>
          branch.getMap("meta").set("baselineId", randomUUID())
        );
      } else if (input === "缓存旧分片") {
        const tampered = f.localStore.db
          .prepare(
            "UPDATE document_history_payloads SET state=? WHERE document_id=? AND sequence=0 AND part=0"
          )
          .run(Buffer.from([0, 0]), history);
        if (!tampered.changes) throw new Error("未定位到旧分片");
      } else {
        const peer = ContentDocumentStateTable.restore(current);
        try {
          const vector = Y.encodeStateVector(peer);
          peer.getText("title").insert(0, "迟到的输入");
          f.localStore.append(f.localId, Y.encodeStateAsUpdate(peer, vector));
        } finally {
          peer.destroy();
        }
      }
      changed = true;
    });
    expect(await recover()).toMatchObject({ status: "failed" });
    expect(changed).toBe(true);
    expect(restored()).toEqual([]);
    expect(ContentDocumentStateTable.read(f.db, 7)?.hash).toBe(current.hash);
  });

  it("启用已取消时不得落盘新的同步起点", async () => {
    const { prepare, recover, versions } = await missingCurrentBaseline();
    expect(await prepare()).toMatchObject({ status: "failed" });
    const original = versions();
    const controller = new AbortController();
    duringBaselineRecovery(() => controller.abort());
    await expect(recover(() => controller.signal.throwIfAborted())).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(versions()).toEqual(original);
  });

  it.each(["写入失败", "回放不符"])("起点清单%s时回滚历史，重试后可恢复", async reason => {
    const { f, prepare, recover, versions } = await missingCurrentBaseline();
    expect(await prepare()).toMatchObject({ status: "failed" });
    const original = versions();
    const failure =
      reason === "写入失败"
        ? "SELECT RAISE(ABORT,'manifest interrupted')"
        : "UPDATE content_history_resources SET data='{}' WHERE version_id=new.version_id";
    f.db.exec(`CREATE TEMP TRIGGER reject_manifest AFTER INSERT ON content_history_resources
      BEGIN ${failure}; END`);
    expect(await recover()).toMatchObject({ status: "failed" });
    expect(versions()).toEqual(original);
    f.db.exec("DROP TRIGGER reject_manifest");
    expect(await recover()).toMatchObject({ status: "prepared", pending: false });
  });
});

describe("首次启用时正文托管引用缺清单", () => {
  async function fixture({
    deleted = false,
    history,
  }: { deleted?: boolean; history?: "未建清单" | "已建清单" } = {}) {
    const image = await prepareContentContract("test.image", {
      type: "image",
      dataVersion: 1,
      kind: "block",
      isVoid: true,
      resources: [{ path: "url", kind: "image" }],
    });
    const f = await setup(false, undefined, {
      documentId: "legacy-image",
      contracts: { [image.id]: image.contract },
      content: [
        {
          type: "image",
          collabId: "photo",
          tauContract: image.id,
          url: "https://example.org/image.png",
          children: [{ text: "" }],
        },
      ],
    });
    const { db } = f;
    const directory = join(host.dir, "resources");
    const files = new ReplicaResourceFiles(
      { driver: { db }, write: body => db.transaction(() => body(db))() },
      directory
    );
    host.resources.set("library", files);
    const input = join(host.dir, "photo.png");
    writeFileSync(input, "original");
    const reference = await files.importFile(input);
    rmSync(input);
    const id = resourceReferenceId(reference);
    const session = f.sessionRuntime.requireSession(f.localId);
    const tree = new NodeTree(session.doc);
    tree.setProperties("photo", { url: reference }, "user");
    if (deleted) tree.removeNode("photo", "user");
    tree.dispose();
    f.localStore.compact(f.localId, session.doc);
    await f.local.project(session);
    const original = must(ContentDocumentStateTable.read(db, 7));
    const version =
      history &&
      archiveLegacyBranch(f, must(ContentDocumentTable.read(db, 7)).documentId, original, doc =>
        doc.getText("title").insert(0, "过去")
      );
    if (version && history === "已建清单") {
      const material = new HistoryResourceSets(db).prepareVersion(version.id);
      expect(material.resources).toContain(id);
    }
    // 反馈 257c5eea 中，正文检查点含托管引用，主库却找不到对应清单。
    db.prepare("DELETE FROM resource_blobs WHERE id=?").run(id);
    rmSync(join(directory, "chunks"), { recursive: true });
    const prepare = async (withBackup = true) => {
      const backup = withBackup
        ? new Database(await backupLibrary(db), { readonly: true, fileMustExist: true })
        : undefined;
      try {
        return await withLegacyResourcePreparation(
          db,
          async () =>
            (await f.sessionRuntime.prepareContentPage(binding(f), { prepareResources: true }))
              .results[0],
          backup
        );
      } finally {
        backup?.close();
      }
    };
    return {
      f,
      db,
      files,
      reference,
      original,
      version,
      prepare,
      blob: join(directory, "blobs", id + ".bin"),
      flat: join(directory, "tau-blob-" + id + ".bin"),
    };
  }

  it.each(["blobs", "flat"])("仅剩 %s 原件时补回同一清单并能读回原件", async layout => {
    const { f, files, reference, original, prepare, blob, flat } = await fixture();
    if (layout === "flat") renameSync(blob, flat);
    const result = await prepare();
    expect(result, JSON.stringify(result)).toMatchObject({ status: "prepared", pending: false });
    expect(ContentDocumentStateTable.read(f.db, 7)?.hash).toBe(original.hash);
    expect(readFileSync(must(await files.resolve(reference)), "utf8")).toBe("original");
  });

  function expectOriginalArchived(db: Database.Database, state: Uint8Array) {
    const recovered = db
      .prepare(`SELECT p.data FROM recovery_records r JOIN recovery_record_parts p
        ON p.record_id=r.id WHERE r.table_name='content_document_states' ORDER BY r.id,p.part_index`)
      .pluck()
      .all() as Buffer[];
    expect(Buffer.concat(recovered).includes(Buffer.from(state))).toBe(true);
  }

  it("缺件替换已写缓存但投影失败时，原检查点已有独立的恢复记录", async () => {
    const { f, db, blob, original, prepare } = await fixture();
    rmSync(blob);
    db.exec(`CREATE TEMP TRIGGER reject_projection BEFORE UPDATE ON content_document_states
      WHEN NEW.state_hash<>OLD.state_hash BEGIN SELECT RAISE(ABORT,'projection interrupted'); END`);
    expect(await prepare()).toMatchObject({
      status: "failed",
      error: expect.stringContaining("projection interrupted"),
    });
    expect(ContentDocumentStateTable.read(db, 7)?.hash).toBe(original.hash);
    const cached = f.localStore.load(f.localId);
    try {
      expect(ContentDocumentStateTable.capture(cached.doc).hash).not.toBe(original.hash);
      expectOriginalArchived(db, original.state);
    } finally {
      cached.doc.destroy();
    }
  });

  it.each([false, true])(
    "缺失原件时保留原始检查点与节点，重试不重复迁移（删除标记 %s）",
    async deleted => {
      const { f, db, reference, original, prepare, blob } = await fixture({ deleted });
      rmSync(blob);
      const result = await prepare();
      expect(result, JSON.stringify(result)).toMatchObject({ status: "prepared", pending: false });
      const tree = new NodeTree(stored(f, 7));
      cleanup.push(() => tree.dispose());
      expect(tree.isDeleted("photo")).toBe(deleted);
      const id = resourceReferenceId(String(tree.properties("photo").get("url")));
      const raw = db.prepare("SELECT manifest FROM resource_blobs WHERE id=?").pluck().get(id);
      expect(
        readResourceMaterial(JSON.parse(String(raw)), bytes =>
          createHash("sha256").update(bytes).digest("hex")
        )
      ).toMatchObject({
        format: "tau-resource-unavailable",
        sourceId: ContentIdentityTable.library(db)?.sourceId,
        referenceHash: createHash("sha256").update(reference).digest("hex"),
        rootHash: id,
      });
      expectOriginalArchived(db, original.state);
      const migrated = must(ContentDocumentStateTable.read(db, 7));
      expect(await prepare()).toMatchObject({
        status: "prepared",
        stateHash: migrated.hash,
        pending: false,
      });
    }
  );

  it("原 ID 下的清单无效时保留冲突材料，不以缺件或新清单覆盖", async () => {
    const { db, original, reference, prepare } = await fixture();
    const id = resourceReferenceId(reference);
    const manifest = JSON.stringify({ rootHash: id });
    db.prepare("INSERT INTO resource_blobs(id,manifest) VALUES(?,?)").run(id, manifest);
    expect(await prepare()).toMatchObject({ status: "failed" });
    expect(ContentDocumentStateTable.read(db, 7)?.state).toEqual(original.state);
    expect(db.prepare("SELECT manifest FROM resource_blobs WHERE id=?").pluck().get(id)).toBe(
      manifest
    );
  });

  it.each(["未建清单", "已建清单"] as const)(
    "已封口的历史%s且依赖缺失原件时保留原历史和当前正文",
    async history => {
      const { f, db, original, blob, prepare, version } = await fixture({ history });
      rmSync(blob);
      const archived = must(version);
      expect(await prepare()).toMatchObject({ status: "failed" });
      expect(ContentDocumentStateTable.read(db, 7)?.state).toEqual(original.state);
      expect(
        db.prepare("SELECT state FROM content_history_versions WHERE id=?").pluck().get(archived.id)
      ).toEqual(Buffer.from(archived.state));
      const cached = f.localStore.load(f.localId);
      try {
        expect(Buffer.from(ContentDocumentStateTable.capture(cached.doc).state)).toEqual(
          original.state
        );
      } finally {
        cached.doc.destroy();
      }
    }
  );

  it("补建清单落库中断后不改变正文，重试仍可从原件恢复", async () => {
    const { db, original, files, reference, prepare } = await fixture();
    db.exec(`CREATE TEMP TRIGGER reject_resource BEFORE INSERT ON resource_blobs
      BEGIN SELECT RAISE(ABORT,'resource interrupted'); END`);
    expect(await prepare()).toMatchObject({ status: "failed" });
    expect(ContentDocumentStateTable.read(db, 7)?.state).toEqual(original.state);
    expect(db.prepare("SELECT manifest FROM resource_blobs").all()).toEqual([]);
    db.exec("DROP TRIGGER reject_resource");
    expect(await prepare()).toMatchObject({ status: "prepared", pending: false });
    expect(readFileSync(must(await files.resolve(reference)), "utf8")).toBe("original");
  });

  it("缺件描述生成后原件到达时停止替换，重试复用原引用", async () => {
    const { db, blob, original, prepare, files, reference } = await fixture();
    rmSync(blob);
    db.function("restore_original", () => {
      writeFileSync(blob, "original");
      return 1;
    });
    db.exec(`CREATE TEMP TRIGGER original_arrived AFTER INSERT ON resource_blobs
      BEGIN SELECT restore_original(); END`);
    expect(await prepare()).toMatchObject({ status: "failed" });
    expect(readFileSync(blob, "utf8")).toBe("original");
    expect(ContentDocumentStateTable.read(db, 7)?.state).toEqual(original.state);
    db.exec("DROP TRIGGER original_arrived");
    expect(await prepare()).toMatchObject({ status: "prepared", stateHash: original.hash });
    expect(readFileSync(must(await files.resolve(reference)), "utf8")).toBe("original");
  });

  it.each(["同源", "异库", "复用编号"])(
    "首次打开仅有整篇正文的旧库，按%s备份核对缺件引用",
    async source => {
      const f = await setup();
      const reference = "tau-resource:" + "d".repeat(64);
      const image = { type: "image" as const, url: reference, children: [{ text: "" }] };
      const contract = await prepareContentContract("tau.image", {
        type: "image",
        kind: "block",
        isVoid: true,
        dataVersion: 1,
        resources: BUILTIN_CONTENT_RESOURCES.image,
      });
      // 无窗口环境仅提供内容执行进程补齐的节点契约，首次建档和资源准备仍走真实路径。
      vi.spyOn(contentExecutor, "execute").mockResolvedValueOnce({
        content: [{ ...image, collabId: "photo", tauContract: contract.id }],
        contracts: { [contract.id]: contract.contract },
      });
      f.db
        .prepare("INSERT INTO contents(id,create_time,update_time,content) VALUES(8,2,2,?)")
        .run(JSON.stringify([image]));
      const path = await backupLibrary(f.db);
      if (source !== "同源") {
        const edit = new Database(path, { fileMustExist: true });
        try {
          edit.exec(
            source === "异库"
              ? "UPDATE library_identity SET source_id='other'"
              : "UPDATE contents SET create_time=1 WHERE id=8"
          );
        } finally {
          edit.close();
        }
      }
      const backup = new Database(path, { readonly: true, fileMustExist: true });
      try {
        const {
          results: [result],
        } = await withLegacyResourcePreparation(
          f.db,
          () =>
            f.sessionRuntime.prepareContentPage(binding(f), { after: 7, prepareResources: true }),
          backup
        );
        if (source !== "同源") {
          expect(result).toMatchObject({ status: "failed" });
          expect(f.db.prepare("SELECT manifest FROM resource_blobs").all()).toEqual([]);
          return;
        }
        expect(result, JSON.stringify(result)).toMatchObject({
          status: "prepared",
          pending: false,
        });
        const id = resourceReferenceId(String(readNodeDocument(stored(f, 8)).content[0].url));
        expect(
          f.db
            .prepare("SELECT manifest ->> '$.referenceHash' FROM resource_blobs WHERE id=?")
            .pluck()
            .get(id)
        ).toBe(createHash("sha256").update(reference).digest("hex"));
      } finally {
        backup.close();
      }
    }
  );

  it.each(["无本轮备份", "原件不符", "符号链接越界", "已有复制材料"])(
    "%s 时不改写原引用",
    async reason => {
      const { db, original, prepare, blob } = await fixture();
      if (reason === "原件不符") writeFileSync(blob, "changed");
      else if (reason === "符号链接越界") {
        const outside = join(host.dir, "outside");
        renameSync(dirname(blob), outside);
        symlinkSync(outside, dirname(blob), "junction");
      } else rmSync(blob);
      if (reason === "已有复制材料")
        db.exec(
          "CREATE TABLE replica_legacy_queue(payload BLOB);INSERT INTO replica_legacy_queue VALUES(x'01')"
        );
      expect(await prepare(reason !== "无本轮备份")).toMatchObject({ status: "failed" });
      expect(ContentDocumentStateTable.read(db, 7)?.state).toEqual(original.state);
      expect(db.prepare("SELECT manifest FROM resource_blobs").all()).toEqual([]);
    }
  );
});

describe("旧正文资源迁移", () => {
  it("多基线只合并当前基线全部编辑，不能忽略未覆盖的同基线分支", async () => {
    const f = await setup();
    const { doc } = f.sessionRuntime.requireSession(f.localId);
    const document = readDocumentIdentity(doc).documentId;
    doc.getMap("meta").set("documentId", "local:" + "a".repeat(64));
    const seed = ContentDocumentStateTable.capture(doc);
    const other = archiveLegacyBranch(f, document, seed, branch =>
      branch.getMap("meta").set("baselineId", randomUUID())
    );
    for (const text of ["甲", "乙"]) {
      const branch = archiveLegacyBranch(f, document, seed, fork =>
        fork.getText("title").insert(0, text)
      );
      Y.applyUpdate(doc, branch.state);
    }
    f.localStore.compact(f.localId, doc);
    const current = ContentDocumentStateTable.capture(doc);
    f.db
      .prepare("UPDATE content_document_states SET state=?,state_hash=? WHERE content_id=7")
      .run(current.state, current.hash);
    const prepare = async () =>
      (await f.sessionRuntime.prepareContentPage(binding(f), { prepareResources: true }))
        .results[0];
    expect(await prepare()).toMatchObject({ status: "prepared", stateHash: current.hash });
    const manifest = f.db
      .prepare("SELECT data FROM content_history_resources WHERE version_id=?")
      .pluck()
      .get(other.id);
    const replace = f.db.prepare("UPDATE content_history_resources SET data=? WHERE version_id=?");
    replace.run(
      JSON.stringify({ ...JSON.parse(String(manifest)), payloadHash: seed.hash }),
      other.id
    );
    expect(await prepare()).toMatchObject({ status: "failed" });
    replace.run(manifest, other.id);
    archiveLegacyBranch(f, document, seed, branch => branch.getText("title").insert(0, "丙"));
    expect(await prepare()).toMatchObject({
      status: "failed",
      error: expect.stringContaining("REPLICA_CONTENT_HISTORY_HASH_MISMATCH"),
    });
    expect(ContentDocumentStateTable.read(f.db, 7)?.hash).toBe(current.hash);
    expect(
      f.db.prepare("SELECT state FROM content_history_versions WHERE id=?").pluck().get(other.id)
    ).toEqual(Buffer.from(other.state));
  });

  it("多基线中唯一当前分支能证明旧资源迁移时只接续该分支，重试保留旧基线", async () => {
    const { f, document, edited, prepare, previousRelease } = await legacyResourceFixture();
    const saved = await previousRelease();
    // 模拟反馈中的四条历史末端，只有一条属于当前基线。
    const previous = Array.from({ length: 3 }, () =>
      archiveLegacyBranch(f, document, edited, branch =>
        branch.getMap("meta").set("baselineId", randomUUID())
      )
    );
    const restored = () =>
      f.db
        .prepare(`SELECT v.id, r.data ->> '$.stateHash' AS previousHash
      FROM content_history_versions v JOIN content_history_resources r ON r.version_id=v.previous_id
      JOIN content_history_resources current ON current.version_id=v.id
      WHERE v.document_id=? AND current.data ->> '$.stateHash'=?`)
        .all(document, saved.hash);
    expect(await prepare()).toMatchObject({ status: "prepared", stateHash: saved.hash });
    const first = restored();
    expect(first).toEqual([{ id: expect.any(String), previousHash: edited.hash }]);
    expect(await prepare()).toMatchObject({ status: "prepared", stateHash: saved.hash });
    expect(restored()).toEqual(first);
    const read = f.db.prepare("SELECT state FROM content_history_versions WHERE id=?").pluck();
    for (const { id, state } of previous) expect(read.get(id)).toEqual(Buffer.from(state));
  });

  it.each([false, true])("多基线中异库旧分支不能为当前分支补证（退役标记 %s）", async retired => {
    const { f, document, edited, prepare, previousRelease } = await legacyResourceFixture();
    const saved = await previousRelease();
    const other = archiveLegacyBranch(
      f,
      document,
      edited,
      branch => branch.getMap("meta").set("baselineId", randomUUID()),
      JSON.stringify(["other-library", document])
    );
    if (retired)
      f.db
        .prepare(`INSERT INTO content_history_retirements(version_id,document_id,version_key)
      SELECT id,document_id,version_key FROM content_history_versions WHERE id=?`)
        .run(other.id);
    expect(await prepare()).toMatchObject({
      status: "failed",
      error: expect.stringContaining("REPLICA_CONTENT_HISTORY_HASH_MISMATCH"),
    });
    expect(
      f.db
        .prepare("SELECT version_id FROM content_history_resources WHERE data ->> '$.stateHash'=?")
        .get(saved.hash)
    ).toBeUndefined();
    expect(ContentDocumentStateTable.read(f.db, 7)?.hash).toBe(saved.hash);
  });

  it("启用时保留原始编辑并能从历史完整回放清理后的检查点", async () => {
    const { f, document, prepare, edited } = await legacyResourceFixture();
    expect(await prepare()).toMatchObject({ status: "prepared", pending: false });
    const saved = must(ContentDocumentStateTable.read(f.db, 7), "迁移结果");
    expect(saved.hash).not.toBe(edited.hash);
    const archive = new LibraryHistory(f.db);
    const [last] = archive.list(document);
    const after = archive.replay(document, last.sequence);
    const before = archive.replay(document, archive.previousSequence(document, last.sequence));
    try {
      expect(ContentDocumentStateTable.capture(before).hash).toBe(edited.hash);
      expect(ContentDocumentStateTable.capture(after).hash).toBe(saved.hash);
      expect(after.getMap("meta").get("bannerBg")).toMatch(/^tau-resource:/);
    } finally {
      after.destroy();
      before.destroy();
    }
  });

  it("没有原始证明时不改写旧正文或为它生成新基线", async () => {
    const { f, history, prepare, edited } = await legacyResourceFixture();
    f.localStore.history.remove(history);
    expect(await prepare()).toMatchObject({
      status: "failed",
      error: expect.stringContaining("REPLICA_CONTENT_LEGACY_PROOF_MISSING"),
    });
    expect(f.localStore.history.head(history)).toBeUndefined();
    expect(ContentDocumentStateTable.read(f.db, 7)?.hash).toBe(edited.hash);
    expect(
      ContentDocumentStateTable.capture(f.sessionRuntime.requireSession(f.localId).doc).hash
    ).toBe(edited.hash);
  });

  it("迁移历史写入失败时缓存与检查点一起保留原件，解除故障后可重试", async () => {
    const { f, history, prepare, edited } = await legacyResourceFixture();
    f.localStore.db
      .exec(`CREATE TEMP TRIGGER fail_migration BEFORE INSERT ON document_history_payloads
      BEGIN SELECT RAISE(ABORT,'migration interrupted'); END`);
    expect(await prepare()).toMatchObject({
      status: "failed",
      error: expect.stringContaining("migration interrupted"),
    });
    expect(f.localStore.history.head(history)?.revision).toBe(edited.hash);
    expect(ContentDocumentStateTable.read(f.db, 7)?.hash).toBe(edited.hash);
    const cached = f.localStore.load(f.localId);
    try {
      expect(ContentDocumentStateTable.capture(cached.doc).hash).toBe(edited.hash);
    } finally {
      cached.doc.destroy();
    }
    f.localStore.db.exec("DROP TRIGGER fail_migration");
    expect(await prepare()).toMatchObject({ status: "prepared", pending: false });
  });

  it("只有同源原始快照时也能恢复，摘要与载荷不符时继续阻断", async () => {
    const { f, history, prepare, edited, previousRelease } = await legacyResourceFixture();
    const store = f.localStore.history;
    const baseline = store.exportVersion(history, 0);
    store.remove(history);
    store.importVersion(history, { ...baseline, revision: edited.hash });
    const saved = await previousRelease();
    expect(await prepare()).toMatchObject({
      status: "failed",
      error: expect.stringContaining("REPLICA_CONTENT_LEGACY_PROOF_MISSING"),
    });
    store.remove(history);
    store.importVersion(history, {
      ...baseline,
      revision: edited.hash,
      storage: [Buffer.from(edited.state).toString("base64")],
    });
    expect(await prepare()).toMatchObject({
      status: "prepared",
      pending: false,
      stateHash: saved.hash,
    });
  });

  it("重开后自动补齐已经迁移的资源历史，反复启用不重复写入", async () => {
    const { f, document, history, prepare, previousRelease, edited } =
      await legacyResourceFixture();
    const saved = await previousRelease();
    const head = f.localStore.history.head(history);
    const archive = new LibraryHistory(f.db);
    const verify = async () => {
      expect(await prepare()).toMatchObject({
        status: "prepared",
        pending: false,
        stateHash: saved.hash,
      });
      const latest = archive.list(document)[0];
      const after = archive.replay(document, latest.sequence);
      const before = archive.replay(document, archive.previousSequence(document, latest.sequence));
      try {
        expect(ContentDocumentStateTable.capture(after).hash).toBe(saved.hash);
        expect(ContentDocumentStateTable.capture(before).hash).toBe(edited.hash);
        expect(f.localStore.history.head(history)).toEqual(head);
        return latest.versionKey;
      } finally {
        after.destroy();
        before.destroy();
      }
    };
    const info = vi.spyOn(log, "info");
    const lastEvent = () =>
      JSON.parse(info.mock.calls.filter(([tag]) => tag === "[replica:activation]").at(-1)?.[1]);
    const recovered = await traceActivation("test", "enable", verify);
    expect(lastEvent().historyRecovery).toEqual({ verified: 1, contentIds: [7] });
    expect(await traceActivation("test", "enable", verify)).toEqual(recovered);
    expect(lastEvent().historyRecovery).toBeUndefined();
  });

  it("迁移前会话落后时不覆盖主库后来保存的编辑", async () => {
    const { f, edited, prepare } = await legacyResourceFixture();
    const newer = ContentDocumentStateTable.restore(edited);
    try {
      newer.getText("title").insert(0, "另一个窗口");
      const saved = ContentDocumentStateTable.capture(newer);
      f.db
        .prepare("UPDATE content_document_states SET state=?,state_hash=? WHERE content_id=7")
        .run(saved.state, saved.hash);
      expect(await prepare()).toMatchObject({ status: "failed" });
      expect(ContentDocumentStateTable.read(f.db, 7)?.hash).toBe(saved.hash);
      expect(
        ContentDocumentStateTable.capture(f.sessionRuntime.requireSession(f.localId).doc).hash
      ).toBe(edited.hash);
    } finally {
      newer.destroy();
    }
  });

  it("历史核验后到达的耐久增量不能被资源迁移压缩清除", async () => {
    const { f, edited, history } = await legacyResourceFixture();
    const late = ContentDocumentStateTable.restore(edited);
    const vector = Y.encodeStateVector(late);
    late.getText("title").insert(0, "待恢复");
    const delta = Y.encodeStateAsUpdate(late, vector);
    const newer = ContentDocumentStateTable.capture(late);
    late.destroy();
    let written = false;
    const info = vi.spyOn(log, "info");
    const page = await traceActivation("test", "enable", () =>
      withLegacyResourcePreparation(f.db, () =>
        f.sessionRuntime.prepareContentPage(binding(f), {
          prepareResources: true,
          check: () => {
            if (
              !written &&
              !f.localStore.db.inTransaction &&
              f.db
                .prepare(
                  "SELECT 1 FROM content_history_resources WHERE json_extract(data,'$.stateHash')=?"
                )
                .get(edited.hash)
            ) {
              written = true;
              f.localStore.append(f.localId, delta);
            }
          },
        })
      )
    );
    const event = info.mock.calls.filter(([tag]) => tag === "[replica:activation]").at(-1)?.[1];
    expect(JSON.parse(event).blockers[0]).toMatchObject({
      contentId: 7,
      step: "history-migration-append",
      detail: {
        sameSource: true,
        sameCheckpoint: true,
        sameCache: false,
        migrationCommitted: false,
      },
    });
    expect(written).toBe(true);
    const cached = f.localStore.load(f.localId);
    try {
      expect(ContentDocumentStateTable.capture(cached.doc).hash).toBe(newer.hash);
      expect(f.localStore.history.head(history)?.revision).toBe(edited.hash);
      expect(page.results[0]).toMatchObject({ status: "failed" });
    } finally {
      cached.doc.destroy();
    }
  });

  it("资源替换已写缓存但尚未投影时不覆盖另一窗口刚提交的正文", async () => {
    const { f, edited, prepare } = await legacyResourceFixture();
    const session = f.sessionRuntime.requireSession(f.localId);
    const updated = ContentDocumentStateTable.restore(edited);
    updated.getText("title").insert(0, "另一个窗口");
    const newer = ContentDocumentStateTable.capture(updated);
    updated.destroy();
    let written = false;
    session.doc.once("update", () => {
      f.db
        .prepare("UPDATE content_document_states SET state=?,state_hash=? WHERE content_id=7")
        .run(newer.state, newer.hash);
      written = true;
    });
    const info = vi.spyOn(log, "info");
    const result = await traceActivation("test", "enable", prepare);
    const event = JSON.parse(
      info.mock.calls.filter(([tag]) => tag === "[replica:activation]").at(-1)?.[1]
    );
    expect(event.blockers[0]).toMatchObject({
      detail: { migrationCommitted: true },
      causes: expect.arrayContaining([
        expect.objectContaining({ reason: "checkpoint-not-covered" }),
      ]),
    });
    expect(event.resourceMigration.contentIds).toContain(7);
    expect(written).toBe(true);
    expect(ContentDocumentStateTable.read(f.db, 7)?.hash).toBe(newer.hash);
    expect(result).toMatchObject({ status: "failed" });
    await expect(f.local.project(session)).rejects.toThrow("CONTENT_STATE_CONFLICT");
    expect(ContentDocumentStateTable.read(f.db, 7)?.hash).toBe(newer.hash);
  });

  it("另一条历史分支只有退役后继时仍拒绝从多条分支中挑选证明", async () => {
    const { f, document, prepare, previousRelease, edited } = await legacyResourceFixture();
    await previousRelease();
    const key = "base:" + edited.hash;
    const id = JSON.stringify([document, key]);
    f.db
      .prepare(`INSERT INTO content_history_versions(id,document_id,sequence,version_key,checkpoint,metadata,state)
      VALUES(?,?,0,?,1,'{"kind":"baseline","time":0}',?)`)
      .run(id, document, key, edited.state);
    // 发生退役时保留策略会同时退役基线，分支末端必须是仍保留的编辑。
    const branch = JSON.stringify([document, "op:branch"]);
    f.db
      .prepare(`INSERT INTO content_history_versions(id,document_id,sequence,version_key,previous_id,checkpoint,metadata,state)
      VALUES(?,?,1,'op:branch',?,1,'{"kind":"edit","operationId":"branch","sealed":true,"time":1}',?)`)
      .run(branch, document, id, edited.state);
    f.db
      .prepare(`INSERT INTO content_history_versions(id,document_id,sequence,version_key,previous_id,checkpoint,metadata,state,retired)
      VALUES(json_array(?,'op:retired'),?,2,'op:retired',?,1,'{"kind":"edit","sealed":true,"time":2}',NULL,1)`)
      .run(document, document, branch);
    const info = vi.spyOn(log, "info");
    expect(await traceActivation("test", "enable", prepare)).toMatchObject({
      status: "failed",
      error: expect.stringContaining("REPLICA_CONTENT_HISTORY_HASH_MISMATCH"),
    });
    const event = info.mock.calls.filter(([tag]) => tag === "[replica:activation]").at(-1)?.[1];
    const diagnostic = JSON.parse(event);
    expect(diagnostic.historyRecovery).toBeUndefined();
    const detail = diagnostic.blockers[0].detail;
    expect(detail).toMatchObject({
      multipleHeads: true,
      mergeHashMatches: false,
      rebuiltMatches: true,
    });
    expect(detail.mergeVerified).toBe(detail.mergeHeads);
    expect(event).not.toContain(document);
    expect(event).not.toContain(edited.hash);
    expect(event).not.toContain("legacy.png");
    expect(event).not.toContain("旧正文");
  });

  it.each(["替换前", "替换后"])("资源%s即使正文完全相同也拒绝其他资料库的基线", async stage => {
    const { f, document, history, prepare, previousRelease, edited } =
      await legacyResourceFixture();
    if (stage === "替换后") await previousRelease();
    f.localStore.history.remove(history);
    const metadata = JSON.stringify({ kind: "baseline", time: 0 });
    const key =
      "observed-base:" +
      JSON.stringify([JSON.stringify(["other-library", document]), edited.hash, metadata]);
    f.db
      .prepare(`INSERT INTO content_history_versions(id,document_id,sequence,version_key,checkpoint,metadata,state)
      VALUES(json_array(?,?),?,0,?,1,?,?)`)
      .run(document, key, document, key, metadata, edited.state);
    expect(await prepare()).toMatchObject({
      status: "failed",
      error: expect.stringContaining("REPLICA_CONTENT_HISTORY_HASH_MISMATCH"),
    });
    expect(f.localStore.history.head(history)).toBeUndefined();
  });

  it("本机缓存头与归档回放矛盾时不另起基线", async () => {
    const { f, history, prepare, previousRelease } = await legacyResourceFixture();
    const saved = await previousRelease();
    f.localStore.db
      .prepare("UPDATE document_history_entries SET revision=? WHERE document_id=? AND sequence=1")
      .run(saved.hash, history);
    const head = f.localStore.history.head(history);
    expect(await prepare()).toMatchObject({
      status: "failed",
      error: expect.stringContaining("REPLICA_CONTENT_HISTORY_HASH_MISMATCH"),
    });
    expect(f.localStore.history.head(history)).toEqual(head);
    expect(ContentDocumentStateTable.read(f.db, 7)?.hash).toBe(saved.hash);
  });

  it("归档后本机历史分片与原件不符时即使头部摘要相同也拒绝补证", async () => {
    const { f, history, file, prepare, previousRelease } = await legacyResourceFixture();
    const saved = await previousRelease();
    writeFileSync(file, "different");
    expect(await prepare()).toMatchObject({ status: "failed" });
    writeFileSync(file, "original");
    const head = must(f.localStore.history.head(history), "缓存历史末端");
    f.localStore.db
      .prepare("UPDATE document_history_payloads SET state=? WHERE document_id=? AND sequence=?")
      .run(Buffer.from([0, 0]), history, head.sequence);
    expect(await prepare()).toMatchObject({
      status: "failed",
      error: expect.stringContaining("REPLICA_CONTENT_HISTORY_HASH_MISMATCH"),
    });
    expect(ContentDocumentStateTable.read(f.db, 7)?.hash).toBe(saved.hash);
    expect(f.localStore.history.head(history)).toEqual(head);
  });

  it("补证清单写入失败时回滚新增的历史，保留原件供重试", async () => {
    const { f, history, prepare, previousRelease, document } = await legacyResourceFixture();
    const saved = await previousRelease();
    const head = f.localStore.history.head(history);
    f.db.exec(`CREATE TEMP TRIGGER fail_repair BEFORE INSERT ON content_history_resources
      WHEN json_extract(new.data,'$.stateHash')=(SELECT state_hash FROM content_document_states WHERE content_id=7)
      BEGIN SELECT RAISE(ABORT,'repair interrupted'); END`);
    expect(await prepare()).toMatchObject({
      status: "failed",
      error: expect.stringContaining("repair interrupted"),
    });
    expect(f.localStore.history.head(history)).toEqual(head);
    expect(new LibraryHistory(f.db).list(document)[0].operationId).toBe("original-edit");
    f.db.exec("DROP TRIGGER fail_repair");
    expect(await prepare()).toMatchObject({
      status: "prepared",
      pending: false,
      stateHash: saved.hash,
    });
  });

  it.each([
    {
      reason: "同路径原件被替换",
      extraEdit: false,
      diagnostic: { resourceVerificationFailed: true },
    },
    {
      reason: "标题编辑后撤回但结构变化",
      extraEdit: true,
      diagnostic: { titleMatches: true, rebuiltMatches: false },
    },
  ])("$reason 时拒绝补证且保留原输入", async ({ extraEdit, diagnostic }) => {
    const { f, history, file, prepare, previousRelease } = await legacyResourceFixture();
    const saved = await previousRelease(extraEdit);
    if (!extraEdit) writeFileSync(file, "different");
    const head = f.localStore.history.head(history);
    const sessionLog = join(host.dir, "session-activation.log");
    vi.spyOn(log, "warn").mockImplementation((tag, message) => {
      if (tag === "[replica:activation]") writeFileSync(sessionLog, message);
    });
    await expect(
      traceActivation("test", "enable", async () => {
        const result = await prepare();
        if (result.status !== "failed") throw new Error("意外通过旧正文校验");
        activationDiagnostics()?.pageBlocked(result.contentId);
        throw new Error("REPLICA_BASELINE_NOT_READY: " + result.error);
      })
    ).rejects.toThrow("REPLICA_CONTENT_HISTORY_HASH_MISMATCH");
    const feedback = gunzipSync(await collectAppLog(host.dir, sessionLog)).toString();
    const event = JSON.parse(feedback.slice(feedback.indexOf("{")));
    expect(event.blockers[0]).toMatchObject({
      contentId: 7,
      step: extraEdit ? "history-recovery-rebuild" : "history-recovery-resource",
      detail: diagnostic,
      causes: expect.arrayContaining([
        expect.objectContaining({ code: "REPLICA_CONTENT_HISTORY_HASH_MISMATCH" }),
      ]),
    });
    if (!extraEdit)
      expect(event.blockers[0].causes).toContainEqual(
        expect.objectContaining({ reason: "manifest-mismatch" })
      );
    expect(event.historyRecovery).toBeUndefined();
    expect(feedback).not.toContain(file);
    expect(feedback).not.toContain(saved.hash);
    expect(feedback).not.toContain("旧正文");
    expect(feedback).not.toContain(f.localId);
    expect(feedback).not.toContain(JSON.parse(history)[0]);
    expect(f.localStore.history.head(history)).toEqual(head);
    expect(ContentDocumentStateTable.read(f.db, 7)?.hash).toBe(saved.hash);
  });
});

describe("正文后台准备", () => {
  it("启用时拒绝仅有本机回执的旧身份，补回原始历史后再确认同一检查点", async () => {
    const f = await setup();
    const session = f.sessionRuntime.requireSession(f.localId);
    const document = readDocumentIdentity(session.doc).documentId;
    session.doc.getMap("meta").set("documentId", "local:" + "a".repeat(64));
    f.localStore.compact(f.localId, session.doc);
    const current = ContentDocumentStateTable.capture(session.doc);
    f.db
      .prepare("UPDATE content_document_states SET state=?,state_hash=? WHERE content_id=7")
      .run(current.state, current.hash);
    const prepare = () =>
      f.sessionRuntime.prepareContentPage(binding(f), { prepareResources: true });
    expect((await prepare()).results).toMatchObject([
      { status: "failed", error: expect.stringContaining("REPLICA_CONTENT_LEGACY_PROOF_MISSING") },
    ]);
    const source = f.db.prepare("SELECT source_id FROM library_identity").pluck().get();
    const original = {
      entry: {
        sequence: 0,
        operationId: "baseline:0",
        time: 1,
        actorId: "",
        actorName: "",
        kind: "baseline" as const,
      },
      revision: current.hash,
      checkpoint: 0,
      storage: [Buffer.from(current.state).toString("base64")],
    };
    f.localStore.history.importVersion(JSON.stringify(["foreign", document]), original);
    const cacheId = JSON.stringify([source, document]);
    f.localStore.history.importVersion(cacheId, {
      ...original,
      storage: [Buffer.from([0, 0]).toString("base64")],
    });
    f.db
      .prepare(`INSERT INTO content_history_versions(id,document_id,version_key,checkpoint,metadata,state,retired)
      VALUES(json_array(?,'old'),?,'old',1,'{"kind":"baseline","time":0}',NULL,1)`)
      .run(document, document);
    const info = vi.spyOn(log, "info");
    try {
      const page = await traceActivation("test", "enable", prepare);
      expect(page.results).toMatchObject([
        {
          status: "failed",
          error: expect.stringContaining("REPLICA_CONTENT_HISTORY_HASH_MISMATCH"),
        },
      ]);
      const event = info.mock.calls.filter(([tag]) => tag === "[replica:activation]").at(-1)?.[1];
      expect(JSON.parse(event).blockers).toContainEqual(
        expect.objectContaining({
          contentId: 7,
          detail: expect.objectContaining({
            digestMatches: 1,
            byteMatches: 0,
            missingPayloads: 1,
            replayMatches: 0,
          }),
        })
      );
      expect(event).not.toContain(current.hash);
      expect(event).not.toContain(document);
    } finally {
      info.mockRestore();
    }
    f.localStore.db
      .prepare(
        "UPDATE document_history_payloads SET state=? WHERE document_id=? AND sequence=0 AND part=0"
      )
      .run(current.state, cacheId);
    expect((await prepare()).results).toMatchObject([
      { status: "prepared", pending: false, stateHash: current.hash },
    ]);
    f.db
      .prepare("UPDATE content_history_versions SET state=? WHERE document_id=?")
      .run(Buffer.from([0, 0]), document);
    expect((await prepare()).results).toMatchObject([
      { status: "failed", error: expect.stringContaining("REPLICA_CONTENT_HISTORY_HASH_MISMATCH") },
    ]);
  });

  it("新库补历史回执时不创建编辑会话，未保存的本机编辑仍按原会话归档", async () => {
    const f = await setup();
    const file = join(dirname(f.db.name), "paired.db");
    await f.db.backup(file);
    const paired = new Database(file);
    host.databases.set("paired", paired);
    cleanup.push(() => {
      paired.close();
    });
    paired.exec("DELETE FROM content_document_history_receipts");
    const before = must(ContentDocumentStateTable.read(paired, 7), "已接收的检查点");
    const options = { pendingOnly: true, includeUnprepared: true };
    const page = await f.sessionRuntime.prepareContentPage({ db: paired, name: "paired" }, options);
    expect(page.results).toMatchObject([{ contentId: 7, status: "prepared", pending: false }]);
    expect(
      paired
        .prepare("SELECT state_hash FROM content_document_history_receipts WHERE content_id=7")
        .pluck()
        .get()
    ).toBe(before.hash);
    expect(ContentDocumentStateTable.read(paired, 7)).toEqual(before);
    const id = f.sessionRuntime.sessionId(paired, 7, 1);
    expect(f.localStore.db.prepare("SELECT 1 FROM sessions WHERE id=?").get(id)).toBeUndefined();
    expect(
      (await f.sessionRuntime.prepareContentPage({ db: paired, name: "paired" }, options)).results
    ).toEqual([]);

    const session = must(f.localSessions.get(f.localId), "活动会话");
    const tree = new NodeTree(session.doc);
    cleanup.push(() => tree.dispose());
    tree.insertText("paragraph", 0, "未保存", {});
    f.db.exec("DELETE FROM content_document_history_receipts");
    await f.sessionRuntime.prepareContentPage(binding(f), options);
    expect(body(f, 7)).toBe("未保存正文");
  });
  it("后台准备在活动源码视图存在时保留旧归档输入，视图退出后才恢复", async () => {
    const contract = await prepareContentContract("example", {
      type: "example.source",
      dataVersion: 1,
      kind: "block",
      isVoid: true,
      collaboration: { textFields: ["code"] },
    });
    const f = await setup(false, undefined, {
      documentId: "active-source",
      contracts: { [contract.id]: contract.contract },
      content: [
        {
          type: "example.source",
          collabId: "source",
          tauContract: contract.id,
          code: "原始源码",
          children: [{ text: "" }],
        },
      ],
    });
    const session = must(f.localSessions.get(f.localId), "正在编辑的会话"),
      identity = {
        ...readDocumentIdentity(session.doc),
        workspaceId: "library",
        documentId: f.localId,
      },
      tree = new NodeTree(session.doc);
    cleanup.push(() => tree.dispose());
    f.localState.saveInputDraft(identity, "lost-view", {
      nodeId: "source",
      field: "code",
      value: "待恢复旧稿",
      revision: "old",
      sequence: 1,
    });
    f.localStore.set(sourceDraftKey("lost-view", "source", "code"), {
      value: "原始源码",
      sequence: 1,
    });
    f.localStore.metadata(session.info);
    f.localStore.compact(f.localId, session.doc);
    f.localStore.discard(f.localId, "保全旧稿");
    f.localStore.create(session.info, session.doc);
    const evidence = process.env.TAU_DESKTOP_ACTIVE_CACHE_OUTPUT;
    const snapshot = async (stage: string) => {
      if (!evidence) return;
      mkdirSync(evidence, { recursive: true });
      await f.localStore.db.backup(join(evidence, `${stage}-cache.db`));
      await f.db.backup(join(evidence, `${stage}-main.db`));
    };
    await snapshot("before");
    f.sessionRuntime.views.set("editing-view", {
      documentId: f.localId,
      windowId: 1,
      clientIds: [],
      inputIdentity: identity,
    });
    await f.sessionRuntime.prepareContent(binding(f), 7);
    expect(tree.textField("source", "code").toString()).toBe("原始源码");
    expect(f.sessionRuntime.findContent("library", 7)).toBe(session);
    expect(
      f.localStore.db
        .prepare(
          "SELECT m.record_id FROM cache_recovery_adoption_materials m JOIN recovery_records r ON r.id=m.record_id WHERE r.table_name='input_drafts'"
        )
        .all()
    ).toEqual([]);
    await snapshot("blocked");
    f.sessionRuntime.views.clear();
    await f.sessionRuntime.prepareContent(binding(f), 7);
    expect(tree.textField("source", "code").toString()).toBe("待恢复旧稿");
    expect(ContentDocumentTable.read(f.db, 7)?.content[0].code).toBe("待恢复旧稿");
    await snapshot("restored");
  });

  it.runIf(Boolean(process.env.TAU_REPLICA_BUSINESS_SOURCE))(
    "实际资料只读备份经冷写、正文准备与自动发布队列保留内容和等待边界",
    async () => {
      const sourceFile = must(process.env.TAU_REPLICA_BUSINESS_SOURCE, "只读资料来源"),
        directory = resolve(
          "../../output/replica-business/publication-queue-business",
          randomUUID()
        );
      mkdirSync(directory, { recursive: true });
      const digest = async () => {
        const hash = createHash("sha256");
        for await (const chunk of createReadStream(sourceFile)) hash.update(chunk);
        return hash.digest("hex");
      };
      const beforeHash = await digest(),
        original = new Database(sourceFile, { readonly: true, fileMustExist: true });
      try {
        await original.backup(join(directory, "data.db"));
      } finally {
        original.close();
      }
      const f = await setup(),
        raw = new Database(join(directory, "data.db"));
      ensureMainSchema(raw);
      const candidates = raw
        .prepare(`SELECT c.id FROM content_snapshots c
      JOIN content_documents d ON d.content_id=c.id LEFT JOIN content_document_states s ON s.content_id=c.id
      WHERE s.content_id IS NULL AND d.state_established=0 AND d.format_version IN(4,5)
        AND NOT EXISTS(SELECT 1 FROM collaboration_bindings b WHERE b.content_id=c.id)
        AND json_valid(c.content) AND json_extract(c.content,'$[0].type')='paragraph'
        AND length(json_extract(c.content,'$[0].children[0].text'))>0 ORDER BY c.id LIMIT 3`)
        .all() as { id: number }[];
      expect(candidates.length).toBeGreaterThan(0);
      for (const { id } of candidates)
        ArticleTable.buildArticleFromContent(raw, id, "自动发布验证");
      const store = await publicationReplica(raw),
        db = managedReplicaDatabase(store),
        name = "actual-publication";
      host.databases.set(name, db);
      cleanup.push(() => {
        for (const session of [...f.localSessions.values()]) {
          if (session.info.source?.databaseName !== name) continue;
          unregisterContentSession(session);
          session.awareness.destroy();
          session.doc.destroy();
          f.localSessions.delete(session.info.id);
        }
        host.databases.delete(name);
        if (raw.open) store.close();
      });
      const expected = new Map<number, { content: unknown[]; title: string }>();
      for (const { id } of candidates) {
        const originalContent = must(ContentDocumentTable.read(db, id), "实际正文来源"),
          content = structuredClone(originalContent.content),
          leaf = must(content[0].children?.[0], "实际段落文本");
        leaf.text = `[automatic-publication]${String(leaf.text ?? "")}`;
        ContentTable.updateContent(db, id, {
          expectedRevision: originalContent.revision,
          contracts: originalContent.contracts,
          content: content as Descendant[],
        });
        const title = `自动发布验证-${id}`;
        db.prepare("UPDATE articles SET title=? WHERE content_id=?").run(title, id);
        expected.set(id, { content, title });
      }
      expect(store.frames()).toEqual([]);
      for (const { id } of candidates) {
        const result = await f.sessionRuntime.prepareContent({ db, name }, id);
        expect(result).toMatchObject({ status: "prepared", pending: false });
        const doc = ContentDocumentStateTable.restore(
            must(ContentDocumentStateTable.read(db, id), "实际资料检查点")
          ),
          model = must(expected.get(id), "实际业务期望");
        try {
          expect(contentProjectionsEqual(readNodeDocument(doc).content, model.content)).toBe(true);
          expect(doc.getText("title").toString()).toBe(model.title);
        } finally {
          doc.destroy();
        }
      }
      for (let pass = 0; pass < 8; pass++) store.flushPublications();
      expect(raw.prepare("SELECT event_id,detail FROM replica_publication_pending").all()).toEqual(
        []
      );
      expect(store.frames().length).toBeGreaterThan(0);
      expect(db.pragma("foreign_key_check")).toEqual([]);
      expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(await digest()).toBe(beforeHash);
      const summary = {
        documents: candidates.length,
        coldBodyWrites: candidates.length,
        coldTitleWrites: candidates.length,
        publicationGroups: store.publications().length,
        sourceChecksumUnchanged: true,
        scope:
          "real Tau cold writes and headless preparation on user-backup copy; limited content fact profile, no network or full library activation",
        fullObjectiveComplete: false,
      };
      writeFileSync(join(directory, "summary.json"), JSON.stringify(summary, null, 2));
      writeFileSync(
        "../../output/replica-business/publication-queue-business-latest.json",
        JSON.stringify({ directory, ...summary }, null, 2)
      );
    },
    180000
  );
  it("实际正文冷写经受管连接自动等待，后台准备同事务安装状态后才封存相关事件", async () => {
    const f = await setup();
    addColdContent(f, 8);
    await f.sessionRuntime.prepareContent(binding(f), 8);
    const path = join(dirname(f.db.name), "publication.db");
    await f.db.backup(path);
    const raw = new Database(path),
      store = await publicationReplica(raw);
    const db = managedReplicaDatabase(store);
    host.databases.set("publication", db);
    cleanup.push(() => {
      for (const session of f.localSessions.values()) {
        if (session.info.source?.databaseName !== "publication") continue;
        unregisterContentSession(session);
        session.awareness.destroy();
        session.doc.destroy();
        f.localSessions.delete(session.info.id);
      }
      host.databases.delete("publication");
      if (raw.open) store.close();
    });
    const original = must(ContentDocumentTable.read(db, 8), "原始正文");
    ContentTable.updateContent(db, 8, {
      expectedRevision: original.revision,
      contracts: original.contracts,
      content: [
        {
          ...original.content[0],
          type: "paragraph",
          children: [{ type: "formatted", text: "实际等待发布的正文" }],
        },
      ],
    });
    const publishedBody = store.frames();
    expect(publishedBody.length).toBeGreaterThan(0);
    db.prepare("UPDATE articles SET title='实际等待发布的标题' WHERE id=8").run();
    expect(ContentDocumentIntents.read(db, 8).length).toBeGreaterThan(0);
    expect(store.frames()).toEqual(publishedBody);
    const pending = raw
      .prepare("SELECT event_id FROM replica_publication_pending ORDER BY event_id")
      .pluck()
      .all();
    expect(pending.length).toBeGreaterThan(0);
    const scope = raw
      .prepare("SELECT link_key FROM replica_publication_links WHERE kind='scope' LIMIT 1")
      .pluck()
      .get();
    if (typeof scope !== "string") throw new Error("实际正文准备范围丢失");
    expect(contentPublicationPolicy(raw).receivable?.(scope)).toBe(false);
    const result = await f.sessionRuntime.prepareContent({ db, name: "publication" }, 8);
    expect(result).toMatchObject({ status: "prepared", pending: false });
    expect(ContentDocumentIntents.read(db, 8)).toEqual([]);
    expect(contentPublicationPolicy(raw).receivable?.(scope)).toBe(true);
    expect(raw.prepare("SELECT event_id,detail FROM replica_publication_pending").all()).toEqual(
      []
    );
    const groups = store.publications();
    expect(groups.some(group => pending.every(id => group.events.includes(String(id))))).toBe(true);
    expect(store.frames().length).toBeGreaterThan(0);
    const doc = ContentDocumentStateTable.restore(
      must(ContentDocumentStateTable.read(db, 8), "已物化状态")
    );
    try {
      expect(doc.getText("title").toString()).toBe("实际等待发布的标题");
      expect(readNodeDocument(doc).content[0].children?.[0].text).toBe("实际等待发布的正文");
    } finally {
      doc.destroy();
    }
    expect(db.pragma("foreign_key_check")).toEqual([]);
  });
  it("原生标量写入没有页面通知时，自动保存仍从持久队列发现并转换", async () => {
    const f = await setup();
    addColdContent(f, 8);
    f.db.exec("UPDATE articles SET title='关闭页面时改名' WHERE id=8");
    expect(ContentDocumentStateTable.read(f.db, 8)).toBeUndefined();
    vi.useFakeTimers();
    f.sessionRuntime.startAutoFlush();
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => expect(ContentDocumentIntents.read(f.db, 8)).toEqual([]));
    expect(stored(f, 8).getText("title").toString()).toBe("关闭页面时改名");
    expect(f.sessionRuntime.views.size).toBe(0);
  });

  it("未打开的首次后台修改保存原基线与逐次历史，不需要页面或视图", async () => {
    const f = await setup();
    addColdContent(f, 8);
    const snapshot = must(ContentDocumentTable.read(f.db, 8), "原始正文");
    ContentTable.updateContent(f.db, 8, {
      expectedRevision: snapshot.revision,
      contracts: snapshot.contracts,
      content: [
        {
          ...snapshot.content[0],
          type: "paragraph",
          children: [{ type: "formatted", text: "后台正文" }],
        },
      ],
    });
    f.db.exec("UPDATE articles SET title='后台标题' WHERE id=8");
    const intents = ContentDocumentIntents.read(f.db, 8);
    expect(intents.map(intent => intent.kind)).toEqual(["initial", "snapshot", "title"]);
    const peerPath = join(dirname(f.db.name), "peer.db");
    await f.db.backup(peerPath);
    const peer = new Database(peerPath);
    host.databases.set("peer", peer);
    cleanup.push(() => {
      peer.close();
    });
    vi.useFakeTimers();
    const result = await f.sessionRuntime.prepareContent(binding(f), 8);
    const peerResult = await f.sessionRuntime.prepareContent({ db: peer, name: "peer" }, 8);
    expect(result).toMatchObject({ status: "prepared", documentId: "cold-8", pending: false });
    expect(peerResult).toEqual(result);
    expect(ContentDocumentStateTable.read(peer, 8)).toEqual(
      ContentDocumentStateTable.read(f.db, 8)
    );
    const archived =
      "SELECT version_key,json_extract(previous_id,'$[1]') AS previous_key,json_extract(target_id,'$[1]') AS target_key,checkpoint,metadata,state FROM content_history_versions WHERE document_id='cold-8' ORDER BY sequence";
    expect(peer.prepare(archived).all()).toEqual(f.db.prepare(archived).all());
    expect(body(f, 8)).toBe("后台正文");
    expect(stored(f, 8).getText("title").toString()).toBe("后台标题");
    expect(ContentDocumentIntents.read(f.db, 8)).toEqual([]);
    expect(f.sessionRuntime.views.size).toBe(0);
    const session = must(f.sessionRuntime.findContent("library", 8), "无视图会话");
    const identity = readDocumentIdentity(session.doc);
    await vi.advanceTimersByTimeAsync(250);
    expect(f.sessionRuntime.findContent("library", 8)).toBeUndefined();
    expect(readDocumentIdentity(stored(f, 8))).toEqual(identity);
    expect(body(f, 8)).toBe("后台正文");
    expect(
      f.db.prepare("SELECT 1 FROM content_history_versions WHERE document_id='cold-8'").get()
    ).not.toBeUndefined();
  });

  it("已有编辑会话原位保存，捕获之后的新输入留给下一轮", async () => {
    const f = await setup(),
      session = must(f.localSessions.get(f.localId), "正在编辑的会话"),
      tree = new NodeTree(session.doc);
    cleanup.push(() => tree.dispose());
    await f.local.project(session);
    const entered = Promise.withResolvers<void>(),
      resume = Promise.withResolvers<void>(),
      localize = f.localAssets.localizeDocument.bind(f.localAssets);
    vi.spyOn(f.localAssets, "localizeDocument").mockImplementationOnce(async (...args) => {
      entered.resolve();
      await resume.promise;
      return localize(...args);
    });
    tree.insertText("paragraph", 0, "本轮", {});
    const pending = f.sessionRuntime.prepareContent(binding(f), 7);
    await entered.promise;
    tree.insertText("paragraph", 0, "晚到", {});
    resume.resolve();
    expect(await pending).toMatchObject({ status: "prepared", pending: true });
    expect(body(f, 7)).toBe("本轮正文");
    expect(readNodeDocument(session.doc).content[0].children?.[0].text).toBe("晚到本轮正文");
    expect(f.sessionRuntime.findContent("library", 7)).toBe(session);
    expect(session.info.frozen).toBe(false);
    expect(await f.sessionRuntime.prepareContent(binding(f), 7)).toMatchObject({
      status: "prepared",
      pending: false,
    });
    expect(body(f, 7)).toBe("晚到本轮正文");
  });

  it("超限正文保留待处理输入，后台暂停重复建档，新输入和显式打开仍立即尝试", async () => {
    // 超限文档曾在自动保存的每次轮询里重建，持续阻塞主进程。
    const f = await setup();
    host.replicaTables.add("content_document_states");
    addColdContent(f, 8);
    const before = must(ContentDocumentTable.read(f.db, 8), "初始正文");
    const text = "a".repeat(NODE_DOCUMENT_MAX_BYTES);
    ContentDocumentTable.commit(
      f.db,
      8,
      { ...before, content: [{ ...before.content[0], children: [{ text }] }] },
      { installDocument: true, expectedRevision: before.revision, count: text.length }
    );
    f.db.exec("UPDATE articles SET title='第一次改名' WHERE id=8");
    const pending = ContentDocumentIntents.watermark(f.db, 8);
    expect(pending).toEqual(expect.any(String));
    const prepare = async () =>
      (await f.sessionRuntime.preparePendingContent())?.results.find(item => item.contentId === 8);
    vi.useFakeTimers({ toFake: ["Date"] });
    expect(await prepare()).toMatchObject({ status: "failed" });
    addColdContent(f, 9);
    expect(await prepare()).toMatchObject({ status: "pending" });
    expect(body(f, 9)).toBe("正文");
    await expect(f.sessionRuntime.open(binding(f), { contentId: 8 })).rejects.toMatchObject({
      code: "DOCUMENT_TOO_LARGE",
    });
    expect(ContentDocumentIntents.watermark(f.db, 8)).toBe(pending);
    expect(ContentDocumentStateTable.read(f.db, 8)).toBeUndefined();
    f.db.exec("UPDATE articles SET title='再次改名' WHERE id=8");
    expect(await prepare()).toMatchObject({ status: "failed" });
    vi.setSystemTime(Date.now() + 10 * 60_000);
    expect(await prepare()).toMatchObject({ status: "failed" });
  });

  it("首次打开期间同名库替换会丢弃迟到结果，重试仍与独立建档逐字节一致", async () => {
    const f = await setup();
    addColdContent(f, 8);
    const replacement = new Database(f.db.name);
    const open = () => f.sessionRuntime.open(f.event, { contentId: 8 });
    try {
      duringContentJob("initialize", () => host.databases.set("library", replacement));
      await expect(open()).rejects.toThrow();
      expect(ContentDocumentStateTable.read(f.db, 8)).toBeUndefined();
      expect(f.sessionRuntime.findContent("library", 8)).toBeUndefined();
    } finally {
      host.databases.set("library", f.db);
      replacement.close();
    }
    const { content, revision, documentId, contracts } = must(ContentDocumentTable.read(f.db, 8));
    const { sourceId } = must(ContentIdentityTable.library(f.db));
    const expected = await createInitialNodeDocument(
      { sourceId, documentId, revision },
      { title: "原有标题", content, bannerBg: "", bannerPosition: "center" },
      contracts
    );
    try {
      await open();
      expect(Uint8Array.from(must(ContentDocumentStateTable.read(f.db, 8)).state)).toEqual(
        Y.encodeStateAsUpdate(expected)
      );
    } finally {
      expected.destroy();
    }
  });

  it("首次让出主线程时同一连接复用了正文编号，旧打开请求不能替新正文建档", async () => {
    const f = await setup();
    addColdContent(f, 8);
    const open = () => f.sessionRuntime.open(f.event, { contentId: 8 });
    const yieldTask = preparation.yieldContentTask;
    vi.spyOn(preparation, "yieldContentTask").mockImplementationOnce(async () => {
      await yieldTask();
      f.db.exec(
        "UPDATE contents SET create_time=2 WHERE id=8; UPDATE articles SET title='新正文' WHERE id=8"
      );
    });
    await expect(open()).rejects.toThrow();
    expect(f.sessionRuntime.findContent("library", 8)).toBeUndefined();
    expect(ContentDocumentStateTable.read(f.db, 8)).toBeUndefined();
    expect(ContentDocumentIntents.read(f.db, 8).map(entry => entry.kind)).toEqual([
      "initial",
      "title",
    ]);
    await expect(open()).resolves.toMatchObject({
      title: "新正文",
      source: { contentCreatedAt: 2 },
    });
  });

  it("初始化锚回放期间标题改回原值，旧结果不能清除这两次改名", async () => {
    const f = await setup();
    addColdContent(f, 8);
    f.db.exec("UPDATE articles SET title='当前标题' WHERE id=8");
    let inTransaction: boolean | undefined;
    duringContentJob("reconcile", () => {
      inTransaction = f.db.inTransaction;
      f.db.exec(
        "UPDATE articles SET title='中间标题' WHERE id=8; UPDATE articles SET title='当前标题' WHERE id=8"
      );
    });
    const prepare = () => f.sessionRuntime.preparePendingContent();
    expect((await prepare())?.results).toMatchObject([{ contentId: 8, status: "failed" }]);
    expect(inTransaction).toBe(false);
    expect(ContentDocumentStateTable.read(f.db, 8)).toBeUndefined();
    const intents = ContentDocumentIntents.read(f.db, 8);
    expect(intents.map(entry => entry.kind)).toEqual(["initial", "title", "title", "title"]);
    expect((await prepare())?.results).toMatchObject([{ contentId: 8, status: "prepared" }]);
    expect(stored(f, 8).getText("title").toString()).toBe("当前标题");
    expect(ContentDocumentIntents.read(f.db, 8)).toEqual([]);
    expect(
      f.db
        .prepare(
          "SELECT version_key FROM content_history_versions WHERE document_id='cold-8' AND version_key LIKE 'op:content-intent:%' ORDER BY sequence"
        )
        .pluck()
        .all()
    ).toEqual(intents.slice(1).map(intent => `op:content-intent:${intent.id}`));
  });

  it("校验已有检查点期间标题改回原值，不能用旧回执打开未对账的会话", async () => {
    const f = await setup();
    addColdContent(f, 8);
    const open = () => f.sessionRuntime.open(f.event, { contentId: 8 });
    await open();
    await f.sessionRuntime.removeSession(must(f.sessionRuntime.findContent("library", 8)));
    const before = must(ContentDocumentStateTable.read(f.db, 8));
    duringContentJob("inspect", () => {
      f.db.exec(
        "UPDATE articles SET title='暂时改名' WHERE id=8; UPDATE articles SET title='原有标题' WHERE id=8"
      );
    });
    await expect(open()).rejects.toThrow();
    expect(f.sessionRuntime.findContent("library", 8)).toBeUndefined();
    expect(ContentDocumentStateTable.read(f.db, 8)).toEqual(before);
    expect(ContentDocumentIntents.read(f.db, 8).map(entry => entry.kind)).toEqual([
      "title",
      "title",
    ]);
    await open();
    expect(ContentDocumentIntents.read(f.db, 8)).toEqual([]);
    expect(stored(f, 8).getText("title").toString()).toBe("原有标题");
  });

  it.each(["中途退出", "超时"])(
    "正文准备线程%s时保留待处理输入，后续正文和原文均可重新建档",
    async failure => {
      const f = await setup();
      addColdContent(f, 8);
      addColdContent(f, 9);
      f.db.exec("UPDATE articles SET title='未完成' WHERE id=8");
      const pending = ContentDocumentIntents.read(f.db, 8);
      if (failure === "超时")
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldClearNativeTimers: true });
      const dispatched = Promise.withResolvers<Worker>();
      vi.spyOn(Worker.prototype, "postMessage").mockImplementationOnce(function (this: Worker) {
        dispatched.resolve(this);
      });
      const rejected = expect(f.sessionRuntime.prepareContent(binding(f), 8)).rejects.toThrow(
        failure === "超时" ? "正文准备超时" : "正文准备线程已退出"
      );
      const worker = await dispatched.promise;
      const stopped = once(worker, "exit");
      if (failure === "超时") {
        await vi.runOnlyPendingTimersAsync();
        vi.useRealTimers();
      } else await worker.terminate();
      await Promise.all([rejected, stopped]);
      expect(ContentDocumentIntents.read(f.db, 8)).toEqual(pending);
      expect(ContentDocumentStateTable.read(f.db, 8)).toBeUndefined();
      await f.sessionRuntime.open(f.event, { contentId: 9 });
      expect(body(f, 9)).toBe("正文");
      await f.sessionRuntime.prepareContent(binding(f), 8);
      expect(stored(f, 8).getText("title").toString()).toBe("未完成");
    }
  );

  it("坏检查点隔离到对应正文，分页继续准备其他正文且不遗漏早先失败项的重试", async () => {
    const f = await setup();
    addColdContent(f, 8);
    f.db.exec("UPDATE content_document_states SET state_hash='damaged' WHERE content_id=7");
    const first = await f.sessionRuntime.prepareContentPage(binding(f), { limit: 1 });
    expect(first).toMatchObject({
      after: 7,
      hasMore: true,
      results: [{ contentId: 7, status: "failed" }],
    });
    const second = await f.sessionRuntime.prepareContentPage(binding(f), {
      after: first.after,
      limit: 1,
    });
    expect(second).toMatchObject({
      after: 8,
      hasMore: false,
      results: [{ contentId: 8, status: "prepared" }],
    });
    expect(body(f, 8)).toBe("正文");
    expect(
      (await f.sessionRuntime.prepareContentPage(binding(f), { limit: 1 })).results[0]
    ).toMatchObject({ contentId: 7, status: "failed" });
    expect(
      f.db
        .prepare("SELECT state_hash FROM content_document_states WHERE content_id=7")
        .pluck()
        .get()
    ).toBe("damaged");
  });

  it("资料库切换使在途准备失败，旧连接不接收迟到的正文候选", async () => {
    const f = await setup(),
      session = must(f.localSessions.get(f.localId), "原会话"),
      before = must(ContentDocumentStateTable.read(f.db, 7), "原检查点"),
      tree = new NodeTree(session.doc),
      localize = f.localAssets.localizeDocument.bind(f.localAssets);
    cleanup.push(() => tree.dispose());
    vi.spyOn(f.localAssets, "localizeDocument").mockImplementationOnce(async (...args) => {
      host.databases.delete("library");
      return localize(...args);
    });
    tree.insertText("paragraph", 0, "未提交", {});
    await expect(f.sessionRuntime.prepareContent(binding(f), 7)).rejects.toThrow();
    expect(ContentDocumentStateTable.read(f.db, 7)).toEqual(before);
    expect(readNodeDocument(session.doc).content[0].children?.[0].text).toBe("未提交正文");
    expect(session.projectionDirty).toBe(true);
  });

  it("冻结与业务事务中不启动后台保存", async () => {
    const f = await setup(),
      session = must(f.localSessions.get(f.localId), "原会话"),
      before = must(ContentDocumentStateTable.read(f.db, 7), "原检查点");
    session.info.frozen = true;
    expect(await f.sessionRuntime.prepareContent(binding(f), 7)).toEqual({
      status: "pending",
      contentId: 7,
    });
    expect(ContentDocumentStateTable.read(f.db, 7)).toEqual(before);
    f.db.exec("BEGIN");
    try {
      await expect(f.sessionRuntime.prepareContent(binding(f), 7)).rejects.toThrow();
      await expect(f.sessionRuntime.prepareContentPage(binding(f))).rejects.toThrow();
    } finally {
      f.db.exec("ROLLBACK");
    }
  });

  it("旧会话与当前正文生命期不符时，不先消费新关联的标题意图", async () => {
    const f = await setup(),
      before = must(ContentDocumentStateTable.read(f.db, 7), "原检查点");
    f.db.exec(
      "INSERT INTO articles(id,title,create_time,update_time,content_id) VALUES(1,'',1,1,7); UPDATE contents SET create_time=2 WHERE id=7; UPDATE articles SET title='新关联标题' WHERE id=1"
    );
    const intents = ContentDocumentIntents.read(f.db, 7);
    expect(intents.length).toBeGreaterThan(0);
    await expect(f.sessionRuntime.prepareContent(binding(f), 7)).rejects.toThrow();
    expect(ContentDocumentStateTable.read(f.db, 7)).toEqual(before);
    expect(ContentDocumentIntents.read(f.db, 7)).toEqual(intents);
  });

  it("运行时关闭取消在途准备，保留关闭前检查点和本机输入", async () => {
    const f = await setup(),
      session = must(f.localSessions.get(f.localId), "原会话"),
      before = must(ContentDocumentStateTable.read(f.db, 7), "原检查点"),
      tree = new NodeTree(session.doc),
      localize = f.localAssets.localizeDocument.bind(f.localAssets);
    cleanup.push(() => tree.dispose());
    vi.spyOn(f.localAssets, "localizeDocument").mockImplementationOnce(async (...args) => {
      f.sessionRuntime.shutdown();
      return localize(...args);
    });
    tree.insertText("paragraph", 0, "关闭时输入", {});
    await expect(f.sessionRuntime.prepareContent(binding(f), 7)).rejects.toThrow();
    expect(ContentDocumentStateTable.read(f.db, 7)).toEqual(before);
    expect(readNodeDocument(session.doc).content[0].children?.[0].text).toBe("关闭时输入正文");
  });

  it("后台临时会话在运行时关闭后保留缓存，不再触发延迟写回", async () => {
    const f = await setup();
    addColdContent(f, 8);
    vi.useFakeTimers();
    const localize = f.localAssets.localizeDocument.bind(f.localAssets);
    vi.spyOn(f.localAssets, "localizeDocument").mockImplementationOnce(async (...args) => {
      f.sessionRuntime.shutdown();
      return localize(...args);
    });
    await expect(f.sessionRuntime.prepareContent(binding(f), 8)).rejects.toThrow();
    const session = must(f.sessionRuntime.findContent("library", 8), "关闭前的会话");
    const cached = f.localStore.db
      .prepare("SELECT * FROM sessions WHERE id=?")
      .get(session.info.id);
    await vi.advanceTimersByTimeAsync(300);
    expect(f.sessionRuntime.findContent("library", 8)).toBe(session);
    expect(
      f.localStore.db.prepare("SELECT * FROM sessions WHERE id=?").get(session.info.id)
    ).toEqual(cached);
  });
});

it.runIf(process.env.TAU_CONTENT_STRESS === "1")(
  "正文后台准备压力：多文档连续冷写、回滚、失败隔离与独立转换逐版一致",
  async () => {
    const started = performance.now(),
      f = await setup(),
      ids = Array.from({ length: 32 }, (_, index) => index + 8),
      expected = new Map<string, { text: string; title: string }>();
    f.db.pragma("foreign_keys=ON");
    let rollbacks = 0;
    for (const id of ids) {
      addColdContent(f, id);
      let title = "原有标题";
      for (let round = 0; round < 8; round++) {
        const before = must(ContentDocumentTable.read(f.db, id), "冷写基准"),
          text = `正文 ${id} 第 ${round} 轮`;
        const write = (value: string) =>
          ContentTable.updateContent(f.db, id, {
            expectedRevision: before.revision,
            contracts: before.contracts,
            content: [
              {
                ...before.content[0],
                type: "paragraph",
                children: [{ type: "formatted", text: value }],
              },
            ],
          });
        if ((id + round) % 11 === 0) {
          const pending = ContentDocumentIntents.read(f.db, id);
          expect(() =>
            f.db.transaction(() => {
              write("不应留下的回滚正文");
              f.db.prepare("UPDATE articles SET title='不应留下的回滚标题' WHERE id=?").run(id);
              throw new Error("模拟回滚");
            })()
          ).toThrow("模拟回滚");
          expect(ContentDocumentTable.read(f.db, id)).toEqual(before);
          expect(ContentDocumentIntents.read(f.db, id)).toEqual(pending);
          rollbacks++;
        }
        write(text);
        expected.set(`op:content-intent:${ContentDocumentIntents.watermark(f.db, id)}`, {
          text,
          title,
        });
        title = `标题 ${id} 第 ${round} 轮`;
        f.db.prepare("UPDATE articles SET title=? WHERE id=?").run(title, id);
        expected.set(`op:content-intent:${ContentDocumentIntents.watermark(f.db, id)}`, {
          text,
          title,
        });
      }
      expect(ContentDocumentStateTable.read(f.db, id)).toBeUndefined();
    }
    expect(rollbacks).toBeGreaterThan(0);
    const peerPath = join(dirname(f.db.name), "preparation-peer.db");
    await f.db.backup(peerPath);
    const peer = new Database(peerPath);
    peer.pragma("foreign_keys=ON");
    host.databases.set("peer", peer);
    cleanup.push(() => {
      peer.close();
    });
    const pending = ContentDocumentIntents.read(f.db, 13);
    f.db.exec(
      "CREATE TRIGGER fail_background_checkpoint BEFORE INSERT ON content_document_states WHEN NEW.content_id=13 BEGIN SELECT RAISE(ABORT,'checkpoint unavailable'); END"
    );
    const prepareAll = async (db: Database.Database, name: string) => {
      const results = [];
      let after = 0;
      for (;;) {
        const page = await f.sessionRuntime.prepareContentPage({ db, name }, { after, limit: 5 });
        results.push(...page.results);
        if (!page.hasMore) return results;
        expect(page.after).toBeGreaterThan(after);
        after = page.after;
      }
    };
    const first = await prepareAll(f.db, "library");
    expect(
      first.filter(result => result.status === "failed").map(result => result.contentId)
    ).toEqual([13]);
    expect(ContentDocumentIntents.read(f.db, 13)).toEqual(pending);
    expect(ContentDocumentStateTable.read(f.db, 13)).toBeUndefined();
    expect(body(f, 39)).toBe("正文 39 第 7 轮");
    f.db.exec("DROP TRIGGER fail_background_checkpoint");
    expect((await f.sessionRuntime.preparePendingContent())?.results).toMatchObject([
      { contentId: 13, status: "prepared" },
    ]);
    expect((await prepareAll(peer, "peer")).every(result => result.status === "prepared")).toBe(
      true
    );
    const history = new LibraryHistory(f.db);
    let replayed = 0;
    // 两个独立库的后台压缩进度可能不同，逐版核对元数据和校验解码后的完整原件。
    const archive = (db: Database.Database, documentId: string) =>
      db
        .prepare<
          [string],
          { sequence: number; version_key: string; payload_codec: string; state: Buffer }
        >(
          "SELECT sequence,version_key,json_extract(previous_id,'$[1]') AS previous_key,json_extract(target_id,'$[1]') AS target_key,checkpoint,metadata,payload_codec,state,retired FROM content_history_versions WHERE document_id=? ORDER BY sequence"
        )
        .all(documentId)
        .map(({ payload_codec, state, ...row }) => ({
          ...row,
          state: decodeHistoryPayload(payload_codec, state),
        }));
    for (const id of ids) {
      const documentId = `cold-${id}`,
        checkpoint = must(ContentDocumentStateTable.read(f.db, id), "最终检查点"),
        rows = archive(f.db, documentId);
      expect(rows.length).toBeGreaterThan(1);
      expect(ContentDocumentStateTable.read(peer, id)).toEqual(checkpoint);
      expect(archive(peer, documentId)).toEqual(rows);
      expect(ContentDocumentIntents.read(f.db, id)).toEqual([]);
      expect(ContentDocumentIntents.read(peer, id)).toEqual([]);
      for (const row of rows) {
        if (row.version_key.startsWith("base:")) continue;
        const model = expected.get(row.version_key);
        expect(model).not.toBeUndefined();
        const doc = history.replay(documentId, row.sequence);
        try {
          expect(
            readNodeDocument(doc)
              .content[0].children?.map(node => node.text)
              .join("")
          ).toBe(model?.text);
          expect(doc.getText("title").toString()).toBe(model?.title);
        } finally {
          doc.destroy();
        }
        replayed++;
      }
      const repeated = await f.sessionRuntime.prepareContent(binding(f), id);
      expect(repeated).toMatchObject({
        status: "prepared",
        stateHash: checkpoint.hash,
        pending: false,
      });
      expect(archive(f.db, documentId)).toEqual(rows);
    }
    expect(replayed).toBe(expected.size);
    for (const db of [f.db, peer]) {
      expect(db.pragma("quick_check", { simple: true })).toBe("ok");
      expect(db.pragma("foreign_key_check")).toEqual([]);
    }
    writeFileSync(
      "../../output/replica-business/headless-content-pressure-summary.json",
      JSON.stringify(
        {
          documents: ids.length,
          coldChanges: expected.size,
          rollbacks,
          replayed,
          independentDatabaseCopies: 2,
          isolatedCheckpointFailures: 1,
          elapsedMs: performance.now() - started,
          fullObjectiveComplete: false,
        },
        null,
        2
      )
    );
  },
  120000
);

it.runIf(Boolean(process.env.TAU_REPLICA_BUSINESS_SOURCE))(
  "真实资料隔离副本的关闭正文通过业务冷写和后台队列保留完整内容与标题",
  async () => {
    const filename = must(process.env.TAU_REPLICA_BUSINESS_SOURCE, "只读业务资料来源");
    const digest = async () => {
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(filename)) hash.update(chunk);
      return hash.digest("hex");
    };
    const sourceHash = await digest(),
      source = new Database(filename, { readonly: true, fileMustExist: true }),
      directory = resolve("../../output/replica-business/headless-content", randomUUID());
    mkdirSync(directory, { recursive: true });
    try {
      await source.backup(join(directory, "business.db"));
    } finally {
      source.close();
    }
    const f = await setup(),
      db = new Database(join(directory, "business.db"));
    host.databases.set("business", db);
    try {
      ensureMainSchema(db);
      const candidates = db
        .prepare(`SELECT c.id FROM content_snapshots c
        JOIN content_documents d ON d.content_id=c.id
        LEFT JOIN content_document_states s ON s.content_id=c.id
        LEFT JOIN collaboration_bindings b ON b.content_id=c.id
        WHERE b.content_id IS NULL AND s.content_id IS NULL AND d.state_established=0
          AND d.format_version IN(4,5) AND json_valid(c.content)
          AND json_extract(c.content,'$[0].type')='paragraph'
          AND length(json_extract(c.content,'$[0].children[0].text'))>0
        ORDER BY c.id LIMIT 6`)
        .all() as { id: number }[];
      expect(candidates.length).toBeGreaterThan(0);
      const models = new Map<number, { body: unknown[]; title: string }>();
      for (const { id } of candidates) {
        const article = ArticleTable.buildArticleFromContent(db, id, "后台隔离验证"),
          scope = { databaseName: "business", entity: "article" as const, id: article.id };
        for (let round = 0; round < 4; round++) {
          const before = must(ContentDocumentTable.read(db, id), "实际冷写基准"),
            content = structuredClone(before.content),
            leaf = must(content[0].children?.[0], "实际首个文本");
          leaf.text = `${leaf.text}[tau-background-${round}]`;
          ContentTable.updateContent(db, id, {
            content: content as Descendant[],
            contracts: before.contracts,
            expectedRevision: before.revision,
          });
          const current = must(PluginDataTable.get(db, scope), "实际文章元数据"),
            title = `后台隔离验证第 ${round} 轮`;
          PluginDataTable.update(db, {
            ...scope,
            pluginId: "replication-evaluation",
            expectedRevision: current.revision,
            patch: { title },
          });
          models.set(id, { body: content, title });
        }
        expect(ContentDocumentStateTable.read(db, id)).toBeUndefined();
        expect(ContentDocumentIntents.initial(db, id)?.initial.kind).toBe("initial");
      }
      for (let pass = 0; pass < 8; pass++) {
        await f.sessionRuntime.preparePendingContent();
        if (candidates.every(({ id }) => !ContentDocumentIntents.watermark(db, id))) break;
      }
      for (const { id } of candidates) {
        expect(ContentDocumentIntents.read(db, id)).toEqual([]);
        const checkpoint = must(ContentDocumentStateTable.read(db, id), "实际后台检查点"),
          doc = ContentDocumentStateTable.restore(checkpoint),
          model = must(models.get(id), "独立业务模型");
        try {
          expect(contentProjectionsEqual(readNodeDocument(doc).content, model.body)).toBe(true);
          expect(doc.getText("title").toString()).toBe(model.title);
        } finally {
          doc.destroy();
        }
      }
      expect(db.pragma("foreign_key_check")).toEqual([]);
      expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(await digest()).toBe(sourceHash);
      writeFileSync(
        join(directory, "summary.json"),
        JSON.stringify(
          {
            status: "passed",
            documents: candidates.length,
            coldBodyWrites: candidates.length * 4,
            coldMetadataWrites: candidates.length * 4,
            sourceUnchanged: true,
            scope:
              "desktop production cold-write and headless preparation; no production replication activation",
            fullObjectiveComplete: false,
          },
          null,
          2
        )
      );
    } finally {
      for (const session of f.localSessions.values()) {
        if (session.info.source?.databaseName !== "business") continue;
        unregisterContentSession(session);
        session.awareness.destroy();
        session.doc.destroy();
        f.localSessions.delete(session.info.id);
      }
      host.databases.delete("business");
      db.close();
    }
  },
  120000
);
