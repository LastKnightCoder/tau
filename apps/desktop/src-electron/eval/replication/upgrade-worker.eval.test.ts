// @vitest-environment node
import { it, expect } from "vitest";
import { upgradeWorkers } from "./activation-worker-fixture";
import { join } from "node:path";
import { seedOldUpgrade as seed } from "./upgrade-seed";
import { statSync, copyFileSync } from "node:fs";
import Database from "better-sqlite3";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import {
  readMainReplicaProfilePath,
  recoverMainReplicaProfile,
  recoverMainReplicaProfilePath,
} from "@tau/database-replication/main/profile-material";
import { ReplicaStore } from "@tau/database-replication/store";
import type { ReplicaDiagnosticEvent } from "@tau/database-replication/diagnostics";
import { requireMainReplicationPolicies } from "@tau/db-schema/main-replication";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import { desktopIncrementalPlanner } from "../../main/modules/database-replication/incremental-plan";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { desktopReplicaCodecs } from "../../main/modules/database-replication/codecs";
import { desktopMainReplicaStoreOptions } from "../../main/modules/database-replication/main-storage";
import {
  runReplicaUpgrade,
  type UpgradeJob,
  type UpgradeStep,
  verifiedUpgradeOpening,
} from "../../main/modules/database-replication/upgrade";
import { assertCurrentMainSchema, ensureMainSchema } from "../../main/modules/main-schema";

it("旧库手改字段可按旧规则预演修复和升级，正式升级保留离线事件", async ({ onTestFinished }) => {
  const { directory, runActivationWorker } = await upgradeWorkers(onTestFinished);
  const file = join(directory, "source.db");
  const registration = await seed(file, 2, 1);
  const db = new Database(file);
  try {
    const read = () =>
      db.prepare("SELECT sort FROM home_panel_layout WHERE panel_id='0'").pluck().get();
    const frames = () =>
      db
        .prepare(
          "SELECT o.event_id,e.payload FROM replica_outbox o JOIN replica_events e ON e.id=o.event_id"
        )
        .all();
    const pending = frames();
    expect(pending.length).toBeGreaterThan(0);
    db.exec("UPDATE home_panel_layout SET sort=999 WHERE panel_id='0'");
    const backup = join(directory, "backup.db");
    const candidate = join(directory, "candidate.db");
    await db.backup(backup);
    copyFileSync(backup, candidate);
    let repair:
      | import("../../main/modules/database-replication/fact-repair").FactRepair
      | undefined;
    await runActivationWorker(
      { kind: "repair-preview", file: candidate, registration },
      undefined,
      undefined,
      undefined,
      undefined,
      {
        repair: plan => {
          repair = plan;
        },
      }
    );
    if (!repair) throw new Error("missing repair");
    expect(read()).toBe(999);
    const info = statSync(file, { bigint: true });
    await runActivationWorker(
      { kind: "repair-install", file, backup, device: info.dev, inode: info.ino, repair },
      undefined,
      undefined,
      undefined,
      undefined,
      { beforeRepair: async () => undefined }
    );
    expect(read()).toBe(1);
    expect(db.prepare("SELECT profile_hash FROM replica_state").pluck().get()).toBe(
      registration.profileHash
    );
    await runActivationWorker(
      {
        kind: "upgrade",
        file,
        snapshot: join(directory, "upgrade.db"),
        registration,
        originalProfile: registration.profileHash,
      },
      undefined,
      undefined,
      undefined,
      async () => undefined
    );
    assertCurrentMainSchema(db);
    expect(read()).toBe(1);
    expect(frames()).toEqual(pending);
  } finally {
    db.close();
  }
}, 60000);

