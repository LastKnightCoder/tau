// @vitest-environment node
import { host, resetAfterEach } from "../collaboration/__tests__/manager-node-document.mocks";
import { afterEach, expect, it, vi } from "vitest";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { prepareContentContract } from "@tau/db-schema/content-contracts";
import { readDocumentIdentity, readCacheRecoveryMaterial } from "@tau/collaboration";
import { setup } from "../collaboration/__tests__/manager-node-document.helpers";
import { sourceDraftKey } from "../collaboration/content-local-state";
import { ContentDocumentTable } from "../tables/content-document";
import { SqliteCacheRecovery } from "../collaboration/cache-recovery-store";
import { prepareRejoinRecovery } from "../database-replication/rejoin-documents";
import { ClosedCacheRecoveryDiscovery } from "./cache-recovery-discovery";

afterEach(resetAfterEach);
async function source() {
  const contract = await prepareContentContract("discovery", {
    type: "source",
    kind: "block",
    isVoid: true,
    dataVersion: 1,
    collaboration: { textFields: ["code"] },
  });
  const f = await setup(false, undefined, {
    documentId: "closed-source",
    contracts: { [contract.id]: contract.contract },
    content: [
      {
        type: "source",
        collabId: "source",
        tauContract: contract.id,
        code: "原始源码",
        children: [{ text: "" }],
      },
    ],
  });
  await f.sessionRuntime.prepareContent({ db: f.db, name: "library" }, 7);
  const session = f.localSessions.get(f.localId);
  if (!session) throw new Error("fixture session missing");
  return { ...f, session };
}

it("移除后重配不再从旧正文草稿回灌，其他库的待处理输入不受影响", async () => {
  const f = await source();
  const identity = { ...readDocumentIdentity(f.session.doc), documentId: f.localId };
  for (const workspaceId of ["library", "other"]) {
    const view = workspaceId + "-view";
    f.localState.saveInputDraft({ ...identity, workspaceId }, view, {
      nodeId: "source",
      field: "code",
      value: "未上传源码",
      revision: "old",
      sequence: 1,
    });
    f.localStore.set(sourceDraftKey(view, "source", "code"), { value: "原始源码", sequence: 1 });
  }
  f.localStore.metadata(f.session.info);
  f.sessionRuntime.releaseLibrary("library.db", "rejoin");
  expect(f.localStore.db.prepare("SELECT workspace_id,value FROM input_drafts").all()).toEqual([
    { workspace_id: "other", value: "未上传源码" },
  ]);
  await f.sessionRuntime.preparePendingContent();
  expect(ContentDocumentTable.read(f.db, 7)?.content[0].code).toBe("原始源码");
  expect(
    f.localStore.db.prepare("SELECT id FROM cache_recovery_batches WHERE status='pending'").all()
  ).toEqual([]);
});

async function archivedSourceDraft() {
  const f = await source(),
    identity = {
      ...readDocumentIdentity(f.session.doc),
      documentId: f.localId,
      workspaceId: "library",
    };
  f.localState.saveInputDraft(identity, "lost-view", {
    nodeId: "source",
    field: "code",
    value: "关闭后恢复的源码",
    revision: "old",
    sequence: 1,
  });
  f.localStore.set(sourceDraftKey("lost-view", "source", "code"), {
    value: "原始源码",
    sequence: 1,
  });
  f.localStore.metadata(f.session.info);
  f.sessionRuntime.releaseReplacedSession(f.session, "旧会话让位");
  expect(f.localStore.list()).toEqual([]);
  expect(f.localSessions.size).toBe(0);
  expect(f.db.prepare("SELECT * FROM content_document_intents").all()).toEqual([]);
  return { f, identity };
}

it("重配后已归档的旧草稿原件仍可读取，但后台不会把它重新写回正文", async () => {
  const { f } = await archivedSourceDraft();
  const sourceId = f.session.info.source?.librarySourceId;
  if (!sourceId) throw new Error("原文缺少资料库身份");
  const db = f.localStore.db;
  const id = db
    .prepare(
      "SELECT id FROM cache_recovery_batches WHERE status='pending' AND scope_kind='document'"
    )
    .pluck()
    .get();
  if (typeof id !== "string") throw new Error("未生成旧草稿归档");
  const port = new SqliteCacheRecovery(db);
  const read = async () => {
    const inputs = await port.materials(id, "", "input_drafts");
    expect(inputs.entries).toHaveLength(1);
    return readCacheRecoveryMaterial(port, inputs.entries[0], () => undefined);
  };
  const original = await read();
  expect(original.value).toBe("关闭后恢复的源码");
  const release = await prepareRejoinRecovery(db, sourceId);
  release();
  f.sessionRuntime.releaseLibrary("library.db", "rejoin");
  await f.sessionRuntime.preparePendingContent();
  expect(ContentDocumentTable.read(f.db, 7)?.content[0].code).toBe("原始源码");
  expect(await read()).toEqual(original);
});

