// @vitest-environment node
import {
  immutableJsonValueReplicaCodec,
  standardReplicaCodecs,
} from "@tau/collaboration/replication";
import type { ReplicaFieldKind } from "@tau/database-replication/large-field";
import { persistBindings, standaloneImage } from "@tau/database-replication/physical";
import { createFactMirror } from "@tau/database-replication/fact-mirror";
import { ReplicaPhysicalRows } from "@tau/database-replication/physical-rows";
import {
  ReplicaProjections,
  type ReplicaProjectionScope,
} from "@tau/database-replication/projections";
import { decodeStoredRow, encodeStoredRow } from "@tau/database-replication/row-encoding";
import { readReplicaRowWitness } from "@tau/database-replication/row-witness";
import { ReplicaRows } from "@tau/database-replication/rows";
import { replicaReferenceStorageCompleted } from "@tau/database-replication/reference-storage";
import { compactLocalReplica } from "@tau/database-replication/local-compaction";
import { initializeReplicaMetadata } from "@tau/database-replication/metadata-maintenance";
import { ReplicaStore } from "@tau/database-replication/store";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import type { ReplicaCheckpoint } from "@tau/db-schema/replication";
import {
  canonicalJson,
  compileReplicationProfile,
  decodeReplicaCheckpoint,
  decodeReplicaEvent,
  encodeReplicaCheckpoint,
  encodeReplicaEvent,
  REPLICA_METADATA,
  sqlValue,
  wrapReplicaPublicationFrame,
} from "@tau/db-schema/replication";
import Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  installFactRepair,
  previewFactRepair,
} from "../../main/modules/database-replication/fact-repair";
import { upgradeImageDigest, ReplicaDriver } from "../../main/modules/database-replication/driver";
import { managedReplicaDatabase } from "../../main/modules/database-replication/managed";
import { ReplayFields } from "../../main/modules/database-replication/replay-fields";
import { binding, exchange, namespace, peer, policies, schema, visible } from "./fixture";

const owned: ReplicaStore[] = [];
const directories: string[] = [];

it("二进制物化行保留规范逻辑长度，错误字典、尾部损坏或超限都不能被采纳", () => {
  const stamp = { clock: "1", actor: "设备", sequence: "1" };
  const ref = { table: "notes", key: "abc", birth: "keyed" };
  const row = {
    ref,
    deleted: false,
    lifecycle: stamp,
    lifecycleEvent: "a#1",
    fields: {
      body: {
        stamp,
        event: "a#1",
        value: {
          kind: "values" as const,
          values: [sqlValue(new Uint8Array(70000).fill(42)), sqlValue('中"文')],
        },
      },
    },
  };
  const dictionary = Buffer.from("local-baseline");
  const payload = encodeStoredRow(row, dictionary);
  const record = {
    row_key: JSON.stringify([ref.table, ref.key, ref.birth]),
    table_name: ref.table,
    global_key: ref.key,
    birth: ref.birth,
    payload,
  };
  const limit = Buffer.byteLength(canonicalJson(row));
  expect(decodeStoredRow(record, () => dictionary, limit)).toEqual(row);
  expect(() => decodeStoredRow(record, () => dictionary, limit - 1)).toThrow();
  expect(() => decodeStoredRow(record, () => Buffer.from("another-baseline"))).toThrow();
  const damaged = Buffer.from(payload);
  damaged[damaged.length - 1] ^= 1;
  expect(() => decodeStoredRow({ ...record, payload: damaged }, () => dictionary)).toThrow();
});

it("手改已同步字段后只预览可重放的更新，保留待发修改并拒绝猜测缺失行", async () => {
  const store = await peer();
  owned.push(store);
  store.write(db => db.exec("INSERT INTO notes(title,body) VALUES('tracked','offline')"));
  const frames = store.frames();
  const { db } = store.driver;
  db.exec("UPDATE notes SET title='external'");
  expect(() => store.reconcile()).toThrow("REPLICA_UNTRACKED_WRITE");
  const repair = store.previewFactRepair();
  expect(db.prepare("SELECT title FROM notes").pluck().get()).toBe("external");
  db.transaction(() => store.driver.applyVerified(repair.changes, repair.tables))();
  store.assertOriginalReplay();
  expect(db.prepare("SELECT title,body FROM notes").get()).toEqual({
    title: "tracked",
    body: "offline",
  });
  expect(store.frames()).toEqual(frames);
  db.exec("DELETE FROM notes");
  expect(() => store.previewFactRepair()).toThrow("REPLICA_UNTRACKED_WRITE");
});

it("修复只撤销库外修改，重开后能接纳已落盘的远端事件并继续双向同步", async () => {
  const home = mkdtempSync(join(tmpdir(), "tau-repair-inbox-"));
  directories.push(home);
  const file = join(home, "source.db");
  const source = await peer(undefined, file, "local");
  const remote = await peer(source.checkpoint());
  owned.push(source, remote);
  source.write(db => db.exec("INSERT INTO notes(title,body) VALUES('base','initial')"));
  await exchange(source, remote);
  source.write(db => db.exec("UPDATE notes SET title='offline'"));
  remote.write(db => db.exec("UPDATE notes SET body='remote'"));
  for (const frame of remote.frames()) await source.receive(frame);
  const { db } = source.driver;
  db.exec("UPDATE notes SET title='external'");
  const repair = source.previewFactRepair();
  db.transaction(() => source.driver.applyVerified(repair.changes, repair.tables))();
  expect(db.prepare("SELECT title,body FROM notes").get()).toEqual({
    title: "offline",
    body: "initial",
  });
  source.close();
  const reopened = await peer(undefined, file, "local");
  owned.push(reopened);
  reopened.reconcile();
  expect(reopened.driver.db.prepare("SELECT body FROM notes").pluck().get()).toBe("remote");
  await exchange(reopened, remote);
  expect(remote.driver.db.prepare("SELECT title FROM notes").pluck().get()).toBe("offline");
  reopened.write(db => db.exec("UPDATE notes SET title='local-after'"));
  await exchange(reopened, remote);
  remote.write(db => db.exec("UPDATE notes SET body='remote-after'"));
  await exchange(remote, reopened);
  for (const store of [remote, reopened]) {
    expect(store.driver.db.prepare("SELECT title,body FROM notes").get()).toEqual({
      title: "local-after",
      body: "remote-after",
    });
    store.assertOriginalReplay();
  }
});

it("修复确认会复核主库与备份的内容，预览之后的库外写入使提交失效", async () => {
  const home = mkdtempSync(join(tmpdir(), "tau-fact-repair-"));
  directories.push(home);
  const file = join(home, "source.db");
  const copy = join(home, "backup.db");
  const source = await peer(undefined, file, "recovery");
  owned.push(source);
  const db = source.driver.db;
  db.pragma("journal_mode=WAL");
  source.write(db => db.exec("INSERT INTO notes(title,body) VALUES('tracked','draft')"));
  db.exec("UPDATE notes SET title='external'");
  await db.backup(copy);
  const check = () => undefined;
  const snapshot = new Database(copy);
  const digest = upgradeImageDigest(snapshot, check);
  snapshot.close();
  const candidate = await peer(undefined, copy, "recovery");
  owned.push(candidate);
  const info = statSync(file, { bigint: true });
  const target = {
    file,
    backup: copy,
    device: info.dev,
    inode: info.ino,
    repair: previewFactRepair(candidate, digest),
  };
  await installFactRepair(db, target, check, async () => undefined);
  expect(db.prepare("SELECT title FROM notes").pluck().get()).toBe("tracked");
  db.exec("UPDATE notes SET title='external',body='late'");
  await expect(installFactRepair(db, target, check, async () => undefined)).rejects.toThrow(
    "REPLICA_PLAN_STALE"
  );
  expect(db.prepare("SELECT title,body FROM notes").get()).toEqual({
    title: "external",
    body: "late",
  });
});

it.each(["Node", "WASM"] as const)(
  "%s 追加版本时保全旧链，同轮修改祖先必须生效，过期计划不能重新安装旧引用",
  async engine => {
    // 正文接收曾将整条版本链带入写回。只读的祖先一旦被另一事件修改就必须重算。
    const runtime = engine === "WASM" ? await WasmReplicaRuntime.create() : undefined;
    const create = async (actor: string, checkpoint?: ReplicaCheckpoint) => {
      const store = await peer(checkpoint, ":memory:", actor, {
        driver: runtime?.open(),
        policies: { ...policies, versions: { identity: "natural" } },
        initialize(db) {
          db.exec(
            "CREATE TABLE versions(id TEXT PRIMARY KEY NOT NULL,parent TEXT REFERENCES versions(id),value TEXT NOT NULL)"
          );
          if (!checkpoint)
            db.exec(
              "INSERT INTO versions VALUES('a',NULL,'one'),('b','a','two'),('c','b','three')"
            );
        },
      });
      owned.push(store);
      return store;
    };
    const source = await create("sender");
    const target = await create("receiver", source.checkpoint());
    source.write(db => db.exec("INSERT INTO versions VALUES('d','c','four')"));
    await exchange(source, target);
    target.assertOriginalReplay();
    source.write(db => db.exec("INSERT INTO versions VALUES('e','d','five')"));
    for (const frame of source.frames()) await target.receive(frame);
    const stale = target.prepare();
    source.write(db => db.exec("UPDATE versions SET value='revised' WHERE id='b'"));
    for (const frame of source.frames()) await target.receive(frame);
    expect(target.commit(stale)).toBe("stale");
    target.reconcile();
    expect(
      target.driver.db.prepare("SELECT id,parent,value FROM versions ORDER BY id").raw().all()
    ).toEqual([
      ["a", null, "one"],
      ["b", "a", "revised"],
      ["c", "b", "three"],
      ["d", "c", "four"],
      ["e", "d", "five"],
    ]);
    expect(target.driver.db.pragma("foreign_key_check")).toEqual([]);
    target.assertOriginalReplay();
  }
);

it("拒收原件的摘要与载荷不符时保留隔离状态，不能按新身份写入业务库", async () => {
  const source = await peer();
  const target = await peer(source.checkpoint());
  owned.push(source, target);
  source.write(db => db.exec("INSERT INTO folders(title) VALUES('unverified')"));
  const [bytes] = source.frames();
  const encoding = createHash("sha256").update("different").digest("hex");
  target.driver.db
    .prepare("INSERT INTO replica_inbox(encoding_id,payload,status) VALUES(?,?,'incompatible')")
    .run(encoding, Buffer.from(bytes));
  await target.retryRejectedInputs();
  target.reconcile();
  expect(target.driver.db.prepare("SELECT title FROM folders").all()).toEqual([]);
  expect(target.driver.db.prepare("SELECT encoding_id,payload FROM replica_inbox").all()).toEqual([
    { encoding_id: encoding, payload: Buffer.from(bytes) },
  ]);
  expect(target.peerPosition().settled).toBe(false);
});

it("解析器修复后重新接纳隔离原件，坏包与本机未确认队列继续保留", async () => {
  const source = await peer();
  owned.push(source);
  let payloadReads = 0;
  const db = new Database(":memory:", {
    nativeBinding: binding,
    verbose(sql) {
      if (typeof sql !== "string") throw new Error("缺少 SQL 计量输入");
      if (/^SELECT payload FROM replica_inbox WHERE rowid/i.test(sql)) payloadReads++;
    },
  });
  const target = await peer(source.checkpoint(), ":memory:", "receiver", {
    driver: new ReplicaDriver({}, db),
  });
  owned.push(target);
  source.write(db => db.exec("INSERT INTO opaque(bits,wide)VALUES(x'00FF80',9223372036854775806)"));
  const frame = source.frames()[0]!;
  const encoding = createHash("sha256").update(frame).digest("hex");
  // JavaScriptCore 曾将合法大 BLOB 误判为无效；原始收件必须能在升级后重新核验。
  target.driver.db
    .prepare("INSERT INTO replica_inbox(encoding_id,payload,status,detail)VALUES(?,?,'invalid',?)")
    .run(encoding, Buffer.from(frame), "SQLite 二进制编码无效");
  const damaged = Buffer.from("not a replica frame");
  expect(await target.receive(damaged)).toBe("invalid");
  target.write(db => db.exec("INSERT INTO notes(title,body)VALUES('local','retained')"));
  const pending = target.driver.db.prepare("SELECT * FROM replica_outbox ORDER BY event_id").all();

  expect((await target.retryRejectedInputs()).recovered).toBe(1);
  expect(payloadReads).toBeGreaterThan(0);
  payloadReads = 0;
  await target.retryRejectedInputs();
  await target.retryRejectedInputs();
  expect(payloadReads).toBe(0);
  await target.retryRejectedInputs("manual");
  expect(payloadReads).toBeGreaterThan(0);
  target.reconcile();

  expect(
    target.driver.db
      .prepare("SELECT lower(hex(bits)) AS bits,CAST(wide AS TEXT) AS wide FROM opaque")
      .all()
  ).toEqual([{ bits: "00ff80", wide: "9223372036854775806" }]);
  expect(target.driver.db.prepare("SELECT title,body FROM notes").all()).toEqual([
    { title: "local", body: "retained" },
  ]);
  expect(target.driver.db.prepare("SELECT * FROM replica_outbox ORDER BY event_id").all()).toEqual(
    pending
  );
  const retained = target.driver.db
    .prepare("SELECT payload,status FROM replica_inbox WHERE encoding_id=?")
    .get(encoding) as { payload: Buffer; status: string };
  expect(retained).toEqual({ payload: Buffer.from(frame), status: "known" });
  expect(
    target.driver.db
      .prepare("SELECT payload FROM replica_inbox WHERE status='invalid'")
      .pluck()
      .all()
  ).toEqual([damaged]);
});