it("副本通过后登记失效、源库并发变化或取消都不能安装过期规则，原事件可继续升级", async ({
  onTestFinished,
}) => {
  const { directory, runActivationWorker } = await upgradeWorkers(onTestFinished);
  const file = join(directory, "source.db");
  const registration = await seed(file, 16, 3);
  const db = new Database(file);
  try {
    const frames = () => db.prepare("SELECT id,payload FROM replica_events ORDER BY id").all();
    const original = frames();
    const hash = () => db.prepare("SELECT profile_hash FROM replica_state").pluck().get();
    const run = (
      name: string,
      confirm: Parameters<typeof runActivationWorker>[4],
      signal?: AbortSignal
    ) =>
      runActivationWorker(
        {
          kind: "upgrade",
          file,
          snapshot: join(directory, name + ".db"),
          registration,
          originalProfile: registration.profileHash,
        },
        signal,
        undefined,
        undefined,
        confirm
      );
    await expect(
      run("registration", async () => {
        throw new Error("registration changed");
      })
    ).rejects.toThrow("registration changed");
    expect(hash()).toBe(registration.profileHash);
    await expect(
      run("concurrent", async step => {
        if (step === "migrate") db.exec("INSERT INTO schema_meta VALUES('concurrent','saved',2)");
      })
    ).rejects.toThrow("REPLICA_UPGRADE_STALE");
    expect(
      db.prepare("SELECT value FROM schema_meta WHERE key='main_schema_version'").pluck().get()
    ).toBe("56");
    const controller = new AbortController();
    await expect(
      run(
        "cancelled",
        async step => {
          if (step === "commit") controller.abort();
        },
        controller.signal
      )
    ).rejects.toThrow(/abort|CANCELLED/i);
    expect(hash()).toBe(registration.profileHash);
    expect(frames()).toEqual(original);
    assertCurrentMainSchema(db);
    expect(readMainReplicaProfilePath(db, registration).steps.at(-1)?.profile).not.toBe(
      registration.profileHash
    );
    await run("retry", async () => undefined);
    assertCurrentMainSchema(db);
    expect(hash()).not.toBe(registration.profileHash);
    expect(db.prepare("SELECT value FROM schema_meta WHERE key='concurrent'").pluck().get()).toBe(
      "saved"
    );
    expect(frames()).toEqual(original);
  } finally {
    db.close();
  }
}, 60000);

async function openUpgraded(
  driver: ReplicaDriver,
  registration: UpgradeJob["registration"],
  workers: Awaited<ReturnType<typeof upgradeWorkers>>,
  verified: Parameters<ReplicaStore["prepareOpening"]>[2],
  progress: NonNullable<Parameters<ReplicaStore["prepareOpening"]>[1]>
) {
  const policies = requireMainReplicationPolicies(readReplicationCatalog(driver.db));
  const { signal } = new AbortController();
  const planner = desktopIncrementalPlanner(
    policies,
    signal,
    join(workers.directory, "replica-incremental-worker.js")
  );
  const store = await ReplicaStore.open(
    driver,
    { source: registration.sourceId, epoch: registration.epoch, actor: registration.actor },
    policies,
    undefined,
    undefined,
    desktopReplicaCodecs,
    {
      ...desktopMainReplicaStoreOptions(policies),
      initialization: "resume",
      resolvePreviousProfiles: async (db, profile) =>
        (await recoverMainReplicaProfilePath(db, registration, profile, SCHEMA_REVISION))
          .previousProfiles,
      incrementalPlanner: planner,
      onReconcileNeeded: () => undefined,
      backgroundVerification: workers.desktopBackgroundVerification(
        { getPath: () => workers.directory },
        policies,
        signal
      ),
      backgroundPlan: workers.desktopBackgroundPlan(policies, () => undefined, signal),
    }
  );
  try {
    await store.prepareOpening(async () => undefined, progress, verified);
    await store.refreshProjections();
  } finally {
    store.close({ keepDatabase: true });
    await planner.drain();
  }
}

