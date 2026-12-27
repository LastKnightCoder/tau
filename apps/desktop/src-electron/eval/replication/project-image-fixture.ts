import Database from "better-sqlite3";
import { join } from "node:path";
import { auditMainReplicationCatalog } from "@tau/db-schema/main-replication";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { initializeReplicaMainSchema } from "../../main/modules/main-schema";
import type { upgradeWorkers } from "./activation-worker-fixture";
import { expect } from "vitest";
import { createInitialNodeDocument, storeDocumentState } from "@tau/collaboration";
import { prepareContentContract } from "@tau/db-schema/content-contracts";
import type { ReplicaCheckpoint } from "@tau/db-schema/replication";
import { ReplicaStore, type ReplicaStoreOptions } from "@tau/database-replication/store";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { desktopIncrementalPlanner } from "../../main/modules/database-replication/incremental-plan";
import { desktopReplicaCodecs } from "../../main/modules/database-replication/codecs";
import { desktopMainReplicaStoreOptions } from "../../main/modules/database-replication/main-storage";
import { ContentDocumentStateTable } from "../../main/modules/tables/content-document-state";

export const configuration = { source: "project-bench", epoch: "epoch", actor: "desktop" };

export async function open(
  db: Database.Database,
  options: ReplicaStoreOptions = {},
  checkpoint?: ReplicaCheckpoint,
  actor = checkpoint ? "receiver" : configuration.actor
) {
  const { policies } = auditMainReplicationCatalog(readReplicationCatalog(db));
  const identity = { ...configuration, actor };
  return ReplicaStore.open(
    new ReplicaDriver({}, db),
    identity,
    policies,
    checkpoint,
    undefined,
    desktopReplicaCodecs,
    {
      ...desktopMainReplicaStoreOptions(policies),
      initialization: "create",
      ...options,
    }
  );
}

export async function projectImage(
  size: number,
  extraRows = 0,
  pluginRows = 0,
  initialize: (db: Database.Database) => Promise<ReplicaStore> = open
) {
  const db = new Database(":memory:");
  initializeReplicaMainSchema(db, "bench");
  db.prepare("INSERT INTO library_identity VALUES(1,?,'base',NULL,1)").run(configuration.source);
  // 用小行补足反馈中的事实与事件规模，正文形状仍由真实协作文档提供。
  if (pluginRows) {
    const insert = db.prepare(
      "INSERT INTO plugin_records(id,plugin_id,collection,data,create_time,update_time) VALUES(?,'sample','book','{}',1,1)"
    );
    db.transaction(() => {
      for (let i = 0; i < pluginRows; i++) insert.run("p" + i);
    })();
  }
  if (extraRows) {
    const insert = db.prepare("INSERT INTO home_panel_layout VALUES(?,?,0,1)");
    db.transaction(() => {
      for (let i = 0; i < extraRows; i++) insert.run(String(i), i);
    })();
  }
  const store = await initialize(db);
  try {
    store.reconcile();
    const paragraph = await prepareContentContract("host.paragraph", {
      type: "paragraph",
      dataVersion: 1,
      kind: "block",
      isVoid: false,
    });
    const documents: { id: number; documentId: string; hash: string; state: Buffer }[] = [];
    for (let id = 1; id <= size; id++) {
      const documentId = "doc" + id;
      const doc = await createInitialNodeDocument(
        { sourceId: configuration.source, documentId, revision: "initial" },
        {
          title: "",
          bannerBg: "",
          bannerPosition: "center",
          content: Array.from({ length: 28 }, (_, index) => ({
            type: "paragraph",
            collabId: "p" + index,
            tauContract: paragraph.id,
            children: [{ text: "营养学和生活".repeat(40) + id + index }],
          })),
        },
        { [paragraph.id]: paragraph.contract }
      );
      try {
        const { state, hash } = ContentDocumentStateTable.capture(doc);
        documents.push({ id, documentId, hash, state: Buffer.from(storeDocumentState(state)) });
      } finally {
        doc.destroy();
      }
    }
    store.write(database => {
      database
        .prepare(
          "INSERT INTO project(id,create_time,update_time,title,desc,children) VALUES(1,1,1,'知识库','[]',?)"
        )
        .run(JSON.stringify(documents.map(doc => doc.id)));
      for (const { id, documentId, hash, state } of documents) {
        database
          .prepare(
            "INSERT INTO contents(id,create_time,update_time,content,count,ref_count) VALUES(?,1,1,'[]',0,1)"
          )
          .run(id);
        database
          .prepare(
            "INSERT INTO content_documents(content_id,document_id,format_version,contract_ids,revision) VALUES(?,?,4,'[]','')"
          )
          .run(id, documentId);
        database
          .prepare(
            "INSERT INTO project_item(id,title,create_time,update_time,children,parents,projects,ref_type,ref_id,content_id) VALUES(?,'',1,1,'[]','[]','[1]','',0,?)"
          )
          .run(id, id);
        database.prepare("INSERT INTO content_document_states VALUES(?,'','',?)").run(id, state);
        database.prepare("INSERT INTO content_document_history_receipts VALUES(?,?)").run(id, hash);
      }
    });
    // 规模样本从初始正文已经整组发布后开始，超前台预算的组由显式冲刷完成。
    expect(store.flushPublications().pending).toBe(false);
    if (extraRows) {
      const update = db.prepare("UPDATE home_panel_layout SET sort=sort+1 WHERE panel_id=?");
      for (let i = 0; i < 441; i++) store.write(() => update.run(String(i)));
    }
    return db.serialize();
  } finally {
    store.close();
  }
}

// 对大事件逐帧比较原字节，避免断言库枚举每个二进制下标。
export function expectSameFrames(store: ReplicaStore, original: readonly Uint8Array[]) {
  const current = store.frames();
  expect(current.length).toBe(original.length);
  original.forEach((bytes, index) => expect(Buffer.compare(bytes, current[index])).toBe(0));
}

export function receiptConnection(
  file: string,
  workers: Awaited<ReturnType<typeof upgradeWorkers>>,
  options: (db: Database.Database) => ReplicaStoreOptions,
  verificationDirectory = workers.directory,
  actor = configuration.actor
) {
  const { directory, desktopBackgroundPlan, desktopBackgroundVerification } = workers;
  return async (path = file) => {
    const db = new Database(path);
    db.pragma("journal_mode=WAL");
    const { policies } = auditMainReplicationCatalog(readReplicationCatalog(db));
    const activation = new AbortController();
    const { signal } = activation;
    const planner = desktopIncrementalPlanner(
      policies,
      signal,
      join(directory, "replica-incremental-worker.js")
    );
    const store = await open(
      db,
      {
        initialization: "resume",
        ...options(db),
        incrementalPlanner: planner,
        backgroundPlan: desktopBackgroundPlan(
          policies,
          () => undefined,
          signal,
          undefined,
          undefined,
          {
            getPath: () => verificationDirectory,
          }
        ),
        backgroundVerification: desktopBackgroundVerification(
          { getPath: () => verificationDirectory },
          policies,
          signal
        ),
      },
      undefined,
      actor
    );
    return {
      activation,
      store,
      planner,
      async close(save = true) {
        await planner.drain();
        if (save) await store.saveVerifiedImage();
        store.close();
      },
    };
  };
}
