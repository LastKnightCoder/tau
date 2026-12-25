// @vitest-environment node
import {
  readSmallCaptureBatches,
  rewindUpgradeTail,
} from "@tau/database-replication/captured-source";
import { checkBenchmarkSpace, measureReplay, replayMiB } from "./layout-replay-benchmark";
import { backupDesktopRollup } from "../../main/modules/database-replication/rollup-snapshot";
import { initializeReplicaMetadata } from "@tau/database-replication/metadata-maintenance";
import { standaloneImage } from "@tau/database-replication/physical";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { databaseProfile } from "@tau/database-replication/catalog";
import {
  rememberMainReplicaProfile,
  rememberCapturePolicies,
} from "@tau/database-replication/main/profile-material";
import { capturePoliciesForWindow } from "../../main/modules/database-replication/sync-upgrade";
import { sealLayout } from "../../main/modules/database-replication/capture-layout";
import { replicaMetadataPolicies } from "@tau/db-schema/replication";
import { prepareLayoutWindow } from "@tau/database-replication/capture-layout";
import { installCapture } from "../../main/modules/database-replication/local-capture";
import { REPLICA_METADATA } from "@tau/db-schema/replication";
import Database from "better-sqlite3";
import { build } from "esbuild";
import { upgradeWorkers } from "./activation-worker-fixture";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { serialize } from "node:v8";
import { expect, it } from "vitest";
import { createReplicaChangesetFile } from "../../main/modules/database-replication/changeset-file";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import {
  scenario,
  capture,
  physical,
  evidence,
  openStore,
  plan,
  install,
  headers,
} from "./multigeneration-fixture";

const mib = Number(process.env.TAU_MULTIGENERATION_MIB ?? 0);
const output = resolve("../../output/multigeneration");
function measure(root: string, phase: string) {
  const files: Record<string, number> = {};
  let allocated = 0,
    total = 0;
  for (const name of readdirSync(root, { recursive: true, encoding: "utf8" })) {
    const stat = statSync(join(root, name));
    if (!stat.isFile()) continue;
    allocated += stat.blocks * 512;
    total += stat.size;
    const key = name.endsWith(".changeset") ? "changesets" : name;
    files[key] = (files[key] ?? 0) + stat.size;
  }
  return { phase, total, allocated, files };
}

it.each([1, 3, 5])(
  "%i 代离线编辑集中追赶与逐代结算的历史、引用和发件一致",
  async count => {
    if (!Number.isSafeInteger(mib) || mib < 0) throw new Error("样本大小必须是非负整数 MiB");
    const volume = statfsSync(tmpdir());
    if (mib && volume.bavail * volume.bsize < (3 * mib + 1024) * 1024 * 1024)
      throw new Error("临时目录可用空间不足");
    const samples: ReturnType<typeof measure>[] = [];
    const sample = mib
      ? (root: string, phase: string) => {
          samples.push(measure(root, phase));
        }
      : undefined;
    await scenario(
      count,
      async (live, segments, root) => {
        const originals = headers(live.db);
        const candidates = await plan(live, segments, root, sample);
        for (const candidate of candidates) {
          install(live, candidate);
          sample?.(root, "installed");
        }
        expect(headers(live.db)).toEqual([]);
        const last = segments[segments.length - 1];
        const store = await openStore(live, segments.slice(0, -1));
        try {
          store.reconcile();
          expect(physical(live.db)).toEqual(last.afterEdits);
          expect(evidence(store)).toEqual(last.expected);
          expect(live.db.pragma("integrity_check", { simple: true })).toBe("ok");
          expect(live.db.pragma("foreign_key_check")).toEqual([]);
        } finally {
          store.close({ keepDatabase: true });
        }
        if (mib) {
          sample?.(root, "complete");
          mkdirSync(output, { recursive: true });
          const report = {
            mib,
            count,
            transactions: originals.length,
            captureBytes: originals.reduce((n, row) => n + row.length, 0),
            candidateBytes: candidates.reduce((n, item) => n + item.input.bytes.length, 0),
            peak: samples.reduce((a, b) => (a.total > b.total ? a : b)),
            samples,
          };
          writeFileSync(join(output, `${mib}-${count}.json`), JSON.stringify(report, null, 2));
        }
      },
      mib,
      sample
    );
  },
  mib ? 900000 : 30000
);