it("升级只沿用原连接已完成的回放，待收事件仍在开库时应用，外部写入使证明失效", async ({
  onTestFinished,
}) => {
  const workers = await upgradeWorkers(onTestFinished);
  for (const mode of ["settled", "pending", "changed", "orphan"]) {
    const file = join(workers.directory, mode + ".db");
    const registration = await seed(file, 16, 3, mode === "pending");
    const driver = new ReplicaDriver({}, file);
    const { db } = driver;
    try {
      if (mode === "orphan") {
        db.pragma("foreign_keys = OFF");
        db.exec("INSERT INTO replica_outbox VALUES('missing-event')");
        db.pragma("foreign_keys = ON");
      }
      let verified: ReturnType<typeof verifiedUpgradeOpening> | undefined;
      const stages = new Set<string>();
      await workers.runActivationWorker(
        {
          kind: "upgrade",
          file,
          snapshot: file + ".snapshot",
          registration,
          originalProfile: registration.profileHash,
        },
        undefined,
        p => stages.add(p.upgrade + "." + p.stage),
        undefined,
        async step => {
          if (typeof step === "object") verified = verifiedUpgradeOpening(driver, step.verified);
        }
      );
      const incoming = () =>
        db.prepare("SELECT sort FROM home_panel_layout WHERE panel_id='incoming'").pluck().get();
      expect(incoming()).toBeUndefined();
      if (mode === "orphan") {
        await expect(
          openUpgraded(driver, registration, workers, verified, () => undefined)
        ).rejects.toThrow(/外键核验/);
        continue;
      }
      if (mode === "changed") {
        const writer = new Database(file);
        try {
          writer.exec("UPDATE home_panel_layout SET sort=99 WHERE panel_id='0'");
        } finally {
          writer.close();
        }
        await expect(
          openUpgraded(driver, registration, workers, verified, () => undefined)
        ).rejects.toThrow(/未进入复制事务/);
        expect(
          db.prepare("SELECT sort FROM home_panel_layout WHERE panel_id='0'").pluck().get()
        ).toBe(99n);
        continue;
      }
      await openUpgraded(driver, registration, workers, verified, p =>
        stages.add("opening." + p.stage)
      );
      if (mode === "pending") {
        expect(incoming()).toBe(7n);
      } else {
        expect(stages.has("preflight.verifying-facts")).toBe(true);
        expect(stages.has("install.verifying-facts")).toBe(false);
        expect(stages.has("opening.scanning")).toBe(false);
        expect(stages.has("opening.applying")).toBe(false);
        expect(db.prepare("SELECT sum(sort) FROM home_panel_layout").pluck().get()).toBe(123n);
      }
    } finally {
      driver.close();
    }
  }
}, 60000);

it.runIf(process.env.TAU_UPGRADE_BENCH)(
  "对照同一份旧库的前台双重规划和后台升级，保留原身份与离线事件",
  async ({ onTestFinished }) => {
    const workers = await upgradeWorkers(onTestFinished);
    const { directory, runActivationWorker } = workers;
    const original = join(directory, "old.db");
    const rows = Number(process.env.TAU_UPGRADE_ROWS ?? 2000);
    const events = Number(process.env.TAU_UPGRADE_EVENTS ?? 200);
    const registration = await seed(original, rows, events);
    for (const mode of ["foreground", "worker"]) {
      const file = join(directory, mode + ".db");
      copyFileSync(original, file);
      const job: UpgradeJob = {
        kind: "upgrade",
        file,
        snapshot: file + ".snapshot",
        registration,
        originalProfile: registration.profileHash,
      };
      const db = new Database(file);
      try {
        const read = () => db.prepare("SELECT id,payload FROM replica_events ORDER BY id").all();
        const frames = read();
        expect(frames.length).toBeGreaterThan(0);
        const start = performance.now();
        let last = start,
          maxGap = 0,
          count = 0,
          openingCount = 0,
          upgradeGap = 0;
        const tick = () => {
          const now = performance.now();
          maxGap = Math.max(maxGap, now - last);
          last = now;
        };
        const interval = setInterval(tick, 5);
        const stages = new Map<string, number>();
        const diagnostic = (event: ReplicaDiagnosticEvent) => {
          if (
            event.action === "prepared" ||
            (event.action === "installed" && event.persistMs !== undefined)
          )
            console.info(
              "BENCH",
              mode,
              event.role,
              event.action,
              event.durationMs,
              event.persistMs,
              event.verifyMs
            );
        };
        const driver = new ReplicaDriver({}, db);
        let verified: ReturnType<typeof verifiedUpgradeOpening> | undefined;
        const confirm = async (step: UpgradeStep) => {
          if (typeof step === "object") verified = verifiedUpgradeOpening(driver, step.verified);
        };
        let upgraded = 0;
        try {
          if (mode === "foreground")
            await runReplicaUpgrade(db, job, {
              check: () => undefined,
              confirm,
              migrate: db => ensureMainSchema(db),
              assertSchema: () => assertCurrentMainSchema(db),
              policies: requireMainReplicationPolicies,
              diagnostic,
            });
          else
            await runActivationWorker(
              job,
              undefined,
              p => {
                count++;
                const key = p.upgrade + "." + p.stage;
                if (!stages.has(key)) stages.set(key, Math.round(performance.now() - start));
              },
              { forward: diagnostic },
              confirm
            );
          tick();
          upgraded = performance.now() - start;
          upgradeGap = maxGap;
          await openUpgraded(driver, registration, workers, verified, () => openingCount++);
        } finally {
          tick();
          clearInterval(interval);
        }
        console.info("BENCH", mode, {
          rows,
          events,
          elapsed: Math.round(last - start),
          upgraded,
          opening: last - start - upgraded,
          maxGap,
          upgradeGap,
          count,
          openingCount,
          stages: Object.fromEntries(stages),
        });
        assertCurrentMainSchema(db);
        expect(db.prepare("SELECT actor_id,epoch,source_id FROM replica_state").get()).toEqual({
          actor_id: registration.actor,
          epoch: registration.epoch,
          source_id: registration.sourceId,
        });
        expect(read()).toEqual(frames);
        expect(
          db
            .prepare(
              "SELECT schema_cookie=(SELECT schema_version FROM pragma_schema_version) FROM replica_capture_state"
            )
            .pluck()
            .get()
        ).toBe(1n);
        expect(Number(db.prepare("SELECT sum(sort) FROM home_panel_layout").pluck().get())).toBe(
          (rows * (rows - 1)) / 2 + events
        );
      } finally {
        db.close();
      }
    }
  },
  300000
);

