import { ReplicaIdentities } from "@tau/database-replication/reference-storage";
// @vitest-environment node
import {
  CapturedSourcePlanner,
  convertCapturedSource,
  type CapturedSourceAccess,
} from "@tau/database-replication/captured-source";
import { drainCapturedChanges } from "@tau/database-replication/capture-registration";
import { readVerifiedChanges, withCapturedChanges } from "@tau/database-replication/changeset";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import {
  ReplicaDiagnostics,
  type ReplicaDiagnosticEvent,
} from "@tau/database-replication/diagnostics";
import { standaloneImage } from "@tau/database-replication/physical";
import { ReplicaStore } from "@tau/database-replication/store";
import { AutomaticReplicaSync } from "@tau/database-replication/transport";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { canonicalJson, type TablePolicy } from "@tau/db-schema/replication";
import schema from "@tau/db-schema/schema/main.sql?raw";
import Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { transferMobileReplicaChanges } from "../../../../mobile/src/services/replica-changeset-transfer";
import { createMobileReplicaEndpoint } from "../../../../mobile/src/services/replica-endpoint";
import { createReplicaChangesetFile } from "../../main/modules/database-replication/changeset-file";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import {
  LoopbackReplicaProvider,
  startLocalReplicaRelay,
} from "../../main/modules/database-replication/local-relay";
import { nativeCaptureTail, nativeResourcePort } from "./native-resource-port";
vi.mock("electron");

it("嵌套捕获派生写入后，外层原件仍能独立还原完整业务行", () => {
  const source = new ReplicaDriver();
  const target = new ReplicaDriver();
  const spool = () => createReplicaChangesetFile(tmpdir());
  try {
    for (const driver of [source, target])
      driver.db.exec("CREATE TABLE documents(id INTEGER PRIMARY KEY, body BLOB NOT NULL)");
    const original = Buffer.alloc(96000, 0xab);
    source.startDelta(["documents"]);
    source.db.prepare("INSERT INTO documents VALUES(1,?),(2,?)").run(original, original);
    withCapturedChanges(
      source,
      spool,
      outer => {
        source.start(["documents"]);
        source.db.prepare("UPDATE documents SET body=?").run(Buffer.alloc(96000, 0xcd));
        withCapturedChanges(source, spool, inner => {
          expect(inner.byteLength).toBeGreaterThan(0);
        });
        target.db.transaction(() => {
          if ("read" in outer) readVerifiedChanges(outer, read => target.applyChanges(read));
          else target.apply(outer);
        })();
      },
      true
    );
    const rows = target.db.prepare("SELECT body FROM documents ORDER BY id").pluck().all();
    expect(rows).toEqual([original, original]);
  } finally {
    source.close();
    target.close();
  }
});

it.runIf(process.env.TAU_CAPTURE_LEGACY_METADATA === "1").each([false, true])(
  "旧源缺少可重建表仍可转换，紧凑身份基准丢失时保全队列并拒绝确认 (基准丢失 %s)",
  async damaged => {
    const directory = resolve(
      "../../output/replica-business/capture-legacy-metadata",
      randomUUID()
    );
    mkdirSync(directory, { recursive: true });
    const file = join(directory, "main.db"),
      db = new Database(file);
    db.exec(
      schema +
        ";CREATE TABLE legacy_facts(id INTEGER PRIMARY KEY AUTOINCREMENT,value INTEGER NOT NULL);INSERT INTO legacy_facts VALUES(1,1);INSERT INTO library_identity VALUES(1,'library','legacy-base',NULL,1);INSERT INTO schema_meta VALUES('local_generation','generation',1)"
    );
    const policies: Record<string, TablePolicy> = Object.fromEntries(
      readReplicationCatalog(db).map(table => [table.name, { scope: "local" }])
    );
    policies.legacy_facts = {};
    const store = await ReplicaStore.open(
        new ReplicaDriver({}, db),
        { source: "library", epoch: "legacy-metadata", actor: "source" },
        policies
      ),
      configuration = {
        sourceId: "library",
        generation: "generation",
        epoch: "legacy-metadata",
        actor: "source",
        profileHash: store.profile.hash,
        tables: ["legacy_facts"],
      },
      state = db.prepare("SELECT * FROM replica_state").get() as Record<string, unknown>,
      checkpoint = db.prepare("SELECT checkpoint FROM replica_state").pluck().get();
    store.close({ keepDatabase: true });
    db.exec("DELETE FROM replica_state");
    const port = nativeResourcePort(directory, join(directory, "native.log"), {
      test: "database::capture::tests::native_capture_ports",
      environment: { TAU_NATIVE_CAPTURE_DB: file },
      marker: "TAU_NATIVE_CAPTURE_REPLY:",
    });
    try {
      await port.request({ action: "configure", configuration });
      const keys = Object.keys(state);
      db.prepare(
        `INSERT INTO replica_state(${keys.join(",")})VALUES(${keys.map(() => "?").join(",")})`
      ).run(...Object.values(state));
      // 真实既有库停留在v2以前，原队列确认必须先于新增本机表的正式迁移。
      const missing = [
        "replica_row_origins",
        ...(damaged ? ["replica_reference_basis"] : []),
        "replica_unknown_state",
        "replica_schema_versions",
        "replica_reference_index",
        "replica_reference_index_state",
        "replica_reference_targets",
        "replica_peer_records",
        "replica_peer_counter",
        "replica_resource_cache",
        "replica_rollup_state",
        "replica_rollup_frames",
        "replica_resource_gc_releases",
        "replica_resource_gc_fences",
      ];
      for (const table of missing) db.exec(`DROP TABLE ${table}`);
      db.exec(
        "UPDATE replica_capture_state SET schema_cookie=(SELECT schema_version FROM pragma_schema_version)WHERE id='main'"
      );
      await port.request({
        action: "business",
        kind: "transaction",
        sql: "UPDATE legacy_facts SET value=2 WHERE id=1",
      });
      const access: CapturedSourceAccess = {
        observe: () =>
          port.request({ action: "observe", scope: { database: "library", configuration } }),
        tail: input => nativeCaptureTail(port, configuration, input),
        async snapshot() {
          const value = await port.request<{ stamp: string; image: string }>({
            action: "snapshot",
          });
          return { stamp: value.stamp, image: Buffer.from(value.image, "base64") };
        },
        async inverse(receipt) {
          return Buffer.from(
            await port.request<string>({
              action: "inverse",
              scope: { database: "library", configuration },
              receipt,
            }),
            "base64"
          );
        },
        commit: input =>
          port.request({
            action: "convert",
            scope: { database: "library", configuration },
            ...input,
            bytes: Buffer.from(input.bytes).toString("base64"),
          }),
        check: () => {
          if (!db.open) throw new Error("fixture closed");
        },
      };
      const convert = () =>
        convertCapturedSource(access, {
          configuration,
          policies,
          storeOptions: { initialization: "resume", protocolEpoch: 1 },
          createDriver: image => new ReplicaDriver({}, Buffer.from(image)),
        });
      if (damaged) {
        const originals = () =>
          db
            .prepare(
              "SELECT * FROM replica_capture_batches JOIN replica_capture_parts ON batch_id=id"
            )
            .all();
        const before = originals();
        expect(before.length).toBeGreaterThan(0);
        await expect(convert()).rejects.toThrow(/REPLICA_STORAGE_DAMAGED.*复制身份基准缺失/);
        expect(originals()).toEqual(before);
        expect(db.prepare("SELECT checkpoint FROM replica_state").pluck().get()).toEqual(
          checkpoint
        );
        expect(
          db.prepare("SELECT value FROM legacy_facts WHERE id=1").safeIntegers(true).pluck().get()
        ).toBe(2n);
        expect(db.prepare("SELECT id FROM replica_events").all()).toEqual([]);
        return;
      }
      expect(await convert()).toMatchObject({ status: "committed", converted: 1, pending: false });
      expect(
        db.prepare("SELECT count(*) FROM replica_capture_batches").safeIntegers(true).pluck().get()
      ).toBe(0n);
      expect(
        db.prepare("SELECT value FROM legacy_facts WHERE id=1").safeIntegers(true).pluck().get()
      ).toBe(2n);
      expect(db.prepare("SELECT checkpoint FROM replica_state").pluck().get()).toEqual(checkpoint);
      expect(db.prepare("SELECT id FROM replica_events").pluck().all()).toEqual(["source#1"]);
      expect(db.prepare("SELECT event_id FROM replica_outbox").pluck().all()).toEqual(["source#1"]);
      expect(
        db
          .prepare(
            `SELECT name FROM sqlite_schema WHERE name IN (${missing.map(() => "?").join(",")})`
          )
          .all(...missing)
      ).toEqual([]);
      expect(db.pragma("foreign_key_check")).toEqual([]);
    } finally {
      await port.close();
      if (db.open) db.close();
    }
  },
  60000
);

