// @vitest-environment node
import { expect, it } from "vitest";
import * as Y from "yjs";
import { createHash } from "node:crypto";
import {
  collectNodeDocumentResources,
  documentHistorySchema,
  NODE_DOCUMENT_VERSION,
} from "@tau/collaboration";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { readContentCacheHistoryRoots } from "@tau/database-replication/main/content-cache-roots";
import {
  mobileReplicaHistoryDocuments,
  mobileReplicaHistoryVersions,
} from "../replica-retention-history";

const cacheId = JSON.stringify(["source", "document"]);
const historySql = `CREATE TABLE local_content_history(
  document_id TEXT,sequence INTEGER,baseline_id TEXT,checkpoint INTEGER,state BLOB,
  operation_id TEXT,metadata TEXT, PRIMARY KEY(document_id,sequence))`;
const digest = (state: Uint8Array) => createHash("sha256").update(state).digest("hex");

function historyDocument(documentId = "document") {
  const doc = new Y.Doc({ gc: false });
  const meta = doc.getMap("meta");
  meta.set("version", NODE_DOCUMENT_VERSION);
  meta.set("documentId", documentId);
  meta.set("baselineId", "base");
  meta.set("epoch", 0);
  return doc;
}

it("逐版本保留已被后继删除的旧值，并沿原生检查点继续回放", async () => {
  const runtime = await WasmReplicaRuntime.create(),
    driver = runtime.open(),
    main = runtime.open(),
    doc = historyDocument();
  try {
    driver.db.exec(historySql);
    const insert = driver.db.prepare(
      "INSERT INTO local_content_history VALUES(?,?,'base',?,?,?,?)"
    );
    const meta = doc.getMap("meta");
    meta.set("bannerBg", "original-reference");
    const original = Y.encodeStateAsUpdate(doc);
    insert.run(
      cacheId,
      0,
      0,
      original,
      "baseline:0",
      JSON.stringify({
        kind: "baseline",
        sequence: 0,
        operationId: "baseline:0",
        stateHash: digest(original),
      })
    );
    const before = Y.encodeStateVector(doc);
    meta.delete("bannerBg");
    insert.run(
      cacheId,
      1,
      0,
      Y.encodeStateAsUpdate(doc, before),
      "edit",
      '{"kind":"edit","operationId":"edit","sequence":1}'
    );
    meta.set("bannerBg", "later-reference");
    const checkpoint = Y.encodeStateAsUpdate(doc);
    insert.run(
      cacheId,
      2,
      2,
      checkpoint,
      "later",
      '{"kind":"edit","operationId":"later","sequence":2}'
    );
    const read = () => mobileReplicaHistoryDocuments(driver.db, main.db);
    const values = [];
    for (const version of read()) values.push(version.getMap("meta").get("bannerBg"));
    expect(values).toEqual(["original-reference", undefined, "later-reference"]);
    // 同一正文的另一份合法快照也可能少一张图，不能跳过原始摘要。
    const replace = driver.db.prepare("UPDATE local_content_history SET state=? WHERE sequence=?");
    replace.run(checkpoint, 0);
    expect(() => [...read()]).toThrow("摘要不符");
    replace.run(original, 0);
    driver.db.exec("UPDATE local_content_history SET baseline_id='wrong' WHERE sequence=0");
    expect(() => [...read()]).toThrow("基线不匹配");
    driver.db.exec("UPDATE local_content_history SET baseline_id='base' WHERE sequence=0");
    meta.set("epoch", 1);
    replace.run(Y.encodeStateAsUpdate(doc), 2);
    expect(() => [...read()]).toThrow("不能更换正文身份");
    replace.run(checkpoint, 2);
    driver.db.exec("DELETE FROM local_content_history WHERE sequence=1");
    expect(() => [...read()]).toThrow("检查点链不完整");
    expect(driver.db.prepare("SELECT count(*) FROM local_content_history").pluck().get()).toBe(2n);
  } finally {
    doc.destroy();
    driver.close();
    main.close();
  }
});