it("升级前按旧规则接续待转换的本机编辑，规则切换后保留原事件和修改", async ({ onTestFinished }) => {
  const workers = await upgradeWorkers(onTestFinished);
  const file = join(workers.directory, "pending-local-upgrade.db");
  const registration = await seed(file, 4, 1);
  const driver = new ReplicaDriver({}, file);
  const { db } = driver;
  try {
    const profile = await recoverMainReplicaProfile(db, registration.profileHash);
    const policies = profile.definition?.policies;
    if (!policies) throw new Error("缺少升级前规则");
    const { signal } = new AbortController();
    const store = await ReplicaStore.open(
      driver,
      { source: registration.sourceId, epoch: registration.epoch, actor: registration.actor },
      policies,
      undefined,
      undefined,
      desktopReplicaCodecs,
      {
        ...desktopMainReplicaStoreOptions(policies),
        initialization: "resume",
        backgroundPlan: workers.desktopBackgroundPlan(policies, () => undefined, signal),
      }
    );
    const read = () =>
      db.prepare("SELECT sort FROM home_panel_layout WHERE panel_id='0'").pluck().get();
    const events = () =>
      db.prepare("SELECT id,payload FROM replica_events ORDER BY sequence").all();
    const old = events();
    try {
      const queue = workers.desktopLocalCapture(store, registration.generation, policies, signal);
      store.write(db => db.exec("UPDATE home_panel_layout SET sort=81 WHERE panel_id='0'"));
      expect(queue.pending()).toBe(true);
      expect(events()).toEqual(old);
    } finally {
      store.close({ keepDatabase: true });
    }
    await workers.drainBeforeUpgrade(driver, registration, registration.profileHash, signal);
    const converted = events();
    expect(converted.length).toBe(old.length + 1);
    expect(converted.slice(0, old.length)).toEqual(old);
    await workers.runActivationWorker(
      {
        kind: "upgrade",
        file,
        snapshot: file + ".snapshot",
        registration,
        originalProfile: registration.profileHash,
      },
      signal,
      undefined,
      undefined,
      async () => undefined
    );
    assertCurrentMainSchema(db);
    expect(read()).toBe(81n);
    expect(events()).toEqual(converted);
    expect(db.pragma("foreign_key_check")).toEqual([]);
  } finally {
    driver.close();
  }
}, 60000);