const business = `
CREATE TABLE capture_facts(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT NOT NULL,score INTEGER NOT NULL,note TEXT,paint TEXT);
CREATE TABLE capture_links(owner INTEGER NOT NULL REFERENCES capture_facts(id),kind TEXT NOT NULL,PRIMARY KEY(kind,owner));
CREATE TABLE capture_projection(id INTEGER PRIMARY KEY,value TEXT NOT NULL);`;
const namespace = { source: "library", epoch: "capture-conversion" },
  actor = "native-source";
const logical = (store: ReplicaStore) => canonicalJson(store.logicalRows());

// iPhone 配对后的历史回执与真实编辑共用耐久队列，过期页不得使编辑丢失或重复发布。
it("旧捕获队列遇到过期快照可继续，真实读页失败保留队首，恢复后只发布真实编辑", async () => {
  const driver = new ReplicaDriver();
  const db = driver.db;
  const receipt = "content_document_history_receipts";
  const sql =
    "CREATE TABLE content_document_history_receipts(content_id INTEGER PRIMARY KEY,state_hash TEXT NOT NULL); CREATE TABLE notes(id TEXT PRIMARY KEY NOT NULL,body TEXT NOT NULL)";
  db.exec(sql);
  const policies = { notes: {}, [receipt]: { scope: "local" as const } };
  const source = await ReplicaStore.open(driver, { ...namespace, actor }, policies);
  const other = new ReplicaDriver();
  other.db.exec(sql);
  const remote = await ReplicaStore.open(
    other,
    { ...namespace, actor: "desktop" },
    policies,
    source.checkpoint()
  );
  const configuration = {
    sourceId: namespace.source,
    generation: "generation",
    epoch: namespace.epoch,
    actor,
    profileHash: source.profile.hash,
    tables: [receipt, "notes"],
  };
  const raw = JSON.stringify(configuration);
  db.prepare(
    "INSERT INTO replica_capture_state VALUES('main',?,(SELECT schema_version FROM pragma_schema_version))"
  ).run(raw);
  const backlog = process.env.TAU_RECEIPT_BACKLOG === "1";
  const size = backlog ? 1331 : 3;
  for (let id = 1; id <= size; id++) {
    driver.start(configuration.tables);
    db.prepare("INSERT INTO content_document_history_receipts VALUES(?,?)").run(id, "b".repeat(64));
    if (id === 2) db.exec("INSERT INTO notes VALUES('one','saved on phone')");
    const bytes = driver.take();
    driver.stop();
    const digest = createHash("sha256").update(bytes).digest("hex");
    db.prepare("INSERT INTO replica_capture_batches VALUES(?,?,?,?,1,?)").run(
      id,
      randomUUID(),
      raw,
      bytes.length,
      digest
    );
    db.prepare("INSERT INTO replica_capture_parts VALUES(?,0,?,?)").run(id, bytes, digest);
  }
  const runtime = await WasmReplicaRuntime.create();
  const remaining = () =>
    Number(db.prepare("SELECT count(*) FROM replica_capture_batches").pluck().get());
  const events: ReplicaDiagnosticEvent[] = [];
  const diagnostics = new ReplicaDiagnostics({ ...namespace, actor }, event => {
    if (event.phase === "capture") events.push(event);
  });
  let fault = "REPLICA_PAGES_IO:266";
  const planner = new CapturedSourcePlanner(
    {
      localInverse: true,
      observe: async () => ({ stamp: String(remaining()), pending: remaining() > 0 }),
      snapshot: async () => {
        throw new Error("page snapshot required");
      },
      openSnapshot: async () => {
        const image = db.serialize();
        const pageSize = Number(db.pragma("page_size", { simple: true }));
        const overlay = new Uint8Array(8 * 1024 * 1024);
        const opened = runtime.openPages(
          {
            compactCache: true,
            pageSize,
            pages: image.length / pageSize,
            read(first, count) {
              if (fault) {
                const reason = fault;
                fault = "";
                throw new Error(reason);
              }
              return image.subarray((first - 1) * pageSize, (first - 1 + count) * pageSize);
            },
            valid: () => true,
            close: () => undefined,
          },
          {
            read(bytes, { at }) {
              bytes.set(overlay.subarray(at, at + bytes.length));
              return bytes.length;
            },
            write(bytes, { at }) {
              overlay.set(bytes, at);
              return bytes.length;
            },
            close: () => undefined,
          }
        );
        return { stamp: String(remaining()), driver: opened };
      },
      tail: async () => ({ status: "snapshot-required" }),
      inverse: async () => {
        throw new Error("local inverse required");
      },
      commit: async input =>
        db.transaction(() => {
          if (input.bytes.length) driver.applyCaptured(input.bytes);
          for (const row of input.receipts) {
            db.prepare("DELETE FROM replica_capture_parts WHERE batch_id=?").run(row.id);
            db.prepare(
              "DELETE FROM replica_capture_batches WHERE id=? AND transaction_id=? AND payload_hash=?"
            ).run(row.id, row.transactionId, row.payloadHash);
          }
          return String(remaining());
        })(),
      check: () => undefined,
    },
    {
      configuration,
      policies,
      createDriver: image => runtime.open(image),
      storeOptions: {
        diagnostics,
        pageSession: {
          scope: () => configuration.generation,
          check: () => undefined,
          yieldToHost: async () => undefined,
        },
      },
    }
  );
  try {
    await expect(planner.convert()).rejects.toThrow("REPLICA_PAGES_IO:266");
    expect(remaining()).toBe(size);
    expect(events.some(e => e.step === "capture-rewind" && e.action === "prepared")).toBe(false);
    fault = "REPLICA_PAGES_STALE";
    await drainCapturedChanges(planner, () => undefined);
    expect(remaining()).toBe(0);
    if (backlog) {
      const converted = events.findIndex(e => e.action === "converted");
      expect(converted).toBeGreaterThan(0);
      const rewind = events.slice(0, converted).filter(e => e.step === "capture-rewind");
      expect(rewind[0]).toMatchObject({ action: "start", batches: 0 });
      expect(rewind.at(-1)).toMatchObject({ action: "prepared", batches: size });
    }
    expect(db.prepare("SELECT body FROM notes").pluck().get()).toBe("saved on phone");
    source.invalidatePlanning();
    source.reconcile();
    for (const frame of source.frames()) await remote.receive(frame);
    remote.reconcile();
    expect(other.db.prepare("SELECT id,body FROM notes").all()).toEqual([
      { id: "one", body: "saved on phone" },
    ]);
    expect(other.db.prepare("SELECT * FROM content_document_history_receipts").all()).toEqual([]);
  } finally {
    await planner.close();
    await runtime.closePlanningFiles();
    remote.close();
    source.close();
  }
}, 60000);