function saved(driver: ReplicaDriver) {
  const { db } = driver;
  expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
  expect(db.pragma("foreign_key_check")).toEqual([]);
  return {
    rows: physical(db),
    layouts: db.prepare("SELECT * FROM layouts ORDER BY ordinal").all(),
    queue: headers(db),
    parts: db.prepare("SELECT * FROM replica_capture_parts ORDER BY batch_id,part").all(),
    events: db.prepare("SELECT id,payload FROM replica_events ORDER BY sequence").all(),
    state: db.prepare("SELECT * FROM replica_state").get(),
  };
}

it("工作文件中断、原件缺片或布局不匹配时保留全部现场，修复输入后可重试", async () => {
  await scenario(3, async (live, segments, root) => {
    const before = saved(live);
    const { db } = live;
    await expect(
      plan(live, segments, root, (_, phase) => {
        if (phase === "rewind-1") throw new Error("取消规划");
      })
    ).rejects.toThrow("取消规划");
    expect(saved(live)).toEqual(before);
    const failures = [
      [
        `UPDATE replica_capture_batches SET configuration=(SELECT configuration FROM layouts WHERE ordinal=0) WHERE id=9`,
        "来源、身份或容量无效",
      ],
      ["DELETE FROM replica_capture_parts WHERE batch_id=2", "批次不完整"],
      [
        "UPDATE replica_capture_parts SET bytes=zeroblob(length(bytes)) WHERE batch_id=7",
        "摘要不一致",
      ],
      ["UPDATE layouts SET after_id=after_id+1 WHERE ordinal=1", "布局边界不匹配"],
      ["DELETE FROM replica_capture_batches WHERE id=6", "缺失的原始事务"],
    ];
    for (const [sql, reason] of failures) {
      const file = join(root, "damaged.db");
      await db.backup(file);
      const damaged = new ReplicaDriver({}, file);
      try {
        damaged.db.exec(sql);
        const original = saved(damaged);
        await expect(plan(damaged, segments, root)).rejects.toThrow(reason);
        expect(saved(damaged)).toEqual(original);
      } finally {
        damaged.close();
        rmSync(file);
      }
      expect(readdirSync(root).filter(name => !name.startsWith("live.db"))).toEqual([]);
    }
    const candidates = await plan(live, segments, root);
    expect(saved(live)).toEqual(before);
    db.exec("UPDATE replica_capture_parts SET bytes=zeroblob(length(bytes)) WHERE batch_id=2");
    const corrupt = saved(live);
    expect(() => install(live, candidates[0])).toThrow("摘要不一致");
    expect(saved(live)).toEqual(corrupt);
  });
}, 30000);

