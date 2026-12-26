// @vitest-environment node
import assert from "node:assert/strict";
import { createDecipheriv, createHash } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  copyFileSync,
  cpSync,
  mkdtempSync,
  rmSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import Database from "better-sqlite3";
import { it, vi } from "vitest";
import {
  canonicalJson,
  encodeReplicaEvent,
  sqlValue,
  referenceKey,
  readReference,
} from "@tau/db-schema/replication";
import {
  ReplicaDiagnostics,
  type ReplicaDiagnosticEvent,
  replicaWork,
} from "@tau/database-replication/diagnostics";
import { replicaImageScope, type ReplicaImageEvidence } from "@tau/database-replication/driver";
import { inflateReplicaFields } from "@tau/database-replication/large-field";
import { ReplicaRollupMaintenance } from "@tau/database-replication/rollup-maintenance";
import { createReplicaRollupFields } from "@tau/database-replication/rollup-state";
import {
  readReplicaRollup,
  readReplicaRollupPage,
  replicaRollupObjectRoot,
} from "@tau/database-replication/rollup-transfer";
import { ReplicaStore, type ReplicaStoreOptions } from "@tau/database-replication/store";
import { AutomaticReplicaSync } from "@tau/database-replication/transport";
import { recoverReplayPrefix } from "../../../../../packages/database-replication/src/rollup-replay";
import {
  desktopLocalReplayCache,
  desktopRollupPageKey,
  desktopRollupProofs,
} from "../../main/modules/database-replication/registration-storage";
import { desktopRollupReader } from "../../main/modules/database-replication/rollup-reader";
import { desktopReplicaJoinPages } from "../../main/modules/database-replication/join-pages";
import { openDesktopReplicaRollupSnapshot } from "../../main/modules/database-replication/rollup-snapshot";
import { desktopIncrementalPlanner } from "../../main/modules/database-replication/incremental-plan";
import {
  ReplicaDriver,
  readReplicaImageDigest,
} from "../../main/modules/database-replication/driver";
import { prepareReplicaImage } from "../../main/modules/database-replication/verified-image";
import { rewindPages } from "../../main/modules/database-replication/commit-pages";
import { upgradeWorkers } from "./activation-worker-fixture";

vi.mock("electron");

const config = { source: "offline", epoch: "epoch", actor: "desktop" };
const policies = { entries: {}, schema_meta: { scope: "local" as const } };
const options = {
  protocolEpoch: 1,
  compatibleReadEpochs: [],
  verificationScope: () => "2026-12-21",
  eventWindow: false as const,
};
const target = "fixture",
  generation = "local",
  build = "fixture-build";
const slot = (name: string) => createHash("sha256").update(name).digest("hex");

function storage() {
  const data = new Map<string, string>();
  return {
    get(_workspace: string, _owner: string, key: string) {
      return data.get(key);
    },
    set(_workspace: string, _owner: string, key: string, value: string) {
      data.set(key, value);
    },
    compare(
      _workspace: string,
      _owner: string,
      key: string,
      expected: string | undefined,
      value: string
    ) {
      if (data.get(key) !== expected) return false;
      data.set(key, value);
      return true;
    },
  };
}

// 只让合成资料库在生成阶段访问内存提供方，离线阶段不保留读接口。
async function background(
  store: ReplicaStore,
  directory: string,
  secrets: ReturnType<typeof storage>,
  backupWorker: string
) {
  const objects = new Map<string, Uint8Array>();
  const provider = {
    targetIdentity: target,
    async get(name: string) {
      return objects.get(name)?.slice();
    },
    async putImmutable(name: string, bytes: Uint8Array) {
      objects.set(name, bytes.slice());
    },
    async list(prefix: string) {
      return { names: [...objects.keys()].filter(k => k.startsWith(prefix)).sort() };
    },
    async proveObject(name: string, nonce: string) {
      const bytes = objects.get(name);
      return bytes
        ? createHash("sha256")
            .update(`tau-object-v1\n${nonce}\n${name}\n`)
            .update(bytes)
            .digest("hex")
        : null;
    },
  };
  const maintenance = new ReplicaRollupMaintenance(
    store,
    provider,
    1,
    policies,
    options,
    check => openDesktopReplicaRollupSnapshot(store, policies, options, check, backupWorker),
    { events: 1, bytes: 1024, intervalMs: 0 },
    desktopRollupProofs(generation, config, build, secrets),
    target => {
      const key = desktopRollupPageKey(generation, config, target, secrets);
      return key && desktopRollupReader(provider, target, directory, key);
    }
  );
  const sync = new AutomaticReplicaSync(
    store,
    provider,
    1,
    600000,
    undefined,
    undefined,
    undefined,
    ctx => maintenance.run(ctx)
  );
  try {
    await sync.start();
    await sync.flush();
    assert.equal(sync.status.phase, "idle");
    assert(store.rollupReceipt(), "后台未接纳滚动归档");
  } finally {
    await sync.stop();
  }
}