it.each([false, true])(
  "本机捕获转换不提前确认待应用的远端事实，并拒绝未捕获写入（越界写入：%s）",
  async untracked => {
    const driver = new ReplicaDriver(),
      remoteDriver = new ReplicaDriver();
    const sql = "CREATE TABLE capture_fact(id TEXT PRIMARY KEY NOT NULL,value TEXT NOT NULL)";
    driver.db.exec(sql + ";INSERT INTO capture_fact VALUES('seed','initial')");
    remoteDriver.db.exec(sql);
    const policies = { capture_fact: {} };
    const source = await ReplicaStore.open(driver, { ...namespace, actor }, policies);
    const remote = await ReplicaStore.open(
      remoteDriver,
      { ...namespace, actor: "remote" },
      policies,
      source.checkpoint()
    );
    let planner: CapturedSourcePlanner | undefined;
    try {
      // 真机在接收完成、应用前暂停；恢复后的本机写入先进入捕获队列。
      remote.write(() => remoteDriver.db.exec("INSERT INTO capture_fact VALUES('remote','peer')"));
      await source.receive(remote.frames()[0]!);
      const configuration = {
        sourceId: namespace.source,
        generation: "generation",
        epoch: namespace.epoch,
        actor,
        profileHash: source.profile.hash,
        tables: ["capture_fact"],
      };
      driver.db
        .prepare(
          "INSERT INTO replica_capture_state VALUES('main',?,(SELECT schema_version FROM pragma_schema_version))"
        )
        .run(JSON.stringify(configuration));
      const capture = (sql: string) => {
        driver.start(["capture_fact"]);
        driver.db.exec(sql);
        const bytes = driver.take();
        driver.stop();
        return bytes;
      };
      const bytes = capture("INSERT INTO capture_fact VALUES('local','phone')"),
        inverse = capture("DELETE FROM capture_fact WHERE id='local'"),
        digest = createHash("sha256").update(bytes).digest("hex");
      driver.db.transaction(() => driver.applyCaptured(bytes))();
      if (untracked) driver.db.exec("UPDATE capture_fact SET value='untracked' WHERE id='seed'");
      driver.db
        .prepare("INSERT INTO replica_capture_batches VALUES(1,'local',?,?,1,?)")
        .run(JSON.stringify(configuration), bytes.length, digest);
      driver.db.prepare("INSERT INTO replica_capture_parts VALUES(1,0,?,?)").run(bytes, digest);
      let confirmed = false;
      planner = new CapturedSourcePlanner(
        {
          observe: async () => ({ stamp: String(confirmed), pending: !confirmed }),
          snapshot: async () => ({ stamp: String(confirmed), image: driver.db.serialize() }),
          tail: async () => ({ status: "snapshot-required" }),
          inverse: async () => inverse,
          commit: async input => {
            driver.db.transaction(() => {
              driver.applyCaptured(input.bytes);
              driver.db.exec(
                "DELETE FROM replica_capture_parts;DELETE FROM replica_capture_batches"
              );
            })();
            confirmed = true;
            return String(confirmed);
          },
          check() {},
        },
        {
          configuration,
          policies,
          createDriver: image => new ReplicaDriver({}, Buffer.from(image)),
        }
      );
      if (untracked) {
        await expect(planner.convert()).rejects.toThrow("未进入复制事务的写入");
        expect(confirmed).toBe(false);
        return;
      }
      expect(await planner.convert()).toMatchObject({ status: "committed", converted: 1 });
      expect(driver.db.prepare("SELECT id FROM capture_fact ORDER BY id").pluck().all()).toEqual([
        "local",
        "seed",
      ]);
      expect(
        driver.db
          .prepare("SELECT status FROM replica_applications WHERE event_id='remote#1'")
          .pluck()
          .get()
      ).not.toBe("applied");
      source.invalidatePlanning();
      source.reconcile();
      expect(driver.db.prepare("SELECT id,value FROM capture_fact ORDER BY id").all()).toEqual([
        { id: "local", value: "phone" },
        { id: "remote", value: "peer" },
        { id: "seed", value: "initial" },
      ]);
      await remote.receive(
        source.frames().find(frame => !Buffer.from(frame).equals(Buffer.from(remote.frames()[0]!)))!
      );
      remote.reconcile();
      expect(logical(remote)).toBe(logical(source));
    } finally {
      await planner?.close();
      source.close();
      remote.close();
    }
  }
);