it("旧会话别名须有同库原始基线或随写入保存的摘要，已退役或错配的旁证不能放行", async () => {
  const runtime = await WasmReplicaRuntime.create(),
    cache = runtime.open(),
    main = runtime.open(),
    doc = historyDocument("local:" + "a".repeat(64));
  try {
    cache.db.exec(historySql);
    main.db.exec(`${documentHistorySchema}
      CREATE TABLE library_identity(id INTEGER PRIMARY KEY,source_id TEXT);
      INSERT INTO library_identity VALUES(1,'source');
      CREATE TABLE content_history_versions(id TEXT PRIMARY KEY,document_id TEXT,version_key TEXT,
        metadata TEXT,state BLOB,payload_codec TEXT,previous_id TEXT,target_id TEXT,checkpoint INTEGER,retired INTEGER);
      CREATE TABLE content_history_retirements(version_id TEXT PRIMARY KEY)`);
    const state = Y.encodeStateAsUpdate(doc),
      hash = digest(state),
      metadata = JSON.stringify({ kind: "baseline", operationId: "baseline:0", sequence: 0 });
    cache.db
      .prepare("INSERT INTO local_content_history VALUES(?,0,'base',0,?,'baseline:0',?)")
      .run(cacheId, state, metadata);
    const read = () => [...mobileReplicaHistoryDocuments(cache.db, main.db)];
    expect(read).toThrow("归属证明");
    main.db
      .prepare("INSERT INTO document_history_entries VALUES('document',0,'initial',?,0,?,?)")
      .run(hash, state.length, metadata);
    const part = main.db.prepare("INSERT INTO document_history_payloads VALUES('document',0,?,?)");
    part.run(0, state.subarray(0, 8));
    expect(read).toThrow("归属证明");
    part.run(1, state.subarray(8));
    expect(read()).toHaveLength(1);
    const key = "base:" + hash;
    main.db
      .prepare(
        "INSERT INTO content_history_versions VALUES(?,'document',?,?,?,'raw',NULL,NULL,1,1)"
      )
      .run(JSON.stringify(["document", key]), key, metadata, state);
    expect(read).toThrow("归属证明");
    main.db.exec("UPDATE content_history_versions SET retired=0");
    expect(read()).toHaveLength(1);
    main.db.exec("UPDATE content_history_versions SET document_id='other'");
    expect(read).toThrow("归属证明");
    main.db.exec(
      "DELETE FROM content_history_versions; DELETE FROM document_history_payloads;UPDATE library_identity SET source_id='source'"
    );
    cache.db
      .prepare("UPDATE local_content_history SET metadata=json_set(metadata,'$.stateHash',?)")
      .run(hash);
    expect(read()).toHaveLength(1);
    doc.getMap("meta").set("documentId", "other");
    const foreign = Y.encodeStateAsUpdate(doc);
    cache.db
      .prepare(
        "UPDATE local_content_history SET state=?,metadata=json_set(metadata,'$.stateHash',?)"
      )
      .run(foreign, digest(foreign));
    expect(read).toThrow("归属证明");
  } finally {
    doc.destroy();
    cache.close();
    main.close();
  }
});