it.each(["readiness", "commit"] as const)(
  "首次基线在%s失败后仍可重新登记，保留全部业务原件",
  async failure => {
    const driver = new ReplicaDriver({ nativeBinding: binding });
    driver.db.exec(schema);
    initializeReplicaMetadata(driver.db);
    driver.db.pragma("foreign_keys=ON");
    driver.db.exec("INSERT INTO notes(id,title,body)VALUES(1,'original','retained bytes')");
    const original = driver.db.prepare("SELECT * FROM notes").all();
    let refusing = true;
    const options = {
      publicationPolicy: () => ({
        scopes: () => [],
        ready: () => true,
        assertBaselineReady() {
          if (refusing && failure === "readiness") throw new Error("REPLICA_BASELINE_NOT_READY");
        },
      }),
    };
    if (failure === "commit")
      driver.db.exec(
        "CREATE TEMP TABLE bootstrap_parent(id INTEGER PRIMARY KEY);CREATE TEMP TABLE bootstrap_child(id INTEGER REFERENCES bootstrap_parent(id) DEFERRABLE INITIALLY DEFERRED);CREATE TEMP TRIGGER reject_baseline AFTER INSERT ON main.replica_state BEGIN INSERT INTO bootstrap_child VALUES(1);END"
      );
    try {
      await expect(
        ReplicaStore.open(
          driver,
          { ...namespace, actor: "fresh-source" },
          policies,
          undefined,
          undefined,
          {},
          options
        )
      ).rejects.toThrow(failure === "readiness" ? "REPLICA_BASELINE_NOT_READY" : "FOREIGN KEY");
      // 首次准备失败曾留下已完成的引用字典，后续移动登记因而被误判为未接管复制库。
      expect(replicaReferenceStorageCompleted(driver.db)).toBe(false);
      expect(driver.db.prepare("SELECT 1 FROM replica_state").get()).toBeUndefined();
      expect(driver.db.prepare("SELECT * FROM notes").all()).toEqual(original);
      refusing = false;
      if (failure === "commit") driver.db.exec("DROP TRIGGER reject_baseline");
      const store = await ReplicaStore.open(
        driver,
        { ...namespace, actor: "fresh-source" },
        policies,
        undefined,
        undefined,
        {},
        options
      );
      owned.push(store);
      expect(driver.db.prepare("SELECT * FROM notes").all()).toEqual(original);
      expect(replicaReferenceStorageCompleted(driver.db)).toBe(true);
    } catch (error) {
      driver.close();
      throw error;
    }
  }
);

it.each(["Node", "WASM"] as const)(
  "%s冷验后新增的私有原件在共享失败时保留，重试只接管被引用的原件",
  async engine => {
    const driver = engine === "WASM" ? (await WasmReplicaRuntime.create()).open() : undefined;
    const integer = standardReplicaCodecs["max-integer@1"];
    if (!integer) throw new Error("缺少原件归属存储类型");
    const store = await peer(undefined, ":memory:", "switch-owner", {
      driver,
      codecs: {
        "private@1": {
          ...integer,
          localSql: ([value]) => value?.kind === "integer" && value.value === "1",
        },
      },
      policies: {
        ...policies,
        roots: {
          references: [
            {
              columns: ["document_id"],
              targetTable: "documents",
              targetColumns: ["id"],
              retains: true,
            },
          ],
          codecs: { private_flag: "private@1" },
        },
      },
      storeOptions: { localScope: { ownedTables: ["documents"] } },
      initialize(db) {
        db.exec(`CREATE TABLE documents(id INTEGER PRIMARY KEY AUTOINCREMENT,body TEXT NOT NULL);
        CREATE TABLE roots(id INTEGER PRIMARY KEY AUTOINCREMENT,document_id INTEGER REFERENCES documents(id),private_flag INTEGER NOT NULL);
        INSERT INTO documents VALUES(1,'kept');
        INSERT INTO roots VALUES(1,1,1);`);
      },
    });
    owned.push(store);
    store.reconcile();
    store.write(db =>
      db.exec("INSERT INTO documents VALUES(2,'promoted');INSERT INTO roots VALUES(2,2,1)")
    );
    expect(store.frames()).toEqual([]);
    const share = (db: Database.Database) => db.exec("INSERT INTO roots VALUES(3,2,0)");
    expect(() =>
      store.write(share, () => {
        throw new Error("rollback-adoption");
      })
    ).toThrow("rollback-adoption");
    expect(store.frames()).toEqual([]);
    store.write(share);
    const documents = store.logicalRows().filter(row => row.ref.table === "documents");
    expect(documents.map(row => row.fields.body.value)).toEqual([
      { kind: "values", values: [sqlValue("promoted")] },
    ]);
    expect(store.driver.db.prepare("SELECT body FROM documents ORDER BY id").pluck().all()).toEqual(
      ["kept", "promoted"]
    );
  }
);

it.each(["Node", "WASM"] as const)(
  "%s不可变JSON事实通过别名持有共享正文，空引用与完整墓碑不制造持有",
  async engine => {
    // 大库曾为检查可选别名展开全部不可变流水；优化仍须保留真正的共享持有。
    const runtime = engine === "WASM" ? await WasmReplicaRuntime.create() : undefined;
    const codecs = {
      "private@1": {
        ...standardReplicaCodecs["max-integer@1"]!,
        localSql: (values: readonly import("@tau/db-schema/replication").SqlValue[]) =>
          values[0]?.kind === "integer" && values[0].value === "1",
      },
      "immutable-json@1": immutableJsonValueReplicaCodec(),
    };
    const rules: Record<string, import("@tau/db-schema/replication").TablePolicy> = {
      ...policies,
      roots: {
        references: [
          {
            columns: ["document_id"],
            targetTable: "documents",
            targetColumns: ["id"],
            retains: true,
          },
        ],
        codecs: { private_flag: "private@1" },
      },
      ledger: {
        appendOnly: true,
        rowSnapshot: "immutable-physical@1" as const,
        codecs: { payload: "immutable-json@1" },
        jsonReferences: {
          payload: [{ path: ["target"], targetTable: "aliases", required: false }],
        },
      },
      readout: { scope: "projection" as const },
    };
    const localScope = {
      ownedTables: ["documents"],
      aliases: { aliases: [{ column: "document_id" }] },
    };
    const store = await peer(undefined, ":memory:", "json-owners", {
      driver: runtime?.open(),
      policies: rules,
      codecs,
      storeOptions: { localScope },
      initialize(db) {
        db.exec(`CREATE TABLE documents(id INTEGER PRIMARY KEY AUTOINCREMENT,body TEXT NOT NULL);
          CREATE TABLE roots(id INTEGER PRIMARY KEY AUTOINCREMENT,document_id INTEGER REFERENCES documents(id),private_flag INTEGER NOT NULL);
          CREATE TABLE aliases(id INTEGER PRIMARY KEY AUTOINCREMENT,document_id INTEGER REFERENCES documents(id));
          CREATE TABLE ledger(id INTEGER PRIMARY KEY AUTOINCREMENT,payload TEXT);
          CREATE TABLE readout(id INTEGER PRIMARY KEY);
          INSERT INTO documents VALUES(1,'private original'),(2,'shared original');
          INSERT INTO roots VALUES(1,1,1),(2,2,1);
          INSERT INTO aliases VALUES(1,1),(2,2);
          INSERT INTO ledger VALUES(1,NULL),(2,'{"target":2}');`);
      },
    });
    owned.push(store);
    const classify = () => {
      let scope: ReplicaProjectionScope | undefined;
      new ReplicaProjections(
        store.driver,
        store.profile,
        rules,
        (_db, _profile, value) => {
          scope = value;
          return { tables: ["readout"], apply: () => [] };
        },
        store.codecs,
        localScope
      );
      return [scope!.isLocal("documents", [1n]), scope!.isLocal("documents", [2n])];
    };
    expect(classify()).toEqual([true, false]);
    const ledger = store
      .logicalRows()
      .find(
        row =>
          row.ref.table === "ledger" &&
          Object.values(row.fields).some(
            field => field.value.kind === "values" && field.value.references?.length
          )
      )!;
    expect(ledger).toBeDefined();
    const alias = { table: "aliases", key: "retained-alias", birth: ledger.ref.birth };
    const field = ledger.fields.payload!;
    if (field.value.kind !== "values" || field.value.values[0]?.kind !== "text")
      throw new Error("缺少带引用的完整JSON原件");
    const value = JSON.parse(field.value.values[0].value);
    value.target.$tauRef = alias;
    const retained = {
      ...ledger,
      fields: {
        ...ledger.fields,
        payload: {
          ...field,
          value: {
            kind: "values" as const,
            values: [sqlValue(JSON.stringify(value))],
            references: [{ target: alias, required: false }],
          },
        },
      },
    };
    store.driver.db.transaction(() => {
      persistBindings(store.driver.db, [{ ref: alias, local: [sqlValue(1n)] }], store.profile);
      new ReplicaRows(store.driver.db, store.profile).save([retained]);
    })();
    expect(classify()).toEqual([false, false]);
    store.driver.db.transaction(() => {
      new ReplicaRows(store.driver.db, store.profile).save([{ ...retained, deleted: true }]);
    })();
    // 已发布资料保持原范围，删除的旧持有者不把另一份私有正文提升为全局。
    expect(classify()).toEqual([true, false]);
    expect(store.driver.db.prepare("SELECT body FROM documents ORDER BY id").pluck().all()).toEqual(
      ["private original", "shared original"]
    );
  }
);