it("后台从归档发现关闭正文，资料库改名后仍按稳定来源保存", async () => {
  const { f, identity } = await archivedSourceDraft();
  host.databases.delete("library");
  host.databases.set("renamed", f.db);
  const output =
    process.env.TAU_CACHE_DISCOVERY_OUTPUT &&
    join(process.env.TAU_CACHE_DISCOVERY_OUTPUT, "desktop");
  const snapshot = async (stage: string) => {
    if (!output) return;
    mkdirSync(output, { recursive: true });
    await f.localStore.db.backup(join(output, `${stage}-cache.db`));
    await f.db.backup(join(output, `${stage}-main.db`));
  };
  await snapshot("before");
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const page = await f.sessionRuntime.preparePendingContent();
  expect(page?.results).toContainEqual(
    expect.objectContaining({ status: "prepared", contentId: 7, pending: false })
  );
  expect(ContentDocumentTable.read(f.db, 7)?.content[0].code).toBe("关闭后恢复的源码");
  expect(
    f.localStore.db.prepare("SELECT * FROM cache_recovery_sources").all().length
  ).toBeGreaterThan(0);
  await snapshot("restored");
  // 已接纳的批次仍需保护原件，过去每个后台周期都会为此重开正文。
  vi.setSystemTime(Date.now() + 600_000);
  expect((await f.sessionRuntime.preparePendingContent())?.results).toEqual([]);
  const restored = f.localSessions.get(f.localId);
  if (!restored) throw new Error("恢复会话不存在");
  f.localState.saveInputDraft({ ...identity, workspaceId: "renamed" }, "new-view", {
    nodeId: "source",
    field: "code",
    value: "后到的源码",
    revision: "next",
    sequence: 1,
  });
  f.localStore.set(sourceDraftKey("new-view", "source", "code"), {
    value: "关闭后恢复的源码",
    sequence: 1,
  });
  f.sessionRuntime.releaseReplacedSession(restored, "新归档");
  await f.sessionRuntime.preparePendingContent();
  expect(ContentDocumentTable.read(f.db, 7)?.content[0].code).toBe("后到的源码");
});

it("损坏原包按页保留，后面的有效来源仍可发现且出生变化不定位旧稿", async () => {
  const f = await source();
  for (let i = 0; i < 6; i++) {
    f.localStore.compact(f.localId, f.session.doc);
    f.localStore.metadata(f.session.info);
    f.localStore.discard(f.localId, "原件分页");
    f.localStore.create(f.session.info, f.session.doc);
  }
  const originals = f.localStore.db
    .prepare("SELECT id FROM recovery_records WHERE table_name='sessions' ORDER BY id")
    .all() as { id: string }[];
  expect(originals.length).toBe(6);
  for (const row of originals.slice(0, -1)) {
    const part = f.localStore.db
      .prepare("SELECT data FROM recovery_record_parts WHERE record_id=? AND part_index=0")
      .pluck()
      .get(row.id) as Buffer;
    const damaged = Buffer.from(part);
    damaged[damaged.length - 1] ^= 1;
    f.localStore.db
      .prepare("UPDATE recovery_record_parts SET data=? WHERE record_id=? AND part_index=0")
      .run(damaged, row.id);
  }
  const bytes = f.localStore.db
      .prepare("SELECT * FROM recovery_record_parts ORDER BY record_id,part_index")
      .all(),
    discovery = new ClosedCacheRecoveryDiscovery(f.localStore);
  await discovery.index(() => undefined);
  await discovery.index(() => undefined);
  const targets = discovery.page(f.db);
  expect(targets.map(item => item.contentId)).toEqual([7]);
  vi.useFakeTimers({ toFake: ["Date"] });
  discovery.finish(f.db, targets[0], { status: "pending", contentId: 7 });
  expect(discovery.page(f.db)).toEqual([]);
  vi.setSystemTime(Date.now() + 600_000);
  expect(discovery.page(f.db).map(item => item.contentId)).toEqual([7]);
  f.db.exec("UPDATE contents SET create_time=2 WHERE id=7");
  expect(discovery.page(f.db)).toEqual([]);
  expect(
    f.localStore.db
      .prepare("SELECT * FROM recovery_record_parts ORDER BY record_id,part_index")
      .all()
  ).toEqual(bytes);
  expect(
    f.localStore.db.prepare("SELECT id FROM cache_recovery_batches WHERE status='pending'").all()
  ).toHaveLength(6);
});