it("共享缓存内异库旧别名保留每版附件，切回原库仍须证明基线", async () => {
  const runtime = await WasmReplicaRuntime.create(),
    cache = runtime.open(),
    main = runtime.open(),
    doc = historyDocument("local:" + "a".repeat(64));
  try {
    cache.db.exec(historySql);
    main.db.exec(`${documentHistorySchema}
      CREATE TABLE library_identity(id INTEGER PRIMARY KEY,source_id TEXT);
      INSERT INTO library_identity VALUES(1,'elsewhere');
      CREATE TABLE content_history_versions(id TEXT PRIMARY KEY,document_id TEXT,version_key TEXT,
        metadata TEXT,state BLOB,payload_codec TEXT,previous_id TEXT,target_id TEXT,checkpoint INTEGER,retired INTEGER);
      CREATE TABLE content_history_retirements(version_id TEXT PRIMARY KEY)`);
    const image = "tau-resource:" + "a".repeat(64);
    doc.getMap("meta").set("bannerBg", image);
    cache.db
      .prepare(`INSERT INTO local_content_history VALUES(?,0,'base',0,?,'baseline:0',
        '{"kind":"baseline","operationId":"baseline:0","sequence":0}')`)
      .run(cacheId, Y.encodeStateAsUpdate(doc));
    const vector = Y.encodeStateVector(doc);
    doc.getMap("meta").delete("bannerBg");
    cache.db
      .prepare(`INSERT INTO local_content_history VALUES(?,1,'base',0,?,'edit',
        '{"kind":"edit","operationId":"edit","sequence":1}')`)
      .run(cacheId, Y.encodeStateAsUpdate(doc, vector));
    const read = () =>
      Array.from(mobileReplicaHistoryDocuments(cache.db, main.db), collectNodeDocumentResources);
    expect(read()).toEqual([[image], []]);
    main.db.exec("UPDATE library_identity SET source_id='source'");
    expect(read).toThrow("归属证明");
    main.db.exec("UPDATE library_identity SET source_id=''");
    expect(read).toThrow("复制标识无效");
    main.db.exec("UPDATE library_identity SET source_id='elsewhere'");
    cache.db.exec("UPDATE local_content_history SET baseline_id='wrong' WHERE sequence=1");
    expect(read).toThrow("检查点链不完整");
  } finally {
    doc.destroy();
    cache.close();
    main.close();
  }
});