it.each(["Node", "WASM"] as const)(
  "%s不可变物理行按声明重建完整类型及引用，未知状态和不能证明的版本保留完整载荷",
  async engine => {
    const runtime = engine === "WASM" ? await WasmReplicaRuntime.create() : undefined;
    const codec = immutableJsonValueReplicaCodec();
    const codecs = { "immutable-json@1": codec };
    const rules: Record<string, import("@tau/db-schema/replication").TablePolicy> = {
      ...policies,
      opaque: { appendOnly: true, rowSnapshot: "immutable-physical@1" },
      facts: {
        appendOnly: true,
        rowSnapshot: "immutable-physical@1",
        codecs: { payload: "immutable-json@1" },
        jsonReferences: {
          payload: [{ path: ["target"], targetTable: "notes", required: false }],
        },
      },
    };
    const store = await peer(undefined, ":memory:", "physical-proof", {
      driver: runtime?.open(),
      policies: rules,
      codecs,
      initialize(db) {
        db.exec(`CREATE TABLE facts(id INTEGER PRIMARY KEY AUTOINCREMENT,owner INTEGER NOT NULL REFERENCES folders(id),payload TEXT NOT NULL);
          INSERT INTO folders VALUES(1,'owner');
          INSERT INTO notes(id,title,body)VALUES(1,'target','body');
          INSERT INTO facts VALUES(1,1,'{ "target": 1, "value": "正文" }');
          INSERT INTO opaque VALUES(1,X'00ff80',9223372036854775807,1.25,NULL),(2,X'',-9223372036854775808,-0.125,'');`);
      },
    });
    owned.push(store);
    const definition = store.profile.definition!;
    const ordinary = Object.fromEntries(
      Object.entries(definition.policies).map(([name, policy]) => {
        const { rowSnapshot: _snapshot, ...unchanged } = policy;
        return [name, unchanged];
      })
    );
    const hash = async (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
    expect((await compileReplicationProfile(definition.catalog, ordinary, hash)).hash).toBe(
      store.profile.hash
    );
    await expect(
      compileReplicationProfile(
        definition.catalog,
        { ...ordinary, opaque: { rowSnapshot: "immutable-physical@1" } },
        hash
      )
    ).rejects.toThrow("显式不可变只追加声明");
    const db = store.driver.db;
    const identities = new ReplicaRows(db, store.profile);
    const physical = new ReplicaPhysicalRows(db, store.profile, codecs, rules, identities);
    const rows = store.logicalRows().filter(row => ["facts", "opaque"].includes(row.ref.table));
    expect(rows.map(row => row.ref.table)).toEqual(["facts", "opaque", "opaque"]);
    const fact = rows.find(row => row.ref.table === "facts")!;
    const unchanged = db.prepare("SELECT * FROM facts").all();
    for (const row of rows) {
      expect(physical.reconstruct(row.ref, row.lifecycle, row.lifecycleEvent)).toEqual(row);
      expect(physical.proves(row)).toBe(true);
    }
    if (process.env.TAU_ROW_WITNESS_CORPUS === "1") {
      const directory = resolve("../../output/replica-business/stage6/native-row-corpus");
      mkdirSync(directory, { recursive: true });
      for (const [index, row] of rows.entries()) {
        const key = JSON.stringify([row.ref.table, row.ref.key, row.ref.birth]);
        const stored = db
          .prepare("SELECT baseline FROM replica_rows WHERE row_key=?")
          .pluck()
          .get(key) as Buffer;
        const witness = readReplicaRowWitness(stored);
        if (!witness) throw new Error("native corpus requires an actual row witness");
        const origin = db
          .prepare("SELECT * FROM replica_row_origins WHERE id=?")
          .get(witness.origin);
        writeFileSync(
          join(directory, `${engine}-${index}.json`),
          JSON.stringify(
            {
              ref: row.ref,
              dictionary: store.checkpoint().id,
              profile: store.profile.hash,
              json: Buffer.from(canonicalJson(row)).toString("hex"),
              binary: encodeStoredRow(row, Buffer.from(store.checkpoint().id)).toString("hex"),
              witness: Buffer.from(stored).toString("hex"),
              origin,
            },
            (_key, value) => (typeof value === "bigint" ? String(value) : value)
          )
        );
      }
    }
    const field = Object.keys(fact.fields)[0]!;
    expect(physical.proves({ ...fact, deleted: true })).toBe(false);
    expect(
      physical.proves({
        ...fact,
        fields: {
          ...fact.fields,
          unknown: {
            value: { kind: "values", values: [sqlValue("old")] },
            stamp: fact.lifecycle,
            event: fact.lifecycleEvent,
          },
        },
      })
    ).toBe(false);
    for (const version of [
      { ...fact.fields[field]!, sources: [fact.lifecycleEvent] },
      { ...fact.fields[field]!, event: "other-event" },
      { ...fact.fields[field]!, stamp: { ...fact.lifecycle, clock: "9" } },
    ])
      expect(physical.proves({ ...fact, fields: { ...fact.fields, [field]: version } })).toBe(
        false
      );
    expect(new ReplicaPhysicalRows(db, store.profile, codecs, {}, identities).proves(fact)).toBe(
      false
    );
    expect(
      new ReplicaPhysicalRows(
        db,
        store.profile,
        { "immutable-json@1": { ...codec, physicalReconstruction: undefined } },
        rules,
        identities
      ).proves(fact)
    ).toBe(false);
    // 已删除弱引用的原身份仍可重建，不依赖当前目标业务行。
    store.write(db => db.exec("DELETE FROM notes WHERE id=1"));
    expect(physical.reconstruct(fact.ref, fact.lifecycle, fact.lifecycleEvent)).toEqual(fact);
    store.write(db => db.exec("INSERT INTO notes(title,body)VALUES('new-target','new')"));
    expect(physical.reconstruct(fact.ref, fact.lifecycle, fact.lifecycleEvent)).toEqual(fact);
    const event = db.prepare("SELECT id FROM replica_events LIMIT 1").pluck().get();
    db.prepare("INSERT INTO replica_schema_versions VALUES(?,1,1,?)").run(
      store.profile.hash,
      Buffer.from("{}")
    );
    db.prepare("INSERT INTO replica_unknown_state VALUES(?,?,?,?,?,?,?)").run(
      fact.ref.table,
      fact.ref.key,
      fact.ref.birth,
      "future",
      event,
      store.profile.hash,
      Buffer.from("unknown-original")
    );
    expect(physical.proves(fact)).toBe(false);
    expect(db.prepare("SELECT * FROM facts").all()).toEqual(unchanged);
    expect(db.prepare("SELECT payload FROM replica_unknown_state").pluck().get()).toEqual(
      Buffer.from("unknown-original")
    );
  }
);

it.each(["Node", "WASM"] as const)(
  "%s同一原生前值的已核验增量交接不重读未变化事实，篡改、外来见证和本机旁写不能沿用核验",
  async engine => {
    const runtime = engine === "WASM" ? await WasmReplicaRuntime.create() : undefined;
    const driver = (image?: Uint8Array) =>
      runtime
        ? runtime.open(image)
        : new ReplicaDriver({ nativeBinding: binding }, image ? Buffer.from(image) : ":memory:");
    let sentinelReads = 0;
    let sentinelValidations = 0;
    const json = standardReplicaCodecs["json-value@1"];
    if (!json?.normalizeSql) throw new Error("JSON codec normalization missing");
    const normalize = json.normalizeSql;
    const codecs = {
      ...standardReplicaCodecs,
      "json-value@1": {
        ...json,
        normalizeSql(...args: Parameters<typeof normalize>) {
          if (args[0][0]?.kind === "text" && args[0][0].value.includes("unchanged-sentinel"))
            sentinelReads++;
          return normalize(...args);
        },
        rowValidation: {
          reads: [],
          validate(row: import("@tau/db-schema/replication").ReplicaSqlRow) {
            if (row.body?.kind !== "text") throw new Error("expected JSON text");
            if (JSON.parse(row.body.value) === "unchanged-sentinel") sentinelValidations++;
          },
        },
      },
    };
    const rules = {
      ...policies,
      notes: { ...policies.notes, codecs: { body: "json-value@1" } },
      titles: { scope: "projection" as const },
    };
    const createTitles = (db: Database.Database) =>
      db.exec("CREATE TABLE titles(id INTEGER PRIMARY KEY, title TEXT NOT NULL)");
    const source = await peer(undefined, ":memory:", "handoff", {
      driver: driver(),
      policies: rules,
      codecs,
      initialize(db) {
        createTitles(db);
        db.exec(
          "INSERT INTO notes(id,title,body)VALUES(1,'untouched','\"unchanged-sentinel\"'),(2,'before','\"edited\"')"
        );
        db.exec("INSERT INTO titles SELECT id,title FROM notes");
      },
    });
    owned.push(source);
    const image = standaloneImage(source.driver.db.serialize());
    const observer = await peer(undefined, ":memory:", "handoff", {
      driver: driver(image),
      policies: rules,
      codecs,
      storeOptions: { initialization: "resume" },
    });
    owned.push(observer);
    observer.write(() => undefined);
    const captured = await peer(undefined, ":memory:", "handoff", {
      driver: driver(image),
      policies: rules,
      codecs,
      storeOptions: {
        initialization: "resume",
        projector: db => ({
          tables: ["titles"],
          localInputs: [],
          apply(changes) {
            const ids = changes
              ? changes.filter(row => row.table === "notes").map(row => row.oldValues[0])
              : db.prepare("SELECT id FROM notes").pluck().all();
            const project = db.prepare(
              "UPDATE titles SET title=(SELECT title FROM notes WHERE id=titles.id) WHERE id=? AND title IS NOT (SELECT title FROM notes WHERE id=titles.id)"
            );
            for (const id of ids) {
              if (id === 1n) sentinelReads++;
              project.run(id);
            }
            return ["titles"];
          },
        }),
      },
    });
    owned.push(captured);
    captured.write(() => undefined);
    expect(sentinelReads).toBeGreaterThan(0);
    const tables = [...source.profile.tables.map(table => table.name), ...REPLICA_METADATA];
    source.driver.startDelta(tables);
    source.write(db => db.exec("UPDATE notes SET title='after' WHERE id=2"));
    const bytes = source.driver.takeDelta();
    source.driver.stopDelta();
    const input = {
      expected: "same-native-before-token",
      bytes,
      sequences: {},
    };
    const verification = source.verifyCommitMaterial(input);
    if (!verification) throw new Error("verified source did not issue commit verification");
    const original = observer.driver.db.serialize();
    const corrupted = Buffer.from(bytes);
    const lastByte = corrupted.at(-1);
    if (lastByte === undefined) throw new Error("business changeset is empty");
    corrupted[corrupted.length - 1] = lastByte ^ 1;
    expect(
      observer.installVerifiedCommit({ ...input, bytes: corrupted }, verification, tables)
    ).toBe(false);
    expect(
      observer.installVerifiedCommit(
        { ...input, expected: "other-before-token" },
        verification,
        tables
      )
    ).toBe(false);
    expect(observer.installVerifiedCommit(input, structuredClone(verification), tables)).toBe(
      false
    );
    expect(observer.driver.db.serialize()).toEqual(original);
    const foreign = await peer(undefined, ":memory:", "other-actor", {
      codecs,
      policies: rules,
      initialize: createTitles,
    });
    owned.push(foreign);
    expect(foreign.installVerifiedCommit(input, verification, tables)).toBe(false);
    sentinelReads = 0;
    sentinelValidations = 0;
    expect(observer.installVerifiedCommit(input, verification, tables)).toBe(true);
    expect(sentinelValidations).toBe(0);
    observer.reconcile();
    expect(sentinelReads).toBe(0);
    expect(observer.driver.db.prepare("SELECT id,title,body FROM notes ORDER BY id").all()).toEqual(
      [
        { id: 1n, title: "untouched", body: '"unchanged-sentinel"' },
        { id: 2n, title: "after", body: '"edited"' },
      ]
    );
    expect(observer.logicalRows()).toEqual(source.logicalRows());
    expect(observer.frames()).toEqual(source.frames());
    const capturedInput = {
      expected: input.expected,
      batches: [
        source.driver.diff(
          image,
          source.profile.tables.map(table => table.name)
        ),
      ],
      bytes: source.driver.diff(image, REPLICA_METADATA),
      sequences: {},
    };
    const capturedVerification = source.verifyCommitMaterial(capturedInput);
    sentinelReads = 0;
    sentinelValidations = 0;
    expect(captured.installVerifiedCommit(capturedInput, capturedVerification, tables)).toBe(true);
    expect(sentinelValidations).toBe(0);
    captured.reconcile();
    expect(
      captured.driver.db.prepare("SELECT title FROM titles ORDER BY id").pluck().all()
    ).toEqual(["untouched", "after"]);
    expect(sentinelReads).toBe(0);
    expect(captured.logicalRows()).toEqual(source.logicalRows());
    expect(captured.frames()).toEqual(source.frames());
    observer.driver.db.exec("UPDATE notes SET title='untracked' WHERE id=1");
    expect(observer.installVerifiedCommit(input, verification, tables)).toBe(false);
    expect(() => observer.reconcile()).toThrow("检测到未进入复制事务的写入");
  }
);

it("已核验交接仍逐项拒绝接收侧额外写入并完整回滚，恢复后可沿原输入重试", async () => {
  let inject = false;
  const rules = {
    ...policies,
    notes: { ...policies.notes, triggerRoles: { handoff_side_effect: "fact" as const } },
  };
  const source = await peer(undefined, ":memory:", "handoff-effects", {
    policies: rules,
    initialize(db) {
      db.function("handoff_fault", () => 0);
      db.exec(
        "INSERT INTO notes(id,title,body)VALUES(1,'untouched','body'),(2,'before','body');CREATE TRIGGER handoff_side_effect AFTER UPDATE OF title ON notes WHEN handoff_fault()=1 AND NEW.id=2 BEGIN UPDATE notes SET title='extra' WHERE id=1;END"
      );
    },
  });
  owned.push(source);
  const observer = await peer(undefined, ":memory:", "handoff-effects", {
    policies: rules,
    driver: new ReplicaDriver(
      { nativeBinding: binding },
      standaloneImage(source.driver.db.serialize())
    ),
    initialize(db) {
      db.function("handoff_fault", () => Number(inject));
    },
    storeOptions: { initialization: "resume" },
  });
  owned.push(observer);
  observer.reconcile();
  const tables = [...source.profile.tables.map(table => table.name), ...REPLICA_METADATA];
  source.driver.startDelta(tables);
  source.write(db => db.exec("UPDATE notes SET title='after' WHERE id=2"));
  const input = { expected: "exact-before", bytes: source.driver.takeDelta(), sequences: {} };
  source.driver.stopDelta();
  const verification = source.verifyCommitMaterial(input);
  const before = {
    rows: observer.logicalRows(),
    frames: observer.frames(),
    physical: observer.driver.db.prepare("SELECT * FROM notes ORDER BY id").all(),
  };
  inject = true;
  expect(() => observer.installVerifiedCommit(input, verification, tables)).toThrow(
    "未计划的事实副作用"
  );
  expect({
    rows: observer.logicalRows(),
    frames: observer.frames(),
    physical: observer.driver.db.prepare("SELECT * FROM notes ORDER BY id").all(),
  }).toEqual(before);
  inject = false;
  observer.reconcile();
  expect(observer.installVerifiedCommit(input, verification, tables)).toBe(true);
  observer.reconcile();
  expect(observer.logicalRows()).toEqual(source.logicalRows());
  expect(observer.driver.db.pragma("foreign_key_check")).toEqual([]);
});

it("本机回执不产生全局事件，本机COMMIT及后续事实引用失败仍完整回滚", async () => {
  const store = await peer(undefined, ":memory:", "local-receipts", {
    initialize(db) {
      db.exec(
        "CREATE TABLE receipt_sources(id INTEGER PRIMARY KEY);CREATE TABLE local_receipts(id INTEGER PRIMARY KEY,parent_id INTEGER REFERENCES receipt_sources(id) DEFERRABLE INITIALLY DEFERRED,value TEXT);CREATE TABLE json_refs(id INTEGER PRIMARY KEY AUTOINCREMENT,payload TEXT NOT NULL);INSERT INTO receipt_sources VALUES(1);INSERT INTO local_receipts VALUES(1,1,'before');INSERT INTO notes(id,title,body)VALUES(1,'original','body');INSERT INTO json_refs VALUES(1,'{\"target\":1}')"
      );
    },
    policies: {
      ...policies,
      receipt_sources: { scope: "local" },
      local_receipts: { scope: "local" },
      json_refs: {
        jsonReferences: { payload: [{ path: ["target"], targetTable: "notes" }] },
      },
    },
  });
  owned.push(store);
  const frames = store.frames();
  store.write(db => db.exec("UPDATE local_receipts SET value='ready' WHERE id=1"));
  const receipt = store.driver.db.prepare("SELECT * FROM local_receipts").get();
  expect(receipt).toMatchObject({ value: "ready" });
  expect(store.frames()).toEqual(frames);
  expect(() =>
    store.write(db => db.exec("UPDATE local_receipts SET parent_id=999 WHERE id=1"))
  ).toThrow("FOREIGN KEY constraint failed");
  expect(store.driver.db.prepare("SELECT * FROM local_receipts").get()).toEqual(receipt);
  expect(() => store.write(db => db.exec("DELETE FROM notes WHERE id=1"))).toThrow(
    "JSON 复制引用目标不存在"
  );
  expect(store.driver.db.prepare("SELECT title FROM notes WHERE id=1").pluck().get()).toBe(
    "original"
  );
  expect(store.frames()).toEqual(frames);
  store.write(db => db.exec("UPDATE notes SET title='after' WHERE id=1"));
  expect(store.driver.db.prepare("SELECT title FROM notes WHERE id=1").pluck().get()).toBe("after");
  expect(store.frames().length).toBe(frames.length + 1);
});

it("新附属表仅凭主键外键关系参与同步，同号创建与字段并发保持正确归属，级联删除不复活", async () => {
  const sql =
    "CREATE TABLE owners(id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT NOT NULL UNIQUE);CREATE TABLE details(owner INTEGER PRIMARY KEY REFERENCES owners(id) ON DELETE CASCADE,note TEXT NOT NULL DEFAULT '',flag INTEGER NOT NULL DEFAULT 0);CREATE TABLE extras(owner INTEGER PRIMARY KEY REFERENCES details(owner) ON DELETE CASCADE,label TEXT NOT NULL)";
  const open = async (actor: string, checkpoint?: ReplicaCheckpoint) => {
    const driver = new ReplicaDriver({}, ":memory:");
    driver.db.exec(sql);
    try {
      const store = await ReplicaStore.open(
        driver,
        { source: "inferred-owned-key", epoch: "epoch", actor },
        {},
        checkpoint
      );
      owned.push(store);
      return store;
    } catch (error) {
      driver.close();
      throw error;
    }
  };
  const left = await open("a");
  left.write(db =>
    db.exec(
      "INSERT INTO owners VALUES(1,'shared');INSERT INTO details(owner,note)VALUES(1,'before');INSERT INTO extras VALUES(1,'original')"
    )
  );
  const right = await open("b", left.checkpoint()),
    oracle = await open("oracle", left.checkpoint());
  await exchange(left, right);
  await exchange(left, oracle);
  const create = (store: ReplicaStore, name: string) =>
    store.write(db => {
      const id = db.prepare("INSERT INTO owners(name)VALUES(?)").run(name).lastInsertRowid;
      db.prepare("INSERT INTO details(owner,note)VALUES(?,?)").run(id, name + " detail");
      db.prepare("INSERT INTO extras(owner,label)VALUES(?,?)").run(id, name + " extra");
      return id;
    });
  expect(create(left, "left")).toBe(create(right, "right"));
  left.write(db => db.exec("UPDATE details SET note='left edit' WHERE owner=1"));
  right.write(db => db.exec("UPDATE details SET flag=1 WHERE owner=1"));
  const read = (store: ReplicaStore) =>
    store.driver.db
      .prepare(
        "SELECT o.name,d.note,d.flag,e.label FROM owners o JOIN details d ON d.owner=o.id JOIN extras e ON e.owner=d.owner ORDER BY o.name"
      )
      .all();
  for (const source of [right, left])
    for (const target of [left, right, oracle])
      if (source !== target) {
        await exchange(source, target, true);
        await exchange(source, target, true);
      }
  for (const store of [left, right, oracle])
    expect(read(store)).toEqual([
      { name: "left", note: "left detail", flag: 0n, label: "left extra" },
      { name: "right", note: "right detail", flag: 0n, label: "right extra" },
      { name: "shared", note: "left edit", flag: 1n, label: "original" },
    ]);
  right.write(db => db.exec("UPDATE details SET note='offline stale' WHERE owner=1"));
  left.write(db => db.exec("DELETE FROM owners WHERE id=1"));
  for (const source of [right, left])
    for (const target of [left, right, oracle])
      if (source !== target) await exchange(source, target, true);
  for (const store of [left, right, oracle]) {
    expect(read(store).map(row => (row as { name: string }).name)).toEqual(["left", "right"]);
    expect(canonicalJson(store.logicalRows())).toBe(canonicalJson(left.logicalRows()));
    expect(store.outcomes().every(outcome => outcome.status === "applied")).toBe(true);
    expect(store.driver.db.pragma("foreign_key_check")).toEqual([]);
  }
});

it("文本列保存整数目标引用时遵循SQLite亲和性，宽整数和两端同号对象重映射后可继续对账", async () => {
  const sql =
    "CREATE TABLE objects(id INTEGER PRIMARY KEY AUTOINCREMENT,label TEXT NOT NULL);CREATE TABLE text_refs(id INTEGER PRIMARY KEY AUTOINCREMENT,owner TEXT NOT NULL);";
  const declaration = {
    text_refs: {
      references: [{ columns: ["owner"], targetTable: "objects", targetColumns: ["id"] }],
    },
  };
  const open = async (actor: string, checkpoint?: ReplicaCheckpoint) => {
    const driver = new ReplicaDriver({}, ":memory:");
    driver.db.exec(sql);
    const store = await ReplicaStore.open(
      driver,
      { source: "typed-ref", epoch: "epoch", actor },
      declaration,
      checkpoint
    );
    owned.push(store);
    return store;
  };
  const left = await open("a"),
    right = await open("b", left.checkpoint());
  left.write(db =>
    db.exec(
      "INSERT INTO objects VALUES(9007199254740993,'left');INSERT INTO text_refs(owner)VALUES('9007199254740993')"
    )
  );
  right.write(db =>
    db.exec(
      "INSERT INTO objects VALUES(9007199254740993,'right');INSERT INTO text_refs(owner)VALUES('9007199254740993')"
    )
  );
  left.reconcile();
  right.reconcile();
  for (const frame of left.frames()) await right.receive(frame);
  right.reconcile();
  for (const frame of right.frames()) await left.receive(frame);
  left.reconcile();
  for (const store of [left, right])
    expect(
      store.driver.db
        .prepare(
          "SELECT o.label,typeof(r.owner) kind FROM text_refs r JOIN objects o ON o.id=r.owner ORDER BY o.label"
        )
        .all()
    ).toEqual([
      { label: "left", kind: "text" },
      { label: "right", kind: "text" },
    ]);
  expect(canonicalJson(left.logicalRows())).toBe(canonicalJson(right.logicalRows()));
});

it("声明式唯一关系在并发与相反到达顺序下给出同一裁决，独立事实继续同步", async () => {
  const constrained = { ...policies, notes: { ...policies.notes, unique: [["folder_id"]] } };
  const left = await peer(undefined, ":memory:", "a", { policies: constrained });
  owned.push(left);
  left.write(db => db.prepare("INSERT INTO folders(title)VALUES('owner')").run());
  const checkpoint = left.checkpoint();
  const right = await peer(checkpoint, ":memory:", "b", { policies: constrained }),
    reverse = await peer(checkpoint, ":memory:", "c", { policies: constrained });
  owned.push(right, reverse);
  await exchange(left, right);
  await exchange(left, reverse);
  const folder = (store: ReplicaStore) =>
    store.driver.db.prepare("SELECT id FROM folders WHERE title='owner'").pluck().get() as bigint;
  left.write(db =>
    db.prepare("INSERT INTO notes(folder_id,title,body)VALUES(?,'left','one')").run(folder(left))
  );
  right.write(db =>
    db.prepare("INSERT INTO notes(folder_id,title,body)VALUES(?,'right','two')").run(folder(right))
  );
  right.write(db => db.prepare("INSERT INTO folders(title)VALUES('independent')").run());
  const frames = [...right.frames(), ...left.frames()].reverse();
  for (const frame of frames) await reverse.receive(frame);
  reverse.reconcile();
  await exchange(left, right, true);
  await exchange(right, left, true);
  for (const store of [right, reverse]) {
    expect(canonicalJson(store.logicalRows())).toBe(canonicalJson(left.logicalRows()));
    expect(store.outcomes()).toEqual(left.outcomes());
  }
  expect(left.outcomes().filter(outcome => outcome.status === "conflict")).toHaveLength(1);
  expect(
    left
      .diagnosticSummary()
      .recent.some(
        event =>
          event.phase === "conflict" &&
          event.table === "notes" &&
          /^[a-f0-9]{16}$/.test(event.rowHash ?? "") &&
          event.reason === "declared-unique-constraint"
      )
  ).toBe(true);
  expect(
    left.driver.db.prepare("SELECT title FROM folders WHERE title='independent'").pluck().get()
  ).toBe("independent");
  const before = left.frames();
  expect(() =>
    left.write(db =>
      db
        .prepare("INSERT INTO notes(folder_id,title,body)VALUES(?,'duplicate','three')")
        .run(folder(left))
    )
  ).toThrow("唯一约束");
  expect(left.frames()).toEqual(before);
  left.write(db => db.exec("INSERT INTO notes(title,body)VALUES('null-a','a'),('null-b','b')"));
  expect(
    left.driver.db.prepare("SELECT count(*) FROM notes WHERE folder_id IS NULL").pluck().get()
  ).toBe(2n);
  const other = left.driver.db
    .prepare("SELECT id FROM folders WHERE title='independent'")
    .pluck()
    .get() as bigint;
  left.write(db =>
    db.prepare("INSERT INTO notes(folder_id,title,body)VALUES(?,'second-slot','second')").run(other)
  );
  left.write(db => {
    db.prepare("UPDATE notes SET folder_id=? WHERE folder_id=?").run(folder(left), other);
    db.prepare("UPDATE notes SET folder_id=? WHERE title<>'second-slot' AND folder_id=?").run(
      other,
      folder(left)
    );
  });
  expect(
    left.driver.db.prepare("SELECT title FROM notes WHERE folder_id=?").pluck().get(folder(left))
  ).toBe("second-slot");
});

it("已有资料违反声明式唯一性时不建立复制会话，原行和字节保留", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tau-declared-unique-"));
  directories.push(directory);
  const filename = join(directory, "source.db");
  await expect(
    peer(undefined, filename, "a", {
      policies: { ...policies, notes: { ...policies.notes, unique: [["folder_id"]] } },
      initialize: db =>
        db.exec(
          "INSERT INTO folders(id,title)VALUES(1,'owner');INSERT INTO notes(folder_id,title,body)VALUES(1,'one','original-one'),(1,'two','original-two')"
        ),
    })
  ).rejects.toThrow("唯一约束");
  const raw = new Database(filename, { readonly: true, fileMustExist: true });
  try {
    expect(raw.prepare("SELECT title,body FROM notes ORDER BY title").all()).toEqual([
      { title: "one", body: "original-one" },
      { title: "two", body: "original-two" },
    ]);
    expect(raw.prepare("SELECT count(*) FROM replica_state").pluck().get()).toBe(0);
  } finally {
    raw.close();
  }
  const source = await peer(undefined, ":memory:", "unvalidated", {
    initialize: db =>
      db.exec(
        "INSERT INTO folders(id,title)VALUES(1,'owner');INSERT INTO notes(folder_id,title,body)VALUES(1,'one','one'),(1,'two','two')"
      ),
  });
  const constrained = { ...policies, notes: { ...policies.notes, unique: [["folder_id"]] } };
  const empty = await peer(undefined, ":memory:", "empty", { policies: constrained });
  owned.push(source, empty);
  const checkpoint = { ...source.checkpoint(), profile: empty.profile.hash },
    targetFile = join(directory, "target.db");
  await expect(peer(checkpoint, targetFile, "target", { policies: constrained })).rejects.toThrow(
    "唯一约束"
  );
  const target = new Database(targetFile, { readonly: true, fileMustExist: true });
  try {
    expect(target.prepare("SELECT count(*) FROM notes").pluck().get()).toBe(0);
    expect(target.prepare("SELECT count(*) FROM replica_identity").pluck().get()).toBe(0);
    expect(target.prepare("SELECT count(*) FROM replica_state").pluck().get()).toBe(0);
  } finally {
    target.close();
  }
});