it.runIf(process.env.TAU_CAPTURE_CONVERSION_PRESSURE === "1")(
  "真实原生积压按原事务观察转事件，CAS、确认故障与退出不吞批次且多端增量和完整重放一致",
  async () => {
    const retained = process.env.TAU_CAPTURE_RETAINED === "1";
    const tailMode = process.env.TAU_CAPTURE_TAIL === "1";
    const runName = tailMode ? "capture-tail" : retained ? "capture-planner" : "capture-conversion";
    const directory = resolve(`../../output/replica-business/${runName}`, randomUUID());
    mkdirSync(directory, { recursive: true });
    const file = join(directory, "main.db"),
      db = new Database(file);
    db.exec(schema + business);
    db.pragma("foreign_keys=ON");
    db.exec(
      "INSERT INTO library_identity VALUES(1,'library','base',NULL,1);INSERT INTO schema_meta VALUES('local_generation','generation',1)"
    );
    for (let id = 1; id <= 16; id++) {
      db.prepare("INSERT INTO capture_facts VALUES(?,?,0,NULL,'original')").run(
        id,
        `initial-${id}`
      );
      db.prepare("INSERT INTO capture_projection VALUES(?,?)").run(id, `initial-${id}`);
    }
    const policies: Record<string, TablePolicy> = Object.fromEntries(
      readReplicationCatalog(db).map(t => [t.name, { scope: "local" }])
    );
    policies.capture_facts = { columnScopes: { paint: "projection" } };
    policies.capture_links = {};
    policies.capture_projection = { scope: "projection" };
    const baseline = await ReplicaStore.open(
      new ReplicaDriver({}, db),
      { ...namespace, actor },
      policies
    );
    const configuration = {
      sourceId: namespace.source,
      generation: "generation",
      epoch: namespace.epoch,
      actor,
      profileHash: baseline.profile.hash,
      tables: ["capture_facts", "capture_links", "capture_projection"],
    };
    // 正常启用在业务捕获前建立共同基线；原生测试端配置仍拒绝未迁移的旧日志。
    const state = db.prepare("SELECT * FROM replica_state").get() as Record<string, unknown>;
    db.exec("DELETE FROM replica_state");
    const open = () =>
      nativeResourcePort(directory, join(directory, "native.log"), {
        test: "database::capture::tests::native_capture_ports",
        environment: { TAU_NATIVE_CAPTURE_DB: file },
        marker: "TAU_NATIVE_CAPTURE_REPLY:",
      });
    let port = open();
    const stores: ReplicaStore[] = [],
      syncs: AutomaticReplicaSync[] = [];
    let relay: Awaited<ReturnType<typeof startLocalReplicaRelay>> | undefined;
    let planner: CapturedSourcePlanner | undefined;
    try {
      await port.request({ action: "configure", configuration });
      const keys = Object.keys(state);
      db.prepare(
        `INSERT INTO replica_state(${keys.join(",")}) VALUES(${keys.map(() => "?").join(",")})`
      ).run(...Object.values(state));
      await db.backup(join(directory, "oracle.db"));
      const oracle = await ReplicaStore.open(
        new ReplicaDriver({}, join(directory, "oracle.db")),
        { ...namespace, actor },
        policies
      );
      stores.push(oracle);
      const checkpoint = oracle.checkpoint();
      const peer = async (name: string, full = false) => {
        const driver = new ReplicaDriver({}, join(directory, `${name}.db`));
        driver.db.exec(schema + business);
        const store = await ReplicaStore.open(
          driver,
          { ...namespace, actor: name },
          policies,
          checkpoint,
          undefined,
          undefined,
          { eventWindow: full ? false : undefined }
        );
        stores.push(store);
        return store;
      };
      const target = await peer("receiver"),
        replay = await peer("full-replay", true);
      target.write(connection =>
        connection.exec(
          "UPDATE capture_facts SET note='concurrent receiver input' WHERE title='initial-1'"
        )
      );
      let writes = 0,
        converted = 0,
        stale = 0,
        faults = 0,
        crashes = 0,
        reopens = 0,
        metadataBytes = 0;
      let lateAtCommit: "captured" | "unmanaged" | undefined;
      const write = async (sql: string) => {
        await port.request({ action: "write", sql });
        oracle.write(connection => connection.exec(sql));
        writes++;
      };
      const count = (table: string) =>
        Number(db.prepare(`SELECT count(*) FROM ${table}`).pluck().get());
      const access: CapturedSourceAccess = {
        tail: input => nativeCaptureTail(port, configuration, input),
        observe: () =>
          port.request<{ stamp: string; pending: boolean }>({
            action: "observe",
            scope: { database: "library", configuration },
          }),
        async snapshot() {
          const result = await port.request<{ stamp: string; image: string }>({
            action: "snapshot",
          });
          return { stamp: result.stamp, image: Buffer.from(result.image, "base64") };
        },
        async inverse(receipt) {
          return Buffer.from(
            await port.request<string>({
              action: "inverse",
              scope: { database: "library", configuration },
              receipt,
            }),
            "base64"
          );
        },
        async commit(input) {
          if (lateAtCommit) {
            const kind = lateAtCommit;
            lateAtCommit = undefined;
            if (kind === "captured")
              await write("UPDATE capture_facts SET score=score+1 WHERE id=16");
            else
              await port.request({
                action: "unmanaged",
                sql: "UPDATE replica_state SET revision=revision+1",
              });
          }
          return port.request<string | null>({
            action: "convert",
            scope: { database: "library", configuration },
            ...input,
            bytes: Buffer.from(input.bytes).toString("base64"),
          });
        },
        check() {
          if (!db.open) throw new Error("capture fixture database closed");
        },
      };
      const options = {
        createDriver: (image: Uint8Array) => new ReplicaDriver({}, Buffer.from(image)),
        configuration,
        policies,
        maxBatches: 7,
        storeOptions: {
          projector: () => {
            throw new Error("historical source projection must not rerun");
          },
        },
      };
      const checkPrefix = () => {
        const observedEvents = (connection: Database.Database, payloads: Buffer[]) =>
          payloads.map(bytes => {
            const event = JSON.parse(bytes.toString(), (_key: string, value: unknown) => {
              if (
                value &&
                typeof value === "object" &&
                "table" in value &&
                "key" in value &&
                "birth" in value
              ) {
                const row = value as { table: string; key: string; birth: string };
                const local = new ReplicaIdentities(connection).byReference(row)?.local;
                if (local === undefined)
                  throw new Error("event reference lost its durable local binding");
                return { table: row.table, local, birth: row.birth };
              }
              return value;
            }) as { mutations: unknown[] };
            event.mutations.sort((a, b) => canonicalJson(a).localeCompare(canonicalJson(b)));
            return event;
          });
        const actual = db
          .prepare("SELECT payload FROM replica_events ORDER BY sequence")
          .pluck()
          .all() as Buffer[];
        const expected = oracle.driver.db
          .prepare("SELECT payload FROM replica_events ORDER BY sequence LIMIT ?")
          .pluck()
          .all(converted) as Buffer[];
        expect(observedEvents(db, actual)).toEqual(observedEvents(oracle.driver.db, expected));
        expect(count("replica_capture_batches")).toBe(writes - converted);
      };
      planner = new CapturedSourcePlanner(access, options);
      const activePlanner = planner;
      const convert = async (override: Partial<CapturedSourceAccess> = {}) => {
        const result =
          retained && !Object.keys(override).length
            ? await activePlanner.convert()
            : await convertCapturedSource({ ...access, ...override }, options);
        if (result.status === "committed") {
          converted += result.converted;
          metadataBytes += result.metadataBytes;
        }
        checkPrefix();
        return result;
      };
      for (let round = 0; round < 12; round++) {
        for (let id = 1; id <= 8; id++)
          await write(
            `UPDATE capture_facts SET title='round-${round}-${id}',paint='projection-${round}',score=score+1 WHERE id=${id};UPDATE capture_projection SET value='projection-${round}-${id}' WHERE id=${id}`
          );
        const id = 100 + round;
        await write(
          `INSERT INTO capture_facts VALUES(${id},'temporary-${round}',0,NULL,'new');INSERT INTO capture_links VALUES(${id},'owner')`
        );
        await write(`UPDATE capture_facts SET score=9,title='edited-${round}' WHERE id=${id}`);
        await write(
          `DELETE FROM capture_links WHERE owner=${id};DELETE FROM capture_facts WHERE id=${id}`
        );
        if (round === 1) {
          const before = count("replica_events");
          const result = await convert({
            async commit(input) {
              await write("UPDATE capture_facts SET score=score+1 WHERE id=16");
              return access.commit(input);
            },
          });
          expect(result.status).toBe("stale");
          stale++;
          expect(count("replica_events")).toBe(before);
        }
        if (round === 2) {
          const outcomes = await Promise.all([
            convert({ observe: access.observe }),
            convert({ observe: access.observe }),
          ]);
          expect(outcomes.map(result => result.status).sort()).toEqual(["committed", "stale"]);
          stale++;
        }
        if (round % 3 === 0) {
          await port.request({ action: "failConversion" });
          const before = count("replica_events"),
            pending = count("replica_capture_batches");
          await expect(convert()).rejects.toThrow("native conversion fault");
          faults++;
          expect(count("replica_events")).toBe(before);
          expect(count("replica_capture_batches")).toBe(pending);
          await port.request({ action: "resumeConversion" });
        }
        if (round === 3 || round === 7) {
          const before = count("replica_events"),
            pending = count("replica_capture_batches");
          if (round === 3) await port.request({ action: "crashConversion" });
          await expect(
            convert({
              async commit(input) {
                return port.request({
                  action: "convert",
                  scope: { database: "library", configuration },
                  ...input,
                  bytes: Buffer.from(input.bytes).toString("base64"),
                  crashAfter: round === 7,
                });
              },
            })
          ).rejects.toThrow("exited 94");
          await port.close().catch(() => undefined);
          crashes++;
          port = open();
          if (round === 3) {
            expect(count("replica_events")).toBe(before);
            expect(count("replica_capture_batches")).toBe(pending);
          } else {
            const consumed = pending - count("replica_capture_batches");
            expect(consumed).toBeGreaterThan(0);
            converted += consumed;
          }
          checkPrefix();
        }
        if (round === 5) {
          const row = db
            .prepare(
              "SELECT batch_id,part,bytes FROM replica_capture_parts ORDER BY batch_id,part LIMIT 1"
            )
            .get() as { batch_id: number; part: number; bytes: Buffer };
          db.prepare(
            "UPDATE replica_capture_parts SET bytes=x'FF' WHERE batch_id=? AND part=?"
          ).run(row.batch_id, row.part);
          await expect(convert()).rejects.toThrow("分片");
          db.prepare("UPDATE replica_capture_parts SET bytes=? WHERE batch_id=? AND part=?").run(
            row.bytes,
            row.batch_id,
            row.part
          );
          await expect(convertCapturedSource(access, { ...options, maxBytes: 1 })).rejects.toThrow(
            "预算"
          );
          await expect(
            convertCapturedSource(access, {
              ...options,
              configuration: { ...configuration, profileHash: "b".repeat(64) },
            })
          ).rejects.toThrow();
          checkPrefix();
        }
        await convert();
        if (round % 4 === 3) {
          await port.request({ action: "reopen" });
          reopens++;
        }
      }
      while (count("replica_capture_batches")) await convert();
      expect((await convert()).status).toBe("idle");
      if (retained) {
        const snapshots = planner.diagnostics.snapshots;
        expect((await convert()).status).toBe("idle");
        expect(planner.diagnostics.snapshots).toBe(snapshots);
        expect(planner.diagnostics.reuses).toBeGreaterThan(0);
        await write("UPDATE capture_facts SET score=9876 WHERE id=16");
        lateAtCommit = "captured";
        // 小米冷启动核验期间又有写入，已核验队首应只发布一次，迟到事务留给下一轮。
        expect(await convert()).toMatchObject({ status: "committed", converted: 1, pending: true });
        expect(await convert()).toMatchObject({
          status: "committed",
          converted: 1,
          pending: false,
        });
        expect(planner.diagnostics.snapshots).toBe(snapshots);
        if (tailMode) {
          await write("UPDATE capture_facts SET score=score+1 WHERE id=16");
          let additions = 0;
          const continuous = {
            async convert() {
              if (++additions > 3) throw new Error("持续新增批次未让行");
              lateAtCommit = "captured";
              return convert();
            },
          };
          await expect(drainCapturedChanges(continuous, () => undefined)).rejects.toThrow(
            "REPLICA_CAPTURE_PENDING"
          );
          expect(count("replica_capture_batches")).toBe(1);
          await drainCapturedChanges({ convert: () => convert() }, () => undefined);
          expect(count("replica_capture_batches")).toBe(0);
          const current = planner.diagnostics.snapshots;
          for (let index = 0; index < 32; index++) {
            await write(`UPDATE capture_facts SET score=${200000 + index} WHERE id=16`);
            await convert();
          }
          expect(planner.diagnostics.snapshots).toBe(current);
          expect(planner.diagnostics.tailBatches).toBeGreaterThanOrEqual(32);
          const beforeRollback = db.prepare("SELECT * FROM capture_facts WHERE id=16").get();
          await port.request({ action: "fail" });
          await expect(write("UPDATE capture_facts SET score=999999 WHERE id=16")).rejects.toThrow(
            "native capture fault"
          );
          expect(db.prepare("SELECT * FROM capture_facts WHERE id=16").get()).toEqual(
            beforeRollback
          );
          await port.request({ action: "resume" });
          faults++;
          await write("UPDATE capture_facts SET score=200100 WHERE id=16");
          await convert();
          expect(planner.diagnostics.snapshots).toBe(current);
          expect(db.prepare("SELECT score FROM capture_facts WHERE id=16").pluck().get()).toBe(
            200100n
          );
          await write("UPDATE capture_facts SET score=250000 WHERE id=16");
          lateAtCommit = "unmanaged";
          expect((await convert()).status).toBe("stale");
          stale++;
          await convert();
          expect(planner.diagnostics.snapshots).toBeGreaterThan(current);
          const beforeUnmanaged = planner.diagnostics.snapshots;
          await port.request({
            action: "unmanaged",
            sql: "UPDATE replica_state SET revision=revision+1",
          });
          await write("UPDATE capture_facts SET score=300000 WHERE id=16");
          await convert();
          expect(planner.diagnostics.snapshots).toBeGreaterThan(beforeUnmanaged);
        }
        await port.request({ action: "reopen" });
        const afterWrite = planner.diagnostics.snapshots;
        expect((await convert()).status).toBe("idle");
        expect(planner.diagnostics.snapshots).toBe(afterWrite);
      }
      const plannerDiagnostics = planner.diagnostics;
      await planner.close();
      await expect(planner.convert()).rejects.toThrow("已关闭");
      expect(count("replica_capture_parts")).toBe(0);
      // 确认只能安装元数据，原库已领先的业务与投影必须逐列保留。
      for (const table of configuration.tables)
        expect(
          db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).safeIntegers(true).all()
        ).toEqual(
          oracle.driver.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).safeIntegers(true).all()
        );
      await db.backup(join(directory, "sender.db"));
      const sender = await ReplicaStore.open(
        new ReplicaDriver({}, join(directory, "sender.db")),
        { ...namespace, actor },
        policies
      );
      stores.push(sender);
      relay = await startLocalReplicaRelay({ database: join(directory, "relay.db") });
      for (const store of [sender, target]) {
        const sync = new AutomaticReplicaSync(
          store,
          new LoopbackReplicaProvider(relay.url, relay.token),
          3,
          60000
        );
        syncs.push(sync);
        await sync.start();
      }
      for (let round = 0; round < 3; round++) for (const sync of syncs) await sync.flush();
      for (const frame of [...sender.frames()].reverse()) {
        await replay.receive(frame);
        await replay.receive(frame);
      }
      replay.reconcile();
      for (const store of [target, replay]) expect(logical(store)).toBe(logical(sender));
      expect(
        target.driver.db
          .prepare("SELECT note FROM capture_facts WHERE title='round-11-1'")
          .pluck()
          .get()
      ).toBe("concurrent receiver input");
      for (const connection of [db, ...stores.map(s => s.driver.db)]) {
        expect(connection.pragma("integrity_check", { simple: true })).toBe("ok");
        expect(connection.pragma("foreign_key_check")).toEqual([]);
      }
      const report = {
        directory,
        writes,
        converted,
        stale,
        faults,
        crashes,
        reopens,
        metadataBytes,
        retained,
        plannerDiagnostics,
        exactHistoricalEvents: true,
        newerBusinessPreserved: true,
        receiverConcurrentFieldPreserved: true,
        httpAndFullReplayEqual: true,
        automaticMobileHostPending: true,
        fullObjectiveComplete: false,
      };
      writeFileSync(join(directory, "summary.json"), JSON.stringify(report, null, 2));
      writeFileSync(
        resolve(`../../output/replica-business/${runName}-latest.json`),
        JSON.stringify(report, null, 2)
      );
    } finally {
      await planner?.close();
      for (const sync of syncs.reverse()) await sync.stop();
      await relay?.close();
      await port.close();
      for (const store of stores.reverse()) if (store.driver.db.open) store.close();
      if (db.open) baseline.close();
    }
  },
  240000
);