it("原生缓存的基线观察与已归档操作不阻止回收，未归档编辑及来源不明的旧身份保留", async () => {
  const runtime = await WasmReplicaRuntime.create(),
    cache = runtime.open(),
    main = runtime.open(),
    doc = historyDocument(),
    id = (key: string) => JSON.stringify(["document", key]);
  try {
    cache.db.exec(historySql);
    main.db.exec(
      "CREATE TABLE library_identity(id INTEGER PRIMARY KEY,source_id TEXT);INSERT INTO library_identity VALUES(1,'source');CREATE TABLE content_history_versions(id TEXT PRIMARY KEY,document_id TEXT,version_key TEXT,metadata TEXT)"
    );
    const baseline = JSON.stringify({
        kind: "baseline",
        operationId: "baseline:0",
        time: 1,
        sequence: 0,
      }),
      edited = JSON.stringify({
        kind: "edit",
        operationId: "first",
        sealed: true,
        time: 2,
        sequence: 1,
      });
    doc.getMap("inputs").set("value", "baseline");
    cache.db
      .prepare("INSERT INTO local_content_history VALUES(?,0,'base',0,?,'baseline:0',?)")
      .run(cacheId, Y.encodeStateAsUpdate(doc), baseline);
    main.db
      .prepare("INSERT INTO content_history_versions VALUES(?,'document','old',?)")
      .run(id("old"), JSON.stringify({ kind: "baseline", operationId: "old", time: 0 }));
    const inspect = () => {
      const beforeCache = cache.db.serialize(),
        beforeMain = main.db.serialize();
      // 身份扫描复用实际检查点回放的完整性结果，不把缺链缓存当作完整空根。
      const integrity = {
        complete: [...mobileReplicaHistoryDocuments(cache.db, main.db)].length > 0,
      };
      const roots = readContentCacheHistoryRoots(
        cache.db,
        main.db,
        mobileReplicaHistoryVersions(cache.db),
        integrity
      );
      expect(cache.db.serialize()).toEqual(beforeCache);
      expect(main.db.serialize()).toEqual(beforeMain);
      return roots;
    };
    expect(inspect()).toEqual({ complete: true, identities: [] });
    const before = Y.encodeStateVector(doc);
    doc.getMap("inputs").set("value", "first");
    cache.db
      .prepare("INSERT INTO local_content_history VALUES(?,1,'base',0,?,'first',?)")
      .run(cacheId, Y.encodeStateAsUpdate(doc, before), edited);
    expect(inspect()).toEqual({ complete: true, identities: [id("old")] });
    const observed = `observed-mobile-base:${JSON.stringify([cacheId, "base", baseline])}`;
    main.db
      .prepare("INSERT INTO content_history_versions VALUES(?,'document',?,?)")
      .run(id(observed), observed, baseline);
    main.db
      .prepare("INSERT INTO content_history_versions VALUES(?,'document','op:first',?)")
      .run(id("op:first"), edited);
    expect(inspect()).toEqual({ complete: true, identities: [] });
    // 初始起点后直接收到同步起点，前者未被引用，归档不会为它建立主库版本。
    cache.db.exec("SAVEPOINT consecutive");
    try {
      const remote = JSON.stringify({
        kind: "baseline",
        operationId: "baseline:1",
        sequence: 1,
        time: 2,
        source: "replica",
      });
      const key = `observed-mobile-base:${JSON.stringify([cacheId, "base", remote])}`;
      cache.db.exec(
        "UPDATE local_content_history SET sequence=2,checkpoint=1,metadata=json_set(metadata,'$.sequence',2) WHERE sequence=1"
      );
      main.db.exec(
        "UPDATE content_history_versions SET metadata=json_set(metadata,'$.sequence',2) WHERE version_key='op:first'"
      );
      cache.db
        .prepare("INSERT INTO local_content_history VALUES(?,1,'base',1,?,'baseline:1',?)")
        .run(cacheId, Y.encodeStateAsUpdate(doc), remote);
      main.db
        .prepare(
          "UPDATE content_history_versions SET id=?,version_key=?,metadata=? WHERE version_key=?"
        )
        .run(id(key), key, remote, observed);
      expect(inspect()).toEqual({ complete: true, identities: [] });
      // 显式撤销目标即使不是紧邻前驱，也不能作为无引用起点跳过。
      const action = JSON.stringify({
        kind: "restore",
        operationId: "first",
        target: 0,
        time: 2,
        sequence: 2,
      });
      cache.db.prepare("UPDATE local_content_history SET metadata=? WHERE sequence=2").run(action);
      main.db
        .prepare("UPDATE content_history_versions SET metadata=? WHERE version_key='op:first'")
        .run(action);
      expect(inspect().identities).toContain(id("old"));
      main.db
        .prepare("UPDATE content_history_versions SET metadata=? WHERE version_key='op:first'")
        .run(edited);
      main.db
        .prepare(
          "UPDATE content_history_versions SET id=?,version_key=?,metadata=? WHERE version_key=?"
        )
        .run(id(observed), observed, baseline, key);
    } finally {
      cache.db.exec("ROLLBACK TO consecutive; RELEASE consecutive");
    }
    cache.db.exec(
      "UPDATE local_content_history SET metadata=json_remove(metadata,'$.sealed') WHERE sequence=1"
    );
    expect(inspect().complete).toBe(false);
    cache.db.exec("UPDATE local_content_history SET document_id='legacy-unscoped'");
    expect(inspect).toThrow();
    expect(
      readContentCacheHistoryRoots(cache.db, main.db, mobileReplicaHistoryVersions(cache.db), {
        complete: true,
      }).complete
    ).toBe(false);
    cache.db
      .prepare(
        "UPDATE local_content_history SET document_id=?,metadata=CASE sequence WHEN 0 THEN ? ELSE ? END"
      )
      .run(JSON.stringify(["another-source", "document"]), baseline, edited);
    expect(inspect()).toEqual({ complete: true, identities: [] });
  } finally {
    doc.destroy();
    cache.close();
    main.close();
  }
});