it("自然关系显式删除后可重新添加，文本主键的无损检查不会阻止新的用户意图", async () => {
  const left = await peer(),
    right = await peer(left.checkpoint());
  owned.push(left, right);
  left.write(db => {
    db.prepare("INSERT INTO notes(id,title,body)VALUES(1,'owner','body')").run();
    db.prepare("INSERT INTO links(note_id,kind,position)VALUES(1,'pin',0)").run();
  });
  left.write(db => db.prepare("DELETE FROM links WHERE note_id=1 AND kind='pin'").run());
  left.write(db => db.prepare("INSERT INTO links(note_id,kind,position)VALUES(1,'pin',9)").run());
  await exchange(left, right, true);
  expect(right.driver.db.prepare("SELECT kind,position FROM links").all()).toEqual([
    { kind: "pin", position: 9n },
  ]);
});

it("损坏 UTF8 不会被替换字符伪装成可同步正文，初始化保留原字节，受管写入拒绝后不留事件", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tau-lossless-text-"));
  directories.push(directory);
  const filename = join(directory, "bad.db");
  await expect(
    peer(undefined, filename, "bad-text", {
      initialize: db =>
        db.exec("INSERT INTO notes(title,body)VALUES('bad',CAST(x'61FF0062' AS TEXT))"),
    })
  ).rejects.toThrow("文本不能无损编码");
  const db = new Database(filename, { readonly: true, fileMustExist: true });
  try {
    expect(db.prepare("SELECT hex(CAST(body AS BLOB)) FROM notes").pluck().get()).toBe("61FF0062");
  } finally {
    db.close();
  }
  const healthy = await peer();
  owned.push(healthy);
  const frames = healthy.frames();
  expect(() =>
    healthy.write(db =>
      db.exec("INSERT INTO notes(title,body)VALUES('bad',CAST(x'61FF0062' AS TEXT))")
    )
  ).toThrow("文本不能无损编码");
  expect(healthy.driver.db.prepare("SELECT * FROM notes").all()).toEqual([]);
  expect(healthy.frames()).toEqual(frames);
});
it.each(["UTF-16le", "UTF-16be"] as const)(
  "合法 %s 文本含 NUL 和非 BMP 字符往返保持原值",
  async encoding => {
    const db = new Database(":memory:");
    db.pragma(`encoding='${encoding}'`);
    db.exec(schema);
    const text = "记录\0🙂";
    db.prepare("INSERT INTO notes(title,body)VALUES(?,?)").run(text, text);
    const driver = new ReplicaDriver({}, db);
    let source: ReplicaStore;
    try {
      source = await ReplicaStore.open(driver, { ...namespace, actor: "utf16" }, policies);
    } catch (error) {
      driver.close();
      throw error;
    }
    owned.push(source);
    const target = await peer(source.checkpoint());
    owned.push(target);
    expect(target.driver.db.prepare("SELECT title,body FROM notes").get()).toEqual({
      title: text,
      body: text,
    });
    expect(source.driver.db.prepare("SELECT title,body FROM notes").get()).toEqual({
      title: text,
      body: text,
    });
    source.write(db => db.prepare("UPDATE notes SET body=?").run(text + " updated"));
    await exchange(source, target);
    target.write(db => db.prepare("UPDATE notes SET title=?").run(text + " remote"));
    await exchange(target, source);
    expect(source.driver.db.prepare("SELECT title,body FROM notes").get()).toEqual({
      title: text + " remote",
      body: text + " updated",
    });
    expect(target.driver.db.prepare("SELECT title,body FROM notes").get()).toEqual({
      title: text + " remote",
      body: text + " updated",
    });
  }
);