it.runIf(process.env.TAU_CAPTURE_PAGED_REGRESSION === "1").each([
  { count: 8193, kind: "paged" },
  { count: 1, kind: "small-event" },
  { count: 1, kind: "over-wire-limit" },
])(
  "离线积压和超出软预算的单份本机事务均可按序确认 ($kind, $count 批)",
  async ({ count, kind }) => {
    const business = kind !== "paged";
    const large = business ? "x".repeat(16 * 1024 * 1024) : "";
    const original = kind === "small-event" ? large : "even";
    const value = kind === "over-wire-limit" ? large : "odd";
    const source = new ReplicaDriver();
    const db = source.db;
    db.exec(
      "CREATE TABLE capture_fact(id TEXT PRIMARY KEY NOT NULL, v TEXT);CREATE TABLE capture_private(id INTEGER PRIMARY KEY, v TEXT);INSERT INTO capture_private VALUES(1,'even')"
    );
    if (business) db.prepare("INSERT INTO capture_fact VALUES('fact',?)").run(original);
    const policies: Record<string, TablePolicy> = Object.fromEntries(
      readReplicationCatalog(db).map(table => [table.name, { scope: "local" }])
    );
    policies.capture_fact = {};
    const baseline = await ReplicaStore.open(source, { ...namespace, actor }, policies);
    const configuration = {
      sourceId: namespace.source,
      generation: "generation",
      epoch: namespace.epoch,
      actor,
      profileHash: baseline.profile.hash,
      tables: ["capture_fact", "capture_private"],
    };
    baseline.close({ keepDatabase: true });
    const material = JSON.stringify(configuration);
    db.prepare(
      "INSERT INTO replica_capture_state VALUES('main',?,(SELECT schema_version FROM pragma_schema_version))"
    ).run(material);
    const updateValue = db.prepare(
      business
        ? "UPDATE capture_fact SET v=? WHERE id='fact'"
        : "UPDATE capture_private SET v=? WHERE id=1"
    );
    function update(next: string) {
      source.start([business ? "capture_fact" : "capture_private"]);
      updateValue.run(next);
      const bytes = source.take();
      source.stop();
      return bytes;
    }
    const ascending = update(value),
      descending = update(original);
    updateValue.run(value);
    if (business) expect(ascending.length).toBeGreaterThan(16 * 1024 * 1024);
    const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
    const parts = [descending, ascending].map(bytes => {
      const chunks = [];
      for (let offset = 0; offset < bytes.length; offset += 524288) {
        const chunk = bytes.subarray(offset, offset + 524288);
        chunks.push({ bytes: chunk, hash: digest(chunk) });
      }
      return { bytes, hash: digest(bytes), chunks };
    });
    db.transaction(() => {
      const header = db.prepare("INSERT INTO replica_capture_batches VALUES(?,?,?,?,?,?)");
      const part = db.prepare("INSERT INTO replica_capture_parts VALUES(?,?,?,?)");
      for (let id = 1; id <= count; id++) {
        const batch = parts[id % 2]!;
        header.run(id, String(id), material, batch.bytes.length, batch.chunks.length, batch.hash);
        batch.chunks.forEach((chunk, index) => part.run(id, index, chunk.bytes, chunk.hash));
      }
    })();
    let confirmed = 0;
    const access: CapturedSourceAccess = {
      observe: async () => ({ stamp: String(confirmed), pending: confirmed < count }),
      snapshot: async () => ({ stamp: String(confirmed), image: db.serialize() }),
      tail: async () => ({ status: "snapshot-required" }),
      inverse: async receipt => parts[(Number(receipt.id) + 1) % 2]!.bytes,
      commit: async ({ expected, receipts, bytes }) => {
        if (bytes.length) db.transaction(() => source.applyCaptured(bytes))();
        expect(expected).toBe(String(confirmed));
        for (const receipt of receipts) {
          confirmed++;
          expect(receipt).toEqual({
            id: String(confirmed),
            transactionId: String(confirmed),
            payloadHash: parts[confirmed % 2]!.hash,
          });
        }
        return String(confirmed);
      },
      check() {},
    };
    const planner = new CapturedSourcePlanner(access, {
      configuration,
      policies,
      maxBatches: 256,
      createDriver: image => new ReplicaDriver({}, Buffer.from(image)),
    });
    try {
      if (kind === "over-wire-limit") {
        const limited = new CapturedSourcePlanner(access, {
          configuration,
          policies,
          maxBytes: 16 * 1024 * 1024,
          createDriver: image => new ReplicaDriver({}, Buffer.from(image)),
        });
        try {
          await expect(limited.convert()).rejects.toThrow("单份原生捕获超过本轮转换预算");
        } finally {
          await limited.close();
        }

        expect(confirmed).toBe(0);
        expect(
          db.prepare("SELECT payload_hash FROM replica_capture_batches").pluck().all()
        ).toEqual([parts[1]!.hash]);
        expect(db.prepare("SELECT length(v) FROM capture_fact").pluck().get()).toBe(
          BigInt(value.length)
        );
        // 大字段可外置，接收端须能从耐久分片还原全部字节。
        expect(await planner.convert()).toMatchObject({ status: "committed" });
        expect(db.prepare("SELECT count(*) FROM replica_events").pluck().get()).toBe(1n);
        expect(confirmed).toBe(1);
        const reopened = await ReplicaStore.open(source, { ...namespace, actor }, policies);
        try {
          const [frame] = reopened.frames();
          expect(frame!.length).toBeLessThan(16 * 1024 * 1024);
          const { event } = reopened.readStoredFrame(frame!);
          expect(event.mutations).toMatchObject([
            { kind: "update", fields: { v: { values: [{ kind: "text", value }] } } },
          ]);
          expect(db.pragma("foreign_key_check")).toEqual([]);
          expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
        } finally {
          reopened.close({ keepDatabase: true });
        }
        return;
      }
      while (confirmed < count) {
        expect(await planner.convert()).toMatchObject({
          status: "committed",
          pending: confirmed < count,
        });
        expect(db.prepare("SELECT count(*) FROM replica_events").pluck().get()).toBe(
          business ? 1n : 0n
        );
      }
      if (business) {
        const bytes = db.prepare("SELECT payload FROM replica_events").pluck().get() as Buffer;
        expect(bytes.byteLength).toBeLessThan(16 * 1024 * 1024);
        expect(JSON.parse(bytes.toString()).mutations).toMatchObject([
          { kind: "update", fields: { v: { values: [{ kind: "text", value: "odd" }] } } },
        ]);
        expect(db.prepare("SELECT event_id FROM replica_outbox").pluck().all()).toEqual([
          actor + "#1",
        ]);
      }
      expect(confirmed).toBe(count);
      expect(planner.diagnostics.snapshots).toBe(1);
    } finally {
      await planner.close();
      source.close();
    }
  },
  1200000
);

