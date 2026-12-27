import { encodeStoredKey } from "@tau/database-replication/stored-values";
// @vitest-environment node
import { createInitialNodeDocument } from "@tau/collaboration";
import { replaceReplicaActor } from "@tau/database-replication/actor-replacement";
import { rebindMainReplicaProfileActor } from "@tau/database-replication/main/profile-material";
import DocumentTaskIdentitiesTable from "../../main/modules/tables/document-task-identities";
import { ContentIdentityTable } from "@tau/database-replication/main/entity-identities";
import {
  admitReplicaHistoryGcPublication,
  deferReplicaHistoryGcApply,
  prepareReplicaHistoryGcApply,
} from "@tau/database-replication/main/history-gc-exchange";
import { historyReplicaProjection } from "@tau/database-replication/main/history-projection";
import { ReplicaRegistrations, replicaPairing } from "@tau/database-replication/registration";
import { publishReplicaResourceGcMark } from "@tau/database-replication/resource-gc-lifecycle";
import { bytesHash, libraryObjectRoot } from "@tau/database-replication/transport";
import { prepareContentContract } from "@tau/db-schema/content-contracts";
import { auditMainReplicationCatalog } from "@tau/db-schema/main-replication";
import {
  canonicalJson,
  encodeReplicaPeerRecord,
  type ReplicaPeerRecord,
  type ReplicaPeerWatermark,
  type TableDefinition,
  type TablePolicy,
} from "@tau/db-schema/replication";
import { libraryIdentityReplicationPolicy } from "@tau/db-schema/schema/main/11_content_contracts.replication.ts";
import MAIN_SQL from "@tau/db-schema/schema/main.sql?raw";
import METADATA_SQL from "@tau/db-schema/schema/main/54_replication.sql?raw";
import { rootPayload, STORAGE_PROTOCOL } from "@tau/db-schema/sync-protocol";
import Database from "better-sqlite3";
import { tmpdir } from "node:os";
import { ReplicaStore } from "@tau/database-replication/store";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { installDesktopBaseline } from "../../main/modules/database-replication/isolated-baseline";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { DatabaseReplicaNotice } from "../../../shared/database-reads";
import {
  noteValidationPolicies,
  validateNoteConnection,
} from "../../main/modules/database-replication/content-validation";
import { DesktopReplicaHost } from "../../main/modules/database-replication/host";
import { verifyRejoinPeers } from "../../main/modules/database-replication/rejoin";
import {
  LoopbackReplicaProvider,
  startLocalReplicaRelay,
} from "../../main/modules/database-replication/local-relay";
import {
  confirmDesktopReplicaActor,
  rejoinDesktopReplicaActor,
  requestDesktopReplicaRegistration,
  restoreDesktopReplicaRegistration,
} from "../../main/modules/database-replication/registration";
import { historyGcPolicies, historyGcSql, seedHistoryGc } from "./history-gc-fixture";
vi.mock("electron");
vi.mock("../../main/modules/video-note-index-queue");

const databases: Database.Database[] = [],
  hosts: DesktopReplicaHost[] = [],
  relays: Awaited<ReturnType<typeof startLocalReplicaRelay>>[] = [];
// 实际正文组合的冷模块转换属于集成夹具准备，业务阶段仍由宿主自动装配。
beforeAll(async () => {
  await import("../../main/modules/database-replication/main-storage");
});
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close("data.db");
  for (const relay of relays.splice(0)) await relay.close();
  for (const db of databases.splice(0)) if (db.open) db.close();
});
function database() {
  const db = new Database(":memory:");
  db.exec(MAIN_SQL);
  databases.push(db);
  return db;
}

it.each(["旧协议试算后执行", "空闲自动完成", "自动发起端中止", "自动参与端中止"] as const)(
  "宿主历史整理，%s，两端保留元信息且重开不重发",
  async outcome => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(Date.UTC(2026, 11, 25, 12));
    const { defaultReplicaSyncConfiguration } = await import("@tau/database-replication/schedule");
    const relay = await startLocalReplicaRelay({ database: ":memory:" });
    relays.push(relay);
    const source = new Database(":memory:"),
      target = new Database(":memory:"),
      left = new DesktopReplicaHost(() => undefined),
      right = new DesktopReplicaHost(() => undefined),
      output = resolve("../../output/replica-business/host-history-collection", randomUUID());
    databases.push(source, target);
    hosts.push(left, right);
    mkdirSync(output, { recursive: true });
    source.exec(historyGcSql + METADATA_SQL);
    target.exec(historyGcSql + METADATA_SQL);
    const probes = new Map<string, DesktopReplicaHost>();
    const states = seedHistoryGc(source),
      id = (key: string) => canonicalJson(["document", key]);
    for (const [host, actor, join] of [
      [left, "a", false],
      [right, "b", true],
    ] as const)
      host.register("data.db", {
        configuration: { source: "host-history", epoch: "epoch", actor },
        schemaRevision: 52,
        join,
        schedule: {
          read: async () => ({ ...defaultReplicaSyncConfiguration, pollIntervalMs: 60_000 }),
          write: async config => config,
        },
        provider: async () => {
          const provider = new LoopbackReplicaProvider(relay.url, relay.token);
          return {
            get: provider.get.bind(provider),
            list: provider.list.bind(provider),
            async putImmutable(name, bytes) {
              await provider.putImmutable(name, bytes);
              if (name.includes("/facts/gc/probes/")) probes.set(bytesHash(bytes), host);
            },
          };
        },
        policies: () => historyGcPolicies,
        storeOptions: {
          protocolEpoch: 1,
          projector: historyReplicaProjection,
          admitMaintenancePublication: admitReplicaHistoryGcPublication,
          prepareApply: prepareReplicaHistoryGcApply,
          deferApply: deferReplicaHistoryGcApply,
          localRoots: {
            read: () => ({ complete: true, roots: [] }),
            facts: () => ({ complete: true, identities: [] }),
          },
          publicationPolicy: () => ({ scopes: () => ["history"], ready: () => true }),
        },
      });
    try {
      const a = await left.open("data.db", source, {
        databaseName: "data.db",
        connectionId: "history-left",
      });
      a.transaction(() => {
        for (const key of ["v0", "v1", "v2", "unused"])
          a.prepare("INSERT INTO content_history_retirements VALUES(?,'document',?)").run(
            id(key),
            key
          );
      })();
      await left.start("data.db");
      const b = await right.open("data.db", target, {
        databaseName: "data.db",
        connectionId: "history-right",
      });
      await right.start("data.db");
      const round = async () => {
        vi.setSystemTime(Date.now() + 20000);
        await left.syncNow("data.db");
        await right.syncNow("data.db");
      };
      for (let at = 0; at < 3; at++) await round();
      const metadata = source
        .prepare("SELECT id,metadata FROM content_history_versions ORDER BY id")
        .all();
      const bodies = (db: Database.Database) =>
        db.prepare("SELECT id,state FROM content_history_versions ORDER BY id").all();
      const original = bodies(source);
      const pair = [left, right];
      const idlePoll = async (active: DesktopReplicaHost[]) => {
        const since = Date.now();
        await vi.advanceTimersByTimeAsync(60_000);
        await vi.waitFor(() => {
          for (const host of active) {
            const status = host.status("data.db");
            expect(status.phase).toBe("idle");
            expect(status.recentRounds?.filter(item => item.finishedAt > since)).toContainEqual(
              expect.objectContaining({ trigger: "poll", outcome: "no-change" })
            );
          }
        });
      };
      // 两个相邻的轮值时段覆盖两端，不依赖哪台电脑先轮到。
      const rotation = async (active = pair) => {
        const first = Date.now();
        await idlePoll(active);
        vi.setSystemTime(first + 17 * 60_000);
        await idlePoll(active);
      };
      expect(probes.size).toBe(0);
      const legacy = outcome === "旧协议试算后执行";
      if (legacy) {
        await right.pause("data.db");
        const trial = await left.beginCollection("data.db", {
          action: "dry-run",
          target: "history",
        });
        const status = () =>
          left.status("data.db").historyCollection?.plans.find(plan => plan.id === trial.id);
        await rotation([left]);
        expect(status()).toMatchObject({ mode: "dry-run", phase: "waiting" });
        expect([...probes.keys()]).toEqual([trial.id]);
        await right.start("data.db");
        for (let at = 0; at < 8 && status()?.phase !== "dry-run"; at++) await round();
        expect(status()).toMatchObject({ phase: "dry-run", entries: 3 });
        for (const db of [source, target]) {
          expect(bodies(db)).toEqual(original);
          expect(
            Number(db.prepare("SELECT count(*) FROM replica_resource_gc_fences").pluck().get())
          ).toBe(0);
        }
        expect([...probes.keys()]).toEqual([trial.id]);
        probes.clear();
        const execute = await left.beginCollection("data.db", {
          action: "execute",
          id: trial.id,
          target: "history",
        });
        expect([...probes.keys()]).toEqual([execute.id]);
      } else {
        await rotation();
        await vi.waitFor(() => expect(probes.size).toBe(1));
      }
      const [[probeId, issuer]] = [...probes];
      const participant = issuer === left ? right : left;
      const progress = (host: DesktopReplicaHost) =>
        host.status("data.db").historyCollection?.plans.find(plan => plan.id === probeId);
      vi.setSystemTime(Date.now() + 20_000);
      await participant.syncNow("data.db");
      for (const host of pair)
        expect(progress(host)).toMatchObject({
          mode: "execute",
          entries: 3,
          phase: expect.stringMatching(/^(waiting|quarantine)$/),
        });
      for (const db of [source, target]) {
        expect(
          db
            .prepare("SELECT count(*) FROM content_history_versions WHERE state IS NULL")
            .safeIntegers(false)
            .pluck()
            .get()
        ).toBe(0);
      }
      const complete = legacy || outcome === "空闲自动完成";
      if (!complete) {
        const cancelling = outcome === "自动发起端中止" ? issuer : participant;
        await cancelling.cancelCollection("data.db", probeId, undefined, "history");
        expect(progress(cancelling)?.phase).toBe("aborted");
      }
      const terminal = complete ? "done" : "aborted";
      for (let at = 0; at < 12 && pair.some(host => progress(host)?.phase !== terminal); at++)
        await round();
      for (const [at, host, db] of [
        [0, left, source],
        [1, right, target],
      ] as const) {
        expect(progress(host)).toMatchObject({ phase: terminal, entries: 3 });
        expect(
          db
            .prepare(
              "SELECT version_key FROM content_history_versions WHERE state IS NULL ORDER BY version_key"
            )
            .pluck()
            .all()
        ).toEqual(complete ? ["unused", "v0", "v1"] : []);
        if (!complete) expect(bodies(db)).toEqual(original);
        expect(
          db.prepare("SELECT id,metadata FROM content_history_versions ORDER BY id").all()
        ).toEqual(metadata);
        expect(
          db
            .prepare(
              "SELECT 1 FROM replica_resource_gc_fences f LEFT JOIN replica_resource_gc_releases r USING(plan_hash) WHERE r.phase IS NULL OR r.phase='observed'"
            )
            .get()
        ).toBeUndefined();
        expect(host.attached("data.db", at ? b : a)).toBe(true);
        writeFileSync(join(output, `final-${at}.db`), db.serialize());
      }
      const reopened: Database.Database[] = [];
      for (const [host, db, connectionId] of [
        [left, source, "restart-left"],
        [right, target, "restart-right"],
      ] as const) {
        const bytes = db.serialize();
        await host.close("data.db");
        const next = new Database(bytes);
        databases.push(next);
        reopened.push(next);
        await host.open("data.db", next, { databaseName: "data.db", connectionId });
        await host.start("data.db");
      }
      await round();
      vi.setSystemTime(Date.now() + 24 * 60 * 60_000);
      await rotation();
      await round();
      expect([...probes.keys()]).toEqual([probeId]);
      for (const host of pair) expect(progress(host)?.phase).toBe(terminal);
      if (!complete) for (const db of reopened) expect(bodies(db)).toEqual(original);
      writeFileSync(
        join(output, "host.json"),
        JSON.stringify({
          probeId,
          outcome,
          states: states.map(state => Buffer.from(state).toString("hex")),
          left: left.status("data.db"),
          right: right.status("data.db"),
        })
      );
      console.info("[host-history-collection]", output);
    } finally {
      await left.close("data.db");
      await right.close("data.db");
      vi.useRealTimers();
    }
  }
);
const policies = (catalog: readonly TableDefinition[]): Record<string, TablePolicy> =>
  Object.fromEntries(
    catalog.map(table => [table.name, table.name === "home_panel_layout" ? {} : { scope: "local" }])
  );

