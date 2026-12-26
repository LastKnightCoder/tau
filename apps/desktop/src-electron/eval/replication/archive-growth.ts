import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { vi } from "vitest";
import { readReplicaArchive } from "@tau/database-replication/archive-coordinator";
import { HttpReplicaProvider } from "@tau/database-replication/http-provider";
import { AutomaticReplicaSync } from "@tau/database-replication/transport";
import { importReplicaRollup } from "@tau/database-replication/rollup-import";
import { readReplicaJoinSource } from "@tau/database-replication/rollup-join";
import { desktopReplicaArchive } from "../../main/modules/database-replication/rollup-process";
import { startLocalReplicaRelay } from "../../main/modules/database-replication/local-relay";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { peer, policies, schema } from "./fixture";

const size = (file: string) => (existsSync(file) ? statSync(file).size : 0);
function scratch(directory: string): number {
  return readdirSync(directory, { withFileTypes: true }).reduce((total, entry) => {
    const path = join(directory, entry.name);
    try {
      return total + (entry.isDirectory() ? scratch(path) : size(path));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return total;
      throw error;
    }
  }, 0);
}
function inspect(db: Database.Database) {
  assert.equal(db.pragma("integrity_check", { simple: true }), "ok");
  assert.deepEqual(db.pragma("foreign_key_check"), []);
  const pragma = (name: string) => Number(db.pragma(name, { simple: true }));
  const pageSize = pragma("page_size"),
    pages = pragma("page_count"),
    free = pragma("freelist_count");
  const rows = Object.fromEntries(
    (db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").pluck().all() as string[]).map(
      name => [
        name,
        Number(
          db
            .prepare('SELECT count(*) FROM "' + name.replaceAll('"', '""') + '"')
            .pluck()
            .get()
        ),
      ]
    )
  );
  const storage = db
    .prepare("SELECT name,sum(pgsize) AS bytes,sum(payload) AS payload FROM dbstat GROUP BY name")
    .safeIntegers(false)
    .all();
  assert(storage.length);
  return {
    file: size(db.name),
    wal: size(db.name + "-wal"),
    shm: size(db.name + "-shm"),
    pageSize,
    pages,
    free,
    live: (pages - free) * pageSize,
    rows,
    storage,
  };
}
function objects(db: Database.Database) {
  const groups: Record<string, { objects: number; bytes: number }> = {};
  for (const { name, bytes } of db
    .prepare("SELECT name,length(bytes) AS bytes FROM objects")
    .iterate() as Iterable<{ name: string; bytes: number }>) {
    const path = name.split("/").slice(2, -1);
    const label = path[0] === "peers" ? "peers" : path.join("/");
    const group = (groups[label] ??= { objects: 0, bytes: 0 });
    group.objects++;
    group.bytes += Number(bytes);
  }
  return {
    groups,
    totals: db.prepare("SELECT count(*) AS objects,sum(length(bytes)) AS bytes FROM objects").get(),
    controlBytes: db
      .prepare("SELECT sum(length(CAST(value AS blob))) FROM relay_meta")
      .pluck()
      .get(),
  };
}

// 计量真实不可变对象正文，HTTP 头、目录和控制命令另计，不把计时或体积写成单测阈值。
function metered(url: string, bearer: string, actor: string, token: string) {
  const provider = new HttpReplicaProvider(url, bearer, { archive: { actor, token } });
  const totals = {
    get: 0,
    readBytes: 0,
    put: 0,
    writeBytes: 0,
    archiveGet: 0,
    archiveRead: 0,
    archivePut: 0,
    archiveWrite: 0,
  };
  const get = provider.get.bind(provider),
    put = provider.putImmutable.bind(provider);
  provider.get = async name => {
    const bytes = await get(name);
    totals.get++;
    totals.readBytes += bytes?.length ?? 0;
    if (name.includes("/archive-v1/")) {
      totals.archiveGet++;
      totals.archiveRead += bytes?.length ?? 0;
    }
    return bytes;
  };
  provider.putImmutable = async (name, bytes) => {
    totals.put++;
    totals.writeBytes += bytes.length;
    if (name.includes("/archive-v1/")) {
      totals.archivePut++;
      totals.archiveWrite += bytes.length;
    }
    return put(name, bytes);
  };
  return { provider, totals };
}