// 仅在评测中按现行缓存格式读本机页，不向云端签发持有、接纳或裁剪证明。
async function offline(
  store: ReplicaStore,
  directory: string,
  secrets: ReturnType<typeof storage>
) {
  const witness = store.rollupReceipt();
  assert(witness);
  const proof = desktopRollupProofs(generation, config, build, secrets)?.read(target, witness.id);
  assert(proof);
  const key = desktopRollupPageKey(generation, config, target, secrets);
  assert(key);
  const scope = { ...config, id: proof.id, protocolEpoch: 1 };
  const root = replicaRollupObjectRoot(scope);
  const cache = desktopReplicaJoinPages(directory);
  let read = 0;
  const rollup = await readReplicaRollup(
    {
      async get(name) {
        if (name === root + "manifests/" + proof.id + ".json") return Buffer.from(witness.manifest);
        const bytes = await cache.read(slot(name), 128 * 1024 * 1024 + 28);
        assert(bytes);
        const cipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
        cipher.setAAD(Buffer.from(name));
        cipher.setAuthTag(bytes.subarray(-16));
        read += bytes.length;
        return Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]);
      },
    },
    scope
  );
  const manifest = rollup.manifest;
  assert.equal(manifest.schemaRevision, 1);
  assert.equal(manifest.current.profile, store.profile.hash);
  assert.deepEqual(Object.keys(manifest.covered), [config.actor]);
  const count = Number(manifest.covered[config.actor]);
  assert(
    Number.isSafeInteger(count) && count > 0 && BigInt(count) <= BigInt(store.localSequence())
  );
  const applied = new Set(Array.from({ length: count }, (_, i) => config.actor + "#" + (i + 1)));
  const touched = new Set<string>();
  for await (const page of rollup.pages("origins"))
    for (const bytes of page)
      touched.add(referenceKey(readReference(JSON.parse(Buffer.from(bytes).toString()).ref)));
  const scratch = store.driver.scratch();
  try {
    const fields = createReplicaRollupFields(scratch.db);
    const pages = new Map<string, Uint8Array>();
    for await (const { part, bytes } of rollup.parts("current")) {
      for (const item of readReplicaRollupPage(bytes, part))
        await rollup.fields?.(item, "current", fields);
      pages.set(part.hash, bytes);
    }
    const prefix = await recoverReplayPrefix(
      rollup,
      store.profile,
      applied,
      touched,
      hash => pages.get(hash),
      bytes => inflateReplicaFields(bytes, fields.get)
    );
    assert(prefix);
    const part = manifest.parts.find(item => item.kind === "current");
    assert(part);
    return {
      prefix,
      clock: BigInt(manifest.clock),
      read,
      id: proof.id,
      page: join(directory, slot(root + "parts/" + part.hash + ".bin")),
    };
  } finally {
    scratch.close();
  }
}

function audit(store: ReplicaStore) {
  const db = store.driver.db;
  assert.deepEqual(db.pragma("foreign_key_check"), []);
  return {
    rows: canonicalJson(store.logicalRows()),
    outcomes: store.outcomes(),
    position: store.peerPosition(),
    frames: store.frames(),
    queue: db.prepare("SELECT event_id FROM replica_outbox ORDER BY event_id").pluck().all(),
    inbox: db.prepare("SELECT * FROM replica_inbox ORDER BY encoding_id").all(),
    facts: db.prepare("SELECT * FROM entries ORDER BY id").all(),
  };
}