it("正式宿主参与期间保留原连接与本机输入，原片补到新路径后才释放，关闭撤销迟到租约", async () => {
  const relay = await startLocalReplicaRelay({ database: ":memory:" });
  relays.push(relay);
  const source = database(),
    host = new DesktopReplicaHost(() => undefined);
  hosts.push(host);
  const bytes = Uint8Array.of(0, 255, 128),
    hash = bytesHash(bytes);
  const manifest = {
    format: STORAGE_PROTOCOL.format,
    version: STORAGE_PROTOCOL.version,
    name: "resource",
    size: bytes.length,
    chunks: [{ size: bytes.length, sha256: hash }],
    rootHash: "",
  };
  manifest.rootHash = bytesHash(rootPayload(manifest));
  source
    .prepare("INSERT INTO resource_blobs VALUES(?,?)")
    .run(manifest.rootHash, canonicalJson(manifest));
  source.exec(
    "CREATE TABLE gc_holders(id TEXT PRIMARY KEY NOT NULL,blob_id TEXT NOT NULL REFERENCES resource_blobs(id))"
  );
  const provider = new LoopbackReplicaProvider(relay.url, relay.token),
    directory = resolve("../../output/replica-business/host-resource-participation", randomUUID());
  mkdirSync(directory, { recursive: true });
  const preparation: { wait?: Promise<void> } = {};
  host.register("data.db", {
    configuration: { source: "host-control", epoch: "epoch", actor: "a" },
    schemaRevision: 52,
    join: false,
    provider: async () => provider,
    resourceDirectory: directory,
    storeOptions: { protocolEpoch: 1, localRoots: { read: () => ({ complete: true, roots: [] }) } },
    prepareRetention: () => preparation.wait ?? Promise.resolve(),
    policies(catalog) {
      const audit = auditMainReplicationCatalog(catalog);
      return Object.fromEntries(
        catalog.map(table => [
          table.name,
          table.name === "resource_blobs"
            ? audit.policies[table.name]!
            : table.name === "gc_holders"
              ? { identity: "natural" as const }
              : { scope: "local" as const },
        ])
      );
    },
  });
  const connection = await host.open("data.db", source, {
      databaseName: "data.db",
      connectionId: "control",
    }),
    roots = await host.retentionRoots("data.db", "resource_blobs"),
    state = source.prepare("SELECT profile_hash,checkpoint FROM replica_state").get() as {
      profile_hash: string;
      checkpoint: Buffer;
    },
    scope = {
      source: "host-control",
      epoch: "epoch",
      profile: state.profile_hash,
      checkpoint: JSON.parse(state.checkpoint.toString()).id,
      protocolEpoch: 1,
      schemaRevision: 52,
    },
    name = `${libraryObjectRoot(scope.source, scope.epoch)}resources/chunks/${hash}.bin`,
    plan = Buffer.from(
      canonicalJson({
        format: "tau-replica-resource-gc",
        version: 1,
        kind: "mark",
        nonce: randomUUID(),
        scope,
        horizon: {},
        participants: [{ actor: "a", roots: roots.digest }],
        objects: [{ name, sha256: hash, declaredBytes: bytes.length }],
      })
    );
  expect(roots.blockers).toEqual([]);
  expect(
    (await host.resourceGcParticipation("data.db", { action: "inspect", plan })).inspection
  ).toMatchObject({ ready: true, initial: true, resources: [] });
  expect(
    (await host.resourceGcParticipation("data.db", { action: "hold", plan })).transition
  ).toMatchObject({ applied: true, held: true });
  connection.prepare("INSERT INTO gc_holders VALUES('input',?)").run(manifest.rootHash);
  const inspected = await host.resourceGcParticipation("data.db", { action: "inspect", plan });
  expect(inspected.inspection.resources).toHaveLength(1);
  expect(source.open).toBe(true);
  await publishReplicaResourceGcMark(provider, scope, plan, () => undefined);
  expect(await host.prepareGcRelease("data.db", inspected.inspection, () => undefined)).toBe(false);
  await provider.putImmutable(name, bytes);
  expect(await host.prepareGcRelease("data.db", inspected.inspection, () => undefined)).toBe(true);
  expect(await provider.get(inspected.inspection.resources[0]!.name)).toEqual(bytes);
  expect(
    (
      await host.resourceGcParticipation("data.db", {
        action: "release",
        plan,
        verified: {
          roots: inspected.inspection.roots,
          resources: inspected.inspection.resourcesDigest,
        },
      })
    ).transition
  ).toMatchObject({ applied: true, held: false });
  expect(connection.prepare("SELECT blob_id FROM gc_holders WHERE id='input'").pluck().get()).toBe(
    manifest.rootHash
  );
  let release!: () => void;
  preparation.wait = new Promise<void>(resolve => {
    release = resolve;
  });
  const pending = host.resourceGcParticipation("data.db", { action: "inspect", plan });
  await host.close("data.db");
  release();
  await expect(pending).rejects.toThrow("REPLICA_CLOSED");
});