it("写满时新编辑与分片一起回滚，释放空间后新版字段可继续编辑，冻结前缀不能覆盖追加", async () => {
  await scenario(5, async (live, segments, root) => {
    const before = saved(live);
    const { db } = live;
    const latest = segments[segments.length - 1];
    const max = db.pragma("max_page_count", { simple: true });
    // 留出业务行和第一片所需的页，在写入第二片时触发真正的 SQLITE_FULL。
    const pages = Number(db.pragma("page_count", { simple: true }));
    const size = Number(db.pragma("page_size", { simple: true }));
    db.pragma(`max_page_count=${pages + Math.floor((1.75 * 1024 * 1024) / size)}`);
    let part = -1;
    db.function("observe_part", value => {
      part = Number(value);
      return null;
    });
    db.exec(
      "CREATE TEMP TRIGGER observe BEFORE INSERT ON main.replica_capture_parts BEGIN SELECT observe_part(NEW.part); END"
    );
    expect(() =>
      capture(live, latest.configuration, db =>
        db.exec("UPDATE cards SET extra=zeroblob(1048576) WHERE id='saved'")
      )
    ).toThrow(expect.objectContaining({ code: "SQLITE_FULL" }));
    db.pragma(`max_page_count=${max}`);
    db.exec("DROP TRIGGER observe");
    expect(part).toBeGreaterThan(0);
    expect(saved(live)).toEqual(before);
    const candidates = await plan(live, segments, root, (_, phase) => {
      if (phase === "copied")
        capture(live, latest.configuration, db =>
          db.exec("UPDATE cards SET tag='new edit',extra=X'0102' WHERE id='saved'")
        );
    });
    const appended = saved(live);
    expect(appended.queue.length).toBeGreaterThan(before.queue.length);
    for (const candidate of candidates) install(live, candidate);
    const confirmed = saved(live);
    expect(confirmed.rows).toEqual(appended.rows);
    expect(confirmed.queue).toEqual(appended.queue.slice(before.queue.length));
    expect(confirmed.parts).toEqual(appended.parts.slice(before.parts.length));
    expect(() => install(live, candidates[0])).toThrow("REPLICA_PLAN_STALE");
    expect(saved(live)).toEqual(confirmed);

    // 仅保留追加批次还不够，下一轮必须可以在已安装的历史上重建新编辑。
    const file = join(root, "tail.db");
    await db.backup(file);
    const next = new ReplicaDriver({}, file);
    try {
      const tail = db.transaction(() => readSmallCaptureBatches(live, confirmed.queue))();
      rewindUpgradeTail(
        next,
        latest.configuration,
        BigInt(latest.through),
        () => createReplicaChangesetFile(root),
        () => undefined
      );
      expect(physical(next.db)).toEqual(latest.afterEdits);
      const store = await openStore(next, segments.slice(0, -1));
      try {
        expect(evidence(store)).toEqual(latest.expected);
        for (const bytes of tail) store.applyCaptured(bytes);
        store.reconcile();
        expect(physical(next.db)).toEqual(confirmed.rows);
        expect(evidence(store).frames.length).toBeGreaterThan(latest.expected.frames.length);
      } finally {
        store.close({ keepDatabase: true });
      }
    } finally {
      next.close();
    }
  });
}, 30000);

it.runIf(process.env.TAU_DESKTOP_UPGRADE_CRASH === "1")(
  "代切换、确认中途和提交后强退，重开只从耐久前缀继续",
  async () => {
    await scenario(5, async (live, segments, root) => {
      const [first] = await plan(live, segments, root);
      const before = saved(live);
      live.close();
      const worker = join(root, "interrupt.cjs");
      await build({
        entryPoints: [join(__dirname, "multigeneration-crash.ts")],
        outfile: worker,
        platform: "node",
        bundle: true,
        format: "cjs",
        external: ["better-sqlite3", "electron", "electron-log", "sqlite-vec"],
        loader: { ".sql": "text" },
        logOverride: { "empty-import-meta": "silent" },
      });
      for (const stage of ["migration", "scratch", "confirm", "committed"]) {
        const result = spawnSync(process.execPath, [worker, root, stage], {
          input: serialize(first),
          timeout: 30000,
          env: { ...process.env, NODE_PATH: resolve("node_modules") },
        });
        const message = result.stderr.toString();
        expect(result.error, message).toBeUndefined();
        if (process.platform !== "win32") expect(result.signal, message).toBe("SIGKILL");
        expect(readFileSync(join(root, stage), "utf8")).toBe("interrupted");
        const reopened = new ReplicaDriver(
          {},
          new Database(join(root, "live.db"), { fileMustExist: true })
        );
        try {
          const after = saved(reopened);
          if (stage !== "committed") {
            expect(after).toEqual(before);
            continue;
          }
          expect(after.rows).toEqual(before.rows);
          expect(after.queue).toEqual(before.queue.slice(first.input.receipts.length));
          expect(() => install(reopened, first)).toThrow("REPLICA_PLAN_STALE");
          for (const candidate of await plan(reopened, segments, root))
            install(reopened, candidate);
          const store = await openStore(reopened, segments.slice(0, -1));
          try {
            store.reconcile();
            expect(evidence(store)).toEqual(segments[segments.length - 1].expected);
            expect(saved(reopened).queue).toEqual([]);
          } finally {
            store.close({ keepDatabase: true });
          }
        } finally {
          reopened.close();
        }
      }
    });
  },
  90000
);