it("桌面本机基线重开时只接受原库、原代次和同一密钥的完整副本", async ({ onTestFinished }) => {
  const directory = mkdtempSync(join(tmpdir(), "tau-local-baseline-"));
  const path = join(directory, "local.cache");
  const secrets = storage();
  const driver = new ReplicaDriver();
  driver.db.exec("CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT NOT NULL)");
  const store = await ReplicaStore.open(
    driver,
    config,
    { entries: {} },
    undefined,
    undefined,
    {},
    options
  );
  onTestFinished(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  store.write(db => db.exec("INSERT INTO entries(title) VALUES('note')"));
  const watermark = store.preparePeerWatermark({
    schemaRevision: 1,
    now: 1,
    publishedSequence: "1",
  });
  store.confirmPeer(createHash("sha256").update(watermark).digest("hex"));
  const baseline = await store.buildLocalReplayBaseline();
  assert(baseline);
  const original = audit(store);
  const open = (scope = config, library = generation, version = build, credentials = secrets) =>
    desktopLocalReplayCache(path, library, scope, version, credentials);
  const cache = open();
  assert(cache);
  await cache.save(baseline);
  const reopened = open();
  assert(reopened);
  assert.equal(store.assertLocalReplay(await reopened.read()), true);
  assert.equal(store.replayDiagnostics.events, 0);
  for (const foreign of [
    open({ ...config, source: "another" }),
    open({ ...config, actor: "another" }),
    open({ ...config, epoch: "another" }),
    open(config, "another"),
    open(config, generation, "another-build"),
    open(config, generation, build, storage()),
  ])
    assert.equal(await foreign?.read(), undefined);
  assert.equal(await reopened.read(), baseline);
  const bytes = readFileSync(path);
  assert.equal(bytes.includes(Buffer.from(baseline)), false);
  bytes[Math.floor(bytes.length / 2)] ^= 1;
  writeFileSync(path, bytes);
  assert.equal(store.assertLocalReplay(await reopened.read()), false);
  assert.equal(store.replayDiagnostics.events, 1);
  assert.deepEqual(audit(store), original);
});

it.runIf(process.env.TAU_CHECKPOINT_CONTINUITY === "1").for([3, 65])(
  "后台归档离线恢复与受管提交证明只在同一已核验切点接续（%i 笔本机提交）",
  { timeout: 120000 },
  async (writes, { onTestFinished }) => {
    const workers = await upgradeWorkers(onTestFinished);
    const directory = workers.directory,
      file = join(directory, "source.db"),
      cache = join(directory, "pages");
    const secrets = storage();
    const trace: ReplicaDiagnosticEvent[] = [];
    const host = { getPath: () => directory };
    const connect = async (
      create = false,
      extra: ReplicaStoreOptions = {},
      path = file,
      receipts?: string
    ) => {
      const verificationHost = create ? host : receipts ? { getPath: () => receipts } : undefined;
      const driver = new ReplicaDriver({ verificationHost }, path);
      driver.db.pragma("journal_mode=WAL");
      if (create)
        driver.db
          .exec(`CREATE TABLE schema_meta(key TEXT PRIMARY KEY NOT NULL,value TEXT NOT NULL,updated_at INTEGER NOT NULL);
      CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT NOT NULL,bits BLOB);
      INSERT INTO entries VALUES(1,'original',NULL),(2,'untouched',NULL);
      CREATE TABLE padding(data BLOB); INSERT INTO padding VALUES(zeroblob(2097152)); DROP TABLE padding;`);
      return ReplicaStore.open(
        driver,
        config,
        policies,
        undefined,
        undefined,
        {},
        {
          ...options,
          initialization: create ? "create" : "resume",
          diagnostics: new ReplicaDiagnostics(config, event => trace.push(event)),
          ...extra,
        }
      );
    };
    const source = await connect(true);
    try {
      source.write(db =>
        db.prepare("UPDATE entries SET bits=? WHERE id=1").run(Buffer.alloc(1100000, 0x25))
      );
      for (let i = 1; i < 32; i++)
        source.write(db => db.prepare("UPDATE entries SET title=? WHERE id=1").run("title" + i));
      await background(source, cache, secrets, join(directory, "replica-backup-worker.js"));
      source.reconcile();
    } finally {
      source.close();
    }
    const controller = new AbortController();
    const { signal } = controller;
    const planner = desktopIncrementalPlanner(
      policies,
      signal,
      join(directory, "replica-incremental-worker.js")
    );
    const writer = await connect(false, {
      onReconcileNeeded: () => undefined,
      incrementalPlanner: planner,
      backgroundPlan: workers.desktopBackgroundPlan(
        policies,
        () => signal.throwIfAborted(),
        signal
      ),
      backgroundVerification: workers.desktopBackgroundVerification(host, policies, signal),
    });
    const scope = replicaImageScope(config, writer.profile.hash, 1, false);
    const receipt = join(directory, "replica-verification", slot(scope));
    let anchor: string;
    let rollupId: string;
    let outbox: string[];
    try {
      trace.length = 0;
      await writer.prepareOpening(async () => undefined);
      assert(
        trace.some(e => e.reason === "receipt-hit"),
        JSON.stringify(trace)
      );
      const old = await offline(writer, cache, secrets);
      assert.equal(writer.localSequence(), String(old.prefix.applied.size));
      assert.equal(
        writer.driver.db.prepare("SELECT lamport FROM replica_state WHERE id='main'").pluck().get(),
        old.clock
      );
      assert.equal(old.prefix.applied.size, 32);
      assert.equal(old.prefix.rows.size, 1);
      const row = writer.logicalRows().find(row => old.prefix.rows.has(referenceKey(row.ref)));
      assert(row);
      assert.equal(canonicalJson(old.prefix.rows.get(referenceKey(row.ref))), canonicalJson(row));
      // 仅实验在切点同时看见两份证明，正式归档没有持久化这种对应关系。
      anchor = JSON.parse(readFileSync(receipt, "utf8"))[2];
      rollupId = old.id;
      outbox = writer.driver.db
        .prepare("SELECT event_id FROM replica_outbox ORDER BY event_id")
        .pluck()
        .all() as string[];
      assert.equal(
        desktopRollupProofs(generation, config, "other-build", secrets)?.read(target, old.id),
        undefined
      );
      assert.equal(
        desktopRollupProofs(generation, config, build, secrets)?.read("other-target", old.id),
        undefined
      );
      const missing = old.page + ".missing";
      renameSync(old.page, missing);
      await assert.rejects(offline(writer, cache, secrets), { code: "ENOENT" });
      renameSync(missing, old.page);
      const saved = readFileSync(old.page);
      writeFileSync(old.page, saved.subarray(1));
      await assert.rejects(offline(writer, cache, secrets));
      writeFileSync(old.page, saved);
      await writer.warmIncrementalPlanner();
      for (let i = 0; i < writes; i++)
        writer.write(db => db.prepare("UPDATE entries SET title=? WHERE id=1").run("append" + i));
      await planner.drain();
    } finally {
      controller.abort();
      writer.close();
    }

    // 整库页核验与变更页逆推缺一不可。仅比较序号、时钟、回执文件名不能证明原包未变。
    const continuity = (db: Database.Database, base: string) => {
      const evidence: ReplicaImageEvidence = {};
      const plan = prepareReplicaImage(
        host,
        db,
        scope,
        options.verificationScope(),
        "read",
        evidence
      );
      if (!plan?.hashes) return;
      const digest = readReplicaImageDigest(db, plan, () => undefined);
      const rewind = rewindPages(db, receipt, plan.hashes);
      if (!rewind || rewind.base !== base || plan.finish(digest) !== true) return;
      return evidence.resumedCommits;
    };
    const resumed = await connect();
    const db = resumed.driver.db;
    try {
      const stamp = resumed.driver.stamp();
      let controlState: ReturnType<typeof audit> | undefined;
      const old = await offline(resumed, cache, secrets);
      assert.equal(old.id, rollupId);
      if (writes === 3) {
        // 回执恢复会更新本机证明文件，普通路径的对照组单独保留一份。
        const control = join(directory, "control");
        cpSync(join(directory, "replica-verification"), join(control, "replica-verification"), {
          recursive: true,
        });
        const controlFile = join(directory, "control.db");
        copyFileSync(file, controlFile);
        const ordinary = await connect(false, {}, controlFile, control);
        try {
          trace.length = 0;
          await ordinary.prepareOpening(async () => undefined);
          assert(
            trace.some(e => e.reason === "receipt-resumed" && e.count === writes),
            JSON.stringify(trace)
          );
          assert.equal(replicaWork(ordinary.driver.db).decodedEvents, 0);
          controlState = audit(ordinary);
        } finally {
          ordinary.close();
        }
        for (const sql of [
          "UPDATE entries SET title='external' WHERE id=2",
          "UPDATE replica_events SET payload=x'00' WHERE sequence=1",
          "UPDATE replica_applications SET detail='{}' WHERE event_id='desktop#2'",
        ]) {
          const changed = join(directory, "external.db");
          copyFileSync(file, changed);
          const other = new Database(changed);
          try {
            assert.equal(other.prepare(sql).run().changes, 1);
            assert.equal(other.transaction(() => continuity(other, anchor))(), undefined, sql);
          } finally {
            other.close();
          }
        }
        for (const clock of [old.clock, old.clock + BigInt(writes) + 1n]) {
          const incoming = join(directory, "incoming-" + clock + ".db");
          copyFileSync(file, incoming);
          const receiver = await connect(false, {}, incoming);
          try {
            const remote = encodeReplicaEvent({
              ...config,
              protocol: 1,
              profile: receiver.profile.hash,
              id: "phone#1",
              actor: "phone",
              sequence: "1",
              clock: String(clock),
              dependencies: [],
              mutations: [
                {
                  kind: "update",
                  row: [...old.prefix.rows.values()][0].ref,
                  fields: { title: { kind: "values", values: [sqlValue("remote")] } },
                },
              ],
            });
            assert.equal(await receiver.receive(remote, 1), "known");
            assert.equal(continuity(receiver.driver.db, anchor), undefined);
            assert(receiver.backlog().waiting);
            receiver.reconcile();
            receiver.assertOriginalReplay();
            assert.equal(receiver.replayDiagnostics.events, 36);
          } finally {
            receiver.close();
          }
        }
      }
      assert.equal(continuity(db, "wrong-cut"), undefined);
      const commits = db.transaction(() => {
        assert.equal(stamp, resumed.driver.stamp());
        const verified = continuity(db, anchor);
        if (!verified) return;
        // 样本只含本机单事件写入。任何远端来源、分组或非连续后缀都不属于本实验。
        assert(
          !db
            .prepare(
              `SELECT 1 FROM replica_inbox WHERE status!='known'
              UNION ALL SELECT 1 FROM replica_publications
              UNION ALL SELECT 1 FROM replica_events WHERE actor<? OR actor>? LIMIT 1`
            )
            .get(config.actor, config.actor)
        );
        const tail = db
          .prepare(
            "SELECT sequence,lamport FROM replica_events WHERE actor=? AND sequence>? ORDER BY sequence"
          )
          .all(config.actor, old.prefix.applied.size) as {
          sequence: bigint;
          lamport: bigint;
        }[];
        assert.equal(tail.length, verified);
        let clock = old.clock;
        for (const [index, event] of tail.entries()) {
          assert.equal(event.sequence, BigInt(old.prefix.applied.size + index + 1));
          assert(event.lamport > clock);
          clock = event.lamport;
        }
        db.exec(
          `CREATE TEMP VIEW replica_events AS SELECT * FROM main.replica_events WHERE lamport>${old.clock}`
        );
        try {
          resumed.assertOriginalReplay(old.prefix);
        } finally {
          db.exec("DROP VIEW temp.replica_events");
        }
        return verified;
      })();
      const decoded = replicaWork(db).decodedEvents;
      if (writes === 3) {
        assert.equal(commits, writes);
        assert.equal(decoded, writes);
        assert.equal(resumed.replayDiagnostics.events, writes);
      } else {
        assert.equal(commits, undefined);
        assert.equal(decoded, 0);
      }
      const expected = audit(resumed);
      if (controlState) assert.deepEqual(expected, controlState);
      const appended = Array.from(
        { length: writes },
        (_, i) => config.actor + "#" + (old.prefix.applied.size + i + 1)
      );
      assert.deepEqual(expected.queue, [...outbox, ...appended].sort());
      resumed.assertOriginalReplay();
      assert.equal(resumed.replayDiagnostics.events, 32 + writes);
      assert.deepEqual(audit(resumed), expected);
      console.log(
        "CONTINUITY",
        JSON.stringify({
          history: old.prefix.applied.size,
          writes,
          cacheBytes: old.read,
          commits,
          decoded,
          full: resumed.replayDiagnostics.events,
        })
      );
    } finally {
      resumed.close();
    }
  }
);