it("事实表相同但已声明的读取投影结构不同，首次加入仍拒绝不兼容的检查点", async () => {
  const declaration = { ...policies, display_cache: { scope: "projection" as const } };
  const source = await peer(undefined, ":memory:", "projection-schema", {
    policies: declaration,
    initialize: db =>
      db.exec(
        "CREATE TABLE display_cache(id INTEGER PRIMARY KEY,title TEXT);INSERT INTO notes(title,body)VALUES('original','original')"
      ),
  });
  owned.push(source);
  await expect(
    peer(source.checkpoint(), ":memory:", "other-schema", {
      policies: declaration,
      initialize: db =>
        db.exec("CREATE TABLE display_cache(id INTEGER PRIMARY KEY,title TEXT,color TEXT)"),
    })
  ).rejects.toThrow();
  expect(source.driver.db.prepare("SELECT title,body FROM notes").get()).toEqual({
    title: "original",
    body: "original",
  });
});

it("事实和本机缓存共享编号池时，首次接收、缓存插入和重开后的增量不会撞号", async () => {
  const declaration = {
    ...policies,
    notes: { ...policies.notes, allocator: "event_pool" },
    event_pool: { scope: "projection" as const },
  };
  const extra = "CREATE TABLE event_pool(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT);";
  const left = await peer(undefined, ":memory:", "pool-source", {
    policies: declaration,
    initialize: db => db.exec(extra + "INSERT INTO notes(title,body)VALUES('first','body')"),
  });
  owned.push(left);
  const directory = mkdtempSync(join(tmpdir(), "tau-shared-pool-"));
  directories.push(directory);
  const filename = join(directory, "target.db");
  const right = await peer(left.checkpoint(), filename, "pool-target", {
    policies: declaration,
    initialize: db => {
      db.exec(extra);
      db.prepare("INSERT INTO sqlite_sequence(name,seq)VALUES('event_pool',?)").run(9000);
    },
  });
  owned.push(right);
  expect(right.driver.db.prepare("SELECT id FROM notes").pluck().get()).toBe(9001n);
  expect(
    right.driver.db.prepare("INSERT INTO event_pool(title)VALUES('cached')").run().lastInsertRowid
  ).toBe(9002n);
  right.close();
  const reopened = await peer(undefined, filename, "pool-target", {
    policies: declaration,
    initialize: db => db.exec(extra.replace("CREATE TABLE ", "CREATE TABLE IF NOT EXISTS ")),
  });
  owned.push(reopened);
  left.write(db => db.exec("INSERT INTO notes(title,body)VALUES('second','body')"));
  await exchange(left, reopened);
  expect(reopened.driver.db.prepare("SELECT id,title FROM notes ORDER BY title").all()).toEqual([
    { id: 9001n, title: "first" },
    { id: 9003n, title: "second" },
  ]);
  expect(reopened.driver.db.prepare("SELECT id,title FROM event_pool").all()).toEqual([
    { id: 9002n, title: "cached" },
  ]);
  expect(
    reopened.driver.db.prepare("INSERT INTO event_pool(title)VALUES('next cached')").run()
      .lastInsertRowid
  ).toBe(9004n);
});

it.each([5000, 9007199254740993n])(
  "精确编号水位 %s 在首次接收和重开后不复用已删编号",
  async watermark => {
    const left = await peer(undefined, ":memory:", "watermark-source", {
      initialize: db => db.exec("INSERT INTO notes(title,body)VALUES('source','body')"),
    });
    owned.push(left);
    const directory = mkdtempSync(join(tmpdir(), "tau-watermark-"));
    directories.push(directory);
    const filename = join(directory, "target.db");
    const right = await peer(left.checkpoint(), filename, "watermark-target", {
      initialize: db => {
        db.exec(
          "INSERT INTO folders(title)VALUES('temporary');DELETE FROM folders;INSERT INTO notes(title,body)VALUES('temporary','temporary');DELETE FROM notes;"
        );
        db.prepare("UPDATE sqlite_sequence SET seq=? WHERE name IN('folders','notes')").run(
          watermark
        );
      },
    });
    owned.push(right);
    const counter = BigInt(watermark),
      note = right.driver.db.prepare("SELECT id,title FROM notes").get() as {
        id: bigint;
        title: string;
      };
    expect(note.title).toBe("source");
    expect(note.id).toBeGreaterThan(counter);
    right.close();
    const reopened = await peer(undefined, filename, "watermark-target");
    owned.push(reopened);
    reopened.write(db => db.prepare("INSERT INTO folders(title)VALUES('new folder')").run());
    expect(reopened.driver.db.prepare("SELECT id FROM folders").pluck().get()).toBeGreaterThan(
      counter
    );
    expect(reopened.driver.db.prepare("SELECT id,title FROM notes").get()).toEqual(note);
  }
);

it.each([1.5, Number.MAX_SAFE_INTEGER + 1, Infinity, "invalid-counter"])(
  "不可解释的编号水位 %s 拒绝首次导入，源数据和目标水位保持原样",
  async watermark => {
    const source = await peer(undefined, ":memory:", "watermark-source", {
      initialize: db =>
        db.exec("INSERT INTO notes(id,title,body)VALUES(41,'original','original body')"),
    });
    owned.push(source);
    const directory = mkdtempSync(join(tmpdir(), "tau-invalid-watermark-"));
    directories.push(directory);
    const filename = join(directory, "source.db");
    await expect(
      peer(source.checkpoint(), filename, "watermark", {
        initialize: db => {
          db.exec(
            "INSERT INTO notes(id,title,body)VALUES(99,'temporary','temporary');DELETE FROM notes"
          );
          db.prepare("UPDATE sqlite_sequence SET seq=? WHERE name='notes'").run(watermark);
        },
      })
    ).rejects.toThrow("水位不是可精确表示的整数");
    const db = new Database(filename, { readonly: true, fileMustExist: true });
    try {
      expect(db.prepare("SELECT id,title,body FROM notes").all()).toEqual([]);
      expect(source.driver.db.prepare("SELECT id,title,body FROM notes").get()).toEqual({
        id: 41n,
        title: "original",
        body: "original body",
      });
      expect(db.prepare("SELECT * FROM replica_state").all()).toEqual([]);
      expect(db.prepare("SELECT seq FROM sqlite_sequence WHERE name='notes'").pluck().get()).toBe(
        watermark
      );
    } finally {
      db.close();
    }
    const repaired = new Database(filename);
    try {
      repaired.prepare("UPDATE sqlite_sequence SET seq=? WHERE name='notes'").run(1000n);
    } finally {
      repaired.close();
    }
    const retried = await peer(source.checkpoint(), filename, "watermark");
    owned.push(retried);
    expect(retried.driver.db.prepare("SELECT id,title,body FROM notes").get()).toEqual({
      id: 1001n,
      title: "original",
      body: "original body",
    });
  }
);

