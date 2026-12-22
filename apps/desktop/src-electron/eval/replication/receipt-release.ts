import {
  canonicalJson,
  decodeReplicaEvent,
  encodeReplicaEvent,
  readReplicaPublicationFrame,
  wrapReplicaPublicationFrame,
} from "@tau/db-schema/replication";
import { createInitialNodeDocument, storeDocumentState } from "@tau/collaboration";
import { prepareContentContract } from "@tau/db-schema/content-contracts";
import { ContentDocumentStateTable } from "../../main/modules/tables/content-document-state";
import { createHash } from "node:crypto";
import { serialize } from "node:v8";
import assert from "node:assert/strict";
import { join } from "node:path";
import type { ReplicaCheckpoint } from "@tau/db-schema/replication";
import { auditMainReplicationCatalog } from "@tau/db-schema/main-replication";
import { rememberMainReplicaProfile } from "@tau/database-replication/main/profile-material";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import {
  ReplicaDiagnostics,
  type ReplicaDiagnosticEvent,
} from "@tau/database-replication/diagnostics";
import { ReplicaStore } from "@tau/database-replication/store";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { desktopReplicaCodecs } from "../../main/modules/database-replication/codecs";
import { desktopMainReplicaStoreOptions } from "../../main/modules/database-replication/main-storage";
import { initializeReplicaMainSchema } from "../../main/modules/main-schema";

export const identity = { source: "receipt-bench", epoch: "generation", actor: "desktop" };
export const day = "2026-12-20";

export async function open(
  file: string | ReplicaDriver,
  actor: string,
  trace: ReplicaDiagnosticEvent[],
  directory?: string,
  checkpoint?: ReplicaCheckpoint
) {
  const configuration = { ...identity, actor };
  const driver =
    typeof file !== "string"
      ? file
      : new ReplicaDriver(
          directory ? { verificationHost: { getPath: () => directory } } : {},
          file
        );
  const db = driver.db;
  try {
    db.pragma("journal_mode=WAL");
    if (directory || checkpoint) {
      initializeReplicaMainSchema(db, "bench");
      if (!checkpoint) {
        db.prepare("INSERT INTO library_identity VALUES(1,?,'base',NULL,1)").run(identity.source);
        db.exec(`INSERT INTO todo_group(id,title,create_time,update_time) VALUES(1,'before',1,1);
        INSERT INTO articles(id,title,create_time,update_time) VALUES(1,'article',1,1);
        INSERT INTO walk_visits VALUES('article',1,1,1,0,1,1)`);
      }
    }
    const { policies } = auditMainReplicationCatalog(readReplicationCatalog(db));
    return await ReplicaStore.open(
      driver,
      configuration,
      policies,
      checkpoint,
      undefined,
      desktopReplicaCodecs,
      {
        ...desktopMainReplicaStoreOptions(policies),
        initialization: directory || checkpoint ? "create" : "resume",
        diagnostics: new ReplicaDiagnostics(configuration, e => {
          if (e.step === "receipt-read" || e.mode) trace.push(e);
        }),
        verificationScope: () => day,
      }
    );
  } catch (err) {
    driver.close();
    throw err;
  }
}

export type History =
  | "ordered"
  | "concurrent"
  | "late"
  | "recreated"
  | "group"
  | "document"
  | "missing"
  | "conflict";

async function publishDocument(source: ReplicaStore) {
  const paragraph = await prepareContentContract("host.paragraph", {
    type: "paragraph",
    dataVersion: 1,
    kind: "block",
    isVoid: false,
  });
  const documentId = "body" + source.localSequence();
  const doc = await createInitialNodeDocument(
    { sourceId: identity.source, documentId, revision: "initial" },
    {
      title: "reading",
      bannerBg: "",
      bannerPosition: "center",
      content: [
        {
          type: "paragraph",
          collabId: "p",
          tauContract: paragraph.id,
          children: [{ text: "跨设备笔记".repeat(500) }],
        },
      ],
    },
    { [paragraph.id]: paragraph.contract }
  );
  try {
    const { state, hash } = ContentDocumentStateTable.capture(doc);
    source.write(db => {
      const id = db
        .prepare(
          "INSERT INTO contents(create_time,update_time,content,count,ref_count) VALUES(1,1,'[]',0,1)"
        )
        .run().lastInsertRowid;
      db.prepare(
        "INSERT INTO content_documents(content_id,document_id,format_version,contract_ids,revision) VALUES(?,?,4,'[]','')"
      ).run(id, documentId);
      db.prepare("INSERT INTO content_document_states VALUES(?,'','',?)").run(
        id,
        Buffer.from(storeDocumentState(state))
      );
      db.prepare("INSERT INTO content_document_history_receipts VALUES(?,?)").run(id, hash);
    });
    assert.equal(source.flushPublications().pending, false);
  } finally {
    doc.destroy();
  }
}

async function deliver(target: ReplicaStore, frames: Uint8Array[]) {
  for (const frame of frames) assert.equal(await target.receive(frame, 1), "known");
  target.reconcile();
}