it("整库缓存让位后的两份源码按原会话分别恢复，工作区材料不串正文", async () => {
  const f = await source(),
    first = ContentDocumentTable.read(f.db, 7);
  if (!first) throw new Error("fixture source missing");
  f.db.prepare("INSERT INTO contents(id,create_time,update_time,content) VALUES(8,2,2,'[]')").run();
  ContentDocumentTable.commit(
    f.db,
    8,
    {
      documentId: "closed-source-2",
      contracts: first.contracts,
      content: [{ ...first.content[0], code: "乙原始源码" }],
    },
    { installDocument: true, count: 5 }
  );
  const opened = await f.sessionRuntime.open(f.event, { contentId: 8 });
  await f.sessionRuntime.prepareContent({ db: f.db, name: "library" }, 8);
  const second = f.localSessions.get(opened.documentId);
  if (!second) throw new Error("fixture second missing");
  const expected = [
    { contentId: 7, session: f.session, value: "甲恢复源码", base: "原始源码" },
    { contentId: 8, session: second, value: "乙恢复源码", base: "乙原始源码" },
  ];
  for (const item of expected) {
    const identity = {
        ...readDocumentIdentity(item.session.doc),
        documentId: item.session.info.id,
        workspaceId: "library",
      },
      view = `lost-${item.contentId}`;
    f.localState.saveInputDraft(identity, view, {
      nodeId: "source",
      field: "code",
      value: item.value,
      revision: "old",
      sequence: 1,
    });
    f.localStore.set(sourceDraftKey(view, "source", "code"), { value: item.base, sequence: 1 });
    f.localStore.metadata(item.session.info);
  }
  const directory =
    process.env.TAU_WORKSPACE_RECOVERY_OUTPUT &&
    join(process.env.TAU_WORKSPACE_RECOVERY_OUTPUT, "desktop");
  if (directory) {
    mkdirSync(directory, { recursive: true });
    await f.localStore.db.backup(join(directory, "source-cache.db"));
  }
  const infos = expected.map(item => ({
    metadata: structuredClone(item.session.info),
    contentId: item.contentId,
    value: item.value,
    base: item.base,
  }));
  f.sessionRuntime.releaseLibrary("library");
  expect(f.localStore.list()).toEqual([]);
  expect(f.localSessions.size).toBe(0);
  expect(f.localStore.db.prepare("SELECT * FROM input_drafts").all()).toEqual([]);
  if (directory) {
    await f.localStore.db.backup(join(directory, "input.db"));
    await f.localStore.db.backup(join(directory, "collaboration.db"));
    await f.db.backup(join(directory, "main.db"));
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(directory, "expected.json"), JSON.stringify(infos, null, 2));
  }
  await f.sessionRuntime.preparePendingContent();
  for (const item of infos)
    expect(ContentDocumentTable.read(f.db, item.contentId)?.content[0].code).toBe(item.value);
  expect(
    f.localStore.db
      .prepare(
        "SELECT id FROM cache_recovery_batches WHERE scope_kind='workspace' AND status='pending'"
      )
      .all()
  ).toHaveLength(1);
  expect((await f.sessionRuntime.preparePendingContent())?.results).toEqual([]);
  if (directory) {
    await f.localStore.db.backup(join(directory, "result-cache.db"));
    await f.db.backup(join(directory, "result-main.db"));
  }
});

it("旧工作区只有同号会话时不猜测来源，原稿留在原包等待可信归属", async () => {
  const f = await source(),
    identity = {
      ...readDocumentIdentity(f.session.doc),
      documentId: f.localId,
      workspaceId: "ghost-library",
    };
  f.localState.saveInputDraft(identity, "ghost-view", {
    nodeId: "source",
    field: "code",
    value: "不同来源的旧输入",
    revision: "old",
    sequence: 1,
  });
  f.localStore.set(sourceDraftKey("ghost-view", "source", "code"), {
    value: "原始源码",
    sequence: 1,
  });
  f.localStore.metadata(f.session.info);
  f.sessionRuntime.releaseLibrary("ghost-library");
  await f.sessionRuntime.preparePendingContent();
  expect(ContentDocumentTable.read(f.db, 7)?.content[0].code).toBe("原始源码");
  const batch = f.localStore.db
    .prepare("SELECT id,status FROM cache_recovery_batches WHERE scope_kind='workspace'")
    .get() as { id: string; status: string };
  expect(batch.status).toBe("pending");
  const port = new SqliteCacheRecovery(f.localStore.db),
    inputs = await port.materials(batch.id, "", "input_drafts");
  expect(inputs.entries).toHaveLength(1);
  const original = await readCacheRecoveryMaterial(port, inputs.entries[0], () => undefined);
  expect(original.value).toBe("不同来源的旧输入");
  expect(original.workspace_id).toBe("ghost-library");
  expect(
    f.localStore.db
      .prepare(
        "SELECT m.record_id FROM cache_recovery_adoption_materials m JOIN recovery_records r ON r.id=m.record_id WHERE r.table_name='input_drafts'"
      )
      .all()
  ).toEqual([]);
});