it("离线创建的关系跟随目标唯一字段改名，目标主键身份保持不变", async () => {
  const make = async (checkpoint?: ReplicaCheckpoint, actor = "z") => {
    const store = await peer(checkpoint, ":memory:", actor, {
      initialize: db => {
        db.exec(
          "CREATE TABLE named_links(id INTEGER PRIMARY KEY AUTOINCREMENT,folder_title TEXT NOT NULL)"
        );
        if (!checkpoint) db.exec("INSERT INTO folders(id,title)VALUES(42,'旧名称')");
      },
      policies: {
        ...policies,
        named_links: {
          references: [
            { columns: ["folder_title"], targetTable: "folders", targetColumns: ["title"] },
          ],
        },
      },
    });
    owned.push(store);
    return store;
  };
  const left = await make(),
    right = await make(left.checkpoint(), "a");
  left.write(db => db.exec("UPDATE folders SET title='新名称' WHERE id=42"));
  right.write(db => db.exec("INSERT INTO named_links(folder_title)VALUES('旧名称')"));
  await exchange(left, right);
  await exchange(right, left);
  for (const store of [left, right])
    expect(store.driver.db.prepare("SELECT folder_title FROM named_links").pluck().get()).toBe(
      "新名称"
    );
  expect(visible(left)).toEqual(visible(right));
});
async function pair() {
  const left = await peer();
  owned.push(left);
  const right = await peer(left.checkpoint());
  owned.push(right);
  return [left, right] as const;
}
afterEach(() => {
  for (const store of owned.splice(0)) if (store.driver.db.open) store.close();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

it("连接工厂包装后普通业务 SQL、配置链和嵌套事务自动记录增量", async () => {
  const [left, right] = await pair(),
    database = managedReplicaDatabase(left);
  const insert = database
    .prepare("INSERT INTO notes(title,body)VALUES(?,?)")
    .bind("自动捕获", "正文");
  insert.run();
  database.transaction(() => {
    database.prepare("UPDATE notes SET body='事务修改'").run();
    expect(() =>
      database.transaction(() => {
        database.prepare("INSERT INTO folders(title)VALUES('回滚')").run();
        throw new Error("nested");
      })()
    ).toThrow("nested");
  })();
  const returned = database.prepare("UPDATE notes SET body='返回值' RETURNING body").pluck().get();
  expect(returned).toBe("返回值");
  await exchange(left, right);
  expect(right.driver.db.prepare("SELECT title,body FROM notes").get()).toEqual({
    title: "自动捕获",
    body: "返回值",
  });
  expect(right.driver.db.prepare("SELECT * FROM folders").all()).toEqual([]);
  expect(left.frames()).toHaveLength(3);
});

it("两台设备同号新建后保留两份对象且引用不串绑", async () => {
  const [left, right] = await pair();
  for (const [store, title] of [
    [left, "电脑"],
    [right, "手机"],
  ] as const)
    store.write(db => {
      db.prepare("INSERT INTO folders(id,title) VALUES(42,?)").run(title);
      db.prepare("INSERT INTO notes(id,folder_id,title,body) VALUES(42,42,?,?)").run(
        title,
        title + "正文"
      );
      db.prepare("INSERT INTO links VALUES(42,'pin',1)").run();
    });
  await exchange(left, right, true);
  await exchange(right, left);
  expect(visible(left)).toEqual(visible(right));
  for (const store of [left, right])
    expect(
      store.driver.db
        .prepare(
          "SELECT n.title,f.title AS folder FROM notes n JOIN folders f ON f.id=n.folder_id ORDER BY n.title"
        )
        .all()
    ).toEqual([
      { title: "手机", folder: "手机" },
      { title: "电脑", folder: "电脑" },
    ]);
});

it("不同字段并发合并且完成状态原子组保持有效", async () => {
  const [left, right] = await pair();
  left.write(db => db.prepare("INSERT INTO notes(title,body) VALUES('初稿','原文')").run());
  await exchange(left, right);
  left.write(db => db.prepare("UPDATE notes SET title='改名' WHERE id=1").run());
  right.write(db =>
    db.prepare("UPDATE notes SET body='新正文',done=1,completed_at=12 WHERE id=1").run()
  );
  await exchange(left, right, true);
  await exchange(right, left, true);
  for (const store of [left, right])
    expect(store.driver.db.prepare("SELECT title,body,done,completed_at FROM notes").get()).toEqual(
      { title: "改名", body: "新正文", done: 1n, completed_at: 12n }
    );
});

it("同一字段不靠设备时间裁决并且保留双方事件", async () => {
  const [left, right] = await pair();
  left.write(db => db.prepare("INSERT INTO notes(title,body) VALUES('标题','原文')").run());
  await exchange(left, right);
  left.write(db => db.prepare("UPDATE notes SET body='左' WHERE id=1").run());
  right.write(db => db.prepare("UPDATE notes SET body='右' WHERE id=1").run());
  await exchange(left, right);
  await exchange(right, left);
  expect(visible(left)).toEqual(visible(right));
  expect(left.frames()).toHaveLength(3);
  expect(
    left
      .frames()
      .map(frame => new TextDecoder().decode(frame))
      .join()
  ).toContain("左");
  expect(
    left
      .frames()
      .map(frame => new TextDecoder().decode(frame))
      .join()
  ).toContain("右");
});

it("唯一约束冲突的结果与到达顺序无关且不阻塞同设备的独立数据", async () => {
  const [left, right] = await pair();
  left.write(db => db.prepare("INSERT INTO notes(title,body) VALUES('同名','左')").run());
  right.write(db => db.prepare("INSERT INTO notes(title,body) VALUES('同名','右')").run());
  right.write(db => db.prepare("INSERT INTO folders(title) VALUES('独立文件夹')").run());
  await exchange(left, right, true);
  await exchange(right, left, true);
  expect(visible(left)).toEqual(visible(right));
  expect(left.outcomes()).toEqual(right.outcomes());
  expect(left.outcomes().filter(row => row.status === "conflict")).toHaveLength(1);
  expect(left.driver.db.prepare("SELECT title FROM folders").all()).toEqual([
    { title: "独立文件夹" },
  ]);
});

it("没有新收件时重开仍能安装上轮等待的二进制原件，重复回放不重复写入", async () => {
  const home = mkdtempSync(join(tmpdir(), "tau-replay-"));
  directories.push(home);
  const file = join(home, "receiver.db");
  const source = await peer();
  owned.push(source);
  const target = await peer(source.checkpoint(), file, "receiver", {
    storeOptions: { deferApply: () => ["local-preparation:document"] },
  });
  owned.push(target);
  const bytes = Buffer.alloc(48000, 0xab);
  source.write(db => db.prepare("INSERT INTO opaque(bits) VALUES(?)").run(bytes));
  await exchange(source, target);
  expect(target.outcomes().map(row => row.status)).toEqual(["waiting"]);
  expect(target.driver.db.prepare("SELECT bits FROM opaque").get()).toBeUndefined();
  target.close();

  const fields = new ReplayFields(join(home, "values"));
  try {
    const resumed = await peer(undefined, file, "receiver", {
      storeOptions: {
        eventWindow: false,
        stageReplayFields: input => fields.stage(input),
        stageInstall: driver => fields.install(driver, file),
      },
    });
    owned.push(resumed);
    resumed.reconcile();
    resumed.reconcile();
    fields.check();
    expect(resumed.outcomes().map(row => row.status)).toEqual(["applied"]);
    expect(resumed.driver.db.prepare("SELECT bits FROM opaque").pluck().all()).toEqual([bytes]);
  } finally {
    fields.close();
  }
});

it("乱序与重复收件等待前置创建并且只物化一次", async () => {
  const [left, right] = await pair();
  left.write(db => db.prepare("INSERT INTO notes(title,body) VALUES('一','原文')").run());
  left.write(db => db.prepare("UPDATE notes SET body='新' WHERE id=1").run());
  const frames = left.frames();
  const update = frames[1],
    creation = frames[0];
  if (!update || !creation) throw new Error("缺少测试增量");
  await right.receive(update);
  right.reconcile();
  expect(right.outcomes()[0]?.status).toBe("waiting");
  await right.receive(creation);
  right.reconcile();
  await right.receive(update);
  right.reconcile();
  expect(visible(left)).toEqual(visible(right));
  expect(right.frames()).toHaveLength(2);
  expect(right.driver.db.prepare("SELECT count(*) AS n FROM notes").get()).toEqual({ n: 1n });
});

it("删除阻止迟到更新复活且不会复用已删除的本机编号", async () => {
  const [left, right] = await pair();
  left.write(db => db.prepare("INSERT INTO notes(title,body) VALUES('一','原文')").run());
  await exchange(left, right);
  left.write(db => db.prepare("DELETE FROM notes WHERE id=1").run());
  right.write(db => db.prepare("UPDATE notes SET body='离线修改' WHERE id=1").run());
  await exchange(left, right);
  await exchange(right, left);
  expect(visible(left)).toEqual([]);
  expect(visible(right)).toEqual([]);
  left.write(db => db.prepare("INSERT INTO notes(title,body) VALUES('二','新')").run());
  expect(left.driver.db.prepare("SELECT id FROM notes").pluck().get()).toBe(2n);
});

it("WASM 核验副本保留零长二进制、内嵌空字符、宽整数和实数", async () => {
  const runtime = await WasmReplicaRuntime.create();
  const store = await peer(undefined, ":memory:", "phone", {
    driver: runtime.open(),
    initialize(db) {
      db.exec(
        "INSERT INTO opaque(bits,wide,real_value,nullable) VALUES(x'',9223372036854775806,2.0,'a'||char(0)||'b'),(x'00FF',-9223372036854775807,0.25,NULL)"
      );
    },
  });
  owned.push(store);
  const mirror = createFactMirror(store.driver, store.profile);
  try {
    expect(
      mirror.db
        .prepare(
          "SELECT typeof(bits),hex(bits),wide,typeof(real_value),real_value,hex(nullable),nullable IS NULL FROM opaque ORDER BY id"
        )
        .raw()
        .all()
    ).toEqual([
      ["blob", "", 9223372036854775806n, "real", 2, "610062", 0n],
      ["blob", "00FF", -9223372036854775807n, "real", 0.25, "", 1n],
    ]);
  } finally {
    mirror.close();
  }
});

it("原始 BLOB 与大整数跨设备保真，失败的写入不留下发件记录", async () => {
  const [left, right] = await pair();
  expect(() =>
    left.write(db => {
      db.prepare("INSERT INTO opaque(bits,wide) VALUES(?,?)").run(
        Buffer.from([0, 255]),
        9223372036854775806n
      );
      throw new Error("abort");
    })
  ).toThrow("abort");
  expect(left.frames()).toHaveLength(0);
  left.write(db =>
    db
      .prepare("INSERT INTO opaque(bits,wide,real_value,nullable) VALUES(?,?,?,NULL)")
      .run(Buffer.from([0, 255]), 9223372036854775806n, 1.25)
  );
  await exchange(left, right);
  expect(right.driver.db.prepare("SELECT bits,wide,real_value,nullable FROM opaque").get()).toEqual(
    { bits: Buffer.from([0, 255]), wide: 9223372036854775806n, real_value: 1.25, nullable: null }
  );
});

it("初次检查点中断后保留分页并恢复，引用重映射和二进制值完整，未就绪库不能误作新库", async () => {
  const installTrigger = (db: Database.Database) =>
    db.exec(
      "CREATE TRIGGER IF NOT EXISTS local_note_effect AFTER INSERT ON notes WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0 BEGIN INSERT INTO opaque(bits,wide)VALUES(x'FF',7);END;"
    );
  const declared = {
    ...policies,
    notes: { ...policies.notes, triggerRoles: { local_note_effect: "fact" as const } },
  };
  const source = await peer(undefined, ":memory:", undefined, {
    initialize: db => {
      db.prepare("INSERT INTO folders(id,title)VALUES(42,'基线分组')").run();
      db.prepare("INSERT INTO notes(id,folder_id,title,body)VALUES(42,42,'基线正文','保留')").run();
      db.prepare("INSERT INTO links VALUES(42,'链接',1)").run();
      db.prepare("INSERT INTO opaque(bits,wide)VALUES(?,?)").run(
        Buffer.from([0, 255]),
        9223372036854775806n
      );
      installTrigger(db);
    },
    policies: declared,
  });
  owned.push(source);
  const directory = mkdtempSync(join(tmpdir(), "tau-replica-bootstrap-")),
    filename = join(directory, "main.db"),
    actor = randomUUID();
  directories.push(directory);
  const snapshot = source.checkpointSource();
  const interrupted = {
    ...snapshot,
    pages: (async function* () {
      for await (const page of snapshot.pages) {
        yield page.slice(0, 1);
        throw new Error("模拟传输中断");
      }
    })(),
  };
  const targetOptions = { initialize: installTrigger, policies: declared };
  await expect(peer(interrupted, filename, actor, targetOptions)).rejects.toThrow("模拟传输中断");
  const inspect = new Database(filename, { nativeBinding: binding });
  try {
    expect(inspect.prepare("SELECT count(*) FROM replica_rows").pluck().get()).toBe(1);
    expect(inspect.prepare("SELECT count(*) FROM folders").pluck().get()).toBe(0);
    expect(inspect.prepare("SELECT count(*) FROM replica_state").pluck().get()).toBe(0);
  } finally {
    inspect.close();
  }
  await expect(peer(undefined, filename, actor, targetOptions)).rejects.toThrow("初始化尚未完成");
  const target = await peer(source.checkpointSource(), filename, actor, targetOptions);
  owned.push(target);
  expect(visible(target)).toEqual(visible(source));
  expect(
    target.driver.db
      .prepare("SELECT n.title,f.title AS parent FROM notes n JOIN folders f ON f.id=n.folder_id")
      .all()
  ).toEqual([{ title: "基线正文", parent: "基线分组" }]);
  expect(
    target.driver.db.prepare("SELECT n.title FROM links l JOIN notes n ON n.id=l.note_id").all()
  ).toEqual([{ title: "基线正文" }]);
  expect(target.driver.db.prepare("SELECT bits,wide FROM opaque").get()).toEqual({
    bits: Buffer.from([0, 255]),
    wide: 9223372036854775806n,
  });
  target.write(db =>
    db.prepare("INSERT INTO notes(title,body)VALUES('local-after-join','kept')").run()
  );
  expect(target.driver.db.prepare("SELECT hex(bits) FROM opaque WHERE wide=7").pluck().get()).toBe(
    "FF"
  );
});

it("旧表声明隐式引用后同号对象不会串联，空引用保留，缺失目标使本机事务回滚", async () => {
  const make = async (checkpoint?: ReplicaCheckpoint) => {
    const store = await peer(checkpoint, ":memory:", undefined, {
      initialize: db => {
        db.exec(
          "CREATE TABLE IF NOT EXISTS favorites(id INTEGER PRIMARY KEY AUTOINCREMENT,note_id INTEGER NOT NULL DEFAULT 0,caption TEXT NOT NULL)"
        );
      },
      policies: {
        ...policies,
        favorites: {
          references: [
            {
              columns: ["note_id"],
              targetTable: "notes",
              targetColumns: ["id"],
              emptyValues: [[{ kind: "integer", value: "0" }]],
            },
          ],
        },
      },
    });
    owned.push(store);
    return store;
  };
  const left = await make(),
    right = await make(left.checkpoint());
  left.write(db => {
    db.prepare("INSERT INTO notes(id,title,body)VALUES(42,'来源正文','内容')").run();
    db.prepare("INSERT INTO favorites(id,note_id,caption)VALUES(42,42,'来源收藏')").run();
  });
  right.write(db => {
    db.prepare("INSERT INTO notes(id,title,body)VALUES(42,'另一正文','内容')").run();
    db.prepare("INSERT INTO favorites(id,note_id,caption)VALUES(42,0,'空引用')").run();
  });
  await exchange(left, right);
  await exchange(right, left);
  for (const store of [left, right]) {
    expect(
      store.driver.db
        .prepare(
          "SELECT n.title FROM favorites f JOIN notes n ON n.id=f.note_id WHERE f.caption='来源收藏'"
        )
        .all()
    ).toEqual([{ title: "来源正文" }]);
    expect(
      store.driver.db.prepare("SELECT note_id FROM favorites WHERE caption='空引用'").pluck().get()
    ).toBe(0n);
  }
  const before = left.frames().length;
  expect(() =>
    left.write(db => db.prepare("INSERT INTO favorites(note_id,caption)VALUES(99999,'无效')").run())
  ).toThrow("目标不存在");
  expect(
    left.driver.db.prepare("SELECT count(*) FROM favorites WHERE caption='无效'").pluck().get()
  ).toBe(0n);
  expect(left.frames()).toHaveLength(before);
});

it("同一业务行的本机字段不进入基线或增量，接收修改保留本机值", async () => {
  const make = async (checkpoint?: ReplicaCheckpoint) => {
    const store = await peer(checkpoint, ":memory:", undefined, {
      initialize: db => {
        db.exec("ALTER TABLE notes ADD COLUMN device_key TEXT NOT NULL DEFAULT ''");
        if (!checkpoint)
          db.prepare(
            "INSERT INTO notes(id,title,body,device_key)VALUES(42,'基线正文','原文','来源设备私有值')"
          ).run();
      },
      policies: {
        ...policies,
        notes: { ...policies.notes, columnScopes: { device_key: "local" } },
      },
    });
    owned.push(store);
    return store;
  };
  const left = await make(),
    right = await make(left.checkpoint());
  expect(right.driver.db.prepare("SELECT device_key FROM notes").pluck().get()).toBe("");
  right.write(db => db.prepare("UPDATE notes SET device_key='接收设备私有值'").run());
  expect(right.frames()).toHaveLength(0);
  left.write(db => db.prepare("UPDATE notes SET body='远端修改'").run());
  await exchange(left, right);
  expect(right.driver.db.prepare("SELECT body,device_key FROM notes").get()).toEqual({
    body: "远端修改",
    device_key: "接收设备私有值",
  });
  expect(left.driver.db.prepare("SELECT device_key FROM notes").pluck().get()).toBe(
    "来源设备私有值"
  );
  expect(
    canonicalJson({
      checkpoint: left.checkpoint(),
      frames: left.frames().map(bytes => new TextDecoder().decode(bytes)),
    })
  ).not.toContain("来源设备私有值");
});

it("首次归档前已删除的实体与同业务键新建的实体保持不同地址，加入端也不串联", async () => {
  // 插件删除快照引用旧编号，同一集播客随后以相同业务键重新创建。
  const make = (checkpoint?: ReplicaCheckpoint) =>
    peer(checkpoint, ":memory:", undefined, {
      initialize(db) {
        db.exec(`CREATE TABLE episodes(id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, key TEXT NOT NULL, UNIQUE(kind,key));
        CREATE TABLE removals(id INTEGER PRIMARY KEY AUTOINCREMENT, episode_id INTEGER NOT NULL);`);
        if (!checkpoint)
          db.exec(`INSERT INTO episodes VALUES(260,'episode','same');
        INSERT INTO removals VALUES(1,259)`);
      },
      policies: {
        ...policies,
        episodes: { identity: "keyed", identityKey: ["kind", "key"] },
        removals: {
          references: [
            {
              columns: ["episode_id"],
              targetTable: "episodes",
              targetColumns: ["id"],
              required: false,
            },
          ],
        },
      },
    });
  const left = await make();
  owned.push(left);
  const right = await make(left.checkpoint());
  owned.push(right);
  left.write(db => db.exec("INSERT INTO removals VALUES(2,299)"));
  await exchange(left, right);
  for (const store of [left, right]) {
    const db = store.driver.db;
    expect(db.prepare("SELECT count(DISTINCT episode_id) FROM removals").pluck().get()).toBe(2n);
    expect(db.prepare("SELECT key FROM episodes").pluck().all()).toEqual(["same"]);
    expect(
      db.prepare("SELECT * FROM removals r JOIN episodes e ON e.id=r.episode_id").all()
    ).toEqual([]);
  }
});

it("历史引用的目标缺失时保持未解析地址，不串到另一设备同号对象，也不被之后自动编号复用", async () => {
  const make = async (checkpoint?: ReplicaCheckpoint) => {
    const store = await peer(checkpoint, ":memory:", undefined, {
      initialize: db => {
        db.exec(
          "CREATE TABLE history_entries(id INTEGER PRIMARY KEY AUTOINCREMENT,note_id INTEGER NOT NULL,label TEXT NOT NULL)"
        );
      },
      policies: {
        ...policies,
        history_entries: {
          references: [
            { columns: ["note_id"], targetTable: "notes", targetColumns: ["id"], required: false },
          ],
        },
      },
    });
    owned.push(store);
    return store;
  };
  const left = await make(),
    right = await make(left.checkpoint());
  left.write(db =>
    db.prepare("INSERT INTO history_entries(note_id,label)VALUES(42,'已删除对象的历史')").run()
  );
  right.write(db =>
    db.prepare("INSERT INTO notes(id,title,body)VALUES(42,'另一个对象','不能串联')").run()
  );
  await exchange(left, right);
  expect(
    right.driver.db
      .prepare("SELECT count(*) FROM history_entries h JOIN notes n ON n.id=h.note_id")
      .pluck()
      .get()
  ).toBe(0n);
  const reserved = right.driver.db
    .prepare("SELECT note_id FROM history_entries")
    .pluck()
    .get() as bigint;
  expect(reserved).not.toBe(42n);
  right.write(db => db.prepare("INSERT INTO notes(title,body)VALUES('后续新增','新文')").run());
  expect(
    right.driver.db.prepare("SELECT id FROM notes WHERE title='后续新增'").pluck().get()
  ).toBeGreaterThan(reserved);
  expect(right.outcomes().every(outcome => outcome.status === "applied")).toBe(true);
});

it("同一编号按判别类型引用不同实体，接收后各指向正确对象，类型与地址作为原子组切换", async () => {
  const make = async (checkpoint?: ReplicaCheckpoint) => {
    const store = await peer(checkpoint, ":memory:", undefined, {
      initialize: db => {
        db.exec(
          "CREATE TABLE links_by_kind(id INTEGER PRIMARY KEY AUTOINCREMENT,kind TEXT NOT NULL,target_id INTEGER NOT NULL,label TEXT NOT NULL)"
        );
      },
      policies: {
        ...policies,
        links_by_kind: {
          references: [
            {
              columns: ["target_id"],
              targetTable: "notes",
              targetColumns: ["id"],
              discriminator: "kind",
              variants: { note: "notes", folder: "folders" },
            },
          ],
        },
      },
    });
    owned.push(store);
    return store;
  };
  const left = await make(),
    right = await make(left.checkpoint());
  left.write(db => {
    db.prepare("INSERT INTO notes(id,title,body)VALUES(42,'原正文','原文')").run();
    db.prepare("INSERT INTO folders(id,title)VALUES(42,'原分组')").run();
    db.prepare(
      "INSERT INTO links_by_kind(kind,target_id,label)VALUES('note',42,'正文链接'),('folder',42,'分组链接')"
    ).run();
  });
  right.write(db =>
    db.prepare("INSERT INTO notes(id,title,body)VALUES(42,'无关正文','另一份')").run()
  );
  await exchange(left, right);
  expect(
    right.driver.db
      .prepare(
        "SELECT n.title FROM links_by_kind l JOIN notes n ON n.id=l.target_id WHERE l.kind='note'"
      )
      .pluck()
      .get()
  ).toBe("原正文");
  expect(
    right.driver.db
      .prepare(
        "SELECT f.title FROM links_by_kind l JOIN folders f ON f.id=l.target_id WHERE l.kind='folder'"
      )
      .pluck()
      .get()
  ).toBe("原分组");
  expect(() => left.write(db => db.prepare("DELETE FROM folders WHERE id=42").run())).toThrow(
    "目标不存在"
  );
  left.write(db =>
    db.prepare("UPDATE links_by_kind SET kind='folder',target_id=42 WHERE label='正文链接'").run()
  );
  await exchange(left, right);
  expect(
    right.driver.db
      .prepare(
        "SELECT f.title FROM links_by_kind l JOIN folders f ON f.id=l.target_id WHERE l.label='正文链接'"
      )
      .pluck()
      .get()
  ).toBe("原分组");
});

it.each(["node", "wasm"] as const)(
  "%s弱多态引用显式保留未知来源原值，已知来源仍映射且伪造事件和检查点被拒绝",
  async kind => {
    const runtime = kind === "wasm" ? await WasmReplicaRuntime.create() : undefined;
    const reference = {
      columns: ["target_id"],
      targetTable: "notes",
      targetColumns: ["id"],
      discriminator: "kind",
      variants: { note: "notes", folder: "folders" },
      required: false,
      unknownVariant: "literal" as const,
    };
    const open = async (checkpoint?: ReplicaCheckpoint, required = false) => {
      const store = await peer(checkpoint, ":memory:", undefined, {
        driver: runtime?.open(),
        policies: { ...policies, old_links: { references: [{ ...reference, required }] } },
        initialize(db) {
          db.exec(
            "CREATE TABLE old_links(id INTEGER PRIMARY KEY AUTOINCREMENT,kind TEXT,target_id INTEGER NOT NULL,label TEXT NOT NULL)"
          );
          if (!checkpoint)
            db.exec(
              "INSERT INTO notes(id,title,body)VALUES(42,'original','kept');INSERT INTO old_links(kind,target_id,label)VALUES('retired.source',888,'legacy'),('note',42,'known')"
            );
        },
      });
      owned.push(store);
      return store;
    };
    await expect(open(undefined, true)).rejects.toThrow("只允许用于弱引用");
    const left = await open(),
      right = await open(left.checkpoint());
    right.write(db => db.exec("INSERT INTO notes(id,title,body)VALUES(888,'unrelated','local')"));
    left.write(db =>
      db.exec(
        "INSERT INTO old_links(kind,target_id,label)VALUES('another.retired',888,'increment'),('note',42,'increment-known'),(NULL,999,'null-kind')"
      )
    );
    await exchange(left, right, true);
    const read = (store: ReplicaStore) =>
      store.driver.db
        .prepare(
          "SELECT kind,target_id,label FROM old_links WHERE kind IS NULL OR kind<>'note' ORDER BY label"
        )
        .all();
    expect(read(right)).toEqual([
      { kind: "another.retired", target_id: 888n, label: "increment" },
      { kind: "retired.source", target_id: 888n, label: "legacy" },
      { kind: null, target_id: 999n, label: "null-kind" },
    ]);
    expect(read(left)).toEqual(read(right));
    expect(
      right.driver.db
        .prepare(
          "SELECT n.title FROM old_links l JOIN notes n ON n.id=l.target_id WHERE l.kind='note' ORDER BY l.label"
        )
        .pluck()
        .all()
    ).toEqual(["original", "original"]);
    const event = decodeReplicaEvent(left.frames()[0]!, left.profile, left.limits);
    const field = left.profile.tables
      .find(table => table.name === "old_links")!
      .fields.find(field => field.reference)!;
    const known = event.mutations.find(
      mutation => mutation.kind !== "delete" && mutation.fields[field.id]?.kind === "reference"
    );
    const unknown = event.mutations.find(
      mutation =>
        mutation.row.table === "old_links" &&
        mutation.kind !== "delete" &&
        mutation.fields[field.id]?.kind === "values"
    );
    if (!known || known.kind === "delete" || !unknown || unknown.kind === "delete")
      throw new Error("缺少真实多态增量");
    for (const [row, value] of [
      [known.row, { kind: "values", values: [sqlValue(42n)] }],
      [unknown.row, known.fields[field.id]],
    ] as const) {
      const forged = {
        ...event,
        mutations: event.mutations.map(mutation =>
          mutation.row === row && mutation.kind !== "delete"
            ? { ...mutation, fields: { ...mutation.fields, [field.id]: value! } }
            : mutation
        ),
      };
      expect(() =>
        decodeReplicaEvent(encodeReplicaEvent(forged), left.profile, left.limits)
      ).toThrow("判别列不一致");
      const checkpoint = JSON.parse(canonicalJson(left.checkpoint()));
      const saved = checkpoint.rows.find(
        (item: { ref: { table: string }; fields: Record<string, { value: { kind: string } }> }) =>
          item.ref.table === "old_links" &&
          item.fields[field.id]?.value.kind ===
            (value?.kind === "reference" ? "values" : "reference")
      );
      saved.fields[field.id].value = value;
      expect(() =>
        decodeReplicaCheckpoint(encodeReplicaCheckpoint(checkpoint), left.profile)
      ).toThrow("判别列不一致");
    }
  }
);

it("epoch 1 的大字段原件先校验再记入水位，重开重放使用同一规范发布帧", async () => {
  const runtime = await WasmReplicaRuntime.create();
  const drivers = [new ReplicaDriver(), runtime.open()];
  const schema = "CREATE TABLE entries(id TEXT PRIMARY KEY NOT NULL, payload BLOB NOT NULL)";
  for (const driver of drivers) driver.db.exec(schema);
  const options = { protocolEpoch: 1 };
  const a = await ReplicaStore.open(
    drivers[0]!,
    { source: "fields", epoch: "g", actor: "a" },
    {},
    undefined,
    undefined,
    {},
    options
  );
  owned.push(a);
  const b = await ReplicaStore.open(
    drivers[1]!,
    { ...a.configuration, actor: "b" },
    {},
    a.checkpoint(),
    undefined,
    {},
    options
  );
  owned.push(b);
  const data = Buffer.alloc(600000, 0x89);
  data[0] = 0;
  data[data.length - 1] = 255;
  a.write(db => db.prepare("INSERT INTO entries VALUES('original',?)").run(data));
  const [raw] = a.frames();
  if (!raw) throw new Error("缺少发布原件");
  const wire = wrapReplicaPublicationFrame(raw, canonicalJson({ id: "offline", events: ["a#1"] }));
  expect(wire.length).toBeLessThan(1024 * 1024);
  await expect(b.receive(wire, 1)).rejects.toThrow("REPLICA_FIELD_PENDING");
  expect(b.peerPosition().applied.a).toBeUndefined();
  expect(drivers[1]!.db.prepare("SELECT payload FROM entries").get()).toBeUndefined();
  const parts = drivers[0]!.db
    .prepare(
      "SELECT kind,lower(hex(hash)) hash,bytes FROM replica_field_objects ORDER BY kind DESC"
    )
    .all() as { kind: ReplicaFieldKind; hash: string; bytes: Uint8Array }[];
  for (const part of parts) b.writeFieldObject(part.kind, part.hash, part.bytes);
  expect(await b.receive(wire, 1)).toBe("known");
  b.reconcile();
  const digest = (value: Uint8Array) => createHash("sha256").update(value).digest("hex");
  const restored = drivers[1]!.db
    .prepare("SELECT payload FROM entries")
    .pluck()
    .get() as Uint8Array;
  expect(digest(restored)).toBe(digest(data));
  expect(b.peerPosition().applied.a).toBe("1");
  const reopened = await ReplicaStore.open(
    runtime.open(drivers[1]!.db.serialize()),
    b.configuration,
    {},
    undefined,
    undefined,
    {},
    { ...options, initialization: "resume" }
  );
  owned.push(reopened);
  reopened.assertOriginalReplay();
  expect(reopened.frames().map(digest)).toContain(digest(wire));
  expect(
    digest(drivers[1]!.db.prepare("SELECT payload FROM replica_events").pluck().get() as Uint8Array)
  ).toBe(digest(raw));
});

it("本机分片与原文设备互传、重复收件后仍逐字节转发，缺片不推进发件", async () => {
  const options = { storeOptions: { metadataStorage: 2 as const } };
  const source = await peer(undefined, ":memory:", randomUUID(), options);
  owned.push(source);
  const receiver = await peer(source.checkpoint());
  owned.push(receiver);
  const body = "原件".repeat(8192);
  source.write(db => db.prepare("INSERT INTO notes(title,body)VALUES('local',?)").run(body));
  const original = source.frames()[0]!;
  const db = source.driver.db;
  db.exec(
    "CREATE TABLE IF NOT EXISTS schema_meta(key TEXT PRIMARY KEY,value TEXT,updated_at INTEGER); CREATE TABLE content_document_intents(id INTEGER)"
  );
  expect(compactLocalReplica(db)).toBe("more");
  await exchange(source, receiver);
  expect(receiver.driver.db.prepare("SELECT body FROM notes").pluck().get()).toBe(body);
  receiver.write(db => db.prepare("UPDATE notes SET body=?").run(body + "!"));
  await exchange(receiver, source);
  await exchange(receiver, source);
  expect(source.driver.db.prepare("SELECT body FROM notes").pluck().get()).toBe(body + "!");
  expect(source.frames().some(frame => Buffer.from(original).equals(frame))).toBe(true);
  expect(
    source.driver.db.prepare("DELETE FROM replica_payload_chunks").run().changes
  ).toBeGreaterThan(0);
  await expect(source.framesPage()).rejects.toThrow();
});

it("后台准备期间前台写入让本批失效，重开后仍保留两次编辑", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tau-background-"));
  directories.push(directory);
  const path = join(directory, "library.db");
  const source = await peer(undefined, path, randomUUID(), {
    storeOptions: { metadataStorage: 2 },
  });
  owned.push(source);
  source.driver.db.exec(
    "CREATE TABLE IF NOT EXISTS schema_meta(key TEXT PRIMARY KEY,value TEXT,updated_at INTEGER);CREATE TABLE content_document_intents(id INTEGER)"
  );
  source.write(db =>
    db.prepare("INSERT INTO notes(title,body)VALUES('edit',?)").run("x".repeat(32000))
  );
  const old = source.frames()[0]!;
  let changed = false;
  let worker = new Database(path, {
    timeout: 0,
    verbose: sql => {
      if (
        changed ||
        typeof sql !== "string" ||
        !sql.includes("FROM replica_payload_chunks WHERE hash=")
      )
        return;
      changed = true;
      source.write(db => db.exec("UPDATE notes SET body='updated'"));
    },
  });
  try {
    const result = compactLocalReplica(worker);
    expect(result).toBe("defer");
    expect(changed).toBe(true);
    expect(worker.prepare("SELECT 1 FROM replica_payload_chunks").get()).toBeUndefined();
    worker.close();
    worker = new Database(path);
    expect(compactLocalReplica(worker)).toBe("more");
    expect(source.frames().some(frame => Buffer.from(old).equals(frame))).toBe(true);
    expect(source.driver.db.prepare("SELECT body FROM notes").pluck().get()).toBe("updated");
  } finally {
    worker.close();
  }
});

it("旧库等待足够空间再切换，后续分批回收保留并发编辑和跨设备发件", async () => {
  const directory = mkdtempSync(join(tmpdir(), "tau-reclaim-"));
  directories.push(directory);
  const path = join(directory, "library.db");
  const source = await peer(undefined, path, randomUUID(), {
    storeOptions: { metadataStorage: 2 as const },
  });
  owned.push(source);
  const receiver = await peer(source.checkpoint());
  owned.push(receiver);
  const db = source.driver.db;
  db.exec(`CREATE TABLE IF NOT EXISTS schema_meta(key TEXT PRIMARY KEY,value TEXT,updated_at INTEGER);
 CREATE TABLE content_document_intents(id INTEGER PRIMARY KEY);
 CREATE TABLE content_document_states(content_id INTEGER PRIMARY KEY,state BLOB,state_hash TEXT)`);
  source.write(tx => tx.exec("INSERT INTO notes(title,body)VALUES('before','first')"));
  let worker = new Database(path, { timeout: 0 });
  try {
    let progress = compactLocalReplica(worker);
    for (let i = 0; i < 10 && progress === "more"; i++) {
      progress = compactLocalReplica(worker);
    }
    expect(progress).toBe("idle");
    expect(
      compactLocalReplica(
        worker,
        true,
        () => false,
        () => false
      )
    ).toBe("defer");
    expect(worker.pragma("auto_vacuum", { simple: true })).toBe(0);
    expect(compactLocalReplica(worker, true)).toBe("done");
    const cookie = worker.pragma("schema_version", { simple: true });
    expect(worker.pragma("auto_vacuum", { simple: true })).toBe(2);
    db.exec(
      "INSERT INTO schema_meta VALUES('space',hex(zeroblob(2097152)),0);DELETE FROM schema_meta WHERE key='space'"
    );
    const free = () => Number(worker.pragma("freelist_count", { simple: true }));
    const before = free();
    expect(compactLocalReplica(worker, false)).toBe("idle");
    expect(free()).toBe(before);
    expect(compactLocalReplica(worker, true)).toBe("reclaim");
    expect(free()).toBeLessThan(before);
    expect(free()).toBeGreaterThan(0);
    worker.close();
    source.write(tx => tx.exec("UPDATE notes SET body='after'"));
    worker = new Database(path, { timeout: 0 });
    for (let i = 0; i < 100; i++) {
      const result = compactLocalReplica(worker, true);
      if (result === "done") break;
      expect(["more", "idle", "reclaim"]).toContain(result);
    }
    expect(worker.pragma("schema_version", { simple: true })).toBe(cookie);
    expect(free() * Number(worker.pragma("page_size", { simple: true }))).toBeLessThan(1024 * 1024);
    await exchange(source, receiver);
    expect(receiver.driver.db.prepare("SELECT body FROM notes").pluck().get()).toBe("after");
  } finally {
    worker.close();
  }
});
