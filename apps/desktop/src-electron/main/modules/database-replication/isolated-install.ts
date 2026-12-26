import { statSync } from "node:fs";
import Database from "better-sqlite3";
import {
  ReplicaStore,
  type ReplicaBackgroundPlan,
  type ReplicaIncrementalPlan,
} from "@tau/database-replication/store";
import type { ReplicaDriver as SharedDriver } from "@tau/database-replication/driver";
import { mainReplicaSource } from "@tau/database-replication/main/registration";
import { desktopReplicaCodecs } from "./codecs";
import { desktopMainReplicaStoreOptions } from "./main-storage";
import { domainEventQueue, ReplicaDriver } from "./driver";
import type {
  ActivationJob,
  InstallationStep,
  InstallationTarget,
  InstallationNotice,
} from "./activation-worker";

// 按实际转交的变更计量。原子组超额时整组移交，不能截断结果或省略依赖。
export function requiresIsolatedInstall(result: ReplicaIncrementalPlan | ReplicaBackgroundPlan) {
  const { prepared } = result;
  if (!prepared.rowsChanged && !prepared.outcomesChanged) return false;
  if (
    prepared.streamed ||
    prepared.plan.rows.length > 128 ||
    prepared.plan.outcomes.length > 256 ||
    prepared.bindings.length > 256 ||
    prepared.changeset.length > 512 * 1024
  )
    return true;
  let budget = 1024 * 1024 - prepared.changeset.length;
  const fits = (value: unknown): boolean => {
    budget -= 16;
    if (budget < 0) return false;
    if (typeof value === "string") budget -= value.length * 2;
    else if (value instanceof Uint8Array) budget -= value.byteLength;
    else if (Array.isArray(value)) return value.every(fits);
    else if (value instanceof Map || value instanceof Set) {
      for (const item of value) if (!fits(item)) return false;
    } else if (value && typeof value === "object") {
      for (const key in value) if (!fits(key) || !fits(Reflect.get(value, key))) return false;
    }
    return budget >= 0;
  };
  return (
    !fits(prepared.plan) ||
    !fits(prepared.bindings) ||
    !fits(prepared.adoption) ||
    !fits(prepared.scope) ||
    ("admissions" in result && !fits(result.admissions))
  );
}

export async function installDesktopPlan(
  job: Extract<ActivationJob, { kind: "plan" }>,
  target: InstallationTarget,
  result: ReplicaBackgroundPlan,
  mirror: SharedDriver | undefined,
  check: () => void,
  confirm: (step: InstallationStep) => Promise<void>,
  stage: (notice: InstallationNotice) => void,
  diagnostics: ReplicaStore["diagnostics"]
) {
  if (!mirror || job.maintenance !== undefined) throw new Error("REPLICA_PLAN_INVALID");
  const current = () => {
    check();
    const file = statSync(target.file, { bigint: true });
    if (file.dev !== target.device || file.ino !== target.inode)
      throw new Error("REPLICA_PLAN_STALE");
  };
  current();
  const db = new Database(target.file, { fileMustExist: true });
  try {
    const driver = new ReplicaDriver({}, db);
    installWriterEvents(db, target, "sync");
    const stamp = driver.stamp();
    const version = db.pragma("data_version", { simple: true });
    await confirm({ phase: "before" });
    current();
    if (driver.stamp() !== stamp || mainReplicaSource(db) !== job.configuration.source)
      throw new Error("REPLICA_PLAN_STALE");
    const store = await ReplicaStore.open(
      driver,
      job.configuration,
      job.policies,
      undefined,
      undefined,
      desktopReplicaCodecs,
      {
        ...desktopMainReplicaStoreOptions(job.policies),
        previousProfiles: job.previousProfiles,
        initialization: "resume",
        diagnostics,
        diagnosticRole: "candidate",
      }
    );
    try {
      // 在事务内交接通知内容，不等待主线程。只有 SQLite 提交成功后才允许原连接派发。
      const committed = new Int32Array(new SharedArrayBuffer(4));
      store.installIsolatedPlan(result, mirror, stamp, current, change =>
        stage({ change, committed })
      );
      Atomics.store(committed, 0, 1);
      await forwardWriterEvents(db, target, rows => confirm({ phase: "events", rows }));
      await confirm({
        phase: "committed",
        events: result.events,
        mode: result.mode,
        reordered: !!result.prepared.reordered,
      });
      current();
      if (db.pragma("data_version", { simple: true }) !== version)
        throw new Error("REPLICA_PLAN_STALE");
    } finally {
      store.close({ keepDatabase: true });
    }
  } finally {
    db.close();
  }
}

export function installWriterEvents(
  db: Database.Database,
  target: InstallationTarget,
  origin: "app" | "sync"
) {
  if (target.eventSchema) {
    db.function(
      "tau_domain_change",
      { varargs: true, safeIntegers: false },
      (_active, entity, id, action, owner, kind) =>
        entity === "schedule-domain"
          ? null
          : JSON.stringify({
              entity,
              id,
              action,
              origin,
              ...(typeof owner === "string" ? { owner } : {}),
              ...(typeof kind === "string" ? { kind } : {}),
            })
    );
    db.exec(target.eventSchema);
  }
}

export async function forwardWriterEvents(
  db: Database.Database,
  target: InstallationTarget,
  send: (rows: string[]) => Promise<void>
) {
  if (target.eventSchema) {
    const page = db.prepare(
      `SELECT seq,payload FROM temp.${domainEventQueue} WHERE seq>? ORDER BY seq LIMIT 128`
    );
    let through = 0n;
    for (;;) {
      const rows = page.all(through) as { seq: bigint; payload: string }[];
      const last = rows.at(-1);
      if (!last) break;
      await send(rows.map(row => row.payload));
      through = last.seq;
    }
  }
}