it("正式宿主接管原连接，普通业务写入自动传输，接收通知携带稳定连接身份", async () => {
  const relay = await startLocalReplicaRelay({ database: ":memory:" });
  relays.push(relay);
  const source = database(),
    target = database(),
    notices: DatabaseReplicaNotice[] = [];
  const left = new DesktopReplicaHost(() => undefined),
    right = new DesktopReplicaHost(notice => notices.push(notice));
  hosts.push(left, right);
  for (const [host, actor, join] of [
    [left, "a", false],
    [right, "b", true],
  ] as const)
    host.register("data.db", {
      configuration: { source: "host", epoch: "epoch", actor },
      schemaRevision: 1,
      join,
      provider: async () => new LoopbackReplicaProvider(relay.url, relay.token),
      policies,
    });
  const a = await left.open("data.db", source, { databaseName: "data.db", connectionId: "left" });
  await left.start("data.db");
  const b = await right.open("data.db", target, { databaseName: "data.db", connectionId: "right" });
  await right.start("data.db");
  a.prepare("INSERT INTO home_panel_layout VALUES('replica',0,0,1)").run();
  await vi.waitFor(() =>
    expect(b.prepare("SELECT panel_id FROM home_panel_layout").pluck().get()).toBe("replica")
  );
  expect(
    notices.some(
      notice =>
        notice.databaseName === "data.db" &&
        notice.connectionId === "right" &&
        notice.tables.includes("home_panel_layout")
    )
  ).toBe(true);
  expect(source.open && target.open).toBe(true);
  await left.close("data.db");
  expect(source.open).toBe(false);
});

it("重配只允许配对码指定的正式归档以同一设备的后继水位替代已回收的旧水位", () => {
  const db = new Database(":memory:").defaultSafeIntegers();
  databases.push(db);
  db.exec(METADATA_SQL);
  db.exec(`ATTACH DATABASE ':memory:' AS rejoining;
    CREATE TABLE rejoining.replica_state AS SELECT * FROM main.replica_state;
    CREATE TABLE rejoining.replica_peer_records AS SELECT * FROM main.replica_peer_records;`);
  const pin = { root: "a".repeat(64), target: "b".repeat(64), checkpoint: "cloud" };
  const base = {
    format: "tau-replica-peer",
    version: 1,
    source: "source",
    epoch: "epoch",
    issuer: "phone",
    actor: "phone",
    sequence: "9",
    updatedAt: 1,
  } as const;
  const old: ReplicaPeerWatermark = {
    ...base,
    kind: "watermark",
    protocolEpoch: 1,
    schemaRevision: 1,
    profile: "c".repeat(64),
    checkpoint: pin.checkpoint,
    applied: { phone: "4", desktop: "2" },
    settled: true,
    name: "phone",
  };
  const next = { ...old, sequence: "10", applied: { phone: "5", desktop: "2" } };
  const checkpoint = Buffer.from(canonicalJson({ id: pin.checkpoint }));
  const archived = Buffer.from(
    canonicalJson({
      id: pin.checkpoint,
      archive: { root: pin.root, target: pin.target, clock: "7", covered: next.applied },
    })
  );
  db.prepare(
    "INSERT INTO main.replica_state VALUES('main','source','epoch',?,'removed',0,1,0,?,?)"
  ).run(old.profile, checkpoint, Buffer.from("replica-rows-v3"));
  db.prepare(
    "INSERT INTO rejoining.replica_state VALUES('main','source','epoch',?,'fresh',0,1,0,?,?)"
  ).run(old.profile, archived, Buffer.from("replica-rows-v3-archive-v1"));
  const add = (schema: "main" | "rejoining", record: ReplicaPeerRecord) => {
    const bytes = encodeReplicaPeerRecord(record);
    db.prepare(`INSERT INTO ${schema}.replica_peer_records VALUES(?,?,'known',?,?,?,?,1)`).run(
      bytesHash(bytes),
      Buffer.from(bytes),
      record.actor,
      record.issuer,
      BigInt(record.sequence),
      record.kind
    );
  };
  const verify = () => verifyRejoinPeers(db, pin);
  add("main", old);
  add("rejoining", next);
  expect(verify).not.toThrow();
  expect(() => verifyRejoinPeers(db)).toThrow();
  for (const invalid of [
    { root: "d".repeat(64) },
    { target: "e".repeat(64) },
    { checkpoint: "other" },
  ])
    expect(() => verifyRejoinPeers(db, { ...pin, ...invalid })).toThrow();
  db.exec("UPDATE rejoining.replica_state SET materialized=CAST('replica-rows-v3' AS BLOB)");
  expect(verify).toThrow();
  db.exec(
    "UPDATE rejoining.replica_state SET materialized=CAST('replica-rows-v3-archive-v1' AS BLOB)"
  );
  for (const change of [
    { actor: "other", issuer: "other" },
    { epoch: "different" },
    { source: "different" },
    { checkpoint: "other" },
    { protocolEpoch: 2 },
    { sequence: "9" },
    { sequence: "8" },
    { settled: false },
    { applied: { phone: "6", desktop: "1" } },
  ]) {
    db.exec("DELETE FROM rejoining.replica_peer_records");
    add("rejoining", { ...next, ...change });
    expect(verify, JSON.stringify(change)).toThrow();
  }
  db.exec("DELETE FROM rejoining.replica_peer_records");
  add("rejoining", next);
  // 已回收的旧水位由上次结清记录证明，设备退役前的未结清报告不能抹去这份证明。
  add("rejoining", { ...next, sequence: "11", settled: false });
  expect(verify).not.toThrow();
  add("main", { ...old, updatedAt: 2 });
  expect(verify).toThrow();
  db.exec("DELETE FROM main.replica_peer_records");
  add("main", { ...base, kind: "retirement", actor: "removed" });
  expect(verify).toThrow();
});