it("业务升级后立即编辑，旧队列与新写入跨中断按顺序接续，升级不能覆盖并发修改", async ({
  onTestFinished,
}) => {
  const workers = await upgradeWorkers(onTestFinished);
  const file = join(workers.directory, "deferred.db");
  const registration = await seed(file, 12, 3);
  const configuration = {
    source: registration.sourceId,
    actor: registration.actor,
    epoch: registration.epoch,
  };
  const driver = new ReplicaDriver({}, file);
  const profile = await recoverMainReplicaProfile(driver.db, registration.profileHash);
  if (!profile.definition) throw new Error("缺少原规则");
  const oldPolicies = profile.definition.policies;
  const original = await ReplicaStore.open(
    driver,
    configuration,
    oldPolicies,
    undefined,
    undefined,
    desktopReplicaCodecs,
    {
      ...desktopMainReplicaStoreOptions(oldPolicies),
      initialization: "resume",
      backgroundPlan: workers.desktopBackgroundPlan(
        oldPolicies,
        () => undefined,
        new AbortController().signal
      ),
    }
  );
  const events = () =>
    driver.db.prepare("SELECT id FROM replica_events ORDER BY sequence").pluck().all();
  const before = events();
  try {
    workers.desktopLocalCapture(
      original,
      registration.generation,
      oldPolicies,
      new AbortController().signal
    );
    original.write(db => db.exec("UPDATE home_panel_layout SET sort=41 WHERE panel_id='0'"));
    expect(events()).toEqual(before);
  } finally {
    original.close();
  }
  const { prepareLocalSchema } =
    await import("../../main/modules/database-replication/pending-upgrade");
  const connect = async (interrupt: boolean) => {
    const driver = new ReplicaDriver({}, file);
    const { db } = driver;
    const pending = await prepareLocalSchema(
      db,
      registration,
      registration.profileHash,
      workers.directory,
      ensureMainSchema,
      () => undefined
    );
    assertCurrentMainSchema(db);
    const policies = requireMainReplicationPolicies(readReplicationCatalog(db));
    const activation = new AbortController();
    const store = await ReplicaStore.open(
      driver,
      configuration,
      policies,
      undefined,
      undefined,
      desktopReplicaCodecs,
      {
        ...desktopMainReplicaStoreOptions(policies),
        initialization: "resume",
        deferUpgradeFrom: pending.boundary.from,
        resolvePreviousProfiles: async (db, profile) =>
          (await recoverMainReplicaProfilePath(db, registration, profile, SCHEMA_REVISION))
            .previousProfiles,
        backgroundPlan: workers.desktopBackgroundPlan(policies, () => undefined, activation.signal),
      }
    );
    const write = (n: number) =>
      store.write(db =>
        db.prepare("UPDATE home_panel_layout SET sort=? WHERE panel_id='0'").run(n)
      );
    let calls = 0;
    const queue = workers.desktopLocalCapture(
      store,
      registration.generation,
      policies,
      activation.signal,
      undefined,
      {
        ...pending,
        async current() {
          if (++calls === 2) {
            write(interrupt ? 43 : 44);
            if (interrupt) throw new Error("registration changed");
          }
        },
      }
    );
    const read = () =>
      db.prepare("SELECT sort FROM home_panel_layout WHERE panel_id='0'").pluck().get();
    const ids = () => db.prepare("SELECT id FROM replica_events ORDER BY sequence").pluck().all();
    return {
      store,
      db,
      queue,
      write,
      read,
      ids,
      close: () => {
        activation.abort();
        store.close();
      },
    };
  };
  const first = await connect(true);
  try {
    expect(first.read()).toBe(41n);
    expect(first.queue.pending()).toBe(true);
    first.write(42);
    expect(() => first.store.framesPage()).toThrow(/REPLICA_CAPTURE_PENDING/);
    await expect(first.store.reconcileRemote()).rejects.toThrow("registration changed");
    expect(first.read()).toBe(43n);
    expect(first.ids()).toEqual(before);
    expect(first.queue.pending()).toBe(true);
  } finally {
    first.close();
  }
  const next = await connect(false);
  try {
    expect(next.read()).toBe(43n);
    await next.store.reconcileRemote();
    expect(next.queue.pending()).toBe(false);
    expect(next.read()).toBe(44n);
    const after = next.ids();
    expect(after.slice(0, before.length)).toEqual(before);
    expect(after.length).toBeGreaterThan(before.length);
    await next.store.reconcileRemote();
    expect(next.ids()).toEqual(after);
    expect(next.db.pragma("foreign_key_check")).toEqual([]);
    expect(next.db.pragma("integrity_check", { simple: true })).toBe("ok");
    next.store.assertOriginalReplay();
  } finally {
    next.close();
  }
}, 60000);

