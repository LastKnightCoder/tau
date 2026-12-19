// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as Y from "yjs";
import Database from "better-sqlite3";
import historyBackupSql from "@tau/db-schema/src/history-archive/backup.sql?raw";
import {
  createNodeDocument,
  NodeTree,
  readNodeDocument,
  type CollaborationSession,
} from "@tau/collaboration";
import { prepareContentContract } from "@tau/db-schema/content-contracts";
import { CollaborationLocalStore } from "../collaboration/local-store";
import { ContentLocalState } from "../collaboration/content-local-state";
import { recoverContentDrafts } from "./recovery";
import { NodeSessionUpdates } from "../collaboration/node-session-updates";
import { SqliteNodeSessionJournal } from "./sqlite-node-session-journal";
import type { RuntimeSession } from "../collaboration/types";
import { setupNodeUpdates } from "../collaboration/__tests__/node-session-updates.helpers";
import { readContentCacheRoots } from "./retention-roots";
import { createHash, randomUUID } from "node:crypto";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});
function directory() {
  const root = mkdtempSync(join(tmpdir(), "tau-content-recovery-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
function store(path: string, filename?: string) {
  const value = new CollaborationLocalStore(path, filename);
  cleanups.push(() => {
    if (value.db.open) value.db.close();
  });
  return value;
}
function recover(
  local: CollaborationLocalStore,
  state: ContentLocalState,
  info: CollaborationSession,
  doc: Y.Doc,
  current: () => boolean
) {
  return recoverContentDrafts(
    local,
    { info, doc } as RuntimeSession,
    new NodeSessionUpdates(new SqliteNodeSessionJournal(local), state),
    current
  );
}
async function fixture() {
  const identity = { documentId: "local:fixture", baselineId: "baseline", epoch: 0 };
  const { id, contract } = await prepareContentContract("tau.paragraph", {
    type: "paragraph",
    dataVersion: 1,
    kind: "block",
  });
  const doc = await createNodeDocument(
    identity,
    {
      title: "",
      bannerBg: "",
      bannerPosition: "center",
      content: [
        { type: "paragraph", collabId: "p", tauContract: id, children: [{ text: "原文" }] },
      ],
    },
    { [id]: contract }
  );
  cleanups.push(() => doc.destroy());
  const info: CollaborationSession = {
    id: identity.documentId,
    mode: "local",
    status: "active",
    role: "owner",
    title: "",
    ownerId: "local",
    members: [],
    updatedAt: 1,
    serverUrl: "",
    connection: "connected",
    pending: false,
    leaving: false,
    source: {
      databaseName: "library",
      contentId: 1,
      contentCreatedAt: 1,
      contentDocumentId: "stable",
      librarySourceId: "library-source",
    },
  };
  return { identity, doc, info, contract: id };
}
function change(doc: Y.Doc, text: string) {
  const tree = new NodeTree(doc);
  try {
    tree.insertText("p", 0, text, "test");
  } finally {
    tree.dispose();
  }
}

it("已归档缓存不重复持有主库历史，未归档编辑和旧恢复包保留依赖且检查全程只读", async () => {
  const local = store(directory(), "content.db"),
    { doc, info } = await fixture(),
    main = new Database(":memory:"),
    cacheId = JSON.stringify(["library-source", "stable"]),
    id = (key: string) => JSON.stringify(["stable", key]);
  cleanups.push(() => main.close());
  main.exec(
    "CREATE TABLE library_identity(id INTEGER PRIMARY KEY,source_id TEXT);INSERT INTO library_identity VALUES(1,'library-source');CREATE TABLE content_history_versions(id TEXT PRIMARY KEY,document_id TEXT,version_key TEXT,metadata TEXT)"
  );
  const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
  const append = (operationId: string) => {
    const before = Y.encodeStateAsUpdate(doc),
      vector = Y.encodeStateVector(doc);
    change(doc, operationId);
    const after = Y.encodeStateAsUpdate(doc);
    local.history.append(cacheId, {
      operationId,
      actor: { actorId: "local", actorName: "local" },
      previousRevision: digest(before),
      revision: digest(after),
      before: () => before,
      after: () => after,
      update: Y.encodeStateAsUpdate(doc, vector),
      mergeable: false,
    });
    return Y.encodeStateAsUpdate(doc, vector);
  };
  append("first");
  local.create(info, doc);
  const archive = () => {
    for (const row of local.db
      .prepare("SELECT operation_id,revision,metadata FROM document_history_entries")
      .all() as { operation_id: string; revision: string; metadata: string }[]) {
      const key = row.operation_id.startsWith("baseline:")
        ? `base:${row.revision}`
        : `op:${row.operation_id}`;
      main
        .prepare("INSERT OR IGNORE INTO content_history_versions VALUES(?,'stable',?,?)")
        .run(id(key), key, row.metadata);
    }
  };
  archive();
  const verify = () => {
    const cacheBefore = local.db.serialize(),
      mainBefore = main.serialize(),
      result = readContentCacheRoots(local, [], main);
    expect(local.db.serialize()).toEqual(cacheBefore);
    expect(main.serialize()).toEqual(mainBefore);
    return result;
  };
  expect(verify().histories).toEqual({ complete: true, identities: [] });
  local.append(info.id, append("second"));
  const held = verify();
  expect(held.histories).toEqual({
    complete: true,
    identities: main.prepare("SELECT id FROM content_history_versions ORDER BY id").pluck().all(),
  });
  archive();
  expect(verify().histories).toEqual({ complete: true, identities: [] });
  const sealed = local.db
    .prepare("SELECT metadata FROM document_history_entries WHERE operation_id='second'")
    .pluck()
    .get() as string;
  local.db.exec(
    "UPDATE document_history_entries SET metadata=json_remove(metadata,'$.sealed') WHERE operation_id='second'"
  );
  expect(verify().histories.complete).toBe(false);
  local.db
    .prepare("UPDATE document_history_entries SET metadata=? WHERE operation_id='second'")
    .run(sealed);
  local.db.exec(historyBackupSql.replaceAll("history_cache.", "main."));
  const base = main
    .prepare("SELECT version_key FROM content_history_versions WHERE version_key LIKE 'base:%'")
    .pluck()
    .get() as string;
  local.db
    .prepare(
      "INSERT INTO library_history_backup VALUES(?,0,'op:first',?,'op:second',1,'{}',NULL,'raw',0)"
    )
    .run(cacheId, base);
  const backup = verify();
  expect(backup.histories).toEqual({
    complete: true,
    identities: [id(base), id("op:first"), id("op:second")].sort(),
  });
  expect(backup.complete).toBe(false);
  local.db.exec("UPDATE library_history_backup SET retired=1");
  expect(verify().histories).toEqual({ complete: true, identities: [] });
  local.db.exec("UPDATE library_history_backup SET cache_id='legacy-unscoped',retired=0");
  expect(verify().histories.complete).toBe(false);
  const output = resolve("../../output/replica-business/private-history-roots", randomUUID());
  mkdirSync(output, { recursive: true });
  writeFileSync(join(output, "cache.sqlite"), local.db.serialize());
  writeFileSync(join(output, "main.sqlite"), main.serialize());
  writeFileSync(join(output, "roots.json"), JSON.stringify({ held, backup, legacy: verify() }));
  console.info("[private-history-roots]", output);
});

it("完整检查点不掩盖前驱环、撤销目标缺失或元数据重复键", async () => {
  const local = store(directory(), "content.db"),
    { doc, info } = await fixture();
  const cache = JSON.stringify(["source", info.id]);
  local.db.exec(historyBackupSql.replaceAll("history_cache.", "main."));
  const add = local.db.prepare(
    "INSERT INTO library_history_backup(cache_id,sequence,version_key,previous_key,checkpoint,metadata,state) VALUES(?,?,?,?,1,?,?)"
  );
  const state = Y.encodeStateAsUpdate(doc);
  add.run(cache, 0, "start", null, '{"kind":"baseline"}', state);
  add.run(cache, 1, "op:a", "start", '{"kind":"edit"}', state);
  add.run(cache, 2, "op:b", "op:a", '{"kind":"edit"}', state);
  const complete = () => readContentCacheRoots(local, []).complete;
  expect(complete()).toBe(true);
  const update = local.db.prepare(
    "UPDATE library_history_backup SET previous_key=?,target_key=?,metadata=? WHERE version_key='op:a'"
  );
  for (const [previous, target, metadata] of [
    ["op:b", null, '{"kind":"edit"}'],
    ["start", "absent", '{"kind":"undo"}'],
    ["start", "start", '{"kind":"undo","targetVersion":"absent"}'],
    ["start", null, '{"kind":"unknown","kind":"edit"}'],
  ]) {
    update.run(previous, target, metadata);
    expect(complete()).toBe(false);
  }
});

it("乱序备份仍持有中间版本的附件，错配基线或缺失前驱时不能回收", async () => {
  const local = store(directory(), "content.db"),
    { doc, info } = await fixture();
  local.db.exec(historyBackupSql.replaceAll("history_cache.", "main."));
  const save = local.db.prepare(
    "INSERT INTO library_history_backup(cache_id,sequence,version_key,previous_key,checkpoint,metadata,state) VALUES(?,?,?,?,?,?,?)"
  );
  const id = "b".repeat(64),
    cache = JSON.stringify(["source", info.id]);
  const before = Y.encodeStateAsUpdate(doc);
  const base = "base:" + createHash("sha256").update(before).digest("hex");
  save.run(cache, 0, base, null, 1, '{"kind":"baseline"}', before);
  const first = Y.encodeStateVector(doc);
  doc.getMap("meta").set("bannerBg", "tau-resource:" + id);
  save.run(cache, 2, "op:z", base, 0, '{"kind":"edit"}', Y.encodeStateAsUpdate(doc, first));
  const second = Y.encodeStateVector(doc);
  doc.getMap("meta").set("bannerBg", "https://cdn.example.org/cover.png");
  save.run(cache, 1, "op:a", "op:z", 0, '{"kind":"edit"}', Y.encodeStateAsUpdate(doc, second));
  const saved = local.db.serialize(),
    proof = readContentCacheRoots(local, []);
  expect(proof.complete).toBe(true);
  expect(proof.roots.map(ref => JSON.parse(ref.key)[0][1].values[0].value)).toContain(id);
  expect(local.db.serialize()).toEqual(saved);
  local.db
    .prepare("UPDATE library_history_backup SET state=? WHERE version_key=?")
    .run(Y.encodeStateAsUpdate(doc), base);
  expect(readContentCacheRoots(local, []).complete).toBe(false);
  local.db.prepare("DELETE FROM library_history_backup WHERE version_key=?").run(base);
  expect(readContentCacheRoots(local, []).complete).toBe(false);
  local.db.exec("UPDATE library_history_backup SET previous_key='op:a' WHERE version_key='op:z'");
  expect(readContentCacheRoots(local, []).complete).toBe(false);
});

// 超出保留条数后，直接前驱虽然不能单独预览，撤销下一次编辑仍会用到它。
it("退役前驱和它依赖的增量仍保护附件，独立检查点不能掩盖缺件", async () => {
  const local = store(directory(), "content.db"),
    { doc, info } = await fixture();
  local.db.exec(historyBackupSql.replaceAll("history_cache.", "main."));
  const cache = JSON.stringify(["source", info.id]);
  const save = local.db.prepare(
    "INSERT INTO library_history_backup(cache_id,sequence,version_key,previous_key,checkpoint,metadata,state,retired) VALUES(?,?,?,?,?,?,?,?)"
  );
  const id = "a".repeat(64);
  const initial = Y.encodeStateAsUpdate(doc);
  const base = "base:" + createHash("sha256").update(initial).digest("hex");
  save.run(cache, 0, base, null, 1, '{"kind":"baseline"}', initial, 1);
  const before = Y.encodeStateVector(doc);
  doc.getMap("meta").set("bannerBg", "tau-resource:" + id);
  save.run(
    cache,
    1,
    "op:before",
    base,
    0,
    '{"kind":"edit"}',
    Y.encodeStateAsUpdate(doc, before),
    1
  );
  const previous = Y.encodeStateVector(doc);
  doc.getMap("meta").set("bannerBg", "");
  save.run(cache, 2, "op:after", "op:before", 1, '{"kind":"edit"}', Y.encodeStateAsUpdate(doc), 0);
  save.run(cache, 3, "op:unused", base, 0, '{"kind":"edit"}', null, 1);
  const inspect = () => {
    const result = readContentCacheRoots(local, []);
    expect(result.complete).toBe(true);
    expect(result.roots.map(ref => JSON.parse(ref.key)[0][1].values[0].value)).toEqual([id]);
  };
  inspect();
  local.db
    .prepare("UPDATE library_history_backup SET checkpoint=0,state=? WHERE sequence=2")
    .run(Y.encodeStateAsUpdate(doc, previous));
  inspect();
  local.db
    .prepare("UPDATE library_history_backup SET checkpoint=1,state=? WHERE sequence=2")
    .run(Y.encodeStateAsUpdate(doc));
  local.db.exec("UPDATE library_history_backup SET previous_key=NULL WHERE sequence=2");
  expect(readContentCacheRoots(local, []).complete).toBe(false);
  local.db.exec("UPDATE library_history_backup SET previous_key='op:before' WHERE sequence=2");
  local.db.exec("UPDATE library_history_backup SET state=NULL WHERE sequence=1");
  expect(readContentCacheRoots(local, []).complete).toBe(false);
  local.db.exec("DELETE FROM library_history_backup WHERE sequence=1");
  expect(readContentCacheRoots(local, []).complete).toBe(false);
});

it("兄弟分支独立核验，另一分支的写入不能补齐当前分支缺失的依赖", async () => {
  const local = store(directory(), "content.db"),
    { doc, info } = await fixture();
  local.db.exec(historyBackupSql.replaceAll("history_cache.", "main."));
  const cache = JSON.stringify(["source", info.id]);
  const save = local.db.prepare(
    "INSERT INTO library_history_backup(cache_id,sequence,version_key,previous_key,checkpoint,metadata,state) VALUES(?,?,?,?,?,?,?)"
  );
  const state = Y.encodeStateAsUpdate(doc),
    base = "base:" + createHash("sha256").update(state).digest("hex");
  const sibling = new Y.Doc({ gc: false });
  cleanups.push(() => sibling.destroy());
  Y.applyUpdate(sibling, state);
  const vector = Y.encodeStateVector(doc);
  const ids = ["a".repeat(64), "b".repeat(64)];
  save.run(cache, 2, base, null, 1, '{"kind":"baseline"}', state);
  for (const [index, branch] of [doc, sibling].entries()) {
    branch.getMap("meta").set("bannerBg", "tau-resource:" + ids[index]);
    save.run(
      cache,
      index,
      "op:" + index,
      base,
      0,
      '{"kind":"edit"}',
      Y.encodeStateAsUpdate(branch, vector)
    );
  }
  const result = readContentCacheRoots(local, []);
  expect(result.complete).toBe(true);
  expect(result.roots.map(ref => JSON.parse(ref.key)[0][1].values[0].value).sort()).toEqual(ids);
  const missing = Y.encodeStateVector(doc);
  doc.getMap("meta").set("title", "must follow first edit");
  save.run(
    cache,
    3,
    "op:foreign",
    "op:1",
    0,
    '{"kind":"edit"}',
    Y.encodeStateAsUpdate(doc, missing)
  );
  expect(readContentCacheRoots(local, []).complete).toBe(false);
});

it("同一正文也要核对旧移动基线、来源与原件摘要，本机 HTTP 预览不能解除保护", async () => {
  const local = store(directory(), "content.db"),
    { doc, info, identity } = await fixture();
  local.db.exec(historyBackupSql.replaceAll("history_cache.", "main."));
  const cache = JSON.stringify(["source", info.id]),
    metadata = '{"kind":"baseline"}';
  const check = (key: string, meta = metadata) => {
    local.db.prepare("DELETE FROM library_history_backup WHERE cache_id=?").run(cache);
    local.db
      .prepare(
        "INSERT INTO library_history_backup(cache_id,sequence,version_key,checkpoint,metadata,state) VALUES(?,0,?,1,?,?)"
      )
      .run(cache, key, meta, Y.encodeStateAsUpdate(doc));
    return readContentCacheRoots(local, []).complete;
  };
  const key = "mobile-base:" + identity.baselineId;
  const observed = (owner: string) =>
    "observed-mobile-base:" + JSON.stringify([owner, identity.baselineId, metadata]);
  expect(check(key)).toBe(true);
  expect(check(observed(cache))).toBe(true);
  expect(check(observed(JSON.stringify(["other", info.id])))).toBe(false);
  expect(check("mobile-base:wrong")).toBe(false);
  expect(check(key, JSON.stringify({ kind: "baseline", stateHash: "f".repeat(64) }))).toBe(false);
  doc.getMap("meta").set("bannerBg", "http://localhost:24678/libraries/other/resources/cover.png");
  expect(check(key)).toBe(false);
});

it("独立检查点之前丢失版本记录或留下孤立分片时不允许回收", async () => {
  const local = store(directory(), "content.db"),
    { doc, info } = await fixture();
  for (const sequence of [0, 1]) {
    doc.getMap("meta").set("bannerBg", sequence === 0 ? "tau-resource:" + "a".repeat(64) : "");
    const state = Y.encodeStateAsUpdate(doc);
    local.db
      .prepare("INSERT INTO document_history_entries VALUES(?,?,?,?,?,0,?)")
      .run(
        info.id,
        sequence,
        "baseline:" + sequence,
        createHash("sha256").update(state).digest("hex"),
        sequence,
        '{"kind":"baseline"}'
      );
    local.db
      .prepare("INSERT INTO document_history_payloads VALUES(?,?,0,?)")
      .run(info.id, sequence, state);
  }
  const inspect = () => readContentCacheRoots(local, []);
  expect(inspect().complete).toBe(true);
  local.db.exec("DELETE FROM document_history_entries WHERE sequence=0");
  expect(inspect).toThrow("REPLICA_ROOTS_INVALID");
  local.db.exec("DELETE FROM document_history_payloads WHERE sequence=0");
  expect(inspect).toThrow("REPLICA_ROOTS_INVALID");
  local.db.exec("DELETE FROM document_history_entries");
  expect(inspect).toThrow("REPLICA_ROOTS_INVALID");
});

it("找不到所属会话的增量和未知阶段的迁移都不能证明附件已释放", async () => {
  const local = store(directory(), "content.db"),
    { doc, info } = await fixture();
  const inspect = () => readContentCacheRoots(local, []).complete;
  doc.getMap("meta").set("bannerBg", "tau-resource:" + "b".repeat(64));
  const state = Y.encodeStateAsUpdate(doc);
  local.db
    .prepare("INSERT INTO updates(document_id,state,hash) VALUES(?,?,?)")
    .run(info.id, state, createHash("sha256").update(state).digest("hex"));
  expect(inspect()).toBe(false);
  local.db.exec("DELETE FROM updates");
  expect(inspect()).toBe(true);
  local.db.prepare("INSERT INTO migrations VALUES('operation','library',?,'{}')").run(info.id);
  expect(inspect()).toBe(false);
  local.db.exec(`UPDATE migrations SET record='{"phase":"COMPLETE"}'`);
  expect(inspect()).toBe(true);
});

it("资源根同时保留冷缓存、未落盘正文与历史旧封面，损坏或未确认草稿不触发恢复写入", async () => {
  const local = store(directory(), "content.db"),
    { doc, info, identity } = await fixture();
  const refs = [1, 2, 3, 4].map(n => `tau-resource:${String(n).repeat(64)}`);
  const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
  doc.getMap("meta").set("bannerBg", refs[0]);
  const before = Y.encodeStateAsUpdate(doc),
    vector = Y.encodeStateVector(doc);
  doc.getMap("meta").set("bannerBg", refs[1]);
  const after = Y.encodeStateAsUpdate(doc);
  local.history.append(info.id, {
    operationId: "cover",
    actor: { actorId: "local", actorName: "local" },
    previousRevision: digest(before),
    revision: digest(after),
    before: () => before,
    after: () => after,
    update: Y.encodeStateAsUpdate(doc, vector),
  });
  doc.getMap("meta").set("bannerBg", refs[2]);
  local.create(info, doc);
  doc.getMap("meta").set("bannerBg", refs[3]);
  const active = [{ doc, info } as RuntimeSession],
    saved = local.db.serialize();
  const result = readContentCacheRoots(local, active);
  expect(result.complete).toBe(true);
  expect(result.roots.map(ref => JSON.parse(ref.key)[0][1].values[0].value).sort()).toEqual(
    refs.map(ref => ref.slice(13)).sort()
  );
  expect(local.db.serialize()).toEqual(saved);
  const output = resolve("../../output/replica-business/hot-retention-roots", randomUUID());
  mkdirSync(output, { recursive: true });
  writeFileSync(join(output, "cache.sqlite"), saved);
  writeFileSync(join(output, "active.yjs"), Y.encodeStateAsUpdate(doc));
  writeFileSync(join(output, "roots.json"), JSON.stringify(result));
  console.info("[hot-retention-roots]", output);
  const next = "5".repeat(64);
  doc.transact(() => {
    doc.getMap("meta").set("bannerBg", "tau-resource:" + next);
    expect(readContentCacheRoots(local, active).complete).toBe(false);
  });
  const changed = readContentCacheRoots(local, active);
  expect(changed.complete).toBe(true);
  expect(changed.roots.map(ref => JSON.parse(ref.key)[0][1].values[0].value).sort()).toEqual(
    [...refs.slice(0, 3).map(ref => ref.slice(13)), next].sort()
  );
  new ContentLocalState(local.db).saveDocumentDraft(
    { workspaceId: "library", ...identity },
    "view",
    { state: Y.encodeStateAsUpdate(doc), sequence: 1 }
  );
  const draft = local.db.serialize();
  expect(readContentCacheRoots(local, active).complete).toBe(false);
  expect(local.db.serialize()).toEqual(draft);
  local.db.exec("UPDATE sessions SET state_hash='damaged'");
  const damaged = local.db.serialize();
  expect(() => readContentCacheRoots(local, active)).toThrow("摘要");
  expect(local.db.serialize()).toEqual(damaged);
  expect(local.db.prepare("SELECT 1 FROM cache_recovery_batches LIMIT 1").get()).toBeUndefined();
});

it("重开本机正文后恢复未投影增量与待确认草稿，重复恢复不重复输入", async () => {
  const local = store(directory(), "content.db");
  const { identity, doc, info, contract } = await fixture();
  local.create(info, doc);
  const vector = Y.encodeStateVector(doc);
  change(doc, "耐久");
  local.append(info.id, Y.encodeStateAsUpdate(doc, vector));
  change(doc, "待确认");
  new ContentLocalState(local.db).saveDocumentDraft(
    { workspaceId: "library", ...identity },
    "view",
    {
      state: Y.encodeStateAsUpdate(doc),
      sequence: 1,
    }
  );
  const state = new ContentLocalState(local.db);
  const restored = local.load(info.id).doc;
  cleanups.push(() => restored.destroy());
  await recover(local, state, info, restored, () => false);
  expect(local.db.prepare("SELECT id FROM cache_recovery_batches").all()).toEqual([]);
  expect(state.hasPendingDrafts(info.id)).toBe(true);
  await recover(local, state, info, restored, () => true);
  await recover(local, state, info, restored, () => true);
  expect(readNodeDocument(restored).content[0]).toMatchObject({
    collabId: "p",
    tauContract: contract,
    children: [{ text: "待确认耐久原文" }],
  });
  expect(state.hasPendingDrafts(info.id)).toBe(false);
  const reopened = local.load(info.id).doc;
  cleanups.push(() => reopened.destroy());
  expect(readNodeDocument(reopened)).toEqual(readNodeDocument(restored));
});

it("恢复写盘失败、换库和失效基线均保留草稿，不覆盖当前正文", async () => {
  const local = store(directory(), "content.db");
  const { identity, doc, info } = await fixture();
  local.create(info, doc);
  const state = new ContentLocalState(local.db);
  change(doc, "未确认");
  state.saveDocumentDraft({ workspaceId: "library", ...identity }, "view", {
    state: Y.encodeStateAsUpdate(doc),
    sequence: 1,
  });
  state.saveDocumentDraft({ workspaceId: "library", ...identity, epoch: 1 }, "other-view", {
    state: Y.encodeStateAsUpdate(doc),
    sequence: 1,
  });
  const reopened = local.load(info.id).doc;
  cleanups.push(() => reopened.destroy());
  const failure = vi.spyOn(local, "append").mockImplementationOnce(() => {
    throw Object.assign(new Error("磁盘写入失败"), { code: "SQLITE_FULL" });
  });
  await expect(recover(local, state, info, reopened, () => true)).rejects.toThrow("磁盘写入失败");
  expect(state.documentDrafts("library")).toHaveLength(2);
  await recover(local, state, info, reopened, () => false);
  expect(readNodeDocument(reopened).content[0].children?.[0].text).toBe("原文");
  await recover(local, state, info, reopened, () => true);
  expect(failure).toHaveBeenCalledTimes(2);
  expect(readNodeDocument(reopened).content[0].children?.[0].text).toBe("未确认原文");
  expect(state.documentDrafts("library").map(draft => draft.viewId)).toEqual(["other-view"]);
});

it("源码草稿只在原字段内容一致时恢复，并保留冲突输入", async () => {
  const local = store(directory(), "content.db");
  const identity = { documentId: "local:source", baselineId: "source", epoch: 0 };
  const { id, contract } = await prepareContentContract("example", {
    type: "example.source",
    dataVersion: 1,
    kind: "block",
    isVoid: true,
    collaboration: { textFields: ["code"] },
  });
  const doc = await createNodeDocument(
    identity,
    {
      title: "",
      bannerBg: "",
      bannerPosition: "center",
      content: [
        {
          type: "example.source",
          collabId: "p",
          tauContract: id,
          code: "原始源码",
          children: [{ text: "" }],
        },
      ],
    },
    { [id]: contract }
  );
  cleanups.push(() => doc.destroy());
  const info: CollaborationSession = {
    id: identity.documentId,
    mode: "local",
    status: "active",
    role: "owner",
    title: "",
    ownerId: "local",
    members: [],
    updatedAt: 1,
    serverUrl: "",
    connection: "connected",
    pending: false,
    leaving: false,
    source: {
      databaseName: "library",
      contentId: 1,
      contentCreatedAt: 1,
      librarySourceId: "library-source",
      contentDocumentId: identity.documentId,
    },
  };
  local.create(info, doc);
  const state = new ContentLocalState(local.db);
  const { saveSourceInput } = await import("./recovery");
  const scope = { workspaceId: "library", ...identity };
  saveSourceInput(local, state, scope, "a", {
    nodeId: "p",
    field: "code",
    value: "完成的输入",
    baseValue: "原始源码",
    revision: "r1",
    sequence: 1,
  });
  saveSourceInput(local, state, scope, "b", {
    nodeId: "p",
    field: "code",
    value: "另一个旧草稿",
    baseValue: "更早版本",
    revision: "r0",
    sequence: 1,
  });
  await recover(local, state, info, doc, () => true);
  const reopened = local.load(info.id).doc;
  cleanups.push(() => reopened.destroy());
  expect(readNodeDocument(reopened).content[0]).toMatchObject({
    code: "完成的输入",
    tauContract: id,
  });
  expect(state.inputDrafts("library").map(draft => draft.value)).toEqual(["另一个旧草稿"]);
  const packets = local.db
    .prepare(
      "SELECT record_id,part_index,data FROM recovery_record_parts ORDER BY record_id,part_index"
    )
    .all();
  await recover(local, state, info, doc, () => true);
  expect(
    local.db
      .prepare(
        "SELECT record_id,part_index,data FROM recovery_record_parts ORDER BY record_id,part_index"
      )
      .all()
  ).toEqual(packets);
});

it("未归档原稿在两个独立缓存自动交接后合并不重复输入", async () => {
  const f = await setupNodeUpdates(cleanups);
  f.session.info.source = {
    databaseName: "library",
    contentId: 7,
    contentCreatedAt: 1,
    librarySourceId: "source",
    contentDocumentId: "document",
  };
  f.store.metadata(f.session.info);
  const { saveSourceInput } = await import("./recovery");
  saveSourceInput(
    f.store,
    f.state,
    { workspaceId: "library", documentId: f.session.info.id, baselineId: "baseline", epoch: 0 },
    "old-view",
    {
      nodeId: "source",
      field: "code",
      baseValue: "原文",
      value: "恢复的原稿",
      revision: "r",
      sequence: 1,
    }
  );
  const root = directory();
  await f.store.db.backup(join(root, "collaboration.db"));
  const other = store(root),
    restored = other.load(f.session.info.id);
  cleanups.push(() => restored.doc.destroy());
  await recoverContentDrafts(f.store, f.session, f.queue, () => true);
  await recover(other, new ContentLocalState(other.db), restored.info, restored.doc, () => true);
  Y.applyUpdate(restored.doc, Y.encodeStateAsUpdate(f.session.doc));
  Y.applyUpdate(f.session.doc, Y.encodeStateAsUpdate(restored.doc));
  expect(readNodeDocument(restored.doc).content[0].code).toBe("恢复的原稿");
  expect(readNodeDocument(f.session.doc).content[0].code).toBe("恢复的原稿");
  expect(Y.encodeStateAsUpdate(restored.doc)).toEqual(Y.encodeStateAsUpdate(f.session.doc));
  expect(f.state.hasPendingDrafts(f.session.info.id)).toBe(false);
  expect(new ContentLocalState(other.db).hasPendingDrafts(f.session.info.id)).toBe(false);
});

it("原稿交接COMMIT失败时原件持有和交接标记一起回滚，重试保留原会话", async () => {
  const local = store(directory()),
    { doc, info, identity } = await fixture();
  local.create(info, doc);
  const state = new ContentLocalState(local.db),
    reopened = local.load(info.id).doc;
  cleanups.push(() => reopened.destroy());
  change(doc, "待确认");
  state.saveDocumentDraft({ workspaceId: "library", ...identity }, "old-view", {
    state: Y.encodeStateAsUpdate(doc),
    sequence: 1,
  });
  local.db.pragma("foreign_keys=ON");
  local.db.exec(
    "CREATE TABLE cache_recovery_fault_parent(id TEXT PRIMARY KEY); CREATE TABLE cache_recovery_fault_child(id TEXT REFERENCES cache_recovery_fault_parent(id) DEFERRABLE INITIALLY DEFERRED);CREATE TEMP TRIGGER fail_handoff AFTER INSERT ON cache_recovery_drafts BEGIN INSERT INTO cache_recovery_fault_child VALUES('missing');END;"
  );
  const before = Y.encodeStateAsUpdate(reopened);
  await expect(recover(local, state, info, reopened, () => true)).rejects.toThrow("FOREIGN KEY");
  expect(Y.encodeStateAsUpdate(reopened)).toEqual(before);
  for (const table of ["cache_recovery_batches", "cache_recovery_drafts"])
    expect(local.db.prepare(`SELECT * FROM ${table}`).all()).toEqual([]);
  expect(
    local.db
      .prepare(
        "SELECT name FROM sqlite_schema WHERE name IN ('recovery_records','recovery_record_parts')"
      )
      .all()
  ).toEqual([]);
  expect(state.hasPendingDrafts(info.id)).toBe(true);
  local.db.exec("DROP TRIGGER fail_handoff");
  await recover(local, state, info, reopened, () => true);
  expect(readNodeDocument(reopened).content[0].children?.[0].text).toBe("待确认原文");
  expect(state.hasPendingDrafts(info.id)).toBe(false);
});