it.runIf(mib > 0 || replayMiB > 0)(
  "大表新列曾经写入又恢复默认值后，记录逆迁移 WAL 并核对旧正文",
  () => {
    if (replayMiB) checkBenchmarkSpace(tmpdir());
    const root = mkdtempSync(join(tmpdir(), "replica-hot-"));
    const results = [];
    try {
      for (const changed of [false, true]) {
        const file = join(root, changed ? "modified.db" : "original.db");
        const driver = new ReplicaDriver({}, file);
        const { db } = driver;
        try {
          db.exec("CREATE TABLE cards(id INTEGER PRIMARY KEY, body BLOB NOT NULL)");
          const pageSize = Number(db.pragma("page_size", { simple: true }));
          const count = replayMiB ? Math.ceil((replayMiB * 1048576) / pageSize) : 32768;
          const insert = db.prepare("INSERT INTO cards(body) VALUES(zeroblob(3000))");
          db.transaction(() => {
            for (let i = 0; i < count; i++) insert.run();
          })();
          db.pragma("journal_mode=WAL");
          db.exec("ALTER TABLE cards ADD COLUMN tag TEXT");
          if (changed) db.exec("UPDATE cards SET tag='new';UPDATE cards SET tag=NULL");
          db.pragma("wal_checkpoint(TRUNCATE)");
          const before = statSync(file).size;
          const started = performance.now();
          db.exec("ALTER TABLE cards DROP COLUMN tag");
          const elapsedMs = performance.now() - started;
          const wal = statSync(file + "-wal").size;
          expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
          const rows = db
            .prepare("SELECT count(*) FROM cards WHERE body=zeroblob(3000)")
            .pluck()
            .get();
          expect(rows).toBe(BigInt(count));
          results.push({ changed, before, after: statSync(file).size, wal, elapsedMs });
        } finally {
          driver.close();
        }
      }
      mkdirSync(output, { recursive: true });
      writeFileSync(
        join(output, replayMiB ? `hot-${replayMiB}.json` : "hot.json"),
        JSON.stringify(results, null, 2)
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  replayMiB ? 900000 : 60000
);

it(
  "生产分代目录逐段还原五种列布局，确认后重新取快照只处理剩余原件",
  async ({ onTestFinished }) => {
    if (replayMiB) checkBenchmarkSpace(tmpdir());
    const workers = await upgradeWorkers(onTestFinished);
    await scenario(
      5,
      async (live, segments, root) => {
        const latest = segments[segments.length - 1];
        const layout = live.db
          .prepare(
            "SELECT json_extract(configuration,'$.writeLayout.id') FROM replica_capture_state"
          )
          .pluck()
          .get() as string;
        const workspace = join(root, "planning");
        mkdirSync(workspace);
        const meter = replayMiB ? measureReplay(live.db.name, [workspace]) : undefined;
        try {
          for (const [index, segment] of segments.entries()) {
            const { file, close } = await backupDesktopRollup(
              { driver: live, workspace },
              () => undefined,
              true,
              join(workers.directory, "replica-backup-worker.js")
            );
            meter?.sample();
            const scratch = new ReplicaDriver({}, file);
            const spool = () => createReplicaChangesetFile(root);
            const check = () => undefined;
            try {
              const window = prepareLayoutWindow(
                scratch,
                layout,
                latest.configuration,
                spool,
                check
              );
              expect(window.configuration).toEqual(segment.configuration);
              expect(physical(scratch.db)).toEqual(segment.afterEdits);
              const receipts = headers(scratch.db);
              const inputs = scratch.db.transaction(() =>
                readSmallCaptureBatches(scratch, receipts)
              )();
              rewindUpgradeTail(scratch, window.configuration, 0n, spool, check);
              expect(physical(scratch.db)).toEqual(segment.before);
              scratch.startDelta(
                REPLICA_METADATA.filter(
                  name => !name.startsWith("replica_capture_") && name !== "replica_install_context"
                )
              );
              const store = await openStore(scratch, segments.slice(0, index));
              try {
                for (const bytes of inputs) store.applyCaptured(bytes);
                store.reconcile();
                expect(evidence(store)).toEqual(segment.expected);
                installCapture(
                  { driver: live },
                  latest.configuration,
                  { receipts, bytes: scratch.takeDelta() },
                  file,
                  check,
                  window
                );
              } finally {
                scratch.stopDelta();
                store.close({ keepDatabase: true });
              }
              expect(physical(live.db)).toEqual(latest.afterEdits);
            } finally {
              meter?.sample();
              scratch.close();
              await close();
            }
          }
        } finally {
          meter?.finish("desktop-five");
        }
        expect(headers(live.db)).toEqual([]);
        const store = await openStore(live, segments.slice(0, -1));
        try {
          store.assertOriginalReplay();
          expect(evidence(store)).toEqual(latest.expected);
        } finally {
          store.close({ keepDatabase: true });
        }
      },
      replayMiB,
      undefined,
      true
    );
  },
  replayMiB ? 900000 : 30000
);

it.for(["新封口", "旧封口", "WASM"])(
  "逆放只补齐物理外键依赖的唯一父键，不复活本机与投影约束（%s）",
  async mode => {
    const driver = new ReplicaDriver();
    const { db } = driver;
    let copy: ReturnType<WasmReplicaRuntime["open"]> | undefined;
    try {
      db.exec(`CREATE TABLE cards(id TEXT PRIMARY KEY NOT NULL,status TEXT);
    CREATE INDEX by_status ON cards(status) WHERE status='archived';
    CREATE INDEX old ON cards(status);
    CREATE UNIQUE INDEX parent_key ON cards(status);
    CREATE UNIQUE INDEX wrong_collation ON cards(status COLLATE NOCASE);
    CREATE TABLE local_old(code TEXT);
    CREATE UNIQUE INDEX retired_unique ON local_old(code);
    CREATE TABLE local_child(code TEXT REFERENCES local_old(code));
    CREATE TABLE cache(id TEXT PRIMARY KEY, slot TEXT);
    CREATE UNIQUE INDEX cache_slot ON cache(slot);
    CREATE TABLE local_links(id TEXT PRIMARY KEY,status TEXT REFERENCES cards(status));
    CREATE TABLE schema_meta(key TEXT PRIMARY KEY,value TEXT,updated_at INTEGER)`);
      initializeReplicaMetadata(db);
      const policies = {
        ...replicaMetadataPolicies,
        cards: {},
        local_links: { scope: "local" as const },
        local_old: { scope: "local" as const },
        local_child: { scope: "local" as const },
        cache: { scope: "projection" as const },
        schema_meta: { scope: "local" as const },
      };
      const old = await databaseProfile(db, policies);
      const config = {
        sourceId: "source",
        actor: "writer",
        generation: "generation",
        epoch: "epoch",
        profileHash: old.hash,
        tables: ["cache", "cards"],
      };
      db.prepare(
        "INSERT INTO replica_capture_state VALUES('main',?,(SELECT schema_version FROM pragma_schema_version))"
      ).run(JSON.stringify(config));
      capture(driver, config, d => d.exec("INSERT INTO cards VALUES('first','archived')"));
      db.exec("INSERT INTO local_links VALUES('link','archived')");
      const seal = sealLayout(db, config, null, 1);
      const next = { ...config, profileHash: "a".repeat(64) };
      let id = db.transaction(() => {
        db.exec(`ALTER TABLE cards ADD COLUMN archived INT;
        DROP TABLE local_child;
        DROP TABLE local_old;
        DROP INDEX cache_slot;
        INSERT INTO cache VALUES('a','same'),('b','same');
        DROP INDEX old;
        DROP INDEX parent_key;
        CREATE UNIQUE INDEX parent_key ON cards(status DESC);
        CREATE INDEX recent ON cards(status);
        CREATE INDEX flags ON cards(archived);
        CREATE TRIGGER mark AFTER UPDATE ON cards BEGIN SELECT NEW.archived; END;
        CREATE VIEW archive_view AS SELECT archived FROM cards`);
        return seal.install(next, 2);
      })();
      if (mode === "旧封口") {
        // 旧客户端封存了所有普通唯一索引，包含后续不再有效的缓存和本机表约束。
        const prefix = "replica:capture-layout:";
        const old = db
          .prepare(
            "SELECT json_set(value,'$.priorUniqueKeys',json(?)) FROM schema_meta WHERE key=?"
          )
          .pluck()
          .get(
            JSON.stringify([
              ["cache", "cache_slot", [["slot", "BINARY", 0]]],
              ["local_old", "retired_unique", [["code", "BINARY", 0]]],
              ["cards", "parent_key", [["status", "BINARY", 0]]],
              ["cards", "wrong_collation", [["status", "NOCASE", 0]]],
            ]),
            prefix + id
          ) as string;
        const priorId = createHash("sha256").update(old).digest("hex");
        db.prepare("UPDATE schema_meta SET key=?,value=? WHERE key=?").run(
          prefix + priorId,
          old,
          prefix + id
        );
        db.prepare(
          "UPDATE replica_capture_state SET configuration=json_set(configuration,'$.writeLayout.id',?,'$.writeLayout.digest',?)"
        ).run(priorId, priorId);
        id = priorId;
      }
      if (mode === "WASM")
        copy = (await WasmReplicaRuntime.create()).open(standaloneImage(db.serialize()));
      const replayed = copy?.db ?? db;
      prepareLayoutWindow(
        copy ?? driver,
        id,
        next,
        () => {
          throw new Error("无后续编辑");
        },
        () => undefined
      );
      expect((await databaseProfile(replayed, policies)).hash).toBe(old.hash);
      expect(
        replayed.prepare("SELECT id FROM cache WHERE slot='same' ORDER BY id").pluck().all()
      ).toEqual(["a", "b"]);
      expect(replayed.pragma("foreign_key_check")).toEqual([]);
      expect(() => replayed.exec("INSERT INTO cards VALUES('duplicate','archived')")).toThrow(
        /UNIQUE/
      );
      expect(replayed.prepare("SELECT status FROM cards WHERE id='first'").pluck().get()).toBe(
        "archived"
      );
    } finally {
      copy?.close();
      driver.close();
    }
  }
);

it.for(["初代", "中间代", "旧标记"])(
  "增删本机表不改指纹，按写入代核验旧捕获（再加事实列 %s）",
  async stage => {
    const further = stage !== "初代";
    const driver = new ReplicaDriver();
    const { db } = driver;
    try {
      db.exec(`CREATE TABLE cards(id TEXT PRIMARY KEY NOT NULL,status TEXT);
        CREATE TABLE retired_cache(id TEXT PRIMARY KEY NOT NULL);
        CREATE TABLE schema_meta(key TEXT PRIMARY KEY,value TEXT,updated_at INTEGER)`);
      initializeReplicaMetadata(db);
      const policies = {
        ...replicaMetadataPolicies,
        cards: {},
        schema_meta: { scope: "local" as const },
      };
      const old = await databaseProfile(db, { ...policies, retired_cache: { scope: "local" } });
      rememberMainReplicaProfile(db, old);
      const config = {
        sourceId: "source",
        actor: "writer",
        generation: "generation",
        epoch: "epoch",
        profileHash: old.hash,
        tables: ["cards"],
      };
      db.prepare(
        "INSERT INTO replica_capture_state VALUES('main',?,(SELECT schema_version FROM pragma_schema_version))"
      ).run(JSON.stringify(config));
      if (!further)
        capture(driver, config, d => d.exec("INSERT INTO cards VALUES('first','draft')"));
      const seal = sealLayout(db, config, null, 1);
      db.exec(`DROP TABLE retired_cache;
        CREATE TABLE private_notes(note TEXT PRIMARY KEY NOT NULL);
        CREATE TABLE task_assistant_content_pin(operation_id TEXT NOT NULL,content_id INTEGER NOT NULL,
          content_created_at INTEGER NOT NULL,PRIMARY KEY(operation_id,content_id))`);
      const current = {
        ...policies,
        private_notes: { scope: "local" as const },
        task_assistant_content_pin: { scope: "local" as const },
      };
      const second = await databaseProfile(db, current);
      expect(second.hash).toBe(old.hash);
      rememberMainReplicaProfile(db, second);
      if (stage !== "旧标记") rememberCapturePolicies(db, second, 2);
      let writer = { ...config, tables: ["cards", "task_assistant_content_pin"] };
      let id = db.transaction(() => seal.install(writer, 2))();
      if (further) {
        capture(
          driver,
          writer,
          d =>
            d.exec(`INSERT INTO cards VALUES('second','draft');
          INSERT INTO task_assistant_content_pin VALUES('pending',1,1)`),
          id
        );
        const next = sealLayout(db, writer, JSON.stringify({ layout: id, through: "0" }), 2);
        db.exec("ALTER TABLE cards ADD COLUMN body TEXT");
        writer = { ...writer, profileHash: (await databaseProfile(db, current)).hash };
        id = db.transaction(() => next.install(writer, 3))();
      }
      const window = prepareLayoutWindow(
        driver,
        id,
        writer,
        () => {
          throw new Error("无后续编辑");
        },
        () => undefined
      );
      const actual = await capturePoliciesForWindow(db, window, current);
      expect((await databaseProfile(db, actual)).hash).toEqual(old.hash);
      expect(actual.retired_cache?.scope).toBe(further ? undefined : "local");
      expect(actual.private_notes?.scope).toBe(further ? "local" : undefined);
      expect(actual.task_assistant_content_pin?.scope).toBe(further ? "local" : undefined);
    } finally {
      driver.close();
    }
  }
);

async function startCatalogUpgrade(driver: ReplicaDriver, olderEngine = false) {
  const { db } = driver;
  db.exec(`CREATE TABLE cards(id TEXT PRIMARY KEY NOT NULL);
    CREATE TABLE local_links(id TEXT PRIMARY KEY REFERENCES cards(id));
    CREATE TABLE schema_meta(key TEXT PRIMARY KEY,value TEXT,updated_at INTEGER)`);
  initializeReplicaMetadata(db);
  const metadata = { ...replicaMetadataPolicies };
  if (olderEngine) {
    db.exec("DROP TABLE replica_unknown_state; DROP INDEX idx_replica_inbox_event");
    delete metadata.replica_unknown_state;
  }
  const policies = {
    ...metadata,
    cards: {},
    local_links: { scope: "local" as const },
    schema_meta: { scope: "local" as const },
  };
  const old = await databaseProfile(db, policies);
  const config = {
    sourceId: "source",
    actor: "writer",
    generation: "generation",
    epoch: "epoch",
    profileHash: old.hash,
    tables: ["cards"],
  };
  db.prepare(
    "INSERT INTO replica_capture_state VALUES('main',?,(SELECT schema_version FROM pragma_schema_version))"
  ).run(JSON.stringify(config));
  capture(driver, config, d => d.exec("INSERT INTO cards VALUES('first')"));
  db.exec("INSERT INTO local_links VALUES('first')");
  return {
    config,
    policies: { ...policies, ...replicaMetadataPolicies },
    seal: sealLayout(db, config, null, 1),
  };
}

async function catalogSnapshot(db: Database.Database, runtime: string) {
  const image = db.serialize();
  return runtime === "WASM"
    ? (await WasmReplicaRuntime.create()).open(standaloneImage(image))
    : new ReplicaDriver({}, new Database(image));
}

it.for(["桌面", "WASM"])(
  "逆放业务目录保留新版引擎表、索引与触发器，绑定后拒绝额外结构变化（%s）",
  async (runtime, { onTestFinished }) => {
    const live = new ReplicaDriver();
    onTestFinished(() => live.close());
    const { config, policies, seal } = await startCatalogUpgrade(live, true);
    const { db } = live;
    initializeReplicaMetadata(db);
    db.exec(`ALTER TABLE cards ADD COLUMN title TEXT;
      CREATE TRIGGER protect_context BEFORE DELETE ON replica_install_context
      BEGIN SELECT RAISE(ABORT,'protected'); END`);
    const next = { ...config, profileHash: (await databaseProfile(db, policies)).hash };
    const id = db.transaction(() => seal.install(next, 2))();
    const scratch = await catalogSnapshot(db, runtime);
    onTestFinished(() => scratch.close());
    prepareLayoutWindow(
      scratch,
      id,
      next,
      () => {
        throw new Error("无后续编辑");
      },
      () => undefined
    );
    initializeReplicaMetadata(scratch.db);
    expect((await databaseProfile(scratch.db, policies)).hash).toBe(config.profileHash);
    expect(() => scratch.db.exec("DELETE FROM replica_install_context")).toThrow(/protected/);
    scratch.db.exec("ALTER TABLE cards ADD COLUMN unexpected TEXT");
    await expect(databaseProfile(scratch.db, policies)).rejects.toThrow("REPLICA_UPGRADE_STALE");
  }
);

it.for(["桌面", "WASM"])(
  "后增本机行引用后增事实时仅在私有快照逆放，历史外键仍生效（%s）",
  async (runtime, { onTestFinished }) => {
    const live = new ReplicaDriver();
    onTestFinished(() => live.close());
    const { config, policies, seal } = await startCatalogUpgrade(live);
    const { db } = live;
    db.exec(`CREATE TABLE notes(id TEXT PRIMARY KEY NOT NULL);
      CREATE TABLE local_notes(id TEXT PRIMARY KEY REFERENCES notes(id))`);
    const profile = await databaseProfile(db, {
      ...policies,
      notes: {},
      local_notes: { scope: "local" },
    });
    const next = { ...config, tables: ["cards", "notes"], profileHash: profile.hash };
    const id = db.transaction(() => seal.install(next, 2))();
    capture(
      live,
      next,
      d => d.exec("INSERT INTO notes VALUES('saved'); INSERT INTO local_notes VALUES('saved')"),
      id
    );
    const queue = headers(db);
    const scratch = await catalogSnapshot(db, runtime);
    onTestFinished(() => scratch.close());
    const root = mkdtempSync(join(tmpdir(), "replica-catalog-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const window = prepareLayoutWindow(
      scratch,
      id,
      next,
      () => createReplicaChangesetFile(root),
      () => undefined
    );
    expect(window.configuration).toEqual(config);
    expect((await databaseProfile(scratch.db, policies)).hash).toBe(config.profileHash);
    expect(scratch.db.pragma("foreign_key_check")).toEqual([]);
    expect(scratch.db.prepare("SELECT id FROM local_links").pluck().all()).toEqual(["first"]);
    expect(() => scratch.db.exec("DELETE FROM cards")).toThrow(/FOREIGN KEY/);
    expect(db.pragma("foreign_key_check")).toEqual([]);
    expect(db.prepare("SELECT id FROM local_notes JOIN notes USING(id)").pluck().all()).toEqual([
      "saved",
    ]);
    expect(headers(db)).toEqual(queue);
  }
);