async function exchange(
  target: ReplicaStore,
  source: ReplicaStore,
  scenario: History,
  count: number
) {
  const update = (store: ReplicaStore, n: number) =>
    store.write(db =>
      db.prepare("UPDATE todo_group SET title=? WHERE id=1").run(store.configuration.actor + n)
    );
  if (scenario === "recreated" || scenario === "late") {
    update(source, 1);
    source.write(db => db.exec("UPDATE walk_visits SET muted=1,update_time=2"));
    if (scenario === "recreated") {
      target.write(db => db.exec("DELETE FROM walk_visits"));
      update(target, 1);
      target.write(db => db.exec("INSERT INTO walk_visits VALUES('article',1,3,1,0,3,3)"));
    } else {
      update(target, 1);
      target.write(db =>
        db.exec("UPDATE walk_visits SET seen_count=2,last_seen_time=3,update_time=3")
      );
    }
    // 让迟到编辑落在默认内存尾段之外。
    for (let i = 2; i < 40; i++) update(target, i);
    const frames = source.frames();
    assert.equal(frames.length, 2);
    for (const frame of frames) await deliver(target, [frame]);
    return;
  }
  update(target, 1);
  if (scenario === "document") {
    for (let i = 0; i < 24; i++) await publishDocument(source);
    await deliver(target, source.frames().reverse());
  } else if (scenario === "ordered") {
    await deliver(source, target.frames());
    for (let i = 1; i < count; i++) update(source, i);
    await deliver(target, source.frames().slice(1));
  } else if (scenario === "concurrent") {
    update(source, 1);
    update(source, 2);
    const tablet = await open(":memory:", "tablet", [], undefined, target.checkpoint());
    try {
      tablet.reconcile();
      update(tablet, 1);
      const [first, last] = source.frames();
      await deliver(target, [last]);
      await deliver(target, tablet.frames());
      await deliver(target, [first, first]);
    } finally {
      tablet.close();
    }
  } else {
    update(source, 1);
    update(source, 2);
    const [first, last] = source.frames().map(frame => {
      const event =
        readReplicaPublicationFrame(frame, source.profile, source.limits)?.event ??
        decodeReplicaEvent(frame, source.profile, source.limits);
      return wrapReplicaPublicationFrame(
        encodeReplicaEvent(event),
        canonicalJson({ id: "batch", events: ["phone#1", "phone#2"] })
      );
    });
    await deliver(target, [last]);
    if (scenario === "missing") return;
    await deliver(target, [first, last]);
    if (scenario === "conflict") {
      const packet = readReplicaPublicationFrame(first, source.profile, source.limits);
      assert(packet);
      const change = packet.event;
      await deliver(target, [encodeReplicaEvent({ ...change, clock: "10" })]);
    }
  }
}

// 在重放前后分别取样，原包和队列独立比较，不能用重算后的库代替旧端状态。
export function audit(store: ReplicaStore) {
  const db = store.driver.db;
  assert.deepEqual(db.pragma("foreign_key_check"), []);
  const digest = (data: unknown) => createHash("sha256").update(canonicalJson(data)).digest("hex");
  const table = (name: string) => {
    const hash = createHash("sha256");
    for (const row of db.prepare(`SELECT * FROM ${name} ORDER BY 1`).raw().iterate())
      hash.update(serialize(row));
    return hash.digest("hex");
  };
  return {
    rows: digest(store.logicalRows()),
    outcomes: digest(store.outcomes()),
    position: store.peerPosition(),
    tables: Object.fromEntries(
      [
        "todo_group",
        "articles",
        "walk_visits",
        "contents",
        "content_documents",
        "content_document_states",
        "replica_identity",
        "replica_events",
        "replica_inbox",
        "replica_outbox",
        "replica_publications",
        "replica_publication_members",
        "replica_publication_pending",
        "replica_publication_disputes",
      ].map(name => [name, table(name)])
    ),
  };
}

export async function generate(
  directory: string,
  scenario: History,
  count: number,
  forUpgrade = false
) {
  const trace: ReplicaDiagnosticEvent[] = [];
  const file = join(directory, "history.db");
  const target = await open(file, identity.actor, trace, directory);
  try {
    if (forUpgrade) rememberMainReplicaProfile(target.driver.db, target.profile);
    target.reconcile();
    const source = await open(":memory:", "phone", [], undefined, target.checkpoint());
    try {
      source.reconcile();
      await exchange(target, source, scenario, count);
      const modes = trace.filter(e => e.action === "prepared" && e.mode).map(e => e.mode);
      const original = audit(target);
      const { policies } = auditMainReplicationCatalog(readReplicationCatalog(target.driver.db));
      const byRow = !!desktopMainReplicaStoreOptions(policies).replayByRow;
      return {
        file,
        revision: Number(
          target.driver.db
            .prepare("SELECT value FROM schema_meta WHERE key='main_schema_version'")
            .pluck()
            .get()
        ),
        profile: target.profile.hash,
        scenario,
        modes,
        original,
        originalEvents: target.outcomes().length,
        byRow,
      };
    } finally {
      source.close();
    }
  } finally {
    target.close();
  }
}