it("关库中断后仅在原核验输入未变时沿用已完成的分页", async ({ onTestFinished }) => {
  const workers = await upgradeWorkers(onTestFinished);
  const file = join(workers.directory, "resume-facts.db");
  const registration = await seed(file, 130, 2);
  const { prepareLocalSchema } =
    await import("../../main/modules/database-replication/pending-upgrade");
  let verified = 0;
  const run = async (stage: "facts" | "install" | "resume" | "changed") => {
    const path = stage === "changed" ? file + ".changed" : file;
    if (stage === "changed") copyFileSync(file, path);
    const driver = new ReplicaDriver({}, path);
    if (stage === "changed")
      driver.db.exec("UPDATE home_panel_layout SET sort=900 WHERE panel_id='0'");
    const { db } = driver;
    const pending = await prepareLocalSchema(
      db,
      registration,
      registration.profileHash,
      workers.directory,
      ensureMainSchema,
      () => undefined
    );
    const policies = requireMainReplicationPolicies(readReplicationCatalog(db));
    const activation = new AbortController();
    const store = await ReplicaStore.open(
      driver,
      { source: registration.sourceId, epoch: registration.epoch, actor: registration.actor },
      policies,
      undefined,
      undefined,
      desktopReplicaCodecs,
      {
        ...desktopMainReplicaStoreOptions(policies),
        initialization: "resume",
        deferUpgradeFrom: pending.boundary.from,
        resolvePreviousProfiles: async (db, profile) =>
          (await recoverMainReplicaProfilePath(db, registration, profile, SCHEMA_REVISION))
            .previousProfiles,
        backgroundPlan: workers.desktopBackgroundPlan(policies, () => undefined, activation.signal),
      }
    );
    let first: number | undefined;
    let confirms = 0;
    let reused = false;
    const queue = workers.desktopLocalCapture(
      store,
      registration.generation,
      policies,
      activation.signal,
      undefined,
      {
        ...pending,
        current: async () => {
          if (++confirms === 2 && stage === "install") throw new Error("install interrupted");
        },
        progress(p) {
          if (p.stage === "registering" && p.upgrade === "install") reused = true;
          if (p.stage !== "verifying-facts") return;
          first ??= p.completed;
          if (stage === "facts" && p.completed && p.completed === p.total) {
            verified = p.completed;
            activation.abort();
          }
        },
      }
    );
    try {
      if (stage === "facts") {
        await expect(store.reconcileRemote()).rejects.toThrow(/CANCELLED|CLOSED|abort/i);
        expect(verified).toBeGreaterThan(0);
        expect(queue.pending()).toBe(true);
        expect(db.prepare("SELECT profile_hash FROM replica_state").pluck().get()).toBe(
          registration.profileHash
        );
      } else if (stage === "install") {
        await expect(store.reconcileRemote()).rejects.toThrow("install interrupted");
        expect(first).toBe(verified);
        expect(queue.pending()).toBe(true);
      } else if (stage === "changed") {
        await expect(store.reconcileRemote()).rejects.toThrow(/REPLICA_UNTRACKED_WRITE/);
        expect(
          db.prepare("SELECT sort FROM home_panel_layout WHERE panel_id='0'").pluck().get()
        ).toBe(900n);
        expect(queue.pending()).toBe(true);
        expect(reused).toBe(false);
      } else {
        await store.reconcileRemote();
        expect(reused).toBe(true);
        expect(queue.pending()).toBe(false);
        expect(db.prepare("SELECT profile_hash FROM replica_state").pluck().get()).toBe(
          pending.target
        );
        store.assertOriginalReplay();
      }
    } finally {
      activation.abort();
      store.close();
    }
  };
  await run("facts");
  await run("install");
  await run("changed");
  await run("resume");
}, 60000);