export async function runArchiveGrowth({
  directory,
  backup,
}: {
  directory: string;
  backup: string;
}) {
  const batch = Number(process.env.TAU_ARCHIVE_GROWTH),
    rounds = Number(process.env.TAU_ARCHIVE_ROUNDS ?? 10);
  const churn = process.env.TAU_ARCHIVE_CHURN === "1";
  assert(
    Number.isSafeInteger(batch) &&
      batch > 0 &&
      !(churn && batch % 2) &&
      Number.isSafeInteger(rounds) &&
      rounds >= 2
  );
  const output = join(tmpdir(), "tau-archive-growth-" + randomUUID() + ".json");
  const temporary = join(directory, "scratch");
  mkdirSync(temporary);
  vi.stubEnv("TMPDIR", temporary);
  const now = Date.now.bind(Date);
  let shift = 0;
  const date = vi.spyOn(Date, "now").mockImplementation(() => now() + shift);
  const day = 86400000;
  const local = join(directory, "writer.db"),
    remote = join(directory, "relay.db"),
    old = join(directory, "previous.db");
  const options = { protocolEpoch: 1, compatibleReadEpochs: [] };
  const reopen = (file = local) => peer(undefined, file, "writer", { storeOptions: options });
  let writer = await peer(undefined, local, "writer", {
    storeOptions: options,
    initialize(db) {
      db.pragma("journal_mode=WAL");
      db.exec("INSERT INTO folders(title) VALUES('0000000000')");
    },
  });
  const { id: checkpoint, profile, source, epoch } = writer.checkpoint();
  const scope = { source, epoch, checkpoint, profile, schemaRevision: 1, protocolEpoch: 1 };
  const tokens = { writer: randomUUID(), reader: randomUUID() };
  const bootstrap = {
    database: remote,
    archive: { scope, members: ["writer"], since: now() - 31 * day, tokens },
  };
  let relay = await startLocalReplicaRelay(bootstrap);
  const audit = new Database(remote, { readonly: true });
  const report: {
    batch: number;
    rounds: number;
    churn: boolean;
    cycles: unknown[];
    final?: unknown;
  } = { batch, rounds, churn, cycles: [] };
  const save = () => writeFileSync(output, JSON.stringify(report));
  const title = () =>
    writer.driver.db.prepare("SELECT title FROM folders WHERE id=1").pluck().get();
  const expected = (n: number) => String(churn ? 0 : n).padStart(10, "0");
  const wait = { timeout: 300000, interval: 60 };
  let sync: AutomaticReplicaSync | undefined;
  let peak = { scratch: 0, wal: 0, remoteWal: 0, rss: 0 };
  const sample = () => {
    peak.scratch = Math.max(peak.scratch, scratch(temporary));
    peak.wal = Math.max(peak.wal, size(local + "-wal"));
    peak.remoteWal = Math.max(peak.remoteWal, size(remote + "-wal"));
    peak.rss = Math.max(peak.rss, process.memoryUsage.rss());
  };
  const sampling = setInterval(sample, 50);
  console.log("archive growth report", output);
  try {
    for (let round = 1; round <= rounds; round++) {
      shift += 31 * day;
      peak = { scratch: 0, wal: 0, remoteWal: 0, rss: 0 };
      const start = performance.now();
      const db = writer.driver.db;
      const update = db.prepare("UPDATE folders SET title=? WHERE id=1");
      for (let i = 1; i <= batch; i++) {
        writer.write(conn => {
          if (churn)
            conn.exec(
              i % 2
                ? "INSERT INTO folders(title) VALUES('scratch')"
                : "DELETE FROM folders WHERE title='scratch'"
            );
          else update.run(expected((round - 1) * batch + i));
        });
        if (i % 128 === 0) sample();
      }
      sample();
      const written = performance.now();
      assert.equal(writer.localSequence(), String(batch * round));
      assert.equal(title(), expected(batch * round));
      const before = inspect(db);
      const { provider, totals } = metered(relay.url, relay.token, "writer", tokens.writer);
      let staged: ReturnType<typeof objects> | undefined;
      const maintenance = desktopReplicaArchive(writer, provider, policies, 1, backup);
      const run = maintenance.resume,
        clean = maintenance.collect;
      let resumed = false,
        collected = false;
      assert(run && clean);
      maintenance.resume = async (state, context) => {
        staged = objects(audit);
        await run(state, context);
        resumed = true;
      };
      maintenance.collect = async (state, context) => {
        await clean(state, context);
        collected = true;
      };
      sync = new AutomaticReplicaSync(
        writer,
        provider,
        1,
        5000,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        "idle",
        maintenance
      );
      const transfer = performance.now();
      await sync.start();
      const synced = performance.now();
      const through = String(round * batch);
      await vi.waitFor(
        () => assert.equal(resumed && writer.archiveStart()?.covered.writer, through),
        wait
      );
      const installed = performance.now();
      await sync.flush();
      await vi.waitFor(() => assert.equal(collected && writer.archiveStart()?.cleaned, true), wait);
      const cleaned = performance.now();
      await sync.flush();
      await vi.waitFor(
        async () => assert.equal((await readReplicaArchive(provider, scope))?.reclaimed, true),
        wait
      );
      await sync.stop();
      sync = undefined;
      const reclaimed = performance.now();
      sample();
      const state = await readReplicaArchive(provider, scope);
      assert(state?.committed && state.covered.writer === through);
      assert.equal(writer.archiveStart()?.root, state.parent);
      const after = inspect(db);
      assert.equal(after.rows.folders, 1);
      assert.equal(after.rows.replica_events, 0);
      assert.equal(after.rows.replica_outbox, 0);
      const cloud = objects(audit);
      assert.equal(cloud.groups["data/epoch-1/events"]?.objects ?? 0, 0);
      const server = inspect(audit);
      if (round === 1) await db.backup(old);
      writer.close();
      writer = await reopen();
      writer.assertOriginalReplay();
      assert.equal(writer.replayDiagnostics.events, 0);
      assert.equal(writer.localSequence(), through);
      assert.equal(title(), expected(batch * round));
      const cycle = {
        round,
        through,
        peak,
        temporary: scratch(temporary),
        before,
        after,
        staged,
        cloud,
        server,
        totals,
        ms: {
          write: written - start,
          sync: synced - transfer,
          install: installed - synced,
          cleanup: cleaned - installed,
          reclaim: reclaimed - cleaned,
          total: performance.now() - start,
        },
      };
      report.cycles.push(cycle);
      save();
      console.log(
        "archive growth",
        JSON.stringify({
          round,
          through,
          live: after.live,
          frameHashes: after.rows.replica_rollup_frames,
          ids: after.rows.replica_identity,
          remote: cloud.totals,
          ms: cycle.ms,
        })
      );
    }
    await relay.close();
    relay = await startLocalReplicaRelay(bootstrap);
    const owner = relay;
    const { provider, totals } = metered(owner.url, owner.token, "reader", tokens.reader);
    const state = await readReplicaArchive(provider, scope);
    assert(state?.committed);
    const current = await readReplicaJoinSource(
      provider,
      {
        sourceId: source,
        epoch,
        profileHash: profile,
        schemaRevision: 1,
        actor: "reader",
        archive: { target: state.target, root: state.parent, checkpoint },
      },
      writer.profile,
      1,
      1
    );
    assert("rollup" in current);
    const driver = new ReplicaDriver({}, join(directory, "fresh.db"));
    driver.db.exec(schema);
    const fresh = await importReplicaRollup({
      driver,
      configuration: { source, epoch, actor: "reader" },
      rollup: current.rollup,
      schemaRevision: 1,
      policies,
      options,
    });
    try {
      fresh.assertOriginalReplay();
      assert.equal(fresh.replayDiagnostics.events, 0);
      assert.equal(fresh.peerPosition().applied.writer, String(batch * rounds));
      assert.equal(
        driver.db.prepare("SELECT title FROM folders WHERE id=1").pluck().get(),
        title()
      );
      const stale = await reopen(old);
      try {
        stale.assertOriginalReplay();
        assert.equal(stale.localSequence(), String(batch));
        stale.write(conn => conn.exec("UPDATE folders SET title='stale' WHERE id=1"));
        const rejected = new HttpReplicaProvider(owner.url, owner.token, {
          archive: { actor: "writer", token: tokens.writer },
        });
        const outdated = new AutomaticReplicaSync(stale, rejected, 1, 60000);
        try {
          await outdated
            .start()
            .catch(error => assert.match(String(error), /REPLICA_HTTP_400|REPLICA_ARCHIVE/));
        } finally {
          await outdated.stop();
        }
        assert.equal((await readReplicaArchive(provider, scope))?.parent, state.parent);
        assert.equal(objects(audit).groups["data/epoch-1/events"]?.objects ?? 0, 0);
        assert.equal(
          stale.driver.db.prepare("SELECT title FROM folders WHERE id=1").pluck().get(),
          "stale"
        );
        assert.equal(
          Number(stale.driver.db.prepare("SELECT count(*) FROM replica_outbox").pluck().get()),
          1
        );
        report.final = { fresh: inspect(driver.db), totals, oldBackup: inspect(stale.driver.db) };
        save();
      } finally {
        stale.close();
      }
    } finally {
      fresh.close();
    }
  } finally {
    clearInterval(sampling);
    await sync?.stop();
    audit.close();
    await relay.close();
    writer.close();
    date.mockRestore();
    vi.unstubAllEnvs();
  }
}