it.runIf(process.env.TAU_CAPTURE_EPOCH3_FIELD === "1")(
  "旧离线原事务经 WASM 锁外规划和 Rust 分片 CAS 成为小帧，桌面接收原业务字节",
  async () => {
    const directory = mkdtempSync(join(tmpdir(), "tau-第一代协议-capture-"));
    const file = join(directory, "main.db");
    const source = new ReplicaDriver({}, file),
      db = source.db;
    const setup =
      schema +
      ";CREATE TABLE large_fact(id TEXT PRIMARY KEY NOT NULL,body BLOB NOT NULL);INSERT INTO library_identity VALUES(1,'library','base',NULL,1);INSERT INTO schema_meta VALUES('local_generation','generation',1)";
    db.exec(setup + ";INSERT INTO large_fact VALUES('item',x'00')");
    const policies: Record<string, TablePolicy> = Object.fromEntries(
      readReplicationCatalog(db).map(table => [table.name, { scope: "local" }])
    );
    policies.large_fact = {};
    const original = await ReplicaStore.open(
      source,
      { ...namespace, actor },
      policies,
      undefined,
      undefined,
      {},
      { protocolEpoch: 1 }
    );
    const checkpoint = original.checkpoint();
    original.write(() => db.exec("UPDATE large_fact SET body=x'7F'"));
    const legacy = db
      .prepare("SELECT payload FROM replica_events WHERE id=?")
      .pluck()
      .get(actor + "#1") as Buffer;
    const configuration = {
      sourceId: namespace.source,
      generation: "generation",
      epoch: namespace.epoch,
      actor,
      profileHash: original.profile.hash,
      tables: ["large_fact"],
    };
    original.close({ keepDatabase: true });
    db.exec("DROP TABLE replica_field_objects");
    db.prepare(
      "INSERT INTO replica_capture_state VALUES('main',?,(SELECT schema_version FROM pragma_schema_version))"
    ).run(JSON.stringify(configuration));
    const scope = { database: "library", configuration };
    const port = nativeResourcePort(directory, join(directory, "native.log"), {
      test: "database::capture::tests::native_capture_ports",
      environment: { TAU_NATIVE_CAPTURE_DB: file },
      marker: "TAU_NATIVE_CAPTURE_REPLY:",
      executable: process.env.TAU_CAPTURE_NATIVE_EXECUTABLE,
    });
    const runtime = await WasmReplicaRuntime.create();
    let planner: CapturedSourcePlanner | undefined, peer: ReplicaStore | undefined;
    try {
      await port.request({
        action: "business",
        kind: "transaction",
        sql: "UPDATE large_fact SET body=randomblob(17*1024*1024)",
      });
      const large = db.prepare("SELECT body FROM large_fact").pluck().get() as Buffer;
      expect(
        db.prepare("SELECT byte_length FROM replica_capture_batches").pluck().get()
      ).toBeGreaterThan(16n * 1024n * 1024n);
      const access: CapturedSourceAccess = {
        observe: () => port.request({ action: "observe", scope }),
        openSnapshot: async () => {
          const { stamp } = await access.observe();
          return { stamp, driver: runtime.open(standaloneImage(db.serialize())) };
        },
        snapshot: async () => {
          throw Error("expected scoped snapshot");
        },
        tail: input => nativeCaptureTail(port, configuration, input),
        localInverse: true,
        inverse: async () => {
          throw Error("large reverse changeset crossed IPC");
        },
        commit: async () => {
          throw Error("large install crossed IPC in one message");
        },
        stream: {
          create: async () => {
            const spool = createReplicaChangesetFile(directory);
            return { spool, release: async () => spool.close() };
          },
          commit: ({ expected, changes, receipts, witness }) =>
            transferMobileReplicaChanges(
              scope,
              { expected, changes, target: { kind: "capture", receipts, witness } },
              (command, args) => {
                expect(command).toBe("replica_changeset_transfer");
                return port.request({ action: "bootstrapStream", payload: args.payload });
              }
            ),
        },
        check() {},
      };
      planner = new CapturedSourcePlanner(access, {
        configuration,
        policies,
        storeOptions: { protocolEpoch: 1, compatibleReadEpochs: [] },
        createDriver: image => runtime.open(image),
      });
      expect(await planner.convert()).toMatchObject({
        status: "committed",
        converted: 1,
        pending: false,
      });
      expect(db.prepare("SELECT count(*) FROM replica_events").pluck().get()).toBe(2n);
      expect(
        db
          .prepare("SELECT payload FROM replica_events WHERE id=?")
          .pluck()
          .get(actor + "#1")
      ).toEqual(legacy);
      expect(db.prepare("SELECT count(*) FROM replica_capture_batches").pluck().get()).toBe(0n);
      expect(
        db
          .prepare(
            "SELECT schema_cookie=(SELECT schema_version FROM pragma_schema_version) FROM replica_capture_state"
          )
          .pluck()
          .get()
      ).toBe(1n);
      const frame = db
        .prepare("SELECT payload FROM replica_events WHERE id=?")
        .pluck()
        .get(actor + "#2") as Buffer;
      expect(frame.byteLength).toBeLessThan(1024 * 1024);
      expect(JSON.parse(frame.toString()).mutations[0].fields.body.$tauField).toMatch(
        /^[0-9a-f]{64}$/
      );
      const target = new ReplicaDriver();
      target.db.exec(setup);
      peer = await ReplicaStore.open(
        target,
        { ...namespace, actor: "node" },
        policies,
        checkpoint,
        undefined,
        {},
        { protocolEpoch: 1, compatibleReadEpochs: [] }
      );
      for (const object of db
        .prepare("SELECT kind,lower(hex(hash)) AS hash,bytes FROM replica_field_objects")
        .iterate() as Iterable<{
        kind: "chunks" | "pages" | "roots";
        hash: string;
        bytes: Buffer;
      }>) {
        peer.writeFieldObject(object.kind, object.hash, object.bytes);
      }
      expect(await peer.receive(legacy, 2)).toBe("incompatible");
      expect(await peer.receive(legacy, 1)).toBe("known");
      expect(await peer.receive(frame, 1)).toBe("known");
      peer.reconcile();
      const received = target.db.prepare("SELECT body FROM large_fact").pluck().get() as Buffer;
      expect(received.length).toBe(large.length);
      expect(createHash("sha256").update(received).digest("hex")).toBe(
        createHash("sha256").update(large).digest("hex")
      );
    } finally {
      peer?.close();
      await planner?.close();
      await port.close();
      if (db.open) db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  },
  180000
);

it.runIf(process.env.TAU_CAPTURE_EPOCH3_FIELD === "1")(
  "桌面字段经移动正式读写端口接收，缺片和原生提交被拒保留本地事实",
  async () => {
    const directory = mkdtempSync(join(tmpdir(), "tau-第一代协议-receive-")),
      file = join(directory, "main.db");
    const rawDriver = new ReplicaDriver({}, file),
      raw = rawDriver.db,
      desktopDriver = new ReplicaDriver();
    const setup =
      schema +
      ";CREATE TABLE receiving_fact(id TEXT PRIMARY KEY NOT NULL,body BLOB NOT NULL);INSERT INTO library_identity VALUES(1,'library','base',NULL,1);INSERT INTO schema_meta VALUES('local_generation','generation',1)";
    desktopDriver.db.exec(setup + ";INSERT INTO receiving_fact VALUES('item',x'00')");
    raw.exec(setup);
    const policies: Record<string, TablePolicy> = Object.fromEntries(
      readReplicationCatalog(raw).map(t => [t.name, { scope: "local" }])
    );
    policies.receiving_fact = {};
    const options = { protocolEpoch: 1, compatibleReadEpochs: [] };
    const desktop = await ReplicaStore.open(
      desktopDriver,
      { ...namespace, actor: "desktop" },
      policies,
      undefined,
      undefined,
      {},
      options
    );
    const old = await ReplicaStore.open(
      rawDriver,
      { ...namespace, actor },
      policies,
      desktop.checkpoint(),
      undefined,
      {},
      options
    );
    const configuration = {
        sourceId: namespace.source,
        generation: "generation",
        epoch: namespace.epoch,
        actor,
        profileHash: old.profile.hash,
        tables: ["receiving_fact"],
      },
      scope = { database: "library", configuration };
    old.close({ keepDatabase: true });
    raw
      .prepare(
        "INSERT INTO replica_capture_state VALUES('main',?,(SELECT schema_version FROM pragma_schema_version))"
      )
      .run(JSON.stringify(configuration));
    const port = nativeResourcePort(directory, join(directory, "native.log"), {
      test: "database::capture::tests::native_capture_ports",
      environment: { TAU_NATIVE_CAPTURE_DB: file },
      marker: "TAU_NATIVE_CAPTURE_REPLY:",
      executable: process.env.TAU_CAPTURE_NATIVE_EXECUTABLE,
    });
    let reject = false,
      mobile: Awaited<ReturnType<typeof createMobileReplicaEndpoint>> | undefined;
    try {
      const runtime = await WasmReplicaRuntime.create();
      mobile = await createMobileReplicaEndpoint(
        scope,
        { policies, storeOptions: options },
        () => {},
        (command, args) => {
          if (command === "replica_endpoint")
            return port.request({
              action: "endpoint",
              payload: args.payload,
              rejectCommit:
                reject &&
                (args.payload as { request: { command: string } }).request.command === "commit",
            });
          if (command === "replica_changeset_transfer")
            return port.request({
              action: "bootstrapStream",
              payload: args.payload,
              rejectCommit: reject && (args.payload as { command: string }).command === "commit",
            });
          if (command === "replica_capture_observe")
            return port.request({ action: "observe", scope });
          throw Error("unexpected IPC " + command);
        },
        { runtime }
      );
      const input = Buffer.alloc(17 * 1024 * 1024, 183);
      input[5] = 1;
      desktop.write(() => desktopDriver.db.prepare("UPDATE receiving_fact SET body=?").run(input));
      const frame = desktopDriver.db
        .prepare("SELECT payload FROM replica_events WHERE id='desktop#1'")
        .pluck()
        .get() as Buffer;
      const objects = desktopDriver.db
        .prepare(
          "SELECT kind,lower(hex(hash)) AS hash,bytes FROM replica_field_objects ORDER BY kind DESC"
        )
        .all() as { kind: "roots" | "pages" | "chunks"; hash: string; bytes: Buffer }[];
      const delayed = objects.pop()!;
      expect(delayed.kind).toBe("chunks");
      for (const part of objects)
        await mobile.endpoint.writeFieldObject(part.kind, part.hash, part.bytes);
      expect(await mobile.endpoint.readFieldObject(delayed.kind, delayed.hash)).toBeUndefined();
      await expect(mobile.endpoint.receive(frame, 1)).rejects.toThrow("REPLICA_FIELD_PENDING");
      expect(raw.prepare("SELECT count(*) FROM replica_inbox").pluck().get()).toBe(0n);
      expect(raw.prepare("SELECT count(*) FROM replica_events").pluck().get()).toBe(0n);
      await mobile.endpoint.writeFieldObject(delayed.kind, delayed.hash, delayed.bytes);
      const restored = await mobile.endpoint.readFieldObject(delayed.kind, delayed.hash);
      expect(createHash("sha256").update(restored!).digest("hex")).toBe(delayed.hash);
      expect(await mobile.endpoint.receive(frame, 1)).toBe("known");
      reject = true;
      await expect(mobile.endpoint.reconcile()).rejects.toThrow();
      reject = false;
      expect(raw.prepare("SELECT hex(body) FROM receiving_fact").pluck().get()).toBe("00");
      expect(
        raw
          .prepare(
            "SELECT count(*) FROM replica_applications WHERE status='applied' AND event_id='desktop#1'"
          )
          .pluck()
          .get()
      ).toBe(0n);
      await mobile.endpoint.reconcile();
      expect(
        raw
          .prepare(
            "SELECT count(*) FROM replica_applications WHERE status='applied' AND event_id='desktop#1'"
          )
          .pluck()
          .get()
      ).toBe(1n);
      const received = raw.prepare("SELECT body FROM receiving_fact").pluck().get() as Buffer;
      expect(received.length).toBe(input.length);
      expect(createHash("sha256").update(received).digest("hex")).toBe(
        createHash("sha256").update(input).digest("hex")
      );
    } finally {
      await mobile?.close();
      desktop.close();
      await port.close();
      if (raw.open) raw.close();
      rmSync(directory, { recursive: true, force: true });
    }
  },
  180000
);
