// @vitest-environment node
import {
  prepareHistoryResources,
  type HistoryResourceCandidate,
} from "../../../../mobile/src/services/content-history-resources";
import { createHash } from "node:crypto";
import { mobileContentMetrics } from "../../../../mobile/src/app/plugins/content";
import { ContentDocumentTable } from "../../main/modules/tables/content-document";
import { ContentDocumentStateTable } from "../../main/modules/tables/content-document-state";
import { decodeHistoryPayload } from "../../main/modules/history-payload";
import { chromium } from "@playwright/test";
import { constants, copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { readPacket } from "@tau/database-replication/local-compaction";
import { canonicalJson, wrapReplicaPublicationFrame } from "@tau/db-schema/replication";
import { requireMainReplicationPolicies } from "@tau/db-schema/main-replication";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { deliverBusinessChanges } from "../../../../mobile/validation/replication/deliver-business";
import { businessFiles, businessSource, digestRows, registrationFor } from "./business-layout";
import { createBusinessBrowserServer } from "./business-browser-fixture";
import { openUpgradeFixture } from "./deferred-upgrade-fixture";
import { upgradeWorkers } from "./activation-worker-fixture";
import {
  ContentSaveSnapshot,
  normalizeContentStateRead,
  type ContentStateReadResponse,
} from "../../../../mobile/src/services/content-document-state";
import type { ContentDetailResponse } from "../../../../mobile/src/types";
import { managedReplicaDatabase } from "../../main/modules/database-replication/managed";
import { CollaborationLocalStore } from "../../main/modules/collaboration/local-store";
import { captureLibraryHistory } from "../../main/modules/content-runtime/library-history";
import { HistoryResourceSets } from "../../main/modules/content-runtime/history-resources";
import { nativeResourcePort } from "./native-resource-port";

// 共同祖先已在两端，按原发布清单只交换分叉后的增量，避免把旧库整包搬入 JS。
function added(db: Database.Database, source: Database.Database) {
  const { actor } = registrationFor(db);
  const through = source
    .prepare("SELECT coalesce(max(sequence),0) FROM replica_events WHERE actor=?")
    .pluck()
    .get(actor);
  expect(db.prepare("SELECT 1 FROM replica_publication_pending LIMIT 1").get()).toBeUndefined();
  const frames: string[] = [];
  for (const row of db
    .prepare(
      "SELECT payload,manifest FROM replica_events e JOIN replica_publication_members m ON m.event_id=e.id JOIN replica_publications p ON p.id=m.publication_id WHERE e.actor=? AND e.sequence>? ORDER BY e.sequence"
    )
    .iterate(actor, through) as Iterable<{ payload: Buffer; manifest: string }>) {
    frames.push(
      Buffer.from(wrapReplicaPublicationFrame(readPacket(db, row.payload), row.manifest)).toString(
        "base64"
      )
    );
  }
  expect(frames.length).toBe(
    Number(
      db
        .prepare("SELECT count(*) FROM replica_events WHERE actor=? AND sequence>?")
        .pluck()
        .get(actor, through)
    )
  );
  return frames;
}

// 本机投影修订号受 JSON 键序影响，只能与本机检查点核对。
function documents(db: Database.Database, first = 1, last = Number.MAX_SAFE_INTEGER) {
  const hash = createHash("sha256");
  const ids = db
    .prepare(
      "SELECT content_id FROM content_documents WHERE content_id BETWEEN ? AND ? ORDER BY document_id"
    )
    .pluck()
    .all(first, last) as number[];
  for (const id of ids) {
    const doc = ContentDocumentTable.read(db, id);
    const state = ContentDocumentStateTable.read(db, id);
    if (!doc || !state || state.projectionRevision !== doc.revision)
      throw new Error(`正文 ${id} 的检查点与本机投影不符`);
    hash
      .update(canonicalJson([doc.documentId, doc.content, doc.contracts, state.hash]))
      .update("\n");
  }
  return { count: ids.length, hash: hash.digest("hex") };
}

function facts(db: Database.Database) {
  expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
  expect(db.pragma("foreign_key_check")).toEqual([]);
  expect(
    db
      .prepare(
        "SELECT 1 FROM replica_applications WHERE status<>'applied' UNION ALL SELECT 1 FROM replica_capture_batches UNION ALL SELECT 1 FROM replica_capture_parts UNION ALL SELECT 1 FROM replica_publication_pending UNION ALL SELECT 1 FROM content_document_intents LIMIT 1"
      )
      .get()
  ).toBeUndefined();
  db.function("read_history_payload", decodeHistoryPayload);
  return {
    events: digestRows(db, "SELECT id,payload FROM replica_events ORDER BY id"),
    results: digestRows(db, "SELECT event_id,status FROM replica_applications ORDER BY event_id"),
    panels: digestRows(
      db,
      "SELECT panel_id,sort,hidden,update_time FROM home_panel_layout ORDER BY panel_id"
    ),
    documents: documents(db),
    projections: digestRows(
      db,
      "SELECT d.document_id,c.update_time,c.count FROM content_documents d JOIN contents c ON c.id=d.content_id ORDER BY d.document_id"
    ),
    history: digestRows(
      db,
      "SELECT id,document_id,version_key,previous_id,target_id,checkpoint,metadata,read_history_payload(payload_codec,state),retired FROM content_history_versions ORDER BY id"
    ),
  };
}

// 正文保存由原生事务先写入意图，历史和资源凭据就绪后才能发布。
async function prepareDocuments(
  db: Database.Database,
  native: ReturnType<typeof nativeResourcePort>
) {
  const { sourceId, generation } = registrationFor(db);
  const ids = db
    .prepare("SELECT DISTINCT content_id FROM content_document_intents")
    .pluck()
    .all() as number[];
  for (const id of ids) {
    const read = await native.request<{
      detail: ContentDetailResponse;
      state: ContentStateReadResponse | null;
    }>({ action: "readContent", id });
    const documentId = db
      .prepare("SELECT document_id FROM content_documents WHERE content_id=?")
      .pluck()
      .get(id) as string;
    const base = await normalizeContentStateRead(read.state, { sourceId, documentId });
    if (!base) throw new Error("缺少原始正文检查点");
    const snapshot = await ContentSaveSnapshot.reconcile(
      read.detail,
      { database: "library", generation, version: 0 },
      base
    );
    const prepared = await snapshot.prepare();
    await native.request({
      action: "updateContent",
      payload: {
        ...prepared,
        expectedDatabaseName: "library",
        expectedGeneration: generation,
        count: mobileContentMetrics.count(prepared.content),
      },
    });
    const head = db
      .prepare(
        "SELECT c.id,c.create_time,d.document_id,d.revision,s.state_hash FROM contents c JOIN content_documents d ON c.id=d.content_id JOIN content_document_states s ON s.content_id=c.id WHERE c.id=?"
      )
      .get(id) as {
      id: number;
      create_time: number;
      document_id: string;
      revision: string;
      state_hash: string;
    };
    const scope = {
      expectedDatabaseName: "library",
      expectedGeneration: generation,
      contentId: head.id,
      expectedCreatedAt: head.create_time,
      expectedSourceId: sourceId,
      expectedDocumentId: head.document_id,
    };
    const result = await native.request<{ prepared: boolean }>({
      action: "prepareHistory",
      payload: { ...scope, expectedRevision: head.revision, expectedStateHash: head.state_hash },
    });
    expect(result.prepared).toBe(true);
    const ready = await prepareHistoryResources(
      {
        read: () =>
          native.request<HistoryResourceCandidate>({ action: "readHistoryResources", scope }),
        async commit(value) {
          await native.request({ action: "commitHistoryResources", request: { ...value, scope } });
        },
        check: () => undefined,
      },
      16
    );
    expect(ready).toBe(true);
  }
  expect(db.prepare("SELECT 1 FROM content_document_intents LIMIT 1").get()).toBeUndefined();
}

it.runIf(!!businessSource)(
  "分代升级后两台设备逆序、重复交换并发编辑，重开后正文和事件收敛",
  { timeout: 2400000 },
  async ({ onTestFinished }) => {
    const files = businessFiles();

    const root = mkdtempSync(join(dirname(files.source), "exchange-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const phone = join(root, "main.db"),
      computer = join(root, "peer.db");
    copyFileSync(files.desktop, computer, constants.COPYFILE_FICLONE);
    copyFileSync(files.mobile, phone, constants.COPYFILE_FICLONE);
    const original = new Database(files.source, { readonly: true });
    const mobile = new Database(phone);
    const native = nativeResourcePort(root, join(root, "exchange.log"), {
      executable: process.env.TAU_NATIVE_RESOURCE_EXECUTABLE,
      test: "database::capture::tests::native_capture_ports",
      environment: { TAU_NATIVE_CAPTURE_DB: phone, TAU_FACT_PAGE_BENCH: "1" },
      marker: "TAU_NATIVE_CAPTURE_REPLY:",
    });
    let closed = false;
    onTestFinished(async () => {
      if (!closed) await native.close();
      if (mobile.open) mobile.close();
      if (original.open) original.close();
    });
    await prepareDocuments(mobile, native);
    const reader = new Database(computer, { readonly: true });
    const desktopRegistration = registrationFor(reader);
    reader.close();
    const workers = await upgradeWorkers(onTestFinished);
    const desktop = await openUpgradeFixture(computer, desktopRegistration, root, workers);
    onTestFinished(() => {
      if (desktop.db.open) desktop.close();
    });
    const { store } = desktop;
    const peer = managedReplicaDatabase(store);
    const cache = new CollaborationLocalStore(join(root, "history"));
    try {
      const edited = peer
        .prepare(
          "SELECT d.content_id,d.document_id,s.state_hash FROM content_documents d JOIN content_document_states s USING(content_id) WHERE EXISTS(SELECT 1 FROM document_history_entries e WHERE e.document_id=d.document_id)"
        )
        .all() as { content_id: number; document_id: string; state_hash: string }[];
      for (const row of edited) {
        const evidence = captureLibraryHistory(peer, cache, row.document_id, false, undefined, {
          contentId: row.content_id,
          stateHash: row.state_hash,
        });
        expect(evidence.pending).toBe(false);
        expect(new HistoryResourceSets(peer).prepare(row.document_id)).toBe(true);
      }
    } finally {
      cache.db.close();
    }
    await store.reconcileRemote();
    for (;;) {
      const result = await store.flushPublicationsRemote();
      expect(result.failed).toEqual([]);
      if (!result.pending) break;
      expect(result.hasMore).toBe(true);
    }
    const registration = registrationFor(mobile);
    expect(desktopRegistration.actor).not.toBe(registration.actor);
    const outgoing = added(peer, original);
    const mobileText = [1, 25] as const;
    const desktopText = [41, 49] as const;
    const fromMobile = documents(mobile, ...mobileText);
    const fromDesktop = documents(peer, ...desktopText);
    expect(fromMobile).not.toEqual(documents(original, ...mobileText));
    expect(fromDesktop).not.toEqual(documents(original, ...desktopText));
    const documentCount = original.prepare("SELECT count(*) FROM content_documents").pluck().get();
    const ancestor = Number(original.prepare("SELECT count(*) FROM replica_events").pluck().get());

    const policies = requireMainReplicationPolicies(readReplicationCatalog(mobile));
    const server = await createBusinessBrowserServer(
      root,
      undefined,
      input => native.request(input),
      "index"
    );
    const browser = await chromium.launch({
      headless: true,
      channel: process.env.TAU_BROWSER_CHANNEL ?? "chrome",
    });
    try {
      await server.listen();
      const address = server.httpServer?.address();
      if (!address || typeof address === "string") throw new Error("测试服务未启动");
      const page = await browser.newPage();
      await page.goto(`http://127.0.0.1:${address.port}/validation/replication/index.html`);
      await page.waitForFunction(() => typeof window.runReplicationUpgrade === "function");
      await page.evaluate(input => window.runReplicationUpgrade(input), {
        registration,
        policies,
        peerFrames: outgoing,
        resumeCurrent: true as const,
        upgradeOnly: true as const,
        relayToken: "unused-upgrade-only",
      });
    } finally {
      await browser.close();
      await server.close();
      await native.close();
      closed = true;
      mobile.close();
    }
    const reopened = new Database(phone, { readonly: true });
    const incoming = added(reopened, original);
    original.close();
    const expected = facts(reopened);
    expect(documents(reopened, ...desktopText)).toEqual(fromDesktop);
    expect(expected.documents.count).toBe(documentCount);
    expect(expected.results.count).toBe(expected.events.count);
    expect(expected.history.count).toBeGreaterThan(0);
    reopened.close();
    expect(expected.events.count).toBe(ancestor + outgoing.length + incoming.length);
    await deliverBusinessChanges(store, incoming);
    await store.reconcileRemote();
    desktop.close();
    const result = new Database(computer, { readonly: true });
    try {
      expect(facts(result)).toEqual(expected);
      expect(documents(result, ...mobileText)).toEqual(fromMobile);
    } finally {
      result.close();
    }
    writeFileSync(
      join(dirname(files.source), "convergence.json"),
      JSON.stringify(
        { ancestor, desktop: outgoing.length, mobile: incoming.length, ...expected },
        null,
        2
      )
    );
  }
);