it("退役来源重新配对仅保留云端已确认数据，取消和后写保全原库，登记丢回执不重复安装", async () => {
  const relay = await startLocalReplicaRelay({ database: ":memory:" });
  relays.push(relay);
  const directory = resolve("../../output/replica-business/actor-rejoin-desktop", randomUUID());
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const source = new Database(join(directory, "data.db")),
    target = database(),
    values = new Map<string, string>();
  source.exec(MAIN_SQL);
  databases.push(source);
  const sessionDir = join(directory, "sessions", "data");
  const sessionFile = join(sessionDir, "session.jsonl");
  const backup = join(directory, "backup", "session.jsonl");
  const offlineSession =
    '{"type":"session","version":3,"id":"offline","cwd":"local","timestamp":"2026-12-03T00:00:00Z"}\n';
  mkdirSync(sessionDir, { recursive: true });
  mkdirSync(join(directory, "backup"), { recursive: true });
  writeFileSync(sessionFile, offlineSession);
  writeFileSync(backup, offlineSession);
  for (const db of [source, target])
    db.exec(
      "PRAGMA foreign_keys=ON;CREATE TABLE guard_parent(id INTEGER PRIMARY KEY);CREATE TABLE guard_child(id INTEGER REFERENCES guard_parent(id) DEFERRABLE INITIALLY DEFERRED)"
    );
  ContentIdentityTable.establishBaseline(source);
  const peerPolicies = (catalog: readonly TableDefinition[]) => ({
    ...policies(catalog),
    library_identity: libraryIdentityReplicationPolicy,
  });
  const uploads: string[] = [];
  let onRead: (() => void) | undefined;
  const connect = async () => {
    const provider = new LoopbackReplicaProvider(relay.url, relay.token);
    return {
      get: async (name: string) => {
        const trigger = onRead;
        onRead = undefined;
        trigger?.();
        return provider.get(name);
      },
      list: provider.list.bind(provider),
      putImmutable: async (name: string, bytes: Uint8Array) => {
        uploads.push(name);
        await provider.putImmutable(name, bytes);
      },
    };
  };
  let lose = false;
  const registrations = new ReplicaRegistrations({
    read: async key => values.get(key),
    async compare(key, expected, next) {
      if (values.get(key) !== expected) return false;
      values.set(key, next);
      if (
        lose &&
        JSON.parse(next).format === "tau-replica-registration" &&
        JSON.parse(next).actor !== original.actor
      ) {
        lose = false;
        throw new Error("lost actor registration acknowledgement");
      }
      return true;
    },
  });
  let registration = await requestDesktopReplicaRegistration({
    database: source,
    generation: "rejoin",
    locationId: "rejoin-location",
    registrations,
    enrollment: { initialization: "create", providerId: "bytes" },
    policies: peerPolicies,
    check: () => undefined,
  });
  registration = await registrations.update(registration, { phase: "active" });
  const original = registration;
  const left = new DesktopReplicaHost(() => undefined),
    right = new DesktopReplicaHost(() => undefined);
  hosts.push(left, right);
  const config = {
    source: registration.sourceId,
    epoch: registration.epoch,
    actor: registration.actor,
  };
  left.register("data.db", {
    configuration: config,
    schemaRevision: registration.schemaRevision,
    join: false,
    policies: peerPolicies,
    storeOptions: { protocolEpoch: 1, compatibleReadEpochs: [] },
    provider: connect,
    enabled: async () => (await registrations.read(original))!.enabled,
    async rejoin(store, check, download) {
      registration = await rejoinDesktopReplicaActor(
        { registrations, generation: "rejoin" },
        registration,
        store,
        check,
        download
      );
    },
  });
  const connection = { databaseName: "data.db", connectionId: "rejoin-source" };
  const a = await left.open("data.db", source, connection);
  source
    .prepare("INSERT INTO schema_meta(key,value,updated_at)VALUES('replica:profile-path',?,0)")
    .run(
      canonicalJson({
        version: 1,
        sourceId: registration.sourceId,
        generation: registration.generation,
        epoch: registration.epoch,
        actor: registration.actor,
        steps: [{ schemaRevision: registration.schemaRevision, profile: registration.profileHash }],
      })
    );
  const pathBefore = JSON.parse(
    source
      .prepare("SELECT value FROM schema_meta WHERE key='replica:profile-path'")
      .pluck()
      .get() as string
  );
  DocumentTaskIdentitiesTable.prepare(source);
  const previousProjection = DocumentTaskIdentitiesTable.requireReady(source);
  const insert = a.prepare("INSERT INTO home_panel_layout VALUES(?,0,0,1)");
  await left.start("data.db");
  right.register("data.db", {
    configuration: { ...config, actor: "other" },
    schemaRevision: registration.schemaRevision,
    join: true,
    policies: peerPolicies,
    storeOptions: { protocolEpoch: 1, compatibleReadEpochs: [] },
    provider: async () => new LoopbackReplicaProvider(relay.url, relay.token),
  });
  const b = await right.open("data.db", target, {
    databaseName: "data.db",
    connectionId: "rejoin-target",
  });
  await right.start("data.db");
  await left.start("data.db");
  insert.run("shared");
  await left.syncNow("data.db");
  await right.syncNow("data.db");
  await left.pause("data.db");
  uploads.length = 0;
  insert.run("offline-original");

  await right.retireDevice("data.db", config.actor);
  await expect(left.syncNow("data.db")).rejects.toThrow("REPLICA_DEVICE_RETIRED");
  await expect(left.start("data.db")).rejects.toThrow("REPLICA_DEVICE_RETIRED");
  expect(left.status("data.db").error).toContain("REPLICA_DEVICE_RETIRED");
  const pair = (code = replicaPairing(original)) => left.rejoin("data.db", code, () => undefined);
  await expect(pair(replicaPairing({ ...original, epoch: "another" }))).rejects.toThrow(
    "REPLICA_PAIRING_MISMATCH"
  );
  expect(await registrations.actorReplacement(original)).toBeUndefined();
  b.prepare("INSERT INTO home_panel_layout VALUES('tail',1,0,2)").run();
  await right.syncNow("data.db");
  const panels = (db: Database.Database) =>
    db.prepare("SELECT panel_id FROM home_panel_layout ORDER BY panel_id").pluck().all();
  expect(panels(target)).toEqual(["shared", "tail"]);
  let cancelled = false;
  onRead = () => {
    cancelled = true;
  };
  await expect(
    left.rejoin("data.db", replicaPairing(original), () => {
      if (cancelled) throw new DOMException("cancelled", "AbortError");
    })
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(panels(source)).toEqual(["offline-original", "shared"]);
  expect(readFileSync(sessionFile, "utf8")).toBe(offlineSession);
  const updated =
    offlineSession +
    '{"type":"message","id":"edit","parentId":null,"timestamp":"2026-12-03T00:00:01Z","message":{"role":"user","content":"local"}}\n';
  onRead = () => writeFileSync(sessionFile, updated);
  await expect(pair()).rejects.toThrow("REPLICA_PLAN_STALE");
  expect(readFileSync(sessionFile, "utf8")).toBe(updated);
  onRead = () => insert.run("during-download");
  await expect(pair()).rejects.toThrow("REPLICA_PLAN_STALE");
  expect(panels(source)).toEqual(["during-download", "offline-original", "shared"]);
  const packet = source.prepare("SELECT id,payload FROM replica_events ORDER BY id").all();
  source.exec(
    "CREATE TEMP TRIGGER fail_actor AFTER INSERT ON schema_meta WHEN NEW.key='replica:rejoin' BEGIN INSERT INTO guard_child VALUES(404);END"
  );
  await expect(pair()).rejects.toThrow(/FOREIGN KEY/i);
  expect(
    JSON.parse(
      source
        .prepare("SELECT value FROM schema_meta WHERE key='replica:profile-path'")
        .pluck()
        .get() as string
    )
  ).toEqual(pathBefore);
  expect(source.prepare("SELECT actor_id FROM replica_state").pluck().get()).toBe(original.actor);
  expect(source.prepare("SELECT id,payload FROM replica_events ORDER BY id").all()).toEqual(packet);
  source.exec("DROP TRIGGER fail_actor");
  expect(readFileSync(sessionFile, "utf8")).toBe(updated);
  expect(uploads).toEqual([]);
  // 旧版已原地换身份时，原库没有新库安装凭据，重开对齐登记也不能解除停推。
  await source.backup(join(directory, "legacy.db"));
  const legacy = new Database(join(directory, "legacy.db"));
  databases.push(legacy);
  const reopenRegistration = () => {
    const saved = new Map(values);
    return new ReplicaRegistrations({
      read: async key => saved.get(key),
      compare: async (key, expected, value) => {
        if (saved.get(key) !== expected) return false;
        saved.set(key, value);
        return true;
      },
    });
  };
  const legacyRegistrations = reopenRegistration();
  const intent = await legacyRegistrations.actorReplacement(original);
  if (!intent) throw new Error("缺少退役意图");
  replaceReplicaActor(
    { db: legacy, stamp: () => "before" },
    { ...config, profile: original.profileHash, generation: original.generation, protocolEpoch: 1 },
    {
      intent,
      expected: "before",
      rebind: db => rebindMainReplicaProfileActor(db, original, intent.actor),
    }
  );
  await confirmDesktopReplicaActor({
    database: legacy,
    generation: original.generation,
    registrations: legacyRegistrations,
  });
  expect((await legacyRegistrations.read(original))?.actor).toBe(intent.actor);
  expect(await legacyRegistrations.actorReplacement(original)).toEqual(intent);
  expect(legacy.prepare("SELECT id,payload FROM replica_events ORDER BY id").all()).toEqual(packet);
  lose = true;
  await expect(pair()).rejects.toThrow("lost actor registration acknowledgement");
  expect(await registrations.actorReplacement(original)).toMatchObject({
    phase: "pending",
    previousActor: original.actor,
  });
  expect(uploads).toEqual([]);
  expect(panels(source)).toEqual(["shared", "tail"]);
  expect(existsSync(sessionFile)).toBe(false);
  expect(readFileSync(backup, "utf8")).toBe(offlineSession);
  insert.run("before-registration");
  expect(panels(source)).toEqual(["before-registration", "shared", "tail"]);
  expect(uploads).toEqual([]);
  const installed = source.prepare("SELECT id,payload FROM replica_events ORDER BY id").all();
  await source.backup(join(directory, "reopened.db"));
  const reopened = new Database(join(directory, "reopened.db"));
  databases.push(reopened);
  const reopenedRegistrations = reopenRegistration();
  await confirmDesktopReplicaActor({
    database: reopened,
    generation: original.generation,
    registrations: reopenedRegistrations,
  });
  expect(await reopenedRegistrations.actorReplacement(original)).toBeUndefined();
  expect((await reopenedRegistrations.read(original))?.actor).toBe(
    reopened.prepare("SELECT actor_id FROM replica_state").pluck().get()
  );
  expect(reopened.prepare("SELECT id,payload FROM replica_events ORDER BY id").all()).toEqual(
    installed
  );
  await pair();
  expect(registration.actor).not.toBe(original.actor);
  expect(await registrations.actorReplacement(original)).toBeUndefined();
  expect(
    JSON.parse(
      source
        .prepare("SELECT value FROM schema_meta WHERE key='replica:profile-path'")
        .pluck()
        .get() as string
    )
  ).toEqual({ ...pathBefore, actor: registration.actor });
  expect(source.prepare("SELECT id,payload FROM replica_events ORDER BY id").all()).toEqual(
    installed
  );
  expect(panels(source)).toEqual(["before-registration", "shared", "tail"]);
  insert.run("after-rejoin");
  await left.syncNow("data.db");
  await right.syncNow("data.db");
  expect(panels(target)).toEqual(["after-rejoin", "before-registration", "shared", "tail"]);
  expect(panels(source)).toEqual(panels(target));
  const actors = (db: Database.Database) =>
    db
      .prepare("SELECT actor,sequence FROM replica_events ORDER BY lamport")
      .safeIntegers(true)
      .all();
  expect(actors(source)).toEqual([
    { actor: original.actor, sequence: 1n },
    { actor: "other", sequence: 1n },
    { actor: registration.actor, sequence: 1n },
    { actor: registration.actor, sequence: 2n },
  ]);
  expect(actors(target)).toEqual(actors(source));
  expect(left.attached("data.db", a)).toBe(true);
  expect(source.open).toBe(true);
  expect(DocumentTaskIdentitiesTable.prepare(source)).toBe(true);
  expect(DocumentTaskIdentitiesTable.requireReady(source)).not.toBe(previousProjection);
  for (const [domain, column, action] of [
    ["data_change", "operation", "upsert"],
    ["plugin_event", "action", "updated"],
  ]) {
    source.exec(`UPDATE ${domain}_state SET retention=1 WHERE id='main'`);
    const log = source.prepare(
      `INSERT INTO ${domain}_log(domain,entity_id,${column}) VALUES('content',?,?)`
    );
    log.run("first", action);
    log.run("second", action);
    expect(source.prepare(`SELECT entity_id FROM ${domain}_log`).pluck().all()).toEqual(["second"]);
  }

  writeFileSync(join(directory, "source.sqlite"), source.serialize());
  writeFileSync(join(directory, "receiver.sqlite"), target.serialize());
  writeFileSync(
    join(directory, "scope.json"),
    JSON.stringify({
      previousActor: original.actor,
      actor: registration.actor,
      source: registration.sourceId,
      generation: registration.generation,
      epoch: registration.epoch,
    })
  );
  console.info("[actor-rejoin-desktop]", directory);
});

it("普通主库未通过范围门禁时不创建提供方，不登记复制状态或替换连接", async () => {
  const db = database(),
    host = new DesktopReplicaHost(() => undefined);
  hosts.push(host);
  const connection = { databaseName: "data.db", connectionId: "original" };
  const ordinary = await host.open("data.db", db, connection);
  db.exec("CREATE TABLE unclassified_probe(id INTEGER PRIMARY KEY)");
  const originalStatement = ordinary.prepare("INSERT INTO home_panel_layout VALUES(?,0,0,1)");
  host.register("data.db", {
    configuration: { source: "host", epoch: "epoch", actor: "a" },
    schemaRevision: 1,
    join: false,
    provider: async () => {
      throw new Error("provider must not be reached");
    },
  });
  await expect(host.open("data.db", ordinary, connection)).rejects.toThrow("尚未满足增量同步条件");
  expect(db.prepare("SELECT count(*) FROM replica_state").pluck().get()).toBe(0);
  expect(db.open).toBe(true);
  originalStatement.run("after-refused-enrollment");
  expect(ordinary.prepare("SELECT panel_id FROM home_panel_layout").pluck().get()).toBe(
    "after-refused-enrollment"
  );
});

it("首次启用接管原连接及既有语句和事务，普通增量接收不更换已缓存的入口", async () => {
  const source = database(),
    target = database(),
    left = new DesktopReplicaHost(() => undefined),
    right = new DesktopReplicaHost(() => undefined);
  hosts.push(left, right);
  const connection = { databaseName: "data.db", connectionId: "already-open" };
  const ordinary = await left.open("data.db", source, connection);
  ordinary.exec("INSERT INTO home_panel_layout VALUES('untouched',0,0,1)");
  ordinary.exec(
    "CREATE TABLE failed_commit_parent(id INTEGER PRIMARY KEY);CREATE TABLE failed_commit_child(id INTEGER PRIMARY KEY,parent INTEGER REFERENCES failed_commit_parent(id) DEFERRABLE INITIALLY DEFERRED)"
  );
  const directory =
    process.env.TAU_EXISTING_CONNECTION_STRESS === "1"
      ? resolve("../../output/replica-business/existing-connection", randomUUID())
      : undefined;
  if (directory) {
    mkdirSync(directory, { recursive: true });
    ordinary.exec(
      "WITH RECURSIVE n(i) AS(SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1024) INSERT INTO home_panel_layout SELECT 'baseline-'||i,i,0,1 FROM n"
    );
    await source.backup(join(directory, "before-enrollment.db"));
  }
  const insert = ordinary.prepare("INSERT INTO home_panel_layout VALUES(?,0,0,1)");
  const bound = ordinary.prepare("INSERT INTO home_panel_layout VALUES(?,0,0,1)").bind("bound");
  const returning = ordinary.prepare(
    "INSERT INTO home_panel_layout VALUES('returning',0,0,1) RETURNING panel_id"
  );
  const all = ordinary.prepare(
    "INSERT INTO home_panel_layout VALUES('all',0,0,1) RETURNING panel_id"
  );
  const iterate = ordinary.prepare(
    "UPDATE home_panel_layout SET hidden=1 WHERE panel_id IN ('bound','returning') RETURNING panel_id"
  );
  const nested = ordinary.transaction(() => {
    insert.run("rolled-back");
    throw new Error("rollback nested savepoint");
  });
  const transaction = ordinary.transaction(function (this: { panel: string }) {
    insert.run(this.panel);
    try {
      nested();
    } catch (error) {
      if (!(error instanceof Error) || error.message !== "rollback nested savepoint") throw error;
    }
  });
  const failedCommit = ordinary.transaction(() => {
    insert.run("failed-commit");
    ordinary.prepare("INSERT INTO failed_commit_child VALUES(1,999)").run();
  });
  const relay = await startLocalReplicaRelay({ database: ":memory:" });
  relays.push(relay);
  for (const [host, actor, join] of [
    [left, "source", false],
    [right, "target", true],
  ] as const)
    host.register("data.db", {
      configuration: { source: "existing-connection", epoch: "epoch", actor },
      schemaRevision: 1,
      join,
      policies,
      provider: async () => new LoopbackReplicaProvider(relay.url, relay.token),
    });
  expect(await left.open("data.db", ordinary, connection)).toBe(ordinary);
  if (directory) await source.backup(join(directory, "after-baseline.db"));
  expect(insert.database).toBe(ordinary);
  expect(Reflect.get(transaction, "database")).toBe(ordinary);
  bound.run();
  expect(returning.get()).toEqual({ panel_id: "returning" });
  expect([...iterate.iterate()].map(row => (row as { panel_id: string }).panel_id).sort()).toEqual([
    "bound",
    "returning",
  ]);
  transaction.exclusive.call({ panel: "transaction" });
  expect(all.all()).toEqual([{ panel_id: "all" }]);
  const beforeFailedCommit = source
    .prepare("SELECT id,payload FROM replica_events ORDER BY id")
    .all();
  expect(() => failedCommit()).toThrow("FOREIGN KEY constraint failed");
  expect(source.prepare("SELECT id,payload FROM replica_events ORDER BY id").all()).toEqual(
    beforeFailedCommit
  );
  expect(ordinary.prepare("SELECT * FROM failed_commit_child").all()).toEqual([]);
  expect(
    ordinary.prepare("SELECT panel_id FROM home_panel_layout WHERE panel_id='failed-commit'").get()
  ).toBeUndefined();
  expect(ordinary.prepare("SELECT count(*) FROM replica_events").pluck().get()).toBe(5);
  const events = source.prepare("SELECT payload FROM replica_events").pluck().all() as Buffer[];
  expect(events.every(event => !/untouched|baseline-/.test(event.toString()))).toBe(true);
  if (directory) await source.backup(join(directory, "after-input.db"));
  await left.start("data.db");
  const received = await right.open("data.db", target, {
    databaseName: "data.db",
    connectionId: "target",
  });
  const oldRead = received.prepare(
    "SELECT panel_id,hidden FROM home_panel_layout WHERE panel_id NOT GLOB 'baseline-*' ORDER BY panel_id"
  );
  await right.start("data.db");
  await vi.waitFor(() =>
    expect(oldRead.all()).toEqual([
      { panel_id: "all", hidden: 0 },
      { panel_id: "bound", hidden: 1 },
      { panel_id: "returning", hidden: 1 },
      { panel_id: "transaction", hidden: 0 },
      { panel_id: "untouched", hidden: 0 },
    ])
  );
  insert.run("late");
  await vi.waitFor(() => expect(oldRead.all()).toContainEqual({ panel_id: "late", hidden: 0 }));
  if (directory) {
    await source.backup(join(directory, "source-final.db"));
    await target.backup(join(directory, "target-final.db"));
    writeFileSync(
      join(directory, "summary.json"),
      JSON.stringify({ directory, fullObjectiveComplete: false }, null, 2)
    );
    console.info(`[existing-connection] ${directory}`);
  }
});

it("隔离基线拒绝过期副本，安装回滚后仍可编辑，接管后的修改重开可续传", async () => {
  const directory = mkdtempSync(join(tmpdir(), "replica-activation-"));
  const file = join(directory, "main.db");
  const db = new Database(file);
  const configuration = { source: "library", actor: "first", epoch: "original" };
  const driver = new ReplicaDriver({}, db);
  db.exec(MAIN_SQL);
  const policy = policies(readReplicationCatalog(db));
  const insert = db.prepare("INSERT INTO home_panel_layout VALUES(?,0,0,1)");
  const build = async () => {
    const stamp = driver.stamp();
    const snapshot = join(directory, randomUUID() + ".db");
    await db.backup(snapshot);
    const candidate = await ReplicaStore.open(
      new ReplicaDriver({}, new Database(snapshot)),
      configuration,
      policy
    );
    const mirrorFile = snapshot + ".facts";
    try {
      const result = await candidate.planSnapshot(
        false,
        () => undefined,
        async mirror => {
          await mirror.db.backup(mirrorFile);
        }
      );
      return {
        result,
        zone: new Date().getTimezoneOffset(),
        mirror: new ReplicaDriver({}, new Database(mirrorFile)),
        install(commit: () => void) {
          installDesktopBaseline(driver, snapshot, stamp, () => undefined, commit);
        },
      };
    } finally {
      candidate.close();
    }
  };
  const install = async (preparedBaseline: Awaited<ReturnType<typeof build>>) => {
    try {
      return await ReplicaStore.open(
        driver,
        configuration,
        policy,
        undefined,
        undefined,
        {},
        {
          initialization: "create",
          preparedBaseline,
        }
      );
    } catch (error) {
      preparedBaseline.mirror.close();
      throw error;
    }
  };
  try {
    insert.run("first");
    const stale = await build();
    insert.run("concurrent");
    await expect(install(stale)).rejects.toThrow("REPLICA_PLAN_STALE");
    const failed = await build();
    await expect(
      install({
        ...failed,
        install: commit =>
          failed.install(() => {
            commit();
            throw new Error("interrupted");
          }),
      })
    ).rejects.toThrow("interrupted");
    expect(db.prepare("SELECT 1 FROM replica_state").get()).toBeUndefined();
    insert.run("after-rollback");
    const store = await install(await build());
    store.write(() => insert.run("captured"));
    store.close();
    const reopened = await ReplicaStore.open(
      new ReplicaDriver({}, new Database(file)),
      configuration,
      policy,
      undefined,
      undefined,
      {},
      { initialization: "resume" }
    );
    try {
      await reopened.prepareOpening(async () => undefined);
      expect(
        reopened.driver.db
          .prepare("SELECT panel_id FROM home_panel_layout ORDER BY panel_id")
          .pluck()
          .all()
      ).toEqual(["after-rollback", "captured", "concurrent", "first"]);
      expect(
        reopened.driver.db
          .prepare("SELECT actor,sequence FROM replica_events JOIN replica_outbox ON event_id=id")
          .all()
      ).toEqual([{ actor: "first", sequence: 1n }]);
    } finally {
      reopened.close();
    }
  } finally {
    if (db.open) db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it.each(["首次启用", "冷启动"])(
  "%s创建基线整笔回滚后原连接仍能编辑，重试纳入故障期间的本机写入",
  async mode => {
    const db = database();
    const progress: { completed?: number; total?: number }[] = [];
    const host = new DesktopReplicaHost(
      () => undefined,
      (_name, value) => {
        if (value?.stage === "building") progress.push(value);
      }
    );
    hosts.push(host);
    const connection = { databaseName: "data.db", connectionId: "retry" };
    const ordinary = await host.open("data.db", db, connection);
    const insert = ordinary.prepare("INSERT INTO home_panel_layout VALUES(?,0,0,1)");
    insert.run("before");
    host.register("data.db", {
      configuration: { source: "test", epoch: "epoch", actor: "actor" },
      schemaRevision: 1,
      join: false,
      policies,
      storeOptions: { initialization: "create" },
      provider: async () => {
        throw new Error("unexpected network");
      },
    });
    db.exec(
      "CREATE TEMP TRIGGER fail_seed BEFORE INSERT ON main.replica_state BEGIN SELECT RAISE(ABORT,'seed failed'); END"
    );
    if (mode === "冷启动")
      expect(await host.open("data.db", db, connection, { allowLocalAfterRollback: true })).toBe(
        ordinary
      );
    else await expect(host.open("data.db", ordinary, connection)).rejects.toThrow("seed failed");
    expect(host.status("data.db").phase).toBe("error");
    insert.run("after");
    db.exec("DROP TRIGGER fail_seed");
    expect(await host.open("data.db", ordinary, connection)).toBe(ordinary);
    const prepared = Number(db.prepare("SELECT count(*) FROM home_panel_layout").pluck().get());
    expect(progress.at(-1)).toMatchObject({ completed: prepared, total: prepared });
    expect(host.status("data.db").progress).toBeUndefined();
    expect(
      db
        .prepare("SELECT count(*) FROM replica_identity WHERE table_name='home_panel_layout'")
        .pluck()
        .get()
    ).toBe(BigInt(prepared));
    insert.run("captured");
    expect(db.prepare("SELECT count(*) FROM replica_outbox").pluck().get()).toBe(1n);
  }
);

it("首次启用确认丢失时原连接持续捕获，重试沿原基线且不重复编辑", async () => {
  const db = database(),
    host = new DesktopReplicaHost(() => undefined);
  hosts.push(host);
  const connection = { databaseName: "data.db", connectionId: "original" };
  const ordinary = await host.open("data.db", db, connection);
  ordinary.exec("INSERT INTO home_panel_layout VALUES('before',0,0,1)");
  ContentIdentityTable.establishBaseline(ordinary);
  const insert = ordinary.prepare("INSERT INTO home_panel_layout VALUES(?,0,0,1)");
  let reached!: () => void, release!: () => void;
  const ready = new Promise<void>(resolve => {
      reached = resolve;
    }),
    waiting = new Promise<void>(resolve => {
      release = resolve;
    });
  const records = new Map<string, string>();
  let interrupt = true;
  const registrations = new ReplicaRegistrations({
    read: async key => records.get(key),
    async compare(key, expected, value) {
      if (records.get(key) !== expected) return false;
      records.set(key, value);
      if (interrupt && JSON.parse(value).phase === "active") {
        interrupt = false;
        reached();
        await waiting;
        throw new Error("registration confirmation interrupted");
      }
      return true;
    },
  });
  const request = {
    database: ordinary,
    generation: "original",
    locationId: "original-location",
    enrollment: { initialization: "create" as const, providerId: "original-provider" },
    registrations,
    check: () => undefined,
    policies,
  };
  await requestDesktopReplicaRegistration(request);
  const restoration = {
    ...request,
    name: "data.db",
    host,
    resourceDirectory: "unused",
    assertCurrentSchema: () => undefined,
    provider: async () => {
      throw new Error("local capture must not open provider");
    },
  };
  await restoreDesktopReplicaRegistration(restoration);
  const opening = host.open("data.db", ordinary, connection);
  const rejected = expect(opening).rejects.toThrow("registration confirmation interrupted");
  await ready;
  const checkpoint = db.prepare("SELECT checkpoint FROM replica_state").pluck();
  const baseline = checkpoint.get();
  insert.run("during-opening");
  release();
  await rejected;
  expect(host.status("data.db").phase).toBe("error");
  insert.run("after-failure");
  await host.pause("data.db");
  insert.run("while-paused");
  await host.retryActivation("data.db");
  expect(checkpoint.get()).toEqual(baseline);
  insert.run("after-retry");
  expect(
    ordinary.prepare("SELECT panel_id FROM home_panel_layout ORDER BY panel_id").pluck().all()
  ).toEqual(["after-failure", "after-retry", "before", "during-opening", "while-paused"]);
  expect(ordinary.prepare("SELECT count(*) FROM replica_outbox").pluck().get()).toBe(4);
});

it("原事务尚在执行时拒绝首次启用，不改变原事务的提交或已缓存写入", async () => {
  const db = database(),
    host = new DesktopReplicaHost(() => undefined);
  hosts.push(host);
  const connection = { databaseName: "data.db", connectionId: "original" };
  const ordinary = await host.open("data.db", db, connection);
  host.register("data.db", {
    configuration: { source: "original-transaction", epoch: "epoch", actor: "original" },
    schemaRevision: 1,
    join: false,
    policies,
    provider: async () => {
      throw new Error("transaction must not reach provider");
    },
  });
  let opening: Promise<Database.Database> | undefined;
  ordinary.transaction(() => {
    opening = host.open("data.db", ordinary, connection);
    ordinary.exec("INSERT INTO home_panel_layout VALUES('original-commit',0,0,1)");
  })();
  await expect(opening).rejects.toThrow("REPLICA_TRANSACTION_ACTIVE");
  expect(ordinary.prepare("SELECT panel_id FROM home_panel_layout").pluck().all()).toEqual([
    "original-commit",
  ]);
  expect(ordinary.prepare("SELECT count(*) FROM replica_state").pluck().get()).toBe(0);
});

it("提供方读取尚未返回时本机连接已可写，网络期间不持有业务事务", async () => {
  const relay = await startLocalReplicaRelay({ database: ":memory:" });
  relays.push(relay);
  const db = database(),
    host = new DesktopReplicaHost(() => undefined);
  hosts.push(host);
  let release: () => void = () => {
    throw new Error("传输门尚未建立");
  };
  const paused = new Promise<void>(resolve => {
    release = resolve;
  });
  let reading = false;
  const provider = new LoopbackReplicaProvider(relay.url, relay.token),
    list = provider.list.bind(provider);
  provider.list = async (...args) => {
    reading = true;
    await paused;
    return list(...args);
  };
  host.register("data.db", {
    configuration: { source: "slow-host", epoch: "epoch", actor: "a" },
    schemaRevision: 1,
    join: false,
    provider: async () => provider,
    policies,
  });
  const managed = await host.open("data.db", db, {
    databaseName: "data.db",
    connectionId: "ready-before-network",
  });
  const start = host.start("data.db");
  try {
    await vi.waitFor(() => expect(reading).toBe(true));
    expect(db.inTransaction).toBe(false);
    managed.prepare("INSERT INTO home_panel_layout VALUES('local-during-network',0,0,1)").run();
    expect(managed.prepare("SELECT panel_id FROM home_panel_layout").pluck().get()).toBe(
      "local-during-network"
    );
    expect(managed.prepare("SELECT count(*) FROM replica_outbox").pluck().get()).toBe(1);
  } finally {
    release();
    await start;
  }
});

it("离线连接失败仍可在原库编辑并持久重开，重新连接后只发布真实增量并接续推送", async () => {
  const directory = resolve("../../output/replica-business/offline-host", randomUUID());
  mkdirSync(directory, { recursive: true });
  const file = join(directory, "main.db"),
    source = new Database(file);
  source.exec(MAIN_SQL);
  source.exec("INSERT INTO home_panel_layout VALUES('original-a',0,0,1),('original-b',0,1,1)");
  databases.push(source);
  const relay = await startLocalReplicaRelay({ database: join(directory, "relay.db") });
  relays.push(relay);
  let online = false,
    attempts = 0,
    pushes = 0,
    cursorReads = 0;
  const connect = async () => {
    attempts++;
    if (!online) throw new Error("provider connection offline");
    const actual = new LoopbackReplicaProvider(relay.url, relay.token);
    const watch = actual.watch.bind(actual),
      changes = actual.changes.bind(actual);
    actual.watch = (prefix, changed) =>
      watch(prefix, () => {
        pushes++;
        changed();
      });
    actual.changes = (...args) => {
      cursorReads++;
      return changes(...args);
    };
    return actual;
  };
  const registration = {
    configuration: { source: "offline-host", epoch: "epoch", actor: "source" },
    schemaRevision: 1,
    join: false,
    provider: connect,
    policies,
  };
  const first = new DesktopReplicaHost(() => undefined);
  hosts.push(first);
  first.register("data.db", registration);
  const initial = await first.open("data.db", source, {
    databaseName: "data.db",
    connectionId: "first",
  });
  expect(attempts).toBe(0);
  await expect(first.start("data.db")).rejects.toThrow("provider connection offline");
  expect(first.status("data.db").phase).toBe("error");
  expect(source.open).toBe(true);
  expect(source.inTransaction).toBe(false);
  initial
    .prepare("INSERT INTO home_panel_layout VALUES('offline-a',0,2,1),('offline-b',0,3,1)")
    .run();
  const originalEvents = source.prepare("SELECT id,payload FROM replica_events ORDER BY id").all();
  expect(originalEvents).toHaveLength(1);
  const { ReplicaIdentities } = await import("@tau/database-replication/reference-storage");
  const identityReader = new ReplicaIdentities(source);
  const protectedKeys = new Set(
    (
      source
        .prepare(
          "SELECT row_key FROM replica_identity WHERE table_name='home_panel_layout' AND local_key IN (?,?)"
        )
        .pluck()
        .all(
          encodeStoredKey([{ kind: "text", value: "original-a" }]),
          encodeStoredKey([{ kind: "text", value: "original-b" }])
        ) as Buffer[]
    ).map(key => identityReader.reference(key).key)
  );
  expect(protectedKeys.size).toBe(2);
  await source.backup(join(directory, "before-close.db"));
  await first.close("data.db");
  expect(source.open).toBe(false);
  const reopened = new Database(file),
    restored = new DesktopReplicaHost(() => undefined);
  databases.push(reopened);
  hosts.push(restored);
  restored.register("data.db", registration);
  const attemptsBeforeOpen = attempts;
  const local = await restored.open("data.db", reopened, {
    databaseName: "data.db",
    connectionId: "reopened",
  });
  expect(attempts).toBe(attemptsBeforeOpen);
  expect(reopened.prepare("SELECT id,payload FROM replica_events ORDER BY id").all()).toEqual(
    originalEvents
  );
  await expect(restored.start("data.db")).rejects.toThrow("provider connection offline");
  local.prepare("INSERT INTO home_panel_layout VALUES('after-reopen',0,4,1)").run();
  online = true;
  await restored.syncNow("data.db");
  const target = database(),
    right = new DesktopReplicaHost(() => undefined);
  hosts.push(right);
  right.register("data.db", {
    ...registration,
    configuration: { ...registration.configuration, actor: "target" },
    join: true,
  });
  const received = await right.open("data.db", target, {
    databaseName: "data.db",
    connectionId: "target",
  });
  await right.start("data.db");
  await vi.waitFor(() => {
    expect(
      received.prepare("SELECT panel_id FROM home_panel_layout ORDER BY panel_id").pluck().all()
    ).toEqual(["after-reopen", "offline-a", "offline-b", "original-a", "original-b"]);
    expect(pushes).toBeGreaterThan(0);
    expect(cursorReads).toBeGreaterThan(0);
  });
  const events = reopened.prepare("SELECT id,payload FROM replica_events ORDER BY id").all() as {
    id: string;
    payload: Buffer;
  }[];
  expect(events).toHaveLength(2);
  expect(events[0]).toEqual(originalEvents[0]);
  for (const event of events)
    for (const mutation of JSON.parse(event.payload.toString()).mutations)
      expect(protectedKeys.has(mutation.row.key)).toBe(false);
  await reopened.backup(join(directory, "final-source.db"));
  await target.backup(join(directory, "final-target.db"));
  writeFileSync(
    join(directory, "summary.json"),
    JSON.stringify(
      {
        directory,
        events: events.length,
        rows: 5,
        pushes,
        cursorReads,
        constructionOnly: true,
        fullObjectiveComplete: false,
      },
      null,
      2
    )
  );
});

it("首次加入期间关闭会取消连接并排空迟到提供方，不安装基线或留下后台会话", async () => {
  const db = database(),
    host = new DesktopReplicaHost(() => undefined);
  hosts.push(host);
  let reached!: () => void, release!: () => void;
  const connecting = new Promise<void>(resolve => {
      reached = resolve;
    }),
    held = new Promise<void>(resolve => {
      release = resolve;
    });
  let closed = 0,
    aborted = false;
  host.register("data.db", {
    configuration: { source: "canceled-join", epoch: "epoch", actor: "target" },
    schemaRevision: 1,
    join: true,
    policies,
    provider: async signal => {
      reached();
      await held;
      aborted = signal.aborted;
      return {
        get: async () => {
          throw new Error("closed join must not read");
        },
        list: async () => {
          throw new Error("closed join must not list");
        },
        putImmutable: async () => {
          throw new Error("closed join must not publish");
        },
        close: async () => {
          closed++;
        },
      };
    },
  });
  const opening = host.open("data.db", db, { databaseName: "data.db", connectionId: "joining" });
  const rejected = expect(opening).rejects.toMatchObject({ name: "AbortError" });
  await connecting;
  let finished = false;
  const closing = host.close("data.db").then(() => {
    finished = true;
  });
  await Promise.resolve();
  expect(finished).toBe(false);
  expect(db.prepare("SELECT * FROM replica_state").all()).toEqual([]);
  release();
  await Promise.all([rejected, closing, host.close("data.db")]);
  expect(aborted).toBe(true);
  expect(closed).toBe(1);
  expect(db.prepare("SELECT * FROM replica_state").all()).toEqual([]);
  expect(host.status("data.db").phase).toBe("stopped");
});

it("正文存储声明自动装配发布和接收投影，普通登记无需手选底层能力", async () => {
  const relay = await startLocalReplicaRelay({ database: ":memory:" });
  relays.push(relay);
  const source = database(),
    target = database();
  const left = new DesktopReplicaHost(() => undefined),
    right = new DesktopReplicaHost(() => undefined);
  hosts.push(left, right);
  for (const [host, actor, join] of [
    [left, "a", false],
    [right, "b", true],
  ] as const)
    host.register("data.db", {
      configuration: { source: "content-host", epoch: "epoch", actor },
      schemaRevision: 1,
      join,
      provider: async () => new LoopbackReplicaProvider(relay.url, relay.token),
      resourceDirectory: resolve(
        "../../output/replica-business/content-owner-host",
        actor + "-" + randomUUID()
      ),
      policies: noteValidationPolicies,
      validateConnection: db => validateNoteConnection(db, join),
    });
  const db = await left.open("data.db", source, {
    databaseName: "data.db",
    connectionId: "source",
  });
  await left.start("data.db");
  const received = await right.open("data.db", target, {
    databaseName: "data.db",
    connectionId: "target",
  });
  await right.start("data.db");
  const paragraph = await prepareContentContract("host.paragraph", {
    type: "paragraph",
    dataVersion: 1,
    kind: "block",
    isVoid: false,
  });
  const doc = await createInitialNodeDocument(
    {
      sourceId: String(db.prepare("SELECT source_id FROM library_identity").pluck().get()),
      documentId: "host-document",
      revision: "initial",
    },
    {
      title: "",
      bannerBg: "",
      bannerPosition: "center",
      content: [
        {
          type: "paragraph",
          collabId: "p",
          tauContract: paragraph.id,
          children: [{ text: "自动装配正文" }],
        },
      ],
    },
    { [paragraph.id]: paragraph.contract }
  );
  try {
    db.transaction(() => {
      const id = db
        .prepare(
          "INSERT INTO contents(create_time,update_time,content,count,ref_count)VALUES(1,1,'[]',0,1)"
        )
        .run().lastInsertRowid;
      db.prepare(
        "INSERT INTO content_documents(content_id,document_id,format_version,contract_ids,revision)VALUES(?, 'host-document',4,'[]','')"
      ).run(id);
      db.prepare(
        "INSERT INTO cards(create_time,update_time,tags,content_id,is_top)VALUES(1,1,'[]',?,0)"
      ).run(id);
      db.prepare("INSERT INTO content_document_states VALUES(?,'','',?)").run(
        id,
        Buffer.from(Y.encodeStateAsUpdate(doc))
      );
    })();
    await left.syncNow("data.db");
    await right.syncNow("data.db");
    await vi.waitFor(() => {
      const content = received.prepare("SELECT content FROM content_snapshots").pluck().get();
      expect(
        typeof content === "string" ? JSON.parse(content)[0]?.children[0]?.text : undefined
      ).toBe("自动装配正文");
    });
    expect(received.prepare("SELECT ref_count FROM content_snapshots").pluck().get()).toBe(1);
    expect(source.open && target.open).toBe(true);
  } finally {
    doc.destroy();
  }
});

it("本机调度端口关闭自动网络但保留普通编辑，动态修改配置后由立即同步和前台冷却接续", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const { defaultReplicaSyncConfiguration } = await import("@tau/database-replication/schedule");
  let config = { ...defaultReplicaSyncConfiguration, autoSyncEnabled: false };
  const source = new Database(":memory:");
  source.exec(
    "CREATE TABLE entries(id INTEGER PRIMARY KEY AUTOINCREMENT,title TEXT);" + METADATA_SQL
  );
  databases.push(source);
  const host = new DesktopReplicaHost(() => undefined);
  hosts.push(host);
  const objects = new Map<string, Uint8Array>();
  let connects = 0,
    lists = 0;
  host.register("data.db", {
    configuration: { source: "schedule-host", epoch: "epoch", actor: "writer" },
    schemaRevision: 1,
    join: false,
    policies: () => ({ entries: {} }),
    schedule: {
      async read() {
        return config;
      },
      async write(value) {
        config = { ...value };
        return config;
      },
    },
    provider: async () => {
      connects++;
      return {
        async get(name) {
          return objects.get(name);
        },
        async putImmutable(name, bytes) {
          objects.set(name, bytes.slice());
        },
        async list(prefix) {
          lists++;
          return { names: [...objects.keys()].filter(name => name.startsWith(prefix)) };
        },
      };
    },
  });
  try {
    const db = await host.open("data.db", source, {
      databaseName: "data.db",
      connectionId: "schedule",
    });
    await host.start("data.db");
    db.prepare("INSERT INTO entries VALUES(1,'offline')").run();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(connects).toBe(0);
    expect(host.status("data.db")).toMatchObject({ phase: "waiting", pendingLocal: true });
    await host.syncNow("data.db");
    expect(connects).toBe(1);
    expect([...objects.keys()].filter(name => name.includes("/events/"))).toHaveLength(1);
    await host.writeSyncConfiguration("data.db", {
      ...config,
      autoSyncEnabled: true,
      pollIntervalMs: 60_000,
    });
    expect(await host.readSyncConfiguration("data.db")).toEqual({
      ...defaultReplicaSyncConfiguration,
      pollIntervalMs: 60_000,
    });
    const before = lists;
    await host.foreground("data.db");
    expect(lists).toBeGreaterThan(before);
    const after = lists;
    await host.foreground("data.db");
    await vi.advanceTimersByTimeAsync(14_999);
    await host.foreground("data.db");
    expect(lists).toBe(after);
    db.prepare("INSERT INTO entries VALUES(2,'retained')").run();
    await host.writeSyncConfiguration("data.db", {
      ...config,
      autoSyncEnabled: false,
      pollIntervalMs: 600_000,
    });
    await vi.advanceTimersByTimeAsync(600_000);
    expect(lists).toBe(after);
    expect(db.prepare("SELECT title FROM entries ORDER BY id").pluck().all()).toEqual([
      "offline",
      "retained",
    ]);
    await host.syncNow("data.db");
    expect([...objects.keys()].filter(name => name.includes("/events/"))).toHaveLength(2);
  } finally {
    await host.close("data.db");
    vi.useRealTimers();
  }
});

it("自动恢复让路给编辑和切库，主动优化持有写入保护，恢复后原连接上的新修改仍能双向送达", async () => {
  const { ManualSpaceHost } =
    await import("../../main/modules/database-replication/manual-space-host");
  const { optimizeSpace } = await import("../../main/modules/database-replication/manual-space");
  const root = mkdtempSync(join(tmpdir(), "tau-space-host-"));
  const relay = await startLocalReplicaRelay({ database: ":memory:" });
  relays.push(relay);
  const left = new DesktopReplicaHost(() => undefined),
    right = new DesktopReplicaHost(() => undefined);
  hosts.push(left, right);
  const source = new Database(join(root, "source.db"));
  databases.push(source);
  try {
    source.exec(MAIN_SQL);
    for (const [host, actor, join] of [
      [left, "a", false],
      [right, "b", true],
    ] as const)
      host.register("data.db", {
        configuration: { source: "manual", epoch: "epoch", actor },
        schemaRevision: 1,
        join,
        provider: async () => new LoopbackReplicaProvider(relay.url, relay.token),
        policies,
        storeOptions: { metadataStorage: 2 },
      });
    const a = await left.open("data.db", source, { databaseName: "data.db", connectionId: "left" });
    await left.start("data.db");
    const b = await right.open("data.db", database(), {
      databaseName: "data.db",
      connectionId: "right",
    });
    await right.start("data.db");
    const write = a.prepare("INSERT INTO home_panel_layout VALUES(?,0,0,1)");
    const read = (db: Database.Database) =>
      db.prepare("SELECT panel_id FROM home_panel_layout ORDER BY panel_id").pluck().all();
    const request = () => ({ database: "data.db", token: "left", runId: randomUUID() });
    const recovery = () => ({
      started: Promise.withResolvers<Int32Array>(),
      release: Promise.withResolvers<void>(),
    });
    let task = recovery();
    let recovering = false;
    const host = new ManualSpaceHost(
      () => ({
        name: "data.db",
        token: "left",
        host: left,
        database: a,
        check: () => expect(source.open).toBe(true),
      }),
      async (file, control, progress) => {
        expect(recovering).toBe(false);
        const worker = new Database(file);
        try {
          expect(() => write.run("blocked")).toThrow();
          return await optimizeSpace(worker, control, progress);
        } finally {
          worker.close();
        }
      },
      async (_, control) => {
        recovering = true;
        task.started.resolve(control);
        await task.release.promise;
        recovering = false;
        return "recovered";
      }
    );
    mkdirSync(source.name + ".tau-space.recovery-" + randomUUID());
    const startRecovery = async () => {
      await vi.waitFor(() => expect(left.status("data.db").phase).not.toBe("syncing"));
      task = recovery();
      const current = request();
      const result = host.recover(current);
      const control = await Promise.race([
        task.started.promise,
        result.then(status => {
          throw Error(`Recovery ended before worker admission: ${status}`);
        }),
      ]);
      return { current, result, control, release: task.release.resolve };
    };

    const editing = await startRecovery();
    expect(host.busy).toBe(false);
    write.run("earlier");
    await vi.waitFor(() => {
      expect(read(b)).toEqual(["earlier"]);
      expect(Atomics.load(editing.control, 0)).toBe(1);
    });
    editing.release();
    expect(await editing.result).toBe("deferred");

    const stopping = await startRecovery();
    expect(host.stop(request())).toBe(false);
    expect(host.stop(stopping.current)).toBe(true);
    expect(Atomics.load(stopping.control, 0)).toBe(1);
    stopping.release();
    expect(await stopping.result).toBe("deferred");

    const switching = await startRecovery();
    host.cancelRecovery();
    expect(Atomics.load(switching.control, 0)).toBe(1);
    switching.release();
    expect(await switching.result).toBe("deferred");

    const preempted = await startRecovery();
    const manual = host.run(request(), () => undefined);
    expect(Atomics.load(preempted.control, 0)).toBe(1);
    expect(await host.recover(request())).toBe("deferred");
    preempted.release();
    expect(await preempted.result).toBe("deferred");
    const result = await manual;
    expect(result.receipt).toEqual({
      databaseSafetyConfirmed: true,
      optimizationSucceededConfirmed: true,
      syncRecoveryConfirmed: true,
    });
    expect(source.prepare("SELECT count(*) FROM replica_events").pluck().get()).toBe(1n);
    write.run("local");
    b.prepare("INSERT INTO home_panel_layout VALUES('remote',0,0,1)").run();
    await vi.waitFor(() => {
      for (const db of [a, b]) expect(read(db)).toEqual(["earlier", "local", "remote"]);
    });
  } finally {
    await left.close("data.db");
    if (source.open) source.close();
    rmSync(root, { recursive: true, force: true });
  }
});
